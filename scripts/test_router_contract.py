#!/usr/bin/env python3
"""Shared Responses namespace-budget contract fixture with engine tests."""

import importlib.util
import json
import os
import pathlib
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_SPEC = importlib.util.spec_from_file_location(
    "vitriol_router", pathlib.Path(ROOT) / "scripts" / "vitriol-router.py"
)
vr = importlib.util.module_from_spec(_SPEC)
assert _SPEC.loader is not None
_SPEC.loader.exec_module(vr)


class RouterContractTests(unittest.TestCase):
    def test_shared_fixture_budget_rules(self):
        path = os.path.join(ROOT, "engine", "tests", "fixtures", "responses-tools-contract.json")
        with open(path, encoding="utf-8") as f:
            body = json.load(f)
        old = os.environ.get("VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES")
        os.environ["VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES"] = "1024"
        try:
            tools = body["tools"]
            fn, codex, notes, huge = tools
            base = vr._tool_chars({"tools": [fn]})
            self.assertEqual(vr._tool_chars({"tools": [fn, codex]}), base)
            self.assertEqual(vr._tool_chars({"tools": [fn, huge]}), base)
            with_notes = vr._tool_chars({"tools": [fn, notes]})
            self.assertGreater(with_notes, base)
            self.assertEqual(vr._tool_chars(body), with_notes)
            self.assertGreater(vr.estimate_tokens(body), 0)
        finally:
            if old is None:
                os.environ.pop("VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES", None)
            else:
                os.environ["VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES"] = old


if __name__ == "__main__":
    unittest.main()
