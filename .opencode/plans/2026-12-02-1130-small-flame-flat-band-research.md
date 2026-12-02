# Small flame paints a full low band on the row above the rule (2026-12-02)

Owner report: *"the small flame puts flames on the rule (correctly) and also
flames on the row above that, which aren't embers floating up but a full low
fire."* Confirmed in the source; the row geometry degenerates at exactly the
strip height an idle machine sits at. No code touched (RESEARCH mode).

## Geometry: "small flame" means a 1-row body

`src/tui/layout.rs:772-806`:

```
fire_rows   = rows_for_stable(fire_level, prev)      // 2..=6   (fire.rs:227)
ign_y       = area.y + chat_area.height               // the divider row
flame_rows  = fire_rows.saturating_sub(1).max(1)      // layout.rs:781-785
fire_map    = fire::render(… Rect { height: flame_rows … })
```

`fire.rs:208-214` `rows_for(level) = round(2 + 4·level).clamp(2,6)`, and
`MIN_LEVEL = 0.04` (`fire.rs:188`) while `state.rs:3973-3976` snaps anything
below it to 0. So:

| level | fire_rows | flame_rows (what is drawn) |
|---|---|---|
| 0.04–0.12 (idle) | 2 | **1** |
| 0.13–0.37 | 3 | 2 |
| 0.38–0.62 | 4 | 3 |
| 0.90 | 6 | 5 |

`rows_for_stable`'s dead band (`fire.rs:221-241`, `ROW_STEP_LEVEL = 0.125`) means
the idle machine does not occasionally pass through 1 body row — it *lives*
there, for the whole 0–0.125 band. That is why the defect is the first thing an
operator sees.

## Mechanism: the "reach the rule" clamp equals the row's own fraction

`fire.rs:528-546` (inside `render`):

```rust
let floor = if col_light > 0.0 { base_frac(rows) } else { 0.0 };  // base_frac = 0.5/rows
let col_h = (col_light * (0.7 + 0.6 * hash01(..))).max(floor);
let frac_from_base = from_base / rows as f64;                     // from_base = (rows-1-r) + 0.5
if outside_taper || frac_from_base > col_h { /* ember or blank */ }
```

With `rows == 1`:

- `from_base = 0.5` → `frac_from_base = 0.5`;
- `base_frac(1) = 0.5` → **`floor == frac_from_base`**;
- therefore `col_h >= 0.5` for every column with `col_light > 0`, so
  `frac_from_base > col_h` is **never** true inside the envelope.

Consequence: the single body row can never take the "above the flame" branch,
so (a) no embers exist at that height at all, and (b) every column inside the
tongue draws. Because `r + 1 == rows` also selects the base-row density taper
(`dens *= 0.3 + 0.5·level`, `fire.rs:589-602`), the row comes out as one
continuous low band of `⡀/⡄/⡆` — "a full low fire". At level 0.04 the glyph
index sits around 1–3, i.e. exactly the dim smoulder the owner described.

The clamp itself is correct and load-bearing: its comment says a burning column
must always reach the rule so the body cannot float above its own line
(`fire.rs:535-537`, the 2026-11-16 fix). It was written for `rows > 1`, where
the floor only affects the bottom row.

## Proof that this is a bug, not a taste question: the mask disagrees

`tint_rows` (`fire.rs:642-655`) is the same silhouette **without** the floor:

```rust
let rn = …;                       if rn > 0.0 && !inside_tongue(…) { continue; }
if frac_from_base > light { continue; }          // no `floor`
```

At `rows == 1` it therefore returns `None` for every column at idle (light ≤
0.115 < 0.5), while `render` paints a band across the whole tongue. The file's
own invariant says the two must agree ("Same silhouette the field draws, so text
is never tinted outside the visible flame", `fire.rs:633-639`; restated at
`fire.rs:652-655` for the 2026-11-17 base-relative fix). At one body row they do
not — the mask is right and the field is wrong.

Two comments show the same defect being chased from the other side:
`fire.rs:381-385` (`rule_heat` "must stay above `0.3 + 0.5·level` … so the rule
is never a copy of the row above") and `fire.rs:563-572` (the `rn`/`from_base`
remap, "the bottom body row and the rule row came out identical"). Both fixes
tune the *comparison* between two rows; neither notices that at `rows == 1`
there is no second row to compare, only a saturated one.

## Why no test caught it

