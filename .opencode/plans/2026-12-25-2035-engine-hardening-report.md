# Report — Engine & seam hardening (static gates, runtime contract, pipeline clarity)

Date: 2026-12-25 20:33 CET.
Plan: `.opencode/plans/2026-12-25-1955-engine-hardening-plan.md` (DONE).
Companion UI report:
`.opencode/plans/2026-12-25-2005-dashboard-section-dividers-report.md`.

## Result

Hardening safety net, additive runtime contract, versioned state schemas, pure
pipeline decision reason, and fallback counters are implemented and verified on
CPU. No default engine/routing behavior was changed; the live servers continue
running their current binaries/processes until the next planned rebuild/restart.

## Commits

- `fec4d89` ci: engine CPU/sanitizer gates + router/TUI unit tests + fast verifier
- `7edb487` engine: additive /runtime contract, shared runtime knobs, versioned state schemas, router-estimate contract
- `247b633` engine: explicit pipeline decision reasons + fallback counters + gates
- final docs/report/plan commit below (includes `scripts/verify-gpu.sh`)

## Stage 1 — CI safety net + fast local verifier

- `.github/workflows/ci.yml`:
  - new `engine-cpu` job: CPU-only CMake/Ninja configure (CUDA OFF, UI/prebuilt UI OFF,
    tools/server ON, tests ON, `VITRIOL_CACHE_STORE=OFF`), builds and runs the
    selected deterministic tests via `scripts/verify-engine-cpu.sh`;
  - new `engine-sanitize` job: ASAN+UBSAN build of
    `test-batch-alloc`, `test-alloc`, `test-slot-log`, `test-sm-cap`,
    `test-ckpt-ring`, `test-vitriol-runtime`, `test-vitriol-pipeline`, ctest;
  - Python job now runs `scripts/test_vitriol_router.py`,
    `scripts/test_split_plan.py`, `scripts/test_router_contract.py`,
    `scripts/test_sidecar_state.py` and `scripts/check-vitriol-static.py`;
  - Rust matrix already included `vitriol-tui`.
- `scripts/verify-engine-cpu.sh`: stable CPU build path under
  `/scratch/briev-builds/vitriol-engine-ci` (or cache), builds 13 targets and
  runs ctest. Local run: **13/13 passed** (test-chat ~4.8 s; total ~5.2 s).
- `scripts/verify-fast.sh`: shell syntax, Python compile/tests, static knob
  check, TUI fmt/tests, engine CPU tests. Local run: **PASS**.
- Sanitizer checked locally in `/scratch/briev-builds/vitriol-engine-asan`:
  build + **7/7 tests passed** (ASAN+UBSAN).

## Stage 2 — Runtime contract, shared knobs, state schemas, contract fixture

- `engine/include/vitriol-runtime.h`: single parser/process snapshot for critical
  runtime knobs (`VITRIOL_KV_VRAM_CELLS`, `VITRIOL_CKPT_RING_PERSIST`,
  `VITRIOL_CKPT_RING_MAX_MIB`, `VITRIOL_CACHE_KEEP`,
  `VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES`, `VITRIOL_CTX_RESIZE`,
  `VITRIOL_KV_CACHE_MAX_GB`, `VITRIOL_KV_DISK_TRIM_X`,
  `VITRIOL_PIPELINE_PARALLEL`). Existing call sites switched to it with the
  same defaults/fallbacks; `scripts/check-vitriol-static.py` enforces no
  remaining direct critical `getenv` sites and passes.
- `engine/tools/server/vitriol-runtime-manifest.h` + `GET /runtime` route:
  additive schema 1 JSON (`ok`, `build`, `model` basename/desc/meta, `runtime`
  effective knobs, `topology`/`split`, `sm_cap`, `pipeline`, `checks`). No raw
  model path or prompt/secret content. `/props`, `/slots`, `/metrics` untouched.
  Pure test `test-vitriol-runtime.cpp` passes.
- State schemas:
  - router affinity state writes `"__schema__": 1`; loader reads legacy bare
    mapping and rejects unknown schema (`scripts/test_vitriol_router.py`
    extended; 37 tests pass);
  - sidecar identity writes `"schema": 1`; loader reads legacy and rejects
    unknown schema (`scripts/test_sidecar_state.py`, 1 test).
