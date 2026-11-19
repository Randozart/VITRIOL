# Optional Rust Pebble native bridge

Explicit CPU operator `vitriol.pebble::VitriolMatMulNBits`; no existing VITRIOL
application imports, installs or selects this standalone crate. Runtime arithmetic
is performed by the same host ONNX Runtime, not a second linked runtime.

The first low-level CreateOp/InvokeOp experiment missed normal weight prepacking:
its matrices differed and were much slower. The retained-session implementation
instead copies original UInt4 packed bytes and Float32 block scales unchanged
into a minimal in-memory one-node ONNX model. Host ORT performs its normal constant
prepacking once. Rust retains the native session, forwards activations and writes
directly into the caller's preallocated output. Bits4/block32/accuracy4 are fixed.
No fp16 scale rounding, weight requantization or Python inference callback.

Use only the C API passed to RegisterCustomOps by the actual host. Do not load a
separate runtime DLL to initialize a global environment: the Python wheel can
contain a separate core, despite matching versions. The identity guard rejects
mixed tables. The early global-pool experiment was excluded from qualification
when this guard exposed that issue. The bridge never chooses or loads a runtime.
ABI18 is requested through pinned ort-sys declarations.

The retained inner sessions use the actual host environment, two intra-op threads
and one inter-op thread per session, with spinning disabled. This creates extra
idle helper threads per matrix session and is a cost to measure, not an optimal
shared-pool claim. Telemetry is disabled only for that selected private process.
The immutable registration domain/environment live for the loaded library's
lifetime; per-kernel session handles release after outstanding calls finish.
The host runtime must remain loaded throughout. No mutable cross-turn model cache
is held by the bridge. The caller owns shared KV, turn boundaries, cancellation,
EOS/domain guards, speech pronunciation, acoustic rendering and watermarking.
CPU/batch/shape/constant/quantization contracts fail closed; FFI errors propagate
and Rust panics are caught at fallible entry points. This does not prove foreign
runtime code safe for all possible inputs.

```powershell
cargo fmt --check --manifest-path pebble-native/Cargo.toml
cargo test --locked --offline --manifest-path pebble-native/Cargo.toml
cargo clippy --locked --offline --all-targets --manifest-path pebble-native/Cargo.toml -- -D warnings
cargo build --release --locked --offline --manifest-path pebble-native/Cargo.toml
```

The actual-host matrix route passed eight bit-identical controls plus malformed
attribute/constant/shape and concurrent-run tests. Earlier corpus/audio numbers
from the global-environment route are excluded, even where outputs matched.
Final actual-host corpus/cancellation/audio/latency results are external. No
existing application or default is switched without a repeatable safe speed win.

Remote scripting resumed only after the NUC administrator approved its file-based
PowerShell runner. Live PTL, the running NUC app, and other VITRIOL applications
remain outside the experiment. No execution-policy bypass or encoded commands.
See ../.opencode/plans/2026-11-19-123259-pebble-rust-native-bridge.md.

PROVENANCE: Original Rust adapter and minimal ONNX protobuf writer,2026-11-19.
The writer uses public ONNX ModelProto/GraphProto/TensorProto field definitions;
native host load/execution validates its output. ort-sys is pinned in Cargo.lock,
MIT OR Apache-2.0. No upstream kernel implementation is copied into this crate.

