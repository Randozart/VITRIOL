#!/usr/bin/env bash
# Per-card dual-server gate (plan 2026-12-25-1845 revert to per-card 2-slot).
#
# Requires both live engine units stopped (it needs both cards free). Launches
# two independent full-model servers, one per card, each with 2 x 184,320
# slots, vram_cells=196608 host-tier KV, GPU0 SM-capped 0.65 and GPU1 uncapped.
# Verifies:
#   - both /slots are 2 x 184,320; GPU0 logs "SM cap 0.65 applied"
#   - >= 1 GiB free per card after load
#   - greedy parity matches the single-card/split golden on both cards
#   - two concurrent ~4.95k prompts, one per card, both complete cleanly
#     (golden parity is asserted separately; long chaotic prompts may diverge
#     numerically between an 18-SM green context and an uncapped card)
#
# Usage: scripts/test-per-card-dual.sh [port_gpu1=8385] [port_gpu0=8386]
set -euo pipefail

P1="${1:-${VITRIOL_TEST_PORT1:-8385}}"
P0="${2:-${VITRIOL_TEST_PORT0:-8386}}"
DEPTH="${VITRIOL_TEST_DEPTH:-4950}"
MODEL="${VITRIOL_MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
LOGDIR="/scratch/builds/dream-engine-logs"
SAVE1="/scratch/kvtier-test-card-gpu1-$$"
SAVE0="/scratch/kvtier-test-card-gpu0-$$"
LOG1="$LOGDIR/test-per-card-gpu1-$$.log"
LOG0="$LOGDIR/test-per-card-gpu0-$$.log"
PID1=""
PID0=""
GOLDEN_SHA="d70d53cc5f3acfddefd9cad24e8eb98325e484ccc0682a70781ec2e8ada1c31e"

# Kill scratch servers and remove their save dirs.
cleanup() {
    [[ -n "$PID1" ]] && kill "$PID1" 2>/dev/null || true
    [[ -n "$PID0" ]] && kill "$PID0" 2>/dev/null || true
    sleep 2
    [[ -n "$PID1" ]] && kill -9 "$PID1" 2>/dev/null || true
    [[ -n "$PID0" ]] && kill -9 "$PID0" 2>/dev/null || true
    rm -rf "$SAVE1" "$SAVE0"
}
trap cleanup EXIT

[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }
mkdir -p "$LOGDIR" "$SAVE1" "$SAVE0"

# Refuse to run if a production/scratch server is still occupying either card.
read -r M0 M1 < <(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | paste -sd' ')
if (( M0 > 3000 || M1 > 3000 )); then
    echo "FAIL: GPUs not idle (used GPU0=${M0} MiB GPU1=${M1} MiB); stop vitriol-server/vitriol-server-gpu0 first" >&2
    exit 2
fi
for p in "$P1" "$P0"; do
    if curl -s -m 1 "http://127.0.0.1:$p/health" 2>/dev/null | grep -q '"ok"'; then
        echo "FAIL: port $p already serving" >&2
        exit 2
    fi
done

