# Post-split hardening, prefill speed, GPU utilization and telemetry accuracy — plan

Date: 2026-12-25 15:50 CET. Mode: PLAN (research-first; only Markdown changed).
Status: **DONE (2026-12-25 17:10)** — report:
`.opencode/plans/2026-12-25-1710-prefill-telemetry-gpu-utilization-report.md`.
Stages 1/2/4/5/6 implemented + verified; Stage 3 ubatch sweep kept 256 (shared
table replication deferred), Stage 7 deferred decisions documented.
Related: `.opencode/plans/2026-12-25-1520-cross-gpu-split-report.md` (split cutover),
`.opencode/plans/2026-12-25-1450-cross-gpu-single-server-plan.md` (split plan),
`.opencode/plans/2026-12-25-1350-deep-decode-regression-plan.md` (banded decode),
`.opencode/plans/2026-12-25-1245-hardening-and-dashboard-research.md` (dashboard ideas).

## 0. TL;DR — fix these first

1. **Prefill is catastrophically re-doing cached work.** Live tasks 2037/2044 both
   restored ~83k tokens, matched ~82.7k, then failed on a **402-token overshoot**
   because the restored state has only 1 in-memory checkpoint (`checkpoint ring not
   persisted`) and fell into `forcing full prompt re-processing`. Both prompts
   (~116k tokens each) re-prefilled from 0. Persisting the checkpoint ring is the
   single biggest prefill win.
2. **Dashboard telemetry is wrong in three independent ways:** `/slots`
   `n_prompt_tokens` is *processed-so-far* (`prompt.tokens.size()`), not the prompt
   total (TUI shows ~99% at real progress 0.45); `/metrics` counters/gauges only
   update at completion and `requests_processing` reports **0 while 2 slots are
   processing**; TUI live-decode parser waits for a `(live)` line this engine does
   not emit, while the engine emits `n_gen = … tg = …` only after `n_gen >= 100`.
3. **The two GPUs are used serially, not concurrently.** During live two-slot
   prefill, 1 Hz samples alternate `GPU0 99% / GPU1 0%`, then `GPU1 100% / GPU0 0%`.
   The layer split is a sequential chain; each 256-token ubatch traverses
   GPU0 → GPU1 → GPU0 → GPU1 → GPU0 → GPU1 (5 cross-hops, **23 graph splits**).
   Quick wins: larger ubatch, replicate the tiny shared Escha/loop tables per
   device to cut splits/copies, then two-in-flight ubatch stage pipelining for a
   real ~1.6× concurrent-slot uplift (theoretical ceiling with GPU0 capped 0.65 is
   `(T0+T1)/max(T0,T1) = (1.54+1)/1.54 = 1.65×`).

---

## 1. Live evidence gathered (2026-12-25 15:12–15:35 CET, production split server)

- `vitriol-server.service` active: PID 1912244, `-ts 12,13 -c 737280 --parallel 4
  --kv-unified-per-slot 184320 --ubatch-size 256`; slots 0–3 × 184,320; GPU0
  7,930 MiB used / 3,999 free, GPU1 8,390 / 3,542.
- Live `/slots`: slots 1 and 2 processing tasks 2037 / 2044. At 15:35 slot 1
  `n_prompt_tokens=49,946`, `n_prompt_tokens_processed=49,690`, `cache=0`; slot 2
  48,923 / 48,667. Log progress is `0.45` / `0.52` at the same instant, i.e. the
  real task totals are ~111k–116k tokens, **not** ~50k.
- Log at task launch (server-relative 13.44.698):
  `restored state overshoots the match (overshoot = 402, growth = 402), trying
  checkpoint ring` →
  `prompt cache: checkpoint search (n_past = 82708, slot_prompt = 83110, pos_min =
  83109, pos_max = 83109, pos_min_thold = 81684, checkpoints = 1)` →
  **`forcing full prompt re-processing due to lack of cache data`**.
  The prompt had an exact 82,708-token prefix in the restored state.
- Both slots then prefilled concurrently at ~100–102 t/s each (aggregate ~200
  t/s) from 13:44 to 22:39 server time (~9 min for ~50% → ~17 min per pair).
  GPU utilisation over 4 s alternated between 99–100% and 0–14% per card.
- `/metrics` at the same time: `requests_processing 0`,
  `prompt_tokens_total 19`, `prompt_seconds_total 0.2823`,
  `prompt_tokens_seconds 0`, `predicted_tokens_seconds 0`,
  `prompt_tokens_cached_total 0`, `n_busy_slots_per_decode 1.93`. These values
  describe only the earlier 19-token smoke task (task 78).
