# Report — Non-engine hardening pass (TUI, router, preservation)

Date: 2026-12-25 22:50 CET.
Plan: `.opencode/plans/2026-12-25-2200-non-engine-hardening-master-plan.md`
(DONE).
Engine follow-up plan (not executed):
`.opencode/plans/2026-12-25-2230-engine-hardening-master-plan.md`.

## Result

Completed the non-engine pass with **no engine work**, no deletions and
additive/backward-compatible changes:

1. **TUI robustness**: transient `id_task: None` no longer resets slot history;
   wide focus pane exposes sticky rate ceilings; all 19 retained dead-code
   warnings annotated with rationale; new TUI warning baseline check wired into
   `scripts/verify-fast.sh`.
2. **Per-engine autosave discovery + checkpoint I/O**: engine PID cgroup maps
   `vitriol-server-gpu0.service` → `vitriol-autosave-gpu0.service` (fallback
   main unit); `LogsSnapshot.autosave_by_engine` feeds per-engine checkpoint
   I/O/restore parsing; wide engine header shows compact `KV save|restore sN Nms`
   badge; aggregate Logs tab/`--dump` preserved.
3. **Router additive per-upstream metrics**: `/metrics` unchanged; new
   `GET /metrics/per-upstream` emits each upstream's samples with injected
   `upstream="<name>"` labels plus router metrics. Backups made; router and both
   autosave sidecars restarted live with verified state.
4. **Preservation**: timestamped backup + SHA256 manifest before restarts;
   read-only inventory manifest; non-destructive runbook written. R5 archival
   moves **not executed** (date gate 2026-12-27 15:12 CET not reached); no
   worktrees/files moved or deleted.
5. **Docs + verification** updated; release TUI rebuilt; `verify-fast.sh
   --no-engine` PASS.

## Commits

- `5f75a83` tui: guard transient task ids, show scale ceilings, zero warning baseline
- `d2a785b` tui: discover per-engine autosave units and surface checkpoint I/O
- `c3f1ef5` router: add additive per-upstream metrics endpoint
- final docs/runbook/report commit below

## Implementation details

### Stage 1 — TUI robustness
- `vitriol-tui/src/history.rs`: `GaugeStore.slot_tasks` stores last concrete
  task id per slot; `reset_slot_for_new_task()` ignores missing/None `id_task`,
  updates task only on `Some(task)`, and resets slot history only when a
  different concrete task arrives while processing. Tests:
  `transient_missing_task_id_does_not_reset_slot_history` plus existing task
  reset/idle/cap tests.
- `vitriol-tui/src/ui.rs`: `rate_scale_max()` wraps `nice_ceiling`;
  `focus_scale_hint()` appended at width ≥110 (`scale pre N t/s · dec M t/s`),
  max focus lines raised to 5 at ≥110 so existing four details remain; 80×24
  asserts hint absent.
- 19 pre-existing warnings annotated with targeted `#[allow(dead_code)]` +
  rationale comments (helpers/fields retained for tests/contract/future
  layout); no code removed.
- `scripts/check-tui-warnings.py` parses `cargo check --message-format=json`
  and compares normalized warning identities to
  `scripts/tui-warning-baseline.json` (`warnings: []`); wired into
  `scripts/verify-fast.sh`. Current: 0 observed, 0 new.

### Stage 2 — per-engine autosave + checkpoint I/O
- `control.rs::autosave_unit_for_service()` maps engine service unit suffix to
  autosave unit; fallback `vitriol-autosave.service`; tests for base/gpu0/split/
  unknown.
- `poller.rs`: `service_unit_from_cgroup()` parses `/proc/<pid>/cgroup`;
  `autosave_unit_for_pid()` stores discovered unit on
  `EngineSnapshot.autosave_unit`. `log_snapshot(&engines)` deduplicates
  `journal(unit)` calls per unique autosave unit, populates additive
  `LogsSnapshot.autosave_by_engine`, preserves existing `autosave` aggregate
  (`AUTOSAVE_UNIT`). `attach_sidecar_stats()` reads per-engine map with
  aggregate fallback for `restores_for_pid` / `checkpoint_io_for_engine`.
- `ui.rs`: engine header appends compact `KV {operation} s{slot} {ms:.0}ms`
  badge at width ≥110; focus/detail lines unchanged.
- Tests: cgroup extraction (`vitriol-server-gpu0.service`, base, non-service
  scope), per-engine attach (`gpu1` save vs `gpu0` restore isolated), header
  badge present at 132×42 and absent at 100×30; existing 119 TUI tests pass.

### Stage 3 — router per-upstream metrics + live restart
- `scripts/vitriol-router.py`:
  - added `_inject_upstream_label()` and `merge_metrics_per_upstream(scrapes)`
    (preserves existing labels, injects `upstream="<name>"`, emits one
    HELP/TYPE per metric family, preserves per-upstream sample values, no
    sum/max across engines);
  - refactored scrape loop into `_scrape_upstream_metrics()`;
  - `GET /metrics` delegates to same merge as before (byte-compatible);
  - new route `GET /metrics/per-upstream` merges per-upstream view + router
    metrics.
