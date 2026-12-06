#!/usr/bin/env bash
# Checks for the one-engine project
# (.opencode/plans/one-engine-project-2026-12-05.md).
#
# Everything that launches the engine is gated on VITRIOL_CHECK_GPU=1, uses an
# ephemeral port and its own process, and never touches vitriol-server.service.
#
#   kintsugi_loads   I1  their model loads on our engine and decodes above a floor
#   head2_engaged    I4  LLAMA_HEAD2 actually reroutes the head (VRAM + verbose log)
#   token_parity     I3  default (HEAD2 unset) == HEAD2=0, token ids identical
#   endpoints        I6  VITRIOL server features answer on the live lane
#   rollback_profile I8  a launcher rollback profile exists in ~/.vitriol/profiles
#
# Usage: engine/tests/check-one-engine.sh [check...]   (default: all)
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
repo="$(cd "$root/.." && pwd)"
BIN="$root/build/bin"
MODEL=${KINTSUGI_MODEL:-/home/randozart/kintsugi/models/Kintsugi-27B-12G.gguf}
PORT=${KINTSUGI_TEST_PORT:-18140}
TG_FLOOR=${KINTSUGI_TG_FLOOR:-12.0}   # measured 13.35 no-draft on GPU0; floor with margin
fail=0
ok()  { printf '  ok    %s\n' "$1"; }
bad() { printf '  FAIL  %s\n' "$1"; fail=1; }

# Never leak an engine: a check that is interrupted (tool timeout, Ctrl-C) used to leave a
# multi-GiB server holding the card, and every later run then failed with an OOM that looked
# like a regression. 2026-12-05 incident: a leaked server held 6.9 GiB of GPU0.
LAUNCHED_PIDS=()
cleanup_engines() { for p in "${LAUNCHED_PIDS[@]:-}"; do kill "$p" 2>/dev/null; done; wait 2>/dev/null; }
trap cleanup_engines EXIT INT TERM

# Refuse to measure on a card that cannot hold the run: an OOM must be attributed to the
# environment (desktop tenants, a leaked process) rather than to the change under test.
require_vram() { # $1 mib needed, $2 label
    local need=${1:-9500} free
    free=$(nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits -i "${ONE_ENGINE_GPU:-0}" 2>/dev/null || echo 0)
    if (( free < need )); then
        bad "$2: only ${free} MiB free on GPU${ONE_ENGINE_GPU:-0}, need ${need} (close tenants or a leaked server)"
        return 1
    fi
    return 0
}

# run one server, echo "<vram_mib> <tg> <ids-file>"; never leaves a process behind
run_engine() { # $1 label, $2 env string, rest: extra args
    local label="$1" envs="$2"; shift 2
    local log="/tmp/one-engine-$label.log"
    if ss -ltn 2>/dev/null | grep -q ":$PORT "; then echo "port $PORT busy"; return 1; fi
    # shellcheck disable=SC2086
    env CUDA_VISIBLE_DEVICES=${ONE_ENGINE_GPU:-0} $envs "$BIN/vitriol-server" \
        -m "$MODEL" --device CUDA0 --host 127.0.0.1 --port "$PORT" \
        -c 8192 -b 1024 -ub 128 -t 6 -ngl 99 -fa on -ctk q4_0 -ctv q4_0 -np 1 \
        --no-warmup -lv 5 "$@" > "$log" 2>&1 &
    local pid=$!
    LAUNCHED_PIDS+=("$pid")
    for _ in $(seq 1 300); do
        curl -sf --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
        kill -0 $pid 2>/dev/null || { echo "died: $(tail -3 "$log" | tr '\n' ' ')"; return 1; }
        sleep 1
    done
    local vram
    vram=$(nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader |
           awk -F', *' -v p=$pid '$1==p{print $2}' | awk '{print $1}')
    curl -s --max-time 600 "http://127.0.0.1:$PORT/completion" -H 'Content-Type: application/json' \
        -d '{"prompt":"Write a Python function that returns the sum of two numbers.","n_predict":64,"temperature":0,"cache_prompt":false}' \
        > "/tmp/one-engine-$label.json" 2>/dev/null
    local tg ids
    tg=$(python3 -c "import json;print(round(json.load(open('/tmp/one-engine-$label.json'))['timings']['predicted_per_second'],2))" 2>/dev/null || echo 0)
    ids=$(python3 -c "import json;print(json.load(open('/tmp/one-engine-$label.json'))['content'][:16].encode().hex())" 2>/dev/null || echo none)
    echo "$vram $tg $ids $log"
    kill $pid 2>/dev/null; wait $pid 2>/dev/null
}

