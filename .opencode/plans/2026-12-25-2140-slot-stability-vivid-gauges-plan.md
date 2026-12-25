# PLAN — Stable slot rows + vivid, non-jumpy gauge colour/scale

Date: 2026-12-25 21:40 CET. Mode: PLAN (Markdown only; no code changed).
Status: **DONE (2026-12-25 21:50 CET)** — report:
`.opencode/plans/2026-12-25-2150-slot-stability-vivid-gauges-report.md`.
Commits: `45cb221` (history/order), `38e79fc` (slot layout/colour), final
docs/report commit.
Follow-up to:
`.opencode/plans/2026-12-25-2115-one-row-braille-color-intensity-plan.md` (DONE),
report `.opencode/plans/2026-12-25-2130-single-row-braille-color-report.md`.

## 0. Goal / operator direction

- “I still see the individual slots jump around with slots. It's annoying in
  trying to read a consistent signal.”
- “Also, the colors really aren't as vibrant as the gpu ones. The gpu colors do
  a better job standing apart from the background.”

Two goals:

1. **Stable, aligned slot rows**: fixed display order, fixed column layout, a
   single consistent slot-row signal (context fill history), and slot history
   reset when a new task acquires the slot so stale task traces never bleed
   into the new signal.
2. **Vivid, steady colour/intensity**: brighten Activity ramps away from the
   near-background `DARK_TEAL` low stop, reduce inactive dimming, and replace
   twitchy per-poll `Auto` rate scaling with rounded sticky ceilings shared by
   engine/focus graphs on each engine.

No engine/router/API/telemetry contract changes. `--dump` stays plain text.

## 1. Findings

### 1.1 Slot rows jump around

- `ui.rs::slot_row_line()` has separate idle and active layouts. Active rows put
  phase + rate before the raster (`▲ pre  336.0 t/s [raster] …`), while idle
  rows omit that block (`○ idle [raster] …`). The braille raster therefore
  shifts left/right by ~10 columns whenever a slot idles or activates.
- The active slot-row raster changes **what it measures** by phase:
  - prefill → `prefill_pct` history with `BrailleRamp::Activity` + `pre` label;
  - decode/idle → `context_pct` history with `BrailleRamp::Capacity` + `ctx`
    label.
  At prefill→decode the same row switches series and ramp, creating a visual
  discontinuity.
- `history.rs::GaugeStore::record_engine()` keys slot history only by
  `(upstream, slot.id)` and never resets it on a task change. When a new task
  acquires that physical slot, the row displays the new task text over the
  previous task's trace (up to 120 samples / ~4 min).
- `poller.rs::parse_slots()` preserves incoming JSON order. The engine
  currently returns ids `0,1`, but the TUI does not explicitly sort by
  `slot.id`, so display/focus order depends on server array order.
- Engine/focus rate graphs use `RasterScale::Auto { floor: 1.0 }` over the
  visible 120-sample window. Every new peak (or a peak aging out) rescales the
  whole visible trace, making previously steady bars change height/colour
  together.

### 1.2 GPU colours are more vibrant

- GPU gauges (`render_metric_row` / compact GPU) render **active full-brightness
  ramps at fixed scales**, typically at high ramp fractions:
  - VRAM `Capacity` ~85% → white/yellow/orange/red,
  - Util `Activity` 50% → bright green/cyan,
  - Temp `Heat` 50/100 → gold,
  - Power `Power` 50% → green/gold,
  - Clocks `Pulse` 90% → cyan.
- Slot/engine rate graphs use `BrailleRamp::Activity`, whose current low stop
  is `DARK_TEAL #0B5E4C` — very close to Vitriol BG `#0D1117`. With `Auto`
  scaling to a moving max, much of each trace sits in the dark low end.
- Inactive graphs then blend another 35% toward the background
  (`INACTIVE_GRAPH_DIM = 0.35`, `theme::dim_color`), crushing the low end
  further. GPU graphs never take the inactive path (`inactive = false`).
- Slot prefill uses Activity (dark low end); idle context is dimmed Capacity.
  Only GPU rows consistently combine bright ramps with mid/high fixed-scale
  fractions.
- `theme::BrailleRamp::Activity` currently `[DARK_TEAL, GREEN, CYAN]`; Capacity,
  Heat, Power, Pulse, Velocity all use brighter stops. Palette roles are pinned
  to `officina/theme/palette.json` and do not need changing.

## 2. Design

### 2.1 Stable slot order

- In `poller.rs::parse_slots()`, sort parsed slots by `id` before returning:
  `slots.sort_by_key(|s| s.id)`.
- Snapshot slot order then drives `engine_table_lines`, `focus` default and
  `cycle_focus` consistently; add a parse test with reversed/out-of-order ids
  asserting sorted output.

### 2.2 Reset slot history on new task acquisition

