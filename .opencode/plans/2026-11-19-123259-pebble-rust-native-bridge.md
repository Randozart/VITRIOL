# Rust native Pebble quantized operator bridge
Created: 2026-11-19T12:32:59.9632848+01:00 (Europe/Amsterdam, UTC+01:00)
Purpose: Implement and benchmark a real native Rust bridge for Pebble on the NUC, eliminating Python custom-op callbacks and preserving approved speech quantization arithmetic. User explicitly prefers Rust and authorizes isolated implementation/benchmarks; keep live PTL and other VITRIOL applications untouched.
Related: 2026-11-19-120000-pebble-cpu-kernels.md; outputs/wosss-vitriol-kernels/validation.json. Current base private branch4978419; unrelated docs/OFFICINA.md edit preserved. Existing deployed shared-KV CPU2/P-mask5 baseline, NUC Core3 100U,16GB,ORT1.32.
Scope: New standalone optional Rust cdylib crate and reviewable graph/benchmark tooling, no workspace/default profile/client/server changes or binary installation. Rust uses ONNX Runtime's versioned C API and existing MatMulNBits implementation to retain uint4 layout, fp32 scales, accuracy_level4, activation quantization/accumulation. Start with forwarding equivalent nodes and one-time constant prepacking. Test optional gate/up grouping only after equivalence: combine rows without requantization, retaining original activation ops and outputs. No MLAS/GGML rewrite or fp16 scale conversion for a benchmark win.
Approach: Reconcile checkpoint/source and runtime first. Pin API bindings/dependencies; no ORT binary download or linking to another runtime. Build x64 Windows Rust locally; register library only in a private NUC process. Native callbacks own kernel handles via RAII, propagate errors, validate CPU/layout/constant inputs and bound dimensions, prevent panic across FFI. Stage1 bridge correctness/native negatives; stage2 current-baseline matrix/full token ABBA, then worker firstPCM/streaming only for an exact-token winner. Commit completed stages locally per VITRIOL instructions; no push.
## Invariants
I1 Default imports, profiles, other applications, live PTL and deployed NUC PID/source/model pins remain unchanged during experiments: source fingerprints and identity readiness checks.
I2 Exact weights/scales/arithmetic: native forwarding preserves MatMulNBits attributes/input bytes; matrix bit/ULP controls, logits/token arrays and conditioning comparisons; grouped path rejected on drift.
I3 Same reference, pronunciation/display, EOS256/domain/cancel, acoustic context/decoder and watermark: actual existing token owner plus NL/EN/cancel/switch tests; no quality claim from matrix timing alone.
I4 Safe native ownership: per-kernel immutable constants, no global mutable inference state, host API/domain lifetimes valid, failure paths release handles, reject unsupported shape/provider/attributes; unwind caught at C ABI. Unit and native malformed-input tests.
I5 Fully offline inference: pinned local runtime/model assets, no network attempts under guard. No remote configuration/service/security changes. Remote test development uses reviewable uploaded files and SSH -File, never encoded executable commands. Private audit records stored outside reusable crate; no keys, host registry or email in source.
Falsification/tradeoffs: A native forwarding shim may be no faster than built-in operators; benchmark overhead explicitly. Extra tensor copies or changed packing/fused GEMM scheduling can erase gains or drift logits. Keep baseline when no repeatable whole-worker win. Earlier Python/GGML hybrid6/10 drift and4.25-5.24x slowdown are retained; do not re-use rounded scales. Rust FFI remains unsafe at the ABI, isolated documented checks rather than claiming Rust proves foreign code safe.
Verification: Cargo fmt/check/clippy/tests on new crate, native matrix/invalid cases and no-network guard; exact NL/EN corpus plus cancellation/language switch; paired matched repeats against current shared-KV route, report prefill/decode and total token separately; full voice firstPCM/smoothness/browser/Stop if qualified. Praetor after substantive changes; preserve root stack-overflow and existing124 subset findings, engine Python/Rust warnings from prior run. Final required source-bound static/security/dependency/build gates after freeze, explicit unavailable states and final evidence freshness. No forced green or broad cleanup. No deployment before proven parity and latency benefit.
Evidence: outputs/wosss-pebble-rust-bridge; scratch work/pebble-rust-bridge and remote isolated trial. On meaningful pause save private resumption checkpoint.