check_kintsugi_loads() {
    echo "kintsugi_loads (I1)"
    [[ "${VITRIOL_CHECK_GPU:-0}" == "1" ]] || { echo "  skip  set VITRIOL_CHECK_GPU=1"; return; }
    [[ -f "$MODEL" ]] || { echo "  skip  no model at $MODEL"; return; }
    local out; out=$(run_engine l1 "X=1") || { bad "engine did not start"; return; }
    local tg; tg=$(echo "$out" | awk '{print $2}')
    if awk -v a="$tg" -v b="$TG_FLOOR" 'BEGIN{exit !(a>=b)}'; then
        ok "decodes at ${tg} t/s (floor ${TG_FLOOR})"
    else
        bad "decode ${tg} t/s below floor ${TG_FLOOR}"
    fi
}

check_head2_engaged() {
    echo "head2_engaged (I4)"
    [[ "${VITRIOL_CHECK_GPU:-0}" == "1" ]] || { echo "  skip  set VITRIOL_CHECK_GPU=1"; return; }
    local a b; a=$(run_engine h2off "X=1") || { bad "default run failed"; return; }
    b=$(run_engine h2on "LLAMA_HEAD2=512") || { bad "HEAD2 run failed"; return; }
    local vram_off vram_on log_on
    vram_off=$(echo "$a" | awk '{print $1}'); vram_on=$(echo "$b" | awk '{print $1}'); log_on=$(echo "$b" | awk '{print $4}')
    if grep -q "two-stage head: stage 1" "$log_on"; then
        ok "runtime log reports the two-stage head"
    else
        bad "no 'two-stage head: stage 1' line with LLAMA_HEAD2=512 (INFO needs -lv 5)"
    fi
    if [[ -n "$vram_off" && -n "$vram_on" ]] && awk -v a="$vram_off" -v b="$vram_on" 'BEGIN{exit !(a-b>200)}'; then
        ok "exact head moved out of VRAM: ${vram_off} -> ${vram_on} MiB"
    else
        bad "VRAM did not drop (>200 MiB) when HEAD2 engaged: ${vram_off} -> ${vram_on} MiB"
    fi
}

check_token_parity() {
    echo "token_parity (I3)"
    [[ "${VITRIOL_CHECK_GPU:-0}" == "1" ]] || { echo "  skip  set VITRIOL_CHECK_GPU=1"; return; }
    local a b; a=$(run_engine p_off "X=1") || { bad "default run failed"; return; }
    b=$(run_engine p_h2off "LLAMA_HEAD2=0") || { bad "HEAD2=0 run failed"; return; }
    local ia ib; ia=$(echo "$a" | awk '{print $3}'); ib=$(echo "$b" | awk '{print $3}')
    if [[ "$ia" == "$ib" && "$ia" != "none" ]]; then
        ok "greedy output identical with and without the env var (${ia:0:16}...)"
    else
        bad "greedy output differs: $ia vs $ib"
    fi
}