- TUI process 1929873 is running the rebuilt binary (correct version), so this is
  a data/parsing problem, not an old-binary problem.

---

## 2. Source findings (exact locations)

### 2.1 Cache reuse / checkpoint ring
- `common_prompt_checkpoint` (`engine/common/common.h:1197`) stores
  `data_tgt` / `data_dft` / `data_spec` byte blobs; the ring is
  `slot.prompt.checkpoints` (`engine/tools/server/server-task.h:612`) — **RAM
  only**.
- Restore path creates at most one synthetic checkpoint covering the restored
  state: `server-context.cpp:2152-2160` (`if (checkpoints.empty() && n_tokens >
  0) create_checkpoint(slot, 0, pos_min, pos_max)`).
- Overshoot gate: `server-context.cpp:3890-3985`. For SWA/hybrid memory
  (`COMMON_CONTEXT_SEQ_RM_TYPE_FULL`) a restored state is accepted only when
  `overshoot == 0`; otherwise it searches the ring
  (`std::find_if` at `:4000`) for a checkpoint with `pos_max <= pos_next` and
  `pos_min < pos_min_thold || pos_min == 0`. With one checkpoint at ~83k and
  threshold 81,684, no match → **full reset** (`:4029-4035`).
- Slot save/restore handlers (`server-context.cpp:2900-3025`) use only
  `llama_state_seq_save_file` / `load_file`, which do **not** serialize the ring.
  The autosave sidecar (`scripts/lull_slot_persist.py`) calls the same
  `/slots/:id?action=save|restore` endpoints, so every restart loses the ring.
- Tool-schema changes between Codex turns (this session skipped
  `namespace(codex-apps)` ×19 + `web_search`, `r2c_warn_ski`) change the prompt
  length by hundreds of tokens and make "restored state overshoots" common — so
  this is not a one-off.

### 2.2 Telemetry inaccuracies
- **Prefill denominator:** `server_slot::to_json`
  (`server-context.cpp:777`) sets `n_prompt_tokens = prompt.tokens.size()`. During
  prefill `prompt.tokens` is extended only as tokens are queued/processed
  (`:4227 push_back(cur_tok)`), so it grows from cached prefix upward; the true
  task total is `task->n_tokens()`. Log progress uses
  `prompt.n_tokens()/task->n_tokens()` (`server-context.cpp:691`).
- TUI treats `n_prompt_tokens` as `SlotSnapshot::filled` and
  `prefill_percent() = (processed+cached)/filled` (`poller.rs:398-441`,
  `model.rs:106-118`) → 49,690/49,946 = 99.5% while truth is ~45%.
- **`/metrics` stale during long work:** `prompt` is credited only by
  `metrics_flush_prompt()` (`server-context.cpp:4795`), called only when a batch
  `has_output` (final prefill chunk) or all slots idle (`:4852`). `predict` is
  credited in `metrics_on_prediction()` at completion (`:4862`). `cached_metrics`
  is refreshed at the task boundary (`:5314`), and `requests_processing` is only
  populated in the queued `SERVER_TASK_TYPE_METRICS` path (`:2867-2874`) which
  the cached `/metrics` route bypasses (`:5458-5493`).
- **Live decode speed:** TUI `parse_decode_speed()` (`poller.rs:506-556`) looks
  for `" tokens per second (live)"`; the tree emits
  `n_gen = … tg = … t/s, tg_3s = …` (`server-context.cpp:665-683`), and only
  when `stats.n_gen >= 100`. `parse_decode_t_s()` reads the last completed
  `eval time =` sticky across slots.
- **TUI prefill card** shows only `prefill X% · filled/window · N new`; it has no
  accurate total, elapsed, or per-slot prefill rate.

### 2.3 GPU utilization / prefill cost
- Sequential split graph: `llama_context::graph_compute` →
  `ggml_backend_sched_graph_compute_async` (`llama-context.cpp:2646`);
  `ggml_backend_sched_compute_splits` (`ggml-backend.cpp:1703-1900`) executes
  splits in order and synchronizes on backend switches / input copies. Each
  `llama_decode` runs graph(s) for the current ubatch then returns; server's
  `update_slots` (`server-context.cpp:3322-3445`) builds one batch per iteration
  (fair-share cap per slot = `n_ubatch`, default 256, `:4200-4220`) and processes
  per-seq ubatches sequentially. Hence GPU0 and GPU1 alternate rather than
  overlap.
