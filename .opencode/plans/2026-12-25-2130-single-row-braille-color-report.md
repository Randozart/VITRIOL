# Report — Single-row braille gauges with colour-intensity encoding

Date: 2026-12-25 21:30 CET.
Plan: `.opencode/plans/2026-12-25-2115-one-row-braille-color-intensity-plan.md`
(DONE).
Supersedes the two-row engine/focus layout and flat muted-graph styling from
`.opencode/plans/2026-12-25-2105-braille-raster-gauges-report.md`.

## Result

- **Every Dashboard gauge graph is one terminal row.** Removed the
  `height >= 27 && width >= 100` two-row threshold and the indented
  blank-label/blank-value continuation row. Engine headers now carry one
  `▲ pre` / `▼ dec` braille line; the focus pane carries one `▲ pre` /
  `▼ dec` / `ctx` braille line; slot, GPU and host gauges were already
  single-row.
- **Colour remains the continuous intensity channel.** Active filled cells use
  `BrailleRamp::color(RasterCell.level)`; inactive/muted filled cells use the
  same ramp colour dimmed 35% toward the active background
  (`theme::dim_color`, `INACTIVE_GRAPH_DIM = 0.35`), preserving hue/intensity
  instead of flat `theme::muted()` gray. Zero/unfilled cells remain faint
  baseline `⣀`.
- Freed height goes to focus details and the GPU section; no telemetry,
  history, poller, router or `--dump` changes; palette roles/ramp stops are
  unchanged.

## Commits

- `df279bb` tui: add dimmed ramp colour helper for inactive gauges
- `758760a` tui: single-row braille gauges with dimmed ramp colour intensity
- final docs/report/plan commit below

## Implementation details

- `vitriol-tui/src/theme.rs`
  - `INACTIVE_GRAPH_DIM = 0.35`, `blend_toward(color, toward, amount)` (pure
    RGB blend via existing `lerp_color`), `dim_color(color)` blending toward
    `BG()`.
  - `THEME_TEST_LOCK` test-only mutex serialises tests that temporarily switch
    the global theme (`aether_paints_panel...` and new colour assertions).
  - New test covers all themes/roles: dimmed colour differs from original and
    moves closer to background; dimmed Activity ramp is not `MUTED`.
- `vitriol-tui/src/ui.rs`
  - Removed `graph_rows` calculation and parameters from `render_dashboard`,
    `engine_table_lines`, `engine_graph_lines`, `focus_block_lines`,
    `slot_graph_lines`.
  - Replaced `gauge_block_lines(specs, rows)` with `gauge_line(specs)` rendering
    each spec as label + 1-row raster + value on one line; label/value padding
    preserved; no continuation line.
  - `raster_row_spans(row, ramp, inactive)`: unfilled → `FAINT`; filled
    inactive → `theme::dim_color(ramp.color(cell.level))`; filled active →
    `ramp.color(cell.level)`. Renamed `GaugeSpec.muted` → `inactive`.
  - All callers preserve active/inactive choice: engine phases, focus phases
    (`ctx` active while processing), idle slot context now dimmed ramp instead
    of flat gray; GPU full cards, compact GPU gauges, host memory, active slot
    rows remain full ramp.
  - Height budget: `available = area.height.saturating_sub(fixed + 1)`; table
    includes one graph row per engine; focus block = rule + one graph row +
    detail lines; freed rows flow to focus/GPU.
  - Split `append_engine_lines` helper to keep loop nesting shallow.
- `vitriol-tui/src/ui.rs` tests
  - `render_dashboard_buffer` helper plus `is_braille`.
  - Direct `raster_row_spans` test: faint baseline; active levels 0.2/0.8 map
    to distinct `Activity.color(...)`; inactive maps to `dim_color(...)`,
    distinct from active and not `MUTED`.
  - `dashboard_graphs_are_single_row_and_keep_colour_intensity`: at 132×42,
    100×30, 80×24 asserts no orphan braille-only line, `▲ pre`/`▼ dec` count 4,
    engine+focus paired graph lines count 3 (one row each), faint baseline
    present, no braille cell uses `MUTED`, ≥3 distinct braille foreground
    colours, and rendered buffer contains every expected active ramp colour
    and every expected dimmed inactive ramp colour from seeded histories.
- Docs updated: `docs/OPERATIONS.md` and `docs/CONFIG_REFERENCE.md` describe
  single-row braille, 4 vertical dot levels + continuous colour ramp, active
  full ramp, inactive dimmed 35% toward background, faint baseline, and freed
  focus/GPU height.

## Invariants verified

- **I1** every Dashboard gauge graph is one row; orphan-line test passes at all
  three fixture sizes.
- **I2** no telemetry/poller/router/`--dump`/history changes; `--dump` smoke
  shows unchanged live telemetry fields.
- **I3** active cells use continuous `BrailleRamp::color(level)`; inactive uses
  dimmed ramp; unfilled uses faint `⣀` (unit + rendered buffer tests).
- **I4** no block glyphs (`▁▂▃▄▅▆▇█`); existing no-block assertions remain.
- **I5** `officina/theme/palette.json` untouched; palette pin test green; all
  three themes covered by dim test.
- **I6** 132×42, 100×30, 80×24 layout tests pass with critical values.
- **I7** TUI tests **107 passed** (`cargo fmt --check` clean); release build
  succeeded; `scripts/verify-fast.sh --no-engine` **PASS**.

## Notes

- Colouring still uses one foreground per braille cell (2 sample columns per
  cell); `RasterCell.level` is the peak normalized sample of the pair, while
  height carries both samples. Per-sample colour would halve history density
  and was not chosen.
- `INACTIVE_GRAPH_DIM` is 0.35; if low-end dark-teal Activity looks too dark in
  a terminal after visual review, tune the constant (no palette change needed).
- Release binary rebuilt at `vitriol-tui/target/release/vitriol-tui`
  (`~/.local/bin/vitriol-tui` symlink unchanged). Restart the running TUI
  (`vitriol tui`) to load the new layout/colour behaviour.
