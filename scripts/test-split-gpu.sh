#!/usr/bin/env bash
# Two-GPU split bring-up gate (plan 1450 R2/R3).
#
# Both engine lanes must be stopped before running this script (it needs both
# GPUs). It launches a single server split across GPU0+GPU1 with `-ts 12,13`
# (looped Inkling2: 12 physical weight layers per card + output on card 1),
# 24/24 visit balance, all-VRAM KV (`VITRIOL_KV_VRAM_CELLS=0`), then checks:
#   - both cards carry ~4.2 / ~4.6 GB of model weights
#   - greedy output matches the single-GPU golden (sha256 d70d53cc...)
#   - no reserve/alloc/Compute errors
#
# Usage: scripts/test-split-gpu.sh [slots: 2|4] [port] [depth]
#   slots=2 -> pool 131072, per-slot 65536 (R2)
#   slots=4 -> pool 737280, per-slot 184320 (R3, all-VRAM 4.15GB/card weights + 3.4GB/card KV)
set -euo pipefail

SLOTS="${1:-2}"
PORT="${2:-8385}"
DEPTH="${3:-4722}"
MODEL="${VITRIOL_MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/kvtier-test-split-$$"
LOGDIR="/scratch/builds/dream-engine-logs"
LOG="$LOGDIR/test-split-gpu-$$.log"
PIDFILE="$SAVE/pid"
GOLDEN_SHA="d70d53cc5f3acfddefd9cad24e8eb98325e484ccc0682a70781ec2e8ada1c31e"

if [[ "$SLOTS" == "4" ]]; then
    POOL=737280
    SLOT_CTX=184320
else
    POOL=131072
    SLOT_CTX=65536
fi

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
mkdir -p "$LOGDIR" "$SAVE"

env -u CUDA_VISIBLE_DEVICES \
    VITRIOL_KV_VRAM_CELLS=0 \
    VITRIOL_INKLING_BANDED_DECODE=1 \
    VITRIOL_INKLING_BANDED_LOG=1 \
    VITRIOL_GPU_SM_CAP="${VITRIOL_GPU_SM_CAP:-0.65,1.0}" \
    LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    "$BIN" -m "$MODEL" -ngl 99 -ts 12,13 -c "$POOL" --host 127.0.0.1 --port "$PORT" \
    --parallel "$SLOTS" --kv-unified-per-slot "$SLOT_CTX" \
    --slot-save-path "$SAVE" --cache-ram 256 --slots --metrics --load-mode none -t 4 \
    --cache-type-k q4_0 --cache-type-v q4_0 -fa on --alias "Lapis Occultus" \
    --reasoning off --no-reasoning-preserve --checkpoint-min-step 8192 --ctx-checkpoints 1 \
    --kv-unified --no-cache-idle-slots --ubatch-size "${VITRIOL_TEST_UBATCH:-256}" > "$LOG" 2>&1 &
echo $! > "$PIDFILE"

h=""
for _ in $(seq 1 90); do
    h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    [[ "$h" == *'"ok"'* ]] && break
    sleep 2
done
if [[ "$h" != *'"ok"'* ]]; then
    echo "FAIL: split server did not become healthy (log: $LOG)" >&2
    tail -20 "$LOG" >&2
    exit 1
fi

# Startup topology + SM-cap observability lines must be visible in the log.
grep -aq "split topology: " "$LOG" || { echo "FAIL: missing split topology log line" >&2; tail -20 "$LOG" >&2; exit 1; }
grep -aq "split device 0" "$LOG" || { echo "FAIL: missing device 0 split line" >&2; exit 1; }
grep -aq "SM cap 0.65 applied" "$LOG" || { echo "FAIL: GPU0 SM cap not confirmed applied" >&2; tail -20 "$LOG" >&2; exit 1; }
python3 - "$PORT" <<'PYP'
import json, sys, urllib.request
port = int(sys.argv[1])
props = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/props", timeout=30).read())
sp = props.get("split")
assert sp and len(sp.get("devices", [])) >= 2, sp
assert sp["n_phys_layers"] == 24 and sp["n_visits"] == 48, sp
d0, d1 = sp["devices"][0], sp["devices"][1]
assert d0["physical_layers"] == 12 and d1["physical_layers"] == 12, sp
assert d0["full_attn_visits"] == 4 and d1["full_attn_visits"] == 4, sp
assert abs(d0["sm_cap_requested"] - 0.65) < 1e-4 and d0["sm_cap_applied"] is True, d0
assert abs(d1["sm_cap_requested"] - 1.0) < 1e-4 and d1["sm_cap_applied"] is False, d1
print(f"props split: {sp['n_phys_layers']}L {sp['n_visits']}v hops={sp['hops']} cap0={d0['sm_cap_effective']:.2f} applied={d0['sm_cap_applied']}")
PYP
read -r M0 M1 < <(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | paste -sd' ')
echo "memory MiB: gpu0=$M0 gpu1=$M1 (slots=$SLOTS pool=$POOL)"
if (( M0 < 3000 || M1 < 3000 )); then
    echo "FAIL: weights are not split across both GPUs" >&2
    exit 1
