#!/usr/bin/env bash
# Scratch long-context + thermal probe (plan 2026-12-26 2250 Stage 5).
# One scratch engine with production flags; for each depth runs a full cold
# prefill (cache_prompt=false) then a cached repeat (cache_prompt=true), checks
# exact repeat content + semantic answer, records per-request prompt/decode
# throughput, peak GPU temperature, free host RAM and GPU memory. No live
# config change, no production calls.
#
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8388),
#      VITRIOL_LONGCTX_DEPTHS (default "64000 80000 120000"),
#      VITRIOL_LONGCTX_OUT (default /scratch/test-long-context-thermal-result.jsonl).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8388}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
DEPTHS="${VITRIOL_LONGCTX_DEPTHS:-64000 80000 120000}"
OUT_JSONL="${VITRIOL_LONGCTX_OUT:-/scratch/test-long-context-thermal-result.jsonl}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
LOGDIR="/scratch/builds/dream-engine-logs"
SAVE="/scratch/vitriol-test-longctx-$$"
LOG="$LOGDIR/test-long-context-thermal-$$.log"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-long-context-thermal: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-long-context-thermal: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

mkdir -p "$SAVE" "$LOGDIR"
PID=""
cleanup() {
    [[ -n "$PID" ]] && kill "$PID" 2>/dev/null || true
    [[ -n "$PID" ]] && for _ in $(seq 1 30); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
    rm -rf "$SAVE"
}
trap cleanup EXIT

env CUDA_VISIBLE_DEVICES="$DEVICE" VITRIOL_KV_VRAM_CELLS=196608 \
    LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    "$BIN" -m "$MODEL" -ngl 99 -c 368640 --host 127.0.0.1 --port "$PORT" \
    --parallel 2 --kv-unified-per-slot 184320 --slot-save-path "$SAVE" \
    --cache-ram 4096 --slots --metrics --no-mmap --load-mode none -t 4 \
    --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
    --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
    --checkpoint-min-step 8192 --ctx-checkpoints 8 --kv-unified \
    --cache-idle-slots --ubatch-size 256 >"$LOG" 2>&1 &
PID=$!

h=""
for _ in $(seq 1 120); do
    h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    [[ "$h" == *'"ok"'* ]] && break
    sleep 2
done
if [[ "$h" != *'"ok"'* ]]; then
    echo "test-long-context-thermal: server not healthy (log: $LOG)" >&2
    tail -30 "$LOG" >&2
    exit 1
fi

python3 - "$PORT" "$DEPTHS" "$OUT_JSONL" "$DEVICE" <<'PY'
import json, os, subprocess, sys, threading, time, urllib.request
port=int(sys.argv[1]); depths=[int(x) for x in sys.argv[2].split()]
out_path=sys.argv[3]; dev=int(sys.argv[4])
base=f"http://127.0.0.1:{port}"
sentence=("The quick brown fox jumps over the lazy dog while the river flows "
          "quietly past the old stone bridge and the wind moves through the trees. ")

def meminfo_kb(key):
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                if line.startswith(key + ":"):
                    return int(line.split()[1])
    except OSError:
        pass
    return None

def gpu_mem_mib():
    try:
        out=subprocess.run(["nvidia-smi","-i",str(dev),"--query-gpu=memory.used",
                            "--format=csv,noheader,nounits"],capture_output=True,text=True,timeout=10).stdout.strip()
        return int(out.split()[0]) if out else None
    except Exception:
        return None

def temp_c():
    try:
        out=subprocess.run(["nvidia-smi","-i",str(dev),"--query-gpu=temperature.gpu",
                            "--format=csv,noheader,nounits"],capture_output=True,text=True,timeout=10).stdout.strip()
        return float(out.split()[0]) if out else None
    except Exception:
        return None

def post(path, body, timeout=1800):
    req=urllib.request.Request(base+path, data=json.dumps(body).encode(),
        headers={"Content-Type":"application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())

def run_with_peak(body):
    stop=threading.Event(); peak=[None]; samples=[]
    def sampler():
        while not stop.is_set():
            t=temp_c()
            if t is not None:
                samples.append(t)
                peak[0]=t if peak[0] is None else max(peak[0], t)
            stop.wait(2.0)
    th=threading.Thread(target=sampler, daemon=True); th.start()
    try:
        resp=post("/completion", body)
    finally:
        stop.set(); th.join(timeout=10)
    return resp, peak[0], len(samples)

for depth in depths:
    reps=max(1, round(depth/30.0))
    prompt=f"long context probe {depth}. {sentence*reps} The capital of France is"
    mem_before=meminfo_kb("MemAvailable"); gmem_before=gpu_mem_mib(); t_before=temp_c()
    body={"prompt":prompt,"n_predict":4,"temperature":0,"seed":777,"n_probs":3,
          "stream":False,"id_slot":0,"cache_prompt":False,"ignore_eos":True}
    t0=time.perf_counter()
    cold, peak_cold, n_samples = run_with_peak(body)
    cold_wall_ms=round((time.perf_counter()-t0)*1000,1)
    ct=cold.get("timings") or {}
    t1=time.perf_counter()
    warm=post("/completion", dict(body, cache_prompt=True))
    warm_wall_ms=round((time.perf_counter()-t1)*1000,1)
    wt=warm.get("timings") or {}
    mem_after=meminfo_kb("MemAvailable"); gmem_after=gpu_mem_mib(); t_after=temp_c()
    content_cold=cold.get("content",""); content_warm=warm.get("content","")
    row={
        "depth_requested": depth,
        "prompt_n": int(ct.get("prompt_n") or 0),
        "prompt_tps": round(float(ct.get("prompt_per_second") or 0.0), 2),
        "cold_wall_ms": cold_wall_ms,
        "warm_prompt_n": int(wt.get("prompt_n") or 0),
        "warm_prompt_tps": round(float(wt.get("prompt_per_second") or 0.0), 2),
        "warm_wall_ms": warm_wall_ms,
        "decode_tps": round(float(ct.get("predicted_per_second") or 0.0), 2),
        "content_cold": content_cold,
        "content_warm": content_warm,
        "repeat_content_exact": content_cold == content_warm and content_cold != "",
        "semantic_ok": "Paris" in content_cold,
        "temp_before_c": t_before, "temp_peak_c": peak_cold, "temp_after_c": t_after,
        "temp_samples": n_samples,
        "mem_available_mb_before": round(mem_before/1024.0,1) if mem_before else None,
        "mem_available_mb_after": round(mem_after/1024.0,1) if mem_after else None,
        "gpu_mem_used_mib_before": gmem_before,
        "gpu_mem_used_mib_after": gmem_after,
    }
    with open(out_path, "a") as f:
        f.write(json.dumps(row)+"\n")
    print(json.dumps({k: v for k, v in row.items() if not k.startswith("content_")}), flush=True)
PY

if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOG"; then
    echo "FAIL: engine error in log $LOG" >&2
    exit 1
fi
echo "PASS: test-long-context-thermal (result: $OUT_JSONL, log: $LOG)"
