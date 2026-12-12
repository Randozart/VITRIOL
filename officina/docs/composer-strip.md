# The composer strip

The rows between the transcript and the prompt. One model, one assembler.

- **Registry (extension side):** `officina/.pi/extensions/_shared/band.ts`
- **Model (TUI side):** `officina/tui/src/tui/band_model.rs`
- **Research:** `.opencode/plans/2026-12-12-1407-composer-strip-rendering-model-research.md`
- **Plan:** `.opencode/plans/2026-12-12-1420-composer-strip-registry-v2-plan.md`

## Why it exists

The strip used to rank rows by **position**: a tier, then a hardcoded list of ids.
A row's slot was therefore a function of how many *other* rows existed, eight
state-tier producers competed for three rows, and the TUI settled the row
**count** but never **which row**. The operator's report — *"status text flickers
between itself and other status text"* — is that class of bug.

The registry now makes identity explicit, and the TUI settles identity.

## The slot

```ts
publishSlot(id, {
  zone: "primary" | "telemetry" | "advisory" | "context",
  priority?: number,   // lower renders first inside the zone; default 100
  sticky?: boolean,    // primary slots are never preempted by telemetry
  maxLines?: number,   // hard cap, default 1
  ttlMs?: number,      // expires without renewal
  urgent?: boolean,    // closed list, see below
  lines: string[] | string | null,   // null/empty clears the slot
}, { owner?: string });              // default: the id itself
```

Zones are **independent**. A `telemetry` row appearing never moves a `primary`
row. `advisory` renders only when neither has content. `context` is the
bottom-anchored ctx row and sits outside the three-row indicator budget.

### One owner per id

A publish from a different owner inside the lease window (10 s) is **rejected**
and logged once. That is how `overflow-route` stopped alternating between two
extensions: `_shared/routing/route-status.ts` is its only owner and its only
composer (`composeRoute`).

### Atomic publish

`publishSlots([...])` replaces a producer's whole contribution in **one** flush.
Never clear-then-set: each `setWidget` is a separate RPC message, so a two-step
change can be observed half-applied.

### Urgent

The closed list is **engine down**, **permission prompt**, **work-order paused**.
An urgent row bypasses the identity settle. Nothing else may set it — if a new
case is genuinely urgent, add it here and to the plan, do not pass `urgent: true`
ad hoc.

### TTL

A slot with `ttlMs` stops rendering once it stops being renewed. Background
producers (`claims`, `sleep`) use it so a dead extension cannot leave a line
behind for the rest of the session.

## The wire format

pi's `setWidget` carries `string[]` only, so slot metadata rides in-band:

```
line 0:   "\u{0}band:v2:" + JSON [{s, z, p, h, u}, ...]   // one entry per visible LINE
line 1+:  the visible lines, in assembly order
```

The TUI consumes line 0 into `BandStore::slots`, **never renders it**, and
strips any line that starts with the sentinel. A TUI that predates v2 still
renders the visible lines; a registry that predates v2 sends no metadata and its
lines become anonymous primary rows.

`h` is an FNV-1a hash of `zone | priority | lines`. It is the settle key.

## Settling

Two independent settles, both clock-injectable:

| what | rule | file |
|---|---|---|
| **geometry** (how many rows) | candidate held for `BAND_SETTLE` (900 ms) | `state.rs` `Settled` |
| **identity** (which rows) | identity vector held for `BAND_SETTLE`; first content and `urgent` are immediate | `band_model.rs` `BandLayoutSettle` |

Identity keys:

- `primary` / `advisory` / `legacy` → `slot#line#hash` — a content change is a
  held identity change (route text cannot alternate).
- `telemetry` → `slot#line` — live counters update **in place**, no 900 ms lag.

`band_hold::BandText` additionally fills reserved rows from the last painted
content, so a shrink never leaves a bare panel row.

## Legacy widgets

Any `belowEditor` widget that is not `officina-band` becomes a `telemetry` slot
keyed by the widget key at priority 900 (i.e. after every named telemetry slot).
`agent-mode` (composer title) and `engine-fire` (the flames' raw data feed) are
filtered out before assembly.

A repository-wide test (`band.test.ts`, "is the only writer of belowEditor
widgets") fails on any raw `setWidget(..., { placement: "belowEditor" })` outside
this allowlist: the registry, the narrow-terminal shim, `vitriol-decode`
(engine-fire) and `agent-mode`.

## Adding a producer

1. Pick a stable id and a zone. `primary` only if the operator must see it while
   working (route, mode, plan, loop). Live counters are `telemetry`.
2. Declare a priority (lower = nearer the top of the zone) and `maxLines`.
3. Call `publishSlot` (or `publishSlots` if you own more than one) from the
   place where your facts change. Do not call `ui.setWidget` yourself.
4. If your row must never be displaced by a live counter, use `primary` +
   `sticky`.
5. Add a test in your extension's folder asserting the row id and text; the
   registry tests already pin ordering, ownership and the budget.

## Debugging a flicker

```bash
OFFICINA_BAND_DEBUG=1 officina
```

Every flush prints the assembled payload and the slot→row map:

```
[band] ["\u0000band:v2:[...]","route lapis · local · profile"]  r0=overflow-route[primary:0] r1=vitriol-decode[telemetry:1]
```

Read it as: **row identity changes with no producer event** = a bug in the
registry; **row identity changes right after a producer event** = expected (and
held for the settle window).
