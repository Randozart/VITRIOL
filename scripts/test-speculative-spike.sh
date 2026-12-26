#!/usr/bin/env bash
# Scratch speculative decoding feasibility spike (further optimization plan
# Stage 6). Compares baseline vs existing ngram spec types on one card with
# no model downloads and no profile changes. Requires an idle window.
#
# Env: VITRIOL_TEST_DEVICE=1, VITRIOL_TEST_PORT=8389, VITRIOL_SPIKE_PROMPT_TOKENS=4000
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8389}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
TOKENS="${VITRIOL_SPIKE_PROMPT_TOKENS:-4000}"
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
    raw="$(python3 - "$PORT" "$TOKENS" <<'PY'
import hashlib, json, sys, urllib.request
port = int(sys.argv[1]); tokens = int(sys.argv[2])
base = f"http://127.0.0.1:{port}"
SENT = ("The quick brown fox jumps over the lazy dog while the river flows "
        "quietly past the old stone bridge and the wind moves through the trees. ")
reps = max(1, round(tokens / 25.0))
prompt = f"spec spike {tokens}. " + SENT * reps + " Repeat the sentence exactly twice:"
body = json.dumps({"prompt": prompt, "n_predict": 64, "temperature": 0,
                   "seed": 777, "stream": False, "id_slot": 0,
                   "cache_prompt": False, "ignore_eos": True}).encode()
req = urllib.request.Request(base + "/completion", data=body,
                             headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=1800) as r:
    d = json.loads(r.read())
t = d.get("timings") or {}
print(json.dumps({
    "content": d.get("content", ""),
    "sha": hashlib.sha256((d.get("content") or "").encode()).hexdigest()[:16],
    "prompt_n": t.get("prompt_n"),
    "predicted_n": t.get("predicted_n"),
    "prompt_tps": round(float(t.get("prompt_per_second") or 0.0), 2),
    "decode_tps": round(float(t.get("predicted_per_second") or 0.0), 2),
}))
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
doc = json.loads(raw)
doc["arm"] = name
doc["log"] = log
with open(out_path, "a") as f:
    f.write(json.dumps(doc) + "\n")
print(name, doc["sha"], "prompt_n", doc["prompt_n"], "predicted_n", doc["predicted_n"],
      "prompt_tps", doc["prompt_tps"], "decode_tps", doc["decode_tps"])
PY
}

: > "$OUT_JSON"
run_arm baseline
run_arm ngram_simple --spec-type ngram-simple
run_arm ngram_mod --spec-type ngram-mod

python3 - "$OUT_JSON" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
base = rows[0]
print("\narm            sha               match   prompt_tps decode_tps")
for r in rows:
    same = r["content"] == base["content"]
    print(f"{r['arm']:14s} {r['sha']:16s} {'OK' if same else 'DIFF':7s} "
          f"{r['prompt_tps']:10.2f} {r['decode_tps']:10.2f}")
diffs = [r["arm"] for r in rows[1:] if r["content"] != base["content"]]
if diffs:
    raise SystemExit("FAIL: speculative parity differs for: " + ", ".join(diffs))
print("PASS: test-speculative-spike parity (no downloads/profile changes)")
PY
echo "PASS: test-speculative-spike (result: $OUT_JSON)"
