# REPORT — Speculative logprobs fixed; clean quantum gate; GPU1 quantum32 + GPU0 ngram-simple trial

Date: 2026-12-26 20:30 CET. Plan:
`.opencode/plans/2026-12-26-1907-spec-logprobs-and-optin-plan.md` (commit
`995ac02`). Mode: PIPELINE → PLAN CONFIRMED → GRIND. Outcome:
- Engine accepted-token logprob placeholder removed; `test-speculative-logprobs` PASS.
- Clean quantum gates `0` vs `32` PASS on GPU1 and GPU0.
- GPU1 quantum 32 activated (both live configs) and GPU0 already at 32.
- `ngram-simple` gate: **GPU1 rejected (parity logprob delta 0.7736 > 0.60),
  GPU0 PASS (near_tie, delta 0.5047, gain +6.9%)**; **GPU0 only** ngram-simple
  live trial activated. GPU1 remains `spec=none:0`; `ngram_mod` rejected.
- Engine commit `4e78945`; production restored/verified.

## Backups (preservation; nothing deleted)

- `/scratch/vitriol-preserve-20261226-190745-spec-logprobs-optin` — engine
  binary, GPU1/GPU0 configs, active profile, router.toml, overflow config,
  units, SHA256SUMS (mode 700).
- `/scratch/vitriol-preserve-20261226-202404-quantum32-ngram` — pre-activation
  GPU1 config/profile, GPU0 config, units, SHA256SUMS (mode 700).

## Stage 1 — Engine speculative probability emission

Files changed (`4e78945`):
- `engine/common/sampling.h`, `engine/common/sampling.cpp`: added
  `common_sampler_probs_snapshot` (top entries + chosen probability) and
  `common_sampler_capture_probs`; `common_sampler_sample_and_accept_n` now
  optionally records one snapshot per sampled verification position before
  acceptance.
- `engine/tools/server/server-context.cpp`:
  - `server_sample_and_accept_synth` also records snapshots for synthetic
    verification paths.
  - speculative branch copies `slot.spec_i_batch` before clearing, captures
    post-sampling snapshots when requested, and populates
    `completion_token_output` for every accepted token and final target token:
    - pre-sampling (`post_sampling_probs=false`): target top-k via
      `get_token_probabilities(ctx_tgt, idx - off, n_probs)` + chosen probability;
    - post-sampling (`post_sampling_probs=true`): snapshot entries + chosen prob.
  - removed `result.prob = 1.0f // set later` and `// TODO: set result.probs`
    for spec emission; `n_probs == 0` keeps prior lightweight path.
- New `scripts/test-speculative-logprobs.sh`; updated
  `scripts/test-speculative-spike.sh` to evaluate negative-control arms
  individually (baseline still hard-fails; ngram_simple gate failure fails).
- Build: `cmake --build engine/build --target llama-server -j 8` succeeded
  (existing warnings only). `scripts/verify-engine-cpu.sh` 13/13 PASS.
  `scripts/verify-fast.sh --no-engine`: 81 Python tests OK, static PASS,
  TUI 119 passed, 0 new warnings/clippy/router diagnostics.

### `test-speculative-logprobs.sh` — PASS

Log `/scratch/builds/dream-engine-logs/test-speculative-logprobs-859084.log`;
result `/scratch/test-speculative-logprobs-result.json`.
- ngram-simple server, `--ctx-checkpoints 1`, GPU1; draft acceptance observed:
  **33 accepted / 50 generated (0.66000)** per request.
- 48 steps per request; pre-sampling all 48 steps had `top_logprobs` length 5;
  chosen logprob equals chosen entry logprob; post-sampling all 48 steps had
  non-empty `top_probs` (greedy post-sampling collapses to 1 nonzero candidate,
  consistent with normal `populate_token_probs` filtering), chosen prob matches
  entry; both pre and post same-path repeats exact (`pre_sha == post_sha
  a464b33c9f77c3ff`); semantic `quick brown fox` true.
