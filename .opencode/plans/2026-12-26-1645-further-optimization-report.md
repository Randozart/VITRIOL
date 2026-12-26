# REPORT — Further optimization: profiling, determinism, per-card quantum, tunables, bounded wait, speculative spike

Date: 2026-12-26 16:45 CET. Plan:
`.opencode/plans/2026-12-26-1518-further-optimization-plan.md` (commit
`3a27bda`). Mode: implementation/GRIND in an operator-authorized idle window;
production stopped only for GPU scratch gates and restored/verified after.
Status: **Stages 0, 1A/B, 2A/B, 3, 5 and 6 executed and reported; Stage 4
deferred by its own conditional gate; no live default/profile was changed.**

## Commits

- `3a27bda` plan (Markdown only)
- `3a26367` engine `VITRIOL_PERF_TRACE` phase timing + Stage 1 profile/parity
  gates
- `6781dac` launcher per-card `prefill_chunk_when_decode` config/validation/
  fingerprint + tests (and quantum probe production-shape env extension)
- `b9e7353` tunables matrix + speculative ngram spike scratch gates
- `ed64df8` overflow bounded local wait + additive `/route/preview` `busy_slots`
- final docs/report/plan-status commit follows this report.

## Preservation / window

- Backup before live/config work:
  `/scratch/vitriol-preserve-20261226-154215-further-opt` (GPU1 config,
  profile config, GPU0 config, router.toml, caduceus-overflow.json,
  officina/env, both server units, `SHA256SUMS`; mode 700).
- Pre-perf-trace server backup:
  `/scratch/vitriol-preserve-20261226-154656-engine-pre-perftrace`
  (`vitriol-server` + `SHA256SUMS`).
- Production units (`vitriol-server`, `vitriol-server-gpu0`,
  `vitriol-autosave`, `vitriol-autosave-gpu0`) were stopped one at a time
  (polkit single-unit only; a multi-unit `systemctl stop` was denied) and
  restarted after gates. No backups/checkpoints/logs/profiles were deleted.
- Live profile configs were left unchanged (all new knobs default off).

## Stage 1A — Profiling and engine trace

### Implementation

- Added `VITRIOL_PERF_TRACE` (default off) to `vitriol-runtime.h` Knobs and
  `/runtime` manifest (`runtime.perf_trace`); static critical-env check and
  CPU unit tests cover default/1/0.
- Server loop emits `[vitriol-perf] phase=server ... decode_us= post_us=`;
  llama-context `process_ubatch()` emits `[vitriol-perf] phase=ubatch ...
  build_us= input_us= compute_us= total_us=` and synchronizes after compute
  only when the knob is on.
- Added `scripts/test-decode-profile.sh` (guard against production engines;
  configurable device/port/SM cap/vram/context/ubatch/depths).
- Fixed a false-positive error filter in the new scratch gates: the known
  benign `common_fit_params ... abort` warning was matching bare `abort`; the
  gates now match actual fatal markers only.

### Measurements (cooled GPU1, production-shaped flags `vram_cells=196608`,
`cache_ram=4096`, `-c 368640`, `-u 256`, `--cache-idle-slots`)

Full result files: `/scratch/test-decode-profile-result-full.json`
(`/scratch/test-decode-profile-result.json` restored to this full result after
a quick PASS rerun). Log `/scratch/builds/dream-engine-logs/test-decode-profile-4184332.log`
(full 1k/20k/48k run); quick PASS log `.../test-decode-profile-226478.log`.

| depth | single decode t/s | fresh prompt t/s | decode vs prefill (decode t/s / prefill t/s) | ubatch `compute_us` mean | ubatch `build_us` mean | `[decode-diag]` |
|---:|---:|---:|---|---:|---:|---|
| 1,000 | 35.23 | 541.74 | 1.55 / 334.11 | 93,349 | 1,958 | host_in_range=0 |
| 20,000 | 25.74 | 331.28 | 3.59 / 180.30 | 611,873 | 5,507 | host_in_range=0 |
| 48,000 | 20.97 | 296.57 | 3.55 / 164.10 | 768,824 | 7,484 | host_in_range=0 |

