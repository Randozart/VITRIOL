# PLAN — btop-style visual Dashboard (one visual per piece of information)

Date: 2026-12-25 19:25 CET. Mode: PLAN (Markdown only; no code changed).
Status: **DONE (2026-12-25 19:32 CET)** — report:
`.opencode/plans/2026-12-25-1945-btop-visual-dashboard-report.md`.
Commits: `01ac261` (sparkline/compact primitives + per-slot history),
`badfb0f` (btop-style visual Dashboard), final docs/report commit.
Supersedes the prose-card layout from
`.opencode/plans/2026-12-25-1900-smart-tui-situation-plan.md` (data layer stays;
only the Dashboard presentation and small visual-history state change).

## 0. Goal

The operator's feedback on the smart TUI: “shows a lot more info, though
exceedingly dense” → **“better visuals per piece of information, like btop.”**

Keep the same truthful telemetry and fallbacks, but replace the prose-heavy
Dashboard with a btop-style operational console:

- a compact status header (one line + warnings only when present);
- fixed-column engine/slot rows where each piece of information has **one
  visual encoding** (sparkline for rates, bar for progress/context, colored
  status dot/phase marker, aligned compact numbers for totals);
- a **focus pane** with the exact raw facts for the selected engine/slot;
- btop-style GPU bars (reuse existing BrailleRamp gauges), responsive down to
  80 columns;
- `--dump` remains the exhaustive plain-text view, so the Dashboard can be
  glanceable without losing facts.

Non-goals: no poller/router/engine API changes, no new HTTP calls, no new
crates, no Logs-tab redesign, no attempt to clone btop pixel-for-pixel. Existing
fallback modes (router/direct/split) and warning semantics stay identical.

## 1. What exists now (constraints/findings)

- Telemetry/data layer is already multi-engine and truthful:
  `vitriol-tui/src/situation.rs` derives `EngineNow`, `EngineDone`, `PoolNow`,
  warnings, slot/Now/Done/detail strings; `poller.rs` polls router `/router/status`
  plus each upstream directly in parallel and attributes per-engine logs from
  `/proc/<pid>/fd/1`.
- `vitriol-tui/src/braille.rs` has horizontal braille gauges (`bar(ratio,cells)`,
  `BarCell` with `ch/t/lit`) used by GPU bars via `render_braille_bar`;
  `theme::BrailleRamp` has Capacity/Activity/Heat/Pulse/Power/Velocity ramps.
- Current Dashboard (`ui.rs:150-380`) is the dense prose layout: a 4–5 row
  header (Situation/warnings/router/last route/host), then two bordered engine
  cards each repeating Profile/Model/URL/status/placement/cap/Now/Done/Detail
  lines, then two 8-row GPU cards. Total height often exceeds 25 rows and
  forces long clipped sentences; same facts repeat across header and cards.
- App state already has good history/selection anchors:
  `decode_history: BTreeMap<String, VecDeque<f64>>` per engine, composite
  composite `prev_slots: HashMap<(String,u64),...>`, `slot_history` and
  `LogSource`/Logs sidebar. No per-slot rate history exists yet; no Dashboard
  focus selection exists yet.
- Tests are fixture-driven via ratatui `TestBackend` (`ui.rs tests`), 91 TUI
  tests green. `--dump` is tested via `situation::dump_text`; live `--dump`
  works against both cards.

## 2. Target Dashboard design

### 2.1 Skeleton (132 columns; compact forms for 100/80 below)

