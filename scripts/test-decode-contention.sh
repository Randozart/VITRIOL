#!/usr/bin/env bash
# Decode diagnostics / contention probe (slow-decode plan Stage 0).
#
# Runs on a scratch port/device only and refuses while production engines run.
# Measures:
#   1. deep active slot + idle sibling retention (with VITRIOL_DECODE_LOG=1)
#   2. decode beside a same-card prefill (current scheduler)
# and prints [decode-diag] geometry lines + timing summaries. Not a benchmark:
# a diagnostic gate for host-tier attribution and contention behavior.
#
# Usage: scripts/test-decode-contention.sh
# Env: VITRIOL_TEST_DEVICE (default 1), VITRIOL_TEST_PORT (default 8386),
#      VITRIOL_TEST_VRAM_CELLS (default 32768)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="${MODEL:-$HOME/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf}"
PORT="${VITRIOL_TEST_PORT:-8386}"
DEVICE="${VITRIOL_TEST_DEVICE:-1}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
SAVE="/scratch/vitriol-test-decode-contention-$$"
LOG="/scratch/builds/dream-engine-logs/test-decode-contention-$$.log"
PIDFILE="$SAVE/pid"

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "test-decode-contention: production engine process is running; run in an idle window" >&2
    exit 2
fi
[[ -x "$BIN" ]] || { echo "missing binary: $BIN" >&2; exit 2; }
[[ -f "$MODEL" ]] || { echo "missing model: $MODEL" >&2; exit 2; }

cleanup() {
    if [[ -f "$PIDFILE" ]]; then
        kill "$(cat "$PIDFILE")" 2>/dev/null || true
        sleep 2
    fi
    rm -rf "$SAVE"
}
trap cleanup EXIT

mkdir -p "$(dirname "$LOG")" "$SAVE"
env CUDA_VISIBLE_DEVICES="$DEVICE" \
    VITRIOL_KV_VRAM_CELLS="${VITRIOL_TEST_VRAM_CELLS:-32768}" \
    VITRIOL_DECODE_LOG=1 \
    VITRIOL_INKLING_BANDED_LOG=1 \
    LD_LIBRARY_PATH="$(dirname "$BIN")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    "$BIN" -m "$MODEL" -ngl 99 -c 131072 --host 127.0.0.1 --port "$PORT" \
    --parallel 2 --kv-unified-per-slot 65536 --slot-save-path "$SAVE" \
    --cache-ram 512 --slots --metrics --load-mode none -t 4 \
    --cache-type-k q4_0 --cache-type-v q4_0 -fa on \
    --alias "Lapis Occultus" --reasoning off --no-reasoning-preserve \
    --checkpoint-min-step 8192 --ctx-checkpoints 1 --kv-unified \
    --no-cache-idle-slots --ubatch-size 256 >"$LOG" 2>&1 &
echo $! >"$PIDFILE"

h=""
for _ in $(seq 1 90); do
    h=$(curl -s -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)
    [[ "$h" == *'"ok"'* ]] && break
    sleep 2
done
if [[ "$h" != *'"ok"'* ]]; then
    echo "server did not become healthy (log: $LOG)" >&2
    tail -20 "$LOG" >&2
    exit 1
fi

python3 - "$PORT" <<'PY'
import json
import threading
import time
import urllib.request

port = int(__import__("sys").argv[1])
base = f"http://127.0.0.1:{port}"
sentence = (
    "The quick brown fox jumps over the lazy dog while the river flows "
    "quietly past the old stone bridge and the wind moves through the trees. "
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


def ask(slot, prompt, n_predict=16, cache_prompt=False):
    return post(
        "/completion",
        {
            "prompt": prompt,
            "n_predict": n_predict,
            "temperature": 0,
            "seed": 1337,
            "stream": False,
            "id_slot": slot,
            "cache_prompt": cache_prompt,
            "ignore_eos": True,
        },
    )


def prompt_tokens(value):
    return f"probe {value}. " + sentence * max(1, round(value / 25.0))


def timings(doc):
    t = doc.get("timings") or {}
    return {
        "evaluated": doc.get("tokens_evaluated"),
        "predicted": doc.get("tokens_predicted"),
        "prompt_tps": round(float(t.get("prompt_per_second") or 0.0), 2),
        "decode_tps": round(float(t.get("predicted_per_second") or 0.0), 2),
    }


print("== stage A: deep slot0 + idle slot1 retention ==")
# Make slot0 deep (~48k tokens), then leave it idle and prefill slot1 (~40k).
a = ask(0, prompt_tokens(48000), n_predict=8)
print("slot0 deep:", timings(a))
b = ask(1, prompt_tokens(40000), n_predict=8)
print("slot1 active+idle-sibling:", timings(b))

print("== stage B: decode slot0 beside prefill slot1 ==")
# Fresh short prompt on slot0 generates; slot1 concurrently prefills ~8k.
samples = []
stop = threading.Event()


def sampler(seconds):
    end = time.time() + seconds
    while time.time() < end:
        try:
            with urllib.request.urlopen(base + "/slots", timeout=2) as r:
                slots = json.loads(r.read())
            row = []
            for s in slots:
                if s.get("is_processing"):
                    nt = (s.get("next_token") or [{}])[0]
                    row.append(
                        (
                            int(s.get("id", 0)),
                            bool(nt.get("n_decoded", 0) > 0),
                            round(float(s.get("decode_tps") or 0.0), 2),
                            round(float(s.get("prompt_tps") or 0.0), 2),
                        )
                    )
            if row:
                samples.append(row)
        except Exception:
            pass
        time.sleep(0.5)


t = threading.Thread(target=sampler, args=(25,), daemon=True)
t.start()
result = {}


def run_decode():
    result["decode"] = ask(0, "short decode probe. " * 4, n_predict=120)


def run_prefill():
    time.sleep(0.7)
    result["prefill"] = ask(1, prompt_tokens(8000), n_predict=8)


t1 = threading.Thread(target=run_decode)
t2 = threading.Thread(target=run_prefill)
t1.start()
t2.start()
t1.join()
t2.join()
stop.set()
t.join(timeout=2)
print("decode slot0:", timings(result.get("decode", {})))
print("prefill slot1:", timings(result.get("prefill", {})))
if samples:
    print("slot samples (id, decoding, decode_tps, prompt_tps):", samples[:8])
PY

echo "== decode-diag (tail) =="
grep -a '^\[decode-diag\]' "$LOG" | tail -12 || true
echo "LOG: $LOG"
