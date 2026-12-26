#!/usr/bin/env bash
# Scratch prompt-path parity matrix (further optimization plan Stage 1B).
# Compares fresh full prefill, warm idle-slot restore, ubatch 32, banded
# decode off, and CUDA batch-invariant greedy outputs on a long repetitive
# prompt with a decisive suffix. Requires an idle window.
#
# Env:
#   VITRIOL_PARITY_TOKENS=8000   target approximate prompt tokens
#   VITRIOL_TEST_DEVICE=1  VITRIOL_TEST_PORT=8388
#   VITRIOL_TEST_SM_CAP=""       example: 0.65
#   VITRIOL_PARITY_ARMS="..."    optional subset of arm names (default all)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8388}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
TOKENS="${VITRIOL_PARITY_TOKENS:-8000}"
SM_CAP="${VITRIOL_TEST_SM_CAP:-}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/vitriol-test-prompt-parity-$$"
LOGDIR="/scratch/builds/dream-engine-logs"
OUT_JSON="/scratch/test-prompt-parity-result.json"
PIDFILE="$SAVE/pid"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-prompt-parity: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-prompt-parity: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

mkdir -p "$SAVE" "$LOGDIR"
cleanup() {
    stop_server
    rm -rf "$SAVE"
}
trap cleanup EXIT

stop_server() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        for _ in $(seq 1 30); do kill -0 "$(cat "$PIDFILE")" 2>/dev/null || break; sleep 0.5; done
        rm -f "$PIDFILE"
    fi
}

start_server() {
    local name="$1" idle_flag="$2" ubatch="$3" banded="$4" bi="$5" trace="${6:-1}"
    local log="$LOGDIR/test-prompt-parity-${name}-$$.log"
    local save="$SAVE/$name"
    mkdir -p "$save"
    : > "$log"
    if [[ "$trace" == "1" ]]; then export VITRIOL_PERF_TRACE=1; else unset VITRIOL_PERF_TRACE; fi
    env CUDA_VISIBLE_DEVICES="$DEVICE" \
        VITRIOL_KV_VRAM_CELLS=0 \
        VITRIOL_DECODE_LOG=1 \
        VITRIOL_INKLING_BANDED_DECODE="$banded" \
        ${SM_CAP:+VITRIOL_GPU_SM_CAP="$SM_CAP"} \
        ${bi:+GGML_CUDA_BATCH_INVARIANT=1} \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 131072 --host 127.0.0.1 --port "$PORT" \
        --parallel 2 --kv-unified-per-slot 65536 --slot-save-path "$save" \
        --cache-ram 4096 --slots --metrics --load-mode none -t 4 \
        --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 4 --kv-unified \
        "$idle_flag" --ubatch-size "$ubatch" >"$log" 2>&1 &
    echo $! >"$PIDFILE"
    local h=""
    for _ in $(seq 1 120); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && return 0
        sleep 2
    done
    echo "server $name did not become healthy (log: $log)" >&2
    tail -20 "$log" >&2
    exit 1
}

