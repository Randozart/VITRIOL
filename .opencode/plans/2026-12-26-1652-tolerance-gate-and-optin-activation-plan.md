# PLAN — Numeric-tolerance gate + opt-in activation trial (quantum GPU0, ngram-simple)

Date: 2026-12-26 16:52 CET. Mode: PLAN (Markdown only; no code/config/live
state changed by this plan).
Status: **EXECUTED / REPORTED (2026-12-26 18:15 CET)** — tolerance gate
implemented and calibrated; 32 passed on both cards and was activated on GPU0
only; ngram-simple rejected fail-closed due missing draft-token logprobs;
no engine defaults changed. Report:
`.opencode/plans/2026-12-26-1815-tolerance-gate-report.md`.
Calibration note: tolerance defaults became `max_margin=0.25`,
`max_logprob_delta=0.60` (initial provisional values .10/.50 failed valid
near-tie paths; rationale and data in report).
Follow-up to:
`.opencode/plans/2026-12-26-1518-further-optimization-plan.md` and report
`.opencode/plans/2026-12-26-1645-further-optimization-report.md`.
Baseline commit at plan time: `7ac17a7`.

## 0. Goal / operator direction

“Output parity diff does not need to be a problem. It's a stochastic system
after all.” — adopt a **correctness-preserving tolerance gate** instead of
cross-config exact-content hashes, then use it to revisit the two candidates
that were only blocked by exact-hash parity:

1. Enable **`prefill_chunk_when_decode = 32` on GPU0 only** after a
   representative tolerance/performance re-gate; keep GPU1 at `0` and engine
   default `0`.
2. Re-evaluate **`ngram-simple` speculative decoding** with a tolerance and
   semantic quality gate; only if it beats baseline decode without quality
   regression, trial it via an opt-in profile change with rollback.
3. Keep the strict invariants that actually catch bugs: no errors/OOM/asserts,
   same-config repeatability, cache/state restore counts and clobber guards,
   privacy/local-only, and semantic/canary checks. Do not weaken those.

Explicitly still deferred: packed multi-sequence banded decode (no evidence
of frequent 3+ sessions), 120k/160k profile depths until a cool window,
thermal-aware routing, dynamic SM unlock, cloud provider expansion, TUI
gauges.

## 1. Verified findings that drive this plan

- **Same-config determinism holds.** In the 2026-12-26 report, fresh default
  ubatch256 repeated three times (`repeats`, no-trace) with identical sha
  `8587b043...`; warm restore repeated (with/without perf trace) at
  `f4b156b8...`; all alternative prefill paths (ubatch32, banded off,
  batch-invariant) produced `f4b156b8...`. The divergence is
  path-dependent numeric arithmetic, not random RNG.
- **Current gates use strict full-content hashes**, which caused two blocks:
  - `scripts/test-prefill-quantum.sh` compares full 8-token prefill content
    hashes across quantum values. GPU1 value 32 gave `f4b...` in one run and
    `8587...` in another (both start `" Paris"`; later continuation flips);
    GPU0 values 0/32/64/128 all matched; GPU1 128 differed (`daf1...`).
  - `scripts/test-speculative-spike.sh` rejected `ngram_simple` despite +8%
    decode (33.61→36.29 t/s) solely on full-content hash (`19f8...` vs
    baseline `1faa...`); `ngram_mod` also regressed decode (30.41 t/s).
- **Warm restore is not the outlier.** `scripts/test-prompt-parity.sh`
  already contains a classification branch: warm restore matches alternative
  fresh paths (ubatch32/banded-off/batch-invariant) while fresh default
  differs; the report records this as kernel-arithmetic path difference.
- **Logprob/top-k data is available from the engine.** Server supports
  `n_probs` on `/completion` (and `logprobs`/`top_logprobs` on the
  OpenAI-compatible path); `completion_probabilities` contains per-token
  `top_logprobs`/`prob` (see `engine/tools/server/README.md:582-660`,
  `server-task.cpp:306,368,385-441`, `server-context.cpp:2591-2640`). This
  enables a tolerance classifier based on top-k distributions/margins rather
  than exact strings. We still need to verify the exact response shape for
  `temperature=0, n_probs=5, post_sampling_probs=false` in implementation and
  record it.
- **Quantum profile support already exists.** `scripts/vitriol` parses
  `[server] prefill_chunk_when_decode` (0..65536), exports
  `VITRIOL_PREFILL_CHUNK_WHEN_DECODE` only when non-zero, fingerprints
  `pq=N`, and rejects invalid values (`6781dac`). GPU0 live config is
  isolated at `/home/randozart/vitriol-gpu0/.vitriol/config`; GPU1 is
  `~/.vitriol/config`. Current live values remain 0.
