# Report — btop-style visual Dashboard

Date: 2026-12-25 19:32 CET.
Plan: `.opencode/plans/2026-12-25-1925-btop-visual-dashboard-plan.md` (DONE).
Previous telemetry plan/report:
`.opencode/plans/2026-12-25-1900-smart-tui-situation-plan.md`,
`.opencode/plans/2026-12-25-1910-smart-tui-situation-report.md`.

## Result

The Dashboard now presents telemetry as a btop-style visual console instead of
prose cards, with the same truthful data layer and fallbacks:

- **Shared header**: compact status line (engines, active/total slots, prefill/
  decode slots, pooled prefill + decode t/s, router up count, warning count),
  profile/model once (alias at wide widths), router line with colored status
  pips + reserved counts + sessions/spills/failovers, latest route when
  relevant, warnings only when present.
- **Engine/slot table**: one header per router upstream (`gpu1 :8281 ready GPU1
  uncapped done …` / `gpu0 :8280 ready GPU0 cap 0.65 (18/28 SM) D …`), one row
  per slot. Active rows: phase glyph (`▲ pre` / `▼ dec`), per-slot rate
  sparkline over up to 60 polls, current rate, one inline braille phase/context
  bar + %, current token count, task id. Idle rows collapse to muted
  `○ idle · filled/window`.
- **Focus pane**: exact raw facts for selected `(upstream, slot)` — phase/rate/
  task, full prompt count (new + cached + filled/window), exact Done prompt/
  generated/cache-hit/TTFT/draft, PID/GPU placement/VRAM, cap, restore/KV I/O,
  last completed task. `↑`/`↓` or `k`/`j` selects rows.
- **GPU/host strip**: existing BrailleRamp GPU bars at tall sizes; on short
  terminals collapses to per-GPU one/two-line compact braille bars + host
  MemAvailable/free VRAM so engine rows, tokens, warnings and focus stay
  visible at 80x24.
- **Logs sidebar / Caduceus / Logs tab / action menus** keep existing
  behavior and composite slot keys.
- `vitriol-tui --dump` remains the exhaustive plain-text view (raw counts and
  all details unchanged), sharing the same situation calculations.

## Commits

- `01ac261` tui: sparkline/compact visual primitives + per-slot rate history
- `badfb0f` tui: btop-style visual situation dashboard
- final docs/report/plan commit below

## Key code changes

- New `vitriol-tui/src/graph.rs`: pure 8-level block sparkline
  (`▁▂▃▄▅▆▇█`), auto-scaled per visible window with a 1.0 floor, inactive zero
  cells, non-finite tolerance, width clipping/padding; 7 tests.
- `vitriol-tui/src/app.rs`: replaced single per-engine `decode_history` with
  `slot_rates: BTreeMap<(upstream, slot), VecDeque<f64>>` (cap 60), reset on
  engine PID change/disappearance, focus selection `focus_slot` defaulting to
  first active slot and cycling in display order; composite-slot history/focus
  tests.
- `vitriol-tui/src/situation.rs`: added `SlotPhase`, `slot_phase`, `slot_rate`,
  `SlotBar`/`slot_bar`, `compact_count`, `compact_done_label`, exact
  `focus_lines` (4 short lines), `engine_gpu_tag`; existing Now/Done/warnings/
  dump helpers retained.
- `vitriol-tui/src/ui.rs`: replaced prose cards with visual Dashboard
  (`header_lines`, `engine_table_lines`, `slot_row_line`, inline sparkline/bar
  spans, `focus_lines`, compact/full GPU section, host line); responsive
  header/table/focus/GPU budgets; footer adds `[↑↓] focus`.
- `vitriol-tui/src/main.rs`: dashboard focus keys `Up/Down/k/j` gated to
  Dashboard + no logs sidebar; existing menu/log keys preserved.
- Docs: `docs/OPERATIONS.md` dashboard section rewritten; `docs/CONFIG_REFERENCE.md`
  smart TUI summary updated.

## Verification

- `cargo fmt --check` clean; `cargo test` in `vitriol-tui`: **105 passed**
  (started 91; +14 graph/history/visual/layout tests).
- Router unittest suite: **37 passed**.
- Release build: `cargo build --release` → `vitriol-tui/target/release/vitriol-tui`
  (4525648 bytes), `~/.local/bin/vitriol-tui` symlink points to it.
- Live `--dump` smoke after build: 2/2 engines up, router 2/2, raw Now/Done
  values and geometry still present (e.g. `slot1 task 37527 · prefill 82% ·
  130886/159672 new`, Done totals); data layer unchanged.
- UI fixture tests verify at **132, 100 and 80×24** columns:
  - both engines/ports/placement/cap/Done summaries,
  - active slot phase glyph, sparkline glyphs, braille bars, token counts,
    tasks, idle rows,
  - focus pane exact raw lines, warning visibility with profile mismatch,
  - split fallback one engine/four slot rows + router-off warning,
  - log sidebar composite title (`gpu0 slot 0`) while dashboard shrinks,
  - Aethership theme backgrounds and identity/draft facts.
- No live servers/configs changed by this lap; router/engines remained active.

## Residual / notes

- Running terminal TUI process (if still open from before) keeps the old
  process image; restart `vitriol tui` to load the rebuilt binary.
- Sparklines use reported slot task-average rates from 2 s polls as a trend
  indicator; current numeric rate is always printed beside them, and Focus/
  `--dump` retain exact raw values. History resets on engine PID change.
- GPU compact mode shows essential bars + power/clocks/PCIe on short
  terminals; full per-GPU bar cards appear when vertical room allows.
- Existing dead-code warnings (older unused model/router fields and
  situation summary helpers retained for compatibility) remain; no errors.
