# PLAN — Speculative logprobs, clean quantum gate, and opt-in activation (2026-12-26 19:07)

Status: **EXECUTED / REPORTED (2026-12-26 20:30 CET)** — engine commit
`4e78945`; report:
`.opencode/plans/2026-12-26-2030-spec-logprobs-activation-report.md`.
Outcome: speculative accepted-token probabilities fixed (pre/post sampling);
`test-speculative-logprobs` PASS; clean quantum 0/32 PASS both cards; GPU1
quantum 32 activated; GPU0 ngram-simple trial activated after GPU0 spike PASS
(near_tie, +6.9%); GPU1 ngram-simple still rejected (parity delta .7736);
ngram_mod rejected (repeat mismatch/slower). Implementation note: post-sampling
greedy distributions collapse to 1 nonzero candidate by sampler design, so the
post-sampling test asserts non-empty top list + chosen match (pre-sampling
asserts length 5); replay-specific log line was not emitted at default
verbosity, partial acceptance was exercised (33/50 accepted).

Follow-up to: `.opencode/plans/2026-12-26-1815-tolerance-gate-report.md`.
Operator confirmed scope on 2026-12-26 19:07 CEST:
`PIPELINE: PLAN CONFIRMED`.

## Goal

1. Fix target probability emission for speculative accepted tokens so
   `ngram-simple` can be evaluated and, if it passes parity/semantic/gain
   gates, trial it on GPU0.
2. Produce clean calibrated quantum gate artifacts (`0` vs `32`) on both cards.
3. Activate `prefill_chunk_when_decode = 32` on GPU1 after the clean gate passes
   (GPU0 already runs 32).
4. Restore production healthy, verify all services, write report, commit per
   stage, preserve all backups.

Out of scope now: cloud provider credentials (operator secret entry),
120k/160k profile depths (separate cool window), multi-seq banded decode
(evidence first).

## Invariants

- **I1 — No placeholder speculative probabilities.**
  Every speculative emitted token with `n_probs > 0` must carry target model
  probability data, not `prob = 1.0` / empty top list. For every response step,
  `completion_probabilities[i].top_logprobs` (pre-sampling) or `.top_probs`
  (post-sampling) must be non-empty, and chosen token id/logprob/prob must
  match that step's target distribution.
  Pinned by: `scripts/test-speculative-logprobs.sh`
  (`test_speculative_logprobs_complete_topk`,
  `test_speculative_logprobs_pre_post_sampling`) and
  `scripts/test_parity_metrics.py`.
- **I2 — Accepted position mapping is correct across draft lengths and replay.**
  Accepted token `ids[k]` maps to target verification batch index
  `spec_i_batch[k]` (adjusted by sub-batch offset) for every accepted draft
  token and the final target token; partial accept/rollback/replay still emits
  complete, position-correct traces.
  Pinned by: `scripts/test-speculative-logprobs.sh`
  (`test_speculative_logprobs_partial_rollback`,
  `test_speculative_logprobs_repeat_exact`), plus log assertion no
  `missing top_logprobs`.
- **I3 — Normal path and `n_probs=0` unchanged.**
  Non-speculative generation keeps using `populate_token_probs`; when
  `n_probs == 0` no extra probability computation/candidate copies occur; engine
  CPU tests and fast suite remain green.
  Pinned by: `scripts/verify-engine-cpu.sh`, `scripts/verify-fast.sh --no-engine`.
- **I4 — Speculative spike acceptance bar unchanged and fail-closed.**
  `scripts/test-speculative-spike.sh` must require complete traces for all
  arms, strict same-path repeat equality, tolerance + semantic `quick brown fox`,
  and `ngram_simple` decode gain ≥ 1.05 vs baseline. `ngram_mod` and any
  incomplete trace reject. If `ngram_simple` fails parity/gain, leave
  `[spec] type =` empty and report negative result.
  Pinned by: `scripts/test-speculative-spike.sh`.