- **Speculative config path exists.** `[spec] type =` is parsed and passed as
  `--spec-type` (`scripts/vitriol:3184-3193`); live profiles have `type=`,
  `draft_n_max=0`, `draft_model=`, lookup tokens 0. The spike ran direct
  scratch `--spec-type ngram-simple` and `--spec-type ngram-mod` without
  model downloads. The launcher's `[lookup] tokens > 0` appends
  `ngram-simple` itself, so an ngram trial must use `[spec] type =
  ngram-simple` with `lookup.tokens = 0` (or explicit size settings) to avoid
  duplicate `--spec-type` entries.
- **Idle-slot gate currently asserts exact content parity** in
  `scripts/test-idle-slot-offload.sh` (fresh reference vs cached); it also
  has strict counts/clobber/error checks. Plan keeps the latter strict and
  upgrades only the cross-path content comparison.

## 2. Design

### 2.1 Two-layer gate semantics

1. **Same-path repeatability (strict):** run the same binary/config/prompt
   twice with the same seed/temperature; require exact token content and
   matching completion logprob trace. This catches state corruption,
   uninitialized memory, cache restore damage, nondeterminism in kernels.
2. **Cross-path tolerance (classified):** compare baseline vs candidate paths
   using first divergence + top-k logprob trace from `n_probs=5`:
   - `exact`: token sequences identical → pass.
   - `near_tie`: at first differing generated token, both sides' chosen
     tokens are in the other side's top-5; top-k token overlap ≥ 3 (configurable
     constants), top-1 probability margin (`p1-p2`) on both sides ≤ 0.10, and
     the common-token probability differences are bounded (initial threshold
     logprob delta ≤ 0.5; record actual values and calibrate only with an
     explicit note). Also require **semantic predicates** to pass on both.
   - otherwise `fail` (e.g. base top-1 absent from candidate top-5, gross
     divergence, broken JSON/needle/factual check).
3. **Restore invariants (strict, not relaxed):** token counts (`cache_n`,
   `prompt_n`), pure-append/restored counters advance, no full re-prefill,
   clobber guard preserves rich `slot0.bin`, no compute/reserve/assert
   errors. Add a canary/needle prompt: both baseline and candidate must
   retrieve the planted token at depth.
4. **No silent semantic loosening:** every tolerance pass logs
   `exact` vs `near_tie` with first-divergence index, probabilities, overlap,
   margins and semantic results to the result JSON/report.

### 2.2 Shared pure helper/test module

Add `scripts/parity_metrics.py` (importable pure helper, no sockets):
- `extract_trace(response)` parses `completion_probabilities` /
  `top_logprobs` (and validates `n_probs` present; missing/empty trace is an
  error, never silently passes).
- `compare_traces(base, cand, thresholds)` returns `{status, first_diff,
  base_probs, cand_probs, overlap, margins, logprob_delta}`.
- `semantic_checks(prompt_kind, content)` for a small fixed suite:
  - factual: `"The capital of France is"` → completion contains `Paris`;
  - needle: long filler + unique code → completion contains the code;
  - structured: a simple JSON/format answer validated by `json.loads`
    (baseline must pass in the implementation run; if baseline fails, replace
    with a simpler exact-format prompt rather than weakening the test);
  - repetition: long repetitive prompt completion begins with the expected
    decisive token (`Paris` first non-space token).
- `evaluate_matrix(rows, thresholds)` returns per-arm pass/fail and overall
  classification for scripts.

Add `scripts/test_parity_metrics.py` with unit cases:
- `exact` identical traces pass;
- first-divergence near-tie with overlap/margin passes as `near_tie`;
- chosen token outside other top-k fails;
- excessive probability margin / logprob delta fails;
- missing `top_logprobs` fails closed;
- semantic check failure fails even if trace looks near-tie;
- restore-invariant fields alone cannot turn a failed semantic check into a
  pass.
Wire the new test into `scripts/verify-fast.sh`.

### 2.3 Script updates

- `scripts/test-prefill-quantum.sh`:
  - request `n_probs=5` and capture traces for both decode and prefill arms;
  - add `VITRIOL_QUANTUM_REPEAT` (default `1`; final representative gate runs
    `2`) to repeat each value in the same process/request pattern and require
    same-path exact hashes;
  - replace full-content cross-value `parity OK/DIFF` with
    `parity_metrics.compare_traces` + semantic checks; print
    EXACT/NEAR_TIE/FAIL; `--out` JSON retains raw traces and verdicts;
  - still fail on any engine error/OOM/assert; `verify-gpu.sh` remains guarded;
  - keep existing env extensions from `6781dac`.
