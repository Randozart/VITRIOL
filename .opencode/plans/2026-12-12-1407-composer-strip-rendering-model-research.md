# The composer strip keeps changing its mind — research for a unified rendering model

**Date:** 2026-12-12 14:07
**Mode:** RESEARCH (no code changed; this note only)
**Owner report:** *"Multiple things seem to be contending for the bottom bar above the prompt area,
causing status text to flicker between itself and other status text."*

**Verdict:** the report is accurate, and the cause is structural rather than a single bug. The strip
has **three generations of arbitration** layered on top of each other (a JS registry, a Rust priority
list, and a per-widget draft filter), **two assembly points**, **no stable row identity**, and **more
state-tier producers than rows**. Every one of the seven mechanisms below can produce the observed
symptom on its own; together they guarantee it.

---

## 1. What actually renders in that strip today

| layer | file | what it owns |
|---|---|---|
| producers → registry | `officina/.pi/extensions/_shared/band.ts` | `setBandRow(id, tier, lines)`, tiers `state > progress > suggestion`, `BAND_MAX_ROWS = 3` (`:33`), `STATE_ORDER` (`:79`), one widget key `officina-band` (`:31`, written at `:180`) |
| registry → widget | `band.ts:143-185` | `bandLines()` assembles; `flushBand()` dedupes payloads and calls `ui.setWidget("officina-band", lines, {placement:"belowEditor"})` |
| widget → screen | `officina/tui/src/tui/layout.rs:466-517` | gathers **every** `belowEditor` widget, sorts `officina-band => 0`, everything else `=> 9`, flattens lines, `.take(3)` |
| geometry | `layout.rs:517-540`, `state.rs:18-64,1716-1733` | `Settled` row-count hysteresis (`BAND_SETTLE = 900 ms`) per part (indicators, ctx) |
| content hold | `officina/tui/src/tui/band_hold.rs:11-45` | holds the last non-empty lines while settled rows are reserved |
| draft filter | `layout.rs:446-460`, applied at `:486` | drops a whole widget if any line echoes the operator's draft |

Two separate things are being called "the band": the **registry's** strip and the **legacy** widgets,
and the Rust side merges them into one untiered list.

---

## 2. The seven contention mechanisms (all current, all reproducible by reading)

### A. Two assembly layers, and the renderer is not tier-aware
`band.ts` enforces tiers; `layout.rs:492-517` does not. It flattens *registry lines + legacy widget
lines* and slices three. A legacy producer therefore has no tier at all — it simply takes whatever
slot the registry left over, and gives it back when the registry grows. Because `.take(3)` is applied
after flattening, the visible subset changes whenever either layer changes size.

### B. Positional ranking means every new state row displaces an existing one
`rank()` (`band.ts:88-91`) orders by tier then `STATE_ORDER` index. That is stable per id, but the
row a given id lands on is `f(number of higher-ranked rows present)`. Today the state tier can hold:
`overflow-route`, `vitriol-decode` (state when the engine is down), `plan-mode`,
`deep-research-mode`, `phase-model`, `claims`, `sleep`, `perpetual` — **eight candidate rows for
three slots**. Whenever `claims` (`claims/index.ts:58`) or `sleep` (`sleep-lane/index.ts:117`) or a
perpetual lap (`perpetual/index.ts:266`) appears, `vitriol-decode` *moves down* or drops out. That is
literally "status text flickering between itself and other status text".

Note that `vitriol-decode` also changes tier on its own: `progress` while the engine is up
(`vitriol-decode/index.ts:139`) and `state` while it is down (`:85`). A tier flip moves the line from
row 1/2 to the progress region without any content change — a *positional* flicker.

### C. Two extensions own the same slot id
`overflow-route` is written by **two** extensions with different text formats:
`resilient-default/index.ts:590-591` (`route lapis · local · <profile>`) and
`adaptive-router/index.ts:363-364` (`route <tier> · <model> · <tokens> · <failover>`). `setBandRow`
is last-writer-wins; there is no ownership check. Whichever hook fires later owns the row, so the
route line can alternate between two phrasings without either producer changing its own state.

### D. One producer writes the same status through two channels
`perpetual/index.ts:252-266` publishes its run line **both** as `setWidget("perpetual", …, belowEditor)`
(legacy, rank 9) **and** as `setBandRow("perpetual", "state", …)` (registry). The two channels clear
independently, so the same information can appear twice, or move from row 3 to row 1 when the legacy
half is visible during a flip.

