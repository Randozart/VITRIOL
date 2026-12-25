# Report — Dashboard section dividers

Date: 2026-12-25 20:05 CET.
Plan: `.opencode/plans/2026-12-25-1955-dashboard-section-dividers-plan.md` (DONE).

## Result

The btop-style Dashboard now has one-row horizontal section rules with
gold-muted titles:

- `─ ENGINES ─────` between the shared status/router header and engine/slot table.
- `─ FOCUS <upstream> · s<slot> ─────` replaces the old inline focus prefix;
  exact focus detail lines use the full width.
- `─ GPU / HOST ─────` before the host/GPU strip.

Rules use `theme::BORDER_DIM()` for lines and `theme::gold_muted()` for the
title; `section_rule()` is width-exact and truncates safely at tiny widths.
Height budgeting reserves 5 rows for compact GPU/host at short terminals and
reduces focus detail lines first so both engine rows, active tokens, warnings,
focus and GPU compact strip stay visible at 80×24.

## Files

- `vitriol-tui/src/ui.rs`: `section_rule`, updated `render_dashboard` layout,
  `focus_block_lines`, divider test (`section_rule_is_exactly_width_and_bit_short`),
  updated 132/100/80 expectations.
- `docs/OPERATIONS.md`: section-rule/focus note.
- `vitriol-tui/target/release/vitriol-tui` rebuilt; `~/.local/bin/vitriol-tui`
  symlink points at it.

## Verification

- `cargo fmt --check` clean.
- `cargo test` in `vitriol-tui`: **106 passed** (was 105; added divider layout test).
- Fixtures at 132, 100 and 80×24 assert divider titles, both engine rows,
  active token counts, warnings, focus titles, and no overflow; `--dump`
  untouched.
- Commit for this stage in git log.

## Note

Running TUI processes keep the old binary until restarted (`vitriol tui`).
