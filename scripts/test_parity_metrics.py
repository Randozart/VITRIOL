#!/usr/bin/env python3
"""Unit tests for numeric-tolerance gate helpers (TG1/TG2)."""

import math
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import parity_metrics as pm  # noqa: E402


def make_response(content, steps):
    """Build a native /completion response from (id, token, chosen_lp, top) tuples."""
    probs = []
    for token_id, token, chosen_lp, top in steps:
        probs.append(
            {
                "id": token_id,
                "token": token,
                "logprob": chosen_lp,
                "top_logprobs": [
                    {"id": tid, "token": tok, "logprob": lp} for tid, tok, lp in top
                ],
            }
        )
    return {"content": content, "completion_probabilities": probs}


def near_tie_responses():
    base_top = [
        (1, " A", math.log(0.42)),
        (2, " B", math.log(0.40)),
        (3, " C", math.log(0.08)),
        (4, " D", math.log(0.06)),
        (5, " E", math.log(0.04)),
    ]
    cand_top = [
        (2, " B", math.log(0.41)),
        (1, " A", math.log(0.40)),
        (3, " C", math.log(0.09)),
        (4, " D", math.log(0.06)),
        (5, " E", math.log(0.04)),
    ]
    base = make_response(" A tail", [(1, " A", base_top[0][2], base_top)])
    cand = make_response(" B tail", [(2, " B", cand_top[0][2], cand_top)])
    return base, cand


