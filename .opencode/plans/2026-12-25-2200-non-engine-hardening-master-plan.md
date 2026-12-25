# PLAN — Non-engine hardening pass master plan (TUI, router/observability, preservation)

Date: 2026-12-25 22:00 CET. Mode: PLAN (Markdown only; no code changed).
Status: **DONE (2026-12-25 22:50 CET)** — report:
`.opencode/plans/2026-12-25-2250-non-engine-hardening-report.md`.
Commits: `5f75a83` (TUI robustness/warnings), `d2a785b` (per-engine autosave),
`c3f1ef5` (router per-upstream metrics), final docs/runbook/report commit.
Scope rule from operator: **plan everything, but explicitly do not do engine work
in this pass.** Engine/GPU/launcher changes and live engine activation are
listed as deferred future tracks, not tasks in this pass.
Preservation rule: **no destructive cleanup/deletion.** Keep every backup,
profile, unit, state file, checkpoint, worktree, research note and report; any
retirement is archive-with-manifest only, and only after its gate date.

## 0. Goal

Harden and stabilise the non-engine surfaces without risking regression:

1. TUI correctness/UX hardening and warning discipline.
2. Per-engine autosave discovery + checkpoint-I/O visibility.
3. Router additive per-upstream metrics (existing `/metrics` unchanged).
4. Preservation/archive workflow (non-destructive, date-gated, checksummed).
5. Deferred backlog recorded explicitly so nothing is lost, with engine work
   excluded from this pass.

## 1. Findings

- `history.rs::slot_acquired_new_task()` currently resets a slot history when
  `is_processing && previous_task != slot.id_task`. If `/slots` briefly reports
  `id_task: None` mid-request, the trace is wiped spuriously. Fix: reset only
  when current `id_task` is `Some(task)` and differs from the prior slot's
  `id_task`; ignore `None`.
- `slot_graph_line`/`engine_graph_line` now use sticky rounded ceilings
  (`nice_ceiling`) but the UI shows only current t/s; the colour intensity scale
  ceiling is hidden. A focus-pane scale note when width allows would explain
  the signal without changing engine/focus graph widths at 80×24.
- `vitriol-tui` emits ~19 pre-existing dead-code warnings (`DARK_TEAL` already
  annotated, `SplitSnapshot.n_visits`, `EngineSnapshot.priority`,
  `Snapshot.service_state`, `raster::bounded`, `situation::compact_summary_line`,
  `situation::router_line_compact`, and similar). Some are retained for
  contract/tests/future display; none should be deleted blindly. Annotate with
  explicit `#[allow(dead_code)]` + rationale where intentionally retained, and
  add a warning baseline so new warnings are visible without making existing
  ones fatal.
- `control.rs` has one hardcoded `AUTOSAVE_UNIT = "vitriol-autosave.service"`,
  and `poller.rs::journal()`/`LogsSnapshot.autosave` collect only that unit.
  The per-card GPU0 sidecar unit is `vitriol-autosave-gpu0.service`, so GPU0
  checkpoint I/O lines never reach `request_metrics::checkpoint_io_for_engine`
  (which uses `logs.autosave`), leaving GPU0 KV I/O telemetry unseen in the
  dashboard/focus lines.
  - Engine PIDs are already discovered per-port (`discover_engines()` +
    `engine_pid_for_port`); `EngineSnapshot.model_pid` is known.
  - `/proc/<pid>/cgroup` gives the engine service unit
    (`vitriol-server.service` or `vitriol-server-gpu0.service`); mapping
    `vitriol-server` → `vitriol-autosave` yields the per-engine sidecar unit
    without hardcoded upstream names.
  - `LogsSnapshot` currently has single `journal: Vec<String>` and
    `autosave: Vec<String>`; `Autosave` log source and `attach_sidecar_stats`
    consume those.
