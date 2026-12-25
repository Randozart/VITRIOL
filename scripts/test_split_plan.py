#!/usr/bin/env python3
"""Unit tests for the split-aware GGUF placement planner."""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import vitriol_split_plan as plan


def inkling_fixture():
    meta = {
        "general.architecture": "inkling2",
        "inkling2.block_count": 48,
        "inkling2.num_loops": 3,
        "inkling2.loop.core_start": 6,
        "inkling2.loop.core_end": 18,
        "inkling2.attention.sliding_window_pattern": [1, 1, 1, 1, 1, 0] * 8,
        "inkling2.attention.head_count": 16,
        "inkling2.attention.head_count_kv": 8,
        "inkling2.embedding_length": 2048,
        "inkling2.attention.key_length": 128,
        "inkling2.attention.value_length": 128,
    }
    tensors = []
    for ip in range(24):
        size_mb = 330.0 if ip not in (5, 11, 17, 23) else 415.0
        tensors.append(
            {
                "name": f"blk.{ip}.attn_q.weight",
                "dims": [2048, 2048],
                "type": 2,
                "offset": int(len(tensors) * 1_000_000),
            }
        )
        tensors[-1]["_size_mb"] = size_mb
    tensors.append(
        {
            "name": "output.weight",
            "dims": [2048, 2048],
            "type": 2,
            "offset": len(tensors) * 1_000_000,
        }
    )
    tensors.append(
        {
            "name": "token_embd.weight",
            "dims": [2048, 2048],
            "type": 2,
            "offset": len(tensors) * 1_000_000,
        }
    )
    # Use synthetic evenly-sized tensors so sizes are predictable from offsets.
    return meta, tensors, 32, (len(tensors)) * 1_000_000 + 32


class SplitPlanTests(unittest.TestCase):
    def test_inkling_12_13_geometry(self):
        meta, tensors, data_start, file_size = inkling_fixture()
        result = plan.plan_split(
            meta, tensors, data_start, file_size, "12,13", 737280, "q4_0", 2
        )
        self.assertEqual(result["n_phys_layers"], 24)
        self.assertEqual(result["n_visits"], 48)
        self.assertEqual(result["hops"], 5)
        self.assertEqual(result["output_device"], 1)
        c0, c1 = result["cards"]
        self.assertEqual((c0["physical_layers"], c1["physical_layers"]), (12, 12))
        self.assertEqual((c0["visits"], c1["visits"]), (24, 24))
        self.assertEqual((c0["full_attn_visits"], c1["full_attn_visits"]), (4, 4))
        self.assertTrue(c1["output_head"])
        self.assertGreater(c1["weights_mib"], c0["weights_mib"])

    def test_non_looped_identity(self):
        meta = {
            "general.architecture": "llama",
            "llama.block_count": 4,
            "llama.attention.sliding_window_pattern": [0, 0, 0, 0],
            "llama.attention.head_count": 8,
            "llama.attention.head_count_kv": 8,
            "llama.embedding_length": 1024,
        }
        tensors = [
            {
                "name": f"blk.{i}.attn_q.weight",
                "dims": [1],
                "type": 2,
                "offset": i * 1000,
            }
            for i in range(4)
        ]
        result = plan.plan_split(meta, tensors, 32, 5000, "2,3", 1000, "q4_0", 2)
        self.assertEqual(result["n_visits"], 4)
        self.assertEqual(result["hops"], 1)
        self.assertEqual(result["cards"][0]["physical_layers"], 2)
        self.assertEqual(result["cards"][1]["physical_layers"], 2)
        self.assertEqual(result["cards"][1]["output_head"], True)

    def test_11_14_full_attn_shift(self):
        meta, tensors, data_start, file_size = inkling_fixture()
        result = plan.plan_split(
            meta, tensors, data_start, file_size, "11,14", 737280, "q4_0", 2
        )
        c0, c1 = result["cards"]
        self.assertEqual((c0["physical_layers"], c1["physical_layers"]), (11, 13))
        self.assertEqual((c0["visits"], c1["visits"]), (21, 27))
        self.assertEqual((c0["full_attn_visits"], c1["full_attn_visits"]), (1, 7))


if __name__ == "__main__":
    unittest.main()
