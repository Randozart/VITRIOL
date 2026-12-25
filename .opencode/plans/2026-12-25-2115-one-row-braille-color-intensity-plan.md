# PLAN — Single-row braille gauges with colour-intensity encoding

Date: 2026-12-25 21:15 CET. Mode: PLAN (Markdown only; no code changed).
Status: **DONE (2026-12-25 21:30 CET)** — report:
`.opencode/plans/2026-12-25-2130-single-row-braille-color-report.md`.
Commits: `df279bb` (theme dim helper), `758760a` (single-row UI + colour),
final docs/report commit.
Follow-up to:
`.opencode/plans/2026-12-25-2045-braille-raster-gauges-plan.md` (DONE),
`.opencode/plans/2026-12-25-2105-braille-raster-gauges-report.md`.
Supersedes only the two-row engine/focus layout and flat muted-graph styling
from that report; telemetry and history contracts are unchanged.

## 0. Goal / operator direction

- “Two rows looks a little ugly. It reduces legibility.”
- “Beyond that, I would prefer we still used color to communicate intensity.”

Therefore:

1. **Every Dashboard gauge graph is one terminal row.** Remove the adaptive
   two-row engine/focus layout and its indented blank-label/blank-value
   continuation line.
2. **Colour remains the continuous intensity channel.** Filled cells stay on
   the theme `BrailleRamp` gradient; inactive/muted graphs use a dimmed ramp
   colour (blended toward the background), not flat gray `theme::muted()`.
   Zero/baseline dots remain faint `⣀`.
3. Exact numeric values, persistent separate prefill/decode histories, poll
   cadence, `--dump`, and all engine/router/API contracts are unchanged.

## 1. Findings

- `vitriol-tui/src/ui.rs::render_dashboard()` sets
  `graph_rows = if area.height >= 27 && area.width >= 100 { 2 } else { 1 }`.
  `engine_table_lines()`, `engine_graph_lines()`, `focus_block_lines()`,
  `slot_graph_lines()` and `gauge_block_lines()` all take `graph_rows`.
- `gauge_block_lines()` renders row 0 with labels + braille + values and row 1
  with **blank-padded label/value spaces + braille only**. On 132×42 (and any
  dashboard area with height ≥27 and width ≥100) this adds a visually orphaned
  indented braille line under every engine header and the focus title, costing
  three rows and reducing legibility.
- The raster cell itself is standard 8-dot braille (2 sample columns × 4 dot
  rows). A single terminal row already gives 4 vertical levels; colour supplies
  finer intensity resolution than the old block/horizontal gauges and does not
  require the second terminal row.
- `raster_row_spans()` currently colors:
  - unfilled/baseline → `theme::current().faint`;
  - `muted == true` → all filled cells **flat `theme::muted()`**;
  - active → `ramp.color(cell.level)`.
  The flat muted branch erases colour intensity on every inactive engine phase
  (`▲ pre` / `▼ dec`), inactive focus phases, and idle slot context rasters —
  exactly the persistent histories the dashboard is meant to keep readable.
- `theme::BrailleRamp` already provides semantic gradients for Capacity,
  Activity, Heat, Pulse, Power and Velocity, and `theme::lerp_color()` already
  exists. Palette roles are pinned to `officina/theme/palette.json` and must not
  change.
- `raster.rs::RasterCell.level` is the normalized maximum of the cell's two
  sample columns (continuous 0..1), already computed for colouring. Active GPU
  metric rows, compact GPU gauges, host memory and active slot rows call
  `raster_row_spans(..., muted=false)` and therefore already use the ramp.
- Existing UI tests verify plain-text glyphs/content at 132×42, 100×30 and
  80×24, but there is **no colour assertion** in the TUI tests. New tests need
  to inspect `TestBackend` cell foreground styles.
- History persistence, phase separation, 120-sample cap and identity reset
  logic live in `history.rs`/`app.rs` and remain untouched.

## 2. Design

### 2.1 Single-row graphs everywhere (UI only)

Keep the general `raster()` primitive as-is (still unit-tested for generic
rows); the Dashboard UI always passes `rows = 1` and stops exposing a rows
choice:

- Remove `graph_rows` and its `height >= 27 && width >= 100` threshold from
  `render_dashboard()`.
- Remove the `graph_rows: usize` parameter from `engine_table_lines()`,
  `engine_graph_lines()`, `focus_block_lines()` and `slot_graph_lines()`.