- Router `scripts/vitriol-router.py`:
  - `merge_metrics(texts)` flattens upstream Prometheus text: counters summed
    per `(name, labels)`, gauges maxed, throughput recomputed from summed
    counters. It has no upstream label, so external clients cannot distinguish
    gpu1 vs gpu0 throughput/context/cache metrics.
  - Existing `/metrics` behaviour is contract-tested (`test_merge_metrics`,
    `test_health_slots_metrics`). Changing existing metric names/labels or
    adding differently-labelled series under the same names risks double-count
    by existing queries. Safer: keep `/metrics` exactly unchanged and add a
    new additive endpoint (e.g. `GET /metrics/per-upstream`) that emits the
    per-upstream scrapes with an injected `upstream="<name>"` label (or
    equivalent namespace), plus router state metrics as today.
  - Live router/sidecar processes still use pre-hardening binaries; their state
    files must be backed up before any restart so legacy `__schema__`/`schema`
    migration is preserved and reversible.
- R5 archive/retention: `.opencode/plans/2026-12-25-1520-cross-gpu-split-report.md`
  sets the 48 h rollback window ending **2026-12-27 15:12 CET**; old GPU0 lane
  units/configs/profiles/save dirs are to be preserved ≥48 h. The
  `VITRIOL-dreams` worktree is still listed by `git worktree list`; live units
  have historically pointed at it, so no move/removal without first verifying
  unit `ExecStart` paths. Old research notes/backups remain in place.
- `scripts/verify-fast.sh` already runs Python suites, static knob check, TUI
  fmt/tests, and engine CPU tests with `--no-engine`; new non-engine tests can
  slot into that gate without engine work.

## 2. In-scope stages (this pass — NO engine work)

### Stage 1 — TUI robustness and explainability
1. **Transient `id_task: None` guard** in `history.rs::slot_acquired_new_task`:
   - `if !slot.is_processing { return false; }`
   - `let Some(task) = slot.id_task else { return false; };`
   - compare previous slot's `id_task` to `Some(task)`; reset only on real
     changed acquisition.
   - tests: active task 100 → polling cycle with `id_task: None` preserves
     history; then `Some(100)` continues; then `Some(101)` resets.
2. **Focus scale hint**:
   - Expose `rate_scale_max(peak, fallback) -> f64` (wrap existing
     `rate_scale`/`nice_ceiling`).
   - At terminal width ≥110 only, append a focus raw-detail line/fragment
     showing `scale pre {max} · dec {max} t/s` (from the engine peaks) so users
     can read colour intensity against the sticky ceiling. At narrow widths
     omit to preserve 80×24 layout. No changes to graph column widths/positions.
   - Tests at 132 (present) and 80 (absent).
3. **Retained-code warning policy (no deletion)**:
   - Annotate intentionally retained items with targeted
     `#[allow(dead_code)]` + rationale comment; do not remove fields/functions
     that are contract/test/palette pins or future display inputs.
   - Add a warning-baseline check: a small script/step parsing
     `cargo check --message-format=json` for `vitriol-tui`, comparing warning
     identities/count against a committed baseline (fail on new diagnostics,
     allow existing). Keep `cargo fmt --check` and tests unchanged.
   - Add new-stage docs note; no clippy/fatal warning flip.

### Stage 2 — Per-engine autosave discovery + checkpoint I/O visibility
1. **Unit discovery**:
   - Add helper `unit_for_pid(pid) -> Option<String>` reading
     `/proc/<pid>/cgroup` and extracting the systemd service unit suffix
     (e.g. `vitriol-server-gpu0.service`); map
     `vitriol-server(.service)` / `vitriol-server-<suffix>.service` to
     `vitriol-autosave` equivalent, with fallback `AUTOSAVE_UNIT` for direct
     mode/unknown.
   - Store discovered service/autosave unit names on `EngineRuntime` or
     `EngineSnapshot` (additive fields, default `None`); never require new
     engine endpoints.
   - Poller collects journal lines per autosave unit (cache/dedupe calls where
     possible; current `journal()` already per poll cap 200 lines).
   - Extend `LogsSnapshot` additively with `autosave_by_engine:
     BTreeMap<String, Vec<String>>`; keep existing `autosave` aggregate for
     the Logs tab so existing view/behavior is unchanged.
   - `attach_sidecar_stats` passes the per-engine autosave lines for
     checkpoint I/O/restore matching, falling back to aggregate when map has
     no entry. GPU0 KV I/O then appears without hardcoding upstream names.
