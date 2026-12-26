# PLAN — Further optimization after idle-slot activation: profiling, per-card quantum, determinism, multi-seq banded decode, local wait, speculative spike

Date: 2026-12-26 15:18 CET. Mode: PLAN (Markdown only; no code or live state
changed by this proposal).
Baseline commit: `345e262` (slow-decode gates closed; `cache_idle_slots=on`
and `cache_ram=4096` live on both cards; `VITRIOL_PREFILL_CHUNK_WHEN_DECODE`
default `0`; quantum scratch table recorded in
`.opencode/plans/2026-12-26-1458-slow-decode-gates-report.md`).
Related active/closed plans:
`.opencode/plans/2026-12-26-1030-slow-decode-plan.md`,
`.opencode/plans/2026-12-26-1235-local-first-overflow-and-decode-plan.md`,
`.opencode/plans/2026-12-25-1815-prefill-efficiency-options-research.md`,
`.opencode/plans/2026-12-25-1830-per-card-2slot-topology-research.md`.
Status: **EXECUTED / REPORTED (2026-12-26 16:45 CET)** — Stages 0, 1A/B,
2A/B, 3, 5, 6 implemented and gated; Stage 4 deferred by its conditional
profiling gate; no live default/profile changed. Report:
`.opencode/plans/2026-12-26-1645-further-optimization-report.md`.

## 0. Goal / scope

Extend the recently landed slow-decode work with a measurement-first program
that keeps local first as primary:

1. **Profile and classify deep/concurrent decode** before touching kernels:
   per-phase timing (graph build vs decode vs post-decode), attention vs
   MoE contribution, host-tier cell effect, and the long-repetitive-prompt
   fresh-vs-restore parity difference.
2. **Per-card configurable prefill quantum** (`prefill_chunk_when_decode`),
   enabling an opt-in GPU0 latency-priority mode without changing GPU1's
   full prefill path or the engine default.
3. **Cheap tunable matrix** (`ubatch_size`, prompt-cache hit rates / cache_ram,
   configuration margins) that can be evaluated in a scratch idle window.
4. **Multi-sequence banded decode R&D** (Stage 4 from the slow-decode plan)
   only if profiling/concurrency data shows enough benefit to justify the
   high-risk graph/kernel work; default stays per-sequence fallback.
5. **Opt-in bounded local wait** for the HTTP local-first overflow proxy
   (queue briefly for a local slot instead of immediately spilling when all
   four slots are busy), preserving CD1/CD2 defaults.
6. **Speculative decoding feasibility spike** (existing ngram types and any
   operator-provided compatible draft head; no downloads and no profile
   default changes).
7. Keep **thermal-aware routing** and **dynamic idle SM unlock** deferred
   unless telemetry/restart policy changes; record them explicitly rather than
   implementing now.

Non-goals in this plan: signing into providers, adding paid fallback,
downloading models/draft heads automatically, changing the `Lapis Occultus`
alias, enabling `prefill_chunk_when_decode>0` or multi-seq/speculative on live
profiles without an explicit operator decision, or touching reference
checkpoints/backups.

## 1. Findings from the repository (verified before planning)

### 1.1 Current slow-decode state and config surfaces

- Live engines run `--cache-idle-slots --cache-ram 4096` on GPU1 (:8281) and
  GPU0 (:8280), 2 slots each, `--ubatch-size 256`; `/runtime` reports
  `cache_ram_mib=4096`, `prefill_chunk_when_decode=0`; Stage 2/3 scratch gates
  recorded `test-idle-slot-offload` PASS at 2048/4096 and the quantum table:
  `0: decode 4.08 / prefill 362.24`, `128: 3.61/305.65`, `64: 4.25/249.32`,
  `32: 6.29/246.23` (parity OK with decisive suffix).
- `VITRIOL_PREFILL_CHUNK_WHEN_DECODE` is parsed once into
  `vitriol_runtime::Knobs` (`engine/include/vitriol-runtime.h:39-111`;
  `process_knobs()` is a process-wide static snapshot), consumed by
  `server-context.cpp:3951` and the batch fill loop at `:4503`. It is
  **env-only** today: `scripts/vitriol` has no config key, template line,
  config_set case, launch-env export, or fingerprint field for it (compare
  `server.sm_cap` / `VITRIOL_GPU_SM_CAP` at `scripts/vitriol:542,692,2490`,
  `server.cache_idle_slots` at `:545,696,3216`).
