#!/usr/bin/env bash
# Scratch speculative decoding feasibility spike with tolerance/semantic gate.
# Compares baseline vs existing ngram spec types on one card with no downloads
# and no profile changes. Same-path repeats must be exact; cross-path parity
# uses top-logprob tolerance + semantic check; ngram_simple must gain >=5%
# decode on the repetitive prompt to pass.
#
# Env: VITRIOL_TEST_DEVICE=1, VITRIOL_TEST_PORT=8389,
#      VITRIOL_SPIKE_PROMPT_TOKENS=4000, VITRIOL_SPIKE_MIN_GAIN=1.05
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8389}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
TOKENS="${VITRIOL_SPIKE_PROMPT_TOKENS:-4000}"
MIN_GAIN="${VITRIOL_SPIKE_MIN_GAIN:-1.05}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/vitriol-test-spec-spike-$$"
LOGDIR="/scratch/builds/dream-engine-logs"
OUT_JSON="/scratch/test-speculative-spike-result.json"
PIDFILE="$SAVE/pid"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-speculative-spike: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-speculative-spike: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

mkdir -p "$SAVE" "$LOGDIR"
cleanup() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        for _ in $(seq 1 30); do kill -0 "$(cat "$PIDFILE")" 2>/dev/null || break; sleep 0.5; done
    fi
    rm -rf "$SAVE"
}
trap cleanup EXIT

run_arm() {
    local name="$1"; shift
    local log="$LOGDIR/test-speculative-spike-${name}-$$.log"
    local save="$SAVE/$name"
    mkdir -p "$save"
    env CUDA_VISIBLE_DEVICES="$DEVICE" \
        VITRIOL_KV_VRAM_CELLS=0 \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 131072 --host 127.0.0.1 --port "$PORT" \
        --parallel 2 --kv-unified-per-slot 65536 --slot-save-path "$save" \
        --cache-ram 1024 --slots --metrics --load-mode none -t 4 \
        --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified \
        --no-cache-idle-slots --ubatch-size 256 "$@" >"$log" 2>&1 &
    echo $! >"$PIDFILE"
    local h=""
    for _ in $(seq 1 120); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && break
        sleep 2
    done
    if [[ "$h" != *'"ok"'* ]]; then
        echo "arm $name server did not become healthy (log $log)" >&2
        tail -20 "$log" >&2
        exit 1
    fi
    local raw
    raw="$(python3 - "$ROOT" "$PORT" "$TOKENS" <<'PY'
import hashlib, json, os, sys, urllib.request
root = sys.argv[1]; port = int(sys.argv[2]); tokens = int(sys.argv[3])
sys.path.insert(0, os.path.join(root, "scripts"))
import parity_metrics as pm
base = f"http://127.0.0.1:{port}"
SENT = ("The quick brown fox jumps over the lazy dog while the river flows "
        "quietly past the old stone bridge and the wind moves through the trees. ")
reps = max(1, round(tokens / 25.0))
prompt = f"spec spike {tokens}. " + SENT * reps + " Repeat the sentence exactly twice:"
def ask():
    body = json.dumps({"prompt": prompt, "n_predict": 64, "temperature": 0,
                       "seed": 777, "n_probs": 5, "stream": False, "id_slot": 0,
                       "cache_prompt": False, "ignore_eos": True}).encode()
    req = urllib.request.Request(base + "/completion", data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.loads(r.read())
repeats = []
for _ in range(2):
    d = ask()
    t = d.get("timings") or {}
    try:
        trace = pm.extract_trace(d)
        trace_error = None
    except ValueError as exc:
        trace = None
        trace_error = str(exc)
    repeats.append({
        "content": d.get("content", ""),
        "sha": hashlib.sha256((d.get("content") or "").encode()).hexdigest()[:16],
        "prompt_n": int(t.get("prompt_n") or 0),
        "predicted_n": int(t.get("predicted_n") or 0),
        "prompt_tps": round(float(t.get("prompt_per_second") or 0.0), 2),
        "decode_tps": round(float(t.get("predicted_per_second") or 0.0), 2),
        "trace": trace,
        "trace_error": trace_error,
    })
print(json.dumps(repeats))
PY
)"
    kill "$(cat "$PIDFILE")" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 "$(cat "$PIDFILE")" 2>/dev/null || break; sleep 0.5; done
    rm -f "$PIDFILE"
    if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$log"; then
        echo "arm $name engine error (log $log)" >&2
        exit 1
    fi
    python3 - "$OUT_JSON" "$name" "$raw" "$log" <<'PY'
import json, sys
out_path, name, raw, log = sys.argv[1:5]
repeats = json.loads(raw)
doc = {"arm": name, "log": log, "repeats": repeats,
       "prompt_tps": round(sum(r["prompt_tps"] for r in repeats) / len(repeats), 2),
       "decode_tps": round(sum(r["decode_tps"] for r in repeats) / len(repeats), 2),
       "content": repeats[0]["content"], "sha": repeats[0]["sha"]}
with open(out_path, "a") as f:
    f.write(json.dumps(doc) + "\n")
print(name, doc["sha"], "prompt_n", repeats[0]["prompt_n"], "predicted_n", repeats[0]["predicted_n"],
      "prompt_tps", doc["prompt_tps"], "decode_tps", doc["decode_tps"], flush=True)
PY
}

