#!/usr/bin/env python3
"""Small static consistency checks for VITRIOL's critical runtime knobs."""

import os
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
CRITICAL = [
    "VITRIOL_KV_VRAM_CELLS",
    "VITRIOL_CKPT_RING_PERSIST",
    "VITRIOL_CKPT_RING_MAX_MIB",
    "VITRIOL_CACHE_KEEP",
    "VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES",
    "VITRIOL_CTX_RESIZE",
    "VITRIOL_KV_CACHE_MAX_GB",
    "VITRIOL_KV_DISK_TRIM_X",
    "VITRIOL_PIPELINE_PARALLEL",
    "VITRIOL_PREFILL_CHUNK_WHEN_DECODE",
    "VITRIOL_PERF_TRACE",
]
RUNTIME_HEADER = ROOT / "engine" / "include" / "vitriol-runtime.h"


def fail(msg):
    print(f"FAIL: {msg}", file=sys.stderr)
    return 1


def main():
    text = RUNTIME_HEADER.read_text(errors="replace")
    for name in CRITICAL:
        if f'getenv("{name}")' not in text and f'getenv( "{name}" )' not in text:
            return fail(f"{name} missing from shared vitriol-runtime.h parser")
    allowed = {str(RUNTIME_HEADER)}
    pattern = re.compile(r'getenv\("(VITRIOL_[A-Z0-9_]+)"\)')
    roots = [ROOT / "engine" / "src", ROOT / "engine" / "tools" / "server"]
    for base in roots:
        for path in base.rglob("*"):
            if path.suffix not in {".cpp", ".h", ".cu", ".cuh"}:
                continue
            try:
                body = path.read_text(errors="replace")
            except OSError:
                continue
            for match in pattern.finditer(body):
                name = match.group(1)
                if name in CRITICAL and str(path) not in allowed:
                    return fail(f"{name} still parsed directly at {path.relative_to(ROOT)}")
    print("check-vitriol-static: PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