- Shared tiny tables: `escha_lut` (65,536 entries), `escha_dep_k2/k3` (16×256),
  `loop_res_query` are created once at `inkling2.cpp:160-167`, land on the output
  device, and are consumed by MoE ops on both devices. The earlier CUDA
  cross-device exemption (`a776afe`) leaves per-split input copies; graph splits
  measured 23 vs 6 expected stage boundaries.
- GPU0 has `VITRIOL_GPU_SM_CAP=0.65` (green context), GPU1 1.0; fingerprint
  `smcap=0.65,1.0`, but the positive SM-cap INFO line is filtered because
  `GGML_LOG_INFO` maps to `LOG_LEVEL_TRACE` while server verbosity is 3
  (`engine/common/log.cpp:485-502`); only warnings appear.
- `VITRIOL_PIPELINE_PARALLEL` (`llama-context.cpp:459-486`) sets scheduler
  `n_copies=4` (`ggml-backend.cpp:1927`); R2 measured 5.6 GiB CUDA0 + ~15 GiB
  host pinned buffer explosion, so it is off for looped archs.
- Current profile: `ubatch_size=256`, `ctx_checkpoints=8`, `cache_ram=2048`,
  `cache_idle_slots=off`, `vram_cells=0`, `parallel=4`, `slot_context=184320`.
- Free VRAM is ~3.5–4.0 GiB per card; buffer sizes 304/427 MiB compute,
  3,958.92/4,428.81 MiB model.

### 2.4 Other opportunities already identified
- `AGENTS.md:22-33` still asserts "Never pool the two cards for one token stream"
  and "One card holds the model" — stale versus live split.
- Profile switching: `profiles_load` copies config without an active-profile
  marker (`scripts/vitriol:1050-1096`); `vitriol_profile_switch` restarts two
  units in one `systemctl` call (`scripts/vitriol:1119`), which the host's
  single-unit polkit rule can deny; no `split` alias.
- Router code still supports two upstreams (keep for rollback), but live config
  is single `split`; `docs/vitriol-router.md`, `scripts/router.toml.example`
  and `scripts/systemd/vitriol-router.service` still describe GPU1+GPU0 lanes.
- Installed `/etc/systemd/system/vitriol-server.service` description says
  "dual-slot"; repo unit sources differ (`systemd/user/vitriol-server.service`
  "single-slot", `scripts/vitriol-oom-hardening.sh:69` generic). No canonical
  tracked system unit.
- Multi-slot deep decode: `build_attn_banded_rel` (`llama-graph.cpp:3328-3455`)
  returns `nullptr` when `ub.n_seqs_unq != 1` (both contiguous and explicit-pos
  paths); `set_input_pos_kv` (`llama-kv-cache.cpp:2084-2106`) only marks one
  sequence; `per_seq` is limited to `n_tokens > 8`
  (`llama-memory-hybrid.cpp:93`, `llama-memory-hybrid-iswa.cpp:92`). So any
  multi-slot decode batch falls to the dense pool-wide bias path.
- `vitriol serve --plan` (`scripts/vitriol:3028-3076`) approximates
  weights/KV/pp by raw `tensor_split` share; wrong for looped Inkling2
  (4/4 full-attn visits is not the physical-layer split; output head and visits
  matter). Calibrator `gguf.rs` already has a per-tensor catalog; `ModelInfo`
  lacks loop metadata (`num_loops`, `loop.core_start/end`,
  `attention.sliding_window_pattern`).
- No automated restore-across-topology gate (`scripts/test-split-gpu.sh` only
  tests parity/depth/memory).
- PCIe query supported on host:
  `nvidia-smi --query-gpu=pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max`
  → `0,3,3,16,16` / `1,3,3,16,16`; TUI `nvidia.rs` doesn't query it.
- Checkpoint ring persistence and `--cache-idle-slots` were deferred; per-slot
  KV defrag has no implementation in this tree (`grep defrag` empty) because the
  banded `use_pos` path handles fragmented single-seq cells.

---

## Invariants

1. **I1 — Cache correctness:** restored/checkpointed states never change greedy
   outputs; golden sha256 `d70d53cc5f3acfddefd9cad24e8eb98325e484ccc0682a70781ec2e8ada1c31e`
   stays identical; checkpoint/ring entries are invalidated on model, build,
   quant, context-layout or position mismatch.
2. **I2 — Telemetry truth without blocking:** `/metrics` remains non-blocking
   (served from cache, no queue wait); new live fields reflect active slots;
   prefill % uses true prompt total; existing metric names/meanings are not
   silently broken (additions/aliases allowed, document semantics).
