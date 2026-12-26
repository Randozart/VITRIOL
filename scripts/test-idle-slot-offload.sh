#!/usr/bin/env bash
# Idle-slot KV residency scratch gate (slow-decode plan Stage 2 / SD4).
#
# Prefers upstream --cache-idle-slots: a deep idle sibling is saved to the
# host prompt cache and cleared when a new task launches, keeping the active
# deep slot's KV run inside vram_cells. Refuses while production engines run.
#
# Gates:
#   test_idle_slot_offload_keeps_active_all_vram
#   test_idle_slot_offload_restore_pure_append
#   test_idle_slot_offload_golden_parity (trace tolerance + semantic canary;
#     same-path restore repeat must be exact)
#   test_idle_slot_clobber_guard_preserves_sidecar
#
# Usage: scripts/test-idle-slot-offload.sh
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8384),
#      VITRIOL_TEST_CACHE_RAM (default 4096), VITRIOL_TEST_VRAM_CELLS (default 32768)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8384}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
CACHE_RAM="${VITRIOL_TEST_CACHE_RAM:-4096}"
VRAM_CELLS="${VITRIOL_TEST_VRAM_CELLS:-32768}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/vitriol-test-idle-offload-$$"
LOG="/scratch/builds/dream-engine-logs/test-idle-slot-offload-$$.log"
PIDFILE="$SAVE/pid"
OUT_JSON="/scratch/test-idle-slot-offload-$$.json"
SAVE_FRESH="/scratch/vitriol-test-idle-offload-fresh-$$"
LOG_FRESH="/scratch/builds/dream-engine-logs/test-idle-slot-offload-fresh-$$.log"
CONTENT_FILE="/scratch/test-idle-slot-offload-content-$$.json"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-idle-slot-offload: production engine process is running; run in an idle window" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "test-idle-slot-offload: compute apps still hold the cards: $APPS" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

cleanup() {
    stop_engine
    rm -rf "$SAVE" "$SAVE_FRESH" "$OUT_JSON" "$CONTENT_FILE"
}
trap cleanup EXIT

stop_engine() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        for _ in $(seq 1 30); do
            kill -0 "$(cat "$PIDFILE")" 2>/dev/null || break
            sleep 0.5
        done
        rm -f "$PIDFILE"
    fi
}

start_engine() {
    local save="$1" log="$2" cache_flag="$3"
    mkdir -p "$(dirname "$log")" "$save"
    env CUDA_VISIBLE_DEVICES="$DEVICE" \
        VITRIOL_KV_VRAM_CELLS="$VRAM_CELLS" \
        VITRIOL_DECODE_LOG=1 \
        VITRIOL_INKLING_BANDED_LOG=1 \
        LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
        "$BIN" -m "$MODEL" -ngl 99 -c 131072 --host 127.0.0.1 --port "$PORT" \
        --parallel 2 --kv-unified-per-slot 65536 --slot-save-path "$save" \
        --cache-ram "$CACHE_RAM" --slots --metrics --load-mode none -t 4 \
        --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
        --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
        --checkpoint-min-step 8192 --ctx-checkpoints 8 --kv-unified \
        "$cache_flag" --ubatch-size 256 >"$log" 2>&1 &
    echo $! >"$PIDFILE"
    local h=""
    for _ in $(seq 1 90); do
        h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
        [[ "$h" == *'"ok"'* ]] && return 0
        sleep 2
    done
    echo "server did not become healthy (log: $log)" >&2
    tail -20 "$log" >&2
    exit 1
}

start_engine "$SAVE" "$LOG" --cache-idle-slots

python3 - "$PORT" "$SAVE" "$LOG" "$OUT_JSON" "$ROOT" "$CACHE_RAM" "$VRAM_CELLS" "$CONTENT_FILE" <<'PY'
import json
import os
import sys
import time
import urllib.request

port = int(sys.argv[1])
save_dir = sys.argv[2]
log_path = sys.argv[3]
out_path = sys.argv[4]
root = sys.argv[5]
cache_ram = int(sys.argv[6])
vram_cells = int(sys.argv[7])
content_path = sys.argv[8]
sys.path.insert(0, os.path.join(root, "scripts"))
import parity_metrics as pm  # noqa: E402
base = f"http://127.0.0.1:{port}"
sentence = (
    "The quick brown fox jumps over the lazy dog while the river flows "
    "quietly past the old stone bridge and the wind moves through the trees. "
)
suffix = (
    " The capital of France is"
)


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
            "n_probs": 5,
            "stream": False,
            "id_slot": slot,
            "cache_prompt": cache_prompt,
            "ignore_eos": True,
        },
    )


