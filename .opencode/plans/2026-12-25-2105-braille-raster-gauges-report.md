# Report — Braille vertical time-series gauges (all gauges, persistent decode/prefill)

Date: 2026-12-25 21:05 CET.
Plan: `.opencode/plans/2026-12-25-2045-braille-raster-gauges-plan.md` (DONE).
Previous UI reports:
`.opencode/plans/2026-12-25-2005-dashboard-section-dividers-report.md`,
`.opencode/plans/2026-12-25-1945-btop-visual-dashboard-report.md`.

## Result

Every Dashboard gauge is now a **standard 8-dot braille vertical time-series
raster**; blocks (`▁▂▃▄▅▆▇█`) and the old left-to-right horizontal fill bars are
gone. Prefill and decode are separate histories per engine/slot; idle/inactive
phases keep their braille raster rendered dimmed with a visible baseline
instead of disappearing or freezing a non-zero current rate.

## Commits

- `06bed0a` tui: 8-dot braille vertical raster primitive + typed persistent gauge histories
- `c39b2b0` tui: convert all Dashboard gauges to vertical braille time-series rasters
- final docs/report/plan commit below

## Implementation

### Raster primitive (`vitriol-tui/src/raster.rs`)
- Standard 8-dot Unicode braille mapping (left bits 0x01/0x02/0x04/0x40, right
  bits 0x08/0x10/0x20/0x80); `cells` terminal columns = `2*cells` samples,
  `rows` terminal rows = `4*rows` vertical levels (2 rows = 8 levels).
- `RasterScale::Auto { floor }` / `Fixed { min, max }`; sanitizes
  non-finite/negative values; latest samples right-aligned, left padded.
- Filled from bottom up; zero/empty samples render bottom baseline dots
  (`⣀`, U+28C0) so graphs remain visible when idle; positive values always
  light at least two dot rows. Returns `RasterCell { ch, level, filled }` for
  theme BrailleRamp coloring; 10 unit tests cover masks, multi-row, padding,
  clipping, scale, baseline, non-finite, zero size.

### Persistent histories (`vitriol-tui/src/history.rs`)
- `GaugeStore` with `Series { VecDeque<f64> }`, cap **120 samples** (~4 min at
  the 2 s poll):
  - `SlotHistories`: separate `prefill_tps`, `decode_tps`, `prefill_pct`,
    `context_pct`;
  - `EngineHistories`: separate `prefill_tps`, `decode_tps`;
  - `GpuHistories`: `vram_ratio`, `util_ratio`, `temp_c`, `power_ratio`,
    `sm_clock_mhz`, `mem_clock_mhz`;
  - `host_mem_available_mib`.
- `GaugeStore::observe(previous, current)` pushes every poll: inactive phases
  push 0 (history scrolls out to baseline), context retains fill, GPU/host
  values continue across idle. Resets only on engine PID change/disappearance,
  GPU uuid/name change/removal; idle never clears. Replaced old phase-mixed
  `App.slot_rates`; tests cover phase separation, idle persistence/cap,
  identity resets.

### Dashboard conversion (`vitriol-tui/src/ui.rs`)
- Removed `graph.rs` and `braille.rs`; no block or horizontal gauge glyphs
  remain in Dashboard code.
- **Persistent engine strip**: `▲ pre` and `▼ dec` braille graphs per engine
  under each engine header; separate histories; 2 terminal rows when
  `area.height >= 27 && width >= 100`, else 1-row compact; inactive phase
  labels/graphs dimmed/muted, baseline dots visible.
- **Slot rows**: background block sparkline and horizontal phase bar replaced
  by a 1-row braille history raster for prefill%/context fill; phase
  glyph/word, current rate, % label, token count/task retained; idle rows now
  keep a muted context raster + `○ idle · filled/window`.
- **Focus pane**: selected slot shows persistent `▲ pre`, `▼ dec`, `ctx`
  braille rasters (muted when inactive/idle) plus existing exact raw detail
  lines; layout height budget accounts for focus graph rows.
- **GPU cards**: VRAM/Util/Temp/Power/Clocks rows each use a 1-row braille
  time-series raster in the old bar column with exact values unchanged; GPU
  compact strip carries 1-row braille rasters for all five metrics (two-line
  full compact, or packed one-line at very short height) plus PCIe/process
  text.
- **Host line**: MemAvailable converted to a small braille raster with exact
  GiB/free VRAM text.
- Height budget updated: shared profile line and warning cap compact at
  80×24; graph rows reserved before optional focus/GPU text; no gauge graph
  dropped for critical state. Section rules (`ENGINES`/`FOCUS`/`GPU / HOST`)
  retained.
- `--dump` unchanged (plain-text exhaustive view untouched); no poller/API/
  engine changes.

## Verification

- `cargo fmt --check` clean.
- `cargo test` in `vitriol-tui`: **104 passed** (old block/braille tests
  removed with modules; new raster/history/UI tests added; updated fixtures at
  132×42, 100×30, 80×24 assert braille glyphs, visible baseline `⣀`, no block
  glyphs, 2 engines + focus + slot separate prefill/decode labels, idle muted
  graphs remain, GPU gauges Power/Clocks/VRAM/Util/Temp rasters present).
- Release build `cargo build --release` succeeded; `~/.local/bin/vitriol-tui`
  symlink points at rebuilt `target/release/vitriol-tui`.
- `scripts/verify-fast.sh --no-engine`: **PASS** (shell/Python checks, 104 TUI
  tests; engine code untouched).
- Live `vitriol-tui --dump` smoke after rebuild shows unchanged telemetry data
  (2 engines, prefill/decode pool, slot data); live servers untouched.

## Residual / notes

- Running TUI process keeps old binary until restarted (`vitriol tui`).
- History is in-memory (~4 min at 2 s polls) and resets on TUI/engine identity
  restart; no disk persistence by design.
- Full GPU cards retain their 8-row layout with 1-row braille per metric;
  engine/focus graphs use 2-row braille only when dashboard height ≥27 and
  width ≥100 (132×42); 100×30 gets 2-row at exactly height 27, 80×24 uses
  1-row compact everywhere.
- Existing dead-code warnings (unused model fields/`raster::bounded`) remain;
  no errors.
