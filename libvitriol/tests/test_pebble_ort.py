import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import pebble_ort as adapter


class PebbleAdapterTests(unittest.TestCase):
    def test_import_does_not_load_runtime_or_change_exports(self):
        code = "import sys;sys.path.insert(0,sys.argv[1]);import pebble_ort;assert 'onnxruntime' not in sys.modules;assert 'onnx' not in sys.modules"
        subprocess.run(
            [sys.executable, "-c", code, str(Path(adapter.__file__).parent)], check=True
        )

    def test_wrong_source_fails_before_build(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "model.onnx"
            p.write_bytes(b"unknown graph")
            with self.assertRaisesRegex(ValueError, "Unsupported Pebble source"):
                adapter.build_last_logits(p, Path(d) / "new.onnx")

    def fixture(self, folder):
        import onnx

        source = folder / "source.onnx"
        weights = folder / "weights.bin"
        weights.write_bytes(bytes(range(32)))
        q = onnx.helper.make_tensor(
            "Q", onnx.TensorProto.UINT8, [16], bytes(range(16)), raw=True
        )
        q.ClearField("raw_data")
        q.data_location = onnx.TensorProto.EXTERNAL
        for key, value in [
            ("location", "weights.bin"),
            ("offset", "0"),
            ("length", "16"),
        ]:
            e = q.external_data.add()
            e.key = key
            e.value = value
        scale = onnx.helper.make_tensor("S", onnx.TensorProto.FLOAT, [1], [0.5])
        head = onnx.helper.make_node(
            "MatMulNBits",
            ["hidden", "Q", "S"],
            ["logits"],
            name="/lm_head/MatMul_Q4",
            domain="com.microsoft",
            K=32,
            N=1,
            bits=4,
            block_size=32,
            accuracy_level=4,
        )
        outputs = [
            onnx.helper.make_tensor_value_info(
                "logits", onnx.TensorProto.FLOAT, [1, "sequence", 1]
            )
        ] + [
            onnx.helper.make_tensor_value_info(
                f"present.{i}.{kind}", onnx.TensorProto.FLOAT, [1, 16, "total", 64]
            )
            for i in range(30)
            for kind in ["key", "value"]
        ]
        graph = onnx.helper.make_graph(
            [head],
            "fixture",
            [
                onnx.helper.make_tensor_value_info(
                    "hidden", onnx.TensorProto.FLOAT, [1, "sequence", 32]
                )
            ],
            outputs,
            initializer=[q, scale],
        )
        model = onnx.helper.make_model(graph)
        onnx.save_model(model, str(source))
        return source, model

    def test_only_tail_changes_and_weights_are_shared_unchanged(self):
        import onnx

        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            source, original = self.fixture(folder)
            target = folder / "private/model.onnx"
            with patch.object(adapter, "SOURCE_SHA256", adapter.digest(source)):
                manifest = adapter.build_last_logits(source, target)
            derived = onnx.load(str(target), load_external_data=False)
            self.assertEqual(
                [x.SerializeToString() for x in original.graph.initializer],
                [x.SerializeToString() for x in list(derived.graph.initializer)[:-1]],
            )
            self.assertTrue(
                os.path.samefile(folder / "weights.bin", target.parent / "weights.bin")
            )
            self.assertEqual(
                [x.SerializeToString() for x in list(original.graph.output)[1:]],
                [x.SerializeToString() for x in list(derived.graph.output)[1:]],
            )
            self.assertEqual(
                derived.graph.output[0].type.tensor_type.shape.dim[1].dim_value, 1
            )
            self.assertEqual(derived.graph.node[-2].op_type, "Gather")
            self.assertEqual(derived.graph.node[-1].input[0], "vitriol_last_hidden")
            self.assertEqual(
                manifest["assets"]["weights.bin"],
                adapter.digest(folder / "weights.bin"),
            )

    def test_existing_destination_and_foreign_asset_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            source, _ = self.fixture(folder)
            target = folder / "private/model.onnx"
            target.parent.mkdir()
            target.write_bytes(b"preserve")
            with patch.object(adapter, "SOURCE_SHA256", adapter.digest(source)):
                with self.assertRaisesRegex(ValueError, "Destination"):
                    adapter.build_last_logits(source, target)
                target.unlink()
                (target.parent / "weights.bin").write_bytes(b"foreign")
                with self.assertRaisesRegex(ValueError, "not the original"):
                    adapter.build_last_logits(source, target)
            self.assertEqual((target.parent / "weights.bin").read_bytes(), b"foreign")

    def test_bad_manifest_and_traversal_rejected_without_runtime(self):
        with tempfile.TemporaryDirectory() as d:
            graph = Path(d) / "model.onnx"
            graph.write_bytes(b"test")
            manifest = {
                "format": 1,
                "source_sha256": adapter.SOURCE_SHA256,
                "graph_sha256": adapter.digest(graph),
                "provider": "CPUExecutionProvider",
                "optimization": "last-position-vocabulary-projection",
                "layers": 30,
                "assets": {"../secret": "no"},
            }
            path = graph.with_suffix(".manifest.json")
            path.write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, "asset path"):
                adapter.create_cpu_session(graph)
            manifest["graph_sha256"] = "tampered"
            path.write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, "manifest mismatch"):
                adapter.create_cpu_session(graph)


if __name__ == "__main__":
    unittest.main()