2. **Checkpoint I/O status**:
   - Surface active `KV I/O` status in engine/focus display using existing
     `CheckpointIo` events (additive compact badge/text), retaining existing
     detail/focus lines; no removal/replacement of current fields.
   - Tests: unit discovery mapping for base/gpu0 units and malformed cgroup
     fallback; per-engine sidecar log lines reach the matching engine's
     `checkpoint_io`; wrong-port/wrong-pid isolated; Logs tab aggregate still
     includes all units; focus/dump output includes KV I/O without breaking
     80×24 budget.

### Stage 3 — Router additive per-upstream metrics
1. **Keep `/metrics` byte-compatible**:
   - Do not change `merge_metrics(texts)` output contract; keep existing
     tests and add a fixture check.
2. **Add `/metrics/per-upstream` (or equivalent explicit endpoint)**:
   - Collect `(upstream_name, raw_metrics_text)` for healthy upstreams (reuse
     `_metrics()` fetch loop with error isolation).
   - Parse each upstream text, inject `upstream="<name>"` into existing label
     sets (create `{upstream="..."}` if no labels), re-emit valid Prometheus
     text with preserved HELP/TYPE; include existing router metrics
     (`vitriol_router_*`) once, unchanged.
   - Preserve metric names/semantics per upstream (no summed/maxed flattening);
     document query examples in `docs/vitriol-router.md`.
   - Tests in `scripts/test_vitriol_router.py`:
     - existing `/metrics` merge test unchanged;
     - new endpoint returns per-upstream values for two fake engines with same
       metric names separated by `upstream="gpu1"/"gpu0"`, both throughput
       gauges/counters, handles upstream down without dropping other;
     - labels don't break existing label sets; HELP/TYPE emitted once.
     - router contract test `test_router_contract.py` remains green.
3. **Live router/sidecar activation (non-engine only, backup-first)**:
   - Back up `~/.vitriol/router.toml`, affinity state file, sidecar identity
     state with timestamp copies under `/scratch/`.
   - Restart `vitriol-router.service` and autosave sidecar unit(s) only; do
     NOT restart/rebuild engine services in this pass.
   - Verify legacy state files are readable, rewritten additively with
     `__schema__: 1` / `schema: 1`, existing sessions survive, `/metrics`
     output unchanged, `/metrics/per-upstream` serves, `/router/status` still
     has `reserved`.
   - Rollback: restore timestamp backups + previous script hash if mismatch;
     keep all copies.

### Stage 4 — Preservation/archive workflow (no deletion)
- Create a read-only **inventory script/runbook** (Markdown + optional script):
  list worktrees, live unit `ExecStart` targets, profiles, router/active
  profile backups, save dirs, checkpoint references, research notes; produce
  SHA256/size manifest in a dated archive path (e.g.
  `/scratch/vitriol-archive/<timestamp>/`). No files moved/deleted.
- **R5 gate (not before 2026-12-27 15:12 CET)**:
  - First verify live unit ExecStart no longer references archived paths.
  - Archive (copy + checksum verify) old GPU0 lane units/configs/profiles/save
    dirs/backups; keep originals in place or leave units disabled, never
    delete; record manifest and restore commands in a report.
  - Do not touch live daily-driver configs, `/scratch/kvtier/slot0.bin`, or
    `~/.vitriol/checkpoints-kintsugi-reference`.
- **Worktrees**: record `git worktree list` and unit references; do not
  remove `VITRIOL-dreams` while any unit may reference it; no worktree
  removal in this pass.
- Old `.opencode/plans/2026-12-18*…*` notes and backups: leave in place;
  optionally inventory only, never delete/move.

### Stage 5 — Docs/tests/closing
- Update `docs/OPERATIONS.md` (TUI id_task guard, scale hint, per-engine
  autosave/KV I/O, warning baseline), `docs/vitriol-router.md` (per-upstream
  metrics endpoint), `docs/CONFIG_REFERENCE.md` if needed.
- Verification: `cargo fmt --check`, full TUI tests, Python router tests
  (`scripts/test_vitriol_router.py`, `test_router_contract.py`,
  `test_sidecar_state.py`, `test_split_plan.py`), new warning baseline script,
  `scripts/verify-fast.sh --no-engine` PASS; release TUI build + `--dump`
  smoke. No engine/GPU tests or engine binaries touched.
