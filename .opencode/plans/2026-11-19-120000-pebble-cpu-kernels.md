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
