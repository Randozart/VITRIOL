# PLAN — Engine & seam hardening (static gates, runtime contracts, clearer pipeline reasons)

Date: 2026-12-25 19:55 CET. Mode: PLAN (Markdown only; no code changed).
Status: **DONE (2026-12-25 20:33 CET)** — report:
`.opencode/plans/2026-12-25-2035-engine-hardening-report.md`.
Commits: `fec4d89` (CI safety net), `7edb487` (runtime contract/knobs/schemas),
`247b633` (pipeline decision/counters), final docs/report commit.
Related research:
`.opencode/plans/2026-12-25-1245-hardening-and-dashboard-research.md` (sections
3–6), `/home/randozart/AGENTS.md`, `docs/OPERATIONS.md`.
Companion UI plan:
`.opencode/plans/2026-12-25-1955-dashboard-section-dividers-plan.md`.

## 0. Goal

Keep VITRIOL working as the patch surface grows: make regressions visible in
CI before they reach the live host, make cross-component contracts explicit and
versioned, and make engine execution choices (especially pipeline-parallel and
fallback branches) named/testable instead of implicit.

Not a rewrite: keep the in-tree llama.cpp fork, current per-card production
topology, router policy, it banded/loop/Escha kernels, and all live defaults.
Harden the seams and prove them with gates.

## 1. Findings / why hardening is warranted

- **Large patch surface.** Since importing `engine/` at `90416d1`, ~107 commits
  touch `engine/` (215 files, +46k/−28k lines in the tree): Escha MoE ops,
  Inkling2 loop layout, tiered/host KV, banded attention/decode, allocator
  fail-closed reserve, checkpoint ring, telemetry, SM cap, pipeline sched.
- **Multiple cooperating state machines.** Engine processes (`vitriol-server`
  per card) + Python front-door router (`vitriol-router.py`) + launcher/profile
  translation (`scripts/vitriol`) + autosave sidecar
  (`scripts/lull_slot_persist.py`) + systemd units + TUI. They agree today by
  duplicated conventions (env knobs, token estimate, save/restore payloads,
  affinity state, JSON metrics).
- **CI blind spots.** `.github/workflows/ci.yml` runs:
  - Rust matrix (`cargo test` for libvitriol, vitriol-cache, vitriol-governor,
    vitriol-stream, vitriol-tui, libhermes, officina/tui, demiurge) — TUI tests
    are covered;
  - Node tests/typecheck; Python only `ruff` syntax/undefined + `compileall`
    (**`scripts/test_vitriol_router.py`, `scripts/test_split_plan.py` are not
    run**); shellcheck at `--severity=error scripts/*.sh`; gitleaks; markdownlint.
  - **No engine build or C++ test job**, no sanitizer job, no static analyzer.
    CMake tests exist (`engine/tests/CMakeLists.txt`) for allocator, chat,
    layer split, SM cap, checkpoint ring, slot log, KV tier, reasoning budget,
    etc., and sanitizer options exist (`LLAMA_SANITIZE_ADDRESS/UNDEFINED/THREAD`,
    `engine/CMakeLists.txt:124-126`) — none run remotely today.
- **Engine env knobs are scattered.** ~50 `getenv("VITRIOL...")` sites across
  `engine/src`, `engine/tools/server`, `engine/ggml/src/ggml-cuda` and SYCL/
  Vulkan (KV scoring/tier, SM cap, pipeline, graph dump, cache store, etc.).
  Some are diagnostic debug/trace knobs; the safety/runtime ones lack a single
  manifest and cross-check. Launcher also has its own env/config translation.
- **Pipeline decision is implicit.** `llama-context.cpp:448-486` computes
  `pipeline_allowed`/`pipeline_parallel` from env + multi-device layer-split +
  offload/flash-attn/backend async/events + tensor overrides; only
  `pipeline parallelism enabled` is logged on success. Current per-card servers
  are single-device (`n_devices()==1`), so pipeline parallelism is naturally
  off there; it remains relevant to the single-upstream split fallback.