def prompt_tokens(value, extra=""):
    return f"probe {value}. " + sentence * max(1, round(value / 25.0)) + extra


def metric_value(name):
    with urllib.request.urlopen(base + "/metrics", timeout=10) as r:
        for line in r.read().decode().splitlines():
            if line.startswith("llamacpp:" + name + " "):
                return float(line.split()[1])
    return 0.0


def log_pos():
    return os.path.getsize(log_path) if os.path.exists(log_path) else 0


def log_since(pos):
    with open(log_path, "rb") as f:
        f.seek(pos)
        return f.read().decode("utf-8", "replace")


def timings(doc):
    t = doc.get("timings") or {}
    return {
        "prompt_n": int(t.get("prompt_n") or 0),
        "cache_n": int(t.get("cache_n") or 0),
        "prompt_tps": round(float(t.get("prompt_per_second") or 0.0), 2),
        "decode_tps": round(float(t.get("predicted_per_second") or 0.0), 2),
    }


# A: deep idle sibling (~40k tokens > vram_cells), kept on GPU0/slot1.
deep_p1 = prompt_tokens(40000)
r_a = ask(1, deep_p1, 1, cache_prompt=False)
print("T1 idle sibling deep:", timings(r_a))

# B: launch active slot0 (~24k < vram_cells); cache-idle-slots must save+clear
# the idle slot1 so active decode stays inside the VRAM cell window.
active_p0 = prompt_tokens(24000)
pure_before = metric_value("prompt_cache_pure_append_total")
pos_b = log_pos()
r_b = ask(0, active_p0, 48, cache_prompt=True)
tb = timings(r_b)
log_b = log_since(pos_b)
print("T2 active deep decode:", tb)
assert tb["decode_tps"] > 0, tb
diag = [ln for ln in log_b.splitlines() if "[decode-diag]" in ln]
print("decode-diag lines:", len(diag), (diag[-1] if diag else ""))
assert not any("Compute error" in ln or "failed to reserve" in ln for ln in log_b.splitlines())
if diag:
    host_bad = [ln for ln in diag if "host_in_range=0" not in ln]
    assert not host_bad, [ln for ln in host_bad[-3:]]
    print("PASS: test_idle_slot_offload_keeps_active_all_vram", "host_in_range=0 x", len(diag))
else:
    raise AssertionError("no [decode-diag] line during active decode")

# C: next turn on slot1 restores the cached prefix (pure append, no full re-prefill)
restore_before = metric_value("prompt_cache_restored_total")
pos_c = log_pos()
r_c = ask(1, deep_p1 + suffix, 8, cache_prompt=True)
tc = timings(r_c)
log_c = log_since(pos_c)
print("T3 restore pure append:", tc, "content-len", len(r_c.get("content", "")))
assert tc["cache_n"] > 1000, tc
assert tc["prompt_n"] < 1500, tc
assert "forcing full prompt re-processing" not in log_c
pure_after = metric_value("prompt_cache_pure_append_total")
restore_after = metric_value("prompt_cache_restored_total")
assert pure_after > pure_before or restore_after > restore_before, (
    tc, pure_before, pure_after, restore_before, restore_after
)
print("PASS: test_idle_slot_offload_restore_pure_append", tc)
cached_trace = pm.extract_trace(r_c)
# Same-path restore repeat: the identical request/path must reproduce exactly.
r_c_repeat = ask(1, deep_p1 + suffix, 8, cache_prompt=True)
repeat_trace = pm.extract_trace(r_c_repeat)
if r_c.get("content") != r_c_repeat.get("content") or cached_trace.get("ids") != repeat_trace.get("ids"):
    raise AssertionError(
        f"restore repeat content/token mismatch: first={r_c.get('content')!r} repeat={r_c_repeat.get('content')!r}"
    )
print("PASS: test_idle_slot_offload_restore_repeat_content_ids")

