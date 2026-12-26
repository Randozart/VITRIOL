#!/usr/bin/env bash
# Scratch decode-profile gate (further optimization plan Stage 1A).
# Measures single deep decode, same-card prefill contention, and two-slot
# decode at a configurable depth ladder with production-shaped cache flags.
# Requires an idle window (refuses while production engines run).
#
# Env:
#   VITRIOL_PROFILE_DEPTHS="1000 20000 48000"   optional include 120000 160000
#   VITRIOL_TEST_DEVICE=1  VITRIOL_TEST_PORT=8387
#   VITRIOL_TEST_SM_CAP=""  example: 0.65 for GPU0 display-capped profile
#   VITRIOL_TEST_VRAM_CELLS=196608  VITRIOL_TEST_UBATCH=256
#   VITRIOL_PROFILE_SIBLING=1  enable optional deep-idle-sibling arm per depth
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8387}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
VRAM_CELLS="${VITRIOL_TEST_VRAM_CELLS:-196608}"
UBATCH="${VITRIOL_TEST_UBATCH:-256}"
CACHE_RAM="${VITRIOL_TEST_CACHE_RAM:-4096}"
SM_CAP="${VITRIOL_TEST_SM_CAP:-}"
DEPTHS="${VITRIOL_PROFILE_DEPTHS:-1000 20000 48000}"
SIBLING="${VITRIOL_PROFILE_SIBLING:-0}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/vitriol-test-decode-profile-$$"
LOG="/scratch/builds/dream-engine-logs/test-decode-profile-$$.log"
OUT_JSON="/scratch/test-decode-profile-result.json"
PIDFILE="$SAVE/pid"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-decode-profile: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-decode-profile: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

cleanup() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        for _ in $(seq 1 30); do kill -0 "$(cat "$PIDFILE")" 2>/dev/null || break; sleep 0.5; done
    fi
    rm -rf "$SAVE"
}
trap cleanup EXIT

mkdir -p "$SAVE" /scratch/builds/dream-engine-logs
env CUDA_VISIBLE_DEVICES="$DEVICE" \
    VITRIOL_KV_VRAM_CELLS="$VRAM_CELLS" \
    VITRIOL_PERF_TRACE=1 \
    VITRIOL_DECODE_LOG=1 \
    VITRIOL_INKLING_BANDED_LOG=1 \
    ${SM_CAP:+VITRIOL_GPU_SM_CAP="$SM_CAP"} \
    LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    "$BIN" -m "$MODEL" -ngl 99 -c 368640 --host 127.0.0.1 --port "$PORT" \
    --parallel 2 --kv-unified-per-slot 184320 --slot-save-path "$SAVE" \
    --cache-ram "$CACHE_RAM" --slots --metrics --load-mode none -t 4 \
    --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
    --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
    --checkpoint-min-step 8192 --ctx-checkpoints 8 --kv-unified \
    --cache-idle-slots --ubatch-size "$UBATCH" >"$LOG" 2>&1 &
echo $! >"$PIDFILE"

h=""
for _ in $(seq 1 120); do
    h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    [[ "$h" == *'"ok"'* ]] && break
    sleep 2
done
if [[ "$h" != *'"ok"'* ]]; then
    echo "server did not become healthy (log: $LOG)" >&2
    tail -30 "$LOG" >&2
    exit 1
fi

python3 - "$PORT" "$LOG" "$OUT_JSON" "$DEPTHS" "$SIBLING" <<'PY'
import hashlib
import json
import re
import sys
import threading
import time
import urllib.request

port = int(sys.argv[1])
log_path = sys.argv[2]
out_path = sys.argv[3]
depths = [int(x) for x in sys.argv[4].split()]
sibling = sys.argv[5] == "1"
base = f"http://127.0.0.1:{port}"
SENT = (
    "The quick brown fox jumps over the lazy dog while the river flows "
    "quietly past the old stone bridge and the wind moves through the trees. "
)
SUFFIX = " The capital of France is"

def post(path, body, timeout=1800):
    req = urllib.request.Request(
        base + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())

def ask(slot, prompt, n_predict, cache_prompt=True):
    return post(
        "/completion",
        {
            "prompt": prompt,
            "n_predict": n_predict,
            "temperature": 0,
            "seed": 777,
            "stream": False,
            "id_slot": slot,
            "cache_prompt": cache_prompt,
            "ignore_eos": True,
        },
    )