- `scripts/test-prompt-parity.sh`:
  - use the shared classifier/semantic suite for every arm; keep repeat and
    no-trace diagnostic arms;
  - require all same-config repeats exact; print classification for cross-path
    arms; fail only on `fail` verdict or semantic failure;
  - retain the existing `fresh_*`/`warm_*` arm names for report continuity.
- `scripts/test-idle-slot-offload.sh`:
  - keep T1/T2/T3 counts, clobber, no error checks unchanged;
  - request logprob traces in T3 and the clean fresh reference; replace the
    exact string assertion with the same-path repeat check + tolerance
    classifier + factual/needle semantic checks;
  - keep test name `test_idle_slot_offload_golden_parity` and record whether
    it was exact or near_tie; never relax count/clobber assertions.
- `scripts/test-speculative-spike.sh`:
  - add `n_probs=5` traces, same-path repeats for baseline and `ngram_simple`,
    and the fixed semantic suite;
  - compare baseline vs each arm with the shared classifier/semantic checks;
  - acceptance for further trial: `ngram_simple` decode gain ≥5% on the
    repetitive gate prompt vs baseline, no `fail` verdict/semantic failure,
    no OOM/assert, repeatability exact; `ngram_mod` rejected if it remains
    slower;
  - record draft acceptance stats if present in logs (metadata only).
- Launcher config tests/docs:
  - add `scripts/test_launcher_config.py` cases for `[spec] type =
    ngram-simple` with `lookup.tokens=0`: dry-run fingerprint shows
    `spec=ngram-simple:0`, no parse rejection; maybe static argv check or
    launch dry-run output; document ngram-simple opt-in and conflict with
    `lookup.tokens>0`.

## 3. Stages and gates

### Stage 0 — Baseline/preservation

- Back up live configs/units/router/overflow/official env before any live
  edits (timestamped `/scratch/vitriol-preserve-...` + SHA256SUMS).
- Confirm `scripts/verify-fast.sh --no-engine` green and production services
  active; record current `/runtime` (both `prefill_chunk_when_decode:0`,
  `spec=none:0`), backups, HEAD.
- Gate: `verify-fast --no-engine` PASS; no state changed except backups.

### Stage 1 — Tolerance gate implementation + tests

- Implement `scripts/parity_metrics.py`, tests, and updated scratch scripts
  above; verify response/logprob shape on a short scratch request in an idle
  window (or document actual schema observed before finalizing parser).
- Run pure tests + `verify-fast --no-engine`; run one short scratch smoke to
  confirm `completion_probabilities` parser and semantic suite baseline pass.
- Gate: `test_parity_metrics` tests pass, `verify-fast` PASS, no live changes;
  commit stage.

### Stage 2 — Representative re-gate for quantum 32

- In an idle window with production stopped (after backup/guard), run
  `scripts/test-prefill-quantum.sh` at production shape:
  - GPU1 device 1 (uncapped) values `0 32 64`, `VITRIOL_QUANTUM_REPEAT=2`;
  - GPU0 device 0 `VITRIOL_TEST_SM_CAP=0.65` values `0 32 64`
    (repeat 2).
- Record decode/prefill t/s, same-path repeats, EXACT/NEAR_TIE/FAIL,
  semantic results, top-k margins, no error strings. Keep 64 as
  negative-control; 128 remains rejected from prior data unless rerun as
  additional check.
- Acceptance for opt-in: 32 replicates ≥20% decode gain at ≤35% prefill loss
  vs 0 on GPU0 and GPU1, same-path repeats exact, all semantic checks pass,
  and all cross-path verdicts exact or near_tie; engine default stays 0.
- Gate: result JSON/report; if pass, recommend GPU0-only opt-in; if fail,
  stop activation and keep default 0.

### Stage 3 — Re-evaluate ngram-simple

- Run updated `scripts/test-speculative-spike.sh` in idle window (GPU1
  first; optionally GPU0 with SM cap) with baseline, `ngram_simple`,
  `ngram_mod`, repeatability and semantic suite.
- Require ngram_simple decode gain ≥5% vs baseline on the repetitive prompt
  with all tolerance/semantic gates passing and no errors/OOM; record draft
  acceptance stats.
