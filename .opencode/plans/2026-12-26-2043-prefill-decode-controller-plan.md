# PLAN — Prefill/decode contention experiments and adaptive controls

Date: 2026-12-26 20:43 CET. Mode: PLAN (Markdown only; no code changed).
Status: **EXECUTED / REPORTED (2026-12-26 21:30 CET)** — commits `4540928`,
`4fe3e53`, `083f686`; report:
`.opencode/plans/2026-12-26-2130-prefill-decode-experiments-report.md`.
Outcome: probes + adaptive helper/gate complete; default-off adaptive gate
failed strict +10% prefill bar but adaptive:120 dominates fixed32 dynamically
on both cards; chunk/MoE, KV-transfer and Green-Context data collected; router
contention counters live (zero baseline) and KV response-key mismatch fixed;
no live config/default change. Follow-up branches documented in report.

Follow-up to:
- `.opencode/plans/2026-12-26-2039-prefill-decode-contention-prior-art.md`
- `.opencode/plans/2026-12-26-2030-spec-logprobs-activation-report.md`

## Goal

Investigate the four candidate ways to reduce same-card prefill/decode
interference without weakening the current correctness gates, and implement
only bounded, default-off measurements/controls that can be proven with
scratch tests. Before any live config/default change, report measured
Pareto/transfer results and obtain explicit operator confirmation.

The current live state is **not changed by this plan unless a later
operator-approved activation stage is added**: both cards run
`prefill_chunk_when_decode = 32`, GPU0 also runs `ngram-simple`, GPU1 is
uncapped, GPU0 has `sm_cap = 0.65`.

## Findings driving the plan

1. **The fixed 32-token quantum sits on the single-GPU Pareto frontier.**
   Serve scheduling caps a prefilling slot to `prefill_chunk` only while any
   slot is generating (`engine/include/vitriol-runtime.h:127-135`;
   `engine/tools/server/server-context.cpp:4001-4005,4551-4556`).
   Inkling2 forces per-sequence ubatches, and `llama_decode` runs decode and
   prefill ubatches serially inside one call, so the decode token cannot be
   sampled until the prefill chunk finishes
   (`.opencode/plans/2026-12-26-1020-slow-decode-research.md:117-140`).
   Historical tradeoff: clean gate 0→32 gave GPU1 4.08→6.34 t/s decode
   (+55%) but 362→258 t/s prefill (−29%); GPU0 3.16→4.91 (+55%) and
   278→206 (−26%) (`...2030-spec-logprobs-activation-report.md:93-115`).
   We do not assume a fixed chunk can maximize both.
