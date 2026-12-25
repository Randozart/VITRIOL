#!/usr/bin/env bash
# Cross-topology slot restore gate: save a slot state + checkpoint ring on a
# single-GPU server (GPU1, 1 x 184,320 slot) and restore it on the split
# 4 x 184,320 server (-ts 12,13), then verify the cached prefix + ring checkpoint
# are reused instead of re-prefilling from zero.
set -euo pipefail
PORT=8386
MODEL="${VITRIOL_MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/kvtier-test-restore-$$"
LOGDIR="/scratch/builds/dream-engine-logs"
mkdir -p "$SAVE" "$LOGDIR"
PID=""
cleanup() { [[ -n "$PID" ]] && kill -9 "$PID" 2>/dev/null || true; rm -rf "$SAVE"; }
trap cleanup EXIT

start_single() {
  : > "$LOGDIR/restore-single-$$.log"
  env -u CUDA_VISIBLE_DEVICES CUDA_VISIBLE_DEVICES=1 \
    VITRIOL_KV_VRAM_CELLS=0 VITRIOL_INKLING_BANDED_DECODE=1 \
    LD_LIBRARY_PATH="$(dirname "$BIN")" \
    "$BIN" -m "$MODEL" -ngl 99 -c 184320 --host 127.0.0.1 --port "$PORT" \
    --parallel 1 --kv-unified-per-slot 184320 --slot-save-path "$SAVE" --cache-ram 256 \
    --slots --metrics --load-mode none -t 4 --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
    --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
    --checkpoint-min-step 2048 --ctx-checkpoints 4 --kv-unified --no-cache-idle-slots \
    --ubatch-size 256 > "$LOGDIR/restore-single-$$.log" 2>&1 &
  PID=$!
  wait_health
}
start_split() {
  : > "$LOGDIR/restore-split-$$.log"
  env -u CUDA_VISIBLE_DEVICES \
    VITRIOL_KV_VRAM_CELLS=0 VITRIOL_INKLING_BANDED_DECODE=1 VITRIOL_GPU_SM_CAP=0.65,1.0 \
    LD_LIBRARY_PATH="$(dirname "$BIN")" \
    "$BIN" -m "$MODEL" -ngl 99 -ts 12,13 -c 737280 --host 127.0.0.1 --port "$PORT" \
    --parallel 4 --kv-unified-per-slot 184320 --slot-save-path "$SAVE" --cache-ram 256 \
    --slots --metrics --load-mode none -t 4 --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
    --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
    --checkpoint-min-step 2048 --ctx-checkpoints 4 --kv-unified --no-cache-idle-slots \
    --ubatch-size 256 > "$LOGDIR/restore-split-$$.log" 2>&1 &
  PID=$!
  wait_health
}
wait_health() {
  local h=""
  for _ in $(seq 1 120); do
    h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    [[ "$h" == *'"ok"'* ]] && return 0
    sleep 2
  done
  echo "server did not become healthy" >&2
  tail -20 "$LOGDIR"/restore-*-$$.log >&2
  exit 1
}

start_single
python3 - "$PORT" <<'PY'
import json, sys, urllib.request
port = int(sys.argv[1])
base = "The quick brown fox jumps over the lazy dog while the river flows quietly past the old stone bridge. "
prompt = "Restore topology test. " + base * 200
def post(path, body):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        return json.loads(r.read())
d = post("/completion", {"prompt": prompt, "n_predict": 8, "temperature": 0, "seed": 777,
                         "stream": False, "id_slot": 0, "cache_prompt": False, "ignore_eos": True})
assert d["tokens_evaluated"] > 4000, d["tokens_evaluated"]
r = post("/slots/0?action=save", {"filename": "slot0.bin"})
assert r["n_saved"] > 1000, r
PY
test -f "$SAVE/slot0.bin.ckptring" || { echo "FAIL: no checkpoint ring sidecar saved" >&2; exit 1; }
kill -9 "$PID"; wait "$PID" 2>/dev/null || true; PID=""

start_split
python3 - "$PORT" <<'PY'
import json, sys, urllib.request
port = int(sys.argv[1])
base = "The quick brown fox jumps over the lazy dog while the river flows quietly past the old stone bridge. "
prompt2 = ("Restore topology test. " + base * 200).rsplit(" ", 60)[0]
def post(path, body):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        return json.loads(r.read())
r = post("/slots/0?action=restore", {"filename": "slot0.bin"})
assert r["n_restored"] > 1000, r
d = post("/completion", {"prompt": prompt2, "n_predict": 8, "temperature": 0, "seed": 777,
                         "stream": False, "id_slot": 0, "cache_prompt": True, "ignore_eos": True})
t = d["timings"]
print(f"restore: n_restored={r['n_restored']} cache_n={t.get('cache_n')} prompt_n={t.get('prompt_n')} tps={t.get('predicted_per_second'):.2f}")
assert t.get("cache_n", 0) > 1000, t
assert t.get("prompt_n", 100000) < 4000, t
PY
echo "PASS: restore across single-GPU -> split topology (logs: $LOGDIR/restore-*-$$.log)"
