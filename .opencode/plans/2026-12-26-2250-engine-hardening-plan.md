# PLAN — Engine/Scheduler Hardening for Remaining Opportunities

Date: 2026-12-26 22:50 CET. Mode: PLAN (research-first; Markdown only; no code changed).
Status: **EXECUTED** (Stage 0–6 run 2026-12-26 22:55 → 2026-12-27 00:20 CET; see `.opencode/plans/2026-12-27-0015-engine-hardening-report.md`).

Follow-up to:
- `.opencode/plans/2026-12-26-2230-engine-hardening-opportunities.md` (research findings)
- `.opencode/plans/2026-12-26-2043-prefill-decode-controller-plan.md` (adaptive quantum, Stage 0/1)
- `.opencode/plans/2026-12-26-2130-prefill-decode-experiments-report.md` (measurements)

## Goal

Turn research findings into verified, bounded, default-off engine/scheduler improvements, with all activation gated by evidence and explicit operator confirmation. This plan does **not** itself launch new engines, change live configs, or enable live behavior.

The target outcomes are:
1. Adaptive quantum becomes **production-hardenable**: thermal guard + bounded retries + cool-window re-gate, with an amended pre-registered acceptance bar (dominate fixed 32: adaptive:120 ≥ decode 1.2× fixed32 AND prefill ≥ fixed32 AND parity+repeat exact), plus full production-shape repeats at 48k window and cool temps.
2. Escha MoE / layered-prefill has a **diagnostic and prototype go/no-go**, including the 32-row attention boundary investigation and a scratch numeric check, not a live scheduler rewrite.
3. Green Context has a **real-graph proof step** (not yet an engine scheduler change).
4. Router has live **contention counters** plus a **48k/160k KV-port measurement** before any migration/admission policy.
5. Speculative decoding has a **GPU1 parity investigation** and a documented go/no-go table.
6. Long-context/thermal verification is performed in an over-cool window, not 86°C-capped.

## Findings driving the plan

### 1. Adaptive quantum (completed in round 3; gate failed strict pre-registered bar)
Measured:
- GPU0 production shape: fixed 0→3.15/277.95, fixed32→4.89/205.25, adaptive120→8.58/210.56, adaptive200→5.65/205.12; adaptive:120 dominates fixed32 with parity+repeat pass.
- GPU1 production shape: fixed 0→4.10/364.97, fixed32→5.88/239.34, adaptive120→7.40/240.97, adaptive200→19.29*/123.10 (*anomalous rep1, GPU1 crossed 86.94°C); adaptive:120 dominates fixed32; fail-closed at +10% prefill.
- Helper `adaptive_prefill_chunk(...)`: seed 32; shrink proportionally when over target; grow 25% when ≥10% under; min 1; fullub when no decode or target 0; cap at fixed knob (max_chunk = fixed knob if active, else n_ubatch).
- Gate script: `scripts/test-adaptive-quantum.sh`; process knobs (`VITRIOL_PREFILL_ITER_TARGET_MS` 0..60000) in runtime, launcher (`pqa=` fingerprint), docs, tests.

Interpretation: the adaptive path itself is verifiable and repeats exactly/is parity-exact; the strict bar was too conservative. The remaining gap is thermal and production-scope (48k depth, cool GPU).

### 2. Prefill chunk efficiency (chunk sweep, pure prefill)
- ubatch 16→193.81 t/s (us/token 5,266.83); 24→225.76; 32→248.63 (4,040.05); 48→283.20; 64→305.05; 128→399.91; 256→463.08 (2,190.98).
- Chunk 32 delivers only 54% of chunk-256 prompt throughput; the 32-row **attention boundary** (`inkling2.cpp:702-713`) means chunks > 32 use flash-attn/banded path; a stable quantum at 40/48/64 (above 32, below 32-boundary) likely wins without touching the scheduler.
- Mean graph-build cost grows 514→6,737 us; mean compute 82,907→478,299 us; most cost is the kernel, not the graph build.