### E. Producers publish multi-step, so intermediate assemblies are rendered
`setBandRow` is a single-row mutation. A producer that changes tier or replaces its row must call it
twice (`vitriol-decode/index.ts:84-86` clears `progress` then sets `state`; `:137-139` clears `state`
then sets `progress`). Each call is a separate RPC `setWidget`, i.e. potentially a separate frame at
the 90 ms redraw cadence (`tui/mod.rs:608`). In that intermediate frame the registry has one fewer
row, so a lower-ranked producer occupies the freed slot — the flash the operator sees.

### F. Only *geometry* is settled; *content* is not
`Settled` (`state.rs:36-58`) holds the **row count**. It has no idea which row is which. So:
- `[route, decode]` → `[route, claims]` is the same height (2) and is rendered **immediately**,
- `[route, decode, plan]` → `[route, claims]` (3→2) waits 900 ms,
- a pure row swap (same count) never waits at all.

This is the single most important gap: the operator's "flicker between itself and other status text"
is a *content* swap inside a stable height, which is exactly the case the hysteresis ignores.

### G. Legacy producers bypass the registry entirely
`grind/index.ts:46,102-110` publishes only a raw `belowEditor` widget; `verify/index.ts:64` uses the
sidebar's `createBelowEditorFallback` (`_shared/sidebar.ts:73-91`) which writes a raw widget whenever
the terminal is narrower than 100 columns. `band.test.ts:150-200` gates six *registry* keys — it does
not gate `grind`, `verify`, `perpetual`, or any future key, so the migration is half-done and
unguarded.

### H. Auxiliary defects found on the way (each independently visible)
1. **Partial-shrink hole in the content hold.** `band_hold.rs:26-40` documents "adopt and return them
   (plus held extras when the settled height still reserves more rows)", but the code returns `fresh`
   alone. A 3-line → 1-line change during the 900 ms geometry hold paints rows 2-3 as bare panel
   surface. Only the *fully empty* blip is held.
2. **Draft filter deletes an entire widget.** `band_echoes_draft` (`layout.rs:446-460`) is applied to
   the *whole* widget (`:486`): if any one line of `officina-band` matches the draft as a prefix, all
   three assembled lines vanish for that frame, letting legacy lines backfill.
3. **No registry reset on session switch.** `mod.rs:3963-3970` clears `state.widgets` and
   `reset_band()`, but the JS registry lives in `globalThis` and has no session hook (`resetBand` is
   exported at `band.ts:187` yet called only from tests). A `claims`/`sleep`/`perpetual` row that is
   not re-published after a session switch can survive it.
4. **Tie-break is insertion order.** All legacy widgets sort to `9`; their relative order is the order
   their first RPC arrived, not any declared intent. Two arrivals reorder rows.

---

## 3. Why the current model cannot converge

The strip currently tries to satisfy three different invariants at once:

1. *status precedence* — route/decode/plan must win (registry tier order);
2. *layout stability* — the composer must not jump (Rust `Settled` + `BandText`);
3. *composer honesty* — no band line may echo what is being typed (`band_echoes_draft`).

Each is implemented at a different layer, with a different notion of identity: the registry keys by
**producer id**, the renderer keys by **widget key + line index**, and the hold keys by **position**.
No layer knows a row's *identity*, so "same row, different content" and "different row" are
indistinguishable — hence no rule can stop a swap.

Everything else follows from that: duplicate ids (C), dual channels (D), multi-step publication (E)
and unguarded legacy writers (G) are all ways to change row identity behind the renderer's back.

---

## 4. How comparable systems solve it

**VS Code — stable id + zone + priority.**
`window.createStatusBarItem(id, alignment, priority)`: the id is an identity handle ("creates a status
bar item… must be unique within the extension") so an extension *updates in place* instead of
re-adding; `alignment` places it in a fixed side zone; "higher [priority] values mean the item should
be shown more to the left". One-shot messages are a separate, explicitly **stacking** API with a
disposal contract (`setStatusBarMessage` — "status bar messages stack and they must be disposed").
→ *Identity is explicit; ordering is a declared number inside a declared zone; transience is a
separate lifecycle.*
<https://code.visualstudio.com/api/references/vscode-api#StatusBarItem>

**tmux — fixed zones, hard length budgets, coalesced refresh.**
The status line is three zones (status-left / window list / status-right) with explicit caps
(`status-left-length` default 10, `status-right-length` default 40). Refresh is `status-interval`
(default 15 s; `0` disables). Shell segments (`#()`) are explicitly coalesced: *"the previous result
from running the same command is used… the status line will not be updated more than once a second"*.
→ *Zone budgets stop one contributor eating the line; an explicit minimum update period stops
chatter.*
<https://man7.org/linux/man-pages/man1/tmux.1.html> (STATUS LINE, FORMATS)

**lualine — six fixed sections and reserved space.**
Sections are `A | B | C` and `X | Y | Z`; components live *inside* a section; `always_divide_middle`
exists precisely so the left sections "can't take over the entire statusline even if neither of x, y
or z are present". Components declare `cond` (render only when true), `max_length` (leave room for
others) and `draw_empty`. Refresh is throttled (`refresh.statusline = 100 ms` minimum, queue processed
at ~16 ms) and driven by a declared event list.
→ *Empty right-hand space is still reserved; a contributor's visibility is a predicate, not a
side-effect of someone else's arrival.*
<https://github.com/nvim-lualine/lualine.nvim>