- Gate: result/report. If pass, recommend opt-in trial (default suggestion:
  GPU0 profile only first, with `[spec] type = ngram-simple`,
  `lookup.tokens = 0`); if fail, leave `spec.type=`/default none unchanged.

### Stage 4 — Operator opt-in live trial (only if Stage 2/3 passes and approved)

- **Quantum 32 on GPU0 only:**
  - Backup `/home/randozart/vitriol-gpu0/.vitriol/config` (plus any mirrored
    profile copy if present) to `/scratch/vitriol-preserve-<ts>-gpu0-quantum32`.
  - Edit only GPU0 live config `[server] prefill_chunk_when_decode = 32`;
    leave `~/.vitriol/config` (GPU1) at 0 and engine default 0.
  - In an idle window stop only `vitriol-server-gpu0.service`, start it,
    verify active, `/runtime.prefill_chunk_when_decode:32`, GPU0 SM cap 0.65
    still applied, engine argv/env includes `VITRIOL_PREFILL_CHUNK_WHEN_DECODE=32`,
    fingerprint `pq=32`, `/health` and router `/router/status` all slots
    visible, autosave active.
  - Observe a short representative request on GPU0 (via local router or
    direct slot with `id_slot` deterministic; avoid cloud/paid calls) and
    confirm no errors/OOM; record latency.
  - Rollback: restore backup file, restart GPU0 unit in idle window, verify
    `/runtime` 0; keep backup.
- **ngram-simple trial (only if Stage 3 passed):**
  - First stage separately from quantum (or record both fingerprints; decide
    order in confirmation gate: recommend complete quantum GPU0 observation
    before editing ngram to isolate effects).
  - Backup config; set `[spec] type = ngram-simple` in the chosen profile
    (suggested GPU0 only first), `lookup.tokens = 0`; stop/start that engine
    in idle window; verify argv `--spec-type ngram-simple`, fingerprint
    `spec=ngram-simple:0`, `/runtime`/health/slots, no errors/OOM; measure
    short deterministic request and compare to pre-trial baseline; rollback
    by restoring backup + restart.
- No live profile edits unless the corresponding Stage 2/3 gate passes and
  operator confirms; no deletion of backups/logs/checkpoints; record every
  live config edit in report with exact argv/fingerprint and timestamps.

### Stage 5 — Final verification/report

- Run `scripts/verify-fast.sh --no-engine` (including new parity metrics
  tests and launcher ngram config test), engine CPU tests if engine touched
  (expected only hooks/scripts, no engine source changes unless logprob
  response parsing requires none), overflow/router tests.
- Verify production services healthy, `/runtime` expected values, router and
  overflow health/status, host memory headroom; update report and plan status;
  commit per stage; end with report file
  `.opencode/plans/2026-12-26-<HHMM>-tolerance-gate-report.md`.

## 4. Verification matrix

| Area | Command/gate |
|---|---|
| Classifier/tests | `python3 -m unittest scripts/test_parity_metrics.py scripts/test_launcher_config.py`; `scripts/verify-fast.sh --no-engine` |
| Quantum re-gate | `scripts/test-prefill-quantum.sh` idle window, GPU1 and GPU0 `VITRIOL_TEST_SM_CAP=0.65`, `VITRIOL_QUANTUM_REPEAT=2`, values `0 32 64`; production-shape env; result JSON |
| Prompt parity | `scripts/test-prompt-parity.sh` idle window with traces/semantics; all arms exact or near_tie; report JSON |
| Idle-slot restore | `scripts/test-idle-slot-offload.sh` cache_ram 2048/4096 with updated parity classifier; strict counts/clobber/no-error checks retained |
| Speculative spike | `scripts/test-speculative-spike.sh` idle window baseline/ngram_simple/ngram_mod with repeats/traces/semantics; acceptance ≥5% decode gain + no semantic/tolerance failure |
| Launcher live config | `scripts/vitriol serve --dry-run`/HIP config parse tests; `scripts/test_launcher_config.py`; live `/runtime`, argv/env, fingerprint, `/health`, `/router/status` |
| Preservation | backup dirs + `SHA256SUMS`; no deletions; idle-window stop/restore; final live health snapshot |

## 5. Invariants

- **TG1 — Same-path repeatability remains strict:** repeated runs of the
  same binary/config/prompt/seed must match content and logprob traces
  exactly. Pinned by `test_parity_metrics_same_path_repeat_exact`,
  `scripts/test_prompt_parity.sh` repeat arms, and scratch repeat gates.