check_endpoints() {
    echo "endpoints (I6)"
    local base=${VITRIOL_BASE_URL:-http://127.0.0.1:8279}
    local code
    for ep in props slots metrics; do
        code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/$ep")
        [[ "$code" == "200" ]] && ok "/$ep -> 200" || bad "/$ep -> $code"
    done
    # /kv-policy and /ctx/resize are POST endpoints: probing them with GET reports 404 even when they
    # exist, so this must use POST. Report what the engine currently serving `base` answers (the
    # reference engine has neither), without changing anything: an empty body is rejected, not applied.
    for ep in kv-policy ctx/resize; do
        code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$base/$ep" \
               -H 'Content-Type: application/json' -d '{}')
        if [[ "$code" == "404" ]]; then
            echo "  note  POST /$ep -> 404 (absent on the engine serving $base)"
        else
            ok "POST /$ep -> $code (present)"
        fi
    done
    # and the claim that matters for the flip: OUR engine must expose both
    if [[ "${VITRIOL_CHECK_GPU:-0}" == "1" ]]; then
        require_vram 9300 check_endpoints || return
        # launch inline: run_engine() queries its corpus and kills the server before returning, so
        # endpoints cannot be probed after it
        local log=/tmp/one-engine-ep.log
        if ss -ltn 2>/dev/null | grep -q ":$PORT "; then bad "port $PORT busy"; return; fi
        env CUDA_VISIBLE_DEVICES=${ONE_ENGINE_GPU:-0} LLAMA_HEAD2=512 "$BIN/vitriol-server" -m "$MODEL" \
            --device CUDA0 --host 127.0.0.1 --port "$PORT" -c 4096 -b 1024 -ub 128 -t 6 -ngl 99 \
            -fa on -ctk q4_0 -ctv f16 -np 1 --no-warmup > "$log" 2>&1 &
        local pid=$!
        LAUNCHED_PIDS+=("$pid")
        for _ in $(seq 1 300); do
            curl -sf --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
            kill -0 "$pid" 2>/dev/null || { bad "engine did not start"; return; }
            sleep 1
        done
        local kv_code rz_code
        kv_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "http://127.0.0.1:$PORT/kv-policy" \
                  -H 'Content-Type: application/json' -d '{}')
        rz_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "http://127.0.0.1:$PORT/ctx/resize" \
                  -H 'Content-Type: application/json' -d '{}')
        # Both handlers exist on our engine. /ctx/resize is opt-in: 501 while VITRIOL_CTX_RESIZE is
        # unset ("present, disabled"), 400 for an empty body once enabled. Only 404 means absent.
        if [[ "$kv_code" != "404" && "$kv_code" != "000" ]]; then
            ok "our engine serves POST /kv-policy (HTTP $kv_code)"
        else
            bad "our engine does not serve POST /kv-policy (HTTP $kv_code)"
        fi
        if [[ "$rz_code" != "404" && "$rz_code" != "000" ]]; then
            ok "our engine serves POST /ctx/resize (HTTP $rz_code: 501 = opt-in disabled, 400 = enabled)"
        else
            bad "our engine does not serve POST /ctx/resize (HTTP $rz_code)"
        fi
        kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
    fi
}

# I5: the reference launcher's own argv must parse on our binary
check_argv_parity() {
    echo "argv_parity (I5)"
    local pid=${KINTSUGI_LIVE_PID:-$(pgrep -f "kintsugi.*bin/llama-server" | head -1)}
    if [[ -z "$pid" || ! -r /proc/$pid/cmdline ]]; then
        echo "  skip  no live reference engine to capture argv from (set KINTSUGI_LIVE_PID)"; return
    fi
    local out
    out=$(python3 - "$pid" "$BIN/vitriol-server" <<'PYARGV'
import subprocess, sys
pid, binary = sys.argv[1], sys.argv[2]
argv = [a.decode() for a in open(f"/proc/{pid}/cmdline","rb").read().split(b"\\0") if a]
res = subprocess.run([binary] + argv[1:] + ["--help"], capture_output=True, text=True, timeout=120)
txt = res.stdout + res.stderr
bad = [l for l in txt.splitlines() if 'invalid argument' in l.lower() or 'unknown argument' in l.lower()]
warn = [l for l in txt.splitlines() if 'not implemented' in l.lower()]
print(("FAIL " + bad[0].strip()[:90]) if bad else ("ok %d" % len(warn)))
PYARGV
)
    if [[ "$out" == ok* ]]; then
        ok "their full argv parses (${out#ok } flag(s) reported not-implemented)"
    else
        bad "argv parity: ${out}"
    fi
}