**Claude Code — one owner for the whole strip.**
The status line is a single user script; the harness supplies JSON and displays whatever it prints
(multi-line allowed), in its own row above the footer badges. Updates are **debounced at 300 ms**, an
in-flight run is **cancelled** when a new update arrives, triggers are enumerated, and an optional
`refreshInterval` (minimum 1 s) exists only for time-based content. `COLUMNS`/`LINES` are passed so the
script can size its own output.
→ *The strongest determinism comes from having exactly one assembler and a single debounced,
cancellable update channel — producers never race for rows because they never write rows.*
<https://code.claude.com/docs/en/statusline>

**Distilled rules**
1. **One assembler**, not one per contributor.
2. **Stable identity per slot** (id), not positional index.
3. **Declared zone + priority**, not arrival order.
4. **Reserved space / explicit budget**, so presence is not a function of someone else's absence.
5. **Update in place**, atomically: never clear-then-set across separate messages.
6. **Coalesce + debounce**; settle by content identity, not just by height.
7. **Lifecycle**: transient rows are owned and disposed; a slot that stops heartbeating expires.
8. **Overflow policy is explicit** (preempt, elide, or page) — never "whoever is in the slice".

---

## 5. Options

| | change | cost | risk |
|---|---|---|---|
| **0** | keep patching (`Settled` tuning, more hold) | low | fixes symptoms one at a time; cannot fix content swaps |
| **1** | *Renderer-side ownership matrix*: move all assembly into Rust; registry becomes transport; add per-row identity settling | medium | two JS writers can still race an id; legacy writers still enter |
| **2** | ***Registry v2 — "status model"***: stable slots with owner leases, declared zone/priority, atomic batch publish, content-keyed settle, TTL heartbeats, one rendering boundary, legacy adapter + global gate | medium-high | migration of 4 legacy writers; needs a golden-matrix test to prove parity |
| **3** | *Single façade producer* (Claude-Code shape): one extension renders the strip from a typed fact store; others publish facts only | high | bigger refactor; every current producer changes shape |

**Recommendation: 2, designed so 3 is a later internal change of the same model.** Option 2 fixes
the class of bug (identity, ownership, atomicity) without requiring every extension to be rewritten at
once; Option 3 then becomes "move the fact store behind one process", not a UI change.

---

## 6. The proposed model (what "properly unified" means concretely)

### 6.1 Slots, not widgets, not `_ => 9`

```
Slot = {
  id: string            // identity; exactly one owner
  zone: "primary" | "telemetry" | "advisory" | "context"
  priority: number      // within zone; ties broken by id, never by arrival
  sticky: boolean       // primary slots are never preempted by telemetry
  maxLines: number      // per-slot budget
  ttlMs?: number        // expires without a heartbeat (default: 3× producer cadence)
  urgent?: boolean      // bypasses content settle (permission prompts, hard errors)
  rows: string[]        // <= maxLines
}
```

* **Zones own the geometry.** `primary` = one reserved row (route/decode-down/mode); `telemetry` =
  live counters (decode-up, claims, sleep); `advisory` = suggestions, and per the existing rule they
  never render while primary or telemetry has content; `context` = the existing ctx row (already
  bottom-anchored, keep it outside the three-row budget).
