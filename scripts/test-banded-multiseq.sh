#!/usr/bin/env bash
# Multi-slot decode banded-attention gate (plan 2026-12-25-1600 Stage 6):
# two concurrently decoding slots must stay on the banded path (per-seq
# ubatches), never fall back to the dense pool-wide bias, and preserve parity
# with sequential single-slot output.
set -euo pipefail
PORT=8386
MODEL="${VITRIOL_MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/kvtier-test-bmultiseq-$$"
LOG="/scratch/builds/dream-engine-logs/test-banded-multiseq-$$.log"
mkdir -p "$SAVE" /scratch/builds/dream-engine-logs
PID=""
cleanup() { [[ -n "$PID" ]] && kill -9 "$PID" 2>/dev/null || true; rm -rf "$SAVE"; }
trap cleanup EXIT
env -u CUDA_VISIBLE_DEVICES CUDA_VISIBLE_DEVICES=1 \
  VITRIOL_KV_VRAM_CELLS=0 VITRIOL_INKLING_BANDED_DECODE=1 VITRIOL_INKLING_BANDED_LOG=1 \
  LD_LIBRARY_PATH="$(dirname "$BIN")" \
  "$BIN" -m "$MODEL" -ngl 99 -c 131072 --host 127.0.0.1 --port "$PORT" \
  --parallel 2 --kv-unified-per-slot 65536 --slot-save-path "$SAVE" --cache-ram 256 \
  --slots --metrics --load-mode none -t 4 --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
  --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
  --checkpoint-min-step 4096 --ctx-checkpoints 1 --kv-unified --no-cache-idle-slots \
  --ubatch-size 256 > "$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 120); do
  h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
  [[ "$h" == *'"ok"'* ]] && break
  sleep 2
done
[[ "$h" == *'"ok"'* ]] || { echo "server did not become healthy" >&2; tail -20 "$LOG" >&2; exit 1; }
python3 - "$PORT" "$LOG" <<'PY'
import json, re, sys, threading, urllib.request
port = int(sys.argv[1]); log = sys.argv[2]
base = "The quick brown fox jumps over the lazy dog while the river flows quietly past the old stone bridge. "
prompts = ["Multi decode A. " + base * 160, "Multi decode B. " + base * 150]
def ask(prompt, slot, out, key):
    body = json.dumps({"prompt": prompt, "n_predict": 12, "temperature": 0, "seed": 777,
                       "stream": False, "id_slot": slot, "cache_prompt": False, "ignore_eos": True}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/completion", data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=900) as r:
        out[key] = json.loads(r.read())["content"]
seq = {}
for i, p in enumerate(prompts):
    ask(p, i, seq, i)
out = {}
t1 = threading.Thread(target=ask, args=(prompts[0], 0, out, 0))
t2 = threading.Thread(target=ask, args=(prompts[1], 1, out, 1))
t1.start(); t2.start(); t1.join(); t2.join()
for i in (0, 1):
    if out[i] != seq[i]:
        print(f"FAIL: concurrent output differs from sequential for slot {i}", file=sys.stderr)
        print("seq:", repr(seq[i]), "conc:", repr(out[i]), file=sys.stderr)
        raise SystemExit(1)
text = open(log, errors="replace").read()
dense_multi = len(re.findall(r"\[banded\] dense .*n_seqs_unq=2", text))
banded = len(re.findall(r"\[banded\] il=", text))
print(f"banded lines={banded} dense_multi={dense_multi}")
if banded == 0:
    print("FAIL: banded path did not engage", file=sys.stderr); raise SystemExit(1)
if dense_multi != 0:
    print("FAIL: multi-slot decode hit dense fallback", file=sys.stderr); raise SystemExit(1)
print("PASS: multi-slot decode stays banded and matches sequential output")
PY
grep -aqE "failed to reserve|failed to allocate CUDA|Compute error|GGML_ASSERT|abort" "$LOG" && { echo "FAIL: engine error in log" >&2; exit 1; }
echo "PASS: banded multiseq gate (log: $LOG)"