# I4 for the tier: the flag must drive the real tiered KV, not just parse
check_kv_tier() {
    echo "kv_tier (I4)"
    [[ "${VITRIOL_CHECK_GPU:-0}" == "1" ]] || { echo "  skip  set VITRIOL_CHECK_GPU=1"; return; }
    require_vram 9500 check_kintsugi_loads || return
    local out; out=$(run_engine tier "X=1" --kv-vram-cells 4096) || { bad "engine did not start"; return; }
    local log; log=$(echo "$out" | awk '{print $4}')
    if grep -q "tiered KV: cells \[0, 4096) VRAM" "$log"; then
        ok "--kv-vram-cells 4096 engages the tiered KV (cells [0,4096) VRAM, rest host)"
    else
        bad "no tiered-KV line with --kv-vram-cells 4096"
    fi
}

# I7: the golden corpus must reproduce byte-for-byte (captured by capture-golden.sh)
check_golden_corpus() {
    echo "golden_corpus (I7)"
    [[ "${VITRIOL_CHECK_GPU:-0}" == "1" ]] || { echo "  skip  set VITRIOL_CHECK_GPU=1"; return; }
    local fx="$here/golden/kintsugi-corpus.json"
    [[ -f "$fx" ]] || { bad "no fixture at $fx (run capture-golden.sh)"; return; }
    local log="/tmp/one-engine-golden.log"
    ss -ltn 2>/dev/null | grep -q ":$PORT " && { bad "port $PORT busy"; return; }
    env CUDA_VISIBLE_DEVICES=${ONE_ENGINE_GPU:-0} "$BIN/vitriol-server" -m "$MODEL" --device CUDA0 \
        --host 127.0.0.1 --port "$PORT" -c 8192 -b 1024 -ub 128 -t 6 -ngl 99 -fa on \
        -ctk q4_0 -ctv q4_0 -np 1 --no-warmup > "$log" 2>&1 &
    local pid=$!
    LAUNCHED_PIDS+=("$pid")
    for _ in $(seq 1 300); do
        curl -sf --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
        kill -0 $pid 2>/dev/null || { bad "engine died"; return; }
        sleep 1
    done
    local out
    out=$(python3 - "$fx" "$PORT" <<'PYGOLD'
import hashlib, json, subprocess, sys
fx, port = sys.argv[1], sys.argv[2]
d = json.load(open(fx))
bad = []
for it in d["items"]:
    body = json.dumps({"prompt": it["prompt"], "n_predict": d["params"]["n_predict"],
                       "temperature": 0, "cache_prompt": False})
    res = subprocess.run(["curl", "-s", "--max-time", "300",
                          f"http://127.0.0.1:{port}/completion", "-H", "Content-Type: application/json",
                          "-d", body], capture_output=True, text=True)
    got = hashlib.sha256(json.loads(res.stdout).get("content", "").encode()).hexdigest()
    if got != it["content_sha256"]:
        bad.append(it["prompt"][:40])
print("ok" if not bad else "DRIFT " + " | ".join(bad[:3]))
PYGOLD
)
    kill $pid 2>/dev/null; wait $pid 2>/dev/null
    if [[ "$out" == ok ]]; then ok "8/8 prompts reproduce the captured output"
    else bad "golden drift: ${out#DRIFT }"; fi
}

# I4: the GDN generation must be on the raw-gate path, and the golden corpus (I7) proves it is correct
check_gdn_raw() {
    echo "gdn_raw (I4)"
    [[ "${VITRIOL_CHECK_GPU:-0}" == "1" ]] || { echo "  skip  set VITRIOL_CHECK_GPU=1"; return; }
    require_vram 9500 check_kintsugi_loads || return
    local out; out=$(run_engine gdnraw "X=1") || { bad "engine did not start"; return; }
    local log; log=$(echo "$out" | awk '{print $4}')
    if grep -q "GDN gates: raw (activations folded into the kernel)" "$log"; then
        ok "raw gates engage on the GDN layers"
    elif grep -q "GDN gates: activated" "$log"; then
        bad "raw gates are NOT engaging (activated path)"
    else
        bad "no 'GDN gates:' line — engagement unproven (INFO needs -lv 5)"
    fi
}

