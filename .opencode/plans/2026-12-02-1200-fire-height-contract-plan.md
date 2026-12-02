# Fire height contract — one owner, and the rule-only small fire (2026-12-02)

Owner spec (verbatim): *"On low fire, just the rule row is affected, and it has
fire mixed with empty spaces. As it flares up, it turns into that familiar
blaze."*

Research: `.opencode/plans/2026-12-02-1130-small-flame-flat-band-research.md`.
Root cause restated in one line: **the strip height has two owners** —
`fire::rows_for(level)` and the layout's `fire_rows - 1` — and the field is
normalised against whatever height it is handed, so at one body row the
"burning columns reach the rule" clamp saturates the whole row.

## The model after this change

| level | total rows (`rows_for`, rule included) | body rows | what you see |
|---|---|---|---|
| < 0.04 (off) | 0 | 0 | plain `_` rule |
| 0.04 – 0.39 | 1 | 0 | **rule only**, lit columns mixed with `_` gaps |
| 0.40 – 0.53 | 2 | 1 | rule + a sparse body row (tips, embers) |
| 0.54 – 0.67 | 3 | 2 | the blaze begins |
| 0.68 – 0.81 | 4 | 3 | blaze |
| 0.82 – 0.95 | 5 | 4 | blaze |
| 0.96 – 1.0 | 6 | 5 | full blaze |

The thresholds are NOT evenly spaced on purpose: a body row is only added once
the flame can reach it. The first body row sits at height fraction 0.5 and its
reach is `level · 1.15 · 1.3`, so nothing can be drawn there below level ≈ 0.334.
An even split reserved an EMPTY row from 0.20 to 0.33 — caught by the capture
below, on the first attempt at this fix.

`rows_for` becomes the SINGLE source of height and counts the ignition row;
`render` no longer recomputes it (`rows = area.height`), so the field and the
layout cannot disagree about how many rows exist.

## Invariants (each tied to the test that pins it)

- **F1 single height contract**: `rows_for(level)` == rows the strip occupies
  *including* the rule; `body_rows(total) == total.saturating_sub(1)`; `render`
  draws exactly `area.height` rows and never calls `rows_for`.
  Pinned by `fire::tests::rows_for_counts_the_ignition_row` and
  `layout::fire_geometry::body_rows_is_total_minus_rule`.
- **F2 rule-only at low load**: for `level < 0.25`, `rows_for(level) == 1` and
  the layout renders zero body rows.
  Pinned by `fire::tests::idle_fire_is_the_rule_only`.
- **F3 the rule is fire *and* gaps at low load**: `line_cells` at level 0.10
  returns both `Some` and `None`; at level 0.6 it returns `Some` for every
  column with reach.
  Pinned by `fire::tests::rule_is_gapped_at_low_load_and_solid_at_working_load`.
- **F4 no flat band**: no body row at any height is a uniform lit band — the
  lit cells inside the envelope are strictly fewer than the envelope width when
  `rows == 1`, and the bottom row's glyphs are not all identical.
  Pinned by `fire::tests::no_body_row_is_a_flat_band`.
- **F5 field and mask agree**: for `rows ∈ {1,2,3,5}`, every non-blank cell of
  `render`'s field is `Some` in `tint_rows` (the mask may be sparser only where
  the per-frame dither removed a glyph, never the other way round).
  Pinned by `fire::tests::field_never_exceeds_the_tint_mask`.
- **F6 the 2026-11-16/17 taper geometry survives**: from two body rows upward,
  the row above the rule is narrower than the rule with the taper on, and wider
  with it off.
  Pinned by the existing `layout::…taper` test, amended to skip the rule-only
  level and to assert the rule-only case separately.
- **F7 no flutter**: the strip still changes height only through
  `rows_for_stable`'s dead band; ignition/extinction stay immediate.
  Pinned by the existing `rows_for_stable_*` tests (centres recomputed for the
  new 1..6 range).

## Named tests