```text
╭ VITRIOL ── Dashboard  Logs ──────────────────────────── [T] aethership ─╮
│ 2/2 engines · 2/4 slots busy · pool 0 prefill + 31.5 decode t/s · :8279 │
│ profile kintsugi-inkling2-mini · model Kintsugi-Inkling-2-Mini-12G.gguf │
│ ROUTER  ● gpu1 1r  ● gpu0 1r   sessions 5 · spills 1 · last → gpu0      │
├─ ENGINES ────────────────────────────────────────────────────────────────┤
│ ▸ GPU1  :8281  ready  GPU1  uncapped    done 137.7k new  3.21M cache .81k gen  hit 96%  14.7s │
│    s0  ○ idle · 23/184k                                                   │
│    s1  ▼ decode  ▁▂▃▅▆▇▅▃▂ 17.8 t/s ██████████░░░ 83% ctx  835 gen  task 24402 │
│   GPU0  :8280  ready  GPU0  cap .65 18/28SM  done 93.7k new  4.32M cache 1.77k gen  hit 98%  6.4s │
│    s0  ▼ decode  ▁▂▃▄▅▄▃▂▁ 13.7 t/s ████████░░░░ 70% ctx  201 gen  task 19540 │
│    s1  ○ idle · 642/184k                                                   │
├─ FOCUS  gpu1 · slot 1 ───────────────────────────────────────────────────┤
│ prompt 121,639 · 66,081 new + 0 cached · 17.8 t/s · 835 gen · ctx 83%     │
│ TTFT 14.7s · hit 96% · restore s1 19 tok · KV save 1.33 GiB · pid 2266919 │
├─ GPU ─────────────────────────────────────────────────────────────────────┤
│ GPU0 ... existing braille bars (VRAM/Util/Temp/Power/Clocks/PCIe/process) │
│ GPU1 ...                                                                   │
╰──────────────────────────────────────────────────────────────────────────╯
 [↑↓] select slot  [l] logs  [c] Caduceus  [Tab] logs tab  [r] refresh  [q] quit
```

Exact spacing/labels are implementation-defined; the plan fixes the
encodings, hierarchy, and visible facts. No comma/unit wall of prose on the
default Dashboard.

### 2.2 Visual encoding contract (one metric → one visual)

| Fact | Encoding |
|---|---|
| Rate over time (per active slot, and engine activity) | Sparkline over last ~60 polls; auto-scaled per series; current value printed numerically next to it |
| Slot phase | Single glyph/color: `▲ prefill`, `▼ decode` (or equivalent), `○ idle` muted; no prose sentence |
| Slot progress (prefill %) / context fill | Inline braille bar (`braille::bar`) + integer `%`; one bar shared by phase-appropriate fraction |
| Current token count / decoded count | Right-aligned compact number with unit (`835 gen`, `66.1k new`) next to bar/rate |
| Completed token totals | Compact aligned trailing numbers in the engine header (`137.7k new · 3.21M cache · 18.7k gen · 96%`); exact raw values in Focus/`--dump` |
| Router health/reservations | One line with colored pips per upstream (`●` up / `○` down, `▣`/`□` reserved pips or `1r`), sessions/spills/failovers; last route only if present (prefer showing spill/failover/non-affinity in accent) |
| Engine identity/cap | Engine header line: name/port/GPU/cap; no repeated Profile/Model/URL prose (profile+model shown once above) |
| GPU hardware | Keep existing btop-style BrailleRamp bars (VRAM/util/temp/power/clocks/PCIe/process); collapse optional rows on short terminals |
| Warnings | One warn-colored line per warning, only when warnings exist; no blank reserved rows |
| Exact/deep facts | Focus pane only: raw prompt new/cached/total, generated, TTFT, restore/KV I/O, topology/cap, PID/GPU, task id, last completed request |

Colors: reuse theme semantics — decode/activity `theme::live()`/`BrailleRamp::Activity`,
prefill `theme::info()`/gold, idle muted, warnings `theme::warn()`, capacity/heat
existing ramps. Sparklines use one ramp per series (decode Velocity/Activity,
prefill Activity/info); do not rainbow every cell.

### 2.3 Layout & responsive behavior

- **Top shared block** (not repeated per engine):
  1. one status line: `engines up`, active/total slots, pool prefill/decode t/s,
     router up count, warning count (compact form below 110 cols);
  2. `Profile … · Model …` once (dim), only if non-empty;
  3. router line + latest route;
  4. warnings only when non-zero (cap 2 at 80, 3 at wide; header already gives
     total count).