def prompt_for(depth, extra=""):
    # ~25 tokens per repeated sentence; actual count is reported.
    reps = max(1, round(depth / 25.0))
    return f"profile {depth}. " + SENT * reps + extra

def parse_perf(text):
    server = []
    ubatch = []
    for line in text.splitlines():
        if "[vitriol-perf]" not in line:
            continue
        kv = dict(re.findall(r"(\w+)=([^\s]+)", line))
        if kv.get("phase") == "server":
            server.append(
                {
                    "n_tokens": int(kv.get("n_tokens", 0)),
                    "batch_tokens": int(kv.get("batch_tokens", 0)),
                    "decode_us": int(kv.get("decode_us", 0)),
                    "post_us": int(kv.get("post_us", 0)),
                }
            )
        elif kv.get("phase") == "ubatch":
            ubatch.append(
                {
                    "n_tokens": int(kv.get("n_tokens", 0)),
                    "n_seqs_unq": int(kv.get("n_seqs_unq", 0)),
                    "reused": int(kv.get("reused", 0)),
                    "build_us": int(kv.get("build_us", 0)),
                    "input_us": int(kv.get("input_us", 0)),
                    "compute_us": int(kv.get("compute_us", 0)),
                    "total_us": int(kv.get("total_us", 0)),
                }
            )
    return server, ubatch

def summarize_timings(doc):
    t = doc.get("timings") or {}
    return {
        "prompt_n": int(t.get("prompt_n") or 0),
        "cache_n": int(t.get("cache_n") or 0),
        "prompt_tps": round(float(t.get("prompt_per_second") or 0.0), 2),
        "decode_tps": round(float(t.get("predicted_per_second") or 0.0), 2),
        "predicted_n": int(t.get("predicted_n") or 0),
        "sha": hashlib.sha256((doc.get("content") or "").encode()).hexdigest()[:16],
    }

def perf_agg(server, ubatch):
    def stats(rows, key):
        vals = [r[key] for r in rows if r.get(key) is not None]
        if not vals:
            return {"n": 0, "mean": 0, "min": 0, "max": 0}
        return {
            "n": len(vals),
            "mean": round(sum(vals) / len(vals), 1),
            "min": min(vals),
            "max": max(vals),
        }
    decode_tokens = sum(r["n_tokens"] for r in server)
    return {
        "server_lines": len(server),
        "ubatch_lines": len(ubatch),
        "server_tokens": decode_tokens,
        "server_decode_us": stats(server, "decode_us"),
        "server_post_us": stats(server, "post_us"),
        "ubatch_build_us": stats(ubatch, "build_us"),
        "ubatch_compute_us": stats(ubatch, "compute_us"),
        "ubatch_total_us": stats(ubatch, "total_us"),
        "ubatch_n_tokens": sorted({r["n_tokens"] for r in ubatch}),
        "ubatch_n_seqs_unq": sorted({r["n_seqs_unq"] for r in ubatch}),
        "reused": sum(r["reused"] for r in ubatch),
    }

def log_pos():
    import os
    return os.path.getsize(log_path) if os.path.exists(log_path) else 0

def log_since(pos):
    with open(log_path, "rb") as f:
        f.seek(pos)
        return f.read().decode("utf-8", "replace")

results = {
    "argv_env": {
        "depths": depths,
        "sibling": sibling,
        "port": port,
    },
    "arms": [],
}