- Shared Responses namespace-budget fixture:
  `engine/tests/fixtures/responses-tools-contract.json`; C++
  `test-vitriol-contract.cpp` calls `server_chat_convert_responses_to_chatcmpl`
  and Python `scripts/test_router_contract.py` calls router `_tool_chars`;
  both enforce the same inclusion/skip behavior (function + small namespace
  included; Codex-apps and over-budget namespace skipped). Tests pass.

## Stage 3 — Pipeline clarity + fallback counters

- `engine/include/vitriol-pipeline.h`: pure `decide_pipeline(PipelineInputs)`
  returning `{enabled, reason}` for `enabled`, `env_disabled`, `single_device`,
  `not_all_layers_offloaded`, `not_layer_split`, `kv_offload_disabled`,
  `tensor_overrides`, `backend_no_async_events`; `llama-context.cpp` uses it,
  logs the reason once at context init, and stores the reason in `cparams`;
  reserve-failure fallback updates reason to `reserve_fallback`.
- C API accessors `llama_pipeline_parallel` / `llama_pipeline_parallel_reason`
  feed `/runtime.pipeline` directly from `ctx_tgt` (`no_context` while sleeping).
- `engine/tests/test-vitriol-pipeline.cpp` truth table passes (split enabled,
  per-card single device disabled, env/offload/override/backend reasons).
- `server_metrics` + mirrored `/metrics` families (both `llamacpp:`/`vitriol:`):
  `prompt_cache_pure_append_total`, `prompt_cache_restored_total`,
  `prompt_cache_checkpoint_restore_total`, `prompt_cache_full_reset_total`,
  `pinned_busy_defer_total`, `restore_reject_total`; incremented at the existing
  cache branch, pinned-busy defer, and restore rejection sites.
- `scripts/test-pure-append.sh` now asserts `prompt_cache_pure_append_total >= 2`
  and `prompt_cache_full_reset_total == 0` on its cached run.
- Attention dense-fallback counter deferred (not centralized; branch is in
  graph/kernel path and would need a separate accessor/atomic design).

## Stage 4 — Local GPU gate + runbook/docs

- `scripts/verify-gpu.sh [--quick]`: refuses while production `vitriol-server`/
  `llama-server` processes or llama/vitriol compute apps hold cards; runs scratch
  gates serially (`test-per-card-dual.sh`, `test-pure-append.sh`,
  `test-banded-multiseq.sh`, `test-split-restore.sh`, `test-kvtier-smoke.sh`;
  quick = first two), logs to `/scratch/vitriol-gates/<ts>.log` and writes JSON
  result. Guard path verified: refused with exit 2 while production active (as
  designed). Full GPU run requires an idle window and was not run in this lap.
- Docs updated: `docs/OPERATIONS.md` (verification/hardening gates, restart
  drill, `/runtime`, schema versions), `docs/CONFIG_REFERENCE.md` (`/runtime`
  schema, counters, schemas), `docs/vitriol-router.md` (`/runtime` proxy +
  affinity state schema).

## Verification summary

- `scripts/verify-fast.sh`: **PASS** — shell syntax, Python compile, 42 Python
  tests (router + split-plan + contract + sidecar), static knob check, TUI
  `cargo fmt --check` + **106 tests**, engine CPU **13/13 ctest** targets.
- Local ASAN+UBSAN build: **7/7 tests passed**.
- CPU build of `llama-server` target (`vitriol-server`) succeeded after the
  engine/runtime changes (no default behavior change).
- `scripts/verify-gpu.sh --quick` guard: refused because production active
  (exit 2), confirming no accidental production touching.
- Live router affinity file still has no `__schema__` because the running
  pre-change router process writes old format; next router restart will write
  schema 1 and new loader reads both. Live engine binary is pre-change; next
  planned engine rebuild/restart activates `/runtime`, counters and pipeline
  reason. No production unit was restarted during this hardening lap.

## Residual / follow-ups

- Run `scripts/verify-gpu.sh` in a future idle window to exercise scratch gates
  with the new binary/counters (`test-pure-append` counter assertions included).
- Rebuild/install the production CUDA engine when convenient to activate
  `/runtime`, new counters and pipeline-reason log; router/sidecar restarts pick
  up state schema writes (backward/forward compatible).
- Attention dense-fallback counter and full extraction of prompt-cache/ubatch/
  attention/kv-tier decision plans remain follow-ups from the research note;
  compiler fatal-warning/clang-tidy baseline also deferred (current build has
  pre-existing warnings).
- Running TUI processes keep old binaries until restarted (`vitriol tui`).
