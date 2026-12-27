#!/usr/bin/env python3
"""Launcher config tests for the per-card prefill quantum knob (OP2)."""

import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
LAUNCHER = ROOT / "scripts" / "vitriol"


def write_config(
    home: pathlib.Path, value: str | None, extra: dict | None = None
) -> None:
    """Write a minimal profile config. ``extra`` overrides optional keys."""
    opts = extra or {}
    model_name = opts.get("model_name") or "model.gguf"
    cfgdir = home / ".vitriol"
    cfgdir.mkdir(parents=True, exist_ok=True)
    model = home / model_name
    model.write_bytes(b"")
    lines = [
        "[model]",
        f"path = {model}",
        "context = 65536",
        "threads = 4",
        "ngl = 99",
        "alias = Lapis Occultus",
        "[server]",
        "port = 8399",
        "parallel = 1",
        "cache_ram = 512",
        "cache_idle_slots = on",
    ]
    if value is not None:
        lines.append(f"prefill_chunk_when_decode = {value}")
    for key, cfg in (
        ("iter_target", "prefill_iter_target_ms"),
        ("thermal_guard", "adaptive_thermal_guard_c"),
        ("gc_sm", "prefill_gc_sm"),
    ):
        if opts.get(key) is not None:
            lines.append(f"{cfg} = {opts[key]}")
    lines += ["[kv]", "quant_mode = q4_0", "quant_mode_v = q4_0", "ubatch_size = 256"]
    if opts.get("spec_type") is not None:
        lines += ["[spec]", f"type = {opts['spec_type']}", "draft_n_max = 0"]
    (cfgdir / "config").write_text("\n".join(lines) + "\n")


def dry_run(home: pathlib.Path) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["HOME"] = str(home)
    env.pop("VITRIOL_PREFILL_CHUNK_WHEN_DECODE", None)
    env.pop("VITRIOL_PREFILL_ITER_TARGET_MS", None)
    env.pop("VITRIOL_ADAPTIVE_THERMAL_GUARD_C", None)
    env.pop("VITRIOL_PREFILL_GC_SM", None)
    return subprocess.run(
        [str(LAUNCHER), "serve", "--dry-run"],
        cwd=ROOT,
        env=env,
        text=True,
        capture_output=True,
        timeout=60,
        check=False,
    )


class _LauncherConfigBase(unittest.TestCase):
    """Shared temp-home fixture for launcher config tests."""

    def setUp(self) -> None:
        self.tmp = pathlib.Path(
            tempfile.mkdtemp(prefix="vitriol-launcher-cfg-", dir="/scratch")
        )

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)