: > "$OUT_JSON"
run_arm baseline
run_arm ngram_simple --spec-type ngram-simple
run_arm ngram_mod --spec-type ngram-mod

python3 - "$ROOT" "$OUT_JSON" "$MIN_GAIN" <<'PY'
import json, sys, os
root, path, gain_s = sys.argv[1:4]
min_gain = float(gain_s)
sys.path.insert(0, os.path.join(root, "scripts"))
import parity_metrics as pm
rows = [json.loads(line) for line in open(path) if line.strip()]
by_arm = {row["arm"]: row for row in rows}
base = by_arm["baseline"]

def arm_trace_complete(row):
    return all(r.get("trace") and not r.get("trace_error") for r in row["repeats"])

def arm_repeat_ok(row):
    reps = row["repeats"]
    return len(reps) == 2 and arm_trace_complete(row) and pm.same_path_equal(reps[0]["trace"], reps[1]["trace"])

if not arm_trace_complete(base):
    raise SystemExit("FAIL CLOSED: baseline logprob trace incomplete")
if not arm_repeat_ok(base):
    raise SystemExit("FAIL: same-path repeat mismatch in baseline")
base_ok = pm.semantic_check("contains", base["content"], "quick brown fox")
if not base_ok:
    raise SystemExit("FAIL: baseline semantic check failed")
print("baseline: complete traces, exact repeat, semantic OK")
failed = False
for arm in ("ngram_simple", "ngram_mod"):
    row = by_arm[arm]
    gain = row["decode_tps"] / base["decode_tps"] if base["decode_tps"] > 0 else 0.0
    sem = pm.semantic_check("contains", row["content"], "quick brown fox")
    if not arm_trace_complete(row):
        print(f"{arm:14s} trace_error semantic={sem} decode_tps={row['decode_tps']} gain={gain:.3f} "
              f"content_match={row['content'] == base['content']}")
        print(f"REJECT: {arm} lacks complete target top-logprob traces (fail closed)")
        if arm == "ngram_simple":
            failed = True
        continue
    if not arm_repeat_ok(row):
        print(f"{arm:14s} repeat_mismatch semantic={sem} decode_tps={row['decode_tps']} gain={gain:.3f}")
        print(f"REJECT: {arm} same-path repeat is not exact")
        if arm == "ngram_simple":
            failed = True
        continue
    verdict = pm.compare_traces(base["repeats"][0]["trace"], row["repeats"][0]["trace"])
    ok = pm.verdict_passes(verdict, [base_ok, sem])
    detail = {k: v for k, v in verdict.items() if k != "status"}
    print(f"{arm:14s} {verdict['status']:8s} semantic={sem} parity_ok={ok} "
          f"decode_tps={row['decode_tps']} gain={gain:.3f} detail={detail}")
    if arm == "ngram_simple":
        if not ok:
            print("REJECT: ngram_simple failed tolerance/semantic parity")
            failed = True
        if gain < min_gain:
            print(f"REJECT: ngram_simple gain {gain:.3f} below {min_gain}")
            failed = True
    else:
        if not ok:
            print("REJECT: ngram_mod failed tolerance/semantic parity (negative control)")
if failed:
    raise SystemExit("FAIL: ngram_simple acceptance bar not met")
print("PASS: test-speculative-spike tolerance/semantic + ngram_simple gain bar")
PY
echo "PASS: test-speculative-spike (result: $OUT_JSON)"