Observations:

- All ubatch perf lines reported `n_seqs_unq=1`; per-seq ubatching remains in
  force (no packed multi-sequence decode).
- Graph build is small (~2–7 ms mean) vs compute (~93–769 ms mean), so deep
  decode cost is dominated by GPU compute/attention/MoE, not graph build.
  Matching `[banded]` lines showed `n_tokens=256` prefill chunks and
  `n_tokens=1` decode tokens.
- Decode beside prefill collapses to ~1.5–3.6 t/s while prefill continues at
  ~164–334 t/s; this is the scheduling contention already analyzed (same-card
  decode one token per prefill chunk).
- The two-decode arm in the script was contaminated by slot1 re-prefill/cache
  clearing (`cache_idle_slots` clears idle siblings on a new task); it is not
  reported as a clean two-decode throughput number. The single/decode-vs-
  prefill arms are clean.
- The initially attempted full 1k/20k/48k/120k/160k ladder was stopped during
  the 48k+ portion when GPU1 reached 92.1 °C (thermal throttling risk); the
  cooling-safe 1k/20k/48k ladder above was rerun from ~57 °C. The script still
  supports 120k/160k via `VITRIOL_PROFILE_DEPTHS`; those depths remain to be
  measured in a cooler/idle window. Previous Stage 0 gate at ~48k showed
  decode 11.95 t/s (older all-VRAM config) and contention 3.63 t/s, consistent
  with the contention result here.
- Quick script PASS after filter fix: `VITRIOL_PROFILE_DEPTHS=1000` exit 0
  (`/scratch/test-decode-profile-result-quick.json`).

## Stage 1B — Determinism / parity matrix

Added `scripts/test-prompt-parity.sh`. Full matrix matrix result:
`/scratch/test-prompt-parity-result-full.json`; output:
`/scratch/test-prompt-parity-output.txt`.

Input: repeated sentence prompt (`parity 8000.` + 320 repetitions +
`" The capital of France is"`), `seed=777`, `temperature=0`,
`ignore_eos=True`, 8 predicted tokens.

| arm | sha256[:16] | prompt_n | cache_n | prompt t/s | decode t/s | content (first 50 chars) |
|---|---|---:|---:|---:|---:|---|
| fresh_ubatch256 | `8587b04304b317de` | 9612 | 0 | 392.89 | 27.51 | `" Paris. The capital of France is Paris"` |
| fresh_ubatch256_repeat | `8587b04304b317de` | 9612 | 0 | 284.92 | 4.45 | same |
| fresh_ubatch256_no_trace | `8587b04304b317de` | 9612 | 0 | 379.89 | 23.49 | same |
| warm_idle_restore | `f4b156b8b2c33449` | 5 | 9607 | 29.77 | 29.47 | `" Paris. The capital of Germany is Berlin"` |
| warm_idle_restore_no_trace | `f4b156b8b2c33449` | 5 | 9607 | 37.23 | 28.64 | same |
| fresh_ubatch32 | `f4b156b8b2c33449` | 9612 | 0 | 209.92 | 28.23 | same |
| fresh_banded_off | `f4b156b8b2c33449` | 9612 | 0 | 360.02 | 21.08 | same |
| fresh_batch_invariant | `f4b156b8b2c33449` | 9612 | 0 | 350.89 | 18.04 | same |

Classification (`test-prompt-parity` prints `CLASSIFIED` and exits 0 when the
warm path matches at least two alternative prefill paths):

- Outputs are reproducible per arm across repeats and with/without
  `VITRIOL_PERF_TRACE` (so trace sync did not cause the difference).
