# PLAN — Slow decode: same-card contention + deep-context/decode latency

Date: 2026-12-26 10:30 CET. Mode: PLAN (research-first; Markdown only; no code
or live state changed).
Research note:
`.opencode/plans/2026-12-26-1020-slow-decode-research.md`.
Related:
`.opencode/plans/2026-12-25-1445-deep-decode-fix-report.md`,
`.opencode/plans/2026-12-25-1830-per-card-2slot-topology-research.md`,
`.opencode/plans/2026-12-25-1815-prefill-efficiency-options-research.md`,
`.opencode/plans/2026-12-25-2330-router-preferred-overflow-kv-port-plan.md`.
Status: **DONE (2026-12-26 14:58 CET)** — Stage 1 router live, Stage 3 knob
committed default-off, Stage 0 diagnostics captured, Stage 2 idle-slot
gate passed (2048/4096) and enabled live (`cache_idle_slots=on`,
`cache_ram=4096`), Stage 3 quantum scratch table recorded (default remains
0). Reports: `.opencode/plans/2026-12-26-1110-slow-decode-report.md`,
`.opencode/plans/2026-12-26-1458-slow-decode-gates-report.md`.

## 0. Goals / operator direction

Operator: *“I like the research you have done and papers you propose. Please
write a plan. I'm glad you noticed the slowed decode right now.”*

We have two distinct issues:

1. **Decode beside same-card prefill collapses to ~0.6–1.0 t/s** because one
   decode token executes per 256-token prefill chunk (fair-share +
   per-seq ubatching + synchronous `llama_decode`). Fix without hurting
   correctness or prefill by default.
2. **Deep-context decode is currently ~13–14 t/s uncapped / 7–8 t/s capped**
   even with one active session per card. Causes: O(context) attention cost,
   GPU0's 0.65 SM cap, and likely host-tier KV cells (both deep slots' retained
   cells exceed `vram_cells=196608` per card: GPU1 213.7k, GPU0 228.6k live
   cells). First confirm with `[decode-diag]`, then remove unnecessary idle-slot
   VRAM occupancy and profile/tune deep attention.

Preservation/no-regression rules:
- No deletions of backups, checkpoints, reference states, reports, or configs.
- Additive/opt-in flags first; defaults stay current until measured gates pass.
- No engine/GPU tests or live restarts while active prefills are running; use
  an idle maintenance window or scratch ports. Preserve old binaries/configs
  for rollback as in prior activation work.
- Keep golden output parity, cache/pure-append/ring behavior, router preferred/
  overflow/KV-port invariants, and `--dump`/TUI telemetry.

## 1. Findings driving the design

1. **Batching/scheduler mechanism (confirmed):**
   - Server adds generating slot tokens at `server-context.cpp:3936`, then
     prefilling slots add up to `n_ubatch` tokens per iteration
     (`:4485-4513`); live `--ubatch-size 256` (profile `ubatch_size=256`).
   - Inkling2 forces per-sequence ubatches (`llama-arch.cpp:1272-1281`;
     `llama-memory-hybrid-iswa.cpp:33,86-95`; `llama-batch.cpp:510-550`),
     including decode after `5bdfac9`. A batch with a 1-token decode and a
     256-token prefill becomes two serial ubatches; `llama_context::decode()`
     (`llama-context.cpp:1706,1821,1902`) runs both before `post_decode()`
     (`server-context.cpp:3712`) can emit the decode token.
   - Formula `decode≈1/(1/D+B/P)`: at `D=30–35`, `P=200–337`, `B=256` →
     **0.76–1.27 t/s**, matching observed 0.60–1.0 t/s.
   - Two decode slots on one card also serialize into two 1-token ubatches
     under forced per-seq; dense multi-seq decode would avoid that but risks
     the banded OOM path (`5bdfac9`). Same-card decode/prefill interference can
     be avoided by keeping one active session per card (router).
