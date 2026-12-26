#!/usr/bin/env python3
"""Schema/backward compatibility tests for lull_slot_persist identity state."""

import importlib.util
import json
import os
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
_SPEC = importlib.util.spec_from_file_location("lull_slot_persist", ROOT / "scripts" / "lull_slot_persist.py")
mod = importlib.util.module_from_spec(_SPEC)
assert _SPEC.loader is not None
_SPEC.loader.exec_module(mod)


class SidecarIdentitySchemaTests(unittest.TestCase):
    def test_store_writes_schema_and_loads_legacy(self):
        old_dir = mod.SAVE_DIR
        try:
            with tempfile.TemporaryDirectory() as td:
                mod.SAVE_DIR = td
                mod.store_identity(("boot-1", 123))
                with open(os.path.join(td, ".sidecar-identity.json")) as f:
                    raw = json.load(f)
                self.assertEqual(raw.get("schema"), 1)
                self.assertEqual(mod.load_identity(), ("boot-1", 123))
                # legacy file without schema still loads
                with open(os.path.join(td, ".sidecar-identity.json"), "w") as f:
                    json.dump({"boot_id": "boot-old", "pid": 9}, f)
                self.assertEqual(mod.load_identity(), ("boot-old", 9))
                # unknown schema is ignored rather than misread as current identity
                with open(os.path.join(td, ".sidecar-identity.json"), "w") as f:
                    json.dump({"schema": 7, "boot_id": "future", "pid": 1}, f)
                self.assertIsNone(mod.load_identity())
        finally:
            mod.SAVE_DIR = old_dir


class ClobberGuardTests(unittest.TestCase):
    def test_idle_slot_clobber_guard_preserves_sidecar(self):
        old_dir = mod.SAVE_DIR
        old_get, old_post, old_pid, old_ok = mod.get, mod.post, mod.server_pid, mod.PERSIST_OK
        try:
            with tempfile.TemporaryDirectory() as td:
                mod.SAVE_DIR = td
                fpath = os.path.join(td, "slot0.bin")
                payload = b"rich-idle-checkpoint" + b"x" * (10 * 1024 * 1024 + 1)
                with open(fpath, "wb") as f:
                    f.write(payload)
                mod.PERSIST_OK = True
                mod.server_pid = lambda: 12345
                mod.get = lambda path: [
                    {"id": 0, "is_processing": False, "n_prompt_tokens": 0}
                ]

                def fake_post(path, body):
                    with open(os.path.join(td, body["filename"]), "wb") as f:
                        f.write(b"stub")
                    return {"n_saved": 0, "n_written": len(b"stub")}

                mod.post = fake_post
                mod.save_idle({})
                with open(fpath, "rb") as f:
                    self.assertEqual(f.read(), payload)
                self.assertFalse(os.path.exists(os.path.join(td, "slot0.tmp.bin")))
        finally:
            mod.SAVE_DIR = old_dir
            mod.get, mod.post = old_get, old_post
            mod.server_pid = old_pid
            mod.PERSIST_OK = old_ok


if __name__ == "__main__":
    unittest.main()