- **Warm idle-slot restore is not the outlier**: it matches fresh ubatch32,
  dense/banded-off, and CUDA batch-invariant arms exactly (`f4b...`).
- The default fresh `ubatch=256` + banded prefill path produces `8587...`
  while all alternative prefill/decode paths produce `f4b...`. This is a
  kernel-arithmetic/query-batching path difference (the prompt is long and
  repetitive; the first token after `The capital of France is` is `" Paris"`
  in both, later greedy continuation diverges), **not a state-restore defect**.
  The prior idle-slot gate's fresh reference happened to produce `f4b...` at
  48k; the new matrix isolates the path sensitivity at 8k.
- Do not force `GGML_CUDA_BATCH_INVARIANT` globally; record as a known
  numerical-path caveat (same class noted in the prior per-card report).

## Stage 2A/2B — Per-card prefill quantum config + representative gate

### Implementation

- `scripts/vitriol` now parses/validates `[server]
  prefill_chunk_when_decode` (integer `0..65536`, default `0`), dumps it in
  the config template, supports `config_set`, exports
  `VITRIOL_PREFILL_CHUNK_WHEN_DECODE` only when non-zero (unsets when 0),
  and appends `pq=<n>` to launch/configure fingerprints only when non-zero.
- Invalid values (`-1`, `abc`, `65537`, `032`) exit 2 with a clear message;
  zero/unset emits no env/fingerprint delta. Per-card configs are independent
  (GPU1 0, GPU0 32 tested with isolated HOME configs).
- Tests: `scripts/test_launcher_config.py` (5 tests) wired into
  `scripts/verify-fast.sh`; docs updated in `docs/CONFIG_REFERENCE.md`.
- `scripts/test-prefill-quantum.sh` extended for optional device/port,
  `VITRIOL_TEST_SM_CAP`, `VITRIOL_TEST_VRAM_CELLS`,
  `VITRIOL_TEST_CACHE_RAM`, `VITRIOL_TEST_CACHE_IDLE`,
  `VITRIOL_TEST_CTX`, `VITRIOL_TEST_SLOT_CTX`.

### Representative matrix (production-shaped `ctx=368640`,
`slot_ctx=184320`, `vram_cells=196608`, `cache_ram=4096`, cache-idle on)

GPU1 (uncapped), files `/scratch/test-prefill-quantum-prod-gpu1.txt` and
`/scratch/test-prefill-quantum-prod-gpu1-pass.txt`:

| value | run A decode / prefill t/s | run A parity | run B (0/32/64) decode / prefill | run B parity |
|---:|---|---|---|---|
| 0 | 4.04 / 357.33 | OK `f4b...` | 3.97 / 351.74 | OK `f4b...` |
| 32 | 6.56 / 261.37 | OK `f4b...` | 6.46 / 257.91 | **DIFF `8587...`** |
| 64 | 4.13 / 244.31 | OK `f4b...` | 4.42 / 263.64 | OK `f4b...` |
| 128 | 3.48 / 294.74 | DIFF `daf1...` | not rerun | — |

GPU0 (`sm_cap=0.65`), file `/scratch/test-prefill-quantum-prod-gpu0.txt`:

| value | decode / prefill t/s | parity |
|---:|---|---|
| 0 | 3.15 / 276.75 | OK `f4b...` |
| 32 | 4.87 / 204.61 | OK `f4b...` |
| 64 | 3.28 / 202.99 | OK `f4b...` |
| 128 | 2.80 / 236.68 | OK `f4b...` |

Conclusion:

- `32` gives the largest consistent decode recovery (~+55–63% decode vs 0)
  and ~26–28% prefill loss, but its **8-token prefill continuation parity is
  not stable on GPU1** (`f4b...` in run A, `8587...` in run B; first token
  stays `" Paris"` and the difference is the same kernel-path sensitivity
  isolated in Stage 1B). On GPU0 all four parity checks matched.
