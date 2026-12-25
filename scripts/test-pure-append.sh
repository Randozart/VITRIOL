#!/usr/bin/env bash
# Regression test: pure-append prompt cache reuse with two concurrent slots
# (2026-12-25). Turn 1 fills both slots with ~8k-token prompts; turn 2 sends
# P+suffix to the same slots. The whole previous prompt must be reused as a
# pure append (small prompt_n on turn 2), even though the SWA checkpoint gate
# would otherwise roll back to an old checkpoint. Deterministic output must
# equal a fresh-cache reference run.
#
# Usage: scripts/test-pure-append.sh [model.gguf] [port]
# Requires a free GPU; with VITRIOL_TEST_DEVICE=0 use VITRIOL_GPU_SM_CAP=0.65
# and stop the GPU0 engine first.
set -euo pipefail

MODEL="${1:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${2:-8385}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/kvtier-test-append-$$"
LOG="/scratch/builds/test-pure-append-$$.log"
PIDFILE="$SAVE/pid"
CACHE_JSON="/scratch/test-pure-append-cached-$$.json"
REF_JSON="/scratch/test-pure-append-ref-$$.json"

cleanup() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        sleep 1
    fi
    rm -rf "$SAVE" "$CACHE_JSON" "$REF_JSON"
}
trap cleanup EXIT

[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

start_server() {
    rm -rf "$SAVE" && mkdir -p "$SAVE" "$(dirname "$LOG")"
    local envs=(CUDA_VISIBLE_DEVICES="${VITRIOL_TEST_DEVICE:-1}"
        VITRIOL_KV_VRAM_CELLS="${VITRIOL_KV_VRAM_CELLS:-65536}")
    if [[ -n "${VITRIOL_GPU_SM_CAP:-}" ]]; then
        envs+=(VITRIOL_GPU_SM_CAP="$VITRIOL_GPU_SM_CAP")
    fi
    env "${envs[@]}" LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 368640 --host 127.0.0.1 --port "$PORT" --parallel 2 \
        --kv-unified-per-slot 184320 --slot-save-path "$SAVE" --cache-ram 2048 --slots --metrics \
        --load-mode none -t 4 --cache-type-k q4_0 --cache-type-v q4_0 -fa on --alias "Lapis Occultus" \
        --reasoning off --no-reasoning-preserve --checkpoint-min-step 8192 --ctx-checkpoints 8 \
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
    python3 - "$PORT" "$1" "$2" <<'PY'
import json
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

port = int(sys.argv[1])
mode = sys.argv[2]
out_path = sys.argv[3]
BASE = f"http://127.0.0.1:{port}"

def post(path, obj, timeout=300):
    data = json.dumps(obj).encode()
    req = urllib.request.Request(BASE + path, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())

def ask(slot, prompt, npred):
    return post("/completion", {
        "prompt": prompt, "n_predict": npred, "temperature": 0, "seed": 777,
        "stream": False, "id_slot": slot, "cache_prompt": True,
    })

def metric_value(name):
    with urllib.request.urlopen(BASE + "/metrics", timeout=10) as r:
        for line in r.read().decode().splitlines():
            if line.startswith("llamacpp:" + name + " "):
                return float(line.split()[1])
    return 0.0


def cached_total():
    return metric_value("prompt_tokens_cached_total")

P0 = ("The quick brown fox jumps over the lazy dog, while the river runs quietly through the valley. " * 380)
P1 = ("Pack my box with five dozen liquor jugs and then sail across the calm blue ocean. " * 380)
S0 = (" Then the story ends, and the wind carries the last words away across the water and into the hills." * 12)
S1 = (" After the rain the small boat drifted past the old lighthouse and toward the quiet harbor." * 12)

if mode == "cached":
    cached_before = cached_total()
    with ThreadPoolExecutor(max_workers=2) as ex:
        fa = ex.submit(ask, 0, P0, 1)
        fb = ex.submit(ask, 1, P1, 1)
        r1a, r1b = fa.result(), fb.result()
    with ThreadPoolExecutor(max_workers=2) as ex:
        fa = ex.submit(ask, 0, P0 + S0, 8)
        fb = ex.submit(ask, 1, P1 + S1, 8)
        r2a, r2b = fa.result(), fb.result()
    res = {
        "t1_prompt_n": [r1a["timings"]["prompt_n"], r1b["timings"]["prompt_n"]],
        "t2_prompt_n": [r2a["timings"]["prompt_n"], r2b["timings"]["prompt_n"]],
        "content": [r2a["content"], r2b["content"]],
        "cached_delta": cached_total() - cached_before,
        "pure_append_total": metric_value("prompt_cache_pure_append_total"),
        "full_reset_total": metric_value("prompt_cache_full_reset_total"),
    }
else:
    r2a = ask(0, P0 + S0, 8)
    r2b = ask(1, P1 + S1, 8)
    res = {"content": [r2a["content"], r2b["content"]]}
json.dump(res, open(out_path, "w"))
PY
}

echo "== cached path (two concurrent slots, turn1 then pure-append turn2) =="
start_server
run_py cached "$CACHE_JSON"
stop_server

if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error" "$LOG"; then
    echo "FAIL: reserve/alloc error during cached run (see $LOG)" >&2
    exit 1
fi
if grep -aq "forcing full prompt re-processing" "$LOG"; then
    echo "FAIL: checkpoint gate forced a full re-prefill on pure append (see $LOG)" >&2
    exit 1
fi

echo "== fresh-cache reference (turn2 prompts only) =="
rm -f "$LOG"
start_server
run_py ref "$REF_JSON"
stop_server

python3 - "$CACHE_JSON" "$REF_JSON" <<'PY'
import json
import sys

cached = json.load(open(sys.argv[1]))
ref = json.load(open(sys.argv[2]))
assert cached["content"] == ref["content"], "cached output differs from fresh reference"
for n in cached["t2_prompt_n"]:
    assert n < 1500, f"turn2 prompt_n too large: {n}"
need = 0.7 * sum(cached["t1_prompt_n"])
assert cached["cached_delta"] >= need, (
    f"cached_delta {cached['cached_delta']} < {need:.0f} (turn1={cached['t1_prompt_n']})"
)
assert cached["pure_append_total"] >= 2, (
    f"expected pure-appended counter >=2, got {cached['pure_append_total']}"
)
assert cached["full_reset_total"] == 0, (
    f"full-reset counter should be 0 on pure-append gate, got {cached['full_reset_total']}"
)
print("PASS: pure append cache reuse verified:", cached["t1_prompt_n"], "->",
      cached["t2_prompt_n"], "cached_delta", cached["cached_delta"],
      "pure_append_total", cached["pure_append_total"])
PY