3. **I3 — GPU split safety:** GPU1 stays uncapped (`1.0`); GPU0 stays capped at
   `0.65` unless the operator explicitly changes it; weights remain one copy
   (only tiny shared tables may be replicated); each GPU keeps ≥1 GiB free at
   4 × 184,320 all-VRAM; no fail-closed reserve/alloc errors.
4. **I4 — Fallback:** pipeline/overlap code must degrade to the current serial
   sequential path for one active slot or on any unsupported shape/error, with
   identical outputs.
5. **I5 — Non-looped identity:** layer-split topology helpers, planner, and
   observability yield legacy identities for non-looped archs; looped math is
   pure/shared and unit-tested.
6. **I6 — Router/profile invariants:** single-upstream routing policy unchanged
   (36 router tests stay green); profile switching issues one `systemctl` unit
   per call; `alias = Lapis Occultus` preserved; live config matches canonical
   split profile.
7. **I7 — Log/TUI compatibility:** existing timing lines, TUI concise one-row-
   per-slot behaviour, and fingerprint parsers continue to work; new fields are
   additive; `/usr/bin/...` log readers keep working.
8. **I8 — Bounded disk/memory:** checkpoint ring sidecars and slot files are
   bounded and counted by `cache_max_gb`/sidecar pruning; old slot `.bin` files
   remain loadable; no unbounded checkpoint growth.
9. **I9 — Rollback:** old GPU0 lane configs/units/backups remain until 48 h
   after cutover (2026-12-27 15:12 CET) or explicit retirement; env rollbacks
   (`VITRIOL_INKLING_BANDED_DECODE=0`, `VITRIOL_PIPELINE_PARALLEL=0`,
   `VITRIOL_GPU_SM_CAP`) remain available.
10. **I10 — Self-sufficiency:** no hardcoded Inkling-specific layer/KV constants
    in planner/engine paths; topology math derives from GGUF metadata / runtime
    model state and is shared between engine, calibrator and tests.

---

## Stages

### Stage 1 — P0: persist the checkpoint ring (fix re-prefill catastrophe)

Scope: engine server + sidecar compatibility, no model math changes.

1. **Ring sidecar format** next to slot file, e.g. `slot0.bin.ckptring`
   (versioned binary/JSON header + length-prefixed blobs for each checkpoint's
   `data_tgt`, `data_dft`, `data_spec`, `n_tokens`, `pos_min`, `pos_max`,
   `id_task`). Keep existing `llama_state_seq_save_file` `.bin` format untouched
   (backward compatible); write in `SERVER_TASK_TYPE_SLOT_SAVE` when ring is
   non-empty, read/validate in `SERVER_TASK_TYPE_SLOT_RESTORE`; atomic write
   (`tmp` + rename); remove sidecar on slot erase; treat malformed/mismatched
   sidecars as absent with a warning (never fail restore).
2. **Bound the ring:** measure real checkpoint blob sizes at `ctx_checkpoints=8`
   first; add a per-slot ring disk cap (env knob, e.g.
   `VITRIOL_CKPT_RING_MAX_MIB`, default ≤512 MiB; drop oldest checkpoints past
   cap) and count sidecars in disk-retention scan (`slot*` prefix). Add sidecar
   handling in `scripts/lull_slot_persist.py` if it enumerates files/retention.
3. **Restore policy:** when base state restores and ring sidecar loads, keep
   checkpoints with `pos_max <= restored tokens`; ensure the existing synthesized
   checkpoint does not duplicate an entry; preserve the checkpoint search
   invariants (`pos_min`, `pos_max`, `[TAG_PROMPT_LOGITS]`).
4. **Also fix ring creation coverage:** verify that ordinary prefill creates
   user-start / `checkpoint_min_step` checkpoints when `ctx_checkpoints=8` (live
   task 2037 had `checkpoints = 1` after restore); add a formatted log of ring
   entry ranges on restore at debug level.
5. **Rollback/diagnostics:** ring failures never break normal restore; add
   metric/log for restored ring count; env to disable persistence
   (`VITRIOL_CKPT_RING_PERSIST=0`).

Tests/gate:
- New pure serialization unit test (`test-ckpt-ring.cpp`) for encode/decode/
  corruption/version/limits.
- Extend `scripts/test-pure-append.sh` or new `scripts/test-slot-ring.sh`:
  fill ~8–16k prompt on split server (or single GPU) to force multiple
  checkpoints, `POST /slots/0?action=save`, restart server, send a prompt whose
  common prefix is ~400 tokens shorter (exact live repro), assert log does not
  say `forcing full prompt re-processing`, prompt processed ≈ checkpoint tail
  not full prompt, greedy output matches golden.
