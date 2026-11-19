# Optional Rust Pebble native bridge prototype

This standalone cdylib exposes an explicit ONNX Runtime custom operator:
`vitriol.pebble::VitriolMatMulNBits`. It is not imported, installed or selected by
any existing VITRIOL application. No runtime binary is linked or downloaded.
Pinned ort-sys declarations request ABI18 from the host runtime.

The prototype forwards original uint4 weights, fp32 block scales and attributes
(bits4, block32, accuracy4) into the host MatMulNBits operator through its C API.
Rust owns kernel/attribute/shape/status handles; it does not convert block scales
to fp16 or implement a different dot product. The host still determines its
prepacking/dispatch behavior: arithmetic and performance parity are unverified
until native matrix and full conditioned speech tests run. A forwarding bridge
alone is not expected to improve an already native built-in operator.

Build and local guards, with the repository's pinned Rust toolchain:

```powershell
cargo test --locked --offline --manifest-path pebble-native/Cargo.toml
cargo clippy --locked --offline --all-targets --manifest-path pebble-native/Cargo.toml -- -D warnings
cargo build --release --locked --offline --manifest-path pebble-native/Cargo.toml
```

Register the resulting library only in an isolated test session using the host
runtime's custom-library API. Original graphs are not changed automatically.
CPU/batch/shape/constant/quantization contracts fail closed. One immutable custom
operator domain is retained per loaded library to outlive sessions; per-kernel
operator handles are released after outstanding calls finish. No mutable
cross-turn inference cache is held here. The caller owns turn serialization,
shared KV, cancellation/EOS limits, pronunciation and acoustic rendering.

Status2026-11-19: build,2 Rust guard tests and strict Clippy passed. NUC file-based
script execution is blocked by its PowerShell policy; no native arithmetic,
speech-token, cancellation, offline or latency qualification is claimed for this
prototype. Remote work stopped pending administrator approval. Live PTL and
production Wosss were not stopped or changed. See the dated plan in
`../.opencode/plans/2026-11-19-123259-pebble-rust-native-bridge.md`.

PROVENANCE: Original Rust adapter,2026-11-19. ort-sys is pinned in Cargo.lock,
MIT OR Apache-2.0. Existing ONNX Runtime performs its original quantized math;
no upstream kernel implementation was copied into this crate.
