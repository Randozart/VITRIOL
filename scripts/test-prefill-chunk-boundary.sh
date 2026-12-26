#!/usr/bin/env bash
# Scratch prefill-chunk boundary sweep (plan 2026-12-26 2250 Stage 1).
# Pure prefill across chunk shapes 16..256 with VITRIOL_PERF_TRACE=1 to locate
# the Escha attention path boundary at n_tokens=32 and measure us/token beyond
# it, with per-shape GPU temperature capture. No production calls.
#
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8388),
#      VITRIOL_BOUNDARY_SHAPES (default "16 32 40 48 64 128 256"),
#      VITRIOL_BOUNDARY_PROMPT_REPS (default 192).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8388}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
UBATCHES="${VITRIOL_BOUNDARY_SHAPES:-16 32 40 48 64 128 256}"
REPS="${VITRIOL_BOUNDARY_PROMPT_REPS:-192}"
COOL_C="${VITRIOL_BOUNDARY_COOL_C:-72}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
OUT_JSONL="/scratch/test-prefill-chunk-boundary-result.jsonl"
LOGDIR="/scratch/builds/dream-engine-logs"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-prefill-chunk-boundary: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-prefill-chunk-boundary: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

mkdir -p "$LOGDIR"
: > "$OUT_JSONL"
for UB in $UBATCHES; do
    [[ "$UB" =~ ^[0-9]+$ ]] || { echo "invalid ubatch size: $UB" >&2; exit 2; }
    for _ in $(seq 1 90); do
        t=$(nvidia-smi -i "$DEVICE" --query-gpu=temperature.gpu --format=csv,noheader,nounits 2>/dev/null | cut -d. -f1 | tr -d ' ')
        [[ -z "$t" || "$t" -le "$COOL_C" ]] && break
        sleep 2
    done
    SAVE="/scratch/vitriol-test-chunk-bound-${UB}-$$"
    LOG="$LOGDIR/test-prefill-chunk-boundary-${UB}-$$.log"
    mkdir -p "$SAVE"
    env CUDA_VISIBLE_DEVICES="$DEVICE" VITRIOL_KV_VRAM_CELLS=0 VITRIOL_PERF_TRACE=1 \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 32768 --host 127.0.0.1 --port "$PORT" \
        --parallel 1 --kv-unified-per-slot 16384 --slot-save-path "$SAVE" \
        --cache-ram 512 --slots --metrics --load-mode none -t 4 \
        --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified \
        --no-cache-idle-slots --ubatch-size "$UB" >"$LOG" 2>&1 &
    PID=$!
    clean_one() { kill "$PID" 2>/dev/null || true; for _ in $(seq 1 30); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done; rm -rf "$SAVE"; }
    trap clean_one EXIT
    h=""
    for _ in $(seq 1 90); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && break
        sleep 2
    done
    if [[ "$h" != *'"ok"'* ]]; then
        echo "server not healthy for ubatch=$UB (log: $LOG)" >&2
        tail -20 "$LOG" >&2
        exit 1
    fi
    TEMPFILE="/tmp/chunk-boundary-temp-$$.txt"
    : > "$TEMPFILE"
    TMPBEFORE="$(nvidia-smi -i "$DEVICE" --query-gpu=temperature.gpu --format=csv,noheader,nounits 2>/dev/null | tr -d ' ' || echo '')"
    ( while :; do nvidia-smi -i "$DEVICE" --query-gpu=temperature.gpu --format=csv,noheader,nounits 2>/dev/null | tr -d ' ' >> "$TEMPFILE"; echo >> "$TEMPFILE"; sleep 2; done ) &
    SAMP_PID=$!
    RESULT="$(python3 - "$PORT" "$REPS" <<'PY'
import json, sys, urllib.request
port=int(sys.argv[1]); reps=int(sys.argv[2])
sentence=("The quick brown fox jumps over the lazy dog while the river flows "
          "quietly past the old stone bridge and the wind moves through the trees. ")
prompt=f"chunk efficiency probe. {sentence*reps} The capital of France is"
body={"prompt":prompt,"n_predict":1,"temperature":0,"seed":777,"stream":False,
      "id_slot":0,"cache_prompt":False,"ignore_eos":True}
