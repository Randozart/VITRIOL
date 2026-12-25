# Prefill cache reuse, telemetry truth, GPU overlap and split hardening — report

Date: 2026-12-25 17:10 CET. Plan:
`.opencode/plans/2026-12-25-1600-prefill-telemetry-and-gpu-utilization-plan.md`.

## Outcome summary

All planned stages were investigated and executed; the two catastrophic live
problems (re-prefilling cached prompts after restart and wrong dashboard
telemetry) are fixed and deployed, and the split server now has scheduler
pipeline-parallel overlap enabled (measured ~9% faster decode / concurrent
prefill; GPU1 still has ~2.5 GiB free).

Live now: `vitriol-server.service` on split profile (`-ts 12,13`, 4 × 184,320,
all-VRAM KV, pipeline parallel on), GPU0 8,194 MiB used / 3,735 free (SM cap
0.65 **applied**: 18 of 28 SMs), GPU1 9,416 / 2,516 free (uncapped);
`vitriol-autosave.service`, `vitriol-router.service` and
`civilis-gateway.service` active.

Commits: `820ba5a` (Stage 1 ring sidecar), `2370925` (Stage 2 telemetry),
`740ff9d` (periodic checkpoints), `5bdfac9` (Stage 6 multi-slot banded),
`ea0a802` (Stage 4/5b pipeline + split/SM-cap observability), `6bccf9e` (TUI
split/PCIe card + marker), `3f249ff` (docs/profile/launcher/planner/gates),
`8cf2a7d` (llama.h format cleanup), `edffca0` (profile diff exact-match).

## Stage 1 — persisted checkpoint ring (fixes full re-prefill)

Root cause confirmed from live tasks 2037/2044: a restored 83,110-token state
matched 82,708 tokens but failed on a 402-token overshoot because the in-memory
ring had one synthetic checkpoint and the ring was never persisted; the server
logged `forcing full prompt re-processing` and re-prefilled ~116k tokens per
slot from zero.

Changes:
- `engine/tools/server/checkpoint-ring.h`: versioned, length-prefixed,
  bounds-checked sidecar format (`VITRIOL-CKPT-RING`, v1), max 1024 entries,
  trim-oldest budget helper. Unit test `test-ckpt-ring.cpp` (6 tests/27
  assertions, all pass).
- `server-context.cpp`: slot save writes `<slot>.bin.ckptring` atomically
  (`.tmp` + rename; streaming blobs, bounded by `VITRIOL_CKPT_RING_MAX_MIB`
  default 512; `VITRIOL_CKPT_RING_PERSIST=0` disables; slot erase removes it);
  restore rehydrates only entries valid for the restored token count; startup
  log reports restored ring count.
- **Periodic checkpoint retention** (`740ff9d`): mid-prompt checkpoints are no
  longer skipped between user starts; spacing still enforced by
  `checkpoint_min_step`, so the ring has rollback points every min-step as the
  launcher comments intend.

Gate (scratch, single GPU): 4,604-token prompt saved; ring sidecar produced;
restart + restore; 80-token-shorter prompt restored from ring checkpoint:
`cache_n=2560`, `prompt_n=1971`, no `forcing full prompt re-processing`.
Combined with cross-topology gate below: same behavior across single-GPU →
split.

## Stage 2 — dashboard telemetry truth

Server:
- `/slots` now exposes `n_prompt_tokens_total` (true task prompt count),
  `prompt_tps`, `decode_tps`, in addition to existing fields; `n_prompt_tokens`
  remains the currently filled prefix (backwards compatible).
- `/metrics` live gauges added: `prompt_tokens_inflight`,
  `prompt_live_tokens_per_second`, `decode_live_tokens_per_second` (mirrored
  under `vitriol:`); `requests_processing` now uses live active-slot count in
  the cached non-blocking scrape (`server-task.cpp`/`server-context.cpp`),
  while committed counters keep their exact meaning.
- `print_timings_tg` no longer suppresses telemetry until `n_gen >= 100`; it
  emits throttled `n_gen = …, tg = …` lines from the first generated token.

TUI:
- `SlotSnapshot` parses `n_prompt_tokens_total`/`prompt_tps`/`decode_tps`;
  `prefill_percent` uses the true total (falls back for old servers).
- Engine card shows `prefill X% · done/total · new · rate` and decode rate;
  decode card uses metrics live aggregate (`decode_live_tokens_per_second`) with
  log fallback; `parse_decode_speed` accepts the actual `tg =` line as well as
  legacy `(live)` beats.
