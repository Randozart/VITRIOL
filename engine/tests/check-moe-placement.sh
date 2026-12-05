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
check_plan_advisory() {
    echo "plan_advisory (I6)"
    local launcher="$repo/scripts/vitriol"
    if bash -n "$launcher"; then ok "launcher parses"; else bad "launcher has a syntax error"; return; fi
    if grep -q 'moe-advisory\|MoE advisory' "$launcher"; then
        ok "launcher carries the MoE advisory hook"
    else
        bad "launcher has no MoE advisory hook"
    fi
}

checks=("$@")
[[ ${#checks[@]} -eq 0 ]] && checks=(no_probe docs plan_advisory)

for c in "${checks[@]}"; do
    case "$c" in
        no_probe)      check_no_probe ;;
        docs)          check_docs ;;
        plan_advisory) check_plan_advisory ;;
        all)           check_no_probe; check_docs; check_plan_advisory ;;
        *) echo "unknown check: $c" >&2; exit 2 ;;
    esac
done

if [[ "$fail" -ne 0 ]]; then echo "RESULT: FAIL"; exit 1; fi
echo "RESULT: ok"
