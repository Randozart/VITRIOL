#!/usr/bin/env bash
# Regression test: banded decode (n_tokens <= 32) output parity vs the dense
# fallback at shallow and ~8.6k-token depth, with VITRIOL_INKLING_BANDED_DECODE
# off/on (plan 1350 D2).
#
# Usage: scripts/test-banded-decode.sh [model.gguf] [port]
set -euo pipefail

MODEL="${1:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${2:-8385}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/kvtier-test-bdec-$$"
LOGDIR="/scratch/builds/dream-engine-logs"
mkdir -p "$LOGDIR"

cleanup() {
    if [[ -n "${SRV_PID:-}" ]]; then
        kill "$SRV_PID" 2>/dev/null || true
        sleep 2
    fi
    rm -rf "$SAVE"
}
trap cleanup EXIT

[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

start_server() {
    local flag="$1" log="$2"
    rm -rf "$SAVE"
    mkdir -p "$SAVE"
    env CUDA_VISIBLE_DEVICES="${VITRIOL_TEST_DEVICE:-0}" \
        VITRIOL_KV_VRAM_CELLS="${VITRIOL_KV_VRAM_CELLS:-65536}" \
        VITRIOL_INKLING_BANDED_DECODE="$flag" \
        VITRIOL_INKLING_BANDED_LOG=1 \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 131072 --host 127.0.0.1 --port "$PORT" --parallel 2 \
        --kv-unified-per-slot 65536 --slot-save-path "$SAVE" --cache-ram 256 \
        --slots --metrics --load-mode none -t 4 --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified --no-cache-idle-slots \
        --ubatch-size 256 >"$log" 2>&1 &
    SRV_PID=$!
    local h=""
    for _ in $(seq 1 90); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && return 0
        sleep 2
    done
    echo "server did not become healthy (log: $log)" >&2
    tail -20 "$log" >&2
    exit 1
}

stop_server() {
    if [[ -n "${SRV_PID:-}" ]]; then
        kill "$SRV_PID" 2>/dev/null || true
        sleep 2
        SRV_PID=""
    fi
}

ask() {
    local out="$1"
    python3 - "$PORT" "$out" <<'PY'
import json, sys, urllib.request
port = int(sys.argv[1]); out = sys.argv[2]
base = "The quick brown fox jumps over the lazy dog while the river flows quietly past the old stone bridge. "
prompt = "Depth check 01. " + base * 390
body = json.dumps({"prompt": prompt, "n_predict": 16, "temperature": 0, "seed": 777,
                   "stream": False, "id_slot": 0, "cache_prompt": False, "ignore_eos": True}).encode()
req = urllib.request.Request(f"http://127.0.0.1:{port}/completion", data=body,
                             headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=600) as r:
    d = json.loads(r.read())
t = d.get("timings") or {}
json.dump({"content": d.get("content", ""), "prompt_n": d.get("tokens_evaluated"),
           "prompt_tps": t.get("prompt_per_second"), "decode_tps": t.get("predicted_per_second")},
          open(out, "w"))
PY
}

LOG0="$LOGDIR/test-banded-decode-dense-$$.log"
LOG1="$LOGDIR/test-banded-decode-banded-$$.log"
OUT0="/tmp/bdec-dense-$$.json"
OUT1="/tmp/bdec-banded-$$.json"

start_server 0 "$LOG0"
ask "$OUT0"
stop_server
start_server 1 "$LOG1"
ask "$OUT1"
stop_server

python3 - "$OUT0" "$OUT1" <<'PY'
import json, sys
a = json.load(open(sys.argv[1])); b = json.load(open(sys.argv[2]))
print(f"dense  prompt_n={a['prompt_n']} prompt_t/s={a['prompt_tps']:.1f} decode_t/s={a['decode_tps']:.2f}")
print(f"banded prompt_n={b['prompt_n']} prompt_t/s={b['prompt_tps']:.1f} decode_t/s={b['decode_tps']:.2f}")
if a["content"] != b["content"]:
    print("FAIL: banded decode content differs from dense fallback", file=sys.stderr)
    print("dense :", repr(a["content"]), file=sys.stderr)
    print("banded:", repr(b["content"]), file=sys.stderr)
    raise SystemExit(1)
print("PASS: greedy output identical")
PY
if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error" "$LOG1"; then
    echo "FAIL: reserve/alloc/compute error in banded log" >&2
    exit 1
fi
if ! grep -aq "n_tokens=1" "$LOG1"; then
    echo "FAIL: banded decode did not engage for n_tokens=1 (see $LOG1)" >&2
    exit 1
fi
rm -f "$OUT0" "$OUT1"
echo "PASS: banded decode engaged and matched dense fallback (logs: $LOG0 $LOG1)"