- **Engine/slot table**:
  - One header row per engine (engine name/URL health/GPU/cap + Done compact
    totals + TTFT).
  - One row per slot, up to 4 per engine in split fallback. Active slot rows
    show phase glyph, sparkline, phase bar+%, current token count, task id;
    idle rows are one muted line `○ idle · filled/window`.
  - Engine rows sorted by router priority (as poller returns); selection marker
    `▸` on focused row.
- **Focus pane**: 2–4 content lines below the table (selected slot if any,
  else selected/first engine); includes exact values and details previously
  in `Detail`. At very short heights collapse to one focused summary line;
  exact info still available via `--dump`.
- **GPU cards**: retain existing side-by-side 10-row cards at tall/wide
  terminals; below a height threshold (~30 rows) drop empty/optional rows
  (e.g. zero power/clocks/PCIe) or render a compact one-line-per-GPU bar block
  so engines+focus are never pushed off-screen. Free VRAM shown once in the GPU
  header/value or Focus, not repeated in the status header.
- **Widths**:
  - **>=132**: full header, 24–30-cell sparklines, two GPU cards side by side.
  - **100–131**: full engine/slot table with shorter sparklines (~14–18 cells),
    shared header; GPU cards side by side.
  - **80–99**: compact status line, engine headers with Done totals shortened
    (`137.7k/3.21M/18.7k`), sparklines ~10 cells, context bar from remaining
    columns, one-line GPU rows if needed; warnings remain visible. No critical
    token value or warning may be clipped away.
- **Logs sidebar / Caduceus pane**: unaffected in behavior; layout reserves
  sidebar like today, engine table/focus narrows cleanly. Keep `l`, `c`, `a`,
  `Tab`, `r`, `q`, theme `T` bindings.
- **Focus navigation**: `Up`/`Down` (and `j`/`k`) move the `▸` selection across
  visible slot rows in order (active and idle slots; fallback engines); if no
  selection exists, default to first active slot else first engine/slot.
  Selection key is composite `(upstream, local_slot)`; reset/fallback if
  engine identity changes or slot disappears. Logs sidebar keeps its existing
  Up/Down scroll behavior when open. Footer adds `[↑↓] select` (compact).

## 3. Implementation shape

### 3.1 Visual primitives (`vitriol-tui/src/braille.rs` or new `graph.rs`)

Add pure, unit-tested helpers (no ratatui dependency so tests are cheap):

- `sparkline(values: &[f64], width: usize) -> Vec<SparkCell>`:
  - 8-level block glyphs `▁▂▃▄▅▆▇█` (or braille equivalent if theme/width
    demands) representing one value per cell; zero → blank/muted; auto-scale to
    `max(values)` with a floor of `1.0`, preserving relative shape; return
    glyph + intensity fraction for theme coloring; pad left with empty cells
    when fewer values than width; cap input to width (latest values).
  - Pure tests: empty, constant, rising ramp, zero, fewer samples than width,
    clipping, width 1, finite/non-finite tolerance.
- Keep/reuse `braille::bar` for horizontal bars; no change to GPU gauge
  semantics.

### 3.2 History state (`vitriol-tui/src/app.rs` + `situation.rs`)

- Add per-slot rate history in `App`:
  `SlotKey = (String, u64)`, `slot_rates: BTreeMap<SlotKey, VecDeque<f64>>`
  (cap 60 samples, same poll cadence 2 s ⇒ ~2 min window).
  - On `apply_snapshot`, for each engine/slot compute the active rate via a pure
    `situation::slot_rate(slot)` (prefill `prompt_tps` or decode `decode_tps`,
    `0.0` idle) and push; retain history across brief idle (shows decay to 0)
    and reset entries for engines whose PID changed/engine disappeared.
  - Keep existing `decode_history` for backward compatibility or migrate it
    into `engine_rates` (state not exposed in output contract; prefer one clean
    structure, update tests).