- Compatibility: old `slotN.bin` without sidecar loads as today.

Acceptance: live restart with existing slash-cache states either uses restored
ring or produces ring sidecars; a shorter prefix divergence prefills only the
tail after the nearest checkpoint; no correctness change; commits per stage.

---

### Stage 2 — P0: make dashboard telemetry truthful

Server changes:
1. **`/slots` fields:** add `n_prompt_tokens_total` = true task prompt count
   (`ptask->n_tokens()` / appropriate task field), keep `n_prompt_tokens`
   (current filled/queued prefix) for compatibility and document both; expose
   live `prompt_tps` and `decode_tps` / elapsed from `server_slot_stats` if not
   already cheap (or a `progress` object). Update `test_kv_keep_only_active.py`
   / slot JSON tests.
2. **`/metrics` live values:**
   - Fix cached `/metrics` refresh so `requests_processing` is computed from
     active slots (not only the queued task path), and `requests_deferred` from
     queue size, updated in `callback_post_update_slots` (`server-context.cpp:5314`).
   - Keep committed counters (`prompt_tokens_total`, `prompt_seconds_total`,
     `tokens_predicted_total`, …) as-is, but add non-blocking live gauges derived
     from active slots/queued prompt state:
     `llamacpp:prompt_inflight_tokens`, `llamacpp:prompt_inflight_seconds`,
     `llamacpp:prompt_live_tokens_per_second`,
     `llamacpp:decode_live_tokens_per_second` (or equivalent names; include
     `vitriol:` mirror via existing mirror logic), and make
     `requests_processing` correct. Do not add queue waits or synchronous
     `llama_synchronize` to scrapes.
   - Alternatively update `prompt_bucket` at batch granularity if safe; either
     way verify scrape latency stays <~10 ms during long prefill.
3. **Slot log cadence:** keep 1410 one-row-per-slot format; remove/replace
   `if (stats.n_gen < 100) return;` in `print_timings_tg` with time-based gate so
   short generations still emit live `tg`; optionally include slot id in first
   timestamp/log line already present.
4. **TUI (`vitriol-tui`):**
   - `model.rs`/`poller.rs`: parse `n_prompt_tokens_total`; use it as
     `prefill_percent` denominator (fallback old `n_prompt_tokens` for old
     servers); distinguish filled KV (`n_prompt_tokens`) from task total.
   - Replace dead `" tokens per second (live)"` parser with the actual
     `n_gen = …, tg = …` line (or new server line) + freshness by offset; keep
     completed `eval time` sticky value labelled separately; show live decode
     and live prefill rate/elapsed if available.
   - Engine card slot rows: show accurate `prefill X% · done/total` (e.g.
     `prefill 45% · 53k/117k · 101 t/s`) and decode rate; tests with captured
     live `/slots` JSON + log fixtures.
5. **Docs:** update `docs/inference-telemetry.md` / `docs/CONFIG_REFERENCE.md`
   metrics table for new fields and semantics.

Acceptance: during a live prefill, `/slots` percent matches log `progress`
within 1%; `/metrics` shows `requests_processing=2`, nonzero live prompt tokens/
rate; TUI shows ~45% not 99%; live decode rate non-zero during generation
(including <100 generated tokens); all Rust tests + server tests green; no
scrape stall.

---

### Stage 3 — P1: prefill / GPU utilization quick wins (scratch-gated)

3.1 **Ubatch-size sweep (no code first):** run `scripts/test-split-gpu.sh`
variants at `ubatch` 128/256/512/1024 (same 4 × 184,320, all-VRAM, `-ts 12,13`),
measure one-slot and two-slot prefill at 4.7k and ~20–30k depth, decode at depth,
compute/model buffer size, free MiB; require ≥20% prefill gain or keep 256;
memory ≥1 GiB free each; parity MATCH. Update split profile only if pass.
Note server fair-share chunk per slot = `n_ubatch`, so larger ubatch halves
weight passes and syncs; watch attention O(ub × kv) cost and compute buffers.

3.2 **Replicate shared tiny tables to remove cross-device copies/splits:**
`escha_lut`, `escha_dep_k2`, `escha_dep_k3`, `loop_res_query`
(`inkling2.cpp:160-167`) are single output-device tensors consumed by GPU0 and
GPU1 Escha/loop ops. Create/keep a small device-local copy per GPU (millions of
bytes at most; explicitly exempt tiny shared tables from I3's one-weight-copy
rule), point each visit's graph ops at the local copy, and remove/retain the
C0 cross-device exemption (`ggml-cuda.cu:5823`) once verified. Check
`GGML_SCHED_DEBUG=2` / log `graph splits` drops from 23 toward the ~6 hop
boundaries; parity golden; memory delta negligible; unit tests for helper that
enumerates replicated shared tables.