req=urllib.request.Request(f"http://127.0.0.1:{port}/completion",
    data=json.dumps(body).encode(),headers={"Content-Type":"application/json"})
with urllib.request.urlopen(req,timeout=1800) as r:
    d=json.loads(r.read())
t=d.get("timings") or {}
print(json.dumps({
    "prompt_n": int(t.get("prompt_n") or 0),
    "prompt_tps": round(float(t.get("prompt_per_second") or 0.0), 2),
    "predicted_n": int(t.get("predicted_n") or 0),
    "content": d.get("content", ""),
}))
PY
)"
    kill "$SAMP_PID" 2>/dev/null || true
    TMPAFTER="$(nvidia-smi -i "$DEVICE" --query-gpu=temperature.gpu --format=csv,noheader,nounits 2>/dev/null | tr -d ' ' || echo '')"
    TEMPEAK="$(sort -n "$TEMPFILE" 2>/dev/null | tail -1)"
    rm -f "$TEMPFILE"
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
    rm -rf "$SAVE"
    trap - EXIT
    if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOG"; then
        echo "engine error for ubatch=$UB (log: $LOG)" >&2
        exit 1
    fi
    python3 - "$OUT_JSONL" "$UB" "$LOG" "$RESULT" "$DEVICE" "$TMPBEFORE" "$TEMPEAK" "$TMPAFTER" <<'PY'
import json, re, sys
out, ub, log, raw, dev, tbefore, tpeak, tafter = sys.argv[1:9]
res = json.loads(raw)
server=[]; ubatch=[]
with open(log, errors="replace") as f:
    for line in f:
        if "[vitriol-perf]" not in line:
            continue
        kv = dict(re.findall(r"(\w+)=([^\s]+)", line))
        if kv.get("phase") == "server":
            server.append(int(kv.get("decode_us", 0)))
        elif kv.get("phase") == "ubatch":
            ubatch.append({
                "n_tokens": int(kv.get("n_tokens", 0)),
                "build_us": int(kv.get("build_us", 0)),
                "input_us": int(kv.get("input_us", 0)),
                "compute_us": int(kv.get("compute_us", 0)),
                "total_us": int(kv.get("total_us", 0)),
            })
def intval(x):
    try:
        return int(x)
    except (TypeError, ValueError):
        return None
def degval(x):
    try:
        return round(float(x), 1)
    except (TypeError, ValueError):
        return None
def mean(xs):
    return round(sum(xs) / len(xs), 1) if xs else 0.0
doc = {
    "ubatch": int(ub),
    "gpu": intval(dev),
    "temp_before_c": degval(tbefore),
    "temp_peak_c": degval(tpeak),
    "temp_after_c": degval(tafter),
    "ubatch_over_32_graphs": sum(1 for u in ubatch if u["n_tokens"] > 32),
    "log": log,
    "prompt_n": res["prompt_n"],
    "prompt_tps": res["prompt_tps"],
    "predicted_n": res["predicted_n"],
    "server_decode_us_mean": mean(server),
    "ubatch_count": len(ubatch),
    "ubatch_tokens_max": max((u["n_tokens"] for u in ubatch), default=0),
    "build_us_mean": mean([u["build_us"] for u in ubatch]),
    "input_us_mean": mean([u["input_us"] for u in ubatch]),
    "compute_us_mean": mean([u["compute_us"] for u in ubatch]),
    "total_us_mean": mean([u["total_us"] for u in ubatch]),
    "us_per_token_mean": round(
        sum(u["total_us"] for u in ubatch) / max(1, sum(u["n_tokens"] for u in ubatch)), 2
    ),
}
with open(out, "a") as f:
    f.write(json.dumps(doc) + "\n")
print(f"ubatch={ub} prompt_n={doc['prompt_n']} prompt_tps={doc['prompt_tps']} "
      f"graphs={doc['ubatch_count']} over32={doc['ubatch_over_32_graphs']} "
      f"tokens_max={doc['ubatch_tokens_max']} build_us={doc['build_us_mean']} "
      f"compute_us={doc['compute_us_mean']} us/token={doc['us_per_token_mean']} "
      f"temp={doc['temp_before_c']}->{doc['temp_peak_c']}->{doc['temp_after_c']}", flush=True)
PY
done
echo "PASS: test-prefill-chunk-boundary (result: $OUT_JSONL)"