- **Failures are mostly ASCII log strings.** Prompt-cache branch, dense
  attention fallback, pinned-busy defer, graph reserve fallback/retry, restore
  reject are visible only by parsing logs; `/metrics` has transport/token
  counters but not branch/fallback counters. A regression can look healthy
  while silently re-prefilling or using slower paths.
- **State formats are ad hoc.** Router affinity JSON is a bare mapping; sidecar
  identity is a bare `{boot_id,pid}`; checkpoint ring has versioning already;
  restore rejects are handled via engine HTTP error text. Compatible
  versioning + cross-component fixtures are cheap.

## 2. Hardening principles

1. **Safety net before behavior changes**: Stage 1 adds gates/tests and must
   pass on current main with no production behavior change.
2. **Blocking CPU CI only**: no CUDA/model downloads in GitHub Actions; GPU
   gates stay local/scratch pre-deploy (existing `test-*.sh` family).
3. **Additive contracts**: `/props`, existing `/metrics`, `/slots`, router
   `/router/status` keep fields; new manifest/counters are additive. Preserve
   the `llamacpp:`/`vitriol:` mirrored metric names invariant.
4. **Pure decision helpers + exhaustive tests** for policy branches; execution
   code calls them and fails closed on invalid config.
5. **No secrets/prompt text** in manifests, events, or state metadata.
6. **Keep per-card topology simple**: don't add cross-GPU/pipeline complexity
   to per-card single-device servers; clarify the split path instead.

## 3. Stages (each ends green + commit; Phase 0 immediately safe)

### Stage 1 — CI safety net + fast local verifier (no runtime behavior change)

Files: `.github/workflows/ci.yml`, new `scripts/verify-fast.sh`,
`scripts/test_vitriol_baseline.sh` review/cleanup, docs test entry.

Tasks:
1. **`engine-cpu` CI job** (ubuntu-latest):
   - Install `cmake`, `ninja-build`, `g++` (available in runner), configure
     CPU-only tests from repo root using a path under `$RUNNER_TEMP`:
     ```bash
     cmake -S engine -B "$BUILD" -G Ninja \
       -DGGML_CUDA=OFF -DGGML_NATIVE=OFF -DLLAMA_BUILD_TESTS=ON \
       -DLLAMA_BUILD_TOOLS=ON -DLLAMA_BUILD_SERVER=ON \
       -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_UI=OFF \
       -DLLAMA_USE_PREBUILT_UI=OFF -DVITRIOL_CACHE_STORE=OFF
     ```
     (exact options verified locally during implementation; no network/model
     download, no UI assets).
   - Build and run a **fast deterministic subset** of CMake tests that do not
     need model files/GPU: start with candidates `test-batch-alloc`,
     `test-alloc`, `test-slot-log`, `test-sm-cap`, `test-ckpt-ring`,
     `test-kv-tier`, `test-layer-split`, `test-reasoning-budget`,
     `test-arg-parser`, `test-chat` (`test-chat` links server-context; verify
     runtime/duration, drop/split slow cases). Use
     `ctest --test-dir "$BUILD" -R '^(...)$' --output-on-failure --timeout 120`.
     Explicitly list target names in workflow so failures are attributable;
     record runtime; fail CI on any failure.
   - Add `scripts/verify-engine-cpu.sh` (or fold into `verify-fast.sh`) so the
     same build/selected-ctest command runs locally and in CI.
2. **Python contract/unit tests in CI**:
   - In `python` job add
     `python3 -m unittest scripts/test_vitriol_router.py scripts/test_split_plan.py`
     (verify both are stdlib unittest; any env-dependent tests guarded/skip).
   - Keep ruff/compileall; optionally add `python3 -m unittest discover -s
     scripts -p 'test_*.py'` if all are deterministic, else explicit list.