2. **Depth/architecture cost (confirmed):**
   - Inkling2 metadata: 24 physical layers / 48 visits, 8 full-attn visits
     (40 SWA window 1024), 24 query heads / 8 KV heads / dim 128, q4_0 KV =>
     ~9,216 B/cell full-attn KV; at 136k–161k, 1.26–1.48 GiB KV scanned per
     token. Banded decode kernel (`fattn-banded-dec.cu:1-12`) handles q4_0 KV
     with GQA reuse.
   - All-VRAM probes: 1k 34.9 t/s, 41.8k 28.6 t/s; live 136k uncapped 13–14
     t/s, 161k GPU0 capped 7.6–7.9 t/s (0.65 cap accounts for much of the
     GPU0/GPU1 gap). Depth curve and possible host-tier effect need
     `[decode-diag]` capture.
3. **Host-tier KV suspicion:**
   - `vram_cells=196608` covers one ~196k session; two deep slots per card sum
     past it, and pinned-host cells beyond `vram_cells` are read over PCIe
     (`llama-kv-cache.cpp:339-360`; prior probe all-VRAM 28.6 → 13.4 t/s with
     25k host cells at 41.8k). Active-slot `cell_start`/`host_in_range` is
     unknown live because `VITRIOL_DECODE_LOG` is off (`:3035-3075`).
4. **Idle slot occupancy:** live profile has `cache_idle_slots = off` and
   `--no-cache-idle-slots`; an idle 67–76k-token sibling retains KV cells in
   the shared pool and can push the active deep slot into host tier.
   `cache_idle_slots` supports saving/clearing idle slots on a new task
   (`server-context.cpp:3061-3074`, `TAG_IDLE_SLOT_CLEAR`; requires cache-ram
   `:1964-1974`), but is currently off due historical clobber/stale restore
   concerns; sidecar clobber guards exist (`scripts/lull_slot_persist.py:253-290`,
   `docs/OPERATIONS.md:55-60`).
5. **Wider-world practice:** continuous batching/iteration scheduling (Orca),
   chunked prefill & stall-free scheduling (Sarathi-Serve arXiv:2403.02310;
   vLLM chunked-prefill/token budgets), prefill/decode disaggregation
   (DistServe arXiv:2401.09670), KV transfer engines for placement moves. Our
   two per-card servers + router/KV port already approximate disaggregation;
   per-card two slots physically share one forward engine, so a tradeoff is
   unavoidable when 2 sessions occupy one card.

## 2. Design / workstreams (ordered, each independently gated)

### Stage 0 — Diagnose before changing defaults

Goal: establish which term dominates current live deep decode and quantify
same-card prefill interference.

- **D0.1 `[decode-diag]` capture (no behavior change):**
  - Scratch or temporary unit drop-in in an idle window with
    `VITRIOL_DECODE_LOG=1` (and `VITRIOL_FATTN_TRACE` if useful); capture
    `[decode-diag] n_kv used_max_p1 kv_size vram_cells host_in_range contig
    cell_start` for:
    (a) one deep active slot + idle sibling retaining 67–76k (current live
    shape), and
    (b) active slot with empty pool / single slot.
  - If live restart is needed, preserve old binary/config/service drop-in and
    rollback; do not kill active prefills. Alternatively extend
    `scripts/test-decode-depth.sh` to create slot0 deep + slot1 idle-retained
    state and log decode-diag on both.
- **D0.2 Extend depth/contention probe script** (`scripts/test-decode-depth.sh`
  or new `scripts/test-decode-contention.sh`, scratch ports only):
  - Record per-depth decode/ prefill t/s for active slot with idle sibling
    (deep/secondary) vs empty pool; mark `host_in_range`/`cell_start` and
    whether active run crosses `vram_cells`.
  - Concurrent same-card pair: one slot prefills (e.g. 8k/60k prompt), other
    slot decodes; record decode t/s with current scheduler (`B=256`) and
    prefill t/s; verify `tg_3s` matches model.