- No `spec token prob index missing` / `spec post-sampling snapshot missing`
  logs; no engine errors.
- Note: test ran with checkpoints enabled for positional rollback; log at
  default verbosity did not show a `restore checkpoint` line. No missing trace
  occurred on the accepted/partial draft path.

### `test-speculative-spike.sh` with fixed engine

**GPU1 (uncapped)** — `/scratch/test-speculative-spike-logprobs-gpu1-v2.txt`,
result `...-result-gpu1.json`:
- baseline 33.3 t/s; ngram_simple 35.64 t/s (+7.0%), complete trace, repeat
  exact, semantic true, **REJECT parity**: `logprob_delta_too_high` first_diff
  49, max_logprob_delta **0.773613** (>0.60).
- ngram_mod 30.51 t/s, complete trace, **REJECT repeat mismatch** (top list
  ordering differed at step 3) and slower.
- GPU1 ngram not activated.

**GPU0 (`VITRIOL_TEST_DEVICE=0`, `VITRIOL_GPU_SM_CAP=0.65`)** —
`/scratch/test-speculative-spike-logprobs-gpu0.txt`, result
`...-result-gpu0.json`:
- baseline 28.28 t/s; ngram_simple **30.24 t/s (+6.9%)**, repeat exact,
  semantic true, **near_tie** first_diff 49 (`base_chosen 152651`,
  `cand_chosen 149935`, overlap 3, margins .000959/.023766, max delta
  .504692 ≤ .60) → PASS.
- ngram_mod 26.91 t/s, repeat mismatch, rejected.
- Gate PASS on target GPU0.

## Stage 2 — Clean calibrated quantum gate (idle window)

Command shape: `VITRIOL_QUANTUM_REPEAT=2`, `VITRIOL_TEST_PORT=8386`,
`VITRIOL_TEST_CTX=368640`, `VITRIOL_TEST_SLOT_CTX=184320`,
`VITRIOL_TEST_VRAM_CELLS=196608`, `VITRIOL_TEST_CACHE_RAM=4096`,
`VITRIOL_TEST_CACHE_IDLE=on`, values `0 32`; GPU0 additionally
`VITRIOL_TEST_DEVICE=0`, `VITRIOL_TEST_SM_CAP=0.65`.

### GPU1 — `/scratch/test-prefill-quantum-clean-gpu1.txt`, result `...-gpu1-clean.json`

- value 0: decode 4.11/4.05 → **mean 4.08 t/s**; prefill 364.45/360.40 →
  **mean 362.42 t/s**; deterministic repeat OK; parity decode exact/exact,
  prefill exact/near_tie; semantic true.
- value 32: decode 6.63/6.06 → **mean 6.34 t/s (+55.4%)**; prefill
  268.23/248.53 → **mean 258.38 t/s (−28.7%)**; repeat OK; parity decode
  exact/exact, prefill near_tie/near_tie (delta .507/.538, overlaps 5);
  semantic true.
- `PASS: test-prefill-quantum tolerance ...`; exit 0.

### GPU0 (`smcap=0.65`) — `/scratch/test-prefill-quantum-clean-gpu0.txt`, result `...-gpu0-clean.json`

- value 0: decode 3.16/3.15 → **mean 3.16 t/s**; prefill 278.54/277.51 →
  **mean 278.02 t/s**; parity exact/exact both reps; semantic true.
- value 32: decode 5.05/4.77 → **mean 4.91 t/s (+55.4%)**; prefill
  207.39/203.93 → **mean 205.66 t/s (−26.0%)**; parity exact/exact both reps;
  semantic true.
- `PASS: test-prefill-quantum tolerance ...`; exit 0.
- Thermal: GPU1 peaked ~79.5 °C during its run then cooled; GPU0 end ~58 °C;
  GPU1 ~50 °C after; no 120k/160k depth run.

## Stage 3 — Live opt-in activation

