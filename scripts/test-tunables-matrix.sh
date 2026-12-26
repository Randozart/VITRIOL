#!/usr/bin/env bash
# Scratch tunables matrix (further optimization plan Stage 3): tests ubatch
# sizes and cache_ram working sets in an idle window with production-shape
# cache-idle-slots; records decode/prefill t/s, cache hit counters and host
# memory. No profile changes; report only.
#
# Env: VITRIOL_TEST_DEVICE=1, VITRIOL_TEST_PORT=8390,
#      VITRIOL_TUNABLE_TOKENS=4000,
#      VITRIOL_TUNABLE_UBATCHES="128 256 512",
#      VITRIOL_TUNABLE_CACHE_RAM="2048 4096 6144"
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8390}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
TOKENS="${VITRIOL_TUNABLE_TOKENS:-4000}"
UBATCHES="${VITRIOL_TUNABLE_UBATCHES:-128 256 512}"
CACHE_RAMS="${VITRIOL_TUNABLE_CACHE_RAM:-2048 4096 6144}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/vitriol-test-tunables-$$"
LOGDIR="/scratch/builds/dream-engine-logs"
OUT_JSON="/scratch/test-tunables-matrix-result.json"
PIDFILE="$SAVE/pid"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-tunables-matrix: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-tunables-matrix: compute apps still hold the cards: $APPS" >&2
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
    local kind="$1" ubatch="$2" cram="$3"
    local name="${kind}_${ubatch}_${cram}"
    local log="$LOGDIR/test-tunables-${name}-$$.log"
    local save="$SAVE/$name"
    mkdir -p "$save"
    : > "$log"
    env CUDA_VISIBLE_DEVICES="$DEVICE" \
        VITRIOL_KV_VRAM_CELLS=0 \
        VITRIOL_DECODE_LOG=1 \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 131072 --host 127.0.0.1 --port "$PORT" \
        --parallel 2 --kv-unified-per-slot 65536 --slot-save-path "$save" \
        --cache-ram "$cram" --slots --metrics --load-mode none -t 4 \
        --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 4 --kv-unified \
        --cache-idle-slots --ubatch-size "$ubatch" >"$log" 2>&1 &
    echo $! >"$PIDFILE"
    local h=""
    for _ in $(seq 1 120); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && break
        sleep 2
    done
    if [[ "$h" != *'"ok"'* ]]; then
        echo "arm $name did not become healthy (log $log)" >&2
        tail -20 "$log" >&2
        exit 1
    fi
    local raw
    raw="$(python3 - "$PORT" "$TOKENS" <<'PY'
import json, sys, urllib.request
port = int(sys.argv[1]); tokens = int(sys.argv[2])
base = f"http://127.0.0.1:{port}"
SENT = ("The quick brown fox jumps over the lazy dog while the river flows "
        "quietly past the old stone bridge and the wind moves through the trees. ")
SUFFIX = " The capital of France is"
reps = max(1, round(tokens / 25.0))
prompt = f"tunable {tokens}. " + SENT * reps
def post(path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.loads(r.read())
def ask(slot, p, n_predict, cache_prompt):
    return post("/completion", {"prompt": p, "n_predict": n_predict,
        "temperature": 0, "seed": 777, "stream": False, "id_slot": slot,
        "cache_prompt": cache_prompt, "ignore_eos": True})
def metrics():
    with urllib.request.urlopen(base + "/metrics", timeout=10) as r:
        vals = {}
        for line in r.read().decode().splitlines():
            if line.startswith("llamacpp:") and " " in line:
                k, v = line.split(" ", 1)
                try: vals[k.split(":", 1)[1]] = float(v.strip())
                except ValueError: pass
        return vals
def timings(doc):
    t = doc.get("timings") or {}
    return {"prompt_n": int(t.get("prompt_n") or 0),
            "cache_n": int(t.get("cache_n") or 0),
            "prompt_tps": round(float(t.get("prompt_per_second") or 0.0), 2),
            "decode_tps": round(float(t.get("predicted_per_second") or 0.0), 2)}
# Fresh request for prefill/decode throughput.
r1 = ask(0, prompt, 24, False)
m_before = metrics()
# Warm idle-slot restore on slot1: fill slot1, trigger cache-idle clear via
# slot0 activity, then restore slot1 with suffix.
ask(1, prompt, 1, False)
ask(0, "trigger idle save. Say hello.", 4, False)
m_mid = metrics()
r2 = ask(1, prompt + SUFFIX, 8, True)
m_after = metrics()
restore = timings(r2)
print(json.dumps({
    "fresh": timings(r1),
    "restore": restore,
    "metrics_before": {k: m_before.get(k, 0) for k in ("prompt_cache_restored_total", "prompt_cache_pure_append_total", "prompt_cache_full_reset_total", "n_kv_cache_disk_miss", "n_kv_cache_disk_restored")},
    "metrics_after": {k: m_after.get(k, 0) for k in ("prompt_cache_restored_total", "prompt_cache_pure_append_total", "prompt_cache_full_reset_total", "n_kv_cache_disk_miss", "n_kv_cache_disk_restored")},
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
    python3 - "$OUT_JSON" "$name" "$kind" "$ubatch" "$cram" "$raw" "$log" <<'PY'
import json, sys
out_path, name, kind, ubatch, cram, raw, log = sys.argv[1:8]
doc = json.loads(raw)
doc.update({"arm": name, "kind": kind, "ubatch": int(ubatch), "cache_ram": int(cram), "log": log})
with open(out_path, "a") as f:
    f.write(json.dumps(doc) + "\n")
r = doc["restore"]
print(name, "fresh", doc["fresh"], "restore", r)
PY
}

: > "$OUT_JSON"
for ub in $UBATCHES; do
    run_arm ubatch "$ub" 4096
done
for cr in $CACHE_RAMS; do
    if [[ "$cr" == "4096" ]]; then continue; fi
    run_arm cache_ram 256 "$cr"
done

python3 - "$OUT_JSON" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
for r in rows:
    print(f"{r['arm']:22s} fresh prompt_tps={r['fresh']['prompt_tps']:7.2f} "
          f"decode_tps={r['fresh']['decode_tps']:6.2f} restore cache_n={r['restore']['cache_n']} "
          f"prompt_n={r['restore']['prompt_n']}")
    assert r["restore"]["cache_n"] > 0, r
print("PASS: test-tunables-matrix (result:", sys.argv[1] + ")")
PY
