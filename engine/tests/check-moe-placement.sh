#!/usr/bin/env bash
# Checks for the MoE expert-placement hardening plan
# (.opencode/plans/moe-expert-placement-hardening-2026-12-05.md).
#
# Usage: engine/tests/check-moe-placement.sh [check...]
#   no_probe     I1  no leftover O1/O1b probe in the CUDA backend
#   docs         I7  docs state the sparse-path precondition
#   plan_advisory I6 vitriol serve --plan MoE advisory is advisory-only
#   all          (default) every check that does not need a GPU
#
# Checks that launch the engine are skipped unless VITRIOL_CHECK_GPU=1, and never
# touch vitriol-server.service (they use an ephemeral port and their own process).
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"          # engine/
repo="$(cd "$root/.." && pwd)"          # VITRIOL/
BIN="$root/build/bin"
fail=0
ok()   { printf '  ok    %s\n' "$1"; }
bad()  { printf '  FAIL  %s\n' "$1"; fail=1; }

# --- I1: the probe is gone ---------------------------------------------------
check_no_probe() {
    echo "no_probe (I1)"
    local so="$BIN/libggml-cuda.so"
    if [[ ! -f "$so" ]]; then bad "libggml-cuda.so not built at $so"; return; fi
    local n
    n=$(strings "$so" | grep -c 'VITRIOL_SUP\|VITRIOL_MMID' || true)
    if [[ "$n" -eq 0 ]]; then ok "no VITRIOL_SUP / VITRIOL_MMID strings in $(basename "$so")"; else bad "$n probe string(s) still in $(basename "$so")"; fi

    # the source must not reintroduce them without a gate
    local src_hits
    src_hits=$(grep -c 'VITRIOL_SUP\|VITRIOL_MMID' "$root/ggml/src/ggml-cuda/ggml-cuda.cu" || true)
    if [[ "$src_hits" -eq 0 ]]; then ok "no probe in ggml-cuda.cu"; else bad "$src_hits probe reference(s) in ggml-cuda.cu"; fi

    # an ungated stderr print inside mul_mat_id would be a regression of this check
    if awk '/static void ggml_cuda_mul_mat_id/,/^}/' "$root/ggml/src/ggml-cuda/ggml-cuda.cu" | grep -q 'cudaPointerGetAttributes'; then
        bad "cudaPointerGetAttributes is back in ggml_cuda_mul_mat_id (per-token cost)"
    else
        ok "no per-token cudaPointerGetAttributes in ggml_cuda_mul_mat_id"
    fi
}

# --- I7: docs match code -----------------------------------------------------
check_docs() {
    echo "docs (I7)"
    local f="$repo/docs/engine-settings.md"
    if grep -q 'sparse' "$f" && grep -q 'USAGE_WEIGHTS\|host buffer' "$f"; then
        ok "engine-settings.md states the host-buffer/sparse precondition"
    else
        bad "engine-settings.md does not state that n_cpu_moe is the sparse-path switch"
    fi
    if grep -q 'host buffer' "$root/docs/models.md"; then
        ok "engine/docs/models.md states the host-buffer precondition"
    else
        bad "engine/docs/models.md lacks the host-buffer precondition note"
    fi
}