# Launch one full-model server on a single card with 2 x 184,320 slots.
launch_card() {
    local dev="$1" port="$2" save="$3" log="$4" smcap="${5:-}"
    local -a envs=(
        -u CUDA_VISIBLE_DEVICES
        "CUDA_VISIBLE_DEVICES=$dev"
        VITRIOL_KV_VRAM_CELLS=196608
        VITRIOL_INKLING_BANDED_DECODE=1
        "LD_LIBRARY_PATH=$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    )
    [[ -n "$smcap" ]] && envs+=("VITRIOL_GPU_SM_CAP=$smcap")
    env "${envs[@]}" "$BIN" -m "$MODEL" -ngl 99 -c 368640 \
        --host 127.0.0.1 --port "$port" --parallel 2 \
        --kv-unified-per-slot 184320 --slot-save-path "$save" \
        --cache-ram 256 --slots --metrics --load-mode none -t 4 \
        --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 4 --kv-unified \
        --no-cache-idle-slots --ubatch-size 256 >"$log" 2>&1 &
    echo $!
}

# Wait until GET /health returns ok.
wait_health() {
    local port="$1" log="$2" h=""
    for _ in $(seq 1 180); do
        h=$(curl -s -m 2 "http://127.0.0.1:$port/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && return 0
        sleep 2
    done
    echo "FAIL: server on :$port did not become healthy (log: $log)" >&2
    tail -30 "$log" >&2
    return 1
}

PID1="$(launch_card 1 "$P1" "$SAVE1" "$LOG1")"
PID0="$(launch_card 0 "$P0" "$SAVE0" "$LOG0" 0.65)"
wait_health "$P1" "$LOG1"
wait_health "$P0" "$LOG0"

grep -aq "SM cap 0.65 applied" "$LOG0" || {
    echo "FAIL: GPU0 SM cap 0.65 not applied (log: $LOG0)" >&2
    tail -30 "$LOG0" >&2
    exit 1
}
if grep -aq "SM cap 0.65 applied" "$LOG1"; then
    echo "FAIL: GPU1 unexpectedly SM-capped (log: $LOG1)" >&2
    exit 1
fi
if grep -aq "5 hops" "$LOG1" "$LOG0"; then
    echo "FAIL: single-card server logged the 5-hop split topology" >&2
    exit 1
fi
grep -aq "split topology: 24 physical layers, 48 visits, 0 hops" "$LOG1" || {
    echo "FAIL: GPU1 did not log single-device topology (log: $LOG1)" >&2
    exit 1
}
grep -aq "split topology: 24 physical layers, 48 visits, 0 hops" "$LOG0" || {
    echo "FAIL: GPU0 did not log single-device topology (log: $LOG0)" >&2
    exit 1
}
if grep -aq "split device 1" "$LOG1" "$LOG0"; then
    echo "FAIL: single-card server logged a second split device" >&2
    exit 1
fi

# Check slot geometry and per-card memory/cap status.
python3 - "$P1" "$P0" <<'PY'
import json, sys, urllib.request
for label, port in (("gpu1", int(sys.argv[1])), ("gpu0", int(sys.argv[2]))):
    slots = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/slots", timeout=20).read())
    assert len(slots) == 2, (label, slots)
    assert [s["id"] for s in slots] == [0, 1], (label, slots)
    assert all(int(s.get("n_ctx", 0)) == 184320 for s in slots), (label, slots)
    print(f"{label} :{port} slots=2 x 184320")
PY

read -r U0 F0 U1 F1 < <(nvidia-smi --query-gpu=memory.used,memory.free --format=csv,noheader,nounits | awk -F, '{print $1, $2}' | paste -sd' ')
echo "memory MiB: gpu0=${U0}/${F0} free, gpu1=${U1}/${F1} free"
if (( F0 < 1024 || F1 < 1024 )); then
    echo "FAIL: less than 1 GiB free on a card (GPU0 free=${F0} MiB, GPU1 free=${F1} MiB)" >&2
    exit 1
fi

# Parity + concurrent 4.95k prompt pair (one request per card at once).
python3 - "$P1" "$P0" "$DEPTH" "$GOLDEN_SHA" <<'PY'
import hashlib, json, sys, threading, urllib.request
p1, p0, depth, golden = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]

def ask(port, prompt, npred, slot=0, out=None):
    body = json.dumps({"prompt": prompt, "n_predict": npred, "temperature": 0,
                       "seed": 777, "stream": False, "id_slot": slot,
                       "cache_prompt": False, "ignore_eos": True}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/completion",
                                 data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        result = json.loads(r.read())
    if out is not None:
        out["result"] = result
    return result

golden_prompt = "Write a short paragraph about the number seven. " * 12
for label, port in (("gpu1", p1), ("gpu0", p0)):
    d = ask(port, golden_prompt, 32)
    digest = hashlib.sha256(d["content"].encode()).hexdigest()
    t = d["timings"]
    if digest != golden:
        print(f"FAIL: {label} parity sha256 {digest} != {golden}", file=sys.stderr)
        print("output:", repr(d["content"]), file=sys.stderr)
        raise SystemExit(1)
    print(f"parity {label}: MATCH sha256={digest[:12]}… prefill={t['prompt_per_second']:.1f} t/s decode={t['predicted_per_second']:.2f} t/s")

base = "The quick brown fox jumps over the lazy dog while the river flows quietly past the old stone bridge. "
prompt = "Per-card gate depth check. " + base * max(1, round(depth / 22.0))
outs = [{}, {}]
threads = [
    threading.Thread(target=ask, args=(p1, prompt, 8, 0, outs[0]), daemon=True),
    threading.Thread(target=ask, args=(p0, prompt, 8, 0, outs[1]), daemon=True),
]
for th in threads:
    th.start()
for th in threads:
    th.join()
for label, out in zip(("gpu1", "gpu0"), outs):
    if "result" not in out:
        print(f"FAIL: concurrent {label} request failed", file=sys.stderr)
        raise SystemExit(1)
    d = out["result"]
    t = d["timings"]
    if not d.get("content"):
        print(f"FAIL: concurrent {label} returned empty content", file=sys.stderr)
        raise SystemExit(1)
    print(f"concurrent {label}: prompt_n={d['tokens_evaluated']} prefill={t['prompt_per_second']:.1f} t/s decode={t['predicted_per_second']:.2f} t/s")
c1 = outs[0]["result"]["content"]
c0 = outs[1]["result"]["content"]
print(f"concurrent pair: both completed (content {'match' if c1 == c0 else 'differ; cross-card numerics'})")
PY

for log in "$LOG1" "$LOG0"; do
    if grep -aqE "failed to reserve|failed to allocate CUDA|Compute error|not implemented|GGML_ASSERT|GGML_ABORT" "$log"; then
        echo "FAIL: error in $log" >&2
        grep -aE "failed to reserve|failed to allocate CUDA|Compute error|not implemented|GGML_ASSERT|GGML_ABORT" "$log" | tail -5 >&2
        exit 1
    fi
done
echo "PASS: per-card dual-slot servers (gpu1 :$P1, gpu0 :$P0; logs: $LOG1 $LOG0)"