- Tests: pure `test_merge_metrics_per_upstream_labels` including existing
  label preservation + single HELP/TYPE; HTTP
  `test_health_slots_metrics` asserts old `/metrics` and new per-upstream
  values (`gpu1` 100 vs `gpu0` 300). Python suites: **43 tests passed**.
- Live restart (backup-first, non-engine only):
  - Backup `/scratch/vitriol-preserve-20261225-223243` with router.toml,
    router-affinity.json, active-profile, sidecar identities, router scripts,
    before status/metrics, and `SHA256SUMS`.
  - Router restarted: PID **2829235**, active; loaded 5 legacy affinity
    sessions; `/router/status` gpu1/gpu0 both up, reserved 1 each, sessions 5;
    `/metrics` unchanged flattened output; `/metrics/per-upstream` returns
    `upstream="gpu0"/"gpu1"` series; affinity file now written with
    `"__schema__": 1` (legacy sessions preserved).
  - Autosave sidecars restarted: `vitriol-autosave.service` PID **2829607**,
    `vitriol-autosave-gpu0.service` PID **2829611**, both active; logs show
    engine unchanged → skipping restore (no stale replay); identities at
    `/scratch/kvtier-inkling2/.sidecar-identity.json` and
    `/scratch/kvtier-inkling2-gpu0/.sidecar-identity.json` both
    `{"schema":1,...}`. Existing `/scratch/kvtier` and reference checkpoints
    untouched.
  - No engine service was restarted/rebuilt. `/scratch/kvtier/slot0.bin` and
    `~/.vitriol/checkpoints-kintsugi-reference` untouched.

### Stage 4 — preservation/inventory
- New runbook `.opencode/plans/2026-12-25-2240-preservation-archive-runbook.md`
  with read-only inventory commands, backup manifest rules, date gates
  (R5 ≥ 2026-12-27 15:12 CET), copy-only archive procedure, restore notes.
- Created read-only inventory at `/scratch/vitriol-archive/inventory-20261225-223337/`
  (`INVENTORY.txt` + `SHA256SUMS`, hash
  `08a950b6417f26bca7240cb4a2de612ed70c09aca6dc3d55962fa8373e165a6c`):
  worktrees (`VITRIOL`, `VITRIOL-dreams`, `VITRIOL-lull`, `VITRIOL-vllm`), unit
  contents, profiles/save dirs, untracked notes. Nothing moved/deleted; R5
  archival not run yet (date gate).

### Stage 5 — docs + verification
- Docs updated: `docs/OPERATIONS.md` (id_task guard, focus scale hint,
  per-engine autosave/KV badge, warning baseline, preservation runbook),
  `docs/vitriol-router.md` (`/metrics/per-upstream`, tests count 39),
  `docs/CONFIG_REFERENCE.md` (TUI guard/scale/autosave/KV badge).
- `cargo fmt --check` + `cargo test` TUI: **119 passed**.
- Python suites (router/split/contract/sidecar) + static knob check: **PASS**.
- `scripts/check-tui-warnings.py`: **0 warnings**.
- `scripts/verify-fast.sh --no-engine`: **PASS**.
- Release TUI built: `vitriol-tui/target/release/vitriol-tui`; `--dump` smoke:
  `2/2 engines up · 1/4 slots active · pool prefill 283 t/s · router 2/2 · 0
  warnings`.

## Invariants satisfied

- **I1** no deletions; backups, originals, reference checkpoints, worktrees,
  notes retained; R5 date gate respected.
- **I2** no engine source/build/CUDA/GPU gate or engine service restart; only
  router + autosave sidecar restarted with backup/rollback path.
- **I3** existing TUI/history/layout/`--dump` behavior preserved; additive
  fields/metrics only; `/metrics` flattened contract unchanged.
- **I4** transient missing `id_task` never resets slot history; real task change
  resets only that slot.
- **I5** new `/metrics/per-upstream` valid Prometheus labels/HELP/TYPE; old
  router tests green (43 total).
- **I6** autosave unit derived from engine PID cgroup; fallback safe; GPU0
  checkpoint I/O isolated; aggregate logs preserved.
- **I7** zero new Rust warnings; retained code annotated with rationale.
- **I8** router/sidecar state preserved legacy sessions; new schemas written
  additively; backups retained.

## Notes

- Running TUI process should be restarted (`vitriol tui`) to load rebuilt binary.
- R5 archive copy-only action remains for a future pass on/after
  2026-12-27 15:12 CET; no files removed now.
- Engine master plan (`2026-12-25-2230-engine-hardening-master-plan.md`) remains
  future work; no engine changes made this pass.
