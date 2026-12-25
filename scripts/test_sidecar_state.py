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


if __name__ == "__main__":
    unittest.main()
