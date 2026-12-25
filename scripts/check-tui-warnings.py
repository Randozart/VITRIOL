#!/usr/bin/env python3
"""Fail when `cargo check` for vitriol-tui reports a new Rust warning.

Existing warnings are recorded in scripts/tui-warning-baseline.json. Use
--write-baseline only after reviewing a deliberate warning change; never use
it to hide new diagnostics.
"""

import argparse
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TUI_DIR = ROOT / "vitriol-tui"
BASELINE = ROOT / "scripts" / "tui-warning-baseline.json"


def warning_key(item: dict) -> tuple[str, str, str]:
    """Normalize a cargo warning diagnostic to a file/line-free identity."""
    return (
        str(item.get("code") or ""),
        str(item.get("file") or ""),
        str(item.get("message") or ""),
    )


def collect_warnings() -> list[dict]:
    """Run cargo check with JSON diagnostics and return warning entries."""
    proc = subprocess.run(
        ["cargo", "check", "--message-format=json", "--quiet"],
        cwd=TUI_DIR,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        sys.stderr.write("cargo check failed:\n")
        sys.stderr.write(proc.stderr)
        raise SystemExit(2)
    warnings: list[dict] = []
    for line in proc.stdout.splitlines():
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("reason") != "compiler-message":
            continue
        message = obj.get("message") or {}
        if message.get("level") != "warning":
            continue
        spans = message.get("spans") or []
        file_name = spans[0].get("file_name") if spans else None
        warnings.append(
            {
                "code": (message.get("code") or {}).get("code"),
                "file": file_name,
                "message": message.get("message", ""),
            }
        )
    return warnings


def main() -> int:
    """Compare current warning multiset against the committed baseline."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="write the observed warnings to the baseline file",
    )
    args = parser.parse_args()

    current = collect_warnings()
    if args.write_baseline:
        payload = {
            "schema": 1,
            "warnings": sorted(current, key=warning_key),
        }
        BASELINE.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
        print(f"wrote {len(current)} warnings to {BASELINE}")
        return 0

    baseline = {"warnings": []}
    if BASELINE.exists():
        baseline = json.loads(BASELINE.read_text())
    baseline_counts = Counter(
        warning_key(item) for item in baseline.get("warnings", [])
    )
    current_counts = Counter(warning_key(item) for item in current)
    new = current_counts - baseline_counts
    if new:
        print("new Rust warnings in vitriol-tui:")
        for (code, file_name, message), count in sorted(new.items()):
            label = code or "warning"
            print(f"  [{label}] {file_name}: {message} (x{count})")
        return 1
    cleared = baseline_counts - current_counts
    print(
        f"tui warnings: {len(current)} observed, {sum(new.values())} new, "
        f"{sum(cleared.values())} cleared vs baseline"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
