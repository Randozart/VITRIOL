#!/usr/bin/env bash
# Stage 3 prefill-quantum scratch probe (slow-decode plan + tolerance gate).
# Runs decode slot0 beside prefill slot1 on one card for each
# VITRIOL_PREFILL_CHUNK_WHEN_DECODE value, printing t/s + classified parity.
# Refuses while production engines run. Scratch-only; no production calls.
#
# Usage: scripts/test-prefill-quantum.sh [values...] (default: 0 128 64 32)
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8386),
#      VITRIOL_TEST_SM_CAP (optional, e.g. 0.65),
#      VITRIOL_TEST_VRAM_CELLS (default 0),
#      VITRIOL_TEST_CACHE_RAM (default 512),
#      VITRIOL_TEST_CACHE_IDLE (default on),
#      VITRIOL_TEST_CTX (default 65536),
#      VITRIOL_TEST_SLOT_CTX (default 32768),
#      VITRIOL_QUANTUM_REPEAT (default 1; final gate uses 2)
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
REPEAT="${VITRIOL_QUANTUM_REPEAT:-1}"
CACHE_FLAG="--cache-idle-slots"
[[ "$CACHE_IDLE" == "off" ]] && CACHE_FLAG="--no-cache-idle-slots"
if [[ -n "$SM_CAP" ]]; then export VITRIOL_GPU_SM_CAP="$SM_CAP"; else unset VITRIOL_GPU_SM_CAP; fi
if [[ ! "$REPEAT" =~ ^[1-9][0-9]*$ ]]; then echo "invalid VITRIOL_QUANTUM_REPEAT=$REPEAT" >&2; exit 2; fi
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

OUT_JSON="/scratch/test-prefill-quantum-result.json"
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
    python3 - "$ROOT" "$PORT" "$VALUE" "$REPEAT" "$OUT_JSON" <<'PY'
import json, sys, threading, time, urllib.request, os, hashlib
root, port_s, value_s, repeat_s, out_path = sys.argv[1:6]
sys.path.insert(0, os.path.join(root, "scripts"))
import parity_metrics as pm
port = int(port_s); value = int(value_s); repeat = int(repeat_s)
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
        "n_probs": 5, "stream": False, "id_slot": slot, "cache_prompt": False, "ignore_eos": True})
det_prompt = "deterministic repeat check. " * 20 + " The capital of France is"
det_a = ask(0, det_prompt, n_predict=4)
det_b = ask(0, det_prompt, n_predict=4)
try:
    det_ok = pm.same_path_equal(pm.extract_trace(det_a), pm.extract_trace(det_b))
except ValueError as exc:
    raise SystemExit(f"FAIL: missing logprob trace in deterministic repeat value {value}: {exc}")
if not det_ok:
    raise SystemExit(f"FAIL: deterministic same-path repeat mismatch for value {value}")
print("value", value, "deterministic_same_path_repeat=OK", flush=True)
for rep in range(repeat):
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
    try:
        dt = pm.extract_trace(d)
        pt = pm.extract_trace(p)
    except ValueError as exc:
        raise SystemExit(f"FAIL: missing logprob trace for value {value} rep {rep}: {exc}")
    row = {
        "value": value,
        "repeat": rep,
        "det_same_path_ok": det_ok,
        "decode_tps": tps(d, "predicted_per_second"),
        "prefill_tps": tps(p, "prompt_per_second"),
        "decode_content": d.get("content", ""),
        "decode_sha": hashlib.sha256(d.get("content", "").encode()).hexdigest()[:16],
        "prefill_content": p.get("content", ""),
        "prefill_sha": hashlib.sha256(p.get("content", "").encode()).hexdigest()[:16],
        "decode_trace": dt,
        "prefill_trace": pt,
    }
    with open(out_path, "a") as f:
        f.write(json.dumps(row) + "\n")
    print("value", value, "rep", rep, "decode_tps", row["decode_tps"], "prefill_tps", row["prefill_tps"],
          "sha", row["decode_sha"], row["prefill_sha"], flush=True)
PY
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
    PID=""
    sleep 1
done

python3 - "$ROOT" "$OUT_JSON" <<'PY'
import json, sys, os
root, out_path = sys.argv[1:3]
sys.path.insert(0, os.path.join(root, "scripts"))
import parity_metrics as pm
rows = [json.loads(line) for line in open(out_path) if line.strip()]
if not rows:
    raise SystemExit("FAIL: no result rows")
by_value = {}
for row in rows:
    by_value.setdefault(row["value"], []).append(row)
if 0 not in by_value:
    raise SystemExit("FAIL: baseline value 0 not in matrix")
base = by_value[0][0]
base_sem = pm.semantic_check("contains", base["prefill_content"], "Paris")
if not base_sem:
    raise SystemExit(f"FAIL: baseline prefill semantic check failed: {base['prefill_content']!r}")
failed = False
for value, value_rows in sorted(by_value.items()):
    for row in value_rows:
        if not row.get("det_same_path_ok"):
            raise SystemExit(f"FAIL: deterministic repeat check missing/failed at value {value}")
        dv = pm.compare_traces(base["decode_trace"], row["decode_trace"])
        pv = pm.compare_traces(base["prefill_trace"], row["prefill_trace"])
        sem = pm.semantic_check("contains", row["prefill_content"], "Paris")
        d_ok = pm.verdict_passes(dv)
        p_ok = pm.verdict_passes(pv, [sem])
        print("parity value", value, "rep", row["repeat"], "decode", dv["status"], "prefill", pv["status"],
              "semantic", sem, "decode_detail", {k: dv[k] for k in dv if k != "status"},
              "prefill_detail", {k: pv[k] for k in pv if k != "status"})
        if not (d_ok and p_ok):
            failed = True
    vals = value_rows
    print("summary value", value, "decode_tps_mean",
          round(sum(r["decode_tps"] for r in vals)/len(vals), 2),
          "prefill_tps_mean", round(sum(r["prefill_tps"] for r in vals)/len(vals), 2))
if failed:
    raise SystemExit("FAIL: tolerance gate failed")
print("PASS: test-prefill-quantum tolerance (single-slot repeat exact, concurrent outputs exact/near_tie + semantic)")
PY
echo "result: $OUT_JSON"