- Report with exact commits/tests, archive manifest (if Stage 4 executed only
  when date gate passed), and rollback notes. Commit per stage.

## 3. Invariants for this pass

- **I1 (no destructive actions)**: no deletion/removal of files, backups,
  profiles, units, state files, checkpoints, worktrees, research notes or
  reports. Retirement = disabled/archived copy with SHA256 manifest only.
- **I2 (no engine work)**: no changes under `engine/`, launcher engine logic,
  CUDA builds, GPU tests, or live engine service restart/rebuild in this pass.
  Router/sidecar restart only with timestamp backups and rollback steps.
- **I3 (no regression)**: existing TUI `id_task/peak/slot/theme` behavior,
  dashboard layouts (132/100/80×24), telemetry/`--dump`, and `/metrics`
  flattening contract remain byte/value compatible; new fields/metrics are
  additive.
- **I4 (transient safety)**: `id_task: None` while processing never resets slot
  history; real task-id changes still reset only that slot.
- **I5 (router compatibility)**: existing `/metrics` output names/types/values
  unchanged; `/metrics/per-upstream` additive with well-formed Prometheus
  labels/HELP/TYPE; existing router contracts (39 tests) stay green.
- **I6 (per-engine discovery)**: engine autosave mapping derives from actual
  engine PID/unit or safe fallback; GPU0 checkpoint I/O matches without
  hardcoded upstream names; aggregate autosave logs preserved.
- **I7 (warning policy)**: no new Rust warnings; retained-dead-code annotations
  carry rationale; no mass removal.
- **I8 (state preservation)**: router affinity/state and sidecar files read
  legacy formats; restart writes additive schema without losing existing
  sessions; pre-restart copies retained.

## 4. Explicitly deferred — engine / maintenance tracks (DO NOT execute in this pass)

Recorded for future plans; no tasks in this pass:

1. **Live hardening activation**: rebuild/install CUDA engine binaries,
   restart per-card engine services, verify `/runtime` schema 1, new
   prompt-cache counters, pipeline-reason logs; run `scripts/verify-gpu.sh` in
   idle window with backups/rollback.
2. **Prompt-cache disk-mirror checkpoint-ring persistence v3**: additive
   sidecar schema, old mirrors readable, opt-in env first, pure-append/restore
   IO-parity gate; never touch reference checkpoints.
3. **Attention dense-fallback counter**: additive engine metric + gate.
4. **Shared `*_plan` extraction**: pure refactor with IO-equivalence tests for
   prompt-cache/ubatch/attention/kv-tier; no behavioral default changes.
5. **Compiler fatal-warning/clang-tidy baseline**: advisory/baseline first;
   no existing suppressions removed or warnings made fatal globally.
6. **Performance backlog**: shared tiny-table replication (23→~6 graph
   splits), true two-ubatch ping-pong, decode-priority / large-prefill
   serialization, aggregate prefill display, attention profiling — each with
   its own plan/invariants/gate before changing defaults.
7. **Flattened router `/metrics` migration**: leave existing `/metrics` as-is;
   only revisit if external clients request labelled metrics on `/metrics`
   itself (new endpoint is preferred to avoid double-count).

## 5. Tasks (suggested commit/stage order)

1. Stage 1a: `id_task: None` guard + tests (`history.rs`).
2. Stage 1b: focus scale hint at width ≥110 + tests (`ui.rs`).
3. Stage 1c: retained-code annotations + warning baseline script + verify step.
4. Stage 2: PID/unit-based autosave discovery, `LogsSnapshot.autosave_by_engine`,
   per-engine checkpoint I/O wiring/tests + compact KV I/O status.
5. Stage 3: `/metrics/per-upstream` endpoint + contract tests; backup + live
   router/sidecar restart/verify (non-engine) with rollback notes.
6. Stage 4: inventory/archive runbook + perform date-gated R5 archive only
   when ≥2026-12-27 15:12 CET; no deletion.
7. Stage 5: docs, release build, `verify-fast.sh --no-engine`, report, commit.