- **I5 — Clean quantum gate passes at calibrated thresholds.**
  Quantum `0` vs `32` on GPU1 and GPU0 (`SM_CAP=0.65` for GPU0),
  production-shape env, `VITRIOL_QUANTUM_REPEAT=2`; deterministic same-path
  repeat exact; concurrent traces exact/near_tie (`max_margin=0.25`,
  `max_logprob_delta=0.60`, `min_overlap=3`) + semantic `Paris`; means show
  ≥20% decode gain and ≤35% prefill loss for 32; saved per-card result JSON.
  Pinned by: `scripts/test-prefill-quantum.sh` (per-card result files) and
  `docs/CONFIG_REFERENCE.md` threshold note.
- **I6 — Live opt-in discipline and rollback.**
  Each live config change is preceded by a SHA256 backup under
  `/scratch/vitriol-preserve-*`; restart in idle window; verify
  `/runtime`, engine env, `VITRIOL-FINGERPRINT`, `/health`,
  `/router/status`, overflow `/overflow/status`; GPU1 quantum set only after
  clean gate; ngram-simple set only on GPU0 after spike PASS; no engine default
  changes, no silent default changes.
  Pinned by: live verification steps in report plus rollback file path.
- **I7 — Preservation.** No deletes of backups, profiles, units, state files,
  checkpoints, logs, reports, or notes. Scratch server cleanup only for
  process/temp dirs created by the gate scripts.

## Implementation plan

### Stage 0 — Backup, baseline, task tracker
- Create backup `/scratch/vitriol-preserve-<ts>-spec-logprobs-optin` containing
  current engine binary, GPU1/GPU0 configs, active profile, router.toml,
  caduceus-overflow.json, service units, and SHA256SUMS (mode 700).
- Record baseline `scripts/verify-fast.sh --no-engine` and
  `scripts/verify-engine-cpu.sh`.
- Preserve existing untracked notes; never delete.

### Stage 1 — Engine speculative probability emission
Files: `engine/tools/server/server-context.cpp`,
`engine/common/sampling.h`, `engine/common/sampling.cpp`.
- Preserve verification batch indices for accepted ids before clearing
  `slot.spec_i_batch`; adjust by current sub-batch `off` when calling
  `get_token_probabilities(ctx_tgt, idx, n_probs)`.
- Add `populate_token_probs_at_idx(...)` helper (or parameterized existing
  helper) to fill `completion_token_output` for accepted tokens:
  - pre-sampling (`post_sampling_probs=false`): raw target top-k + chosen
    probability from `get_token_probabilities` at each accepted position.
  - post-sampling (`post_sampling_probs=true`): capture candidate snapshot
    (top `n_probs` ids/probs + chosen prob) inside
    `common_sampler_sample_and_accept_n` and synth verifier before accepting
    each token; pass snapshot out to emission loop. Additive optional output
    keeps existing callers unchanged.
- Keep `n_probs == 0` path untouched; handle `ids.size()` including final
  target token; stop mid-emission safely; no placeholder 1.0 in emitted probs.
- Add `scripts/test-speculative-logprobs.sh`:
  - starts scratch server with `--spec-type ngram-simple` on GPU1, dev port,
    `--ctx-checkpoints 1` to exercise replay/partial rollback;
  - deterministic repetitive prompt with `n_probs=5`, temperature 0,
    `stream=false`, two repeats;
  - asserts server log/metrics shows `n_draft_accepted > 0`;
  - asserts every `completion_probabilities` step has top-k length 5, chosen
    token in top list, chosen logprob/prob finite and matching top entry;
  - runs both pre-sampling and `post_sampling_probs=true` requests; validates
    both native and OpenAI response shape via `parity_metrics.extract_trace`;
  - rejects missing/empty top lists fail-closed, checks repeat exact; writes
    result JSON and cleans its scratch process/dir.
- Update `scripts/test-parity-metrics.py` only if new parser edge coverage is
  needed (post-sampling top_probs shape/trace completeness).
- Build incremental `cmake --build engine/build --target llama-server -j 8`
  (no `/tmp` build trees), run `scripts/verify-engine-cpu.sh` (13/13) and
  `scripts/verify-fast.sh --no-engine` (81+ tests).
