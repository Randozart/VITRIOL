#!/usr/bin/env bash
# Regression test: banded attention in a unified KV pool with non-contiguous
# sequence cells (2026-12-24).
#
# Scenario: slot 0 holds P0, slot 1 holds P1, then slot 0 continues P0 + a
# >32-token suffix. Slot 0's cells now have a gap (slot 1's run sits between
# P0's cells and the suffix's cells): get_n_kv_pos_contiguous() returns 0 and
# the graph must use the banded op's explicit-position path (pos_q/pos_kv).
# Before the fix this fell back to the dense kq_b path (O(n_kv * ub * heads))
# and its reserve OOMed at depth; the test asserts the position path engaged,
# no reserve error was logged, and the greedy output equals the contiguous
# reference run on a fresh cache.
#
# Usage: scripts/test-banded-unified.sh [model.gguf] [port]
# Requires a GPU with enough free VRAM for a 12G-class model (~10.7 GiB).
set -euo pipefail

MODEL="${1:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${2:-8389}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/kvtier-test-banded-$$"
LOG="/scratch/builds/dream-engine-logs/test-banded-$$.log"
PIDFILE="$SAVE/pid"

cleanup() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        sleep 1
    fi
    rm -rf "$SAVE"
}
trap cleanup EXIT

[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

start_server() {
    rm -rf "$SAVE" && mkdir -p "$SAVE" "$(dirname "$LOG")"
    env CUDA_VISIBLE_DEVICES="${VITRIOL_TEST_DEVICE:-1}" VITRIOL_KV_VRAM_CELLS="${VITRIOL_KV_VRAM_CELLS:-65536}" VITRIOL_INKLING_BANDED_LOG=1 \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 368640 --host 127.0.0.1 --port "$PORT" --parallel 2 \
        --kv-unified-per-slot 184320 --slot-save-path "$SAVE" --cache-ram 512 --slots --metrics \
        --load-mode none -t 4 --cache-type-k q4_0 --cache-type-v q4_0 -fa on --alias "Lapis Occultus" \
        --reasoning off --no-reasoning-preserve --checkpoint-min-step 8192 --ctx-checkpoints 1 \
        --kv-unified --no-cache-idle-slots --ubatch-size 256 >"$LOG" 2>&1 &
    echo $! >"$PIDFILE"
    local h=""
    for _ in $(seq 1 90); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && return 0
        sleep 2
    done
    echo "server did not become healthy (see $LOG)" >&2
    exit 1
}

stop_server() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        sleep 2
        rm -f "$PIDFILE"
    fi
}

run_py() {
    python3 - "$PORT" "$1" <<'PY'
import json, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor
port = int(sys.argv[1]); mode = sys.argv[2]
P0 = ("The quick brown fox jumps over the lazy dog, while the river runs quietly through the valley. " * 30)
P1 = ("Pack my box with five dozen liquor jugs and then sail across the calm blue ocean. " * 30)
SUF = (" Then the story ends, and the wind carries the last words away across the water and into the hills. " * 3)

def ask(slot, prompt, npred=32):
    body = json.dumps({"prompt": prompt, "n_predict": npred, "temperature": 0, "seed": 777,
                       "stream": False, "id_slot": slot, "cache_prompt": True}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/completion", data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        return json.loads(r.read())

if mode == "ref":
    print(ask(0, P0 + SUF)["content"])
elif mode == "concurrent":
    # two long prompts on both slots at once: with non-sequential unified
    # splitting they land in the same ubatch (n_seqs_unq=2) unless split per seq
    with ThreadPoolExecutor(max_workers=2) as ex:
        f0 = ex.submit(ask, 0, P0 + SUF, 8)
        f1 = ex.submit(ask, 1, P1 + SUF, 8)
        r0, r1 = f0.result(), f1.result()
    if not r0.get("content") or not r1.get("content"):
        raise SystemExit("empty concurrent response")
    print("concurrent ok", len(r0["content"]), len(r1["content"]))
else:
    ask(0, P0, 1)
    ask(1, P1, 1)
    print(ask(0, P0 + SUF, 32)["content"])
PY
}

echo "== reference (fresh cache, contiguous run) =="
start_server
REF="$(run_py ref)"
stop_server

echo "== gapped layout (position path) =="
rm -f "$LOG"
start_server
GAP="$(run_py gap)"
stop_server

if [[ "$REF" != "$GAP" ]]; then
    echo "FAIL: gapped output differs from reference" >&2
    exit 1
fi
if ! grep -aq "use_pos=1" "$LOG"; then
    echo "FAIL: position path did not engage (no use_pos=1 in $LOG)" >&2
    exit 1
fi
if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error" "$LOG"; then
    echo "FAIL: reserve/alloc error during run (see $LOG)" >&2
    exit 1
fi
echo "== concurrent two-slot prompts (per-seq ubatch regression) =="
rm -f "$LOG"
start_server
run_py concurrent
stop_server
if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error" "$LOG"; then
    echo "FAIL: reserve/alloc error during concurrent run (see $LOG)" >&2
    exit 1
fi
if grep -aq "\[banded\] dense" "$LOG"; then
    echo "FAIL: dense fallback taken for a large ubatch (see $LOG)" >&2
    exit 1
fi
if ! grep -aq "\[banded\] il=" "$LOG"; then
    echo "FAIL: banded path never logged in concurrent run (see $LOG)" >&2
    exit 1
fi

echo "PASS: position path engaged (use_pos=1), output identical to contiguous reference"
