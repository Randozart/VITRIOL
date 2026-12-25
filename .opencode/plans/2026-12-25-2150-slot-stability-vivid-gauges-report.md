# Report — Stable slot rows + vivid, steady gauge colour/scale

Date: 2026-12-25 21:50 CET.
Plan: `.opencode/plans/2026-12-25-2140-slot-stability-vivid-gauges-plan.md`
(DONE).
Follow-up to `.opencode/plans/2026-12-25-2115-one-row-braille-color-intensity-plan.md`.

## Result

- **Slot rows no longer jump around**: slots are sorted by `slot.id` in both
  `parse_slots()` and `App::apply_snapshot()`, use fixed column widths across
  idle/prefill/decode, and always plot one stable signal — context-fill
  history at fixed 0..1 with the `Capacity` ramp — so the braille raster
  starts at the same column in every slot state.
- **Slot histories reset on new task acquisition**: when a processing slot
  receives a different `id_task` than the prior snapshot, its slot histories
  are cleared before recording the new sample. Idle/release with the same task
  keeps history and zeroes rate series; engine/GPU/host histories and other
  slots are untouched.
- **Colours are vivid like GPU gauges**: `BrailleRamp::Activity` now runs
  `GREEN → CYAN` (no near-background `DARK_TEAL` low stop);
  `INACTIVE_GRAPH_DIM` reduced from `0.35` to `0.20`; slot-row context uses
  the same bright `Capacity` fixed-scale ramp as GPU VRAM.
- **Rates no longer rescale every poll**: engine/focus prefill/decode graphs
  use shared per-engine sticky rounded fixed ceilings derived from tracked
  series peaks (`nice_ceiling`), e.g. 336→400, 545→600, 40→50, 15→20. Peaks
  survive window eviction and reset only on engine PID/identity change.

## Commits

- `45cb221` tui: stable slot order, sticky series peaks and task-change slot history reset
- `38e79fc` tui: fixed-column context slot rows, vivid activity ramp, sticky rate scales
- final docs/report/plan commit below

## Implementation details

- `vitriol-tui/src/poller.rs`
  - `parse_slots()` sorts parsed slots by `id`.
  - Test `slots_parse_sorts_by_id_regardless_of_wire_order` with reversed ids.
- `vitriol-tui/src/app.rs`
  - `apply_snapshot()` defensively sorts each engine's `gen.slots` by id
    before history/focus keys, guaranteeing display/focus order even for
    non-poller fixtures/snapshots.
  - Test `apply_snapshot_sorts_slots_by_id_for_display_and_focus`.
- `vitriol-tui/src/history.rs`
  - `Series` adds `peak: f64`; `push()` updates `peak = peak.max(value)`;
    cap eviction never lowers peak; reset only via `Series::default()`.
  - `nice_ceiling(value)` rounds to `[1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10] × 10^n`
    with 5% headroom; non-finite/non-positive → 1.0.
  - `slot_acquired_new_task()` + reset in `GaugeStore::record_engine()`
    removes only `slots[(upstream, id)]` when `is_processing` and `id_task`
    differs from the previous snapshot's slot.
  - Tests: peak survives cap eviction/reset, nice_ceiling cases, task-change
    reset (same-task idle retains and zeros; new task resets slot 0 only;
    engine and slot 1 history continue).
- `vitriol-tui/src/theme.rs`
  - `BrailleRamp::Activity => vec![GREEN(), CYAN()]`; doc updated.
  - `INACTIVE_GRAPH_DIM = 0.20`.
  - `DARK_TEAL` kept as palette role with `#[allow(dead_code)]`.
  - New test `activity_ramp_is_vivid_on_every_theme` asserts stops
    `[GREEN, CYAN]` and low-stop contrast > 150 against background for all
    themes; palette test flattened helper.
- `vitriol-tui/src/ui.rs`
  - `rate_scale(peak, fallback)` wraps `nice_ceiling` in `RasterScale::Fixed`.
  - `engine_graph_line` uses engine `prefill_tps.peak`/`decode_tps.peak`.
  - `slot_graph_line` focus rates use the engine's sticky peaks so all slots
    on an engine share scales; `ctx` remains fixed 0..1.
  - `slot_row_line` fixed columns: marker/slot id, `phase:<7`,
    `rate:<10`, always-context raster (`Capacity`, fixed 0..1), `ctx NN%`,
    count `:<14`, task when active; idle uses `○ idle` + `—` rate placeholder
    and retains `filled/window` count.
  - Prefill progress remains in count `processed/total` and focus detail;
    existing expectation `54% pre` replaced with `36% ctx` + `prefill 54%`.
  - Tests: updated colour expectations to sticky scales; new
    `slot_rows_have_fixed_raster_column_and_sorted_ids` checks 4 slot rows per
    fixture, identical first-braille column across idle/active at 132×42,
    100×30, 80×24, sorted s0 before s1 even after reversing fixture slots,
    and `36% ctx` / `66081/121639` / `○ idle —` presence.
- Docs updated: `docs/OPERATIONS.md` and `docs/CONFIG_REFERENCE.md` describe
  sorted/fixed-column slot rows, always-context raster, task-change history
  reset, vivid Activity green→cyan, 20% inactive dim, sticky per-engine rate
  ceilings.

## Verification

- `cargo fmt --check` clean.
- `cargo test` in `vitriol-tui`: **114 passed** (up from 107: + slot sort,
  apply sort, peak/nice ceiling, task reset, activity vivid, slot alignment
  tests; plus palette test helper).
- Release build succeeded: `vitriol-tui/target/release/vitriol-tui`.
- `scripts/verify-fast.sh --no-engine`: **PASS**.
- `vitriol-tui --dump` smoke shows unchanged live telemetry
  (`2/2 engines up · 1/4 slots active · ... 0 warnings`).

## Invariants satisfied

- **I1** slots sorted ascending in poller + apply snapshot; focus order sorted;
  tests verify reversed fixture renders s0 before s1.
- **I2** slot raster always context history fixed 0..1 Capacity; first braille
  column identical across idle/prefill/decode at all three test widths.
- **I3** new-task acquisition resets only that slot; same-task idle retained;
  engine/GPU/host isolation tested.
- **I4** engine/focus rate scales sticky fixed ceilings from Series peaks;
  eviction doesn't lower peak; reset only identity/PID or explicit series
  reset.
- **I5** Activity bright green→cyan, inactive dim 0.20, faint `⣀`, no flat
  `MUTED` braille; palette.json unchanged and palette pin green.
- **I6** telemetry/router/engine/`--dump` unchanged.
- **I7** single-row graphs/no blocks; 132×42, 100×30, 80×24 tests green.
- **I8** full TUI tests, fmt, release build, verify-fast pass.

## Notes

- Running TUI process still uses the previous binary until restarted
  (`vitriol tui`).
- Slot-row raster now shows context fill only; prefill percentage stays in the
  count column and focus pane (`prefill 54% · ...`).
- `rate_scale` resets naturally when engine histories reset on PID change;
  a slower later task on the same PID keeps the engine's observed peak ceiling
  (still vivid green/cyan at mid fractions).