- **TG2 — Cross-path tolerance is bounded and fail-closed:** a content
  difference passes only via `exact` or `near_tie` as defined by top-k
  overlap/margin/logprob bounds plus semantic checks; missing logprob traces,
  out-of-top-k tokens, excessive deltas, or semantic failures fail. Pinned by
  `test_parity_metrics_near_tie_passes`, `test_parity_metrics_out_of_topk_fails`,
  `test_parity_metrics_margin_and_logprob_fail`,
  `test_parity_metrics_missing_trace_fails_closed`,
  `test_parity_metrics_semantic_failure_fails`.
- **TG3 — Cache/restore correctness is not weakened:** existing strict
  `cache_n`/`prompt_n`, pure-append/restored counters, no full re-prefill,
  clobber guard, error-free logs, and needle/canary checks remain required;
  tolerance applies only to cross-path content classification. Pinned by
  `test_idle_slot_offload_restore_pure_append`,
  `test_idle_slot_clobber_guard_preserves_sidecar`,
  `test_idle_slot_offload_golden_parity` plus new canary/semantic assertions.
- **TG4 — Performance bars unchanged:** quantum opt-in requires ≥20% decode
  gain at ≤35% prefill loss on repeated representative measurements;
  ngram_simple requires ≥5% decode gain on the repetitive gate prompt,
  ngram_mod remains rejected while slower; any OOM/reserve/assert/compute
  error fails. Pinned by quantum/spike scripts and result JSON assertions.
- **TG5 — No silent defaults or engine changes:** engine default
  `prefill_chunk_when_decode=0`, `spec.type=` default none,
  `local_wait_ms=0`, no global `GGML_CUDA_BATCH_INVARIANT`; tolerance changes
  are test-script policy only unless a later explicit plan changes engine
  behavior. Pinned by `test-vitriol-runtime` and
  `test_launcher_prefill_quantum_zero_no_fingerprint_delta`.
- **TG6 — Live opt-in discipline:** only after gates pass and explicit
  operator confirmation; back up configs/units with SHA256SUMS; edit only the
  intended card/profile; idle-window restart; verify `/runtime`, argv/env,
  fingerprint, `/health`, router slots, autosave; rollback documented and
  tested by restoring backup; never delete backups/checkpoints/logs. Pinned
  by `test_launcher_prefill_quantum_per_card_config`,
  `test_launcher_ngram_simple_config_dry_run`, and report/service evidence.
- **TG7 — Quality gates stay green:** `verify-fast.sh --no-engine` includes
  new parity tests and remains 74+ Python tests, static PASS, TUI 119, 0 new
  warnings/clippy/router diagnostics; overflow/router suites remain green;
  every stage committed separately.

## 6. Rollback / risks

- **Risk:** overly loose thresholds could mask a real kernel/state defect;
  mitigation: same-path strict repeat, fail-closed parser, semantic suite,
  top-k/margin logging, keep restore counters/clobber strict, never use
  `temperature>0` for correctness gates.
- **Risk:** logprob response shape differs at `temperature=0`; verify parser
  on a scratch request in Stage 1 before trusting the classifier; if
  `top_logprobs` is unavailable, use the server's documented 2-point logit/rank
  comparison only after inspecting source, or fail closed and leave defaults
  unchanged.
- **Risk:** `ngram-simple` changes sampled output under nonzero temperature or
  tool flows; gate uses greedy/tolerance + semantic suite first; live opt-in
  limited to one card with rollback; no downloads/draft heads.
- **Risk:** live quantum change on GPU0 affects display lane; capped GPU0 is
  the recommended first target; GPU1/engine defaults untouched; rollback
  config backup+restart in idle window.
- **Preservation:** backups before every live config edit; keep all previous
  backups/logs/reference checkpoints; do not delete test artifacts needed for
  report evidence.

## 7. Open operator choices (resolved defaults)

1. **Gate policy:** accept same-path strict + cross-path bounded tolerance
   (recommended). Default thresholds: top-5, overlap ≥3, margin ≤0.10,
   logprob delta ≤0.5; calibrate only from recorded data in implementation
   report.
2. **Quantum activation:** GPU0 only `prefill_chunk_when_decode = 32` after
   Stage 2 passes; GPU1 stays 0; engine default stays 0.
3. **ngram-simple activation:** GPU0 only first, only after Stage 3 passes;
   `[spec] type = ngram-simple`, `lookup.tokens = 0`; keep `ngram_mod`
   rejected.
4. **Do not activate** if semantic/tolerance gate fails; report negative
   result and keep defaults.

Implement via **PIPELINE** after confirmation (`PIPELINE: PLAN CONFIRMED`);
this PLAN itself changes no code/config/live state.