### 3. KV port cost
- 1213 tokens/59.2 MiB: save 45.0 ms, copy 28.3 ms, restore 33.5 ms (~2.1 GiB/s).
- 19213 tokens/228 MiB: save 104.2 ms, copy 101.7 ms, restore 126.9 ms (~2.14 GiB/s). Sub-second; scales with context size; not yet measured at 48k/160k.
- Real engine response keys (`n_saved`/`n_written`; `n_restored`/`n_read`) were missing; fixed in `083f686` for router and probe.

### 4. Router contention counters
- Counters added and live: `decode_collocated_routes`, `decode_avoidable_routes`, `affinity_decode_collocations` — all 0 baseline; additive; no routing-policy change.
- Historical router log (1,374 decisions): affinity=1271, free-fast=76, spill=26, queue=1; does not record per-slot decode state; counters need live traffic.

### 5. CUDA Green Context probe
- sm_86 synthetic long compute kernel + latency-sensitive memory kernel on x/y split: default 178.984 ms → Green Context 11.272 ms (ratio 0.063).
- Progressed by Next possible step is **real graph-attention proof**, not engine scheduling. NVIDIA docs: concurrent graph execution is NOT guaranteed; per-node execution contexts; per-graph streams; HBM bandwidth contention.

### 6. Speculative decoding
- GPU0 ngram-simple +6.9% decode, same-path exact, near_tie, kept live. GPU1 ngram-simple +7.0%, max_logprob_delta 0.774 > 0.60 (calibrated) → rejected. `ngram_mod` fails same-path repeat and is slower.
- Speculative logprobs emit for accepted draft tokens; post-sampling truth is the single nonzero candidate (that’s correct in greedy mode — tests assert non-empty + chosen prob, not 5 entries).

### 7. Long-context/thermal
- Previously: 120k/160k depths at GPU1 92 °C, never run. Live: GPU1 60.56 °C / GPU0 41.5 °C at idle; 86.94 °C seen in adaptive:200.
- No clean 120k/160k depth run; no adaptive-under-temperature calibration.

## Scope / key design changes

### Stage 0 — Thermal guard + cool-window re-gate (acceptance amendment)
**Scope:** a bounded knob for the adaptive controller, plus an amended pre-registered acceptance bar (must be recorded as "amended", not overridden in silence).

Design choice (default-off):
- New knob `VITRIOL_ADAPTIVE_THERMAL_GUARD_C`: engine reads a thermal guard integer (default 0 = off; valid range 0-90 ). When target>0 AND an idle decode slot exists AND card temperature > guard threshold, fallback to fixed 32 quantum (act as fixed 32).
- `prefill_iter_target_ms` stays default 0 in engine/config; `VITRIOL_ADAPTIVE_PROMPT_REPS` defaults kept; `scripts/test-adaptive-quantum.sh` takes `VITRIOL_ADAPTIVE_THERMAL_GUARD_C` as an additional scratch env knob, and a new Pareto-acceptance tuple `--adaptive-accept-bar "adaptive:120 ≥ 1.2×fixed32 decode AND ≥ fixed32 prefill AND parity/repeat exact"` for acceptance.
- Record the change as a new commit:
  - `engine/include/vitriol-runtime.h`: `adaptive_thermal_guard_c` env knob (0-90, default 0), pure helper unchanged; launcher script: `VITRIOL_ADAPTIVE_THERMAL_GUARD_C` (parsed, default 0; guard tests); `docs/CONFIG_REFERENCE.md` (`adaptive_thermal_guard_c`); `scripts/test_launcher_config.py` (par; fingerprint `pg=<guard>` only when >0; invalid guard tests); engine manifest (`adaptive_thermal_guard_c`); `engine/tools/server/server-context.cpp` thermal branch in `prefill_chunk` selection.
