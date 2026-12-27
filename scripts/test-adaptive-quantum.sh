#!/usr/bin/env bash
# Scratch adaptive-quantum gate (plan 2026-12-26 2043 Stage 1).
# Runs fixed 0 / fixed 32 / adaptive target modes in an idle window with
# production-shape KV/cache flags, validates same-path repeats and
# tolerance/semantic parity, then checks the adaptive Pareto bar:
# decode >= 95% of fixed32 AND prefill >= 110% of fixed32 (or simultaneous
# improvement over both fixed baselines). No production calls/config edits.
#
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8386),
#      VITRIOL_TEST_SM_CAP (optional, e.g. 0.65),
#      VITRIOL_ADAPTIVE_MODE_SPEC (default "fixed:0 fixed:32 adaptive:160 adaptive:240"),
#      VITRIOL_ADAPTIVE_REPEAT (default 2),
#      VITRIOL_ADAPTIVE_PROMPT_REPS (default 160),
#      VITRIOL_ADAPTIVE_THERMAL_GUARD_C (optional, passed to the server),
#      VITRIOL_ADAPTIVE_ACCEPT_BAR (strict [default, pre-registered] | dominant
#        [amended: adaptive decode >= 1.20x fixed32 AND prefill >= fixed32]),
#      VITRIOL_ADAPTIVE_GC_SM (optional; integer >0 -> arms suffixed "+gc" in the
#        mode spec launch with VITRIOL_PREFILL_GC_SM=<value>; plan 2026-12-27 1130),
#      VITRIOL_ADAPTIVE_GC_PREFILL_FLOOR (dominant bar prefill floor for +gc arms,
#        default 0.75 of fixed:32; the GC partition slows prefill by construction),
#      VITRIOL_ADAPTIVE_OUT (default /scratch/test-adaptive-quantum-result.jsonl).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8386}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
SM_CAP="${VITRIOL_TEST_SM_CAP:-}"
SPEC="${VITRIOL_ADAPTIVE_MODE_SPEC:-fixed:0 fixed:32 adaptive:160 adaptive:240}"
REPEAT="${VITRIOL_ADAPTIVE_REPEAT:-2}"
PROMPT_REPS="${VITRIOL_ADAPTIVE_PROMPT_REPS:-160}"
OUT_JSONL="${VITRIOL_ADAPTIVE_OUT:-/scratch/test-adaptive-quantum-result.jsonl}"
THERMAL_GUARD="${VITRIOL_ADAPTIVE_THERMAL_GUARD_C:-}"
ACCEPT_BAR="${VITRIOL_ADAPTIVE_ACCEPT_BAR:-strict}"
GC_SM="${VITRIOL_ADAPTIVE_GC_SM:-}"
GC_PREFILL_FLOOR="${VITRIOL_ADAPTIVE_GC_PREFILL_FLOOR:-0.75}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-adaptive-quantum: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-adaptive-quantum: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }
if [[ -n "$SM_CAP" ]]; then export VITRIOL_GPU_SM_CAP="$SM_CAP"; else unset VITRIOL_GPU_SM_CAP; fi
case "$ACCEPT_BAR" in strict|dominant) ;; *) echo "test-adaptive-quantum: bad bar $ACCEPT_BAR" >&2; exit 2 ;; esac
if [[ -n "$GC_SM" ]]; then
    [[ "$GC_SM" =~ ^[1-9][0-9]*$ ]] || { echo "test-adaptive-quantum: bad GC SM count $GC_SM" >&2; exit 2; }