- Replace `gauge_block_lines(specs, rows)` with a one-row
  `gauge_line(specs) -> Line<'static>`:
  - per spec: `label` padded to max label width, 1-row braille raster, `value`
    padded to max value width; no continuation row;
  - preserve current spaces/separators so multi-gauge lines read cleanly;
  - round `label`/`value` styles (`theme::info()`/`theme::live()`/`theme::muted()`
    per active/inactive phase) stay as today.
- `engine_graph_lines()` returns a single `Line` (`▲ pre` and `▼ dec` side by
  side).
- `slot_graph_lines()` returns a single `Line` (`▲ pre`, `▼ dec`, `ctx`).
- Update the height budget in `render_dashboard()`:
  - `table` already contains exactly 1 graph row per engine;
  - focus block is always rule + 1 graph line + up to `focus_limit` details;
  - `available = area.height.saturating_sub(fixed + 1)` (drop the extra
    `graph_rows` reservation);
  - `focus_limit = available.saturating_sub(gpu_reserve).clamp(1, max_focus)`
    otherwise unchanged; freed rows go to focus details / GPU section.
- Slot rows already use one-row rasters; keep idle slot layout
  (`○ idle` + muted context raster + `filled/window`).

### 2.2 Colour intensity: full ramp active, dimmed ramp inactive

Add a theme helper (additive, no palette changes):

```rust
/// Blend a colour toward the active dashboard background.
pub const INACTIVE_GRAPH_DIM: f64 = 0.35;
pub fn dim_color(color: Color) -> Color { ... } // lerp color -> BG() by 0.35
```

Or a pure helper `blend_toward(color, bg, amount)` plus `dim_color()` using
`current().bg`. `theme::lerp_color` already provides RGB interpolation;
non-RGB colors fall back through existing `rgb()` behavior.

Change the UI raster colour policy (`raster_row_spans`):

- `!cell.filled` → `Style::new().fg(theme::current().faint)` (unchanged
  baseline).
- filled, active (`inactive == false`) → `Style::new().fg(ramp.color(cell.level))`
  — continuous ramp by normalized intensity, unchanged semantics.
- filled, inactive (`inactive == true`) →
  `Style::new().fg(theme::dim_color(ramp.color(cell.level)))` — preserves the
  hue/intensity ramp while receding from the active line; **never flat
  `theme::muted()`**.
- Rename the `muted`/`muted` field parameter to `inactive` (or `dimmed`) to
  make the semantic intent explicit. All existing callers keep their
  active/inactive choice:
  - engine `▲ pre` / `▼ dec`: inactive when that phase is not active;
  - focus `▲ pre` / `▼ dec` / `ctx`: inactive when that phase/ctx is not active;
  - idle slot context raster: inactive (`true`) so it is dimmed ramp, not gray;
  - active slot row, GPU full cards, compact GPU gauges and host memory: active
    (`false`, full ramp).
- `RasterCell.level` remains the max of the two sample columns; height carries
  both sample shapes, colour carries the cell's peak normalised intensity.
  No change to sample density or history cap.
- Baseline zero cells remain faint; low-value/positive cells use the low end of
  the ramp. Do not modify `BrailleRamp` stops or `palette.json`; the existing
  semantic ramps (Capacity/Activity/Heat/Pulse/Power/Velocity) remain authoritative.
- Optional small visibility adjustment if visual check shows low-end Activity
  too dark when dimmed: adjust `INACTIVE_GRAPH_DIM` (e.g. 0.25–0.35), not the
  palette. Capture the chosen constant in the report.

## 3. Test plan

Update/extend `vitriol-tui` tests (currently 104 passed):

1. **Single-row layout assertions**
   - Existing 132×42 / 100×30 / 80×24 tests keep passing with updated expected
     focus/GPU rows.
   - Add a regression test across heights (e.g. 132×42, 100×30, 80×24) that
     finds every engine/focus graph line (`▲ pre` / `▼ dec` / `ctx`) and
     asserts it is one line with both labels/values where applicable, and that
     **no trimmed line consists only of spaces + braille glyphs** (the old
     blank-label second row).
   - `▲ pre` count remains 4 (2 engine headers + focus + active slot row) and
     `▼ dec` count 4 where fixtures have both phases; confirm no duplicated
     graph lines.
