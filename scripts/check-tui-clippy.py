#!/usr/bin/env python3
"""Gate targeted Clippy diagnostics for vitriol-tui against a baseline.

Only a small, low-noise set of lints is enabled; existing diagnostics are
recorded in scripts/tui-clippy-baseline.json and only new diagnostics fail.
"""

import argparse
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TUI_DIR = ROOT / "vitriol-tui"
BASELINE = ROOT / "scripts" / "tui-clippy-baseline.json"

TARGET_LINTS = [
    "clippy::redundant_clone",
    "clippy::ptr_arg",
    "clippy::needless_collect",
    "clippy::too_many_arguments",
    "clippy::large_enum_variant",
    "clippy::inefficient_to_string",
]


def warning_key(item: dict) -> tuple[str, str, str]:
    """Normalize a Clippy diagnostic to a file/line-free identity."""
    return (
        str(item.get("code") or ""),
        str(item.get("file") or ""),
        str(item.get("message") or ""),
    )


def collect_warnings() -> list[dict]:
    """Run cargo clippy with targeted lints and return JSON warnings."""
    cmd = [
        "cargo",
        "clippy",
        "--all-targets",
        "--message-format=json",
        "--quiet",
        "--",
        "-A",
        "warnings",
    ]
    for lint in TARGET_LINTS:
        cmd.extend(["-W", lint])
    proc = subprocess.run(
        cmd,
        cwd=TUI_DIR,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        sys.stderr.write("cargo clippy failed:\n")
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
        code = (message.get("code") or {}).get("code")
        if not code or not str(code).startswith("clippy::"):
            continue
        spans = message.get("spans") or []
        file_name = spans[0].get("file_name") if spans else None
        warnings.append(
            {"code": code, "file": file_name, "message": message.get("message", "")}
        )
    return warnings


def main() -> int:
    """Compare current targeted Clippy warnings against the baseline."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="write observed targeted warnings to the baseline file",
    )
    args = parser.parse_args()
    current = collect_warnings()
    if args.write_baseline:
        payload = {"schema": 1, "warnings": sorted(current, key=warning_key)}
        BASELINE.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
        print(f"wrote {len(current)} clippy warnings to {BASELINE}")
        return 0
    baseline = {"warnings": []}
    if BASELINE.exists():
        baseline = json.loads(BASELINE.read_text())
    base_counts = Counter(warning_key(item) for item in baseline.get("warnings", []))
    cur_counts = Counter(warning_key(item) for item in current)
    new = cur_counts - base_counts
    if new:
        print("new targeted Clippy warnings in vitriol-tui:")
        for (code, file_name, message), count in sorted(new.items()):
            print(f"  [{code}] {file_name}: {message} (x{count})")
        return 1
    cleared = base_counts - cur_counts
    print(
        f"tui clippy: {len(current)} observed, 0 new, "
        f"{sum(cleared.values())} cleared vs baseline"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