- Gate: captured table attributes current 7.6/13.9 t/s to depth vs cap vs host
  cells; report before changing defaults. No production behavior change.

### Stage 1 — Router: prevent same-card prefill/decode contention + max-speed placement

Non-engine, low risk; builds on preferred/overflow + KV port already live.

- **R1.1 Keep one active session per card / decode-aware placement:**
  - Extend pure routing candidates/scores with a soft penalty for placing a
    new/prefilling request on a card that currently has a decoding slot when
    another card has free capacity (and no decoding slot). Use existing `/slots`
    phase (`is_processing` + `n_prompt_tokens/processed`, or slot `id_task` /
    `is_decoding` if reliably derivable; prefer explicit phase classification
    from `/slots` fields). Prefer uncapped priority card on ties; preserve
    2+2 fresh-session spread and all-busy queue rules.
  - Existing preferred/overflow/KV-port behavior unchanged for affinity
    stability; only new-session or overflow choice gets decode-aware preference
    when both targets are otherwise eligible.
- **R1.2 Sole-session promotion to uncapped card (resolved: enabled by
  default when `kv_port` is enabled, after gate):**
  - If a session is pinned/preferred on capped GPU0 (priority>0) and uncapped
    GPU1 has a free slot and **zero active/decoding sessions**, promote it via
    the KV port (save → copy → restore) and update preferred to GPU1, logging
    `promote` decision. This gives a lone deep session full uncapped speed
    without leaving GPU0 idle-capped. Requires KV port enabled + matching
    `/runtime` identities; fallback stays on previous placement.
  - Do not promote when both cards active / reserved sessions >0 or when KV
    port fails; avoid ping-pong via hysteresis (e.g. promote only once per
    session/cooldown unless preferred changes/restart). Resolved default:
    `promote_sole_to_fast = true` and `prefer_decode_isolation = true` in
    router defaults (config remains overridable for debugging); promotion is
    a no-op when `kv_port` is disabled or identities/dirs do not match.
- **R1.3 Config/docs/tests:** `prefer_decode_isolation`, `promote_sole_to_fast`
  booleans (defaults gate-selected; start false/true per operator preference);
  router.toml example + docs; pure/HTTP tests for decode-aware placement,
  promotion via KV port, failure fallback, existing preferred/overflow/KV port
  tests all green.
- Gate: two-session workload never co-locates active prefill + decode on one
  card when the other card is idle; promotion only when sole session; no
  regression to affinity/placement/2+2 spread.

### Stage 2 — Reclaim idle-slot VRAM (deep decode fix, engine config/code)

Goal: keep the active deep slot's KV run inside `vram_cells=196608` while idle
siblings retain recoverable state outside VRAM.

- **Resolved direction:** prefer the **existing upstream `--cache-idle-slots`**
  mechanism (less custom engine surface, long-term maintainability) after a
  scratch gate; implement targeted `VITRIOL_IDLE_KV_OFFLOAD` only if the
  existing mechanism fails the clobber/restore/memory gates. Do not build both
  by default.
- **D2.1 Trial existing `--cache-idle-slots` on scratch:**
  - Enable `cache_idle_slots=on` with `cache_ram` sized for deep states
    (current 2048 MiB; test 2048 and **4096** to hold two deep states, with
    disk mirror 16 GB also available) on scratch 2-deep-slot scenario. If the
    gate passes, enable `cache_idle_slots = on`; set `cache_ram = 4096` only
    after confirming host `MemAvailable` headroom (two engines share host RAM;
    monitor at load and idle). Verify:
    - active slot `[decode-diag] host_in_range=0`/decode recovery after idle
      sibling cleared;
    - next turn for idle session restores cached prefix (no full re-prefill,
      pure append works), sidecar checkpoint not clobbered (`slotN.tmp.bin`
      guard, token count), cache RAM/disk caps hold, no stale restore/OOM;
    - zero `Compute error`/reserve failures; golden parity.
  - If passing, enable in profiles behind a tested change (config-only, backup
    profile/config; restart in idle window) and document risks.