2. **Colour-intensity assertions**
   - Add a helper in `ui.rs` tests that renders at a size and returns cells
     with `(symbol, fg)` from the `TestBackend` buffer.
   - Unit-test `raster_row_spans()` directly with synthetic `RasterCell`:
     - unfilled → `FAINT`;
     - active filled at distinct levels (e.g. 0.2, 0.8) → two distinct
       `Activity.color(level)` foregrounds;
     - inactive filled at 0.8 → `theme::dim_color(Activity.color(0.8))`,
       distinct from active and **not `theme::MUTED()`**.
   - Render prepared dashboard with seeded histories:
     - active engine/focus graphs contain ≥2 distinct ramp foreground colours
       across braille cells;
     - inactive engine phase and idle slot context graphs contain at least one
       coloured (dimmed ramp) foreground distinct from `FAINT` and `MUTED`;
     - baseline cells remain `FAINT`.
   - Test `theme::dim_color` / blend helper for all themes: result differs from
     input and is closer to the active background; palette test stays green.
3. **History/semantics regression**
   - Existing history tests (phase separation, idle persistence, identity
     resets, cap) unchanged and green.
   - No-block-glyph and baseline `⣀` assertions remain.
4. **Docs**
   - Update `docs/OPERATIONS.md` and `docs/CONFIG_REFERENCE.md`:
     - remove “2 rows = 8 levels”, “2 rows tall on tall/wide terminals” and
       “inactive phases are dimmed/muted” flat-gray wording;
     - state every graph is one row, 4 vertical dot levels × 2 samples/cell;
       colour uses the theme ramp continuously, active full ramp, inactive
       dimmed ramp (hue/intensity preserved), baseline faint;
     - mention height budget/focus details freed by single-row layout.
   - Write report `.opencode/plans/2026-12-25-21xx-single-row-braille-color-report.md`
     and mark this plan DONE; include exact commits/tests/build evidence.

## 4. Invariants

- **I1**: Every Dashboard gauge graph is one terminal row; no label/value
  continuation row or orphaned braille-only line exists at any supported size.
- **I2**: Telemetry semantics, routing, `--dump` output, history stores,
  phase separation, 120-sample cap, identity resets and numeric values are
  unchanged; no engine/router/API changes.
- **I3**: Filled active cells use `BrailleRamp::color(cell.level)` continuous
  colour intensity; inactive filled cells use a dimmed ramp colour (not flat
  muted); baseline/unfilled cells use faint `⣀`.
- **I4**: No block sparklines (`▁▂▃▄▅▆▇█`) and no horizontal gauge fills.
- **I5**: `officina/theme/palette.json` and `BrailleRamp` stops are unchanged;
  all three themes render and existing palette-pin tests remain green.
- **I6**: 132×42, 100×30 and 80×24 layouts stay within height/width; critical
  engine, token, warning, focus and GPU values remain visible.
- **I7**: Release build / `--dump` sanity and `scripts/verify-fast.sh
  --no-engine` remain green; TUI test count grows with the new colour/layout
  tests and all pass.

## 5. Tasks (suggested stages)

1. **Stage 1 — theme dim helper**
   - Add `INACTIVE_GRAPH_DIM` / `dim_color()` (or pure blend helper) in
     `vitriol-tui/src/theme.rs`; add unit tests across `ALL` themes.
2. **Stage 2 — UI single-row + colour policy**
   - Remove `graph_rows` threshold/args and `gauge_block_lines` continuation
     row; add one-row `gauge_line()`.
   - Change `raster_row_spans()` inactive branch to dimmed ramp; rename
     `muted` to `inactive`; update all callers (idle slot, engine/focus phases;
     active GPU/host unchanged).
   - Update existing layout tests and add orphan-line/colour tests; run
     `cargo fmt --check` + `cargo test` in `vitriol-tui`.
   - Commit Stage 1+2 (or one focused UI commit after tests pass).
3. **Stage 3 — docs, release, report**
   - Update `docs/OPERATIONS.md` / `docs/CONFIG_REFERENCE.md`.
   - Build `cargo build --release`, run `scripts/verify-fast.sh --no-engine`,
     smoke `--dump`; write report, mark plan DONE, commit.
   - Note operator must restart the running TUI to load the binary.

## 6. Out of scope / open choices

- No change to engine, router, poller HTTP, sidecar or GPU telemetry.
- No change to `raster.rs` multi-row primitive API (UI simply stops using
  multi-row; primitive tests remain). Could simplify the primitive later if
  desired, but not needed for this fix.
- Keeping 2 samples per braille cell (one foreground colour per cell, level =
  peak of the two samples). If exact per-sample colour is ever preferred, that
  requires one sample per cell at half the history density — not proposed here.
- No palette/ramp stop redesign unless the operator rejects the dimmed-ramp
  contrast after visual check.