- Add pure compact-number formatting helpers in `situation.rs`
  (`compact_count(137718) -> "137.7k"`, `compact_gib`, percent) used by the
  visual Dashboard card headers while `--dump` keeps raw exact numbers.
- Add pure phase/bar helpers (`SlotPhase` enum + `slot_phase`) so UI and tests
  share meaning; existing `slot_line`/`engine_body_lines`/`dump_text` stay for
  `--dump` (no drift in data calculations).
- No poller/network/model changes.

### 3.3 Dashboard rendering (`vitriol-tui/src/ui.rs`, `app.rs`, `main.rs`)

- Replace `render_dashboard` top/table sections with:
  - `render_status_block` (shared header, router line, warning lines);
  - `render_engine_table` (engine headers + slot rows using sparklines/bars);
  - `render_focus_pane` (selected slot/engine exact details);
  - `render_gpu` (reuse/adapt existing, height-aware compact mode).
- Remove prose-only helpers from Dashboard path; keep `situation.rs` textual
  helpers exclusively for `--dump`/tests or add compact visual helpers beside
  them. No duplicate calculation of Now/Done/pool: both visual and dump derive
  from `EngineNow`/`EngineDone`/`PoolNow`/`warnings`.
- Add selection state to `App` (`focus_slot: Option<SlotKey>` or derived index)
  and key handling in `main.rs` for `Up/Down/j/k` when Dashboard is active and
  logs sidebar closed; update footer hints. Mouse/click not required.
- Add `render` test fixtures that seed history samples (`slot_rates`) so
  sparklines are deterministic.

### 3.4 Docs

- `docs/OPERATIONS.md` Terminal dashboard section: describe btop-style layout,
  visual encodings, focus pane, selection keys, narrow/short behavior, and that
  `--dump` remains the exhaustive text view.
- `docs/CONFIG_REFERENCE.md` one-paragraph update if visual wording changed;
  no env/API changes.

## 4. Stages (each green + commit)

1. **Stage 1 — visual primitives + rate history**
   - Add `sparkline` helper + tests; add per-slot rate history + reset/cap
     tests; add `SlotPhase`/compact formatting pure helpers/tests.
   - Commit: `tui: sparkline/compact visual primitives + per-slot rate history`
2. **Stage 2 — btop-style Dashboard rework**
   - Rewrite Dashboard layout: shared status header, engine/slot table with
     sparkline/phase/bar rows, focus pane, compact GPU/height adaptation;
     focus selection and footer keys; update UI fixtures at 80/100/132 and
     split/direct fallback tests; keep `--dump` text unchanged.
   - Commit: `tui: btop-style visual situation dashboard`
3. **Stage 3 — verification + docs + report**
   - Run `cargo fmt --check`, `cargo test` (91 + new), router tests unaffected,
     release build `target/release/vitriol-tui`, live `--dump` cross-check
     (data unchanged) + inspect built binary; update docs; write
     `.opencode/plans/2026-12-25-<HHMM>-btop-visual-dashboard-report.md`, mark
     plan DONE; screenshot/test notes and operator restart reminder.
   - Commit: `docs: btop visual dashboard report + operations`

## 5. Invariants

- **I1 — No telemetry truth change.** Data still comes from per-engine `/slots`
  + `/metrics` (and router status); `Now` vs `Done`, pool sums, warnings,
  fallbacks and `--dump` remain exact. No router flattened `/metrics` used for
  per-card display.
- **I2 — Every visual maps to one metric.** Rate sparkline = rate history;
  bar = phase/context fraction; phase glyph = active phase; header numbers =
  compact completed totals; exact raw values live in Focus/`--dump`. No same
  fact repeated as prose in multiple Dashboard areas.
- **I3 — Information lossless.** Every fact previously visible on the Dashboard
  is reachable on the Dashboard (engine header, slot row, Focus) or in
  `--dump`; idle engines/slots collapse but remain present; warnings and
  fallback labels remain visible at 80 cols.
- **I4 — Responsive/no overflow.** Fixtures at 80, 100, 132 cols (and short
  ~24-row height) render without panic or hiding active token values, phase,
  warnings, or engine identities; GPU cards degrade gracefully on short
  terminals; Logs sidebar and Caduceus menu still work.
