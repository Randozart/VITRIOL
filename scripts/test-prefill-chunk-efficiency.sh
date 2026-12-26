#!/usr/bin/env bash
# Scratch prefill-chunk efficiency sweep (plan 2026-12-26 2043 Stage 0).
# Runs pure prefill (no concurrent decode slot) at several ubatch sizes with
# VITRIOL_PERF_TRACE=1, logging prompt throughput and per-ubatch graph timing
# to distinguish small-chunk overhead / Escha MoE underfill from scheduling.
# Refuses while production engines run; no production calls.
#
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8387),
#      VITRIOL_CHUNK_UBATCHES (default "16 24 32 48 64 128 256"),
#      VITRIOL_CHUNK_PROMPT_REPS (default 192).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8387}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
UBATCHES="${VITRIOL_CHUNK_UBATCHES:-16 24 32 48 64 128 256}"
REPS="${VITRIOL_CHUNK_PROMPT_REPS:-192}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
OUT_JSONL="/scratch/test-prefill-chunk-efficiency-result.jsonl"
LOGDIR="/scratch/builds/dream-engine-logs"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-prefill-chunk-efficiency: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-prefill-chunk-efficiency: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

mkdir -p "$LOGDIR"
: > "$OUT_JSONL"
for UB in $UBATCHES; do
    [[ "$UB" =~ ^[0-9]+$ ]] || { echo "invalid ubatch size: $UB" >&2; exit 2; }
    SAVE="/scratch/vitriol-test-chunk-eff-${UB}-$$"
    LOG="$LOGDIR/test-prefill-chunk-efficiency-${UB}-$$.log"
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
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
    rm -rf "$SAVE"
    trap - EXIT
    if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOG"; then
        echo "engine error for ubatch=$UB (log: $LOG)" >&2
        exit 1
    fi
    python3 - "$OUT_JSONL" "$UB" "$LOG" "$RESULT" <<'PY'
import json, re, sys
out, ub, log, raw = sys.argv[1:5]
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
def mean(xs):
    return round(sum(xs) / len(xs), 1) if xs else 0.0
doc = {
    "ubatch": int(ub),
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
      f"ubatch_graphs={doc['ubatch_count']} tokens_max={doc['ubatch_tokens_max']} "
      f"build_us={doc['build_us_mean']} compute_us={doc['compute_us_mean']} "
      f"us/token={doc['us_per_token_mean']}", flush=True)
PY
done
echo "PASS: test-prefill-chunk-efficiency (result: $OUT_JSONL)"