fi

python3 - "$PORT" "$DEPTH" "$GOLDEN_SHA" <<'PY'
import hashlib, json, subprocess, sys, threading, time, urllib.request
port, depth, golden = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]

def ask(prompt, npred, slot=0, out=None):
    body = json.dumps({"prompt": prompt, "n_predict": npred, "temperature": 0, "seed": 777,
                       "stream": False, "id_slot": slot, "cache_prompt": False, "ignore_eos": True}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/completion", data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        result = json.loads(r.read())
    if out is not None:
        out["result"] = result
    return result

p_golden = "Write a short paragraph about the number seven. " * 12
d = ask(p_golden, 32, slot=0)
digest = hashlib.sha256(d["content"].encode()).hexdigest()
if digest != golden:
    print(f"FAIL: greedy output sha256 {digest} != golden {golden}", file=sys.stderr)
    print("output:", repr(d["content"]), file=sys.stderr)
    raise SystemExit(1)
t = d["timings"]
print(f"parity: MATCH sha256={digest[:12]}… decode={t['predicted_per_second']:.2f} t/s")

base = "The quick brown fox jumps over the lazy dog while the river flows quietly past the old stone bridge. "
prompt = "Split depth check. " + base * max(1, round(depth / 22.0))
out = {}
th = threading.Thread(target=ask, args=(prompt, 8, 0, out), daemon=True)
th.start()
samples = []
while th.is_alive():
    try:
        text = subprocess.run(
            ["nvidia-smi", "--query-gpu=index,pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5, check=True).stdout
        for line in text.strip().splitlines():
            parts = [int(x.strip()) for x in line.split(",")]
            if len(parts) == 5:
                samples.append(parts)
    except Exception:
        pass
    time.sleep(0.25)
th.join()
if "result" not in out:
    print("FAIL: depth request failed", file=sys.stderr); raise SystemExit(1)
d2 = out["result"]; t2 = d2["timings"]
print(f"depth: prompt_n={d2['tokens_evaluated']} prefill={t2['prompt_per_second']:.1f} t/s decode={t2['predicted_per_second']:.2f} t/s")
if not samples:
    print("FAIL: no PCIe samples collected under load", file=sys.stderr); raise SystemExit(1)
for idx in sorted({s[0] for s in samples}):
    card = [s for s in samples if s[0] == idx]
    worst_gen = min(s[1] for s in card); max_gen = max(s[2] for s in card)
    worst_w = min(s[3] for s in card); max_w = max(s[4] for s in card)
    print(f"pcie: GPU{idx} gen {worst_gen}/{max_gen} width {worst_w}/{max_w} ({len(card)} samples)")
    if worst_gen < max_gen or worst_w < max_w:
        print(f"FAIL: GPU{idx} PCIe link degraded under load", file=sys.stderr); raise SystemExit(1)
PY

if grep -aqE "failed to reserve|failed to allocate CUDA|Compute error|not implemented|GGML_ASSERT|abort" "$LOG"; then
    echo "FAIL: error in split log ($LOG)" >&2
    grep -aE "failed to reserve|failed to allocate CUDA|Compute error|not implemented|GGML_ASSERT|abort" "$LOG" | tail -5 >&2
    exit 1
fi
echo "PASS: two-GPU split server (slots=$SLOTS, log: $LOG)"
