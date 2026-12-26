#!/usr/bin/env bash
# Local GPU scratch gate runner (never touches production units/ports).
# Requires idle cards because the scratch gates start their own servers.
# Usage: scripts/verify-gpu.sh [--quick]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
QUICK=0
[[ "${1:-}" == "--quick" ]] && QUICK=1

if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
    echo "verify-gpu: production engine process is running; run in an idle window or stop production first" >&2
    exit 2
fi
APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
if echo "$APPS" | grep -qiE 'llama|vitriol'; then
    echo "verify-gpu: compute apps still hold the cards: $APPS" >&2
    exit 2
fi

if [[ -d /scratch ]]; then
    RESULT_DIR="${VITRIOL_GATE_RESULT_DIR:-/scratch/vitriol-gates}"
else
    RESULT_DIR="${VITRIOL_GATE_RESULT_DIR:-$HOME/.cache/vitriol/gates}"
fi
mkdir -p "$RESULT_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
RESULT_FILE="$RESULT_DIR/$STAMP.json"
LOG_FILE="$RESULT_DIR/$STAMP.log"

if [[ "$QUICK" == "1" ]]; then
    GATES=(test-per-card-dual.sh test-pure-append.sh)
else
    GATES=(test-per-card-dual.sh test-pure-append.sh test-idle-slot-offload.sh test-banded-multiseq.sh test-split-restore.sh test-kvtier-smoke.sh)
fi

pass=0
fail=0
entries=()
for gate in "${GATES[@]}"; do
    echo "== $gate =="
    start=$(date +%s)
    if timeout 1800 bash "$ROOT/scripts/$gate" >>"$LOG_FILE" 2>&1; then
        status="pass"; pass=$((pass + 1))
    else
        status="fail"; fail=$((fail + 1))
        echo "FAIL: $gate (see $LOG_FILE)" >&2
        tail -20 "$LOG_FILE" >&2 || true
    fi
    elapsed=$(( $(date +%s) - start ))
    entries+=("{\"gate\":\"$gate\",\"status\":\"$status\",\"seconds\":$elapsed}")
done

{
    printf '{"ts":"%s","status":"%s","passed":%d,"failed":%d,"gates":[' \
        "$(date -Iseconds)" "$([[ $fail == 0 ]] && echo pass || echo fail)" "$pass" "$fail"
    printf '%s' "${entries[0]}"
    for entry in "${entries[@]:1}"; do printf ',%s' "$entry"; done
    printf ']}\n'
} >"$RESULT_FILE"
echo "result: $RESULT_FILE"
echo "log:    $LOG_FILE"
[[ "$fail" == "0" ]]
