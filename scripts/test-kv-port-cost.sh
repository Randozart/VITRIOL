#!/usr/bin/env bash
# Scratch KV slot transfer cost probe (plan 2026-12-26 2043 Stage 0).
# Measures slot save/restore latency and state bytes at configurable prompt
# depths on one scratch engine, plus local file-copy time (router KV-port
# equivalent). Refuses while production engines run; no production/reference
# state touched.
#
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8388),
#      VITRIOL_KV_COST_DEPTHS (default "1000 16000"),
#      VITRIOL_KV_COST_CONTEXT (default 65536), VITRIOL_KV_COST_SLOT (default 32768),
#      VITRIOL_KV_COST_VRAM_CELLS (default 0), VITRIOL_KV_COST_OUT_JSONL
#      (default /scratch/test-kv-port-cost-result.jsonl),
#      VITRIOL_KV_COST_APPEND (default 0; 1 keeps existing rows).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8388}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
DEPTHS="${VITRIOL_KV_COST_DEPTHS:-1000 16000}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
CTX="${VITRIOL_KV_COST_CONTEXT:-65536}"
SLOT_CTX="${VITRIOL_KV_COST_SLOT:-32768}"
VRAM_CELLS="${VITRIOL_KV_COST_VRAM_CELLS:-0}"
OUT_JSONL="${VITRIOL_KV_COST_OUT_JSONL:-/scratch/test-kv-port-cost-result.jsonl}"
APPEND="${VITRIOL_KV_COST_APPEND:-0}"
LOGDIR="/scratch/builds/dream-engine-logs"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-kv-port-cost: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-kv-port-cost: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

SAVE="/scratch/vitriol-test-kv-cost-$$"
LOG="$LOGDIR/test-kv-port-cost-$$.log"
mkdir -p "$SAVE" "$LOGDIR"
PID=""
cleanup() {
    [[ -n "$PID" ]] && kill "$PID" 2>/dev/null || true
    [[ -n "$PID" ]] && for _ in $(seq 1 30); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
    rm -rf "$SAVE"
}
trap cleanup EXIT
env CUDA_VISIBLE_DEVICES="$DEVICE" VITRIOL_KV_VRAM_CELLS="$VRAM_CELLS" \
    LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    "$BIN" -m "$MODEL" -ngl 99 -c "$CTX" --host 127.0.0.1 --port "$PORT" \
    --parallel 2 --kv-unified-per-slot "$SLOT_CTX" --slot-save-path "$SAVE" \
    --cache-ram 512 --slots --metrics --load-mode none -t 4 \
    --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
    --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
    --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified \
    --no-cache-idle-slots --ubatch-size 256 >"$LOG" 2>&1 &
PID=$!
h=""
for _ in $(seq 1 90); do
    h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    [[ "$h" == *'"ok"'* ]] && break
    sleep 2
done
if [[ "$h" != *'"ok"'* ]]; then
    echo "test-kv-port-cost server not healthy (log: $LOG)" >&2
    tail -20 "$LOG" >&2
    exit 1
fi

python3 - "$PORT" "$SAVE" "$DEPTHS" "$OUT_JSONL" "$APPEND" "$CTX" "$SLOT_CTX" "$VRAM_CELLS" <<'PY'
import json, os, shutil, sys, time, urllib.request
port=int(sys.argv[1]); save_dir=sys.argv[2]; depths=[int(x) for x in sys.argv[3].split()]; out_path=sys.argv[4]
append_mode=sys.argv[5]=="1"; ctx=int(sys.argv[6]); slot_ctx=int(sys.argv[7]); vram_cells=int(sys.argv[8])
base=f"http://127.0.0.1:{port}"
sentence=("The quick brown fox jumps over the lazy dog while the river flows "
          "quietly past the old stone bridge and the wind moves through the trees. ")
def post(path, body, timeout=1800):
    req=urllib.request.Request(base+path,data=json.dumps(body).encode(),
        headers={"Content-Type":"application/json"},method="POST")
    with urllib.request.urlopen(req,timeout=timeout) as r:
        return json.loads(r.read())
if not append_mode:
    with open(out_path,"w") as f:
        f.truncate()
for depth in depths:
    reps=max(1,round(depth/30.0))
    prompt=f"kv cost probe {depth}. {sentence*reps} The capital of France is"
    t0=time.perf_counter()
    resp=post("/completion",{"prompt":prompt,"n_predict":1,"temperature":0,"seed":777,
        "stream":False,"id_slot":0,"cache_prompt":False,"ignore_eos":True})
    prompt_wall_ms=round((time.perf_counter()-t0)*1000,1)
    filename=f"cost-{depth}.bin"
    t0=time.perf_counter()
    saved=post(f"/slots/0?action=save",{"filename":filename},timeout=300)
    save_ms=round((time.perf_counter()-t0)*1000,1)
    path=os.path.join(save_dir,filename)
    n_bytes=int(saved.get("n_bytes") or saved.get("n_written") or (os.path.getsize(path) if os.path.exists(path) else 0))
    n_tokens=int(saved.get("n_tokens") or saved.get("n_saved") or 0)
    copy_name=f"cost-{depth}-copy.bin"
    copy_path=os.path.join(save_dir,copy_name)
    t0=time.perf_counter()
    shutil.copyfile(path,copy_path)
    copy_ms=round((time.perf_counter()-t0)*1000,1)
    t0=time.perf_counter()
    restored=post(f"/slots/0?action=restore",{"filename":copy_name},timeout=300)
    restore_ms=round((time.perf_counter()-t0)*1000,1)
    doc={
        "depth_requested":depth,
        "context":ctx,
        "slot_context":slot_ctx,
        "kv_vram_cells":vram_cells,
        "prompt_n":int((resp.get("timings") or {}).get("prompt_n") or 0),
        "prompt_wall_ms":prompt_wall_ms,
        "n_tokens":n_tokens,
        "n_bytes":n_bytes,
        "save_ms":save_ms,
        "copy_ms":copy_ms,
        "restore_ms":restore_ms,
        "copy_mib_s":round((n_bytes/1048576)/(copy_ms/1000),1) if copy_ms>0 else 0.0,
        "restore_tokens":int(restored.get("n_tokens") or restored.get("n_restored") or 0),
    }
    with open(out_path,"a") as f:
        f.write(json.dumps(doc)+"\n")
    print(json.dumps(doc),flush=True)
PY

if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOG"; then
    echo "FAIL: engine error in log $LOG" >&2
    exit 1
fi
echo "PASS: test-kv-port-cost (result: $OUT_JSONL)"