`fire.rs` tests pin `rows_for_stable` (`:732-741`), the density ramp, the taper
geometry and the dither, and `layout.rs` pins chip/ignition spans — but nothing
asserts the *drawn field* at the layout's real height contract
(`flame_rows = fire_rows - 1`). The invariant "field and mask agree" has no test
at all.

## Fix options

**A (recommended, 1 line + tests): make the floor inert at one row.**
```rust
let floor = if col_light > 0.0 && rows > 1 { base_frac(rows) } else { 0.0 };
```
At `rows == 1` the row then behaves like the mask: `frac_from_base = 0.5` is
above every column's reach until the load is high enough for the edges to reach
half a row (`col_light >= ~0.5`, i.e. level ≳ 0.43), and everything else becomes
**sparse embers** (the existing `EMBER_ODDS` branch, `fire.rs:578-596`) — which
is literally what the owner expects to see ("embers floating up"). The rule
still carries the flame's continuous base at load (`line_cells`,
`fire.rs:403-466`), so nothing detaches from the divider.
Cost: none in rows; the small flame becomes "lit rule + a few sparks" instead of
a band. Risk: at level ~0.13–0.2 the strip gains a second row, which now has a
real base + tips, so the transition from sparks to a 2-row flame happens one
level step earlier in appearance — acceptable, and easy to see in a fixture.

**B (alternative, costs a chat row): stop subtracting the base row.**
`flame_rows = fire_rows` (`layout.rs:781-785`). At idle that is 2 body rows: the
bottom one saturates as designed (a real base), the top one carries the tips and
embers — so the strip has structure at every height without touching `fire.rs`.
Cost: one more transcript row is permanently covered by fire, against the
2026-11-16/2026-11-17 complaints about rows changing height; the dead band would
then hide it, but a fire that eats a row is a decision, not a fix.

**C (rejected): raise `rows_for`'s minimum to 3.** Same effect as B with the
subtraction kept, but it makes every idle machine burn 2 body rows — a bigger
visual change for the same defect, and `line_cells`' hash seed (`rows-1`) would
move with it.

Recommendation: **A**, then re-run the eye test at level 0.04/0.10 (idle) and
0.20 (one row up). If sparks alone look too sparse at idle, the cheap knob is
`EMBER_ODDS` (`fire.rs:186`, 0.09) or the ember window (`fire.rs:583-586`), not
the floor.

## Invariants a fix must preserve (and tests that would pin them)

| # | Property | Test |
|---|---|---|
| F1 | The drawn field and `tint_rows` cover the same columns at the same geometry, for `rows ∈ {1,2,3,6}` | `fire::tests::field_matches_tint_mask_at_every_height` (new; compares non-blank cells to `Some`) |
| F2 | No body row is a flat band: within any row, the number of lit cells inside the envelope is < the envelope width, at levels 0.04/0.10 | `fire::tests::small_flame_has_no_flat_band` (new) |
| F3 | A column that burns still reaches the rule (`line_cells` non-`None` wherever `column_light > 0` at level ≥ `BASE_CONTINUOUS_LEVEL`) | `fire::tests::rule_stays_the_base` (extends the existing `line_cells` coverage) |
| F4 | At `rows > 1` the 2026-11-16/17 geometry is unchanged (bottom row tapers, row above is narrower) | existing `taper`/`rows` tests + a golden snapshot at level 0.20 |
| F5 | Strip height still comes only from `rows_for_stable` (no per-frame flapping) | existing `state.rs:7610` tests |

Verification plan: a fixture render (the TUI already has `TestBackend` screen
tests, `layout.rs:4652-4670`) at level 0.10, 0.20 and 0.90, asserting F1/F2 and
eyeballing the terminal capture; then rebuild + install (the TUI is a compiled
binary — a fix that is committed but not installed is invisible).

## Files a fix would touch

- `officina/tui/src/fire.rs` — the floor guard (A) or nothing (B), plus tests.
- `officina/tui/src/tui/layout.rs` — only if B is chosen (`flame_rows`).
- `officina/tui/src/tui/size_ratchet.rs` — budget bump if the diff grows those
  files (the ratchet fails in both directions; the raise must be justified in
  the commit, as it was for the PERPETUAL chip).

External references were not needed for this one: the defect is fully determined
by two local files, and no comparable TUI has this geometry (a braille field
sized one row short of its own normalization).