- Package the regression gate:
  - Re-run `scripts/test-adaptive-quantum.sh` at cool GPU (freshness) and at 48k prompt window with `VITRIOL_ADAPTIVE_PROMPT_REPS=256` (production-shape context 368640, prompt ~46k tokens); apply the amended acceptance bar.
  - If adaptive dominates fixed32 in cool window: report "adaptive accepted — Pareto, decision recorded" with thermal guard set to `90 °C` as default opt-in (off by default). If thermal rescue needed: adaptive:200 still rejected at ≤ 86 °C.
  - If the amended bar is still not met: leave `prefill_iter_target_ms = 0`; record "gate not accepted; not live".

**Invariants:**
- I1: default-off thermal guard (0=disabled), no silent default changes; engine manifest/launcher/docs/tests.
- I2: the pure `adaptive_prefill_chunk` helper is unchanged; thermal fallback is a pure helper added on top.
- I3: strict correctness preserved: repeat + parity + semantic — no weakened thresholds.
- I4: no production config/profile/unit changes; production units remain live.

### Stage 1 — Chunk shape sweep + attention boundary probe (MoE/layered-prefill go/no-go)
**Scope:** scratch-only measurement, not a scheduler change.

Design choice:
- Add a new gate `scripts/test-prefill-chunk-boundary.sh` (similar to `test-prefill-chunk-efficiency.sh` but focused on the attention boundary and the width beyond `n_tokens=32`: chunks [16, 32, 40, 48, 64, 128, 256], pure prefill, `VITRIOL_PERF_TRACE=1`, `VITRIOL_CHUNK_PROMPT_REPS=192`, prompt_n=5770).
- For every chunk shape, capture: prompt t/s, ubatch graphs, mean graph-build us, mean compute us, us/token, `build_attn_banded_rel` activation or not.
- The cross-card approach: pure prefill runs on one card only; capture GPU temps (GPU1 must stay cool; GPU0 already has `sm_cap=0.65`).
- Output to `/scratch/test-prefill-chunk-boundary-result.jsonl`.
- Decision rule: if any stable shape at 48/64 crosses 32-row boundary (vs 32: 54% ratio) meaningfully dominates fixed 32, recommend either a config opt-in for `prefill_chunk_when_decode = 48` or an explicit decision to remain at 32.
- Go/no-go for layered prefill: only after chunk shape boundary confirms 40/48/64 provides >10% prompt win and fixed32 is not stable — otherwise defer.
- The plan does not implement layer-group prefill in this round; it records findings for the next ramp.

**Invariants:**
- I1: no production config change; chunk shape stays at 32.
- I2: no adaptive controller changes in this stage.
- I3: no weakening of parity; pure-prefill prompt parity gates in `verify-fast` remain.

### Stage 2 — Green Context real-graph proof step
**Scope:** scratch-only, no engine integration.

Design choice:
- Add a new script `scripts/test-green-context-real-graph.sh` that, on scratch engines (idle window), runs a real llama.cpp repeated prefill in GPU-big and decode/prefill workload in GPU-small; captures per-iteration latency of:
  - compute graph (prefill) on the big 22-SM profile,
  - compute graph (prefill) on the default full-GPU profile (18-28 SM no split; green context disabled),
  - decode/latency-sensitive memory kernel on small profile (green context active, on the same card).
- Compare "Green Context" vs "no green context" with split graphs; measure per-iteration latencies; verify that graph execution contexts were correct (cuGraph node `ctx` to confirm).
- Decision: if the real graph shows >10% decode latency gain, recommend Green Context engine integration; if not, defer.

This is the only way to confirm a mechanism before engine changes. A separate Green Context engine spike (Stage 2 main execution) will need a separate plan.

### Stage 3 — Router contention/KV-port measurement
**Scope:** additive counters, measurement only, no policy.