# --- I6: plan advice is advisory --------------------------------------------
# Runs the real launcher against a sandboxed HOME and a throwaway config: no
# engine is launched, vitriol-server.service is untouched, no config is rewritten.
check_plan_advisory() {
    echo "plan_advisory (I6)"
    local launcher="$repo/scripts/vitriol"
    if bash -n "$launcher"; then ok "launcher parses"; else bad "launcher has a syntax error"; return; fi
    if grep -q 'moe-advisory' "$launcher"; then
        ok "launcher carries the MoE advisory hook"
    else
        bad "launcher has no MoE advisory hook"; return
    fi

    local moe_model=/home/randozart/Models/inkling-2-mini/Inkling-2-Mini-IQ4_NL.gguf
    local dense_model=/home/randozart/Models/gemma-4-12b-it-Q4_K_M.gguf
    if [[ ! -f "$moe_model" || ! -f "$dense_model" ]]; then
        echo "  skip  no fixture models on disk (MoE + dense needed)"
        return
    fi

    local sb; sb=$(mktemp -d)
    mkdir -p "$sb/.vitriol"
    write_cfg() { # $1 model  $2 n_cpu_moe  $3 ctx
        cat > "$sb/.vitriol/config" <<EOF
[gpu]
device = 0
tensor_split = 1,1
[model]
path = $1
context = $3
threads = 4
ngl = 99
alias = Lapis Occultus
n_cpu_moe = $2
mmap = off
[vitriol]
mode = off
EOF
    }

    # a: oversize MoE with no expert offload -> advice, exit 2
    write_cfg "$moe_model" 0 262144
    local rc=0
    HOME="$sb" timeout 300 "$launcher" serve --plan > "$sb/a.txt" 2>&1 || rc=$?
    [[ $rc -eq 2 ]] && ok "oversize MoE: exit 2 preserved" || bad "oversize MoE: exit $rc (expected 2)"
    grep -q 'MoE model' "$sb/a.txt" && ok "oversize MoE + n_cpu_moe=0 gets the advisory" || bad "advisory missing for oversize MoE"
    grep -q -- '-ncmoe' "$sb/a.txt" && ok "advisory names -ncmoe" || bad "advisory does not name -ncmoe"

    # b: same model with experts already offloaded -> no advice
    write_cfg "$moe_model" 24 262144
    rc=0; HOME="$sb" timeout 300 "$launcher" serve --plan > "$sb/b.txt" 2>&1 || rc=$?
    [[ $rc -eq 2 ]] && ok "MoE with n_cpu_moe=24: exit 2 preserved" || bad "MoE ncmoe=24: exit $rc"
    grep -q 'MoE model' "$sb/b.txt" && bad "advisory shown although n_cpu_moe != 0" || ok "no advisory when experts are already offloaded"

    # c: dense oversize model -> short, but no MoE advice
    write_cfg "$dense_model" 0 262144
    rc=0; HOME="$sb" timeout 300 "$launcher" serve --plan > "$sb/c.txt" 2>&1 || rc=$?
    grep -q 'SHORT' "$sb/c.txt" && [[ $rc -eq 2 ]] && ok "dense oversize still reports SHORT/exit 2" || bad "dense oversize lost its verdict"
    grep -q 'MoE model' "$sb/c.txt" && bad "MoE advisory shown for a dense model" || ok "no MoE advisory for a dense model"

    rm -rf "$sb"
}

# --- looped archs: partial -ngl warning (needs a GPU + the Inkling fixture) ---
check_looped_warn() {
    echo "looped_warn (looped-arch -ngl trap)"
    local model=/home/randozart/Models/inkling-2-mini/Inkling-2-Mini-IQ4_NL.gguf
    if [[ "${VITRIOL_CHECK_GPU:-0}" != "1" ]]; then echo "  skip  set VITRIOL_CHECK_GPU=1 to run"; return; fi
    if [[ ! -f "$model" ]]; then echo "  skip  fixture model absent"; return; fi
    local log; log=$(mktemp)
    CUDA_VISIBLE_DEVICES=0 timeout 600 "$BIN/vitriol-server" -m "$model" --device CUDA0 \
        --host 127.0.0.1 --port 18119 -c 512 -ngl 24 -ncmoe 24 -t 4 -np 1 >"$log" 2>&1 &
    local pid=$!
    for _ in $(seq 1 300); do
        curl -sf --max-time 2 http://127.0.0.1:18119/health >/dev/null 2>&1 && break
        kill -0 $pid 2>/dev/null || break
        sleep 1
    done
    if grep -q 'looped architecture' "$log" && grep -q 'use -ngl .* to cover every slot' "$log"; then
        ok "partial -ngl on a looped arch warns and names the full value"
    else
        bad "no looped-arch offload warning in the load log"
    fi
    kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -f "$log"
}

checks=("$@")
[[ ${#checks[@]} -eq 0 ]] && checks=(no_probe docs plan_advisory)

for c in "${checks[@]}"; do
    case "$c" in
        no_probe)      check_no_probe ;;
        docs)          check_docs ;;
        plan_advisory) check_plan_advisory ;;
        looped_warn)   check_looped_warn ;;
        all)           check_no_probe; check_docs; check_plan_advisory ;;
        *) echo "unknown check: $c" >&2; exit 2 ;;
    esac
done

if [[ "$fail" -ne 0 ]]; then echo "RESULT: FAIL"; exit 1; fi
echo "RESULT: ok"