- `64` gives no meaningful decode gain over 0 and ~27–31% prefill loss; `128`
  regressed decode and had a prefill hash difference on GPU1.
- Per plan's strict gate (replicate ≥20% decode gain, ≤35% prefill loss,
  parity exact), **no live profile activation was applied**; engine default
  remains `0`, both live `/runtime` report `prefill_chunk_when_decode:0`. The
  config knob is ready for an explicit operator opt-in (candidate: 32 on GPU0
  only after deciding whether the continuation-path sensitivity is
  acceptable; 64/128 rejected).

## Stage 3 — Tunables matrix

Added `scripts/test-tunables-matrix.sh`; result
`/scratch/test-tunables-matrix-result.json`; output
`/scratch/test-tunables-matrix-output.txt` (GPU1, production-shaped cache
flags, 4k-token prompt, 5 arms; `VITRIOL_TEST_DEVICE=1`).

| arm | fresh prompt t/s | fresh decode t/s | restore cache_n / prompt_n | prompt-cache counters |
|---|---:|---:|---|---|
| ubatch_128_4096 | 372.25 | 34.05 | 128 / 4684 | all 0 |
| ubatch_256_4096 | 425.95 | 33.42 | 256 / 4556 | all 0 |
| ubatch_512_4096 | 421.61 | 32.84 | 512 / 4300 | all 0 |
| cache_ram_256_2048 | 417.09 | 32.16 | 256 / 4556 | all 0 |
| cache_ram_256_6144 | 413.47 | 29.96 | 256 / 4556 | all 0 |

- `ubatch=256` (current) is a good compromise: 128 is similar/near, 512 is
  slightly lower decode; no change recommended. `cache_ram` 2048/4096/6144
  showed no consistent gain in this test (restore arm only covered ~one
  ubatch in this multi-deep-state sequence; cached restore metrics were 0);
  keep `cache_ram=4096` (live host `MemAvailable` was 21 GiB with both engines
  loaded after restart). No live profile change.
- Tunables script guard/filter fixed for benign abort warning.

## Stage 4 — Multi-sequence banded decode decision

- `scripts/test-decode-profile.sh` confirmed `ubatch_n_seqs_unq=[1]` only
  across the measured profile; `llm_arch_requires_per_seq_ubatch` remains the
  current behavior, and two decode rows are still split per sequence.
- The conditional gate in the plan required profiling evidence that 3+
  sessions or same-card decode/prefill contention is frequent enough to
  justify the high-risk graph/kernel change. We have no live telemetry
  showing 3+ concurrent sessions; router decode-isolation already keeps one
  session per card when capacity allows. **Deferred**; trigger to revisit:
  sustained ≥3 active sessions or >25% of requests observed contended on one
  card. Existing `scripts/test-banded-multiseq.sh` remains the fallback and
  no engine default was changed.

## Stage 5 — Opt-in bounded local wait

Implemented (`ed64df8`):

- `normalizeLocalWaitMs()` in `caduceus-overflow-lib.mjs` validates integer
  `0..5000` (default `0`); invalid config rejects at startup.
- `DEFAULT_CONFIG.local_wait_ms=0`; example config and docs updated
  (`docs/CADUCEUS_OVERFLOW.md`, `docs/CONFIG_REFERENCE.md`); `/overflow/status`
  exposes `local_wait_ms`; default config has no wait.
- Proxy polls `/route/preview` with bounded 1–50 ms steps up to
  `local_wait_ms` when initial preview is `overflow/all_slots_busy` and
  privacy is not `local-only`; routes local if a slot/affinity appears,
  otherwise runs the existing overflow path. Checks `res.destroyed` /
  `res.writableEnded` to stop on client abort. `local-only` bypasses wait and
  never calls cloud; header stripping unchanged.
- Router `preview_route` now adds read-only `busy_slots` alongside
  `free_slots`/`total_slots`; no state mutation; Python router tests 63 pass.