3. **Sanitizer/static CI job**:
   - Add an `engine-sanitize` job (or matrix step) building CPU engine tests with
     `-DLLAMA_SANITIZE_ADDRESS=ON -DLLAMA_SANITIZE_UNDEFINED=ON` and running a
     small fast subset (`test-batch-alloc`, `test-ckpt-ring`, `test-sm-cap`,
     `test-slot-log`, `test-alloc`) to catch memory/UB in our parser/cache
     utilities. Verify CMake supports ASAN+UBSAN together on runner; if
     libbacktrace/deps conflict, split ASAN/UBSAN or use one sanitizer.
   - Compiler warning baseline: build with `LLAMA_ALL_WARNINGS=ON`; attempt
     `-DLLAMA_FATAL_WARNINGS=ON` for the VITRIOL-owned source list or record a
     baseline if upstream warnings block it. Add `scripts/check-vitriol-static.py`
     (stdlib) for cheap policy checks that matter here: all `VITRIOL_*` runtime
     knobs referenced by launcher/config docs are in a central allowlist, no
     prompt text in log policy, no banned unchecked `getenv` parsing? Keep
     checks concrete and non-brittle; start with env-knob inventory consistency
     (see Stage 2 manifest list) and remove/allowlist diagnostics.
4. **`scripts/verify-fast.sh`**:
   - Runs local deterministic gates without touching production or requiring
     GPU: shell `bash -n`, Python `compileall` + router/split-plan unittests,
     `cargo fmt --check`/`cargo test` in `vitriol-tui` (and optionally other
     Rust crates), engine CPU build + selected ctest if built/toolchain present.
     Cleanup/traps; no `sudo`; exit non-zero on failures. Document in
     `docs/OPERATIONS.md` as pre-deploy/before-commit check.
5. **Docs**: update `docs/OPERATIONS.md` testing/verification section with CI
   job list and local commands.

Acceptance:
- CI green with new jobs on current main (no behavior changes).
- Locally `scripts/verify-fast.sh` passes; engine CPU build/test runtime
  recorded; no GPU/production services touched.
- Commit: `ci: engine CPU/sanitizer gates + router/TUI unit tests + fast verifier`.

### Stage 2 — Runtime contract + startup invariants + state versions

Files: `engine/src/vitriol-runtime.{h,cpp}` (new, if useful),
`engine/tools/server/server-context.cpp`/`server.cpp`/`server-common`,
`engine/CMakeLists.txt`/`src/CMakeLists.txt`, tests; `scripts/vitriol-router.py`,
`scripts/lull_slot_persist.py`; docs.

Tasks:
1. **Versioned `/runtime` endpoint** (additive; `schema: 1`):
   ```json
   {
     "schema": 1,
     "build": {"version": "...", "commit": "..."},
     "model": {"file": "basename", "arch": "...", "n_layer": 24, "n_embd": 2304,
               "n_ctx_train": ..., "size_bytes": ...},
     "runtime": {
       "n_ctx": 368640, "n_parallel": 2, "slot_window": 184320,
       "kv_unified": true, "kv_unified_per_slot": 184320,
       "cache_type_k": "q4_0", "cache_type_v": "q4_0", "flash_attn": true,
       "vram_cells": 196608, "ctx_checkpoints": 8,
       "kv_mode": "standard", "kv_cache_max_gb": 16,
       "ctx_resize": 0, "ckpt_ring_persist": true, "ckpt_ring_max_mib": 512,
       "responses_namespace_budget_bytes": 32768
     },
     "topology": {"n_devices": 1, "split_mode": "...", "n_gpu_layers": 24,
                  "split": {... same data as /props.split ...}},
     "sm_cap": [{"device":0,"requested":0.65,"applied":true,"target_sms":18,"total_sms":28}],
     "checks": [{"id":"pool_cells","ok":true}, {"id":"sm_cap","ok":true,...}],
     "pipeline": {"enabled": false, "reason": "single_device"}
   }
   ```
   - Built from **actual runtime structs** (not re-reading env independently);
     include only safety/runtime knobs, not diagnostic trace knobs.
   - `/props` existing fields unchanged; optional `runtime` pointer? Prefer
     standalone `GET /runtime`; TUI may consume later (not required this plan).
   - Test: C++ unit for manifest serialization/pure builder (no GPU), plus a
     server test with tiny model? At minimum pure builder test and fixture
     compare; keep route test lightweight.