class ParityMetricsTests(unittest.TestCase):
    def test_parity_metrics_same_path_repeat_exact(self):
        resp, _ = near_tie_responses()
        a = pm.extract_trace(resp)
        b = pm.extract_trace(resp)
        self.assertTrue(pm.same_path_equal(a, b))
        changed = make_response(" A changed", [(1, " A", -1.0, [(1, " A", -1.0)])])
        self.assertFalse(pm.same_path_equal(a, pm.extract_trace(changed)))

    def test_parity_metrics_near_tie_passes(self):
        base_resp, cand_resp = near_tie_responses()
        base = pm.extract_trace(base_resp)
        cand = pm.extract_trace(cand_resp)
        verdict = pm.compare_traces(base, cand)
        self.assertEqual(verdict["status"], "near_tie", verdict)
        self.assertEqual(verdict["first_diff"], 0)
        self.assertGreaterEqual(verdict["overlap"], 3)
        self.assertLessEqual(verdict["base_margin"], 0.10)
        self.assertLessEqual(verdict["cand_margin"], 0.10)
        self.assertLessEqual(verdict["max_logprob_delta"], 0.50)
        self.assertTrue(pm.verdict_passes(verdict, [True]))

    def test_parity_metrics_out_of_topk_fails(self):
        base_resp = make_response(
            " A",
            [
                (
                    1,
                    " A",
                    -0.9,
                    [
                        (1, " A", -0.9),
                        (2, " B", -0.95),
                        (3, " C", -2.0),
                        (4, " D", -3.0),
                        (5, " E", -4.0),
                    ],
                )
            ],
        )
        cand_resp = make_response(
            " F",
            [
                (
                    6,
                    " F",
                    -0.9,
                    [
                        (6, " F", -0.9),
                        (2, " B", -0.95),
                        (3, " C", -2.0),
                        (4, " D", -3.0),
                        (5, " E", -4.0),
                    ],
                )
            ],
        )
        verdict = pm.compare_traces(
            pm.extract_trace(base_resp), pm.extract_trace(cand_resp)
        )
        self.assertEqual(verdict["status"], "fail")
        self.assertIn(
            verdict["reason"],
            ("chosen_token_not_in_other_top", "topk_overlap_too_low"),
        )

    def test_parity_metrics_margin_and_logprob_fail(self):
        base_resp = make_response(
            " A",
            [
                (
                    1,
                    " A",
                    -0.05,
                    [
                        (1, " A", -0.05),
                        (2, " B", -3.0),
                        (3, " C", -4.0),
                        (4, " D", -5.0),
                        (5, " E", -6.0),
                    ],
                )
            ],
        )
        cand_resp = make_response(
            " B",
            [
                (
                    2,
                    " B",
                    -0.05,
                    [
                        (2, " B", -0.05),
                        (1, " A", -3.0),
                        (3, " C", -4.0),
                        (4, " D", -5.0),
                        (5, " E", -6.0),
                    ],
                )
            ],
        )
        verdict = pm.compare_traces(
            pm.extract_trace(base_resp), pm.extract_trace(cand_resp)
        )
        self.assertEqual(verdict["status"], "fail")
        self.assertEqual(verdict["reason"], "margin_too_high")

        # Same near-tie probabilities but an intentionally tiny logprob bound.
        near_base, near_cand = near_tie_responses()
        tight = pm.compare_traces(
            pm.extract_trace(near_base),
            pm.extract_trace(near_cand),
            thresholds={"max_logprob_delta": 0.01},
        )
        self.assertEqual(tight["status"], "fail")
        self.assertEqual(tight["reason"], "logprob_delta_too_high")

    def test_parity_metrics_france_germany_tie_flip_within_calibration(self):
        base_top = [
            (151194, " France", math.log(0.45892)),
            (153067, " Germany", math.log(0.33492)),
            (165985, " Italy", math.log(0.08456)),
            (153630, " Japan", math.log(0.04762)),
            (155496, " England", math.log(0.02114)),
        ]
        cand_top = [
            (153067, " Germany", math.log(0.52612)),
            (151194, " France", math.log(0.19564)),
            (165985, " Italy", math.log(0.13538)),
            (153630, " Japan", math.log(0.03782)),
            (171260, " Spain", math.log(0.03405)),
        ]
        base = make_response(
            " France", [(151194, " France", math.log(0.45892), base_top)]
        )
        cand = make_response(
            " Germany", [(153067, " Germany", math.log(0.52612), cand_top)]
        )
        verdict = pm.compare_traces(pm.extract_trace(base), pm.extract_trace(cand))
        self.assertEqual(verdict["status"], "near_tie", verdict)
        self.assertAlmostEqual(verdict["base_margin"], 0.124, places=3)
        self.assertAlmostEqual(verdict["cand_margin"], 0.330481, places=5)
        self.assertGreater(verdict["max_logprob_delta"], 0.8)
        self.assertTrue(pm.verdict_passes(verdict, [True]))
        # A confident flip (margin 0.45) still fails closed.
        hi_base = make_response(
            " A",
            [
                (
                    1,
                    " A",
                    math.log(0.70),
                    [(1, " A", math.log(0.70)), (2, " B", math.log(0.25))],
                )
            ],
        )
        hi_cand = make_response(
            " B",
            [
                (
                    2,
                    " B",
                    math.log(0.70),
                    [(2, " B", math.log(0.70)), (1, " A", math.log(0.25))],
                )
            ],
        )
        hi = pm.compare_traces(pm.extract_trace(hi_base), pm.extract_trace(hi_cand))
        self.assertEqual(hi["status"], "fail")
        self.assertIn(hi["reason"], ("margin_too_high", "topk_overlap_too_low"))

    def test_parity_metrics_missing_trace_fails_closed(self):
        with self.assertRaises(ValueError):
            pm.extract_trace({})
        with self.assertRaises(ValueError):
            pm.extract_trace({"content": " x", "completion_probabilities": []})
        with self.assertRaises(ValueError):
            pm.extract_trace(
                {
                    "content": " x",
                    "completion_probabilities": [
                        {"id": 1, "token": " x", "logprob": -0.1}
                    ],
                }
            )
        self.assertEqual(
            pm.compare_traces(
                {"steps": [], "content": ""}, {"steps": [], "content": ""}
            ),
            {"status": "fail", "reason": "empty_trace"},
        )

    def test_parity_metrics_semantic_failure_fails(self):
        self.assertTrue(pm.semantic_check("contains", " Paris.", "Paris"))
        self.assertFalse(pm.semantic_check("contains", " Berlin.", "Paris"))
        self.assertTrue(pm.semantic_check("json", '{"ok": true}', {"ok": True}))
        self.assertFalse(pm.semantic_check("json", "not json"))
        self.assertTrue(pm.semantic_check("needle", " code: ZX-4821", "ZX-4821"))
        self.assertFalse(pm.semantic_check("needle", " code: NONE", "ZX-4821"))
        base, cand = near_tie_responses()
        verdict = pm.compare_traces(pm.extract_trace(base), pm.extract_trace(cand))
        self.assertTrue(pm.verdict_passes(verdict, [True]))
        self.assertFalse(pm.verdict_passes(verdict, [False]))


if __name__ == "__main__":
    unittest.main()