- Overflow tests: 48 passed (lib + proxy), including new
  `test_local_wait_disabled_by_default_behavior_unchanged`,
  `test_local_first_waits_for_free_local_slot_when_configured`,
  `test_local_wait_timeout_spills_to_cloud`,
  `test_local_only_with_local_wait_never_spills`,
  `test_local_wait_bounds_and_abort`, and
  `test_route_preview_additive_fields_no_mutation`.
- Live router/overflow user units restarted; `/route/preview` returns
  `busy_slots:0` and `/overflow/status` reports `local_wait_ms:0`, all
  services active.

## Stage 6 — Speculative ngram spike

Added and ran `scripts/test-speculative-spike.sh` (scratch GPU1, no downloads,
no profile edits); result `/scratch/test-speculative-spike-result.json`;
output `/scratch/test-speculative-spike-output.txt`.

| arm | sha256[:16] | prompt t/s | decode t/s | parity |
|---|---|---:|---:|---|
| baseline | `1faaeb77507543b0` | 419.25 | 33.61 | OK |
| ngram_simple (`--spec-type ngram-simple`) | `19f8097da526c5e0` | 416.69 | 36.29 (+8%) | **DIFF** |
| ngram_mod (`--spec-type ngram-mod`) | `6d10fbbd55f09cfd` | 417.26 | 30.41 (−10%) | **DIFF** |

Rejected: both ngram arms changed greedy output on the parity prompt, and
ngram_mod regressed decode. `[spec]` defaults remain `type=""`,
`draft_n_max=0`, `draft_model=""` (live `spec=none:0`); no compatible local
drafter exists and none was downloaded.

## Final verification / live state

- `scripts/verify-engine-cpu.sh`: **13/13 PASS** after `VITRIOL_PERF_TRACE`
  changes; CUDA `llama-server` rebuilt and production engines restarted with
  the new binary.
- `scripts/verify-fast.sh --no-engine`: **PASS** — 74 Python tests (including
  63 router + 5 launcher config), static check PASS, TUI 119 tests,
  warnings/clippy 0/0, router quality 16 observed / 0 new.
- `officina/scripts` overflow Vitest: **48 passed**; live services:
  - `vitriol-server.service` / `vitriol-server-gpu0.service` active;
  - `/runtime` both `ok:true`, `cache_ram_mib:4096`,
    `prefill_chunk_when_decode:0`, `perf_trace:false`; GPU0 SM cap 0.65
    applied (18/28 SMs); host `MemAvailable` 21 GiB with both engines loaded;
  - GPU1/GPU0 memory ~10.6 GiB used; temperatures settled (after restart
    ~64 °C GPU1 / ~46 °C GPU0);
  - `vitriol-router`, `vitriol-caduceus-overflow`, `vitriol-caduceus`,
    `vitriol-caduceus-router`, `civilis-gateway` active;
  - `/route/preview` and `/overflow/status` new fields verified live.
- Live production config was not changed beyond the earlier idle-slot
  activation (`cache_idle_slots=on`, `cache_ram=4096`); all new features are
  default-off/opt-in. Backups preserved; no checkpoints/logs/backups deleted.

## Deferred / next triggers

- **120k/160k profile depths**: rerun when GPU1 is cool/idle (first attempt
  stopped at 92 °C); `VITRIOL_PROFILE_DEPTHS="120000 160000"` supported.
- **Stage 4 packed multi-seq banded decode**: revisit only on ≥3 concurrent
  sessions or sustained same-card contention (>25% requests); existing
  per-seq fallback stays.
- **Quantum opt-in**: candidate `32` on GPU0 only, pending operator decision
  on the kernel-path continuation sensitivity; engine/profile default stays 0.
- **Thermal-aware routing / dynamic idle SM unlock / cloud provider expansion
  / TUI gauges**: remain deferred as in the plan.