- The launcher already supports per-profile knobs and a canonical fingerprint
  (`scripts/vitriol:136-232, 193-262, 2535-2570`), and tests use dry-run /
  config round-trips in the launcher shell gates (`scripts/test_vitriol.sh`),
  so a per-card quantum knob can be added without engine recompilation.

### 1.2 Profiling instrumentation already present / missing

- Existing diagnostics:
  - `VITRIOL_DECODE_LOG` → `[decode-diag]` geometry at
    `engine/src/llama-kv-cache.cpp:3049-3075` (`host_in_range`, `cell_start`,
    `vram_cells`, `n_kv`, `contig`).
  - `VITRIOL_INKLING_BANDED_LOG` → `[banded]` path/dense lines at
    `engine/src/llama-graph.cpp:3355-3377`.
  - `VITRIOL_FATTN_TRACE` → launch geometry at
    `engine/ggml/src/ggml-cuda/fattn-common.cuh:1338-1342` and
    `fattn.cu:726-731`.
  - `VITRIOL_GRAPH_DUMP` → pp reserve graph at
    `engine/src/llama-context.cpp:2555-2559`.
  - Server decode/post-decode timers exist behind `#ifdef DEBUG_TIMINGS`
    (`server-context.cpp:3584-3623`, disabled in release builds), and
    `nsys` is installed at `/usr/bin/nsys` on this host.
  - Existing depth/contention scripts: `scripts/test-decode-depth.sh`,
    `scripts/test-decode-contention.sh`, `scripts/test-banded-decode.sh`,
    `scripts/test-banded-multiseq.sh`, `scripts/test-banded-unified.sh`,
    `scripts/test-prefill-quantum.sh`, with `scripts/verify-gpu.sh` guarding
    against production engines and running scratch gates.
- Missing: a repeatable per-depth/per-phase breakdown that separates graph
  build, GPU forward (attention vs Escha MoE), post-decode/streaming, and
  batch scheduling; current `eval time` logs are aggregate only. `nsys` can
  supply kernel timelines for a scratch request; an opt-in, default-off
  `VITRIOL_PERF_TRACE` (or equivalent) engine trace can provide graph-build
  vs compute vs post-decode phase buckets without adding overhead to normal
  runs.

### 1.3 Long repetitive prompt parity finding

- Gate work found restored cached state vs clean fresh-server full prefill
  produced different greedy continuations on a long repetitive prompt until
  a decisive suffix was used; the final idle-slot gate therefore uses
  `<sentence repeated> + " The capital of France is"` and a clean fresh
  reference process.
- Candidate causes (must be distinguished, not assumed): prefill/decode
  attention kernel arithmetic differences (banded prefill vs banded decode
  path), batch-size/ubatch path sensitivity, Escha MoE `i8` batch-dependent
  accumulation (the source comment at
  `engine/ggml/src/ggml-cuda/escha-moe.cu:1273` explicitly says
  `GGML_CUDA_BATCH_INVARIANT` does not cover prefill against decode in that
  mode), or a real restore-state difference. `GGML_CUDA_BATCH_INVARIANT`
  exists (`ggml-cuda/common.cuh:189-198`) but is not a default policy and
  must not be silently enabled.

### 1.4 Multi-sequence banded decode facts

- Inkling2 currently forces one-sequence ubatches:
  `llm_arch_requires_per_seq_ubatch()` returns true for `LLM_ARCH_INKLING2`
  / `LLM_ARCH_INKLING2_LOOP` (`engine/src/llama-arch.cpp:1273-1284`) and both
  hybrid memory classes pass `per_seq_ubatch` into
  `balloc.split_equal(..., per_seq)` (`llama-memory-hybrid.cpp:33,94-95`,
  `llama-memory-hybrid-iswa.cpp:33,93-94`). Thus two decoding slots on one
  card become two serial 1-token ubatches.
- The banded decode kernel already has **position-stream plumbing**
  (`pos_q_ns`, `pos_kv_ns` in `fattn-banded-dec.cu:417-421, 760-790`, tensor
  shape checks at `:976-985`) but the current graph inputs are single-stream
  (`self_pos_q` `[n_tokens,1]`, `self_pos_kv` `[n_kv,1]` in
  `llama-graph.cpp:4066-4073`); `llama-kv-cache.cpp:1446-1485` only accepts
  contiguous runs for `ubatch.n_seqs_unq == 1`, and
  `set_input_pos_kv()` (`llama-kv-cache.cpp:2082-2105`) only fills positions
  for one sequence.