2. **MoE/chunk interaction is a concrete, testable hypothesis.** This model
   is Escha MoE with Unsloth loop layout (48 visits over 24 physical blocks;
   `docs/ENGINE_PROVENANCE.md:59-78`), and its routed prefill kernel works in
   32/64-row blocks (`docs/ENGINE_PROVENANCE.md:61`). Small token chunks may
   reload expert weights and underfill the Escha prefill kernel; Layered
   Prefill prior art reports up to 39% extra memory traffic for chunked MoE
   prefill (https://arxiv.org/abs/2510.08055). Also global attention uses
   the banded path for `n_tokens > 32` or decode (`engine/src/models/inkling2.cpp:702-713`),
   so `32` sits on a kernel-shape boundary.
3. **Completion-timed feedback is the credible adaptive-quantum path.**
   Sarathi-Serve/chunked prefill / vLLM V1 make chunk size a tuning tradeoff;
   Reservoir (https://arxiv.org/abs/2612.10091), VelServe
   (https://arxiv.org/abs/2611.18392), Caesura
   (https://arxiv.org/abs/2612.30744) and SLOs-Serve
   (https://arxiv.org/abs/2504.08784) use deadline/slack/priority guidance.
   DLFP (https://arxiv.org/abs/2609.38386) showed a model-free feedback
   controller can fail when it uses scheduler-call interval instead of
   completed GPU iteration time. Existing `[vitriol-perf]` server/ubatch
   timestamps (`server-context.cpp:3727-3776`, `llama-context.cpp:1354-1479`)
   provide the right measurement point, and `decode()` synchronizes when
   there is output (`server-context.cpp:4678-4715`) so a controller can time
   actual completed iterations.
4. **Router policy should be trace-driven and additive.** Existing router
   already has decode-aware placement (`scripts/vitriol-router.py:413-430,506-540`),
   preferred/overflow placement and leases (`docs/vitriol-router.md:125-162`),
   and 54+ router tests. Before adding admission delays or priority policies we
   need measurements of how often a prefill starts on a card with active decode
   and whether another card was idle/soon-idle. Llumnix
   (https://arxiv.org/abs/2406.03243), prefill deflection
   (https://arxiv.org/abs/2607.02043), and TaiChi
   (https://arxiv.org/abs/2508.01989) support trace-driven priority/deflection
   over static card roles.
5. **Static prefill/decode disaggregation is not the first move on this box.**
   vLLM docs explicitly say disaggregated prefill does not improve throughput
   and chunky tuning is hard
   (https://docs.vllm.ai/en/latest/features/disaggregated_prefill.html);
   Splitwise/DistServe target clusters with dedicated pools and fast backplanes
   (https://arxiv.org/abs/2311.18677, https://arxiv.org/abs/2401.09670). Local
   PHB is ~16 GB/s vs 360 GB/s/card (`AGENTS.md:14-17`), slot state includes
   recurrent/hybrid state, and prior save/restore examples are ~0.53/0.79 s
   on a different config (`...router-preferred-overflow-kv-port-plan.md:56-82`).
   We should measure current transfer cost first; opportunistic migration /
   deflection is more plausible than dedicated pools.
6. **Green Contexts are proven on this GPU but dual-stream overlap is a big
   engine change.** The engine already creates a CUDA Green Context via
   `cuDevSmResourceSplitByCount`/`cuGreenCtxCreate` and a green stream per
   device for `sm_cap=0.65` (`engine/ggml/src/ggml-cuda/ggml-cuda.cu:248-369`;
   `docs/CONFIG_REFERENCE.md:271-295`, sm_86, live applied 18/28 SMs).
   However, CUDA graph nodes need explicit execution contexts, concurrency is
   not guaranteed, and two streams still contend for HBM bandwidth
   (https://docs.nvidia.com/cuda/cuda-programming-guide/04-special-topics/green-contexts.html).
   A microbenchmark must precede any engine scheduler change.

## Scope / key design choices

### Stage 0 — Measurements and safe instrumentation (no live behavior change)

- **Chunk/MoE efficiency profile (`scripts/test-prefill-chunk-efficiency.sh`,
  new):** scratch server only, idle window, `VITRIOL_PERF_TRACE=1`; compare
  prompt/prefill throughput and `[vitriol-perf] phase=ubatch` times at ubatch
  sizes `16,24,32,48,64,128,256` (using `--ubatch-size` so pure prefill is
  measured without a decode slot). Also run mixed fixed-quantum points if
  needed. Save raw JSON/logs under `/scratch`; no production calls. Purpose:
  determine whether Escha MoE/chunk-shape accounts for the 26–29% prefill loss
  and whether a chunk just above 32 (e.g. 33/40/48) avoids a boundary penalty.
- **Router contention metrics (`scripts/vitriol-router.py` + tests):** add
  additive counters/status fields only, default behavior unchanged:
  - count routes where the chosen card already has a decoding slot
    (`decode_collocated_routes_total`);
  - count those where another healthy card had an idle slot at route time
    (`decode_avoidable_routes_total`);
  - count affinity-return routes landing on a card with active decode
    (`affinity_decode_collocations_total`);
  - optionally include a bounded `digest` of last N route classifications in
    `/router/status` (no prompts/keys), or rely on existing decision log.
  All exported through additive `/router/status`/metrics; no changes to
  `choose_route` ordering, affinity, leases, kv port, or queueing. Add
  `scripts/analyze-router-contention.py` (read-only parser for fixtures/logs)
  or pure helper `classify_route_contention` + tests in
  `scripts/test_vitriol_router.py`.
- **KV transfer cost probe (`scripts/test-kv-port-cost.sh`, new):** scratch
  pair of engine servers on ports 8388/8389 (idle window, separate save dirs
  under `/scratch`), measure slot save/restore/copy bytes and milliseconds at
  short and deep contexts (e.g. ~1k, 48k, 160k tokens feasible under thermal
  limit) using existing `/slots/{id}?action=save|restore` and router-style
  file copy; never touch production checkpoints, reference directories, or
  backups. Output JSON with bytes/ms/throughput.
- **Green Context microbenchmark (`scripts/test-cuda-sm-partition.sh`, new):**
  compile a small CUDA probe **only under `/scratch/briev-builds/...`** (never
  `/tmp`) creating two green contexts with an SM split (e.g. decode-like
  memory-bound kernel on a small slice vs compute-like kernel on the rest)
  and compare completion latency/throughput against single-context serial and
  full-GPU runs. Uses local driver/GPU, scratch only; prints clear PASS/FAIL
  support status and never touches production binaries or configs. If CUDA
  runtime API or SM partition granularity is unsupported on sm_86, record the
  exact error and stop this branch.

### Stage 1 — Adaptive prefill quantum behind default-off knob

- **Pure controller helper** in `engine/include/vitriol-runtime.h`:
  - new knob `prefill_iter_target_ms = 0` (env
    `VITRIOL_PREFILL_ITER_TARGET_MS`, integer ms, validated 0..60000;
    `0`/unset = existing fixed behavior). New invalid-string field follows
    existing pattern. Interaction: when active and
    `prefill_chunk_when_decode` is nonzero, use that as the max chunk cap;
    otherwise max is `n_ubatch`. When no decoding slot, return full `n_ubatch`.
  - pure helper `adaptive_prefill_chunk(n_ubatch, has_decoding_slot,
    target_us, measured_iter_us, prev_chunk, max_chunk)`:
    - default/target≤0 or no decoding slot => `n_ubatch` (existing behavior);
    - if first sample or no measurement => seed to `min(max_chunk,
      max(1, ...existing fixed cap or 32))`;
    - if measured iteration > target: shrink; if below target: grow; clamp
      `0..max_chunk` (0 means skip prefill work this iteration, never disable
      decode); smooth/EWMA outside the pure function or pass smoothed value.
    - helper is pure/deterministic so its monotonic/clamping behavior can be
      unit-tested; no timing/global state inside the helper.
- **Server integration (`engine/tools/server/server-context.cpp`):**
  - add lightweight per-server adaptive state (EMA of completed decode
    iteration time and previous chosen chunk), only updated when target>0;
  - measure completed iteration duration around the `decode()`/`post_decode()`
    path in `update_slots()`, using the existing sync boundary; compute next
    chunk before prompt slot loop; log optional `[vitriol-perf]` adaptive line
    only with `VITRIOL_PERF_TRACE=1`; keep default-target path allocation-free
    and byte-identical behavior to current fixed quantum.
  - add helper to embedded `runtime_manifest` (`runtime.prefill_iter_target_ms`
    plus invalid check) and keep fingerprint default unchanged; append
    `pqa=<ms>` only when nonzero (old fingerprints untouched).
- **Launcher/config/docs:** parse `[server] prefill_iter_target_ms` in
  `scripts/vitriol` (config file, env export only when nonzero, template,
  validate 0..60000), document in `docs/CONFIG_REFERENCE.md`, append
  `pqa=<ms>` in fingerprint when nonzero; update
  `scripts/test_launcher_config.py`.
- **Gate (`scripts/test-adaptive-quantum.sh`, new):** idle-window scratch
  server(s) using production-shape env and both cards; run deterministic
  single-slot repeat + concurrent decode/prefill arms at:
  - fixed `0` and `32` baselines;
  - adaptive with at least two target values (e.g. 120 ms, 200 ms);
  require strict same-path repeats, exact/near_tie tolerance + semantic pass,
  no engine errors, and compare Pareto:
  - acceptance recommendation requires adaptive decode mean ≥95% of fixed 32
    and prefill mean ≥110% of fixed 32 **or** a recorded Pareto point with
    simultaneous improvement over both baselines; otherwise report rejected
    and keep the knob off.
  Ensure deterministic output checks use existing `parity_metrics.py`
  thresholds (do not relax them).

### Stage 2 — Router policy investigation (conditional on Stage 0 metrics)

- Use Stage 0 counters/log parser on historical/live-like fixture traffic and
  scratch router tests to answer: how often is a prefill collocated with a
  decoding card while another card is free? how often is the choice caused by
  affinity vs new-session spread vs overflow?
- If avoidable collisions are non-trivial, add a default-off policy knob
  (e.g. `prefill_admission_guard_ms`, default 0) with bounded waiting for a
  more suitable slot, always falling back to immediate normal routing on
  timeout/all-busy; never break affinity/lease/kv-port semantics. Add tests for
  timeout fallback, fairness/starvation, and existing route tests. If metrics
  show collisions are rare or mostly unavoidable, make no router behavior
  change and record the evidence.
- Do not implement dedicated prefill/decode roles or KV migration policy
  changes in this plan; only revisit after Stage 0 transfer-cost data.

### Stage 3 — MoE/layered prefill feasibility (decision from Stage 0)

- Use Stage 0 chunk-efficiency results and existing engine provenance
  (`GGML_OP_ESCHA_MOE`, 32/64-row prefill kernel, 48 loop visits) to decide:
  - if prefill efficiency drops sharply at small chunks or expert reload
    dominates, prototype an Escha-specific batching/kernel/chunk-shape change
    or a layer-group prefill design in a scratch spike; or
  - if the effect is small, reject layered prefill as low ROI and document it.
- If a prototype changes numerical kernels, it must first pass the existing
  tolerance/semantic/repeatability gates (`scripts/parity_metrics.py`,
  `scripts/test-prefill-quantum.sh`, `scripts/test-prompt-parity.sh`) before
  any live consideration. This plan does not authorize a mainline scheduler
  rewrite.

### Stage 4 — Green Context dual-stream feasibility (decision from Stage 0)

- If the CUDA microbenchmark shows a material gain from SM partitioning,
  write a follow-up engine research plan for two green-context streams,
  explicit CUDA graph node execution contexts, shared weight/KV allocation
  validation, and synchronous join/sampling order. Do not modify the engine
  scheduler in this plan.
- If the microbenchmark shows no gain (e.g. decode is HBM-bound), record a
  negative result and close this branch.

### Stage 5 — Final report / decision

- Write `.opencode/plans/2026-12-26-<HHMM>-prefill-decode-experiments-report.md`
  with raw measurements, Pareto tables, router counters, transfer costs,
  Escha chunk profile, Green Context microbenchmark result, explicit
  recommendation for each branch, and the exact rollback/next-plan steps.
- Commit per stage (code/scripts/tests/docs) only after each stage's tests pass.
  No live engine/router config or default changes in this plan; any live
  adaptive/policy activation is a separate operator-confirmed step after report.

## Invariants

- **I1 — Default-off/no-regression:** new knobs default to `0`/off; existing
  fixed `prefill_chunk_when_decode` behavior, manifest shape, and default
  fingerprints are byte-identical when new knobs are unset. Pinned by:
  `engine/tests/test-vitriol-runtime.cpp`,
  `scripts/test_launcher_config.py`, `scripts/verify-fast.sh --no-engine`.
- **I2 — Isolated prefill unaffected:** adaptive mode never changes prefill
  scheduling when no slot is generating (`has_decoding_slot == false`); it
  always returns full `n_ubatch`. Pinned by:
  `engine/tests/test-vitriol-runtime.cpp` helper cases and
  `scripts/test-adaptive-quantum.sh` deterministic/idle arms.
- **I3 — Correctness gate preserved:** adaptive quantum output must pass strict
  same-path repeatability, cross-path calibrated tolerance
  (`min_overlap=3`, `max_margin=0.25`, `max_logprob_delta=0.60`) and semantic
  predicates; no threshold weakening, no missing trace accepted, no engine
  error logs. Pinned by: `scripts/test-adaptive-quantum.sh`,
  `scripts/parity_metrics.py` and its unit tests.
- **I4 — Router counter neutrality:** new contention counters are additive,
  do not mutate routing decisions/affinity/placements/leases/kv_port state,
  and preserve all existing router tests and 2+2 spread behavior. Pinned by:
  `scripts/test_vitriol_router.py` and `scripts/test_router_contract.py`.
- **I5 — Scratch measurement isolation:** chunk, KV-transfer and Green Context
  probes use scratch servers/ports/directories under `/scratch`, never touch
  production units/configs/checkpoints/reference dirs/backups, and build CUDA
  probes only under `/scratch/briev-builds` (never `/tmp`). Pinned by:
  script guards in `scripts/test-prefill-chunk-efficiency.sh`,
  `scripts/test-kv-port-cost.sh`, `scripts/test-cuda-sm-partition.sh`, plus
  post-run production health check checklist.
- **I6 — Evidence over policy:** no router admission/policy or engine
  adaptive default is activated without Stage 0 data and stage gates; failed
  Pareto/feasibility gates must be reported as rejected (not silently retried).
  Pinned by: Stage reports and gate scripts' nonzero fail-closed behavior.
- **I7 — Preservation:** no deletions of backups, profiles, units, state files,
  reference checkpoints, logs, research notes, or reports; all new artifacts
  are additive and documented. Pinned by: review checklist and script cleanup
  (scratch temp dirs only).

## Named tests

- `engine/tests/test-vitriol-runtime.cpp` — adaptive helper and new knob
  parsing/manifest/default-off/fingerprint cases.
- `scripts/test_launcher_config.py` — `[server] prefill_iter_target_ms`
  dry-run/env/fingerprint/validation tests.
- `scripts/test-adaptive-quantum.sh` (new) — scratch both-card adaptive vs
  fixed 0/32 gate, repeat/tolerance/semantic/error checks.
- `scripts/test-prefill-chunk-efficiency.sh` (new) — Escha/banded chunk
  efficiency sweep with `VITRIOL_PERF_TRACE=1`.
- `scripts/test-vitriol_router.py`, `scripts/test_router_contract.py` — router
  counters/neutrality/conditional policy tests.
- `scripts/analyze-router-contention.py` (new, optional) — fixture/log parser
  tests.
- `scripts/test-kv-port-cost.sh` (new) — scratch save/restore/copy size and
  latency gate.
- `scripts/test-cuda-sm-partition.sh` (new) — scratch CUDA Green Context
  microbenchmark.
- Existing regression gates: `scripts/verify-engine-cpu.sh` (13/13),
  `scripts/verify-fast.sh --no-engine` (81+ Python, 119 TUI), and scratch
  existing `scripts/test-prefill-quantum.sh` / `scripts/test-prompt-parity.sh`.
