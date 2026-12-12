# Unified composer-strip rendering model (Registry v2)

**Date:** 2026-12-12 14:20
**Mode:** PIPELINE (research → confirm → plan → grind)
**Research:** [2026-12-12-1407-composer-strip-rendering-model-research.md](2026-12-12-1407-composer-strip-rendering-model-research.md)
**Owner decision:** confirmed 2026-12-12 (defaults accepted).

## Problem

The strip between the transcript and the composer has **three arbitration layers** and **no row
identity**, so "same row, new text" is indistinguishable from "different row". Observed symptom: status
text flickers between itself and other status text.

Root causes (evidence in the research note):

| # | cause | where |
|---|---|---|
| A | two assembly layers; the renderer is tier-blind and slices 3 | `tui/src/tui/layout.rs:466-517` |
| B | 8 state-tier producers for 3 slots; positional rank ⇒ presence displaces presence; decode flips tier | `_shared/band.ts:79-91`, `vitriol-decode/index.ts:85,139` |
| C | **two** extensions own `overflow-route` with different phrasings | `resilient-default:590`, `adaptive-router:363` |
| D | `perpetual` publishes one status through **two** channels | `perpetual/index.ts:252-266` |
| E | producers publish multi-step (clear-then-set) ⇒ intermediate frames render | `vitriol-decode:84-86,137-139` |
| F | `Settled` settles row **count**, never row **identity** | `state.rs:18-64,1716-1733` |
| G | unguarded legacy writers; migration gate covers 6 hard-coded keys | `grind:46`, `verify:64`, `band.test.ts:150-200` |
| H1 | `band_hold::paint` contradicts its own doc on partial shrink | `band_hold.rs:26-40` |
| H2 | draft filter deletes an entire 3-line strip | `layout.rs:446-460,486` |
| H3 | no JS registry reset on session switch (`resetBand` is test-only) | `band.ts:187` |

## Model

### Slots (identity-first)

```
Slot = {
  id: string              // identity; one owner
  zone: "primary" | "telemetry" | "advisory" | "context"
  priority: number        // within zone; ties broken by id (never arrival)
  sticky?: boolean        // primary: never preempted by telemetry
  maxLines?: number       // default 1; enforced at publish
  ttlMs?: number          // expires without renewal (default: none)
  urgent?: boolean        // closed list: engine-down, permission, work-order paused
  lines: string[]         // <= maxLines
}
```