2. **Centralize critical server/runtime knob parsing** into one struct
   (`vitriol_runtime_config`) used by server-context and runtime manifest:
   start with server-side safety knobs (`KV_VRAM_CELLS` via params already,
   `KV_CACHE_MAX_GB`, `KV_DISK_TRIM_X`, `CACHE_KEEP`, `CTX_RESIZE`,
   `CKPT_RING_PERSIST/MAX_MIB`, `LOG_PP/TG/TIMING`, `RESPONSES_NAMESPACE_BUDGET_BYTES`,
   `PIPELINE_PARALLEL`). Preserve current env-over-config precedence and
   defaults; pure parsing tests (invalid/empty/negative → current fallback or
   fail-closed as today). Leave CUDA/LRU diagnostic knobs for a later pass.
3. **Startup cross-check function** (pure `validate_runtime`):
   - pool cells / slot window consistency (`n_ctx >= n_parallel * slot_window`),
     `vram_cells <= pool cells`, `ctx_checkpoints` sane, KV quant with flash
     attn requirement (existing error), SM cap target when requested,
     checkpoint ring byte cap bounds, namespace budget bounds.
   - Existing fatal errors stay fatal; new checks surface in `checks[]`/warning
     and fail startup only on impossible configs (e.g. negative/zero).
   - Tests table-driven for valid current profiles (per-card GPU0 cap, GPU1
     uncapped, split) and invalid cases.
4. **State versioning + compatibility tests**:
   - Router affinity state: add `"__schema__": 1` entry to saved mapping;
     loader accepts legacy bare dict (key not list ignored) and rejects/ignores
     unknown schema; atomic write preserved. Extend
     `scripts/test_vitriol_router.py` with legacy/new/unknown schema cases.
   - Sidecar identity/state: add `"schema": 1` to `.sidecar-identity.json`,
     tolerate old; add metadata (model basename/mtime/size and slot file size)
     before restore? Keep conservative: validate the file exists/current model
     via engine response; at minimum schema + tests using fake server. No
     changes to `slot{N}.bin` formats; `.ckptring` version stays.
5. **Cross-component contract fixture**:
   - Add shared fixture set for Responses tool flattening / token estimate:
     JSON cases with tools/namespaces (including `mcp__codex_apps__` skip and
     >32 KiB budget) read by both C++ (`test-vitriol-contract` CPU linking
     server-chat logic) and Python router `estimate_tokens` unittest. Asserts
     the same estimated token budget within documented rounding. This catches
     silent drift between router routing estimates and engine flattening.

Acceptance: existing behavior/gates unchanged; new `/runtime` fixture verified
with live scratch or unit; state backward compatibility tested; docs updated
(`docs/vitriol-router.md`, `docs/CONFIG_REFERENCE.md`, `docs/OPERATIONS.md`).
Commit: `engine: additive /runtime contract + critical runtime config + state schemas + router estimate contract`.

### Stage 3 — Clearer pipeline decision + fallback observability

Files: `engine/src/llama-context.cpp`, new pure helper/test
`engine/src/vitriol-pipeline-decision.h` / `engine/tests/test-pipeline-decision.cpp`
(or header-only inline enum), `engine/tools/server/server-context.cpp`/
`server-task.cpp`/`server-metrics`, `scripts/test-*.sh`, docs.

Tasks:
1. **Pure `pipeline_decision` helper**:
   - Inputs: `env_pipeline_parallel: Option<bool>`, `n_devices`,
     `n_gpu_layers`, `n_layer_all`, `split_mode`, `offload_kqv`,
     `has_tensor_overrides`, backend `{async, events}` capabilities.
   - Output: `PipelineDecision { enabled: bool, reason: PipelineReason }` where
     reason enum covers `Enabled`, `EnvDisabled`, `SingleDevice`,
     `NotLayerSplit`, `CpuOffload`, `TensorOverrides`,
     `BackendNoAsyncEvents`.
   - `llama-context.cpp` uses helper; logs one concise line every start (enabled
     or disabled + reason, no spam); expose same fields in `/runtime.pipeline`.
   - Tests: exact truth table, especially per-card single-device →
     `Disabled(SingleDevice)` (pipeline inactive by construction), split
     with/without env, CPU backend, tensor overrides, async/events missing.
     No live behavior/default change (per-card stays disabled; split stays
     enabled default).