for depth in depths:
    prompt = prompt_for(depth)
    # Arm 1: single active deep decode (fresh prompt prefill + decode).
    pos = log_pos()
    r = ask(0, prompt, 24, cache_prompt=False)
    text = log_since(pos)
    server, ubatch = parse_perf(text)
    diag = [ln for ln in text.splitlines() if "[decode-diag]" in ln]
    arm = {
        "mode": "single_deep",
        "depth": depth,
        "timings": summarize_timings(r),
        "perf": perf_agg(server, ubatch),
        "decode_diag_last": diag[-1] if diag else "",
        "banded_dense_lines": sum("[banded] dense" in ln for ln in text.splitlines()),
    }
    results["arms"].append(arm)
    print("single_deep", depth, arm["timings"], "diag=", arm["decode_diag_last"])

    # Optional arm: deep idle sibling retained on slot1 while slot0 decodes.
    if sibling:
        ask(1, prompt_for(depth), 1, cache_prompt=False)
        pos = log_pos()
        r_sib = ask(0, prompt + SUFFIX, 24, cache_prompt=True)
        text = log_since(pos)
        server, ubatch = parse_perf(text)
        diag = [ln for ln in text.splitlines() if "[decode-diag]" in ln]
        arm_sib = {
            "mode": "deep_idle_sibling",
            "depth": depth,
            "timings": summarize_timings(r_sib),
            "perf": perf_agg(server, ubatch),
            "decode_diag_last": diag[-1] if diag else "",
            "banded_dense_lines": sum("[banded] dense" in ln for ln in text.splitlines()),
        }
        results["arms"].append(arm_sib)
        print("deep_idle_sibling", depth, arm_sib["timings"], "diag=", arm_sib["decode_diag_last"])

    # Arm 2: decode slot0 while slot1 prefills ~8k tokens on the same card.
    out = {}
    pos = log_pos()
    def do_decode():
        out["decode"] = ask(0, prompt + " Continue this sentence with a fact:" + SUFFIX, 40, cache_prompt=True)
    def do_prefill():
        time.sleep(0.7)
        out["prefill"] = ask(1, "contention prefill 8000. " + SENT * 320, 8, cache_prompt=False)
    t1 = threading.Thread(target=do_decode)
    t2 = threading.Thread(target=do_prefill)
    t1.start(); t2.start(); t1.join(); t2.join()
    text = log_since(pos)
    server, ubatch = parse_perf(text)
    diag = [ln for ln in text.splitlines() if "[decode-diag]" in ln]
    arm_c = {
        "mode": "decode_vs_prefill",
        "depth": depth,
        "decode_timings": summarize_timings(out.get("decode", {})),
        "prefill_timings": summarize_timings(out.get("prefill", {})),
        "perf": perf_agg(server, ubatch),
        "decode_diag_last": diag[-1] if diag else "",
        "banded_dense_lines": sum("[banded] dense" in ln for ln in text.splitlines()),
    }
    results["arms"].append(arm_c)
    print("decode_vs_prefill", depth, arm_c["decode_timings"], arm_c["prefill_timings"])

    # Arm 3: two decode slots sharing the card: slot0 deep state, slot1 has
    # just prefilled ~8k. Launch both continuations concurrently.
    out2 = {}
    pos = log_pos()
    def do_slot0():
        out2["slot0"] = ask(0, prompt + SUFFIX, 40, cache_prompt=True)
    def do_slot1():
        out2["slot1"] = ask(1, "contention prefill 8000. " + SENT * 320 + SUFFIX, 40, cache_prompt=True)
    t1 = threading.Thread(target=do_slot0)
    t2 = threading.Thread(target=do_slot1)
    t1.start(); t2.start(); t1.join(); t2.join()
    text = log_since(pos)
    server, ubatch = parse_perf(text)
    diag = [ln for ln in text.splitlines() if "[decode-diag]" in ln]
    arm_two = {
        "mode": "two_decode_same_card",
        "depth": depth,
        "slot0_timings": summarize_timings(out2.get("slot0", {})),
        "slot1_timings": summarize_timings(out2.get("slot1", {})),
        "perf": perf_agg(server, ubatch),
        "decode_diag_last": diag[-1] if diag else "",
        "banded_dense_lines": sum("[banded] dense" in ln for ln in text.splitlines()),
    }
    results["arms"].append(arm_two)
    print("two_decode_same_card", depth, arm_two["slot0_timings"], arm_two["slot1_timings"])

with open(out_path, "w") as f:
    json.dump(results, f, indent=2, sort_keys=True)
print("wrote", out_path)
PY

if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOG"; then
    echo "FAIL: reserve/alloc/compute/assert error in log ($LOG)" >&2
    exit 1
fi
if ! grep -aq "\[vitriol-perf\] phase=ubatch" "$LOG"; then
    echo "FAIL: no perf trace lines emitted ($LOG)" >&2
    exit 1
fi
echo "PASS: test-decode-profile (log: $LOG, result: $OUT_JSON)"