| test | proves |
|---|---|
| `fire::tests::rows_for_counts_the_ignition_row` | F1 (+ monotone 1..6, 0 below MIN) |
| `fire::tests::idle_fire_is_the_rule_only` | F2 |
| `fire::tests::rule_is_gapped_at_low_load_and_solid_at_working_load` | F3 |
| `fire::tests::no_body_row_is_a_flat_band` | F4 |
| `fire::tests::field_never_exceeds_the_tint_mask` | F5 |
| `layout::…::taper_still_narrows_the_first_body_row` (amended) | F6 |
| `rows_for_stable_*` (amended centres) | F7 |

## Files

- `officina/tui/src/fire.rs` — `rows_for`, `rows_for_stable`, `render` (height +
  floor guard), tests.
- `officina/tui/src/tui/layout.rs` — `flame_rows` without the `.max(1)` floor,
  render only when `flame_rows > 0`, geometry test amended.
- `officina/tui/src/tui/size_ratchet.rs` — budget raise with the reason (both
  files grow: the ratchet fails in both directions).

## Verification

1. `cargo test` (bin + lib) — the new and amended tests.
2. A `TestBackend` capture at levels 0.10 / 0.25 / 0.60 to eyeball the three
   regimes; the 0.10 capture must show the row above the rule as blank.
3. `cargo build --release` + atomic install (`~/.local/bin/officina`), because a
   compiled fix that is committed but not installed is invisible — the previous
   install needed `mv` over the running binary ("Text file busy").
4. Tell the operator to restart; the running process keeps the old inode.

## Rollback

Three separate edits (`rows_for`, `render`, layout), each independently
revertable. If the rule-only idle looks too empty, the knob is `MIN_LEVEL`
(`fire.rs:188`) / the `line_cells` gap threshold (`BASE_CONTINUOUS_LEVEL`,
`fire.rs:369`) — not the height contract, which this change makes single-source.

## Execution log (2026-12-02)

Commits: `fire: one height contract, rule-only small fire` (this change).

What shipped, in three parts:

1. **`rows_for` counts the ignition row** (`floor(1 + (level − 0.25)·7)`, clamp
   1..6, 0 below `MIN_LEVEL`); `body_rows_for(level) == rows_for − 1` is the
   only way to ask for body rows, and the layout uses it. `render` draws exactly
   `area.height` and no longer calls `rows_for`.
2. **The reach-the-rule clamp is inert at one row** (`rows > 1`), so a single
   body row is shape-driven — the flat band is gone by construction.
3. **The tint mask mirrors the field**: reach multiplied by the field's noise
   maximum (1.3) and the same floor, which is what `field_never_exceeds_the_tint_mask`
   pins. Before this the mask used the un-noised reach and would have denied
   cells the field drew (measured: rows=1, level 0.55, column 12).

Geometry tests moved to `src/fire_geometry_tests.rs` (fire.rs is budgeted;
`#[path]` module) and the ratchet was raised for `fire.rs` (+60) and
`layout.rs` (+39) with the reason in the same commit, per the ratchet's own
rules.

Capture (`cargo test --bin officina capture_strip -- --ignored --nocapture`):

```
-- level 0.10: total 1 row(s), body 0 --   rule: ____⡇______⡇⡇_⡇_____⡆___
-- level 0.45: total 2 row(s), body 1 --   one body row: 2 cells + 2 embers
-- level 0.60: total 3 row(s), body 2 --   solid base + sparse tips
-- level 0.95: total 5 row(s), body 4 --   the familiar blaze
```

The 0.10 case is exactly the owner's spec: only the rule, fire mixed with empty
spaces, and the rows above are byte-identical to a fire-off render (pinned
differentially in `flames_taper_with_height`).

## Accepted (operator, 2026-12-02 12:10)

"It works!" — after restarting Officina on the new binary (installed md5
`0fb60cce…`, matching `tui/target/release/officina`). All four verification
steps above are therefore closed: tests, capture, install, live eye check.