- **D2.2 Targeted VRAM-pressure idle-slot offload (preferred if D2.1 unsafe or
  too broad):**
  - Add opt-in engine knob `VITRIOL_IDLE_KV_OFFLOAD=1` (parsed in
    `vitriol-runtime.h`, exposed in `/runtime`): when `kv_unified` pool
    retained/used cells + incoming prompt would exceed `vram_cells` threshold
    (or when another slot is deep decoding), save the idle slot's prompt state
    (including checkpoint ring if available) to the prompt cache/disk mirror
    and `prompt_clear()` its cells; keep idle slot semantics/restores.
  - Why targeted: avoids unconditional clearing/cache churn; preserves idle
    slots when pool fits. Must be additive and default off until gate; old
    behavior available.
  - Tests: unit/policy helper for threshold decision; server/scratch tests
    above; cache/sidecar clobber guard; restore after offload; rollback env=0;
    CPU/ASAN tests; `verify-fast`.
- Gate: active deep decode improves toward all-VRAM baseline/current
  `[decode-diag]` `host_in_range=0`; next turn resumes with pure append/no
  full re-prefill; no cache/sidecar corruption.

### Stage 3 — Decode-priority / chunked-prefill scheduler (engine, opt-in tradeoff)

Goal: when a prefill and decode must share a card, allow operator-selectable
latency emphasis instead of fixed `B=256` starving decode to ~1 t/s.