- **I5 — Composite focus identity.** Selection/history keys are
  `(upstream, local_slot)`; GPU1 slot 0 and GPU0 slot 0 never collide; selection
  resets/falls back when engines disappear; history entries reset on engine
  PID/identity changes.
- **I6 — Deterministic/cheap visuals.** Sparklines/history are pure and bounded
  (≤60 samples per slot, no new HTTP/poll calls, no new crates); identical
  history+snapshot yields identical glyphs in tests. Auto-scale is per series
  with numeric current value shown so scale changes cannot mislead.
- **I7 — Compatibility.** Existing `--dump` output contract and all 91 current
  tests remain valid (update prose-card assertions only where the Dashboard
  intentionally changed); split fallback, direct `VITRIOL_GEN_PORT` override
  and router-unreachable warning behavior stay intact.
- **I8 — Verification gate.** `cargo fmt --check`, `cargo test`, router unittest
  suite, release build + symlink target, and live `--dump` data cross-check are
  recorded in the report before GRIND DONE. Running operator TUI restart note
  included.

## 6. Risks / trade-offs

- **Sparkline misleading scale** — auto-scaling per series can make tiny idle
  noise look active; always print the current numeric rate beside it, use zero
  baseline, mute near-zero values, and reset history on engine restart.
- **History from 2 s polls of average slot rates** — `prompt_tps`/`decode_tps`
  are task averages, not instantaneous; labels should say `t/s` (current
  reported rate) and graph shape is recent trend, not a benchmark. Alternatively
  prefer `/metrics` live gauges for engine-level history (already live), slot
  histories use slot-reported rates. Document this so graph isn't over-trusted.
- **Height budget** — 2 engines × (header + 2 slots) + focus + GPU cards can
  exceed 24 rows. Plan explicitly collapses optional GPU rows/focus lines at
  short height; active engine/slot state and warnings have first priority.
- **Glyph/theme portability** — block glyphs `▁▂▃▄▅▆▇█` are widely supported
  (same family btop-style TUIs use); if a selected theme/terminal has issues,
  pure helper can fall back to ASCII `_.-=+*#` behind one function without UI
  changes. Keep all drawing in one module.
- **Focus/key conflicts** — Dashboard Up/Down/j/k must not break Logs sidebar
  scrolling or menu navigation; gate focus keys on `tab == Dashboard &&
  !logs_visible() && menu.is_none()`. Footer hint updated.
- **Screen-reader/plain output** — `--dump` stays textual/exhaustive; tests can
  verify exact raw numbers there, avoiding reliance on visual-only assertions.

## 7. Open questions / defaults (confirm at gate)

1. **Sparkline glyph family**: default 8-level block sparklines (`▁▂▃▄▅▆▇█`)
   for one-row inline trends, with existing braille bars for progress/GPU;
   alternatively use multi-row braille graphs if you want a closer btop glyph
   match at the cost of height. (Default: block sparklines.)
2. **Focus navigation**: default Up/Down/j/k selects slot rows and updates the
   Focus pane; mouse click optional/deferred. Confirm no conflict with existing
   Dashboard keys.
3. **GPU adaptation**: default keep full GPU cards on tall terminals and collapse
   optional zero/less-critical rows on short (<30 rows) terminals; exact GPU
   facts still in Focus/`--dump`/GPU card when space allows.
4. **Default ordering**: default engine rows by router priority, within engine
   slot 0 then 1; active slot marker `▸` defaults to first active slot else
   first row. Confirm if operator prefers active rows sorted first.
5. **Compact number style**: default `137.7k` / `3.21M` / `1.33 GiB` in the
   Dashboard header, exact raw counts in Focus and `--dump`; confirm this
   trade-off is acceptable.

Ready for **PIPELINE** (research → plan → confirm → grind) or a direct **GRIND**
after confirmation. This PLAN lap changed only this Markdown file.
