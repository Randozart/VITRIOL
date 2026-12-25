#!/usr/bin/env bash
# Decode-depth regression probe (plan 1350 D0/D1).
#
# Starts one scratch server on a GPU that must be free (default: GPU0 with
# vitriol-server-gpu0.service stopped, or set VITRIOL_TEST_DEVICE/VITRIOL_TEST_PORT),
# sends fresh deterministic prompts at several filled depths on slot 0, then
# measures a shallow slot-1 decode while slot 0 still holds the deepest state
# (pool-wide n_kv effect), and finally an erased-pool shallow baseline.
#
# Records prompt/decode timings and the engine's `[decode-diag]` geometry lines
# (VITRIOL_DECODE_LOG=1). Not a benchmark harness: functional measurements only.
#
# Usage: scripts/test-decode-depth.sh [model.gguf] [port] [depths...]
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_KV_VRAM_CELLS (default 65536)
set -euo pipefail

MODEL="${1:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${2:-8385}"
shift $(( $# > 2 ? 2 : $# )) || true
DEPTHS=("$@")
if [[ ${#DEPTHS[@]} -eq 0 ]]; then
    DEPTHS=(1000 4000 20000 40000)
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/kvtier-test-decode-$$"
LOG="/scratch/builds/dream-engine-logs/test-decode-depth-$$.log"
PIDFILE="$SAVE/pid"

cleanup() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        sleep 2
    fi
    rm -rf "$SAVE"
}
trap cleanup EXIT

[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

mkdir -p "$(dirname "$LOG")" "$SAVE"
env CUDA_VISIBLE_DEVICES="${VITRIOL_TEST_DEVICE:-1}" \
    VITRIOL_KV_VRAM_CELLS="${VITRIOL_KV_VRAM_CELLS:-65536}" \
    VITRIOL_DECODE_LOG=1 \
    VITRIOL_INKLING_BANDED_LOG=1 \
    LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    "$BIN" -m "$MODEL" -ngl 99 -c 131072 --host 127.0.0.1 --port "$PORT" --parallel 2 \
    --kv-unified-per-slot 65536 --slot-save-path "$SAVE" --cache-ram 256 --slots --metrics \
    --load-mode none -t 4 --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
    --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
    --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified --no-cache-idle-slots \
    --ubatch-size 256 >"$LOG" 2>&1 &
echo $! >"$PIDFILE"

h=""
for _ in $(seq 1 90); do
    h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    [[ "$h" == *'"ok"'* ]] && break
    sleep 2
done
if [[ "$h" != *'"ok"'* ]]; then
    echo "server did not become healthy (log: $LOG)" >&2
    tail -20 "$LOG" >&2
    exit 1
fi

python3 - "$PORT" "${DEPTHS[@]}" <<'PY'
import json, sys, urllib.request

port = int(sys.argv[1])
depths = [int(x) for x in sys.argv[2:]]
base = "The quick brown fox jumps over the lazy dog while the river flows quietly past the old stone bridge. "

def post(path, body, timeout=1200):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())

def ask(slot, prompt, npred, cache_prompt=False):
    return post(
        "/completion",
        {
            "prompt": prompt,
            "n_predict": npred,
            "temperature": 0,
            "seed": 1337,
            "stream": False,
            "id_slot": slot,
            "cache_prompt": cache_prompt,
            "ignore_eos": True,
        },
    )

def timings(d):
    t = d.get("timings") or {}
    return (
        d.get("tokens_evaluated"),
        t.get("prompt_per_second", 0.0),
        t.get("predicted_per_second", 0.0),
    )

print("depth target_prompt prompt_n prompt_t/s decode_t/s")
for depth in depths:
    reps = max(1, round(depth / 22.0))
    prompt = f"Run {depth}. " + base * reps
    d = ask(0, prompt, 12)
    ev, pps, dps = timings(d)
    print(f"{depth} {ev} {ev} {pps:.1f} {dps:.2f}")

# Sibling effect: slot 0 still holds the deepest prompt cells after the ladder
# (a completed request keeps its slot state). Probe a tiny prompt on slot 1.
try:
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/slots", timeout=10) as r:
        ls = json.loads(r.read())
    print("slot_states", [(s.get("id"), s.get("n_prompt_tokens"), s.get("is_processing")) for s in ls])
except Exception as e:
    print("slots query failed:", e)
tiny = "Say hello in one word."
d = ask(1, tiny, 8)
_, pps, dps = timings(d)
print(f"sibling_shallow prompt_n={d.get('tokens_evaluated')} prompt_t/s={pps:.1f} decode_t/s={dps:.2f}")

for s in (0, 1):
    try:
        urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/slots/{s}?action=erase", method="POST"), timeout=10).read()
    except Exception as e:
        print("erase slot", s, "failed:", e)
d = ask(0, tiny, 8)
_, pps, dps = timings(d)
print(f"empty_pool_shallow prompt_n={d.get('tokens_evaluated')} prompt_t/s={pps:.1f} decode_t/s={dps:.2f}")
PY

echo "== decode-diag lines: $(grep -ac '^\[decode-diag\]' "$LOG")"
grep -a '^\[decode-diag\]' "$LOG" | tail -8
if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error" "$LOG"; then
    echo "FAIL: reserve/alloc/compute error in log ($LOG)" >&2
    exit 1
fi
echo "PASS: depth probe completed (log: $LOG)"
