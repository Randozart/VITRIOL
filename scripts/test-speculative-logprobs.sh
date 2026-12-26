#!/usr/bin/env bash
# Speculative accepted-token logprob gate (plan 2026-12-26 19:07, I1/I2).
# Starts a scratch ngram-simple server and verifies every emitted token has
# complete target top-k logprobs (pre- and post-sampling), chosen probability
# consistency, draft acceptance > 0, and exact same-path repeats.
#
# Refuses while a production engine is running; scratch-only, no production calls.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8390}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/vitriol-test-spec-logprobs-$$"
LOG="/scratch/builds/dream-engine-logs/test-speculative-logprobs-$$.log"
OUT_JSON="/scratch/test-speculative-logprobs-result.json"
PIDFILE="$SAVE/pid"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-speculative-logprobs: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-speculative-logprobs: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

mkdir -p "$SAVE" /scratch/builds/dream-engine-logs
cleanup() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        for _ in $(seq 1 30); do kill -0 "$(cat "$PIDFILE")" 2>/dev/null || break; sleep 0.5; done
    fi
    rm -rf "$SAVE"
}
trap cleanup EXIT

env CUDA_VISIBLE_DEVICES="$DEVICE" \
    VITRIOL_KV_VRAM_CELLS=0 \
    LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    "$BIN" -m "$MODEL" -ngl 99 -c 32768 --host 127.0.0.1 --port "$PORT" \
    --parallel 2 --kv-unified-per-slot 16384 --slot-save-path "$SAVE" \
    --cache-ram 256 --slots --metrics --load-mode none -t 4 \
    --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
    --spec-type ngram-simple \
    --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
    --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified \
    --no-cache-idle-slots --ubatch-size 256 >"$LOG" 2>&1 &
echo $! >"$PIDFILE"

h=""
for _ in $(seq 1 120); do
    h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    [[ "$h" == *'"ok"'* ]] && break
    sleep 2
done
if [[ "$h" != *'"ok"'* ]]; then
    echo "test-speculative-logprobs server not healthy (log: $LOG)" >&2
    tail -30 "$LOG" >&2
    exit 1
fi

python3 - "$ROOT" "$PORT" "$OUT_JSON" <<'PY'
import hashlib
import json
import os
import sys
import urllib.request

root, port_s, out_path = sys.argv[1:4]
sys.path.insert(0, os.path.join(root, "scripts"))
import parity_metrics as pm

port = int(port_s)
base = f"http://127.0.0.1:{port}"
sentence = (
    "The quick brown fox jumps over the lazy dog while the river flows "
    "quietly past the old stone bridge and the wind moves through the trees. "
)
reps = 320
prompt = f"spec logprob probe. " + sentence * reps + " Repeat the sentence exactly twice:"


def ask(post_sampling: bool):
    body = {
        "prompt": prompt,
        "n_predict": 48,
        "temperature": 0,
        "seed": 777,
        "n_probs": 5,
        "post_sampling_probs": post_sampling,
        "stream": False,
        "id_slot": 0,
        "cache_prompt": False,
        "ignore_eos": True,
    }
    req = urllib.request.Request(
        base + "/completion",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.loads(r.read())


def validate_trace(doc, label, post_sampling):
    trace = pm.extract_trace(doc)
    steps = trace["steps"]
    if not steps:
        raise SystemExit(f"FAIL: {label} trace has no steps")
    for i, step in enumerate(steps):
        top = step.get("top") or []
        if not post_sampling and len(top) < 5:
            raise SystemExit(f"FAIL: {label} step {i} top_logprobs len={len(top)} < 5")
        if post_sampling and len(top) < 1:
            raise SystemExit(f"FAIL: {label} step {i} top_probs is empty")
        if top[0].get("prob", 0.0) <= 0.0:
            raise SystemExit(f"FAIL: {label} step {i} non-positive top probability")
        chosen_id = step.get("id")
        chosen_entry = next((row for row in top if row.get("id") == chosen_id), None)
        if chosen_id is None or chosen_entry is None:
            raise SystemExit(f"FAIL: {label} step {i} chosen id {chosen_id!r} not in top list")
        if post_sampling:
            if abs(float(step["prob"]) - float(chosen_entry["prob"])) > 1e-3:
                raise SystemExit(
                    f"FAIL: {label} step {i} chosen prob {step['prob']} != entry prob {chosen_entry['prob']}"
                )
        else:
            if abs(float(step["logprob"]) - float(chosen_entry["logprob"])) > 1e-3:
                raise SystemExit(
                    f"FAIL: {label} step {i} chosen logprob {step['logprob']} != entry logprob {chosen_entry['logprob']}"
                )
    return trace


pre_a = ask(False)
pre_b = ask(False)
post_a = ask(True)
post_b = ask(True)
pre_trace_a = validate_trace(pre_a, "pre_a", False)
pre_trace_b = validate_trace(pre_b, "pre_b", False)
post_trace_a = validate_trace(post_a, "post_a", True)
post_trace_b = validate_trace(post_b, "post_b", True)
if not pm.same_path_equal(pre_trace_a, pre_trace_b):
    raise SystemExit("FAIL: pre-sampling repeat is not exact")
if not pm.same_path_equal(post_trace_a, post_trace_b):
    raise SystemExit("FAIL: post-sampling repeat is not exact")
if not pm.semantic_check("contains", pre_a.get("content", ""), "quick brown fox"):
    raise SystemExit("FAIL: pre-sampling semantic check failed")
if not pm.semantic_check("contains", post_a.get("content", ""), "quick brown fox"):
    raise SystemExit("FAIL: post-sampling semantic check failed")
out = {
    "pre_steps": len(pre_trace_a["steps"]),
    "post_steps": len(post_trace_a["steps"]),
    "pre_sha": hashlib.sha256(pre_trace_a["content"].encode()).hexdigest()[:16],
    "post_sha": hashlib.sha256(post_trace_a["content"].encode()).hexdigest()[:16],
    "pre_steps_detail": [
        {"id": s["id"], "prob": round(s["prob"], 6), "top": len(s["top"])} for s in pre_trace_a["steps"]
    ],
    "post_steps_detail": [
        {"id": s["id"], "prob": round(s["prob"], 6), "top": len(s["top"])} for s in post_trace_a["steps"]
    ],
}
json.dump(out, open(out_path, "w"), indent=2)
print(
    "PASS: test_speculative_logprobs_complete_topk",
    "pre_steps", out["pre_steps"],
    "post_steps", out["post_steps"],
    "pre_sha", out["pre_sha"],
    "post_sha", out["post_sha"],
)
PY

if grep -aqE "spec token prob index missing|spec post-sampling snapshot missing" "$LOG"; then
    echo "FAIL: engine logged missing speculative probability data (log: $LOG)" >&2
    exit 1
fi
if ! grep -aqE "draft acceptance = [0-9.]+ \([[:space:]]*[1-9][0-9]* accepted" "$LOG"; then
    echo "FAIL: no accepted draft tokens observed in log (log: $LOG)" >&2
    grep -a "draft acceptance" "$LOG" | tail -5 >&2 || true
    exit 1
fi
if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOG"; then
    echo "FAIL: engine error in log $LOG" >&2
    exit 1
fi
echo "PASS: test-speculative-logprobs (result: $OUT_JSON, log: $LOG)"
