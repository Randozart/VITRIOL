#!/usr/bin/env bash
# Capture a golden corpus from the CURRENT binary (I7 baseline for the one-engine
# project). Run this BEFORE any change to a hot path; the fixture is the thing a
# later stage must reproduce byte-for-byte.
#
#   engine/tests/capture-golden.sh [outfile]
#
# Needs a free GPU (ONE_ENGINE_GPU, default 0). Never touches vitriol-server.service.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
BIN="$root/build/bin/vitriol-server"
MODEL=${KINTSUGI_MODEL:-/home/randozart/kintsugi/models/Kintsugi-27B-12G.gguf}
OUT=${1:-$here/golden/kintsugi-corpus.json}
PORT=${KINTSUGI_TEST_PORT:-18160}
GPU=${ONE_ENGINE_GPU:-0}

[[ -f "$MODEL" ]] || { echo "no model at $MODEL" >&2; exit 1; }
ss -ltn 2>/dev/null | grep -q ":$PORT " && { echo "port $PORT busy" >&2; exit 1; }

log=$(mktemp)
env CUDA_VISIBLE_DEVICES=$GPU "$BIN" -m "$MODEL" --device CUDA0 --host 127.0.0.1 --port "$PORT" \
    -c 8192 -b 1024 -ub 128 -t 6 -ngl 99 -fa on -ctk q4_0 -ctv q4_0 -np 1 --no-warmup >"$log" 2>&1 &
pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -f "$log"' EXIT
for _ in $(seq 1 300); do
    curl -sf --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
    kill -0 $pid 2>/dev/null || { echo "engine died:"; tail -3 "$log"; exit 1; }
    sleep 1
done

python3 - "$OUT" "$PORT" "$MODEL" <<'PYGEN'
import hashlib, json, subprocess, sys, datetime
out, port, model = sys.argv[1], sys.argv[2], sys.argv[3]

prompts = [
    "Write a Python function that returns the sum of two numbers.",
    "What is the capital of France? Answer in one word.",
    "Explain in one sentence what a hash table is.",
    "def fib(n):  # complete the function",
    "List three prime numbers above 100.",
    "Translate 'good morning' into German.",
    "What does HTTP status 404 mean?",
    "Write the first line of a CSV header for name, age and city.",
]

items = []
for p in prompts:
    body = json.dumps({"prompt": p, "n_predict": 32, "temperature": 0, "cache_prompt": False})
    res = subprocess.run(["curl", "-s", "--max-time", "300",
                          f"http://127.0.0.1:{port}/completion",
                          "-H", "Content-Type: application/json", "-d", body],
                         capture_output=True, text=True)
    d = json.loads(res.stdout)
    content = d.get("content", "")
    items.append({
        "prompt": p,
        "content_sha256": hashlib.sha256(content.encode()).hexdigest(),
        "content": content,
        "predicted_n": d.get("timings", {}).get("predicted_n", 0),
    })
    print(f"  captured {len(items)}/{len(prompts)} ({len(content)} chars)", flush=True)

fixture = {
    "note": "Golden corpus for the one-engine project (I7). Regenerate ONLY after an intentional "
            "output change, and record why in the plan.",
    "captured_at": datetime.datetime.now().isoformat(timespec="seconds"),
    "model": model,
    "model_bytes": __import__("os").path.getsize(model),
    "params": {"n_predict": 32, "temperature": 0, "ctx": 8192, "ub": 128, "ngl": 99,
               "fa": True, "kv": "q4_0/q4_0"},
    "items": items,
}
open(out, "w").write(json.dumps(fixture, indent=2) + "\n")
print(f"wrote {out} ({len(items)} items)")
PYGEN