- TUI tests: 80 passed.

Live proof (through router 8279 during two concurrent 2,996-token prompts):
`requests_processing=2`, `prompt_tokens_inflight=3328`,
`prompt_live_tokens_per_second=547.3`, `/slots` totals matched active tasks.
Scratch gate also observed `total_match`, `prompt_tps`, `metrics_proc>=1`.

## Stage 3 — prefill quick wins

- **Ubatch sweep** (`/scratch/sweep-split.sh`, split 4-slot all-VRAM, GPU0 cap
  0.65): ub=256 shallow 292.7 / deep 232.6 t/s, concurrent 2-prompt aggregate
  220.6 t/s; ub=512 shallow 294.1 / deep 230.0, concurrent 240.9 t/s (+9.2%)
  at +350/+470 MiB; ub=1024 worse (283.6 / 221.2, concurrent 220.0) and +1.1 /
  +1.5 GiB. Per gate (≥20% or keep 256) **kept ubatch 256**.
- **Shared table replication / split-count reduction:** scheduler debug confirmed
  `graph splits = 23` on the split graph; `escha_lut`, `escha_dep_k2/k3`,
  `loop_res_query` remain output-device tensors. Replication was not implemented
  in this lap (pipeline-parallel overlap delivered the measurable gain instead);
  recorded as residual opportunity (target: copy tiny read-only tables per device
  and remove per-split input copies).
- **Pipeline parallel trial succeeded** (see Stage 4); prior "5.6 GiB CUDA0 /
  15 GiB host" assumption from R2 was superseded by current measurements.

## Stage 4 — dual-GPU overlap and rebalance

- **Pipeline parallel enabled by default** (`engine/src/llama-context.cpp`;
  `VITRIOL_PIPELINE_PARALLEL=0` opt-out). Measured 4-slot/ubatch-256 reserve:
  CUDA0 compute 585 MiB, CUDA1 compute 1,471 MiB, CUDA_Host 30 MiB (fits with
  >2.5 GiB free on GPU1).
- Same-gate A/B (4-slot split, ubatch 256, GPU0 0.65):
  - shallow decode 25.63 → 27.93 t/s (+9.0%)
  - deep (20,912-token) decode 23.50 → 25.50 t/s (+8.5%)
  - deep prefill 233.1 → 233.5 t/s (parity)
  - concurrent 2-prompt prefill aggregate 221.3 → 241.3 t/s (+9.0%)
  - concurrent decode aggregate 23.52 → 25.37 t/s (+7.9%)
  - parity sha256 MATCH; memory GPU0 7,940→8,210 MiB, GPU1 8,388→9,432 MiB.
- **Rabalance gate rejected:** `-ts 11,14` started but hit
  `failed to allocate CUDA1 buffer of size 1693029888` (GPU1 11,226 MiB used,
  >1 GiB headroom violated); shallow 291.6 t/s / decode 25.34 t/s, no gain
  over 12,13; keep `-ts 12,13`. Future true two-ubatch stage ping-pong remains
  a larger design (current scheduler async pipeline is the implemented overlap).

## Stage 5 — hygiene, observability, planner, gates, TUI card

- `AGENTS.md`: host section now states the proven looped split topology
  (`-ts 12,13`), keeps PHB tensor-parallel prohibition, marks two-lane
  "one card holds the model" as legacy.
- `docs/OPERATIONS.md`, `docs/vitriol-router.md`, `scripts/router.toml.example`,
  `docs/CONFIG_REFERENCE.md`: single-upstream live mode, split topology, new
  knobs/metrics/ring/planner docs; unit descriptions updated in
  `systemd/user/vitriol-server.service`, `scripts/systemd/vitriol-router.service`,
  `scripts/vitriol-oom-hardening.sh` (installed system unit Description still
  needs an operator/sudo refresh — content unchanged).
- Profile first-class: aliases `split`/`inkling2-split`; profile load writes
  `~/.vitriol/active-profile` (TUI prefers marker; fallback exact match);
  profile switch restarts server then autosave one systemctl unit each
  (polkit-safe); exact-copy fast path in `profiles_diff` avoids duplicate-key
  false diff. Live `vitriol config diff kintsugi-inkling2-split` now reports
  exactly matching.
