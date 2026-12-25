# PLAN — Dashboard section dividers (btop-style rules)

Date: 2026-12-25 19:55 CET. Mode: PLAN (Markdown only).
Status: **DONE (2026-12-25 20:05 CET)** — report:
`.opencode/plans/2026-12-25-2005-dashboard-section-dividers-report.md`.
Related: `.opencode/plans/2026-12-25-1925-btop-visual-dashboard-plan.md`,
`.opencode/plans/2026-12-25-1945-btop-visual-dashboard-report.md`.
This is a small UI follow-up (kept separate from the engine hardening plan).

## 1. Goal

Make the btop-style Dashboard easier to scan by adding bold-enough horizontal
section dividers, without reintroducing box borders around everything or losing
critical rows at 80×24.

Current `vitriol-tui/src/ui.rs` renders the status header, engine/slot table,
focus pane and GPU/host strip as adjacent rows with no section rules. The
GPU cards have panel borders, but the upper Dashboard sections run together.
Operator feedback: “Might need some more visual dividers.”

## 2. Design

Add one helper:

```rust
fn section_rule(title: &str, width: u16) -> Line<'static>
```

- Renders `─ {TITLE} ───…` to the full available width using
  `theme::BORDER_DIM()` for the rule and `theme::gold_muted()` for the title
  text. Clip/truncate safely at narrow widths (no wrap/overrun).
- Height is exactly one row; no blank spacer rows unless height is plentiful
  (avoid stealing rows at 80×24).

Apply rules at these boundaries:

1. After the header block (status, shared profile/model, router, last route,
   warnings): `─ ENGINES ─────────────────`.
2. Replace the current inline `FOCUS gpu1 s1  …` prefix on the first focus
   detail line with a titled rule `─ FOCUS gpu1 · s1 ─────────`.
   - This frees the full width for the focus detail line itself (better at 80
     cols) and makes the focus block visibly separate.
3. Before the GPU/host block: `─ GPU / HOST ───────────────`.
   - The host/GPU compact/full block follows the rule (host line stays as-is
     unless compact budget requires dropping it).
4. Optional subtle separator between engine groups? **No** — engine header rows
   already use title styling and per-slot rows; adding more horizontal rules
   between engines would over-stripe. Keep rules only at major section
   boundaries.

Color/weight: dim border-color rule lines, gold-muted title so dividers guide
the eye without competing with active-slot/warning colors. No new glyphs beyond
box-drawing `─` already compatible with the themes.

### Row budgeting (must not break narrow 80×24)

Rules cost up to three rows. Preserve the current 80×24 guarantee that both
engine identities, active token counts, warnings, and focus remain visible:

- Compute header/table/focus/rule heights before the `Layout::vertical` split.
- At short heights (`dashboard area height < 22`), keep the rules but reduce
  optional rows by the same budget:
  - focus detail max lines decreases by the number of rules added (e.g. 4→2
    detail lines, or rules replace the inline focus prefix on the first line);
  - GPU compact rows use remaining height as they already do.
- If even minimum critical rows would exceed available height (very small
  terminal), omit the GPU section rule/host line before hiding engine rows,
  tokens, warnings, or focus detail. Never panic or drop active engine rows.
- At ≥100 cols / tall terminals, show all three rules and the full focus/GPU
  sections.

## 3. Implementation

Files:
- `vitriol-tui/src/ui.rs`: add `section_rule`; update `render_dashboard` layout
  and `focus_lines` to emit/use a titled rule instead of the inline prefix;
  update `render_gpu_section`/host placement as needed; footer unchanged.
- `vitriol-tui/src/ui.rs` tests: add assertions for `─ ENGINES`, `─ FOCUS`,
  `─ GPU / HOST` at 132 and 100; at 80×24 assert rules do not push active
  engine/token/warning/focus facts out, update exact expectations if focus
  prefix moves to a rule line.
- `docs/OPERATIONS.md`: mention section rules in the Dashboard description
  (optional one line; no behavior docs needed).

Tests/gates:
- `cargo fmt --check`
- `cargo test` in `vitriol-tui` (105 + new/updated tests)
- `cargo build --release` and ensure `~/.local/bin/vitriol-tui` target binary
  rebuilt; note running TUI restart.

## 4. Invariants

- **I1 — Section rules are one row each and width-clipped safely.** No panic,
  no wrap, works at 80/100/132.
- **I2 — Critical facts never displaced at 80×24.** Both engine names, active
  slot token/rate/bar, warnings, and selected focus remain visible; rules
  reduce optional lines first.
- **I3 — Divider styling uses existing theme tokens** (border dim + gold
  muted); backgrounds remain theme BG/panel; Aether/Aethership tests keep
  passing.
- **I4 — No telemetry/data/layout behavior change** beyond section rule rows
  and the focus title moving from inline prefix to a rule; `--dump` unchanged;
  Logs/Caduceus/menu behavior unchanged.
- **I5 — Verification gate**: fmt, TUI tests, release build recorded before
  done; update report/plan DONE.

## 5. Open question / default

- Default rule style: dim `─` with gold-muted title (`─ ENGINES ───…`). If
  you prefer full btop-style section boxes, that would cost ~2 rows margin per
  section; default is rules only to protect 80×24. Confirm or adjust title
  labels (`ENGINES`, `FOCUS`, `GPU / HOST`).