3.3 **SM-cap visibility** (also used in Stage 5): confirm GPU0 0.65 actually
applied (see Stage 5b); do not change cap.

Acceptance gate output committed to report; if no measurable gain, revert code
and record rationale.

---

### Stage 4 — P1: actually overlap the two GPUs on concurrent work

Problem statement: current split executes GPU0 stage then GPU1 stage for one
ubatch at a time; `compute_splits` serializes splits and syncs on backend
switches; two-slot prefill alternates 100%/0%. Target is **pipeline overlap** of
independent ubatches (two active slots prefilling, or multiple slots decoding),
not tensor-parallel and not duplicating the model.

4.1 **Trial existing scheduler path:** scratch run with
`VITRIOL_PIPELINE_PARALLEL=1` plus Stage-3 ubatch choices and
`GGML_SCHED_DEBUG=2`; quantify buffer sizes (previous R2: 5.6 GiB CUDA0 + 15 GiB
host pinned for ubatch 256), find dominant allocation (copies vs graph reserve);
test whether capping `GGML_SCHED_MAX_COPIES` (4→2) or limiting pipeline to
prefill reduces it to fit. If it fits and improves 2-slot prefill, adopt behind
env/default gate; else document rejection evidence.

4.2 **Two-ubatch stage ping-pong (if 4.1 insufficient):** design an explicit
two-in-flight ubatch pipeline for concurrent slots:
- Keep two graph results / hidden-state buffers and per-slot KV ordering; issue
  stage splits (GPU0 stage / GPU1 stage) alternating between ubatch A and B using
  backend events so GPU0 computes B's next stage while GPU1 computes A's current
  stage; sequence state updates must commit in order per slot; fallback serial
  when only one ubatch or unsupported shape.
- Start with prefill paths (ubatches already per-seq for Inkling2, natural A/B
  units) then extend to multi-slot decode (per-slot single-token ubatches) if it
  passes.
- Acceptance: two concurrent ~4.7k prefills aggregate ≥1.6× current sequential
  aggregate (theoretical 1.65× with 0.65 cap; compare against same ubatch/mode
  baseline); both GPUs show sustained concurrent activity; each slot output
  matches golden; single-slot latency unchanged ±5%; memory ≥1 GiB free each.
  Time-box prototype; if not viable, record the blocker and keep serial path.

4.3 **Re-balance `-ts` for the 0.65 cap (after/with Stage 4):** candidate
boundaries from visit math: `11,14` gives GPU0 0-10 (11 phys, 21 visits, **1**
full-attn visit) vs GPU1 13 phys (27 visits, **7** full-attn visits): +~400 MiB
weight and ~+2.5 GiB full-attn KV on GPU1 → estimated GPU1 used ~11.3 GiB
(~0.9 GiB free), GPU0 ~4.9 GiB; 5 hops; ideal pipeline balance improves
(21/0.65=32.3 vs 27 instead of 24/0.65=36.9 vs 24). `10,15` gives 18 visits on
GPU0 / 30 on GPU1 and leaves ~0.5 GiB on GPU1. **Gate:** only adopt if ≥1 GiB
free on both cards, no reserve/falloc errors, parity MATCH, 4-slot concurrent
aggregate not worse, single-stream/deep decode ≥5% better; otherwise keep
`12,13` and record rejection (VRAM/KV imbalance). This is a scratch experiment,
not a profile edit.

---

### Stage 5 — P0/P1 hygiene, observability, planner, gates, split-aware TUI

5.1 **Docs/profile/router/units:**
- `AGENTS.md` host section: supersede "Never pool…" with the proven Inkling2
  looped layer split (`-ts 12,13`, 5 residual hops, 35 t/s shallow / 27.8 t/s
  @4.95k, 4-slot all-VRAM KV; PHB rules out tensor-parallel; old two-lane
  retired for Inkling2, other profiles guidance stays historical). Update the
  operating point/profile reference.
- `docs/OPERATIONS.md`: live topology (single split server 8281, router 8279
  single upstream, autosave, civilis), rollback commands; update
  `docs/CONFIG_REFERENCE.md` for split profile, `cache_idle_slots=off`,
  `VITRIOL_PIPELINE_PARALLEL`, metrics changes.