- Observability: engine startup log emits `split topology:` and per-device
  `split device N`: 12/12 layers, 24/24 visits, 4/4 full-attn, weights
  3,958.9/4,428.8 MiB, `SM cap 0.65 applied (18/28 SMs)` on GPU0 and uncapped
  GPU1. `/props.split` exposes the same + requested/effective/applied cap.
  Green contexts now created eagerly at backend init/query so status is real
  before first eval.
- Split-aware `--plan`: `scripts/vitriol_split_plan.py` parses GGUF metadata and
  tensor offsets (loop keys, sliding-window pattern, head geometry) — real
  Inkling2 output matches report: 24 phys layers, 48 visits, 5 hops, output
  device 1, 12L/24v/4f each, weights 3,958.89/4,428.79 MiB, KV 3,240 MiB/card.
  Launcher PLANPY uses it and reports per-card layers/visits/KV; falls back to
  legacy heuristic. Unit test `scripts/test_split_plan.py` 3 tests pass.
- Gates: `scripts/test-split-gpu.sh` now asserts `/props.split`, topology/SM-cap
  log lines, and PCIe link under load; `scripts/test-split-restore.sh` added.
  - `test-split-gpu.sh 4 8385 4722` PASS: props split 24L/48v/hops5, cap0
    0.65 applied; memory 7902/8362 MiB; parity MATCH; depth prefill 291.2 t/s,
    decode 24.79; PCIe Gen3 x16 / max Gen3 x16 on both cards (62 samples);
    with pipeline default: memory 8186/9408, parity MATCH, depth 297.0 / 27.85.
  - `test-split-restore.sh` PASS: single-GPU save → split restore
    `n_restored=4613`, `cache_n=2560`, `prompt_n=1973`, tps 25.67.
  - `test-banded-multiseq.sh` PASS: 792 banded log lines, 0 dense-multi
    fallbacks, concurrent outputs match sequential.
- TUI per-GPU card: `GpuSnapshot` adds PCIe gen/width; `SplitSnapshot` parses
  `/props.split`; GPU card height 10 shows PCIe line, split line
  (`12L · 24 visits · 4 full-attn KV · 3.87 GiB · cap 0.65 (18 / 28 SM)` or
  uncapped), processes; engine card adds `Topology` line; profile marker.
  Release binary rebuilt (80 tests pass). A running TUI must be restarted to
  load it.
- Python tests: 39 (split planner + router 36) pass.

## Stage 6 — multi-slot decode stays banded

`per_seq` ubatching now applies to decode-sized batches too for Inkling2
(`llama-memory-hybrid.cpp` / `llama-memory-hybrid-iswa.cpp`); multi-slot decode
ubatches are single-sequence and hit banded attention instead of dense
pool-wide bias. Gate `test-banded-multiseq.sh` PASS (above).

## Stage 7 — deferred decisions

- `cache_idle_slots`: split profile stays `off` (4×184,320 all-VRAM pool +
  sidecar slot persistence; enabling would clear idle KV and save large states
  into the 2 GiB RAM cache, host only 16 GiB). Documented in CONFIG_REFERENCE.
- Per-slot KV defrag: no defrag implementation exists; explicit-position banded
  path (`use_pos`) handles fragmented cell layouts and restore gate plus
  multi-seq gate pass; closed as unnecessary.
- R5 old lane retirement: scheduled after 48 h rollback window
  (**2026-12-27 15:12 CET**). GPU0 engine/autosave units are disabled; backups
  `/scratch/vitriol-config.presplit-20261225`,
  `/scratch/router.toml.presplit-20261225` kept until then.

## Residual / follow-ups

- Shared-table replication to cut the 23 graph splits toward ~6 (investigated,
  not implemented).
- True two-ubatch microbatch ping-pong beyond scheduler pipeline-parallel.
- Existing live slot states saved before Stage 1 have no `.ckptring` sidecar;
  they will gain one on the next save after new checkpoint creation (the ring
  from the old sessions was never persisted). Live autosave at 16:56 saved
  slots but only small/empty states (1.2 KiB–4.7 MiB, no checkpoints); once a
  prompt ≥ `checkpoint_min_step` runs, the sidecar is written.
- `~/.vitriol/active-profile` marker created; `vitriol split --no-restart` run.
- Operator terminal TUI process still running the pre-Split-card binary until
  restarted.
- Installed `/etc/systemd/system/vitriol-server.service` Description still
  says "dual-slot"; update needs sudo / operator action (repo unit sources
  updated).