- Extend `history.rs` observation so a slot's histories are cleared when a new
  task arrives on that physical slot, then the current sample is pushed:
  - reset when `slot.is_processing` and the current task identity (`id_task`)
    differs from the previous slot's `id_task` (or previous slot absent);
  - do **not** reset on idle/release with the same task (idle keeps context
    history and rate series push 0 as today);
  - engine-level histories remain continuous across slot tasks.
- Implementation can compare against `previous` snapshot slots in
  `GaugeStore::observe_engines` (or track last task per `SlotKey` in
  `GaugeStore`); resetting only `self.slots[key]` preserves engine/GPU/host
  history.
- Tests:
  - active task A → active task B on same slot resets that slot's series to
    length 1 with current sample; engine history keeps both samples;
  - active task A → idle same task keeps history and zeros prefill/decode;
  - task change on slot 0 does not reset slot 1 or engine history.

### 2.3 Fixed slot-row columns and one stable signal

Redesign `ui.rs::slot_row_line()` around fixed column widths and a single
raster quantity so the braille block never shifts or changes meaning:

- Columns (fixed width at a given terminal width, same for every row):
  1. ` {marker} s{:<2} ` marker/slot id;
  2. fixed phase+rate block: active `▲ pre` / `▼ dec` + `{rate:>5.1} t/s`;
     idle `○ idle` + blank placeholder, all padded to the same width;
  3. slot braille raster — always `context_pct` history at
     `RasterScale::Fixed { 0..1 }` with `BrailleRamp::Capacity`, same cells
     width from `graph_cells` for every phase (idle/prefill/decode);
  4. fixed context percentage label `ctx NN%` (computed for idle/prefill/decode
     from `slot_context_ratio`; prefill percentage is already shown by the
     `processed/total` count and focus detail);
  5. fixed count column: idle `filled/window`, prefill `processed/total`,
     decode `n gen`;
  6. fixed task column (active `task N`, idle blank or muted same-width
     placeholder).
- The row no longer switches between `prefill_pct` and `context_pct` and no
  longer shifts the raster when phase changes. Prefill progress remains visible
  in the count (`66081/121639`) and focus pane; focus still has separate
  `▲ pre` / `▼ dec` / `ctx` rasters.
- `prefill_pct` history remains recorded for existing history tests/future use
  (or is retained as internal history), just not the slot-row raster.
- Tests render mixed active/idle fixtures at 132×42, 100×30, 80×24 and assert:
  - every slot row's first braille column is the same x-coordinate regardless of
    idle/prefill/decode state;
  - `ctx NN%` appears on idle and active slot rows; prefill count still
    contains `66081/121639`;
  - row loses no existing `○ idle` / task / tokens fields;
  - slot order matches id order even if fixture engine slots are supplied
    out of order.

### 2.4 Vivid colour ramps and inactive dim

- Change `theme::BrailleRamp::Activity` stops from
  `[DARK_TEAL, GREEN, CYAN]` to vivid palette stops `[GREEN, CYAN]` (or
  equivalent bright stops using only palette roles; no `palette.json` change).
  - This raises the low end well above background on all themes:
    Vitriol green `#3FB950`, Aethership `#98BB6C`, Alkahest `#39FF14`
    against dark backgrounds.
- Reduce `theme::INACTIVE_GRAPH_DIM` from `0.35` to `0.20` (blend 20% toward
  BG), so inactive graphs remain visibly muted but retain saturated colour and
  stand off the background. Active graphs stay full ramp.
- Slot-row context raster now uses the same `Capacity` ramp at fixed 0..1 as
  GPU VRAM, giving the slot rows GPU-like vibrancy by construction.
- Add theme tests:
  - Activity stops are `[GREEN, CYAN]` (current theme) and the low stop has
    strong RGB distance from active background for all themes (`> 150` sum
    absolute channel distance), never `DARK_TEAL`;
  - dim colour still differs from original and moves closer to background;
    new dim factor expected;
  - rendered dashboard active/inactive graph colours remain in the ramp set
    and no flat `MUTED` braille cells.
- Update existing rendered-colour tests to use the new Activity stops/dim
  factor.

### 2.5 Steady rate scales (sticky rounded ceilings)

Replace twitchy `Auto` scaling for engine/focus prefill/decode rates with
rounded sticky ceilings:

- Add `peak: f64` tracking to `history::Series` (updated by `push`, reset with
  `Series::default()` when identity/task resets).
- Add pure `nice_ceiling(value: f64) -> f64` helper (e.g. step ladder
  `1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10 × 10^n` with a small headroom factor
  ~1.05) so 336 → 400, 545 → 600, 40 → 50, 15 → 20.
- Engine graph prefill/decode scales use the engine's sticky
  `prefill_tps.peak` / `decode_tps.peak` → `Fixed { 0, nice_ceiling(peak) }`.
- Focus prefill/decode graphs use the **engine's** prefill/decode sticky peak
  (so all slots on an engine share the same scale and focusing another slot
  does not rescale); fallback to current value if history missing.