class LauncherPrefillQuantumConfigTests(_LauncherConfigBase):
    def test_launcher_prefill_quantum_parse_dump(self):
        write_config(self.tmp, "32")
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("pq=32", proc.stdout)
        self.assertIn("VITRIOL-FINGERPRINT", proc.stdout)

    def test_launcher_prefill_quantum_zero_no_fingerprint_delta(self):
        write_config(self.tmp, "0")
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("pq=", proc.stdout)
        write_config(self.tmp, None)
        proc_default = dry_run(self.tmp)
        self.assertEqual(proc_default.returncode, 0, proc_default.stderr)
        self.assertNotIn("pq=", proc_default.stdout)

    def test_launcher_prefill_quantum_per_card_config(self):
        gpu0 = self.tmp / "gpu0-home"
        gpu1 = self.tmp / "gpu1-home"
        write_config(gpu0, "32", {"model_name": "gpu0.gguf"})
        write_config(gpu1, "0", {"model_name": "gpu1.gguf"})
        p0 = dry_run(gpu0)
        p1 = dry_run(gpu1)
        self.assertEqual(p0.returncode, 0, p0.stderr)
        self.assertEqual(p1.returncode, 0, p1.stderr)
        self.assertIn("pq=32", p0.stdout)
        self.assertNotIn("pq=", p1.stdout)
        self.assertIn("model=gpu0.gguf", p0.stdout)
        self.assertIn("model=gpu1.gguf", p1.stdout)

    def test_launcher_prefill_quantum_rejects_invalid(self):
        for value in ("-1", "abc", "65537", "032"):
            with self.subTest(value=value):
                write_config(self.tmp, value)
                proc = dry_run(self.tmp)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("prefill_chunk_when_decode", proc.stderr)

    def test_launcher_ngram_simple_config_dry_run(self):
        write_config(self.tmp, "0", {"spec_type": "ngram-simple"})
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("spec=ngram-simple:0", proc.stdout)

    def test_launcher_prefill_quantum_env_contract_static(self):
        body = LAUNCHER.read_text()
        self.assertIn('export VITRIOL_PREFILL_CHUNK_WHEN_DECODE="$raw"', body)
        self.assertIn("unset VITRIOL_PREFILL_CHUNK_WHEN_DECODE", body)

    def test_launcher_adaptive_target_parse_and_fingerprint(self):
        write_config(self.tmp, "32", {"iter_target": "200"})
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("pq=32", proc.stdout)
        self.assertIn("pqa=200", proc.stdout)

    def test_launcher_adaptive_target_zero_no_fingerprint_delta(self):
        write_config(self.tmp, "32", {"iter_target": "0"})
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("pqa=", proc.stdout)
        write_config(self.tmp, "32")
        proc_default = dry_run(self.tmp)
        self.assertEqual(proc_default.returncode, 0, proc_default.stderr)
        self.assertNotIn("pqa=", proc_default.stdout)

    def test_launcher_adaptive_target_rejects_invalid(self):
        for value in ("-1", "abc", "60001"):
            with self.subTest(value=value):
                write_config(self.tmp, "32", {"iter_target": value})
                proc = dry_run(self.tmp)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("prefill_iter_target_ms", proc.stderr)

    def test_launcher_adaptive_target_env_contract_static(self):
        body = LAUNCHER.read_text()
        self.assertIn('export VITRIOL_PREFILL_ITER_TARGET_MS="$raw_target"', body)
        self.assertIn("unset VITRIOL_PREFILL_ITER_TARGET_MS", body)

    def test_launcher_thermal_guard_parse_and_fingerprint(self):
        write_config(self.tmp, "32", {"iter_target": "120", "thermal_guard": "85"})
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("pqa=120", proc.stdout)
        self.assertIn("pgt=85", proc.stdout)

    def test_launcher_thermal_guard_zero_no_fingerprint_delta(self):
        write_config(self.tmp, "32", {"iter_target": "120", "thermal_guard": "0"})
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("pgt=", proc.stdout)
        write_config(self.tmp, "32", {"iter_target": "120"})
        proc_default = dry_run(self.tmp)
        self.assertEqual(proc_default.returncode, 0, proc_default.stderr)
        self.assertNotIn("pgt=", proc_default.stdout)

    def test_launcher_thermal_guard_rejects_invalid(self):
        for value in ("-1", "abc", "91", "085"):
            with self.subTest(value=value):
                write_config(
                    self.tmp, "32", {"iter_target": "120", "thermal_guard": value}
                )
                proc = dry_run(self.tmp)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("adaptive_thermal_guard_c", proc.stderr)

    def test_launcher_thermal_guard_env_contract_static(self):
        body = LAUNCHER.read_text()
        self.assertIn('export VITRIOL_ADAPTIVE_THERMAL_GUARD_C="$raw_guard"', body)
        self.assertIn("unset VITRIOL_ADAPTIVE_THERMAL_GUARD_C", body)


class LauncherPrefillGcSmConfigTests(_LauncherConfigBase):
    def test_launcher_prefill_gc_sm_parse_and_fingerprint(self):
        write_config(self.tmp, "32", {"gc_sm": "22"})
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("pgsc=22", proc.stdout)
        self.assertEqual(proc.stdout.count("pgsc=22"), 1)

    def test_launcher_prefill_gc_sm_list_accepted(self):
        write_config(self.tmp, "32", {"gc_sm": "22,20"})
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("pgsc=22,20", proc.stdout)

    def test_launcher_prefill_gc_sm_zero_no_fingerprint_delta(self):
        write_config(self.tmp, "32", {"gc_sm": "0"})
        proc = dry_run(self.tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("pgsc=", proc.stdout)
        write_config(self.tmp, "32")
        proc_default = dry_run(self.tmp)
        self.assertEqual(proc_default.returncode, 0, proc_default.stderr)
        self.assertNotIn("pgsc=", proc_default.stdout)

    def test_launcher_prefill_gc_sm_rejects_invalid(self):
        for value in ("-1", "abc", "022", "1025", "22,", ",22", "22,022"):
            with self.subTest(value=value):
                write_config(self.tmp, "32", {"gc_sm": value})
                proc = dry_run(self.tmp)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("prefill_gc_sm", proc.stderr)

    def test_launcher_prefill_gc_sm_env_contract_static(self):
        body = LAUNCHER.read_text()
        self.assertIn('export VITRIOL_PREFILL_GC_SM="$raw_gc"', body)
        self.assertIn("unset VITRIOL_PREFILL_GC_SM", body)


if __name__ == "__main__":
    unittest.main()