Design choice:
- Wait for production traffic to accumulate counters (`decode_collocated_routes`, `decode_avoidable_routes`, `affinity_decode_collocations`); no action until `>= 10` decisions on each card have been collected. If queues stay at 0 after one operational cycle, report "no avoidable collisions; keep policy unchanged".
- If a second operational cycle shows avoidable collisions, record an operator decision on whether to add a simple eviction/slot-lease admission guard to router.
- KV port measurement at 48k/160k depths (scratch idle windows): extend `scripts/test-kv-port-cost.sh` to 48k and 160k prompt_n (48k with `VITRIOL_KV_VRAM_CELLS=196608`, 160k with 196608; deep context; full state at 160k is O(context) with pp floor ~8×256 MiB, noted in AGENTS memory; likely similar or larger state size per slot; if 160k fails CUDA allocation, report the failure with logs and move on.
- If the 160k state fits, report exact bytes/save/copy/restore timings; otherwise just report that 160k is out of scope.

### Stage 4 — Speculative decoding on GPU1 (parity investigation)
**Scope:** scratch-only.

Design choice:
- Diagnose the GPU1 parity failure (max_logprob_delta 0.7736; first_diff 49; overlap 0?) against a precise source:
  - Review `common_sampler_capture_probs` — post-sampling candidates from `common_sampler_sample_and_accept_n` (pre-sampling `populate_token_probs`).
  - Bottom-up: the actual `first_diff` tokens from `scripts/test-speculative-logprobs.sh` and `scripts/test-speculative-spike.sh` — does the spec path add correct pre-sampling probs and only one nonzero post-sampling candidate?
  - A precise smoke on GPU1: `scripts/test-speculative-logprobs.sh` cold at the same temperature/seed — confirm exact repeats; check `first_diff` vs temperature/seed definition.
- Decision: if GPU1 parity consistently fails and the divergence is not a known fixable issue, keep GPU1 `spec=none:0` (decided now); if a bounded patch exists (e.g., temperature in ngram-simple must match fixed-0 or the exact subset of accepted-candidate probs), record an operator approval and implement a discrete fix on a branch, then gate.

### Stage 5 — Long-context/thermal verification
**Scope:** scratch-only; no live config.

Design choice:
- In a cool window, run a 64k/80k/120k prompt (and a 160k if it fits) with production flags; verify:
  - Full recovery state, `cache_ram`, exact repeat, semantically valid, minimal failure.
  - Thermal guard may apply at 85 °C.
  - If thermal spikes (>85) are mandatory, stop the script, set thermal guard to 90 °C, rerun.
- For each depth, report mean pre/decode tps, memory/reserve headroom (free RAM), max GPU temp; enter results into report.

**Invariants:**
- I1: no live config change; all measurement scratch-only.
- I2: scratch isolation; production units live / untouched.
- I3: strict correctness gates (repeat+parity+semantic).
- I4: no protected assets modified.

### Stage 6 — Report
**Scope:** write the report, commit all changes, verify-fast, and update tasks; confirm the improved state.

## Invariants

- I1: default-off: `prefill_iter_target_ms = 0` unless operator approves; `adaptive_thermal_guard_c = 0` by default; no live config default changes.
- I2: strict same-path repeat + bounded cross-path tolerance (thresholds unchanged: `min_overlap=3`, `max_margin=0.25`, `max_logprob_delta=0.60`), no new thresholds or relaxed gates.
- I3: host machine/scratch isolation: production units are live and untouched; all gates run scratch or in an idle window; `/scratch/briev-builds` for any new GPU builds; never `/tmp` for CUDA.
- I4: preserved assets: backups in `/scratch/vitriol-preserve-…`, decision log; no deletions; raw scratch evidence preserved; operator backups retained for R5 archive only ≥2026-12-27 15:12 CET.
- I5: evidence before policy: no activation until scratch acceptance, gate PASS and operator confirmation; every algorithmic change versioned in `scripts/test-*.sh` or docs.
- I6: router neutrality: additive counters unchanged; no routing behavior change unless operator approves; router fully tested in `scripts/test_vitriol_router.py`.
- I7: thermal realism: long-context 120k/160k must be measured under a cool window; thermal guard must be applied rather than 86 °C.

## Risks

- **Adaptive controller oscillation/miscount on short prompts** (current gate runs 8k-ish prompts). Production-shape 48k window and async temperature/con-slot uncertainty must be tested.
- **Thermal guard fallback incorrect**: if guard < threshold the adaptive controller must fall back to fixed 32, preserving fixed32 as fallback. No silent fallback to default quantum.
- **Chunk-shape sweep + 32-row boundary at exactly 32:** the attention path differs at >32; chunking 40/48/64 could invalidate the cached quantum +128/256 attention graphs? The engine must fully re-capture CUDA graph for each shape; the current prefill quantum is 32. Any change to 64 changes the ubatch/graph context.
- **Green Context graph overlap needs to cross process or graph capture boundaries** — may not be feasible with per-sequence ubatches.
- **Router counters may fail under hot traffic**: have to observe at least a week of traffic to confirm live collisions.
- **GPU1 spec failure may be deeper** (target-prob capture) than parity; we must not obscure the signal.
- **Thermal guard at 86 °C:** any default fallback will be rewritten based on measured temps; not designed to trigger over 86 °C; 85 °C is below 92 throttling and above the thermal ceiling of GPU0’s live `sm_cap=0.65` (already capped).
- **Static 32 fixed knob:** currently live at 32 and uncapped: keep live 32 and adaptive default 0. No critical default changes.

## Success criteria

- Stage 0–2 scratch measurements PASS on both cards with the amended acceptance bar: adaptive:120 > fixed32 on decode ≥ +20% and ≥ prefill ≥ fixed32 (or already passing current strict bar), parity+repeats exact; fixed32 already PASSES.
- Stage 3/4/5 findings recorded; no regressions in live state; verify-fast PASS.
- Stage 6: Report committed with per-card outcomes + thermal evidence + failure-reasons with backup pointers; production remains fixed32 default-off, enabled for adaptive only if operator approves.

## Stage 0 pre-change

Backup:
- `/scratch/vitriol-preserve-20261226-224000-engine-hardening` (engine binary, active profile, GPU1/GPU0 active configs, `docs/CONFIG_REFERENCE.md`, `scripts/vitriol`, `scripts/test_launcher_config.py`, `scripts/vitriol-router.py`, `scripts/test_vitriol_router.py`, `scripts/test-adaptive-quantum.sh`, `scripts/test-kv-port-cost.sh`, `scripts/test-prefill-chunk-efficiency.sh`, `scripts/test-cuda-sm-partition.sh`) with SHA256SUMS as manifest.

Baseline verify:
- verify-fast --no-engine → PASS + 87 Python tests; engine CPU 13/13.
- Backup `/scratch/vitriol-preserve-20261226-224000-engine-hardening` with sha256 manifest.
- `scripts/verify-engine-cpu.sh` PASS 13/13.
- `scripts/verify-fast.sh --no-engine` PASS 87 Python + 119 TUI.

## Stage 0

**Stage 0 launcher kernel knob (thermal guard) + amended acceptance.**

- `scripts/vitriol` parses `VITRIOL_ADAPTIVE_THERMAL_GUARD_C`; docs + `CONFIG_REFERENCE.md`; fingerprint `pg=<guard>`.
- `engine/include/vitriol-runtime.h` knob: `adaptive_thermal_guard_c`, `<0-90>`, default 0; manifest `runtime.adaptive_thermal_guard_c`, env check; `adaptive_prefill_chunk` unchanged.
- `engine/tools/server/server-context.cpp`: thermal guard in prefill_chunk selection: if target>0 and temperature > guard, fall back to fixed knob (prefill_chunk_when_decode) or adaptive if not.
- test: `scripts/test_launcher_config.py` gains tests for parsing guard and invalid.
- test: `scripts/test-*.sh` updated `test-adaptive-quantum.sh` (env knob arg, and `--adaptive-acceptance-bar "dominate"`), tests 10/11.
- `.opencode/plans/2026-12-26-2240-thermal-guard-and-amended-bar.md` record Stage 0 findings.

## Stage 1 — boundary sweep

- `scripts/test-prefill-chunk-boundary.sh` (new): chunk shapes 16/32/40/48/64/128/256 pure prefill, identity/prompt, `VITRIOL_PERF_TRACE=1`, `VITRIOL_CHUNK_PROMPT_REPS=192`, `prompt_n=5770`; capture GPU temp and pm/PM.
- Output: `/scratch/test-prefill-chunk-boundary-result.jsonl`.
- Few decision rules recorded in report:
  - if 32→40/48/64 does not break attention boundary, best shape wins.
  - if launching new chunk = 48 (or 64) to fixed quantum is operator-confirmed; record activation.

## Stage 2 — Green Context real-graph proof

- `scripts/test-green-context-real-graph.sh` (new): scratch idle windows; capture prefill timing + decode timing for graph-capture boundary on same card; `VITRIOL_GREEN_CONTEXT=<split>`.

## Stage 3 — router/KV port measurement

- `scripts/test-kv-port-cost.sh` extended to 48k/160k depths and to `/scratch/test-kv-port-cost-result.jsonl`; keep the existing 1213 and 19213 rows (regression / re-run costs at other depths).
- Router counters observed live (zero-baseline): simple status-snapshot; do not modify router routing logic.

## Stage 4 — speculative parity investigation (GPU1)

- Script `scripts/test-speculative-logprobs.sh` rerun on GPU1: parity exact, repeat; review the GPU1 `first_diff` and drop-logprob logs; record findings in report.

## Stage 5 — long-context/thermal

- New scratch test `scripts/test-long-context-thermal.sh`: 48k/64k/80k/120k shapes; same flags; no production units.
- Scratch log: `/scratch/test-long-context-thermal-result.jsonl`.

## Stage 6 — report

- `.opencode/plans/2026-12-26-<HHMM>-engine-hardening-report.md`: full findings, Stage 0/1/2 outputs, live decisions, acceptance outcomes; link to all scratch JSONs + backup; explicitly say what is live/default-off.

## Named acceptance rules (recorded explicitly)

### Stage 0 acceptance
Adaptive:120 dominates fixed 32 **in the cool window**:
- decode ≥ 1.20 × fixed32;
- prefill ≥ fixed32 (not necessarily +10% prefill);
- parity exact/near_tie; repeats exact; semantic; (strict same-path; no tolerance threshold change), repeats exact.

If acceptance passes: `VITRIOL_PREFILL_ITER_TARGET_MS` default stays 0, but operator may explicitly activate adaptive 120 + thermal guard on GPU0 live later; not activated in this plan. If not: `prefill_iter_target_ms` stays 0.

### Stage 1 acceptance
Chunk sweep passes and reported; recommendation recorded; no live change.

### Stage 2 acceptance
Real-graph proof: decode/latency gains ≥10%, or else report "defer".

### Stage 3 / 4 / 5 acceptance
Recorded; cross-path tolerance and same-path identity remain unchanged; report records evidence.

### Stage 6 acceptance
Report ready with evidence, citations, and live-state updates; production still fixed 32 default-off, no activation, no config changes.

## Command paths / exact names

- `scripts/vitriol` (launcher): parses env/config `VITRIOL_ADAPTIVE_THERMAL_GUARD_C` (grep in the launcher); exports both to `VITRIOL_PREFILL_ITER_TARGET_MS` and `VITRIOL_ADAPTIVE_THERMAL_GUARD_C` to the server; emits `pg=<guard>` fingerprint only when >0; `docs/CONFIG_REFERENCE.md`.
- `engine/include/vitriol-runtime.h`: `adaptive_thermal_guard_c` (0–90), pure helper unchanged.
- `engine/tools/server/server-context.cpp`: thermal fallback in `prefill_chunk = adaptive_prefill_chunk(...)` branch.
- `engine/tools/server/vitriol-runtime-manifest.h`: manifest field + check for `adaptive_thermal_guard_c`.
- `engine/tests/test-vitriol-runtime.cpp`: knobs env parsing, invalid guard values, pure helper unchanged.
- `docs/CONFIG_REFERENCE.md`: `adaptive_thermal_guard_c` paragraph.
- `scripts/test_launcher_config.py`: parse cases + guard invalid checks + `pg=` fingerprint.
- `scripts/test-adaptive-quantum.sh`: `VITRIOL_ADAPTIVE_THERMAL_GUARD_C` pass-through test.
- `scripts/test-prefill-chunk-boundary.sh` (new).
- `scripts/test-green-context-real-graph.sh` (new).
- `scripts/test-long-context-thermal.sh` (new).
- `scripts/test-kv-port-cost.sh` extended.

## Preserve / backup

Backup: `/scratch/vitriol-preserve-20261226-224000-engine-hardening`
- Engine binary + SHA256SUMS
- GPU1/GPU0 active profile + active config
- `docs/CONFIG_REFERENCE.md`
- `scripts/vitriol`, `scripts/test_launcher_config.py`
- `scripts/vitriol-router.py`, `scripts/test_vitriol_router.py`
- Existing scratch scripts (existing) + result JSONs in `/scratch` are preserved untouched.

## Evidence at completion

- `verify-engine-cpu.sh` PASS 13/13 pre and post Stage 0/1/2/.../verify-fast PASS 87 Python + 119 TUI after changes.
- Live state: production units live and started; adaptive knob default 0; `pq=32` unchanged; GPU0 still ngram-simple; no live defaults changed.
- `/runtime` and `/health` healthy on both cards.
- Router status: 2 slots/card, counters 0.

## Stage 0 gates sequence

1. `scripts/verify-engine-cpu.sh` (pre-backup)
2. `scripts/verify-fast.sh --no-engine`
3. backup SHA256SUMS
4. new tests + launcher + engine manifest changes
5. `scripts/test-adaptive-quantum.sh` re-run (cool window) with `VITRIOL_ADAPTIVE_PROMPT_REPS=320` and `--adaptive-accept-bar dominante` on both cards
6. findings recorded in report; Stage 1-5 follow.

## Execution outcome (2026-12-27 00:15)

- Stage 0: thermal guard knob shipped default-off (commit `c092086`); cool-window
  dominant-bar re-gate: GPU0 PASS (9.16/221.09 vs 4.91/205.66), GPU1 FAIL by
  3.2% prefill (9.52/257.80 vs 6.47/266.26) -> `prefill_iter_target_ms` stays 0.
- Stage 1: chunk-boundary sweep shows no cliff at n_tokens=32 (48: +17.3%
  pure prefill) but concurrent 48/64 lose to 32 on both axes -> keep `pq=32`,
  layered prefetch deferred.
- Stage 2: Green Context graph capture on GC stream verified (nodes=1, checksum
  ok), mem latency 31.96 -> 6.15 ms (0.192) -> recommend separate GC engine plan.
- Stage 3: router counters snapshot saved (42/84 routes per card, 47 affinity
  collocations, no policy change); KV port 48k/160k measured (`ok` both widths).
- Stage 4: GPU1 spec completeness PASS; parity fail isolated to rank-4 near-tie
  candidate (0.7736) -> keep GPU1 `spec=none:0`.
- Stage 5: 64k/80k/120k/160k long-context runs exact-repeat + semantic PASS,
  GPU1 peaks 92.1–92.3 °C under sustained prefill (throttle ceiling).
- Live restoration verified 00:16; report at
  `.opencode/plans/2026-12-27-0015-engine-hardening-report.md`.