2. **Bounded fallback counters** in/metrics (both mirrored prefixes):
   - Add counters at existing branch points (names bounded, no session labels):
     - prompt-cache outcome: e.g. `prompt_cache_pure_append_total`,
       `prompt_cache_restored_total`, `prompt_cache_checkpoint_restore_total`,
       `prompt_cache_full_reset_total`;
     - pinned-busy deferral: `pinned_busy_defer_total` (server);
     - attention fallback: `attention_dense_fallback_total` (if branch point is
       reachable/centralized; otherwise expose server-known fallback only and
       note kernel path logging);
     - restore rejects: `restore_reject_total` (sidecar/engine restore
       rejection path);
     - graph reserve failures/retries if not already present.
   - Keep `llamacpp:`/`vitriol:` mirror invariant (update unit/metrics tests
     and docs; add to `engine/tools/server/tests/unit/test_metrics.py` and/or a
     CPU formatting test). `--dump`/TUI optional to surface later (not required
     to be in this plan; `/metrics` is the contract).
3. **Contract/gate assertions**:
   - Local GPU gate (`scripts/test-per-card-dual.sh`, `test-banded-multiseq.sh`
     or new `verify-gpu.sh`) checks: after test traffic, dense-fallback and
     full-reset counters behave as expected (e.g. banded tests assert dense
     fallback 0 when not expected; pure-append test asserts pure_append
     increments and full_reset does not on continued prompt).
   - CPU unit tests for helper/counters default-zero and metric formatting.

Acceptance: pipeline reason observable + tested with no default change; counters
shown under both prefixes and validated by scratch gate; docs add names and
`/runtime.pipeline` fields. Commit: `engine: explicit pipeline decision reasons + fallback counters + gates`.

### Stage 4 — Local GPU gate runner + restart drill + invariant map

Files: new `scripts/verify-gpu.sh`, `docs/OPERATIONS.md` (verification/runbook),
maybe `docs/ENGINE-HARDENING.md` invariant→test map; report.

Tasks:
1. **`scripts/verify-gpu.sh`** (operator-run, idle window):
   - Runs existing scratch gates serially with cleanup traps and fresh scratch
     ports/dirs: `test-per-card-dual.sh`, `test-pure-append.sh`,
     `test-banded-multiseq.sh`, `test-split-restore.sh`, `test-kvtier-smoke.sh`
     (choose practical quick/full sets; `--quick` for selected).
   - Refuses to run if production engine processes hold the cards unless
     explicit `--idle-ok`/documented; never stops production services
     implicitly; writes JSON/text result to
     `/scratch/vitriol-gates/<timestamp>.json` and prints PASS/FAIL summary.
   - Documents that CI cannot run CUDA; this is the pre-deploy/major-change gate.
2. **Restart/upgrade drill runbook** (idle window):
   - Verify router affinity file persisted; stop/start router; verify two
     reserved sessions still map; stop/start engine; sidecar restores slot states
     and checkpoint ring; assert no `forcing full prompt re-processing` on
     continued prompt; check `fullreset` counter unchanged.
   - Scripted where safe (scratch or documented manual commands); no automatic
     production restart by the agent.
3. **Invariant → test map** in `docs/OPERATIONS.md` or
   `.opencode/plans/2026-12-25-1955-engine-hardening-plan.md` appendix: each
   hardening invariant mapped to CI job/script/unit test.
4. Report `.opencode/plans/2026-12-25-<HHMM>-engine-hardening-report.md`, mark
   plan DONE, record exact CI/test results.

Acceptance: local fast verifier + CI green; GPU runner tested on scratch and
does not disturb production; drill verified/documented; report committed.

## 4. Invariants

- **I1 — No default production behavior change.** Per-card servers remain
  single-device with pipeline parallelism disabled (`Disabled(SingleDevice)`);
  split fallback keeps `VITRIOL_PIPELINE_PARALLEL` default ON with `=0` opt-out;
  banded/loop/Escha/KV/checkpoint/router defaults unchanged. Any behavior change
  needs its own plan/approval and gate.