* **Zone presence is independent** (lualine's `always_divide_middle`): telemetry appearing never moves
  the primary row. This alone removes mechanism B.
* **Priority is declared, not derived from presence**; the id is the final tie-break, so identical
  inputs always produce identical order.
* **Overflow policy is explicit**: within a zone, lower priority is elided first, and an elided slot
  may render a compact tail (e.g. `+2`) in the last row rather than silently vanishing. Never "slice
  three".

### 6.2 One writer per id (owner lease)
`setBandRow` gains an owner token (extension name from the caller, or an explicit `owner` argument).
A second owner for a live id is **rejected loudly** (throw in tests/dev, `notify` + ignore in prod).
This kills mechanism C at the source and makes the two-router collision a failing test instead of a
visual symptom.

### 6.3 Atomic publication
`publishSlot(slot)` (or `publish([rows])`) replaces the producer's whole contribution in one message.
No producer may clear-then-set; the tier-transition helpers (`decodeBandRows`) become pure functions
returning a `Slot` that is published once. This kills mechanism E.

### 6.4 Content-keyed settle (the missing invariant)
Two independent settles, both clock-injectable (the existing `Settled` pattern):

* **geometry** (rows reserved) — current `Settled`, unchanged;
* **identity** (which slot occupies which row) — new: a row's `(slotId, contentHash)` pair is adopted
  only after `BAND_SETTLE`, except for `urgent` slots. Implementation: assemble the candidate layout,
  diff against the applied layout, and apply the diff only when it has been stable for the window.
  This kills mechanism F — the actual reported symptom — without delaying genuinely new state past
  the settle window.
* Cross-fade is not needed: a swap that is held for 900 ms reads as a deliberate change, not flicker.

### 6.5 One rendering boundary
Rust renders **one** strip from **one** slot vector (sent as one widget, e.g. `officina-band`, with a
structured payload: zone/id/hash per line). Legacy `belowEditor` widgets go through a **compatibility
adapter** that maps `widgetKey → slot` so `grind`, `verify` and any straggler keep working — and are
counted, ranked and settled like everyone else. A repository-wide gate (extension of
`band.test.ts:150-200` to *every* `placement: "belowEditor"` writer) fails if a raw writer appears
outside the adapter. This kills mechanisms A, G and part of D.

### 6.6 Lifecycle
* `resetStatus()` on `session_start` / `switch_session` on the **JS** side (Rust already resets its own
  widget map); the adapter clears Rust-legacy slots too.
* TTL: a slot not renewed within `3 × cadence` expires (cadence declared per slot; engine poll is
  700 ms, `_shared/engine.ts:26`). Expiry renders nothing (not a stale line) — mechanism H3 gone.
* `maxLines` enforcement at publish time (a producer cannot consume two rows by accident; decode's
  optional log line becomes an explicit `maxLines: 2` telemetry slot).

### 6.7 Draft honesty, fixed at the line level
Apply `band_echoes_draft` **per line**, and only to `advisory`/`context` slots. A status line must never
be removed because the operator happened to type a word that prefixes it (mechanism H2).

### 6.8 Hold, fixed for partial shrink
`BandText::paint` must fall back to held lines *per row* to fill reserved rows, as its own doc comment
promises (`band_hold.rs:18-22`): `fresh[i]` if present, else `held[i]`. Add the missing test
(3 lines → 1 line, `rows = 3`).

---

## 7. Invariants (the review checklist for the plan)

Each invariant is pinned by a test that survives refactors of the implementing code.

- **I1 Parity.** With today's producers in a steady state, the visible rows are identical to current
  behaviour (golden matrix of producer combinations → expected 3-row strip). *Test: layout golden
  matrix.*
- **I2 Suggestion yielding.** A suggestion row never renders while any primary/telemetry row has
  content. *Test: existing `band.test.ts` rule, extended.*
- **I3 No silent movement.** A slot whose id and content are unchanged cannot change rows because a
  *different* slot appeared or disappeared. *Test: fake-clock assembly test (route+decode, then add
  claims, then remove it; route/decode rows identical throughout).*
- **I4 Content settle.** A slot's content change is held for `BAND_SETTLE` unless `urgent`. *Test:
  clock-injected identity settle.*
- **I5 Geometry settle is preserved.** Indicator row count and ctx presence settle independently; the
  ctx row never moves (`ctx_row_is_bottom_anchored` stays green).
- **I6 One owner per id.** A second owner is rejected, never last-writer-wins. *Test: two `setBandRow`
  calls for `overflow-route` from different owners → the second throws/ignores and the first survives.*
- **I7 Lifecycle.** Every slot is cleared on session switch; an unrenewed slot expires after its TTL.
  *Test: reset + TTL with fake clock.*
- **I8 No holes.** Every reserved row paints content or held content, never bare surface. *Test: the
  missing partial-shrink case.*
- **I9 One boundary.** No raw `belowEditor` `setWidget` outside the adapter. *Test: repository-wide
  gate over all extensions (not six hard-coded keys).*
- **I10 Budget.** The strip is at most 3 rows + ctx at every width, and no drawn row exceeds the
  frame. *Test: existing `no_drawn_row_exceeds_the_frame` + a slot-overflow case.*

---

## 8. Measurement plan (before/after, no guessing)

1. `OFFICINA_BAND_DEBUG=1` already prints every assembled payload plus the row table
   (`band.ts:170-178`). Capture a 10-minute coding session and count **row-identity changes** (not
   content changes): the number of times slot X occupies a different row.
2. Add the same dump on the Rust side behind the same env var (currently only JS prints).
3. Acceptance: row-identity changes ≤ producer state transitions / `BAND_SETTLE`, and zero swaps where
   no producer event occurred.
4. Also capture the composer strip height trace to confirm geometry is still monotone (I5 unaffected).

---

## 9. Open questions for the plan phase

1. **Row budget.** Three indicator rows + ctx is a lot of vertical space on a 24-row terminal. Should
   the model expose `band rows = 1..3` with a width/height policy (like tmux's length caps), or stay 3?
2. **Is `context` (ctx) part of the slot model?** It lives outside `band.ts` today but is inside the
   same visual strip; unifying it would give one budget owner.
3. **Operator pinning.** Once slots are stable, `/band pin <id>` (or a config file) becomes cheap and
   lets the owner guarantee "route is always row 1".
4. **`urgent` semantics.** Which rows may bypass the content settle? Candidates: permission prompts,
   engine-down, work-order paused. This must be a closed list in the model, not a producer choice.
5. **Do we keep `setWidget(belowEditor)` as a public extension API at all**, or formally deprecate it
   in favour of slots (with the adapter as a compatibility shim)? Deprecation needs a note in the
   extension docs and a warning at load.

---

## 10. Evidence appendix

Local (all paths under `/home/randozart/Desktop/Projects/VITRIOL/officina`):

- `tui/src/tui/layout.rs:446-460` draft echo filter; `:466-517` belowEditor collection, sort, `.take(3)`;
  `:517-540` band geometry split; `:856-879` band paint + content hold.
- `tui/src/tui/state.rs:18-64` `BAND_SETTLE`/`Settled`; `:1716-1733` `stabilize_band_parts`;
  `:1736-1741` `reset_band`; `:3408-3438` `set_widget_placed` (keys are never removed).
- `tui/src/tui/band_hold.rs:11-45` hold semantics (doc/code mismatch at `:33-40`).
- `tui/src/tui/mod.rs:608` 90 ms redraw while animating; `:3963-3970` session-switch widget reset.
- `.pi/extensions/_shared/band.ts:31-33` widget key + `BAND_MAX_ROWS`; `:79` `STATE_ORDER`; `:88-91`
  rank; `:143-160` assembly; `:163-185` flush; `:187` `resetBand` (tests only).
- Producers: `resilient-default/index.ts:578-592`, `adaptive-router/index.ts:359-366` (same id);
  `perpetual/index.ts:252-266` (two channels); `vitriol-decode/index.ts:51-56,77-88,132-139`
  (tier flips, multi-step publish); `claims/index.ts:54-60`; `sleep-lane/index.ts:117-119`;
  `grind/index.ts:46,102-110`; `verify/index.ts:64` + `_shared/sidebar.ts:73-91`.
- Tests: `.pi/extensions/_shared/band.test.ts` (rule + six-key migration gate);
  `tui/src/tui/layout.rs:4975-5100` (band/ctx tests); `state.rs:9220-9290` (settle tests).
- Prior research: `.opencode/plans/engine-down-row-flicker-2026-11-19.md`,
  `.opencode/plans/next-row-under-route-2026-11-18.md`,
  `.opencode/plans/text-flicker-root-cause-2026-11-16.md`,
  `.opencode/plans/render-audit-2026-11-17.md`.
- pi API contract: `node_modules/@earendil-works/pi-coding-agent/docs/rpc-extension-ui.md:113-145`
  (`setStatus` is per-key and fire-and-forget; `setWidget` lines/placement); the Rust TUI currently
  surfaces only `statusKey == "engine"` (`tui/src/tui/mod.rs:4689-4700`).

External:

- VS Code `createStatusBarItem(id, alignment, priority)` / `setStatusBarMessage` stacking:
  <https://code.visualstudio.com/api/references/vscode-api#StatusBarItem>
- tmux status line zones, length caps, `status-interval`, `#()` coalescing:
  <https://man7.org/linux/man-pages/man1/tmux.1.html>
- lualine sections, `always_divide_middle`, per-component `cond`/`max_length`, refresh throttling:
  <https://github.com/nvim-lualine/lualine.nvim>
- Claude Code single-script status line, 300 ms debounce, in-flight cancellation, `refreshInterval`:
  <https://code.claude.com/docs/en/statusline>
