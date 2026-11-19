"""Opt-in, local-only ONNX CPU execution for the pinned Pebble transformer.

PROVENANCE: Original VITRIOL adapter, 2026-11-19. Uses ONNX Runtime's public
session API; the original model's operators/weights are not reimplemented.
Dependencies are imported only on explicit use. Existing clients stay unchanged.
The caller owns serialized generation, KV buffers, cancellation and EOS limits.
Experimental reference path: token parity passed on the NUC but no repeatable
latency gain was established. It is not selected by any existing application.
"""

import hashlib
import json
import os
from pathlib import Path

SOURCE_SHA256 = "7f8cdca83b2493536cbf3acf421199808a3d68736f55f4eabd20ef8a99da4313"


def digest(path):
    value = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def _asset_name(location):
    if (
        not location
        or Path(location).name != location
        or "/" in location
        or "\\" in location
    ):
        raise ValueError("Invalid Pebble asset path")
    return location


def _link_asset(original, target):
    if not target.exists():
        os.link(original, target)
        return
    if not os.path.samefile(original, target):
        raise ValueError("Existing external asset is not the original weight file")


def _link_weights(model, source, destination):
    assets = {}
    for tensor in model.graph.initializer:
        external = {item.key: item.value for item in tensor.external_data}
        location = external.get("location")
        if location is None or location in assets:
            continue
        _asset_name(location)
        original, target = source.parent / location, destination.parent / location
        _link_asset(original, target)
        assets[location] = digest(original)
    return assets


def _load_pinned_tail(source):
    import onnx

    model = onnx.load(str(source), load_external_data=False)
    nodes = list(model.graph.node)
    head = nodes[-1]
    if (
        head.op_type != "MatMulNBits"
        or head.name != "/lm_head/MatMul_Q4"
        or list(head.output) != ["logits"]
        or len(head.input) != 3
    ):
        raise ValueError("Unsupported Pebble vocabulary projection")
    outputs = [x.name for x in model.graph.output]
    expected = ["logits"] + [
        f"present.{i}.{kind}" for i in range(30) for kind in ("key", "value")
    ]
    if outputs != expected:
        raise ValueError("Unsupported Pebble cache contract")
    return model, head, nodes


def build_last_logits(source, destination):
    """Build a private graph; hard-link external weights without rewriting them.

    Requires a fresh destination on the same filesystem. Rejects other exports.
    Model/context caching belongs to the long-lived caller, never this builder.
    """
    source, destination = Path(source).resolve(), Path(destination).resolve()
    if digest(source) != SOURCE_SHA256:
        raise ValueError("Unsupported Pebble source graph")
    if destination == source or destination.exists():
        raise ValueError("Destination must be a new private graph")
    import onnx

    model, head, nodes = _load_pinned_tail(source)
    # Gather keeps sequence rank: [batch, sequence, hidden] -> [batch, 1, hidden].
    # Only the final vocabulary projection loses unused prompt-position work.
    indices = onnx.helper.make_tensor(
        "vitriol_last_position", onnx.TensorProto.INT64, [1], [-1]
    )
    model.graph.initializer.append(indices)
    selected = "vitriol_last_hidden"
    gather = onnx.helper.make_node(
        "Gather",
        [head.input[0], indices.name],
        [selected],
        axis=1,
        name="vitriol_last_hidden",
    )
    head.input[0] = selected
    model.graph.node.insert(len(nodes) - 1, gather)
    dimension = model.graph.output[0].type.tensor_type.shape.dim[1]
    dimension.ClearField("dim_param")
    dimension.dim_value = 1
    destination.parent.mkdir(parents=True, exist_ok=True)
    assets = _link_weights(model, source, destination)
    onnx.save_model(model, str(destination))
    manifest = {
        "format": 1,
        "source_sha256": SOURCE_SHA256,
        "graph_sha256": digest(destination),
        "assets": assets,
        "optimization": "last-position-vocabulary-projection",
        "provider": "CPUExecutionProvider",
        "layers": 30,
    }
    destination.with_suffix(".manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )
    return manifest


def _validate_assets(graph):
    manifest = json.loads(
        graph.with_suffix(".manifest.json").read_text(encoding="utf-8")
    )
    expected = {
        "format": 1,
        "source_sha256": SOURCE_SHA256,
        "provider": "CPUExecutionProvider",
        "layers": 30,
        "optimization": "last-position-vocabulary-projection",
    }
    if any(manifest.get(key) != value for key, value in expected.items()):
        raise ValueError("Pebble graph manifest mismatch")
    if not manifest.get("assets") or digest(graph) != manifest.get("graph_sha256"):
        raise ValueError("Pebble graph manifest mismatch")
    for location, expected in manifest["assets"].items():
        _asset_name(location)
        if digest(graph.parent / location) != expected:
            raise ValueError("Pebble weight hash mismatch")


def create_cpu_session(graph, threads=2):
    """Load an explicitly chosen, manifest-checked private graph, without fetches."""
    graph = Path(graph).resolve()
    _validate_assets(graph)
    if (
        not isinstance(threads, int)
        or isinstance(threads, bool)
        or not 1 <= threads <= 8
    ):
        raise ValueError("Invalid Pebble thread count")
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.add_session_config_entry("session.inter_op.allow_spinning", "0")
    session = ort.InferenceSession(
        str(graph), sess_options=options, providers=["CPUExecutionProvider"]
    )
    if session.get_providers() != ["CPUExecutionProvider"]:
        raise ValueError("Unexpected Pebble provider")
    return session
