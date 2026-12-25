# PLAN — Braille vertical time-series gauges (all gauges, persistent decode/prefill)

Date: 2026-12-25 20:45 CET. Mode: PLAN (Markdown only; no code changed).
Status: **DONE (2026-12-25 21:05 CET)** — report:
`.opencode/plans/2026-12-25-2105-braille-raster-gauges-report.md`.
Commits: `06bed0a` (braille raster + histories), `c39b2b0` (Dashboard gauge
conversion), final docs/report commit.
Supersedes the block-sparkline/horizontal-gauge presentation from:
`.opencode/plans/2026-12-25-1925-btop-visual-dashboard-plan.md`,
`.opencode/plans/2026-12-25-1955-dashboard-section-dividers-plan.md`.
Data source and hardening contracts are unchanged.

## 0. Goal

Operator direction:

- “I do like it being a vertical time series raster. In fact, I would prefer
  that for all gauges, but it just needs to be in braille.”
- “the rest of the plan including the persistent decode and prefill that are
  mute when idle.”

So every Dashboard gauge becomes a **braille vertical time-series raster** (not
left-to-right fill bars and not `▁▂▃▄▅▆▇█` blocks), with **separate prefill and
decode histories** that stay visibly rendered while inactive, dimmed/muted,
with recent activity scrolling out to a zero baseline rather than disappearing
or freezing a fake live rate.

Exact numeric values stay printed next to every graph. `--dump` stays the
exhaustive plain-text view. No engine/router/API data changes.

## 1. Findings / current state

- `vitriol-tui/src/graph.rs` is an 8-level **block** sparkline
  (`BLOCKS = ▁▂▃▄▅▆▇█`), used only by `ui::sparkline_spans`.
- `vitriol-tui/src/braille.rs` is a **6-dot horizontal fill bar**
  (`bar(ratio,cells)`, fills left→right); it is used for slot prefill/context
  bars and GPU metric bars. Neither is a standard 8-dot vertical time-series
  raster.
- `App.slot_rates` is one `VecDeque<f64>` per `(upstream, slot)` with cap 60,
  and `situation::slot_rate(slot)` switches units by phase
  (`prompt_tps` while prefilling, `decode_tps` while decoding, 0 idle). Thus
  prefill and decode are mixed in one series, and `slot_row_line()` returns
  early for idle rows before drawing a graph.
- Only slot rates have history today. GPU gauges are current-value horizontal
  bars; engine prefill/decode and context/prefill gauges have no time series.
- Layout is already tight at 80×24: divider rows + engine/slot rows + focus +
  compact GPU strip fill the dashboard area; any new graph rows need an
  explicit height budget (see §3.4).
- Existing theme ramps (`theme::BrailleRamp`) and tests (106 TUI tests,
  responsive fixtures at 132/100/80×24) provide the styling and test harness.

## 2. Braille raster primitive

Create a dedicated module (`vitriol-tui/src/raster.rs`) for the vertical
time-series raster; retire block `graph.rs` from UI use.

### 2.1 Geometry

Use **standard 8-dot Unicode braille** (U+2800..U+28FF), 2 dot-columns × 4
dot-rows per terminal cell:

```
dot bits:  left col  top→bottom: 0x01, 0x02, 0x04, 0x40
           right col top→bottom: 0x08, 0x10, 0x20, 0x80
```

- A raster of `cells` terminal columns and `rows` terminal rows has
  `cells*2` time-sample columns and `rows*4` vertical dot levels.
- One terminal row → 4 vertical levels per sample; two rows → 8 levels
  (true btop-like resolution), 2 samples per cell width.
- Latest sample is at the right edge; missing history is left-padded with
  baseline cells.
- Filled area from bottom up per sample column (zero/empty → bottom-row
  braille baseline dots, e.g. faint `⣀`, so the graph remains visible rather
  than blank).

### 2.2 API (pure, unit-tested)

```rust
pub enum RasterScale {
    Auto { floor: f64 },      // auto-max over visible window, floor avoids div0
    Fixed { min: f64, max: f64 },
}

pub struct RasterCell {
    pub ch: char,
    pub level: f64,    // 0..1 normalized for theme::BrailleRamp coloring
    pub filled: bool,  // false for baseline-only/empty dots
}

/// Build `rows` terminal rows x `cells` glyphs from latest values.
pub fn raster(
    values: &[f64],
    cells: usize,
    rows: usize,
    scale: RasterScale,
) -> Vec<Vec<RasterCell>>;
```

