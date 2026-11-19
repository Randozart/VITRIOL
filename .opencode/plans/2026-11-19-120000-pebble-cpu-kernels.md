# Optional Pebble CPU execution experiment
Created 2026-11-19, Europe/Amsterdam (UTC+01:00). Actual creation recorded below.
Purpose: qualify an opt-in conditioned speech transformer path without changing any existing VITRIOL application or default.
Related: external work/plans/2026-11-19-114414-vitriol-pebble-kernels.md and outputs/wosss-pebble-token-optimization/vitriol-execution-path.md.

Approach: New optional Python module in libvitriol; lazy optional ONNX imports,
pinned source/derived graphs, existing CPU kernels and external weights unchanged.
Slice only the last sequence position before lm_head: TokenEngine consumes only
last logits. Keep dynamic prefill and all transformer/KV/conditioning work intact.
Use the validated Wosss shared-cache adapter outside the VITRIOL module; no package
init, client, server, launcher or existing profile changes. Separately compile the
unmodified in-tree GGML CPU kernels and measure representative Pebble MatMul
shapes before attempting a larger conditioned transformer port.

## Invariants
I1 No explicit import/new entry point => existing application behavior unchanged;
unchanged original source paths/exports plus import smoke and source diff.
I2 Derived graph changes no weights/attributes/attention/cache outputs, only last
logit projection; graph structural checks and exact token/conditioning corpus.
I3 No model/network fetch on build or inference; local assets with manifest pins;
wrong hashes/layouts/providers fail closed. Native no-network guard and negatives.
I4 Generation/cancel/EOS/domain contracts remain with the existing token owner;
no state crosses turns. Existing native cancelled-turn and switching-language tests.
I5 Benchmarks compare current shared-cache baseline, not the old dynamic route;
paired timing with complete fingerprints and whole-stream checks before adoption.

Alternatives/falsification: Native Python bookkeeping rewrite offers at most1–2%
of token time. GGML q4 formats may round scales/change activation quantization;
never claim identical weights or voice from a matrix-only comparison. Treat a
format-changing microbenchmark as exploratory and reject promotion on token drift.
Prior OpenVINO token experiments slower/drifting; do not repeat without new cause.
Intel's NPU/cold caching notes are not a demonstrated win on this Core3/noNPU NUC.

Verification: graph-tail/schema/manifest negative tests and byte-identical external
weights; ten native exact token/conditioning cases and cancellation recovery;
unmodified GGML CPU build provenance plus actual matrix error/timings. If a candidate
wins, matched worker firstPCM and full native/browser/asset/offline checks. Run
Praetor against the edited checkout with explicit inherited/unavailable results;
existing full Linux/CUDA application gates unavailable on this Windows host remain
unverified, not passed. No production VITRIOL installation or PTL changes. Commit
each completed stage locally, no push. Final evidence outside this checkout.

Actual creation UTC: 2026-11-19T10:50:25.442849+00:00

Amendment: MSVC baseline build failed C2375: three tq3 reference declarations in CPU quants.h omitted GGML_API, conflicting with base ggml-quants.h DLL import declarations. Apply the same existing GGML_API macro to those three declarations only; no definition/ABI/quantization/default changes. Native CPU build and exported reference calls validate this private portability fix before committing the stage. Standalone ggml subproject lacked its own examples/tests/pkg-config template in this frozen tree; build as an external parent subdirectory instead, without adding fake files or changing engine CMake.

Correction: first native export probe passed tq3_0 but its arbitrary max-error<0.6 assertion failed on existing tq3_1s (0.713). An initial summary prematurely said three roundtrips passed; corrected. Function bodies were never changed. Do not reinterpret this as speech quality validation or weaken an application gate; retain failed probe separately. Matrix comparison uses actual Q4 weights, independently measured numerical error, and does not use TQ3.

## Results and decision - 2026-11-19 (Europe/Amsterdam)

Current deployed shared-KV baseline remains selected. No live Wosss/PTL restart,
application profile/config changes or VITRIOL binary install was performed.

Last-logit projection path passes ten exact token/conditioning cases plus cancelled
turn/language switch, but gains are around noise (for example1.652->1.640s Dutch,
1.780->1.764s English). Retain it as an explicit research adapter, not a default
optimization or a claim of a native VITRIOL transformer port. Dependencies stay
lazy and optional. Build/manifest/input guards are covered by five native tests.

Native AVX2/FMA/F16C/BMI2 GGML comparison on Core3 100U with persistent CPU2/P-mask5
and polling0: single-token qkv0.0559ms ORT vs0.0564ms GGML Q4_0; up0.1065 vs0.0706;
down0.0881 vs0.0650; head0.1211 vs0.1425. M64 prompt batches were roughly1.7-2.2x
slower in GGML Q4_0. F32 GGML preserved dequantized values but was substantially
slower. These are microbenchmarks with generated input vectors, not speech tests.
Q4_0 repacking rounds almost every block scale to fp16. Matrix RMS error against
ORT was small but nonzero, and is not proof of token/voice equivalence.

A real hybrid kept ORT prefill/attention/head and replaced90 single-token MLP
matmuls with native GGML through a private custom-op bridge. Initial external-
initializer handling returned zeros and failed EOS256; isolated one-node control
passed, independent input copies ruled out input mutation, and a private full
weight reserialization restored sensible logits. Production weights were never
modified and their pin gate passed. Retain initial failures as integration evidence.
The repaired hybrid's first four cases took about8-11s token generation instead
of1.6-2.2s and changed tokens on three cases. It fails both speed and parity, so
no listening or production promotion is justified. Detailed corpus results remain
external; do not generalize microkernel gains into an end-to-end win.

Intel email was read privately. It recommended runtime/device-specific profiling,
persistent instances, model caching for cold NPU compilation and Intel skills.
NPU/PTL memory figures do not apply to this Core3/noNPU NUC; the current workers
already persist. Intel performance-patterns/source guidance was inspected rather
than installing GPU tooling or modifying BIOS/power defaults.

Next useful experiment is a native operator with persistent prepacked ownership
and compatible float32 block-scale/activation arithmetic; avoid Python callbacks
and per-node weight conversion/copies. This is proposed, not built or benchmarked.
Existing VITRIOL GGUF services, CPU_REPACK applications and Officina remain on
current paths. Other hardware/application regression gates are not established by
these experiments.

Verification boundary: full-root Praetor overflowed its stack. Targeted libvitriol
comparison has124 inherited warnings and zero new module warnings after cleanup;
full repository remains unavailable, not green. An unrelated pre-existing/current
edit in docs/OFFICINA.md was observed after sparse materialization and preserved,
never staged by this task. Frozen final runner may report unrelated engine Python
setup requirements; do not install multi-GB training dependencies to mask them.
Final evidence: external outputs/wosss-vitriol-kernels; required final gates are
native adapter tests, corpus/matrix fingerprints, scoped Praetor baseline delta,
repository selected static/security/link/Rust gates, source/runtime/asset freshness.

Final repaired hybrid corpus: six of ten cases changed tokens (four Dutch, two English); all ten token-stage timings were roughly4.3-5.3x slower. Even the four parity cases are too slow. No candidate promoted, no audio listening requested. Final baseline/source/runtime readiness will be checked after all experimental workers exit.