fi
[[ "$GC_PREFILL_FLOOR" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "test-adaptive-quantum: bad GC prefill floor $GC_PREFILL_FLOOR" >&2; exit 2; }
if [[ -n "$THERMAL_GUARD" ]]; then
    [[ "$THERMAL_GUARD" =~ ^[0-9]+$ ]] || { echo "test-adaptive-quantum: bad thermal guard $THERMAL_GUARD" >&2; exit 2; }
    export VITRIOL_ADAPTIVE_THERMAL_GUARD_C="$THERMAL_GUARD"
else
    unset VITRIOL_ADAPTIVE_THERMAL_GUARD_C
fi

: > "$OUT_JSONL"
for MODE in $SPEC; do
    LABEL="$MODE"
    GC_FLAG=0
    if [[ "$MODE" == *"+gc" ]]; then
        GC_FLAG=1
        MODE="${MODE%+gc}"
        [[ -n "$GC_SM" ]] || { echo "test-adaptive-quantum: +gc mode needs VITRIOL_ADAPTIVE_GC_SM" >&2; exit 2; }
    fi
    KIND="${MODE%%:*}"
    VALUE="${MODE#*:}"
    [[ "$KIND" == "fixed" || "$KIND" == "adaptive" ]] || { echo "bad mode $LABEL" >&2; exit 2; }
    [[ "$VALUE" =~ ^[0-9]+$ ]] || { echo "bad mode value $LABEL" >&2; exit 2; }
    SAVE="/scratch/vitriol-test-adaptive-${KIND}-${VALUE}-$$"
    LOG="/scratch/builds/dream-engine-logs/test-adaptive-quantum-${KIND}-${VALUE}-${GC_FLAG}-$$.log"
    mkdir -p "$SAVE" /scratch/builds/dream-engine-logs
    ARGS=()
    if [[ "$KIND" == "fixed" && "$VALUE" != "0" ]]; then
        ARGS+=(VITRIOL_PREFILL_CHUNK_WHEN_DECODE="$VALUE")
    fi
    if [[ "$KIND" == "adaptive" ]]; then
        ARGS+=(VITRIOL_PREFILL_ITER_TARGET_MS="$VALUE")
    fi
    if [[ "$GC_FLAG" == "1" ]]; then
        ARGS+=(VITRIOL_PREFILL_GC_SM="$GC_SM")
    fi
    env -u VITRIOL_PREFILL_GC_SM CUDA_VISIBLE_DEVICES="$DEVICE" VITRIOL_KV_VRAM_CELLS=196608 \
        "${ARGS[@]}" \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 368640 --host 127.0.0.1 --port "$PORT" \
        --parallel 2 --kv-unified-per-slot 184320 --slot-save-path "$SAVE" \
        --cache-ram 4096 --slots --metrics --load-mode none -t 4 \
        --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified \
        --cache-idle-slots --ubatch-size 256 >"$LOG" 2>&1 &
    PID=$!
    clean_one() { kill "$PID" 2>/dev/null || true; for _ in $(seq 1 30); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done; rm -rf "$SAVE"; }
    trap clean_one EXIT
    h=""
    for _ in $(seq 1 120); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && break
        sleep 2
    done
    if [[ "$h" != *'"ok"'* ]]; then
        echo "server not healthy for $LABEL (log: $LOG)" >&2
        tail -30 "$LOG" >&2
        exit 1
    fi
    python3 - "$ROOT" "$PORT" "$KIND" "$VALUE" "$REPEAT" "$PROMPT_REPS" "$OUT_JSONL" "$LABEL" <<'PY'
import hashlib, json, os, sys, threading, time, urllib.request
root,port_s,kind,value_s,repeat_s,reps_s,out_path,label = sys.argv[1:9]
port=int(port_s); value=int(value_s); repeat=int(repeat_s); reps=int(reps_s)
sys.path.insert(0, os.path.join(root,"scripts"))
import parity_metrics as pm
base=f"http://127.0.0.1:{port}"
sentence=("The quick brown fox jumps over the lazy dog while the river flows "
          "quietly past the old stone bridge and the wind moves through the trees. ")
def post(body):
    req=urllib.request.Request(base+"/completion",data=json.dumps(body).encode(),
        headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req,timeout=1800) as r:
        return json.loads(r.read())
def ask(slot,prompt,n_predict):
    return post({"prompt":prompt,"n_predict":n_predict,"temperature":0,"seed":777,
        "n_probs":5,"stream":False,"id_slot":slot,"cache_prompt":False,"ignore_eos":True})
det_prompt="deterministic repeat check. "*20+" The capital of France is"
da=ask(0,det_prompt,4); db=ask(0,det_prompt,4)
try:
    det_ok=pm.same_path_equal(pm.extract_trace(da),pm.extract_trace(db))
except ValueError as exc:
    raise SystemExit(f"FAIL: missing deterministic trace {kind}:{value}: {exc}")
if not det_ok:
    raise SystemExit(f"FAIL: deterministic repeat mismatch {label}")
print(f"{label} deterministic_same_path_repeat=OK",flush=True)
for rep in range(repeat):
    res={}
    def run_decode(): res["d"]=ask(0,"short decode probe. "*4,120)
    def run_prefill():
        time.sleep(0.7)
        res["p"]=ask(1,f"probe 8000. "+sentence*reps+" The capital of France is",8)
    t1=threading.Thread(target=run_decode); t2=threading.Thread(target=run_prefill)
    t1.start(); t2.start(); t1.join(); t2.join()
    d,p=res["d"],res["p"]
    try:
        dt=pm.extract_trace(d); pt=pm.extract_trace(p)
    except ValueError as exc:
        raise SystemExit(f"FAIL: missing trace {kind}:{value} rep {rep}: {exc}")
    row={"mode":label,"kind":kind,"value":value,"repeat":rep,"det_ok":det_ok,
         "decode_tps":round(float((d.get("timings") or {}).get("predicted_per_second") or 0.0),2),
         "prefill_tps":round(float((p.get("timings") or {}).get("prompt_per_second") or 0.0),2),
         "decode_content":d.get("content",""),"prefill_content":p.get("content",""),
         "decode_trace":dt,"prefill_trace":pt}
    with open(out_path,"a") as f: f.write(json.dumps(row)+"\n")
    print(f"{label} rep {rep} decode_tps={row['decode_tps']} prefill_tps={row['prefill_tps']}",flush=True)
PY
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
    rm -rf "$SAVE"
    trap - EXIT
    if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOG"; then
        echo "engine error for $LABEL (log: $LOG)" >&2
        exit 1
    fi
done

python3 - "$ROOT" "$OUT_JSONL" "$ACCEPT_BAR" "$GC_PREFILL_FLOOR" <<'PY'
import json, os, sys
root,path,bar_mode,gc_floor_s=sys.argv[1:5]
gc_floor=float(gc_floor_s)
sys.path.insert(0,os.path.join(root,"scripts"))
import parity_metrics as pm
rows=[json.loads(l) for l in open(path) if l.strip()]
by={}
for r in rows: by.setdefault(r["mode"],[]).append(r)
if "fixed:0" not in by or "fixed:32" not in by:
    raise SystemExit("FAIL: missing fixed:0 or fixed:32 baseline rows")
base0=by["fixed:0"][0]
base32=by["fixed:32"]
failed=False
for mode,rs in sorted(by.items()):
    if any(not r.get("det_ok") for r in rs): raise SystemExit(f"FAIL: deterministic repeat {mode}")
    for r in rs:
        dv=pm.compare_traces(base0["decode_trace"],r["decode_trace"])
        pv=pm.compare_traces(base0["prefill_trace"],r["prefill_trace"])
        sem=pm.semantic_check("contains",r["prefill_content"],"Paris")
        ok=pm.verdict_passes(dv) and pm.verdict_passes(pv,[sem])
        print("parity",mode,"rep",r["repeat"],"decode",dv["status"],"prefill",pv["status"],"semantic",sem,"ok",ok)
        if not ok: failed=True
def mean(rs,key): return round(sum(r[key] for r in rs)/len(rs),2)
b32d=mean(base32,"decode_tps"); b32p=mean(base32,"prefill_tps")
b0d=mean(by["fixed:0"],"decode_tps"); b0p=mean(by["fixed:0"],"prefill_tps")
print("summary fixed:0",b0d,b0p,"fixed:32",b32d,b32p)
accepted=[]
for mode,rs in sorted(by.items()):
    if rs[0]["kind"]!="adaptive": continue
    d=mean(rs,"decode_tps"); p=mean(rs,"prefill_tps")
    print("summary",mode,"decode_tps_mean",d,"prefill_tps_mean",p)
    if bar_mode=="dominant":
        floor=gc_floor if mode.endswith("+gc") else 1.0
        bar=(d >= 1.20*b32d and p >= floor*b32p)
    else:
        bar=(d >= 0.95*b32d and p >= 1.10*b32p) or (d > b0d and p > b0p and d >= b32d and p >= b32p)
    print("adaptive_accept",mode,bar,"bar="+bar_mode)
    if bar: accepted.append(mode)
if failed or not accepted:
    raise SystemExit("FAIL: test-adaptive-quantum parity/acceptance gate not met")
print("PASS: test-adaptive-quantum", "accept_bar="+bar_mode, "adaptive_accepted="+",".join(accepted))
PY
echo "result: $OUT_JSONL"