- Sanitize non-finite/negative values to 0; clamp to scale.
- Filled area uses bottom-to-top dots; for each cell combine left/right
  sample columns into one braille mask.
- `level` per cell based on column/value fraction for gradient coloring;
  `filled` indicates at least one non-baseline dot (UI can dim blank/empty).
- Tests: exact 8-dot mask mapping (known glyphs), one-row vs two-row
  height/levels, left padding/long clipping (latest right edge), zero baseline,
  non-finite/negative handling, fixed vs auto scale, width/height 0 safe.

## 3. Histories (separate phases, persistent, muted when idle)

Replace `slot_rates` with a typed history store in `App` (or a small
`history.rs` module), sampled every TUI poll (2 s), cap **120 samples (~4 min)**
per series:

```rust
pub struct SlotHistories {
    pub prefill_tps: VecDeque<f64>,
    pub decode_tps: VecDeque<f64>,
    pub prefill_pct: VecDeque<f64>,
    pub context_pct: VecDeque<f64>,
}
pub struct EngineHistories {
    pub prefill_tps: VecDeque<f64>,
    pub decode_tps: VecDeque<f64>,
}
pub struct GpuHistories {
    pub vram_ratio: VecDeque<f64>,
    pub util_ratio: VecDeque<f64>,
    pub temp_c: VecDeque<f64>,
    pub power_ratio: VecDeque<f64>,
    pub sm_clock: VecDeque<f64>,
    pub mem_clock: VecDeque<f64>,
}
pub struct HostHistories { pub mem_available_mib: VecDeque<f64> }
```

Rules:

- **Never phase-mix.** Each slot pushes `prompt_tps` into `prefill_tps` (else
  0), `decode_tps` into `decode_tps` (else 0), prefill percent into
  `prefill_pct` (else 0), and context `filled/window` into `context_pct`
  (idle retains its last fill level).
- Engine `prefill_tps` / `decode_tps` come from `EngineNow` live gauges/fallback
  per engine; push 0 for an inactive phase so old activity scrolls out and the
  graph remains at the dim zero baseline.
- GPU histories push ratios/levels every poll:
  `vram = used/total`, `util = pct/100`, `temp_c` (0..100), `power = draw/limit`
  (or 0 if limit 0), `sm_clock`, `mem_clock`; histories are retained while
  values are flat and across idle periods.
- Host `mem_available_mib` pushed each poll.
- **Reset only on identity change/disappearance**: engine PID change or engine
  removal clears that engine + its slot histories; GPU index+uuid/name mismatch
  clears that GPU history; otherwise idle keeps history (no clear on idle).
