#!/usr/bin/env bash
# Stage 3 prefill-quantum scratch probe (slow-decode plan).
# Runs decode slot0 beside prefill slot1 on one card for each
# VITRIOL_PREFILL_CHUNK_WHEN_DECODE value, printing t/s + output parity.
# Refuses while production engines run. Scratch-only; no production calls.
#
# Usage: scripts/test-prefill-quantum.sh [values...] (default: 0 128 64 32)
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8386),
#      VITRIOL_TEST_SM_CAP (optional, e.g. 0.65),
#      VITRIOL_TEST_VRAM_CELLS (default 0),
#      VITRIOL_TEST_CACHE_RAM (default 512),
#      VITRIOL_TEST_CACHE_IDLE (default on),
#      VITRIOL_TEST_CTX (default 65536),
#      VITRIOL_TEST_SLOT_CTX (default 32768)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8386}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SM_CAP="${VITRIOL_TEST_SM_CAP:-}"
VRAM_CELLS="${VITRIOL_TEST_VRAM_CELLS:-0}"
CACHE_RAM="${VITRIOL_TEST_CACHE_RAM:-512}"
CACHE_IDLE="${VITRIOL_TEST_CACHE_IDLE:-on}"
CTX="${VITRIOL_TEST_CTX:-65536}"
SLOT_CTX="${VITRIOL_TEST_SLOT_CTX:-32768}"
CACHE_FLAG="--cache-idle-slots"
[[ "$CACHE_IDLE" == "off" ]] && CACHE_FLAG="--no-cache-idle-slots"
if [[ -n "$SM_CAP" ]]; then export VITRIOL_GPU_SM_CAP="$SM_CAP"; else unset VITRIOL_GPU_SM_CAP; fi
VALUES=("$@")
if [[ ${#VALUES[@]} -eq 0 ]]; then VALUES=(0 128 64 32); fi

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-prefill-quantum: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-prefill-quantum: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

BASE="/scratch/vitriol-test-quantum-$$"
mkdir -p "$BASE" /scratch/builds/dream-engine-logs
PID=""
cleanup() {
    [[ -n "$PID" ]] && kill "$PID" 2>/dev/null || true
    sleep 1
    rm -rf "$BASE"
}
trap cleanup EXIT

OUT_JSON="/scratch/test-prefill-quantum-$$.json"
: > "$OUT_JSON"
for VALUE in "${VALUES[@]}"; do
    SAVE="$BASE/save-$VALUE"
    LOG="/scratch/builds/dream-engine-logs/test-prefill-quantum-${VALUE}-$$.log"
    mkdir -p "$SAVE"
    env CUDA_VISIBLE_DEVICES="$DEVICE" \
        VITRIOL_KV_VRAM_CELLS="$VRAM_CELLS" \
        VITRIOL_PREFILL_CHUNK_WHEN_DECODE="$VALUE" \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c "$CTX" --host 127.0.0.1 --port "$PORT" \
        --parallel 2 --kv-unified-per-slot "$SLOT_CTX" --slot-save-path "$SAVE" \
        --cache-ram "$CACHE_RAM" --slots --metrics --load-mode none -t 4 \
        --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified \
        "$CACHE_FLAG" --ubatch-size 256 >"$LOG" 2>&1 &
    PID=$!
    h=""
    for _ in $(seq 1 90); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && break
        sleep 2
    done
    if [[ "$h" != *'"ok"'* ]]; then
        echo "server did not become healthy for value $VALUE (log: $LOG)" >&2
        tail -20 "$LOG" >&2
        exit 1
    fi
    python3 - "$PORT" "$VALUE" "$OUT_JSON" <<'PY'
import json, sys, threading, time, urllib.request
port = int(sys.argv[1]); value = sys.argv[2]; out_path = sys.argv[3]
base = f"http://127.0.0.1:{port}"
sentence = (
    "The quick brown fox jumps over the lazy dog while the river flows "
    "quietly past the old stone bridge and the wind moves through the trees. "
)
def post(body):
    req = urllib.request.Request(base + "/completion", data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.loads(r.read())
def ask(slot, prompt, n_predict):
    return post({"prompt": prompt, "n_predict": n_predict, "temperature": 0, "seed": 777,
        "stream": False, "id_slot": slot, "cache_prompt": False, "ignore_eos": True})
result = {}
def run_decode():
    result["decode"] = ask(0, "short decode probe. " * 4, n_predict=120)
def run_prefill():
    time.sleep(0.7)
    result["prefill"] = ask(1, f"probe 8000. " + sentence * 320 + " The capital of France is", n_predict=8)
t1 = threading.Thread(target=run_decode); t2 = threading.Thread(target=run_prefill)
t1.start(); t2.start(); t1.join(); t2.join()
d = result["decode"]; p = result["prefill"]
def tps(doc, k):
    t = doc.get("timings") or {}
    return round(float(t.get(k) or 0.0), 2)
row = {
    "value": int(value),
    "decode_tps": tps(d, "predicted_per_second"),
    "prefill_tps": tps(p, "prompt_per_second"),
    "decode_content_sha": __import__("hashlib").sha256(d.get("content", "").encode()).hexdigest()[:16],
    "prefill_content_sha": __import__("hashlib").sha256(p.get("content", "").encode()).hexdigest()[:16],
    "decode_even": d.get("content", "")[:40],
    "prefill_even": p.get("content", "")[:40],
}
with open(out_path, "a") as f:
    f.write(json.dumps(row) + "\n")
print("value", value, "decode_tps", row["decode_tps"], "prefill_tps", row["prefill_tps"],
      "sha", row["decode_content_sha"], row["prefill_content_sha"])
PY
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
    PID=""
    sleep 1
done

python3 - "$OUT_JSON" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
base = next((r for r in rows if r["value"] == 0), rows[0])
print("value decode_tps prefill_tps parity")
ok = True
for r in rows:
    same = (r["decode_content_sha"] == base["decode_content_sha"] and
            r["prefill_content_sha"] == base["prefill_content_sha"])
    ok = ok and same
    print(r["value"], r["decode_tps"], r["prefill_tps"], "OK" if same else "DIFF",
          r["decode_content_sha"], r["prefill_content_sha"])
if not ok:
    raise SystemExit("parity mismatch across quantum values")
print("PASS: test-prefill-quantum parity")
PY
rm -f "$OUT_JSON"