- **S3.1 Configurable prefill quantum during decode:**
  - Add `VITRIOL_PREFILL_CHUNK_WHEN_DECODE` (tokens, 0/default = current
    `n_ubatch`/256; or explicit `off/on` naming) parsed in
    `vitriol-runtime.h`, exposed in `/runtime`; add pure helper
    `prefill_quantum(n_ubatch, has_decoding_slot, knob)`.
  - In `server-context.cpp` batch-fill loop (`:4485-4513`), detect whether any
    other slot is currently generating/decoding for this iteration and cap
    the prefilling slot's chunk to the configured quantum (e.g. 64) while
    leaving `n_batch`/`n_ubatch` model buffers unchanged. Keep existing
    checkpoint offsets/fair-share semantics (checkpoint code uses `n_ubatch`
    offsets; ensure chunk splitting doesn't break checkpoint tail rules).
  - **Resolved default: engine default stays off** (`0` / current behavior) so
    upstream prefill throughput and existing deployments never regress
    silently; profile/config may opt in (recommended experiment value `64`;
    model expectation decode ~3–4.6 t/s, prefill ~200–293 t/s vs ~1 t/s
    decode/300+ prefill; capture real numbers first).
- **S3.2 Gates:**
  - Pure tests for quantum helper and boundary; engine tests
    `test-batch-alloc`, `test-chat`, `test-pure-append`, `test-banded-*`.
  - Scratch concurrent test pattern (prefill slot + decode slot on one card):
    measure prefill t/s, decode t/s at `B=256/128/64/32`; golden parity;
    verify both slots complete, no dense fallback/OOM; record table.
  - Keep default off until operator chooses latency/throughput preference;
    rollback env.
- Not in this stage: severe 30 t/s decode beside full-speed 256-token prefill
  on one card is physically incompatible with shared forward; separating cards
  remains primary.

### Stage 4 — Multi-seq banded decode R&D (longer-term, high effort)

Goal: remove forced per-seq serialization for multiple decode tokens without
falling back to dense pool-wide bias.

- Extend `fattn-banded-dec.cu`/graph inputs (`self_pos_q/kv` currently
  single-seq; `llama-kv-cache.cpp` sets positions only for `n_seqs_unq==1`) to
  accept multiple independent sequences per ubatch (per-token seq/position
  selection) so 2 decode tokens share one forward (and possibly mixed
  prefill+decode ubatches).
- Only pursue after Stages 0–3 measurements if 3+ concurrent sessions or
  same-card decode/prefill remain common; keep per-seq fallback for unsupported
  shapes; gate banded vs dense golden parity at multiple depths/concurrent
  sequences, no dense fallback/OOM, memory headroom; rollback env
  (`VITRIOL_INKLING_BANDED_DECODE=0`/new gate).

### Stage 5 — Deep-attention profiling/tuning and cell placement (engine)

Goal: if Stage 0 shows depth/host-independent attention cost dominates,
improve the banded decode kernel / graph.

- Add/use timing breakdown per token (attention vs Escha MoE GEMV vs loop
  graph build; `[PERF]`/`VITRIOL_FATTN_TRACE`/run scratch only). Do not add
  production benchmark traffic; controlled scratch ladders at
  1k/20k/40k/80k/120k/160k.
- Evaluate `fattn-banded-dec.cu` tuning: q4_0 GQA layout/vector load, split-K
  tile/merge parameters, occupancy/tile sizes, fp32 accumulators; check
  `GGML_CUDA_BANDED_DEC_*` compile knobs already present
  (`fattn-banded-dec.cu:24-28`); validate parity and depth curve.
- KV cell placement/defragment: ensure active deep slot's contiguous run stays
  below `vram_cells` (active-slot-first allocation/compaction), complementing
  Stage 2; must not move/corrupt states and respect restore semantics.
- Gate: parity at 1k/20k/80k/160k; decode t/s improvement at depth; no
  prefill/regression; CPU/ASAN/engine tests; rollback.

## 3. Tests and verification matrix

| Area | Gate |
|---|---|
| Diagnostics | `[decode-diag]` capture at current deep/active+idle state; no error strings; record table |
| Router placement | Python router tests (existing 49+) for decode-aware placement, sole promotion KV port/fallback, preferred/overflow invariants |
| Idle-slot / VRAM | Scratch 2-deep-slot active+idle run: `host_in_range=0`, decode recovery, next-turn cached prefix/pure append, sidecar no clobber, cache caps |
| Decode-priority | Scratch prefill+decode quantum table; parity; default off rollback |
| Engine | CPU/ASAN build/tests (`scripts/verify-fast.sh`), existing ctest subset; GPU scratch gates in idle window (`scripts/verify-gpu.sh` when cards free) |
| Correctness | Golden output sha parity at shallow/deep and concurrent; no reserve/alloc/Compute errors |
| Preservation | Backups of profiles/config/units/binaries before restart; old binaries/configs retained; no reference/checkpoint deletion |

## 4. Invariants (each tied to named tests)

- **SD1 (same-card contention placement)**: Router avoids placing a new
  prefill/overflow target on a card with an active decoding slot when another
  card has free capacity; affinity and all-busy queue semantics preserved.
  - Pinned by: `test_decode_aware_placement_avoids_decoding_card`,
    `test_affinity_keeps_pinned_queue_when_all_upstreams_busy`, and existing
    preferred/overflow/KV-port tests.
- **SD2 (max-speed sole promotion)**: A sole session preferred on capped GPU0
  is promoted to idle uncapped GPU1 via KV port (or stays safely on GPU0 on
  KV-port failure), with hysteresis; promoted preferred updates; no ping-pong.
  - Pinned by: `test_promote_sole_capped_session_to_fast_via_kv_port`,
    `test_promote_skipped_when_fast_busy_or_kv_port_fails`,
    `test_affinity_parity_fresh_2plus2_spread_unchanged`.
- **SD3 (deep decode diagnostics)**: Existing `[decode-diag]` env captures
  active-slot `host_in_range`, `cell_start`, `contig`, `n_kv`, `used_max_p1`;
  diagnostic script/runbook reproduced; no default behavior change.
  - Pinned by: `test_decode_depth_probe_records_two_slot_diag` (scratch gate)
    and `check-vitriol-static` runtime knob check if new knob.
- **SD4 (idle-slot KV residency)**: Idle deep sibling does not keep active
  deep slot in host-tier cells when `--cache-idle-slots` gate passes; active
  slot `host_in_range=0`, decode recovers, next turn reuses cached prefix with
  no full re-prefill, sidecar/ring not clobbered; targeted offload only as
  additive fallback.
  - Pinned by: `test_idle_slot_offload_keeps_active_all_vram`,
    `test_idle_slot_offload_restore_pure_append`,
    `test_idle_slot_clobber_guard_preserves_sidecar` (scratch gates) and
    existing `scripts/test-pure-append.sh`.
- **SD5 (opt-in decode-priority scheduler)**: Engine default remains current
  behavior (`VITRIOL_PREFILL_CHUNK_WHEN_DECODE=0`); positive value caps
  prefilling slot chunk when another slot is decoding; centralized in
  `vitriol-runtime.h` + `/runtime`; golden parity and rollback.
  - Pinned by: `test_decode_priority_chunk_default_off`,
    `test_decode_priority_chunk_bounds_and_parity` (engine CPU/scratch),
    `scripts/check-vitriol-static.py`, and runtime manifest tests.
- **SD6 (cache/sidecar safety & no destruction)**: Cache/sidecar clobber guards
  and reference checkpoints/backups untouched; no deletion of state; all live
  changes back up config/profile/state and preserve originals.
  - Pinned by: existing `scripts/test_sidecar_state.py`,
    `test_idle_slot_clobber_guard_preserves_sidecar`, preservation backup
    manifest check, and `scripts/test-pure-append.sh`.
- **SD7 (router regression/invariants)**: Preferred/overflow/KV-port mechanics
  and 2+2 fresh-session spread unchanged; failed KV port never fails client;
  decision/status/metrics additive schemas intact.
  - Pinned by: existing router tests (49+) including
    `test_new_sessions_spread_across_cards_round_robin`,
    `test_kv_port_on_return_to_preferred_copies_state_and_ring`,
    `test_kv_port_fallbacks_never_fail_request` plus new SD1/SD2 tests.
- **SD8 (standards/algorithmic gates)**: Touched code follows §5: typed
  structs/enums, borrowed TUI history/render APIs where touched, new Clippy
  baseline has zero new diagnostics, Python quality/type baseline has zero new
  diagnostics, new knobs centralized/exposed, no style+behavior mixing.
  - Pinned by: `scripts/check-tui-clippy.py` (new-warning-only),
    `scripts/check-router-quality.py` or mypy/Ruff baseline, existing
    `scripts/check-tui-warnings.py`, `scripts/check-vitriol-static.py`, and
    `scripts/verify-fast.sh`.
- **SD9 (correctness/no-GPU-regression)**: Golden output parity (sha
  `d70d53cc…`), no reserve/alloc/Compute errors, CPU/ASAN engine tests pass,
  GPU gates only in idle windows; no engine default change from diagnostics.
  - Pinned by: `test-per-card-dual.sh` (golden + concurrent),
    `test-pure-append.sh`, `test-banded-multiseq.sh`,
    `test-decode-depth.sh`/contention scratch script, `verify-engine-cpu.sh`,
    and ASAN subset.

## 5. Engineering standards and algorithmic/structural enforcement

These apply to all code touched by this plan (router Python, TUI Rust where
readouts/status change, engine C++ if Stages 2–5 proceed). Standards should be
enforced structurally by **types/APIs + static analysis + invariant tests**,
not only by convention or review; no sweeping rewrite of existing code.

### 5.1 Standard → enforcement matrix

| Standard | Strongest structural/algorithmic mechanism | Current limit |
|---|---|---|
| Bundle parameters into context structs; bounded arity/complexity | Praetor AST/CFG checks (params/decision paths/nesting/O(n²), intent comments) already run on Rust/C++; add signature/shape tests for new pure helpers | Semantic “correct struct” still design/review |
| Typed enums/newtypes over stringly internal state | Rust enums/private newtypes + exhaustive `match`; C++ `enum class`/strong types; Python `StrEnum`/dataclasses validated by **mypy/Pyright** + AST/Ruff rules; serialize strings only at JSON boundary | Python annotations not enforced at runtime unless type checker/CI gate runs |
| Avoid continuous copying in Rust | Borrow-checker + **API design**: expose borrowed slices/iterators (`Series::as_slices`, `&[f64]`, `Cow`) instead of production `snapshot() -> Vec`; Clippy **MIR/dataflow** lints (`redundant_clone`, `ptr_arg`, `needless_collect`, `too_many_arguments`, `large_enum_variant`, `inefficient_to_string`) with committed baseline (new-warning-only); optional counting-`GlobalAlloc` test for newly introduced hot helpers | “Semantically unnecessary copy” not fully decidable statically; lint is heuristic |
| C++ no per-iteration KV/tensor copies | `const&`/`std::span`/view APIs; move-only wrappers/`=delete` copy on large state; clang-tidy AST `performance-*` checks + warning baseline; golden/benchmark gates | Tidy heuristics; hot-path intent needs tests/review |
| Python router typed plumbing/exceptions | dataclasses/`StrEnum`, `mypy`/Pyright baseline, Ruff (`BLE001` blind except, `ARG`, complexity), stdlib AST quality script for new router modules | Existing broad boundary catches retained/allowlisted; type checker required |
| No style+behavior mixing | Process/commit review; split commits; style can be gated by diff-only lint runs but intent cannot be algorithmically proven | Not fully algorithmic |
| New knobs documented/centralized | Existing `check-vitriol-static.py` + `vitriol-runtime.h`/`/runtime` contract tests + Python config tests | Already strong |
| Pure decision helpers / invariants | Property and exhaustive table tests; IO/golden equivalence tests; no I/O in pure helpers | Coverage depends on test design |

**Structural-by-design rule:** prefer making misuse impossible in the type/API
rather than adding lints after the fact. Examples for this plan:
- Rust TUI: remove production clone-forcing `snapshot() -> Vec` from hot render
  inputs; return borrowed slices/iterators; enums for phase/placement state;
  ownership only at poll/message boundaries.
- Python router: immutable/typed `RouteContext`, `Placement`, `SlotLease`,
  `KvPortResult`, `RouteReason` enum; mapping/slots passed read-only; guard
  boundary exceptions explicitly rather than broad swallow; JSON serializers
  at the edge.
- C++ engine: `std::span`/const views, move-only large buffers, central knobs
  in `vitriol-runtime.h`, no copies to satisfy interfaces in decode/prefill
  loops.

### 5.2 Concrete enforcement tasks (small, committed per stage)

1. **Rust quality baseline (Stage 0/low risk):**
   - Add `scripts/check-tui-clippy.py` + `scripts/tui-clippy-baseline.json`
     running `cargo clippy --all-targets` with the targeted lints above,
     comparing normalized diagnostic identities; fail only on new diagnostics.
     Wire into `scripts/verify-fast.sh` (or document as optional if clippy
     unavailable in CI image; CI already has rust job).
   - Convert touched hot-path history/render APIs to borrowed slices; add a
     compile-time/type test or small allocation-count test for the new borrowed
     helper where practical (not a brittle whole-UI allocation budget).
   - No pedantic Clippy; no mass cleanup.
2. **Python router quality baseline:**
   - Introduce `StrEnum`/dataclasses for new route/placement/lease/KV-port
     state; preserve schema-1 JSON and string decision-log fields via explicit
     serializers.
   - Add `mypy` (or Pyright) config/baseline run + Ruff config (or stdlib AST
     quality script) covering new router code; gate in `verify-fast.sh` only
     new diagnostics. Add `scripts/check-router-types.py`/baseline if external
     type checker is not available; existing broad HTTP exception catches are
     allowlisted and documented, not removed blindly.
3. **C++ engine touch (Stages 2–5 only):**
   - Reuse E4 compiler-warning/clang-tidy baseline plan
     (`2026-12-25-2230-engine-hardening-master-plan.md`); enable targeted
     performance/AST checks for new engine code; use views/const refs and
     move-only buffers; keep central knob parsing in `vitriol-runtime.h`.
4. **Refactor safety:**
   - No style-only edits bundled with behavior changes; refactor only touched
     code; existing gates (router tests, TUI 119, engine ctest/ASAN, golden
     parity) must stay green.
   - Every new runtime knob parsed in `vitriol-runtime.h`, exposed in
     `/runtime`, documented in CONFIG_REFERENCE/OPERATIONS/example config, and
     covered by pure tests + rollback behavior.
   - Physical KV transfers (`shutil.copyfile`) are intentional bounded state
     migration, not copy anti-patterns.

### 5.3 Limits (honest boundaries)

- Type systems are strongest where we can change API signatures (Rust borrow
  APIs, enums/newtypes, move-only C++ state); Python needs a type checker CI
  gate to get similar guarantees.
- Clippy/Ruff/clang-tidy are approximate static analyses, not proofs of
  performance intent. Deep semantic “this copy is unnecessary” cases are
  caught by profiling/allocation tests/review, not universal algorithms.
- “Style refactor not mixed with behavior” is process/review-enforced; no
  reliable algorithm proves intent. Enforce via commit hygiene and separate
  refactor commits with equivalence tests.

## 6. Resolved open decisions (long-term-healthy defaults)

1. **Router `prefer_decode_isolation` = true, `promote_sole_to_fast` = true**
   after tests (configurable to false for debugging). Rationale: directly
   avoids same-card prefill/decode contention and uses the uncapped card for a
   sole session; existing KV port makes moves cheap; failures fall back
   silently. Promote only on a completely idle uncapped card with matching
   runtime identity/dirs and with hysteresis (no ping-pong).
2. **Idle-slot retention: use existing `--cache-idle-slots` as the primary
   path** after a scratch gate; set `cache_ram = 4096` if two deep states need
   it and host `MemAvailable` headroom checks pass. Implement targeted
   `VITRIOL_IDLE_KV_OFFLOAD` only if the upstream mechanism fails
   restore/clobber/memory gates. Rationale: prefer maintained upstream
   mechanism over adding custom engine complexity; fallback remains additive
   and opt-in.
3. **Decode-priority default: off in engine**, exposed as
   `VITRIOL_PREFILL_CHUNK_WHEN_DECODE` (0=current). Enable profile value
   (start 64) only after measured contention gate and operator preference;
   no silent global trade-off against prefill throughput.
4. **Multi-seq banded decode/attention tuning:** defer until Stage 0/1/2
   measurements show remaining bottleneck; keep per-seq safety fallback.
5. **Maintenance:** Stage 0 diagnostics via scratch where possible; live
   enablement of profile/engine knobs only in an idle window with backups,
   no active prefills interrupted, old binaries/config preserved.
6. **Standards:** include the §5 guardrails in every stage; separate
   broad lint cleanup from behavior work.

## 7. Suggested execution order

0. Stage 0.5 (parallel with Stage 0): add low-risk quality baselines from
   §5.2 (Clippy baseline, Python type/AST baseline, borrowed TUI history API
   changes scoped to touched files) so feature commits land under enforcement
   from the start.
1. Stage 0 diagnostics (read-only/scratch, no default change) → report.
2. Stage 1 router decode-isolation + sole-session promotion (non-engine; quick
   win for current two-session setup; defaults resolved above; typed route
   state + Python quality baseline applied).
3. Stage 2 idle-slot VRAM reclaim: trial existing `--cache-idle-slots` first;
   targeted offload only as fallback (highest deep-decode win if host-tier
   confirmed).
4. Stage 3 configurable decode-priority chunk (engine default off; opt-in
   profile after measurement).
5. Stage 4/5 multi-seq banded decode + attention profiling if still needed.