- `docs/vitriol-router.md` + `scripts/router.toml.example`: add "single-upstream
  (split) mode" as the live config; mark priority/spill/`session_ttl_s`
  spreading as legacy/two-upstream fields (keep code + 36 tests for rollback);
  update `scripts/systemd/vitriol-router.service` description.
- Unit descriptions: update `systemd/user/vitriol-server.service`,
  `scripts/vitriol-oom-hardening.sh`, and add/canonicalize tracked
  `scripts/systemd/vitriol-server.service` if desired; refresh installed
  `/etc/systemd/system/vitriol-server.service` Description (operator step/sudo
  or setup script).
- Profile first-class: add alias `split` → `kintsugi-inkling2-split`; write
  `~/.vitriol/active-profile` on profile load/switch; make TUI
  `profile::active_name` prefer it when matching profile config exists (fallback
  exact config match); fix `vitriol_profile_switch` to issue one `systemctl`
  per unit (server then autosave) instead of one multi-unit command; add tests
  for marker parsing and switch dry-run; update docs that edits belong in the
  profile, not `~/.vitriol/config`.

5.2 **Engine split/SM-cap observability:**
- Extend `llama-layer-split.h` with a pure stats helper: per device physical
  layers, visits, full-attn visits, output head, hops; non-looped identity;
  tests for 12/13, 11/14, non-looped.
- Emit one visible `LLAMA_LOG_INFO` topology line at model load (per-device
  counts, hops, output device).
- SM cap status: make `ggml_cuda_get_green_context` record requested/effective/
  applied/target/total/fallback reason; expose via a generic optional backend
  proc/API (avoid uninitialized `ggml_backend_dev_props` struct churn; prefer
  `ggml_backend_reg_get_proc_address` or zero-initialized extension) and include
  it in `/props` `"split"` object alongside topology + per-device weights MiB.
  Add test/gate grep for `SM cap 0.65` applied on device 0 and device 1 uncapped;
  confirm log visibility fix uses `LLAMA_LOG_INFO`/server line (not hidden
  `GGML_LOG_INFO`).

5.3 **Split-aware `vitriol serve --plan`:** extend `libvitriol` GGUF metadata to
read loop keys (`%s.num_loops`, `%s.loop.core_start`, `%s.loop.core_end`,
`%s.attention.sliding_window_pattern`) and per-physical-layer weight bytes from
`tensors`; add a pure `split-plan` computation + JSON/CLI output used by
`scripts/vitriol` PLANPY. Report per card physical layers, visits, full-attn KV
slots, weights, KV estimate, pp floor, free/need, verdict; fallback old
heuristic if calibrator lacks support; no hardcoded model constants. Tests:
Rust unit fixture matching Inkling2 geometry (12/12 phys, 24/24 visits, 4/4
full-attn, ~3958.9/4428.8 MiB, output on card 1); launcher gate sample
`--plan --dry-run` exit 0/2.

5.4 **Gates (`scripts/test-split-gpu.sh` + new ones):**
- Restore-across-topology test: single-GPU 1-slot `-c 184320 --parallel 1
  --kv-unified-per-slot 184320` all-VRAM (fits: ~8.19 GiB weights + ~1.7 GiB KV),
  prefill a prompt, `POST /slots/0?action=save`, stop; start split 4-slot
  `-ts 12,13`, `POST /slots/0?action=restore`, same prompt `cache_prompt=true`,
  assert cached tokens reused, golden parity, no errors; run with ring sidecar
  test too.
- PCIe-under-load check in test: sample
  `nvidia-smi --query-gpu=pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max`
  while a ~4.7k prefill is active; fail if gen.current < gen.max or width
  drops below max (host reports gen 3 / x16 for both cards).
- Topology parse tests for layer-split stats, SM-cap parse list mismatch edge
  cases, banded multiseq test.

5.5 **TUI per-GPU split card + PCIe:**
- Extend `nvidia.rs` query/parser with PCIe gen/width current/max
  (`GpuSnapshot` fields + tests; host verified fields).
- Parse `/props.split` into `GenSnapshot` (`SplitSnapshot`: per-device layers,
  visits, full-attn KV, weights, cap requested/applied/target/total, output
  device, hops; tolerant if absent/old server).
- `render_gpu`: add split lines (e.g. `Split: 12L · 24v · 4 KV · cap 0.65 ✓
  (36/56 SM)` / `uncapped`), PCIe `Gen3 x16`; adjust `render_gpu` fixed row
  heights / `render_dashboard` layout so rows fit; tests with fixture snapshot
  and old single-GPU snapshot (omitted gracefully).