- **I2 — Blocking CI is CPU-only, deterministic, and meaningful.** Engine CPU
  build/selected ctest, sanitizer subset, Python router/split unittests, and
  Rust/Node existing jobs run without GPU, model downloads, network or `sudo`;
  GPU-only checks live in the local `verify-gpu.sh` gate.
- **I3 — Contracts are additive and versioned.** Existing `/props`/`/metrics`/
  `/slots`/router fields stay; `/runtime` has `schema`; router/sidecar state
  schemas read legacy files and write versioned atomically; no prompt/secrets in
  manifest or logs.
- **I4 — Critical knobs have one owner.** Server/runtime safety knobs are parsed
  once into a shared config and reflected from actual runtime values in
  `/runtime`; diagnostic/CUDA debug knobs may remain separate (documented
  allowlist). No new duplicated env defaults across launcher/router/engine.
- **I5 — Pipeline decision is explicit and tested.** Pure helper returns
  enabled/disabled + reason; log emitted once per context at startup; `/runtime`
  carries same value; truth table covers single-device, env-off, split, backend
  capability, overrides.
- **I6 — Fallback visibility.** Prompt-cache branch, pinned-busy defer, restore
  reject and dense-attention fallback counters are exported under both prefixes
  with bounded cardinality; existing `llamacpp:`/`vitriol:` mirror invariant
  stays exact; scratch gates assert expected counter behavior.
- **I7 — Safe local GPU gates.** `verify-gpu.sh` uses scratch ports/dirs only,
  never touches production units/ports without explicit documented operator
  action, cleans up children/ports, writes a result artifact; full run requires
  cards idle as existing tests do.
- **I8 — Every hardening stage is independently committed and verified** with
  exact command/test counts in its report; plan DONE only after CI + local fast
  + GPU/drill results recorded.

## 5. Trade-offs / deferred items

- **No full `*_plan` extraction of prompt-cache/attention/kv-tier in this
  plan** — Stage 3 only extracts pipeline decision + branch counters; full pure
  policy extraction from `server-context.cpp` is a larger follow-up once
  counters/gates reveal hot spots.
- **No upstream rebase / mass formatting** — avoid churn; keep VITRIOL patches
  identifiable (new `vitriol-*` files where practical).
- **No GitHub CUDA runner** — GitHub-hosted runners lack GPUs; adding a
  self-hosted runner is out of scope; local `verify-gpu.sh` + runbook is the
  GPU gate.
- **No TUI changes for `/runtime`/new counters in this plan** — data is exposed
  first; surfacing in Dashboard can be a separate small plan after the contract
  exists.
- **Static analyzer depth**: start with compiler warnings + ASAN/UBSAN + Python
  consistency check; full clang-tidy/cppcheck tree may be noisy/slow — evaluate
  after CI baseline. Do not block on third-party warnings.

## 6. Open questions / defaults (confirm or override)

1. **CI engine test set**: default build CPU-only with tools/server ON, run the
   deterministic candidate subset above; verify exact list locally and drop any
   target requiring models/slow/network. Acceptable?
2. **Sanitizer job scope**: default ASAN+UBSAN on fast cache/allocator/config
   tests (not full test suite); confirm cost/coverage trade-off.
3. **`/runtime` shape**: default standalone additive `GET /runtime` with
   schema + model/runtime/topology/sm_cap/checks/pipeline; no TUI polling yet.
   Good, or prefer embedding under `/props.runtime`?
4. **Knob centralization scope**: default only server/runtime safety knobs in
   Stage 2; leave CUDA/SYCL/Vulkan diagnostic/store knobs and their debug envs
   for a later pass. Confirm.
5. **Fallback counters**: default distinct unlabeled counters per branch
   (avoid label-format churn in engine metrics); confirm names when
   implementing (`prompt_cache_*_total`, `pinned_busy_defer_total`,
   `restore_reject_total`, `attention_dense_fallback_total`).
6. **GPU gate**: default `scripts/verify-gpu.sh` manual/idle-window only; no
   systemd timer/auto-nightly yet.

Ready for **PIPELINE** execution after approval (or run the companion divider
plan independently).