Amendment 2026-11-19T11:42:27.434497+00:00: Rust prototype compiles (118784-byte release DLL),2 guard tests and strict Clippy pass. Remote reviewable preparation script was uploaded, then SSH -File execution failed SecurityError/UnauthorizedAccess because scripts are disabled. Script body did not run; DLL remains local. Remote writes/runs stopped under routine-remote-configuration. No encoded command, ExecutionPolicy bypass, shell/identity/route switch or manual rollback. Administrator clearance requested. Retain local static/prototype work; NUC arithmetic/prepacking/parity/latency remains unverified. Audit outputs/wosss-pebble-rust-bridge/remote-block.json.

Local prototype stage: attribute extraction, constant-layout validation and native operator ownership separated into focused helpers; 2 Rust guards, strict Clippy and Praetor (0 blocking findings,1 source file) pass. No FFI/model execution claim. Final local freeze/commit precedes format/test/clippy/release/Praetor rerun; source-bound artifacts outside checkout. Remote security block remains pending; no further remote calls initiated.

Resumption 2026-11-19T12:10:54.817307+00:00: User confirmed Done after instructions to approve CurrentUser RemoteSigned and resume the trial. Administrator clearance received for the same file-based SSH runner. Recheck existing preparation script; no Bypass/EncodedCommand or identity/route change. Resume isolated source/DLL/graph benchmarks, retain prior block evidence. Production services and other applications remain outside mutation scope.

Native implementation amendment: first CreateOp/InvokeOp matrix controls differed
by RMS~0.005 and took6-16ms/token-matrix instead of0.05-0.16ms. Normal prepacking was
not established by that API; reject. Implemented retained native one-node sessions
constructed by an original minimal Rust ONNX writer, preserving input packed/scales
bytes and attributes. Python's first runtime environment lacked global pools;
CreateEnvWithGlobalThreadPools must precede Python binding import. Explicit caller
PrepareEnvironment enables bounded shared CPU2 pools; no automatic other-runtime
loading or per-session180-thread fallback.8 matrix controls now bit-identical;
forwarding and grouped token/conditioning10-case controls plus cancel/switch pass.
Grouped inline control is separate; no broad win inferred from a single sweep.
Output/status/session/shape/environment handles have explicit ownership; finite
constant dimension bounds and existing caller cancellation/EOS are retained.
Current static3-unit/strict Clippy/Praetor pass; completion stage includes paired
whole-worker PCM timings and negative/concurrent native matrix checks. No runtime
promotion while the latency difference is noise or unfavorable. Artifacts keep
rejected routes and remote-policy error/clearance records.

Outcome amendment: paired whole-worker ABBA (two observations/text/mode) gives
baseline/Rust-grouped firstPCM2.651/2.681s and3.487/3.556s Dutch,2.800/2.830s and
2.547/2.553s English. No speed winner; preserve current production runtime. Graph-
only grouped control also preserved ten token cases but showed substantial timing
variance; do not claim an optimal fusion speedup. Retain native bridge as optional
reference/future-kernel seam. Local API ownership review added early API identity
pinning so PrepareEnvironment cannot initialize one runtime and register another.
Final source freeze after this amendment/commit; required gates: fmt,Cargo tests,
strict Clippy,release,Praetor new crate,selected repository secret/link/review and
Rust gates; native eight matrices plus malformed/concurrent controls,final forward/
grouped corpus/cancel/switch and real private worker PCM/phrase timeline. Source
and DLL hashes must match frozen inputs. Re-run successful checks only for this
new source/error-path change and final freeze. Full repository inherited Praetor
stack overflow/other-app issues are retained, not represented as fixed. No live
PTL or NUC app restarts, no default/client/profile changes, no push/install.

Correction/ownership finding: final API identity pin caught different core function
identities between separately loaded onnxruntime.dll and Python binding. Earlier
pre-import/global-env corpus/voice numbers are EXCLUDED from qualification, even
though arrays matched. Do not weaken the guard. Removed PrepareEnvironment and
all separate-DLL loading in test callers; use ONLY actual host RegisterCustomOps
API for environment/session/tensors. Correct route uses normal retained CPU2
per-session no-spin pools (extra idle helper threads are a cost, not hidden).
All8 new matrix cases are bit-identical, malformed attrs/constants/scales/batch
rejected and concurrent runs exact. Re-freeze source after correction, rerun all
native and local selected gates. Production has never loaded the bridge. Failed
ownership initialization and initial arithmetic route remain separate evidence.
