#!/usr/bin/env bash
# Local fast hardening verifier (no production restarts / no GPU required).
# Usage: scripts/verify-fast.sh [--no-engine]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_ENGINE=1
if [[ "${1:-}" == "--no-engine" ]]; then
    RUN_ENGINE=0
fi

echo "== shell syntax =="
bash -n "$ROOT"/scripts/*.sh

echo "== python syntax + unit tests =="
python3 -m compileall -q "$ROOT/scripts" "$ROOT/tests" "$ROOT/libvitriol"
python3 -m unittest scripts/test_vitriol_router.py scripts/test_split_plan.py scripts/test_router_contract.py scripts/test_sidecar_state.py scripts/test_launcher_config.py scripts/test_parity_metrics.py

python3 scripts/check-vitriol-static.py

echo "== vitriol-tui fmt + tests + warning baseline =="
(cd "$ROOT/vitriol-tui" && cargo fmt --check && cargo test --quiet)
python3 "$ROOT/scripts/check-tui-warnings.py"
python3 "$ROOT/scripts/check-tui-clippy.py"
python3 "$ROOT/scripts/check-router-quality.py"

if [[ "$RUN_ENGINE" == "1" ]]; then
    echo "== engine CPU tests =="
    "$ROOT/scripts/verify-engine-cpu.sh"
fi

echo "== verify-fast PASS =="