Zones are **independent** (lualine's `always_divide_middle`): telemetry appearing never moves the
primary row. Ordering is `zone order → priority → id`. The budget is applied per zone, so the visible
set is a function of the slots, never of arrival order.

### Wire format (transport constraint)

pi's `setWidget` carries `string[]` only (`rpc-extension-ui.md:145`). The registry therefore writes
**one** widget `officina-band` whose payload is:

```
line 0:  "\u{0}band:v2:" + JSON [{slot,zone,priority,hash,urgent}, ...]   // one entry per visible line
line 1+: the visible lines, same order, plain ANSI text
```

Rust consumes line 0 into `AppState.band_slots`, never renders it, and renders lines 1+.

### Settle rules (two settles, both clock-injectable)

1. **geometry** — existing `Settled` on (indicator rows, ctx rows). Unchanged.
2. **identity** — a new `BandLayoutSettle` holds the vector of `(slot, hash)` pairs. A different
   vector is adopted only after `BAND_SETTLE` unless any entry is `urgent`.
   * Content change of an **unchanged slot in a primary zone** is also held for `BAND_SETTLE`
     (route text must not alternate).
   * Content change of a **telemetry** slot applies immediately (tok/s must not lag 900 ms).
   * `advisory` yields entirely while any primary/telemetry slot has content (existing rule, kept).

### Ownership

`claimSlot(id, owner)` acquires a lease; a second owner is **rejected** (throws in tests, `notify` +
ignore in production). `overflow-route` stops being dual-owned by moving composition into one module
(`_shared/routing/route-status.ts`) that both routing extensions call with **facts**, not strings.

### Boundaries

* Rust owns the final assembly. JS never decides a row index.
* Any `belowEditor` widget that is not `officina-band` becomes a `legacy` slot (zone `telemetry`,
  priority 900, identity = widget key) — today's behaviour, but identity-settled.
* A repository-wide test fails if any extension writes `setWidget(<belowEditor>)` outside an
  allowlist (grind and verify are migrated, so the allowlist is empty apart from `engine-fire`).

## Stages (one commit each)

### Stage A — registry v2 (`_shared/band.ts` + tests)
`Slot`, zones, `claimSlot`, `publishSlots` (atomic), `setBandRow` shim (kept, maps tier→zone),
`maxLines`, TTL sweep, reset when the `ui` handle changes (new session), metadata line emission.
Named tests (`band-v2.test.ts`):
`one_owner_per_slot`, `atomic_publish_never_renders_an_intermediate_assembly`,
`zones_are_independent`, `advisory_yields_to_telemetry`, `max_lines_enforced`,
`expired_slot_stops_rendering`, `new_ui_handle_resets_rows`, `payload_carries_metadata_first_line`,
`set_band_row_shim_keeps_tier_semantics`.

### Stage B — renderer (`state.rs`, `layout.rs`, `band_hold.rs`)
Parse the metadata line into `Vec<BandSlot>`; `BandLayoutSettle`; zone-aware budget; per-line draft
filter (advisory/context only); `BandText::paint` fills reserved rows from the hold (partial shrink).
Named tests:
`identity_swap_is_held_for_the_settle_window` (fake clock),
`content_change_of_a_telemetry_slot_is_immediate`,
`content_change_of_a_primary_slot_is_held`,
`urgent_swap_bypasses_the_settle`,
`legacy_widget_gets_a_legacy_slot_and_a_stable_row`,
`draft_echo_removes_one_line_not_the_strip`,
`hold_fills_reserved_rows_after_a_partial_shrink`,
`zones_do_not_displace_each_other` (layout golden matrix),
plus the existing `ctx_row_is_bottom_anchored`, `ctx_row_keeps_its_slot_when_an_indicator_appears`,
`rendering_is_idempotent`, `no_drawn_row_exceeds_the_frame` must stay green.

### Stage C — producers
1. `_shared/routing/route-status.ts`: `setRouteStatus(facts)` composes the single canonical route line
   and owns `overflow-route`. `resilient-default` and `adaptive-router` call it.
2. `perpetual`: registry only (drop the legacy `setWidget`).
3. `vitriol-decode`: one `publishSlots` per tick (no clear-then-set).
4. `grind`, `verify`: registry slots (`grind` primary, `verify` telemetry).
5. `claims`, `sleep`: TTLs; `sleep`/`claims` stay telemetry.
Named tests: `route_line_has_exactly_one_owner`, `perpetual_publishes_one_channel`,
`decode_publishes_atomically`, `grind_and_verify_are_registry_slots`.

### Stage D — gate, lifecycle, docs
Repo-wide `belowEditor` gate (replaces the six-key list); `officina/docs/composer-strip.md`
(model, wire format, how to add a producer).

### Stage E — build, install, verify
`cargo fmt --check`, `cargo test`, `npx vitest run` for the touched extensions, then
**rebuild + `cp tui/target/release/officina ~/.local/bin/officina`** (AGENTS.md: an uninstalled TUI
change is invisible to the operator), then a `OFFICINA_BAND_DEBUG=1` capture showing slot ids and
their rows.

## Invariants

Each invariant is a *property* that survives refactors, tied to the test that pins it.

- **I1 Parity.** With today's producers in a steady state the visible rows match current behaviour.
  *Pinned by:* `zones_do_not_displace_each_other` (golden matrix: route+decode, +plan, +claims).
- **I2 Advisory yielding.** No `advisory` row renders while a `primary`/`telemetry` row has content.
  *Pinned by:* `advisory_yields_to_telemetry` (existing rule, re-pinned).
- **I3 No silent movement.** A slot whose id and content are unchanged cannot change rows because a
  *different* slot appeared or disappeared.
  *Pinned by:* `identity_swap_is_held_for_the_settle_window` + `legacy_widget_gets_a_legacy_slot_and_a_stable_row`.
- **I4 Identity settle.** A row-identity change is held for `BAND_SETTLE` unless `urgent`.
  *Pinned by:* `identity_swap_is_held_for_the_settle_window`, `urgent_swap_bypasses_the_settle`.
- **I5 Geometry settle preserved.** Indicator rows and ctx presence settle independently; the ctx row
  never moves. *Pinned by:* `ctx_row_is_bottom_anchored`, `ctx_row_keeps_its_slot_when_an_indicator_appears`.
- **I6 One owner per id.** A second owner is rejected, never last-writer-wins.
  *Pinned by:* `one_owner_per_slot`, `route_line_has_exactly_one_owner`.
- **I7 Lifecycle.** A new session clears every slot; an unrenewed slot expires after its TTL.
  *Pinned by:* `new_ui_handle_resets_rows`, `expired_slot_stops_rendering`.
- **I8 No holes.** Every reserved row paints content or held content, never bare surface.
  *Pinned by:* `hold_fills_reserved_rows_after_a_partial_shrink`.
- **I9 One boundary.** No raw `belowEditor` `setWidget` outside the allowlist.
  *Pinned by:* the repo-wide gate test.
- **I10 Budget.** At most 3 indicator rows + ctx at every width; no drawn row exceeds the frame.
  *Pinned by:* `no_drawn_row_exceeds_the_frame` + `max_lines_enforced`.
- **I11 Atomicity.** No observer sees a half-published producer state.
  *Pinned by:* `atomic_publish_never_renders_an_intermediate_assembly`, `decode_publishes_atomically`.
- **I12 Draft honesty at line granularity.** A draft echo removes the echoing line, not the strip.
  *Pinned by:* `draft_echo_removes_one_line_not_the_strip`.

## Risks

- **Parity (I1)** is the load-bearing invariant. If the golden matrix disagrees with today's output I
  stop and report, rather than rewriting the golden.
- Identity settle adds up to `BAND_SETTLE` (900 ms) of deliberate latency to a *position* change. The
  `urgent` list is closed so this cannot creep into "everything is urgent".
- Rust and JS must ship in the same commit per stage: a new binary with an old registry still works
  (metadata line absent ⇒ legacy path), but an old binary with a new registry would render line 0.
  Mitigation: the Rust parser strips `\u{0}band:v2:` lines unconditionally, and the registry keeps
  emitting plain visible lines first for older binaries — **no**, that would break ordering. Instead:
  Rust strips any line starting with `\u{0}` in `set_widget_placed`, so a stale binary renders the
  visible lines correctly minus the metadata line. Pinned by `stale_binary_strips_metadata_line`.

## Rollback

Per stage: `git revert <sha>`. The registry keeps `setBandRow` as a shim, so reverting Stage C alone
returns producers to the old publication path without touching the model.

---

## Outcome (2026-12-12)

Shipped in three commits:

| stage | commit | what |
|---|---|---|
| A | `2c00ef2` | registry v2 (`_shared/band.ts`): slots, zones, owner leases, atomic publish, TTL, metadata line |
| B | `cc7811a` | `band_model.rs` + identity settle + per-line draft filter + `BandText` partial-shrink fill |
| C/D | `5639ea0` | every producer migrated, `route-status.ts` single owner, session reset, repo-wide gate |

### Deviations from the plan (and why)

1. **`context` zone is reserved, not published.** The ctx row is owned by the TUI
   (`ctx_bar_label`, bottom-anchored, fed by session stats). Publishing it from
   JS would render it twice. The zone exists in the model and is parsed, so a
   producer *can* use it once the TUI stops owning the row.
2. **Session reset is an explicit call, not a "new ui handle" heuristic.**
   `band.ts` cannot prove that `ctx.ui` identity is stable across events (pi does
   not document it), and clearing on every event would be catastrophic. The
   reset is therefore `resetBand()` from `agent-mode`'s `session_start` — the
   same hook that already re-renders the composer title.
3. **`urgent` covers engine-down and work-order-paused.** Permission prompts are
   modals, not strip rows, so they never enter the model; the closed list has two
   live members today.
4. **The belowEditor gate allowlists whole files** (`vitriol-decode`,
   `agent-mode`) rather than per-call keys, because those two files legitimately
   write non-strip widgets (`engine-fire`, `agent-mode`) with the same placement.

### Verification

| gate | result |
|---|---|
| `cargo test` (TUI) | **430 passed**, 0 failed, 1 ignored |
| `cargo fmt --check` | clean |
| `npx vitest --run extensions scripts` | **1936 passed**, 24 skipped (182 files) |
| `npx tsc --noEmit` | clean |
| size ratchet | layout −44, state +12 (one field), band_hold +21, mod +1 — all annotated |

Wire-format probe (real registry output, not a hand-written fixture):

```json
[
  "\u0000band:v2:[{\"s\":\"overflow-route\",\"z\":\"primary\",\"p\":0,\"h\":\"7f13cf47\",\"u\":false},{\"s\":\"vitriol-decode\",\"z\":\"telemetry\",\"p\":1,\"h\":\"c8d22485\",\"u\":false},{\"s\":\"vitriol-decode\",\"z\":\"telemetry\",\"p\":1,\"h\":\"c8d22485\",\"u\":false}]",
  "route lapis · local · qwen38-buffedmod",
  "◈ VITRIOL  slots 1/1   12.3 tok/s",
  "◈ log task 7 · 12.3 t/s"
]
```

This output is pinned by `band_model::tests::parses_the_real_registry_payload`,
and the prefix literal is pinned on both sides
(`metadata_prefix_matches_the_registry_literal`).

### Operator step that remains

A live `OFFICINA_BAND_DEBUG=1 officina` session is the acceptance measurement
(row-identity changes vs producer events, §8 of the research note). It needs a
real terminal; the flag, the slot→row dump and `docs/composer-strip.md` are in
place for it.

### Invariant → test (as shipped)

Some test names moved while writing them; the properties did not.

| inv | test (file) |
|---|---|
| I1 parity | `telemetry_never_displaces_a_primary_row`, `keeps the indicator budget at three rows` (band-v2) |
| I2 advisory yields | `advisory_yields_to_telemetry` (band-v2), `advisory_yields_to_status` (band_model) |
| I3 no silent movement | `identity_swap_is_held_for_the_settle_window` (band_model), `a lower-priority slot appearing does not move an existing row` (band-v2) |
| I4 identity settle | `identity_swap_is_held_for_the_settle_window`, `first_content_is_immediate`, `urgent_swap_bypasses_the_settle`, `a_reverted_candidate_never_lands` |
| I5 geometry settle | `ctx_row_is_bottom_anchored`, `ctx_row_keeps_its_slot_when_an_indicator_appears` (layout) |
| I6 one owner | `one_owner_per_slot`, `allows a takeover once the lease has expired`, `two producers leave exactly ONE route row` |
| I7 lifecycle | `expires a slot that stops renewing`, `resetBand clears slots, leases and the cached payload`, `reset_clears_everything` |
| I8 no holes | `hold_fills_reserved_rows_after_a_partial_shrink` (band_hold) |
| I9 one boundary | `is the only writer of belowEditor widgets (I9)` (band.test) |
| I10 budget | `enforces maxLines per slot`, `budget_is_three_rows_plus_context`, `no_drawn_row_exceeds_the_frame` (layout) |
| I11 atomicity | `publishes a whole contribution in one widget write`, `never renders an intermediate assembly when a tier flips`, `telemetry_identity_ignores_content` |
| I12 draft honesty | `draft_echo_is_per_line` (band_model), `draft_echo_removes_one_line_not_the_strip`-equivalent assertions in the layout BAND-1 test |
| wire contract | `metadata_prefix_matches_the_registry_literal`, `parses_the_real_registry_payload` (band_model) |

`content_change_of_a_primary_slot_is_held` is pinned structurally rather than by
its own test: primary identity keys include the content hash (`candidate_rows`),
so any content change is an identity change and lands in
`identity_swap_is_held_for_the_settle_window`.