- GPU1 configs updated (`~/.vitriol/config` and active
  `~/.vitriol/profiles/kintsugi-inkling2-mini/config`):
  `[server] prefill_chunk_when_decode = 32`. Profile updated to keep snapshot
  consistent with live config.
- GPU0 config: `[spec] type = ngram-simple` (draft_n_max 0, lookup tokens 0;
  `prefill_chunk_when_decode = 32`, `sm_cap = 0.65` retained).
- Production units started in idle window: both healthy.

Verification:
- `/runtime`: 8281 and 8280 both `ok:true`, `cache_ram_mib:4096`,
  `prefill_chunk_when_decode:32`, `perf_trace:false`, no failed checks.
- process env: GPU1 PID 981669 `VITRIOL_PREFILL_CHUNK_WHEN_DECODE=32`,
  `HOME=/home/randozart`; GPU0 PID 982276 `VITRIOL_PREFILL_CHUNK_WHEN_DECODE=32`,
  `VITRIOL_GPU_SM_CAP=0.65`, `HOME=/home/randozart/vitriol-gpu0`.
- GPU1 argv has no `--spec-type`; GPU0 argv includes `--spec-type ngram-simple`.
- fingerprints:
  - GPU1: `... spec=none:0 ... cram=4096 cmax=16 pq=32`.
  - GPU0: `... spec=ngram-simple:0 ... smcap=0.65 ... pq=32`.
- live smoke:
  - GPU0 932-token repetitive prompt, 32 generated tokens, all 32 steps
    `top_logprobs` length 5, semantic `quick brown fox` true, predicted 34.06
    t/s; log `draft acceptance = 0.68000 (17 accepted / 25 generated)`.
  - GPU1 `The capital of France is` → `' Paris.\n\nThe'`, trace complete.
  - no error/placeholder log lines.
- services: `vitriol-server`, `vitriol-server-gpu0`, both autosave units
  active; user `vitriol-router`, `vitriol-caduceus-overflow`, `vitriol-caduceus`,
  `vitriol-caduceus-router`, `civilis-gateway` active.
- router `/router/status`: gpu1/gpu0 up, 2 slots each; overflow `/overflow/status`
  ok, `local_wait_ms:0`; host available ~21 GiB; GPU temps ~56/60 °C after smoke.

Rollback:
- GPU1 quantum 32: restore `gpu1-config` and `gpu1-profile` from
  `/scratch/vitriol-preserve-20261226-202404-quantum32-ngram`, restart
  `vitriol-server.service` in idle window, verify `/runtime` pq=0.
- GPU0 ngram + (current pq32) rollback: restore `gpu0-config` from same backup,
  restart `vitriol-server-gpu0.service` in idle window, verify fingerprint
  `spec=none:0`.
- Engine binary rollback: restore `/scratch/vitriol-preserve-20261226-190745-spec-logprobs-optin/vitriol-server`
  (pre-change binary) and restart both units in idle window if needed.
- No engine defaults changed; no deletions; cloud keys/deep depths/multi-seq
  remain out of scope.

## Invariants status

- I1: satisfied (test-speculative-logprobs PASS; live GPU0 smoke all top-5).
- I2: satisfied on accepted/partial draft paths; default log level did not
  emit restore-checkpoint lines, so replay-specific log assertion was not
  directly visible; complete traces preserved under partial acceptance.
- I3: satisfied (`n_probs=0` path unchanged; engine CPU 13/13; verify-fast PASS).
- I4: satisfied with per-card gate result: GPU0 ngram_simple PASS, GPU1
  ngram_simple REJECT parity, ngram_mod REJECT repeat/speed; only GPU0 got
  opt-in trial.
- I5: satisfied (clean quantum both cards PASS at calibrated thresholds).
- I6: satisfied (backups, runtime/env/fingerprint/health/router verification,
  rollback paths documented).
- I7: satisfied (no deletions; backups/logs/results preserved under /scratch).