- Run `scripts/test-speculative-logprobs.sh` and updated
  `scripts/test-speculative-spike.sh` on GPU1 + GPU0 (`SM_CAP=0.65` inherited);
  record pass/fail and all outputs in report.

### Stage 2 — Clean idle-window gates
- Stop production engine + autosave units one at a time (polkit single-unit
  commands), verify no GPU compute apps/scratch servers.
- Update `scripts/test-prefill-quantum.sh` only if needed to write per-card
  result path (e.g. `VITRIOL_QUANTUM_OUT`); run on GPU1 and GPU0:
  `VITRIOL_TEST_DEVICE=1|0 VITRIOL_TEST_SM_CAP=0.65(for GPU0)
  VITRIOL_QUANTUM_REPEAT=2 VITRIOL_TEST_CTX=368640
  VITRIOL_TEST_SLOT_CTX=184320 VITRIOL_TEST_VRAM_CELLS=196608
  VITRIOL_TEST_CACHE_RAM=4096 VITRIOL_TEST_CACHE_IDLE=on
  scripts/test-prefill-quantum.sh 0 32`
  (production-shape env; save distinct outputs; expect clean `PASS` at
  calibrated thresholds).
- Run `scripts/test-speculative-spike.sh` with fixed binary on GPU1 and GPU0
  with SM cap where applicable; add `VITRIOL_TEST_SM_CAP`/device support only
  if script lacks it; require compile-time trace completeness, repeat exact,
  tolerance + semantic, gain bar.
- Check thermal before/after; if GPU1 > 80°C idle/after run, stop and report
  safety; no 120k/160k depth run.
- Restart production services in idle window with existing configs first if
  gates need separate activation stage; verify health.

### Stage 3 — Conditional opt-in activation
- **GPU1 quantum 32 (only if Stage 2 clean quantum PASS):**
  - Locate effective config load order (global `~/.vitriol/config` + active
    profile `~/.vitriol/profiles/kintsugi-inkling2-mini/config`); add
    `server.prefill_chunk_when_decode = 32` in the effective GPU1 config file(s),
    keeping GPU0 already 32 and profile alias `Lapis Occultus`.
  - Backup before edit; restart `vitriol-server.service` in idle window; verify
    `/runtime.prefill_chunk_when_decode=32`, env
    `VITRIOL_PREFILL_CHUNK_WHEN_DECODE=32`, fingerprint `pq=32`, `/health`,
    router `/router/status`, overflow status, no error logs.
  - Rollback documented: restore backup file and restart GPU1 unit.
- **ngram-simple on GPU0 (only if Stage 2 spike PASS):**
  - Backup `/home/randozart/vitriol-gpu0/.vitriol/config`; set `[spec] type =
    ngram-simple` (leave `draft_n_max = 0`, `[lookup] tokens = 0` unless gate
    requires otherwise); keep GPU1 `[spec] type =` empty.
  - Restart GPU0 unit in idle window; verify `/runtime` and fingerprint show
    ngram-simple, health/smoke local request, no errors; rollback restore file.
  - If gate fails: make no config change; report fail-closed with trace/parity
    evidence.

### Stage 4 — Restore, final verification, report, commit
- Restart any stopped production units one at a time; ensure both engines,
  autosave, router, overflow, Caduceus user services active; check `/health`,
  `/runtime` for both cards (GPU1 32, GPU0 32, cache_ram 4096, perf_trace false),
  `/router/status` 2 slots each, `/overflow/status` ok; check memory/temps/logs.
- Run final `scripts/verify-fast.sh --no-engine` and engine CPU tests; preserve
  logs/outputs under `/scratch` and report under `.opencode/plans/`.
- Update plan status and write `.opencode/plans/2026-12-26-<HHMM>-spec-logprobs-activation-report.md`
  with exact commands, numbers, commits, backups, rollback.
- Commit engine/test/config-script changes per stage (no live configs committed
  to repo); update task list; output `GRIND: DONE` (or `GRIND: BLOCKED:
  <reason>` if a hard blocker occurs).