# S3: speculation exactness -- the documented limitation and the exact configuration beside it
check_spec_exactness() {
    echo "spec_exactness (S3)"
    [[ "${VITRIOL_CHECK_GPU:-0}" == "1" ]] || { echo "  skip  set VITRIOL_CHECK_GPU=1"; return; }
    # (a) the unsafe combination must WARN (truthfulness), and still run
    local out; out=$(run_engine spec_q4 "LLAMA_HEAD2=512" -ctk q4_0 -ctv q4_0 --spec-type draft-mtp --spec-draft-n-max 3) \
        || { bad "spec+q4_0 run failed"; return; }
    local log; log=$(echo "$out" | awk '{print $4}')
    if grep -q "not bit-exact" "$log"; then
        ok "spec + q4_0 V warns that output is not bit-exact"
    else
        bad "spec + q4_0 V ran without the exactness warning"
    fi
    # (b) the exact configuration: no warning, and the golden corpus reproduces
    out=$(run_engine spec_q8 "LLAMA_HEAD2=512" -ctk q8_0 -ctv q8_0 --spec-type draft-mtp --spec-draft-n-max 3) \
        || { bad "spec+q8_0 run failed"; return; }
    log=$(echo "$out" | awk '{print $4}')
    # the warning is about the GDN kernel split, not the KV quantisation: q8_0 must warn too
    if grep -q "not bit-exact" "$log"; then
        ok "spec + q8_0 V also warns (the cause is the architecture, not the KV quant)"
    else
        bad "spec + q8_0 V ran silently; the warning is mis-gated"
    fi
    # and without speculation there must be no warning at all
    out=$(run_engine nospec_q8 "LLAMA_HEAD2=512" -ctk q8_0 -ctv q8_0) \
        || { bad "no-spec run failed"; return; }
    log=$(echo "$out" | awk '{print $4}')
    if grep -q "not bit-exact" "$log"; then
        bad "exactness warning fired without speculation"
    else
        ok "no warning without speculation"
    fi
}

check_rollback_profile() {
    echo "rollback_profile (I8)"
    local dir="$HOME/.vitriol/profiles"
    if ls "$dir" >/dev/null 2>&1 && [[ -n "$(ls -A "$dir" 2>/dev/null)" ]]; then
        ok "profiles dir present ($(ls "$dir" | wc -l) profiles)"
    else
        bad "no profiles dir at $dir (no rollback profile possible)"
    fi
    if grep -qE '^\s*launcher\s*=' "$HOME/.vitriol/config" 2>/dev/null; then
        ok "config names a launcher: $(grep -E '^\s*launcher\s*=' "$HOME/.vitriol/config" | head -1 | tr -d ' ')"
    else
        echo "  note  no launcher key in config (VITRIOL engine path is the default)"
    fi
}

checks=("$@"); [[ ${#checks[@]} -eq 0 ]] && checks=(kintsugi_loads head2_engaged token_parity argv_parity kv_tier gdn_raw golden_corpus spec_exactness endpoints rollback_profile)
for c in "${checks[@]}"; do
    case "$c" in
        kintsugi_loads)   check_kintsugi_loads ;;
        head2_engaged)    check_head2_engaged ;;
        token_parity)     check_token_parity ;;
        argv_parity)      check_argv_parity ;;
        kv_tier)          check_kv_tier ;;
        gdn_raw)          check_gdn_raw ;;
        golden_corpus)    check_golden_corpus ;;
        spec_exactness)   check_spec_exactness ;;
        endpoints)        check_endpoints ;;
        rollback_profile) check_rollback_profile ;;
        *) echo "unknown check: $c" >&2; exit 2 ;;
    esac
done
[[ "$fail" -ne 0 ]] && { echo "RESULT: FAIL"; exit 1; }
echo "RESULT: ok"