- Peaks reset only on engine PID change/disappearance (existing reset path);
  never shrink as samples leave the 120-sample window, eliminating whole-trace
  rescaling. Typical rates sit mid/high on the bright `GREEN→CYAN` ramp
  (e.g. decode 40/50 = 0.8 cyan; deep prefill 300/600 = 0.5 green-cyan;
  shallow 545/600 = 0.9 cyan).
- Slot-row context raster stays fixed `0..1`; GPU fixed scales unchanged.
- Tests:
  - `nice_ceiling` cases (0/1/15/40/336/545/1000, non-finite safe);
  - `Series::push` updates peak and cap eviction does not lower peak; reset
    clears peak;
  - history task reset clears slot peaks; engine peak survives slot task
    change;
  - rendered active engine/focus rate cells now use the sticky fixed ceiling
    colours (expected colours computed from `Fixed` scale), and a new peak
    does not change earlier raster cell levels within the same history
    (unit test on raster/scale inputs).
- Host memory auto-scale is out of scope for this pass (not a slot signal);
  GPU fixed scales unchanged.

## 3. Docs / report / verification

- Update `docs/OPERATIONS.md` and `docs/CONFIG_REFERENCE.md`:
  - slot rows fixed columns + sorted by id; slot-row raster always context
    fill history; slot history resets on new task acquisition;
  - Activity ramp green→cyan (vivid low stop), inactive dim 20% toward
    background, sticky rounded engine rate ceilings shared by focus; GPU fixed
    scales unchanged.
- Report:
  `.opencode/plans/2026-12-25-22xx-slot-stability-vivid-gauges-report.md`;
  mark this plan DONE with commits/tests.
- Verification:
  - `cargo fmt --check`
  - `cargo test` in `vitriol-tui` (expect existing 107 + new tests)
  - `scripts/verify-fast.sh --no-engine` PASS
  - `cargo build --release`, `vitriol-tui --dump` smoke
  - Fixture tests 132×42 / 100×30 / 80×24.
- Commit stages individually (history/scale + slot layout/theme + docs/report).

## 4. Invariants

- **I1** Slot rows are displayed in ascending `slot.id` order; focus cycle and
  default focus follow that stable order.
- **I2** Slot-row braille is always context-fill history at fixed 0..1 with
  `Capacity` ramp; the raster's column position is identical across idle,
  prefill and decode states at a given terminal width.
- **I3** Slot histories reset when a new task acquires that slot (different
  `id_task` while processing); idle release with the same task retains history;
  engine/GPU/host histories and slot-to-slot isolation unchanged.
- **I4** Engine/focus prefill/decode rate graphs use shared per-engine sticky
  rounded fixed ceilings; they never rescale on window peak decay; reset only
  on engine identity change.
- **I5** Activity ramp stops are vivid palette colours (`GREEN→CYAN`, no
  `DARK_TEAL` low stop); inactive dim factor 0.20; active graphs full ramp;
  unfilled baseline faint `⣀`; no flat `MUTED` braille; palette.json unchanged.
- **I6** Telemetry, poller HTTP endpoints, router, `--dump`, history cap 120,
  phase separation and exact numeric values unchanged; no engine/router/API
  changes.
- **I7** Single-row graphs, no block sparklines/horizontal fills, 132×42 /
  100×30 / 80×24 layouts and warnings/tokens/focus/GPU values remain visible.
- **I8** Full TUI tests, `cargo fmt --check`, release build and
  `scripts/verify-fast.sh --no-engine` pass.

## 5. Tasks

1. **Stage 1 — history + scale primitives**
   - Sort `parse_slots` by id + test.
   - Add `Series.peak`, `nice_ceiling`, slot task-change reset in
     `GaugeStore::observe_engines` + tests; preserve engine/host history.
2. **Stage 2 — slot row + vivid colour/scale UI**
   - Fixed-column `slot_row_line` with always-context raster/`ctx NN%`; update
     existing expectations; add alignment/order tests.
   - Activity ramp `[GREEN, CYAN]`, `INACTIVE_GRAPH_DIM = 0.20`, dim/visibility
     tests; update colour assertions.
   - Engine/focus sticky fixed ceilings using engine peaks + tests.
3. **Stage 3 — docs, release, report**
   - Update OPERATIONS/CONFIG_REFERENCE, build release, run full tests +
     `verify-fast`, `--dump` smoke; write report, plan DONE, commits.
   - Operator restarts TUI to load rebuilt binary.

## 6. Out of scope / notes

- No session-vs-physical-slot identity redesign: slot rows remain physical
  slots `s0/s1`; displayed task id distinguishes tasks and history resets on
  task change.
- Prefill progress remains in the count (`processed/total`) and focus details;
  slot-row raster is context-only for a stable signal.
- Host memory gauge remains auto-scaled; GPU fixed scales unchanged.
- If sticky engine ceiling ever becomes too high for a much slower later model
  on the same PID, engine PID change resets it; normal task turnover does not.