---

### Stage 6 — P2: multi-slot deep decode banded fallback

Findings: multi-seq decode ubatches (`n_tokens <= 8`, `per_seq=false`) force
banded attention off because `get_n_kv_pos_contiguous` requires
`n_seqs_unq == 1` and the `use_pos` path also rejects multi-seq
(`llama-graph.cpp:3367`); `set_input_pos_kv` cannot represent per-seq ownership
in a unified stream (`llama-kv-cache.cpp:2084`). Fix options:
- **6a (default, low risk):** make `llama-memory-hybrid(-iswa)::init_batch`
  force per-seq ubatching for Inkling2 decode when multi-seq **and banded decode
  is relevant** (either always, or above a depth threshold using sequence max
  positions), so each ubatch is single-seq and banded engages. Measure 2/4-slot
  concurrent decode at shallow and deep depth vs current dense batch; if
  per-seq loses shallow batching throughput, use depth threshold or accept
  measured trade-off; test log contains no `[banded] dense … n_seqs_unq=2`
  during decode and outputs match.
- **6b (if needed):** kernel/graph extension for multi-seq banded with per-query
  ownership/sequence cell masks (bigger; only if 6a regresses).
- New `scripts/test-banded-multiseq.sh` (or extend `test-banded-decode.sh`) with
  two slots, `VITRIOL_INKLING_BANDED_LOG=1`, parity check, throughput sanity.

---

### Stage 7 — Deferred/cleanup after gates

- **`--cache-idle-slots`:** split profile has `cache_idle_slots = off`; run a
  scratch experiment with `on` (4-slot, cache_ram 2048) measuring host RAM/swap,
  prompt-cache protection/evictions, sidecar restore compatibility, and decode
  /prefill; likely keep `off` on 16 GiB host because full slot states exceed
  RAM cache; document rationale and config knob.
- **Per-slot KV defrag:** no defrag implementation exists; explicit-position
  banded path (`use_pos`, `llama-graph.cpp:3353-3446`) already handles
  fragmented/single-seq layouts. Add a fragmented-layout regression test; close
  as unnecessary unless a gate shows dense fallback/slowdown, in which case
  revisit.
- **R5 old-lane retirement:** after 2026-12-27 15:12 CET (48 h rollback window)
  remove/archive `/home/randozart/vitriol-gpu0` config dir,
  `/scratch/kvtier-inkling2-gpu0`, disabled GPU0 units/autosave (single-unit
  systemctl, operator confirm), stale `/scratch/*.bak-*` only after explicit
  confirmation; keep multi-upstream router code/tests; clean live router.toml
  comments. Verify `systemctl list-unit-files` has no enabled gpu0 lane.

---

## Suggested commit/deploy sequence

1. Stage 1 + Stage 2 (P0 prefill cache + telemetry) — test in scratch, commit
   each separately; deploy restart once (note: current live tasks 2037/2044 will
   be dropped/re-prefilled once; operator already authorized server kills; do it
   when ready).
2. Stage 5.1 (docs/profile/router/units) — pure docs/launcher, commit.
3. Stage 3 (ubatch sweep, shared-table replication) — scratch gates first;
   adopt proven profile/code bits; commit.
4. Stage 4 (pipeline trial/prototype, optional rebalance) — scratch gates;
   commit each proven piece; if Stage 4.2 is large, split into its own plan lap.
5. Stage 5.2–5.5 (observability, planner, gates, TUI split card) — commit each.
6. Stage 6 (multi-seq banded) — scratch gate; commit.
7. Stage 7 cleanup after rollback window.

## Verification checklist (functional/timing gates, no long benchmarks)

- Golden parity sha256 unchanged across all stages (single-slot, 2/4 slots,
  augmented prefix, restore-across-topology).
- Engine tests: `test-layer-split`, `test-sm-cap`, `test-slot-log`, new
  `test-ckpt-ring`; server Python metrics/slot tests; `test-split-gpu.sh`
  (2/4 slots + restore + PCIe + topology/SM logs); banded decode and multiseq
  tests; TUI `cargo test`; router 36 tests; `scripts/vitriol --plan` dry-run;
  `bash -n scripts/vitriol`, `python3 -m py_compile lull_slot_persist.py`.
- Live checks after deployment: `/slots` true prefill %, `/metrics`
  `requests_processing` and live rate, TUI dashboard accurate, no reserve/alloc
  errors, GPU free ≥1 GiB, 4 slots × 184,320 healthy, router/civilis green.