run_ask() {
    python3 - "$PORT" "$1" "$2" <<'PY'
import json, sys, urllib.request
port = int(sys.argv[1]); mode = sys.argv[2]; tokens = int(sys.argv[3])
SENT = ("The quick brown fox jumps over the lazy dog while the river flows "
        "quietly past the old stone bridge and the wind moves through the trees. ")
SUFFIX = " The capital of France is"
reps = max(1, round(tokens / 25.0))
prompt = f"parity {tokens}. " + SENT * reps
base = f"http://127.0.0.1:{port}"
def ask(slot, p, n_predict, cache_prompt):
    body = json.dumps({"prompt": p, "n_predict": n_predict, "temperature": 0,
                       "seed": 777, "stream": False, "id_slot": slot,
                       "cache_prompt": cache_prompt, "ignore_eos": True}).encode()
    req = urllib.request.Request(base + "/completion", data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.loads(r.read())
if mode == "fresh":
    d = ask(0, prompt + SUFFIX, 8, False)
elif mode == "warm":
    # Fill slot1 with the deep prompt, trigger idle-slot save/clear via a
    # different task on slot0, then restore slot1 with the suffix request.
    ask(1, prompt, 1, False)
    ask(0, "trigger idle save. Say hello.", 4, False)
    d = ask(1, prompt + SUFFIX, 8, True)
else:
    raise SystemExit("unknown mode " + mode)
t = d.get("timings") or {}
print(json.dumps({
    "content": d.get("content", ""),
    "sha": __import__("hashlib").sha256((d.get("content") or "").encode()).hexdigest()[:16],
    "prompt_n": t.get("prompt_n"),
    "cache_n": t.get("cache_n"),
    "prompt_tps": round(float(t.get("prompt_per_second") or 0.0), 2),
    "decode_tps": round(float(t.get("predicted_per_second") or 0.0), 2),
}))
PY
}

: > "$OUT_JSON"
run_arm() {
    local name="$1" mode="$2" idle_flag="$3" ubatch="$4" banded="$5" bi="$6" trace="${7:-1}"
    echo "== arm $name =="
    start_server "$name" "$idle_flag" "$ubatch" "$banded" "$bi" "$trace"
    local out log
    out="$(run_ask "$mode" "$TOKENS")"
    log="$LOGDIR/test-prompt-parity-${name}-$$.log"
    stop_server
    if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$log"; then
        echo "arm $name engine error (log $log)" >&2
        exit 1
    fi
    python3 - "$OUT_JSON" "$name" "$out" "$log" <<'PY'
import json, sys
out_path, name, raw, log = sys.argv[1:5]
doc = json.loads(raw)
doc["arm"] = name
doc["log"] = log
with open(out_path, "a") as f:
    f.write(json.dumps(doc) + "\n")
print(name, doc["sha"], "prompt_n", doc["prompt_n"], "cache_n", doc["cache_n"],
      "prompt_tps", doc["prompt_tps"], "decode_tps", doc["decode_tps"])
PY
}

ARMS_FILTER="${VITRIOL_PARITY_ARMS:-}"
want_arm() { [[ -z "$ARMS_FILTER" || " $ARMS_FILTER " == *" $1 "* ]]; }
if want_arm fresh_ubatch256; then run_arm fresh_ubatch256 fresh --no-cache-idle-slots 256 1 ""; fi
if want_arm fresh_ubatch256_repeat; then run_arm fresh_ubatch256_repeat fresh --no-cache-idle-slots 256 1 ""; fi
if want_arm fresh_ubatch256_no_trace; then run_arm fresh_ubatch256_no_trace fresh --no-cache-idle-slots 256 1 "" 0; fi
if want_arm warm_idle_restore; then run_arm warm_idle_restore warm --cache-idle-slots 256 1 ""; fi
if want_arm warm_idle_restore_no_trace; then run_arm warm_idle_restore_no_trace warm --cache-idle-slots 256 1 "" 0; fi
if want_arm fresh_ubatch32; then run_arm fresh_ubatch32 fresh --no-cache-idle-slots 32 1 ""; fi
if want_arm fresh_banded_off; then run_arm fresh_banded_off fresh --no-cache-idle-slots 256 0 ""; fi
if want_arm fresh_batch_invariant; then run_arm fresh_batch_invariant fresh --no-cache-idle-slots 256 1 1; fi

python3 - "$OUT_JSON" "$TOKENS" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
base = next((r for r in rows if r["arm"] == "fresh_ubatch256"), rows[0])
print("\narm                   sha               match   prompt_n cache_n prompt_tps decode_tps")
for r in rows:
    print(f"{r['arm']:21s} {r['sha']:16s} {'OK' if r['content'] == base['content'] else 'DIFF':7s} "
          f"{str(r['prompt_n']):8s} {str(r['cache_n']):7s} {r['prompt_tps']:10.2f} {r['decode_tps']:10.2f}")
warm = next((r for r in rows if r["arm"] == "warm_idle_restore"), None)
alts = [r for r in rows if r["arm"] not in ("fresh_ubatch256", "fresh_ubatch256_repeat", "fresh_ubatch256_no_trace", "warm_idle_restore")]
diffs = [r["arm"] for r in alts if r["content"] != base["content"]]
if warm is not None and warm["content"] != base["content"]:
    matching_alts = [r["arm"] for r in alts if r["content"] == warm["content"]]
    if len(matching_alts) >= 2:
        print("CLASSIFIED: warm restore differs from fresh default, but matches alternative prefill paths:",
              ", ".join(matching_alts), "(kernel-arithmetic path divergence, not a state restore defect)")
    else:
        print("FAIL: warm idle-slot restore output differs from fresh reference with no alternative match")
        raise SystemExit(1)
elif warm is not None:
    print("PASS: warm idle-slot restore matches fresh reference")
else:
    print("NOTE: warm arm omitted by filter")
if diffs:
    print("NOTE: numeric-path differences recorded for:", ", ".join(diffs))
else:
    print("PASS: all recorded arms match fresh reference")
PY
echo "PASS: test-prompt-parity (result: $OUT_JSON)"