- All histories bounded at 120; no persistence to disk (in-memory console only).
- Tests: separate prefill/decode series (phase change doesn't leak units);
  zeros pushed when idle and old samples scroll out; graphs stay non-empty;
  cap 120; reset on PID/engine disappearance and GPU identity change; context
  retains fill; GPU buffers sync with snapshot.

## 4. Gauge inventory and rendering

Every current gauge is mapped to a braille raster with exact numeric text still
displayed:

| Gauge | Series / scale | Location | Idle behavior |
|---|---|---|---|
| Engine prefill rate | `EngineHistories.prefill_tps`, auto floor 1 | engine header graph strip | always shown; muted baseline/decaying when no prefill active |
| Engine decode rate | `EngineHistories.decode_tps`, auto floor 1 | engine header graph strip | always shown; muted baseline/decaying when no decode active |
| Slot prefill % | `SlotHistories.prefill_pct`, fixed 0..1 | slot row (replaces old `pre` bar) | persists; baseline/muted when idle/decoding |
| Slot context fill % | `SlotHistories.context_pct`, fixed 0..1 | slot row (replaces old `ctx` bar) / focus | flat muted plateau while idle; current `%` text only when active |
| Slot prefill/decode rate | `SlotHistories.prefill_tps/decode_tps`, auto floor 1 | Focus pane (selected slot) | both shown; inactive phase muted/decaying |
| GPU VRAM | `vram_ratio`, fixed 0..1 | GPU card row / compact GPU | always shown; ramp color by level |
| GPU util | `util_ratio`, fixed 0..1 | GPU card row / compact GPU | always shown; ramp Activity |
| GPU temp | `temp_c`, fixed 0..100 | GPU card row / compact GPU | always shown; ramp Heat |
| GPU power | `power_ratio`, fixed 0..1 | GPU card row / compact GPU | always shown; ramp Power |
| GPU clocks | `sm_clock`/`mem_clock`, fixed sensible full-scale (documented, exact MHz printed) | GPU card row / compact GPU | always shown; ramp Pulse |
| Host memory | `mem_available_mib`, auto floor | host line | always shown |

### 4.1 Rendering style

- Remove block sparkline usage (`graph.rs`/`▁▂▃▄▅▆▇█`) and horizontal
  `braille::bar` gauge usage from the Dashboard. (Existing `braille.rs`
  horizontal primitive can be deleted or left unused/removed with tests;
  prefer one raster implementation for clarity.)
- Active phase graph: colored via the matching `BrailleRamp` (`Activity` for
  prefill/GPU util, `Velocity` or `Activity` for decode, `Capacity` for
  VRAM/context, `Heat` for temp, `Power`, `Pulse` for clocks).
- Inactive/muted phase graph: same cells/data but rendered with dim/faint style
  (`theme::muted()`/current faint) and baseline dots, **still visibly present**.
  Recent active samples remain visible in the window but dimmed; zero columns
  draw bottom baseline dots so an idle engine/slot shows a visible flat braille
  line, not empty space.
- Keep current numeric value and exact units next to each graph; exact raw
  numbers remain in Focus/`--dump`. Multi-row graphs color per cell/row using
  `level`; baseline-only cells use faint style.
- No frozen old rate: persistence means the graph never disappears; inactive
  periods push 0 and history scrolls left over the 4-minute window, leaving a
  visible zero baseline. (Existing last nonzero may be visible dim until it
  scrolls off; not re-labelled as current.)

### 4.2 Layout / height budget

- **Engine graph strip** (persistent prefill + decode):
  - At tall/wide (`area.height >= 28 && width >= 110`): each engine header is
    followed by a **2-row-tall** braille pair (`▲ prefill` graph + `▼ decode`
    graph side by side, each ~2×8–12 cells, rates + maybe compact labels)
    — 8 vertical levels.
  - Otherwise (100×30 and 80×24 compact): one **1-row** braille pair per
    engine in a single graph line (4 vertical levels, same two series), always
    visible.
- **Slot rows**: replace the old phase bar with one **1-row braille raster**
  of the current phase's fill history (prefill% or context%); keep phase
  glyph/word, current rate number, token count/task. Per-slot rate graphs are
  in Focus to avoid three rasters per row at 80 cols. Idle rows keep their
  context raster (muted) + `○ idle · filled/window`.
- **Focus pane**: selected slot shows its own persistent prefill and decode
  braille rasters (2-row when height allows, 1-row compact) plus context
  raster/fill and exact numbers; both shown muted when inactive.
- **GPU cards**:
  - Full mode (tall): each metric row (VRAM/Util/Temp/Power/Clocks) uses a
    **1-row vertical braille raster** inline where the horizontal bar was,
    exact value right-aligned; split/PCIe/process lines remain text.
  - Compact GPU mode (short/80×24): 1-row braille rasters inline for every
    metric, packed into the existing compact GPU lines (VRAM+Util+Temp on
    line 1; Power+Clocks on line 2, plus text values); at very tight height
    force compact lines rather than dropping gauges. Keep host memory raster
    on the host line.
- **Height policy**: reserve engine graph lines first (user priority), then
  keep warnings/focus critical values, reducing optional focus detail lines and
  compact GPU text before hiding any graph. Tests must pass at 132×42, 100×30,
  and 80×24; no panic/overflow; critical tokens, warnings, engine graphs and
  focus remain visible.
- **Width policy**: cell counts shrink from ~12–18 cells wide at 132 to ~8–10
  at 100 and ~6–8 at 80; numeric labels remain outside the raster; no block
  glyphs anywhere in gauges.

### 4.3 Navigation/interaction

- Existing `↑/↓`/`j/k` focus selection stays; Focus pane updates to show the
  selected slot's two persistent rate rasters + context raster.
- No new keys required; logs/sidebar/Caduceus unaffected.

## 5. Stage breakdown (each green + commit)

1. **Stage 1 — 8-dot braille raster primitive + history store**
   - Add `raster.rs` with `raster()`, 8-dot mapping, scales, tests.
   - Add typed `SlotHistories`/`EngineHistories`/`GpuHistories`/`HostHistories`
     in `app.rs`/new `history.rs`, replace `slot_rates`, separate phases,
     cap 120, identity resets, tests.
2. **Stage 2 — Convert all gauges to braille rasters + persistent graphs**
   - Remove block sparkline and horizontal bar gauge calls from `ui.rs`;
     add raster span/render helpers.
   - Engine header persistent prefill/decode graphs (2-row tall / 1-row
     compact), slot context/prefill raster replacing bar, Focus slot
     prefill/decode rasters, GPU card/compact all-metric rasters, host raster.
   - Muted idle styling + visible baseline dots; update layout height budget
     and UI fixtures at 132×42 / 100×30 / 80×24; update tests to assert no
     block glyphs, braille rasters present active/idle, prefill/decode
     separate, exact values still present, safe height/width.
3. **Stage 3 — Verification/docs/report**
   - `cargo fmt --check`, `cargo test` in `vitriol-tui` (106+new/updated),
     release build + symlink; `--dump` unchanged check; update
     `docs/OPERATIONS.md` gauge description; write report
     `.opencode/plans/2026-12-25-<HHMM>-braille-raster-gauges-report.md`;
     mark plan DONE. No engine/API changes, so `verify-fast.sh` optional
     (TUI tests/release are the gate; run it to confirm no regression if time).

## 6. Invariants

- **I1 — Truthful series, never phase-mixed.** Separate `prefill_tps` and
  `decode_tps` series per engine/slot; every raster displays only its own
  metric; numeric current value always printed; scale choice documented and
  unit-tested.
- **I2 — Persistent + muted when idle.** Every gauge raster remains rendered
  for every existing engine/slot/GPU even when inactive; inactive phase graphs
  use dim/faint style and zero baseline dots, with old activity scrolling out
  over the history window (never hidden, never a frozen non-zero rate labelled
  current).
- **I3 — Braille everywhere, no block/horizontal gauges.** All Dashboard
  gauges use the standard 8-dot vertical braille raster; no `▁▂▃▄▅▆▇█` blocks
  and no left-to-right `braille::bar` gauge fills remain; exact values and
  units retained.
- **I4 — Data/contracts untouched.** Telemetry comes from existing
  `EngineNow`/`EngineSnapshot`/`GpuSnapshot`/`SlotSnapshot`/`HostSnapshot`;
  no poller/router/API/engine changes; `--dump` output unchanged; hardening
  tests/gates unaffected.
- **I5 — Responsive/no lost critical info.** 132×42, 100×30 and 80×24 fixtures
  render all engine graphs, active tokens/rates, warnings, focus facts and GPU
  gauge rasters (compact) without panic/overflow; persistent engine graphs are
  reduced 2-row→1-row before being removed (never dropped for critical state).
- **I6 — Bounded cost.** Histories cap at 120 samples per series; raster
  rendering is pure and O(cells×rows); no new HTTP polls or dependencies;
  identity-change resets are deterministic and tested.
- **I7 — Gate.** `cargo fmt --check`, TUI tests, release build, `--dump`
  sanity, docs/report committed; running TUI restart noted.

## 7. Open questions / defaults (confirm or adjust)

1. **Inactive semantics**: default push 0 and scroll to visible zero baseline
   (never freeze a nonzero shape). Recent activity stays dimmed until it
   scrolls off over ~4 minutes. Confirm.
2. **History cap**: default 120 samples (~4 min at 2 s polls). Confirm or choose
   shorter/longer.
3. **Where prefill/decode graphs live**: default **engine header strip** for
   persistent engine decode/prefill (2-row when tall/wide, 1-row compact) plus
   **Focus pane** for per-slot decode/prefill rasters; slot rows get a 1-row
   context/prefill-progress raster, not two more rate graphs (80-col density).
   Confirm if you want tiny per-slot rate rasters on every row instead.
4. **GPU gauge height**: default 1-row braille rasters for all GPU metrics
   (VRAM/util/temp/power/clocks) in both full and compact modes; 2-row only
   for engine/focus where space permits. Confirm.
5. **History lifetime**: in-memory only; restarting TUI resets graphs.
   Confirm.
6. **Block code retirement**: remove `graph.rs` block implementation/tests
   rather than keeping both; `braille.rs` horizontal bar may remain only if
   used elsewhere (currently Dashboard-only) and will be removed from UI.
   Confirm.