# D: clobber guard — slot0 is now idle/cleared by cache-idle-slots; a real
# sidecar save must not overwrite a rich existing slot0.bin with a stub.
rich = os.path.join(save_dir, "slot0.bin")
rich_payload = b"rich-idle-checkpoint" + b"x" * (10 * 1024 * 1024 + 1)
with open(rich, "wb") as f:
    f.write(rich_payload)
# Make slot1 active so only idle slot0 is considered by save_idle.
ask(1, prompt_tokens(1000), 16, cache_prompt=False)
sys.path.insert(0, os.path.join(root, "scripts"))
import lull_slot_persist  # noqa: E402

lull_slot_persist.PORT = port
lull_slot_persist.BASE = base
lull_slot_persist.SAVE_DIR = save_dir
lull_slot_persist.PERSIST_OK = True
lull_slot_persist.save_idle({})
raw = open(rich, "rb").read()
if raw != rich_payload:
    raise AssertionError("clobber guard overwrote rich slot0.bin")
if os.path.exists(os.path.join(save_dir, "slot0.tmp.bin")):
    raise AssertionError("clobber guard left slot0.tmp.bin")
print("PASS: test_idle_slot_clobber_guard_preserves_sidecar", len(raw), "bytes")

# Save cached output for the clean fresh-server reference run below.
json.dump(
    {
        "content": r_c.get("content", ""),
        "trace": cached_trace,
        "cache_ram": cache_ram,
        "vram_cells": vram_cells,
        "active_decode_tps": tb["decode_tps"],
        "decode_diag_lines": len(diag),
        "restore": tc,
    },
    open(content_path, "w"),
)
import hashlib  # noqa: E402
print("cached_content_sha256:", hashlib.sha256(r_c.get("content", "").encode()).hexdigest())
PY

if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|forcing full prompt re-processing" "$LOG"; then
    echo "FAIL: reserve/alloc/full-reprefill error in log (see $LOG)" >&2
    exit 1
fi

# E: golden parity against a clean fresh-cache reference server (same binary,
# no idle-slot cache state). Mirrors test-pure-append.sh's fresh-reference pass.
stop_engine
start_engine "$SAVE_FRESH" "$LOG_FRESH" --no-cache-idle-slots
python3 - "$ROOT" "$PORT" "$CONTENT_FILE" "$OUT_JSON" <<'PY'
import json, os, sys, urllib.request
root = sys.argv[1]; port = int(sys.argv[2]); content_path = sys.argv[3]; out_path = sys.argv[4]
sys.path.insert(0, os.path.join(root, "scripts"))
import parity_metrics as pm
cached = json.load(open(content_path))
base = f"http://127.0.0.1:{port}"
sentence = (
    "The quick brown fox jumps over the lazy dog while the river flows "
    "quietly past the old stone bridge and the wind moves through the trees. "
)
suffix = (
    " The capital of France is"
)
def post(path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.loads(r.read())
prompt = f"probe 40000. " + sentence * max(1, round(40000 / 25.0)) + suffix
fresh = post("/completion", {"prompt": prompt, "n_predict": 8, "temperature": 0,
    "seed": 777, "n_probs": 5, "stream": False, "id_slot": 1, "cache_prompt": False,
    "ignore_eos": True})
fresh_trace = pm.extract_trace(fresh)
verdict = pm.compare_traces(cached["trace"], fresh_trace)
sem_cached = pm.semantic_check("contains", cached["content"], "Paris")
sem_fresh = pm.semantic_check("contains", fresh["content"], "Paris")
if not pm.verdict_passes(verdict, [sem_cached, sem_fresh]):
    raise AssertionError(
        f"golden parity failed: verdict={verdict} cached={cached['content']!r} fresh={fresh.get('content')!r}"
    )
out = dict(cached)
out["fresh_timings"] = fresh.get("timings") or {}
out["golden_parity"] = verdict
out["semantics"] = {"cached_paris": sem_cached, "fresh_paris": sem_fresh}
json.dump(out, open(out_path, "w"))
print("PASS: test_idle_slot_offload_golden_parity", verdict["status"], verdict)
PY
if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|forcing full prompt re-processing" "$LOG_FRESH"; then
    echo "FAIL: reserve/alloc/full-reprefill error in fresh log (see $LOG_FRESH)" >&2
    exit 1
fi
echo "PASS: test-idle-slot-offload (cache_ram=${CACHE_RAM}, vram_cells=${VRAM_CELLS})"
