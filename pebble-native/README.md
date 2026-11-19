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

Initialization must happen before importing the Python binding, since the host
retains its first environment. Explicitly load the exact intended host DLL, keep
it alive, call exported PrepareEnvironment with that DLL's OrtGetApiBase, then
import the Python binding and register this bridge library in SessionOptions.
The bridge never chooses or loads a runtime itself. ABI18 is requested through
pinned ort-sys declarations. An existing environment without global pools is
rejected during inner-session creation; do not silently fall back to other math.

One environment/two intra-op threads/one inter-op thread/no spinning serves the
private inner sessions. Telemetry is disabled only for that selected process.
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

Native NUC investigation found bit-identical results on eight matrix controls and
all tested Dutch/English token/conditioning cases for forwarding and grouped gate/
up graphs, including cancellation/language switching. Forwarding adds a small
per-matrix dispatch cost. These are bounded experiments, not universal equivalence
or a performance win. Final paired worker results and remaining limits are in the
external source-bound evidence; no runtime is promoted without a repeatable win.
A graph-only grouped control distinguishes fusion benefit from bridge overhead.

Remote scripting resumed only after the NUC administrator approved its file-based
PowerShell runner. Live PTL, the running NUC app, and other VITRIOL applications
remain outside the experiment. No execution-policy bypass or encoded commands.
See ../.opencode/plans/2026-11-19-123259-pebble-rust-native-bridge.md.

PROVENANCE: Original Rust adapter and minimal ONNX protobuf writer,2026-11-19.
The writer uses public ONNX ModelProto/GraphProto/TensorProto field definitions;
native host load/execution validates its output. ort-sys is pinned in Cargo.lock,
MIT OR Apache-2.0. No upstream kernel implementation is copied into this crate.

Measured worker ABBA comparison on Core3 100U CPU2/P-mask5: first PCM means
baseline/Rust grouped2.651/2.681s and3.487/3.556s Dutch;2.800/2.830s and
2.547/2.553s English. These are small warm samples including acoustic decoder
and Perth, excluding STT/LLM/device playout. No repeatable gain; no default switch.
Graph-only grouping is a separate control with noisier token-stage results, not
an adopted optimization. Final negative/concurrent/streaming and repository gate
outcomes live in the external evidence rather than a universal quality claim.
