#!/usr/bin/env python3
"""Gate Ruff diagnostics for router Python files against a baseline.

Runs a small set of quality rules (pyflakes/pycodestyle + blind except) and
fails only on new diagnostics relative to scripts/router-quality-baseline.json.
"""

import argparse
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGETS = [
    "scripts/vitriol-router.py",
    "scripts/test_vitriol_router.py",
]
BASELINE = ROOT / "scripts" / "router-quality-baseline.json"
SELECT = "E4,E7,E9,F,BLE001"


def ruff_key(item: dict) -> tuple[str, str, str]:
    """Normalize a Ruff diagnostic to a line-free identity."""
    filename = Path(str(item.get("filename") or "")).name
    return (
        str(item.get("code") or ""),
        filename,
        str(item.get("message") or ""),
    )


def collect_diagnostics() -> list[dict]:
    """Run ruff JSON and return normalized diagnostics."""
    cmd = [
        "ruff",
        "check",
        "--output-format=json",
        f"--select={SELECT}",
        *[str(ROOT / target) for target in TARGETS],
    ]
    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, check=False)
    if proc.returncode not in (0, 1):
        sys.stderr.write("ruff failed:\n")
        sys.stderr.write(proc.stderr)
        raise SystemExit(2)
    try:
        raw = json.loads(proc.stdout or "[]")
    except json.JSONDecodeError as exc:
        sys.stderr.write(f"ruff returned non-JSON: {exc}\n")
        raise SystemExit(2)
    result = []
    for item in raw:
        filename = Path(str(item.get("filename") or "")).name
        result.append(
            {
                "code": item.get("code"),
                "file": filename,
                "message": item.get("message"),
            }
        )
    return result


def main() -> int:
    """Compare current router Ruff diagnostics to the baseline."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write-baseline", action="store_true")
    args = parser.parse_args()
    current = collect_diagnostics()
    if args.write_baseline:
        payload = {"schema": 1, "diagnostics": sorted(current, key=ruff_key)}
        BASELINE.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
        print(f"wrote {len(current)} router diagnostics to {BASELINE}")
        return 0
    baseline = {"diagnostics": []}
    if BASELINE.exists():
        baseline = json.loads(BASELINE.read_text())
    base_counts = Counter(ruff_key(item) for item in baseline.get("diagnostics", []))
    cur_counts = Counter(ruff_key(item) for item in current)
    new = cur_counts - base_counts
    if new:
        print("new router quality diagnostics:")
        for (code, file_name, message), count in sorted(new.items()):
            print(f"  [{code}] {file_name}: {message} (x{count})")
        return 1
    cleared = base_counts - cur_counts
    print(
        f"router quality: {len(current)} observed, 0 new, "
        f"{sum(cleared.values())} cleared vs baseline"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