- `scripts/test-banded-multiseq.sh` verifies that concurrent slots stay on
  the banded path (no dense fallback) and match sequential output, but it
  does **not** test a packed multi-sequence ubatch; it must remain green as
  the regression/fallback gate when multi-seq work begins.

### 1.5 Router / overflow wait facts

- `scripts/vitriol-router.py::choose_route` already has an all-busy queue
  branch (`reason == "queue"`, lines ~548-576) and leases for in-flight
  requests, but the local-first HTTP proxy asks `POST /route/preview`
  (`scripts/vitriol-router.py:1496-1537`); preview classifies free slots /
  affinity / all-busy read-only and returns `route: "overflow"` with reason
  `"all_slots_busy"` when all local slots are occupied and there is no
  affinity. The overflow proxy (`officina/scripts/caduceus-overflow.mjs`,
  around `:1016-1125`) therefore spills immediately today, which is the
  intended CD1 behavior.
- Officina's adaptive-router `queueWaitMs` (`officina/.pi/extensions/
  adaptive-router/overflow.ts:20,53,131-135`) is a busy-signal threshold
  (`OFFICINA_OVERFLOW_QUEUE_MS=1500`), not a bounded local-wait action; it
  must not be confused with or repurposed as a wait timeout.

### 1.6 Speculative decoding surfaces

- Live configs have `[spec] draft_n_max = 0`, `draft_model =` empty,
  `draft_device =` empty; runtime fingerprint reports `spec=none:0`; the
  profile comment says “Target-only (no DSpark drafter)”. The fork supports
  ngram speculative types (`ngram-simple`, `ngram-mod`, etc.; see
  `docs/reference/reference-speculative.md` and `server/README.md:274-286`)
  and the launcher already has `spec.type` / `spec.draft_*` config wiring
  (`scripts/vitriol:3070-3180`). No compatible draft head is installed in the
  model directory (`~/Models/kintsugi-inkling2-mini` has only the 8.5G GGUF),
  so any draft-model test requires an operator-provided artifact; no
  automatic download.

## 2. Design principles and execution order

- **Measure first, change defaults last.** Every GPU experiment runs in an
  explicitly granted idle window with production engines stopped, backups
  under `/scratch/vitriol-preserve-...` + SHA256SUMS, and no live traffic.
- **Additive opt-ins only.** Existing engine defaults (`prefill_chunk=0`,
  per-seq banded fallback, no speculative decoding), router CD1/CD2 defaults,
  and proxy defaults (`local_wait_ms=0`) stay unchanged until a gate passes
  and the operator chooses an opt-in.
- **No silent profile activation.** Per-card quantum, ubatch/cache tuning,
  multi-seq, and speculative settings are evaluated in scratch scripts first;
  live profile edits require a backup and explicit operator selection.
- **No cross-surface mixing.** Separate commits per stage; docs updates and
  reports accompany behavior; preserve all existing checkpoints, backups,
  logs, profiles, and untracked prior notes.
- **Correctness before throughput.** The parity/determinism matrix runs before
  any kernel/multi-seq changes; any real state restore defect blocks
  optimization work until fixed.

### Stage ordering (each stage reversible and committable)

0. **Baseline + preservation + idle-window guard** (read-only verification,
   backups, check live profile/runtime, existing gates green).
1. **Profiling + determinism diagnostic** (new scratch scripts; optional
   default-off engine trace; no default changes).
2. **Per-card `prefill_chunk_when_decode` config + representative scratch
   trial** (launcher config/fingerprint/tests/docs; still default 0).
3. **Tunables matrix** (`ubatch_size`, `cache_ram`/prompt-cache hit metrics,
   host-memory/VRAM headroom; report only unless explicitly adopted).
4. **Multi-sequence banded decode R&D** (only after Stage 1/3 data; opt-in
   gate and kernel/graph work; default per-seq fallback preserved).
5. **Bounded local wait in the overflow proxy** (opt-in config, default 0;
   preserves CD1/CD2).
6. **Speculative decoding feasibility spike** (ngram first; operator-provided
   draft only; default none).
7. **Deferred/conditional follow-ups** (thermal-aware routing, dynamic SM
   unlock; record trigger criteria, no code unless operator requests a
   separate plan).

## 3. Stages in detail

### Stage 0 — Baseline, preservation, and gate hygiene

- Record repository HEAD, working tree state, live `/runtime`, `/slots`,
  service states, configs and existing backups; never delete backups/logs/
  checkpoints/reference states.
- Run `scripts/verify-fast.sh --no-engine` and confirm baselines (Python 68,
  TUI 119, warnings/clippy 0/0, router ruff 16) and existing GPU gate scripts'
  guard behavior.
- Before any GPU scratch gate, confirm production `vitriol-server` units are
  stopped in an idle window (the scripts already refuse otherwise); after
  experiments, restart production and verify `/runtime`, `/slots`, router
  health and overflow health.
- If any config/profile/unit is touched later: back up to
  `/scratch/vitriol-preserve-YYYYMMDD-HHMMSS-<stage>/` with `SHA256SUMS`
  (mode 700) first. Preserve old binaries before CUDA rebuilds.

### Stage 1 — Profiling and determinism diagnostics (no default behavior change)

#### 1A. Deep/concurrent decode profile

Add a scratch-only reproducible script
`scripts/test-decode-profile.sh` (or extend `test-decode-depth.sh` without
changing its existing output contract) that, with production engines stopped:

- Runs the current production-shape scratch engine on GPU1 (and optionally
  GPU0 with `VITRIOL_GPU_SM_CAP=0.65`): `--ubatch-size 256`, `vram_cells` in
  `{all-VRAM, 196608}`, `--cache-idle-slots`, `cache_ram=4096`; records exact
  argv/fingerprint and `[decode-diag]`.
- Measures a depth ladder `1k / 20k / 48k / 120k / 160k` for:
  1. one active deep decode;
  2. active deep decode + idle sibling restored;
  3. active deep decode + same-card prefill contention;
  4. two simultaneous decode slots (on one card) vs one per card.
- For each cell records `prompt_tps`, `decode_tps`, `tokens_evaluated`,
  `n_kv`, `host_in_range`, `cell_start`, `vram_cells`, plus optional
  `nsys` capture (`--trace=cuda,nvtx` if permitted) summarized by kernel
  family (banded attention vs Escha MoE vs other) for one shallow/deep
  run. No metrics or completion content are recorded from live production.
- Add an **opt-in, default-off** lightweight engine trace
  (`VITRIOL_PERF_TRACE=1` or equivalent; parsed/validated alongside existing
  diagnostics, never enabled in normal argv) emitting aggregate per-window
  lines for graph build vs compute vs post-decode and `n_tokens`,
  `n_seqs_unq`, `n_ubatch`; no per-op logging in production. Keep all
  existing tests green and add CPU unit coverage for default-off/knob parsing.

**Stage 1A gate:** script exits 0 in idle window; output includes exact
numbers for all cells; no `failed to reserve`, `failed to allocate CUDA`,
`Compute error`, or dense-fallback surprises; `verify-engine-cpu.sh` passes
if engine trace code is added; report records which component dominates deep
decode and whether same-card concurrency is worth Stage 4.

#### 1B. Determinism / parity matrix

Add `scripts/test-prompt-parity.sh` (scratch, idle window) comparing fixed
repetitive prompts + decisive suffix across:
1. fresh full prefill, no cache (`cache_prompt=false`, no idle-slot cache);
2. warm restore via `--cache-idle-slots` / prompt cache after a prior deep
   turn;
3. prefill chunk sizes `n_ubatch=256` vs `32` (and `cache_prompt` on/off);
4. `VITRIOL_INKLING_BANDED_DECODE=1` vs `0` (dense fallback at shallow depth
   where memory permits);
5. `GGML_CUDA_BATCH_INVARIANT=1` vs default (diagnostic only; must not become
   a default).

For each arm record full content sha256, token counts/timings, log deltas,
and failure class. If all arms match on the decisive suffix, document the
boundary; if a restore/cache arm differs from fresh while state is expected
to be bit-identical, treat it as a correctness blocker and inspect state
save/restore (`prompt_save/prompt_load`, checkpoint ring, KV quantization
layout) before optimizing further. If divergence is only kernel arithmetic
order, document as a known numerical-path caveat and decide **per-use**
batch-invariant/profile policy rather than forcing it globally.

**Stage 1B gate:** matrix report committed with exact outputs; named test
`test_repetitive_prompt_parity_matrix` (script exit asserts) and no default
knob changes; any mismatch classified in the report. Do not claim universal
determinism if merely narrowing inputs.

### Stage 2 — Per-card prefill quantum config + representative trial

#### 2A. Config support (no engine ABI change needed)

Add a profile/config key, recommended `server.prefill_chunk_when_decode`
(default `0`; same numeric range `0..65536`, invalid values rejected at
launcher parse/validation with a clear message, `0`/unset emits no env var and
no argv change):

- Parse in both `parse_config()` and interactive `config_set`/completion
  branches (`scripts/vitriol`), add the default/template line in `[server]`,
  export `VITRIOL_PREFILL_CHUNK_WHEN_DECODE=<n>` in both foreground and
  detached launch paths (only when non-zero, so fingerprints/argv differ only
  on opt-in), and add a fingerprint token (e.g. `pq=32`) when non-zero.
- Add launcher/config tests covering: default absent env; valid value in
  config survives parse→dump→dry-run→launch argv/env; invalid/negative/too-
  large rejected; per-card configs independent (GPU1 0, GPU0 32); existing
  configs without the key unchanged. Place cases in the existing launcher
  test surface (or a new `scripts/test_launcher_config.py` wired into
  `verify-fast.sh` if no suitable unit harness exists). Update
  `docs/CONFIG_REFERENCE.md` and `docs/OPERATORS/` config examples; engine
  default remains `0` and `/runtime.prefill_chunk_when_decode` continues to
  report the effective env value.
- No engine rebuild needed for this stage (knob already exists and is read at
  process start); a restart is required to apply a changed profile value.

#### 2B. Representative quantum gate

Extend `scripts/test-prefill-quantum.sh` with optional env for test device,
port, `VITRIOL_GPU_SM_CAP` (use existing `VITRIOL_GPU_SM_CAP=0.65` for GPU0
scratch), `VITRIOL_TEST_CACHE_RAM`, and `VITRIOL_TEST_VRAM_CELLS` so the
matrix covers production-shape (`vram_cells=196608`, cache-idle on,
cache_ram=4096) as well as the existing all-VRAM shape. Run:
- GPU1 (uncapped) and GPU0 (`0.65` SM cap): values `0, 32, 64, 128` in a
  single idle window; measure concurrent decode slot0 / prefill slot1 and
  golden parity with the decisive suffix; record prompt/decode t/s and
  `[decode-diag]`, no reserve/OOM errors.
- Recommend an operator opt-in only if the representative matrix replicates
  meaningful decode gain (proposed acceptance: ≥20% decode gain at ≤35%
  prefill loss, parity exact, no memory/reserve errors). Current data
  suggests `32` is the only candidate worth testing on GPU0; `64` failed the
  gain bar; `128` regressed decode. Keep engine default `0`. If the operator
  accepts, back up the per-card config, set the value only on GPU0 (or as
  selected), restart that card in an idle window, verify `/runtime` + argv +
  fingerprint, and document rollback (restore config/backup + restart). Do
  not enable on both cards by default.

**Stage 2 gate:** launcher tests pass; `verify-fast.sh --no-engine` green;
representative matrix output and recommendation recorded; live profile
unchanged unless explicit operator choice.

### Stage 3 — Cheap tunables matrix (scratch + report)

Add `scripts/test-tunables-matrix.sh` (or extend profile script) running
production-shape scratch on the chosen card(s) in an idle window:
- `ubatch_size` in `{128, 256, 512}` at shallow and deep (~48k) prompts with
  `cache_idle_slots=on`; check reserve errors and decode/prefill t/s. Do not
  change default 256 unless a clear win with memory headroom passes.
- Prompt-cache working set: `cache_ram` in `{2048, 4096, 6144}` while
  recording `/metrics` counters (`prompt_cache_restored_total`,
  `prompt_cache_pure_append_total`, `prompt_cache_full_reset_total`,
  `n_kv_cache_disk_miss`/`restored` where exposed) and host `MemAvailable`
  with both engines loaded; require ≥8 GiB headroom before raising live
  config; do not delete or prune existing checkpoints.
- Record recommendations only; any live adoption is a separate operator-approved
  profile edit with backups/restart and verification.
**Gate:** table covers each variable, no reserve/alloc/compute errors, no
checkpoint/backup deletion, report documents measured hit/miss counts and
headroom; no default change.

### Stage 4 — Multi-sequence banded decode R&D (conditional on Stage 1/3)

If profiling shows two-slot same-card decode is common/worth it, implement
behind default-off `VITRIOL_INKLING_BANDED_MULTISEQ=1` (environment rollback;
keep `VITRIOL_INKLING_BANDED_DECODE=0` dense fallback intact):

- Extend graph inputs / batch position construction to carry per-token
  sequence identity and per-sequence cell positions (or per-query mask) for
  a packed decode ubatch; update `llama-kv-cache.cpp` contiguous-position
  checks and `set_input_pos_kv` for `n_seqs_unq>1`, and graph
  `build_attn_banded_rel` position path. Use the existing kernel position-
  stream support where shapes permit; do not fall back to dense pool-wide
  bias.
- Relax `llm_arch_requires_per_seq_ubatch` / `split_equal` only for
  unsupported->per-seq fallback under the opt-in, ensuring recurrent/SSM
  state ordering and checkpoint rollback remain correct for each sequence;
  mixed prefill+decode packing is deferred until packed decode is proven.
- Define safe eligibility: independent sequences, monotonic tail positions,
  no coupled/recurrent conflicting states, supported head/KV types,
  within memory bounds; otherwise split per-seq exactly as today.
- Add a gate `scripts/test-banded-multiseq-packed.sh` (or extend existing
  multiseq gate with opt-in arm) asserting:
  - two concurrent decode responses match sequential greedy outputs at
    shallow and deep (~20k/48k/80k);
  - no cross-sequence attention leakage using two prompts with identical
    token positions/overlapping vocabulary and distinct needles;
  - log shows packed ubatch (`n_seqs_unq=2` / banded path), zero
    `[banded] dense ... n_seqs_unq=2` fallback, zero reserve/OOM/compute
    errors;
  - throughput comparison vs per-seq split recorded; require a clear
    speedup (e.g. ≥1.3× concurrent two-slot decode) and no single-slot/
    prefill regression before considering an operator opt-in.
- Keep default off; add CPU tests for eligibility/position construction;
  update docs with rollback env and limitations.

**Stage 4 gate:** all existing banded/decode/idle-slot/contention gates
remain green; packed gate passes; no default change or live profile opt-in
without explicit operator decision.

### Stage 5 — Opt-in bounded local wait (overflow proxy)

Preserve default behavior (`local_wait_ms=0`): all-busy new sessions still
spill exactly as CD1 specifies. Add an additive config knob in
`~/.vitriol/officina/caduceus-overflow.json` and
`officina/scripts/caduceus-overflow.example.json`, e.g.
`local_wait_ms: 0` (bounded 0..5000; validate), documented in
`docs/CADUCEUS_OVERFLOW.md` and `docs/CONFIG_REFERENCE.md`.

- Extend `/route/preview` **additively** (read-only, no state/counter/log
  mutation) with bounded queue metadata if needed (e.g. busy slot count /
  `est_wait_ms`, retaining existing `route`/`reason` semantics for all
  existing tests); an unavailable/old router must remain safe.
- In `caduceus-overflow.mjs`, when `local-first` gets preview
  `route=overflow, reason=all_slots_busy` and `local_wait_ms>0`, poll preview
  with bounded backoff until deadline; if a local slot/affinity appears route
  local, if deadline expires continue the existing cloud overflow path. Use
  short client-safe timeouts, abort handling, no busy spin. If local is down
  or privacy header `X-Caduceus-Privacy: local-only`, never cloud; local-only
  stays on the local path (existing local queue/503 behavior according to
  reachability). Header stripped as today.
- Tests: `test_local_wait_disabled_by_default_behavior_unchanged`,
  `test_local_first_waits_for_free_local_slot_when_configured`,
  `test_local_wait_timeout_spills_to_cloud`,
  `test_local_only_with_local_wait_never_spills`,
  `test_local_wait_bounds_and_abort`,
  `test_route_preview_additive_fields_no_mutation`. Maintain all existing
  overflow tests (42) and router tests (60+).
- Docs/config example update; no service restart outside idle/maintenance;
  backup live config before any change. If operator opts in live, set small
  value (e.g. 200–500 ms) and measure latency; rollback by config restore +
  restart.

**Stage 5 gate:** Vitest overflow/router suites green, `verify-fast` green,
default behavior unchanged (test proves immediate spill at 0), privacy tests
never touch cloud, no live rollout unless requested.

### Stage 6 — Speculative decoding feasibility spike (no downloads)

- Scratch-only script `scripts/test-speculative-spike.sh` (guard production
  engines) comparing baseline vs existing ngram spec types (`ngram-simple`,
  `ngram-mod`, small `--spec-ngram-*` sizes) on representative prompts:
  repeated context, open-ended chat, deep prompt; measure prefill/decode tps,
  acceptance/overhead, and exact parity on decisive suffix; reject any
  parity difference or reserve/OOM.
- Inspect GGUF metadata for native MTP/nextN layers read-only; do not
  download a drafter. If an operator-provided compatible small draft GGUF
  exists later, run a separate scratch arm with `spec.draft_model`; otherwise
  record “no compatible local drafter, ngram results only”.
- Keep `[spec]` defaults unchanged (`type=`, `draft_n_max=0`,
  `draft_model=`). No live profile adoption unless operator approves a
  measured gain with exactness/no OOM gate; config change requires backup +
  idle restart.
**Gate:** table/report recorded; no downloads, no default/profile changes;
`test_speculative_spike_default_off` and engine CPU tests (if any code
touched) pass.

### Stage 7 — Deferred follow-ups (record, do not implement now)

- **Thermal-aware router placement**: GPU1 was observed ~88–91 °C vs GPU0
  ~60–64 °C; drain threshold/hysteresis needs stable telemetry source and
  telemetry-gate design; do not add subprocess/NVML load to router hot path
  until Stage 1 profiling establishes value and thresholds. Revisit as a
  separate plan.
- **Dynamic idle-aware SM unlock (GPU0 0.65↔1.00)**: green context requires
  CUDA context recreate/engine restart (~model reload + KV restore); leave
  deferred until an idle restart policy exists.
- **Cloud-free overflow expansion (Cloudflare/NVIDIA, Civilis Responses
  alias, provider quality ranking)**: separate from local optimization;
  credentials remain operator-supplied; no signup automation or paid
  fallback.
- **TUI overflow/cooldown gauges**: optional observability later; keep
  119-test/zero-warning TUI baseline untouched in this plan.

## 4. Invariants (each tied to named tests/gates)

- **OP1 — Defaults unchanged until explicit opt-in:** `prefill_chunk_when_decode=0`,
  `ubatch_size=256`, `cache_idle_slots=on`/`cache_ram=4096` current profile
  values, per-seq banded decode, no speculative decoding, and
  `local_wait_ms=0` remain defaults; every new behavior is additive and
  reversible. Pinned by `test_prefill_quantum_config_default_unchanged`,
  `test_tunables_matrix_defaults`, `test_banded_multiseq_default_off`,
  `test_speculative_spike_default_off`,
  `test_local_wait_disabled_by_default_behavior_unchanged`, existing
  `test-vitriol-runtime` / `test-prefill-quantum` defaults.
- **OP2 — Per-card quantum config fidelity:** launcher parses/dumps/exports
  `server.prefill_chunk_when_decode` independently per profile/card; invalid
  range rejected; zero emits no env/argv/fingerprint delta; non-zero appears
  in `/runtime` and fingerprint only on opt-in; no engine default change.
  Pinned by `test_launcher_prefill_quantum_parse_dump`,
  `test_launcher_prefill_quantum_rejects_invalid`,
  `test_launcher_prefill_quantum_zero_no_fingerprint_delta`,
  `test_prefill_quantum_per_card_config`, existing dry-run/verify-fast.
- **OP3 — Measurement and determinism classification:** profile/trace flags
  are default-off and scratch-only, never generate production traffic, and
  parity matrix covers fresh vs cached, banded vs dense, chunk sizes and
  batch-invariant arms; any restore mismatch is treated as a correctness
  blocker, not a perf tradeoff. Pinned by
  `test_decode_profile_reports_depth_breakdown`,
  `test_repetitive_prompt_parity_matrix`,
  `test_profiling_knobs_default_off`.
- **OP4 — Multi-seq safety:** packed banded decode stays default off; only
  eligible independent sequences pack; per-seq fallback is unchanged;
  no cross-sequence KV/attention leakage; dense fallback/OOM forbidden;
  rollback env restores prior behavior. Pinned by
  `test_banded_multiseq_packed_matches_sequential`,
  `test_banded_multiseq_no_cross_sequence_leakage`,
  `test_banded_multiseq_default_off`,
  `test_banded_multiseq_rollback`, existing `test-banded-multiseq.sh`,
  `test-banded-decode.sh`, `test-banded-unified.sh`, `test-idle-slot-offload.sh`.
- **OP5 — Local-first/privacy wait semantics:** bounded wait applies only to
  local-first spillable requests; `X-Caduceus-Privacy: local-only` never
  calls cloud; header always stripped; wait is bounded by configured
  deadline/abort and default 0 preserves immediate CD1 overflow; preview
  remains read-only and additive. Pinned by
  `test_local_wait_disabled_by_default_behavior_unchanged`,
  `test_local_first_waits_for_free_local_slot_when_configured`,
  `test_local_wait_timeout_spills_to_cloud`,
  `test_local_only_with_local_wait_never_spills`,
  `test_route_preview_additive_fields_no_mutation`, existing CD1/CD2/CD3/CD4
  router/overflow suites.
- **OP6 — Speculative exactness/no downloads:** no automatic model/draft
  download or profile adoption; any speculative arm must match baseline
  greedy output on gate prompts and not OOM; default remains none. Pinned by
  `test_speculative_spike_default_off`,
  `test_speculative_spike_parity_no_download`, existing engine tests.
- **OP7 — Preservation/idle-window/commit discipline:** backups with
  SHA256SUMS precede live edits; reference checkpoints/backups/logs/profiles
  never deleted; GPU scratch gates refuse while production engines run;
  commit each completed stage; no style+behavior mixed commits. Pinned by
  existing preservation/runbook checks and report evidence.
- **OP8 — Quality gates unchanged:** `scripts/verify-fast.sh --no-engine`
  remains green (Python router/contract/sidecar/split tests, static check,
  TUI 119 tests, warning/clippy baselines 0/0, router Ruff 16/0 new);
  `scripts/verify-engine-cpu.sh` green for any engine edits; new scripts
  pass shell syntax and follow existing guard conventions. Pinned by CI/gate
  runs recorded in the final report.

## 5. Verification matrix / commands (to run when implemented)

| Area | Gate |
|---|---|
| Baseline | `scripts/verify-fast.sh --no-engine`; live `/runtime`/`/slots`/router `/health`/overflow `/health` |
| Profiling | `scripts/test-decode-profile.sh` in idle window; optional `nsys` capture; `verify-engine-cpu.sh` if trace code added |
| Determinism | `scripts/test-prompt-parity.sh` all arms; report sha/content/timing |
| Quantum config | launcher config tests + `scripts/test-prefill-quantum.sh` on GPU1 and GPU0 `sm_cap=0.65` with production-shape cache/vram; docs/fingerprint checks |
| Tunables | `scripts/test-tunables-matrix.sh`; `/metrics` cache counters; host `MemAvailable` ≥8 GiB before any live cache_ram raise |
| Multi-seq | `scripts/test-banded-multiseq-packed.sh` + existing banded/decode/idle-slot/contention gates; parity/no-leak/OOM/rollback |
| Bounded wait | `vitest` overflow/router tests (existing 42+60+); `verify-fast --no-engine`; optional live smoke in maintenance window |
| Speculative spike | `scripts/test-speculative-spike.sh` baseline vs ngram arms; parity/no-download check |
| Preservation | backup manifest SHA256SUMS + no-deletion audit; commit per stage |

## 6. Rollback and risks

- **Rollback:** every opt-in is env/config-only with a known restore path:
  `prefill_chunk_when_decode = 0` (no env export), `ubatch_size = 256`,
  `cache_ram = 4096` (backed up), multi-seq env unset/`0`, `local_wait_ms=0`,
  `spec.type`/`draft_n_max=0`; restore backed-up configs/units and restart
  only in an idle window. Engine binaries keep pre-build backups under
  `/scratch/vitriol-preserve-...`.
- **Risks:** GPU scratch jobs heat cards (idle window + temp checks); longer
  profiling/multi-seq work may need a longer idle window; `nsys` capture can
  fail due to permissions, so the phase-trace fallback must still give useful
  breakdown; multi-seq changes are correctness-sensitive (KV/position/
  recurrent rollback) and remain default-off; bounded wait increases tail
  latency if configured too high, so cap/config docs/tests; speculative
  spikes may show no gain and stay unimplemented; provider/cloud work is
  out of scope.
- **No silent defaults:** if a gate cannot show the stated gain or parity,
  record the negative result and keep the default; do not tune by weakening
  gates, deleting evidence, or changing test thresholds retroactively.

## 7. Decisions deferred / questions for operator (after plan review)

1. Should Stage 2 representative quantum trial include GPU0 (`0.65`) only,
   GPU1, or both? Proposal: both in scratch; recommend opt-in only on GPU0 if
   replicated (GPU1 keeps full prefill).
2. Is Stage 4 multi-seq worth opening based on profiling? Proposal: require
   Stage 1 evidence of frequent same-card concurrent decode or >25% of
   workloads contended; otherwise leave deferred.
3. Bounded local wait default/live value: proposal keep `0`; allow opt-in in
   `caduceus-overflow.json` (suggested first live value 200–500 ms if
   requested).
4. Speculative spike scope: ngram only unless operator provides a compatible
   drafter; no automatic download.
5. Approval needed only to execute implementation later (PIPELINE confirm
   gate); this PLAN itself makes no code/config changes.
