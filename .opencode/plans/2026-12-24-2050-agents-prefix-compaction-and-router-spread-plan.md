# AGENTS.md prefix compaction + router card spread — plan (2026-12-24 20:50)

Status: PLAN — awaiting go-ahead (operator asked for "b + thin c, and the round robin").

Two independent, small deliverables:

1. **Router round-robin card spread** (so two fresh sessions land 2+2, not 2+0).
2. **AGENTS.md compaction**: (b) restructure `AGENTS.md` so history is not in
   the system prompt, plus (c) a thin Officina extension toggle/digest that caps
   whatever `AGENTS.md` files pi puts in the system prompt.

Discussion context: pi (>=1.5) already injects every discovered `AGENTS.md` /
`CLAUDE.md` / `AGENTS.override.md` verbatim into the system prompt's
`project_context` section. Today that is ~75 KB ≈ 19–20k tokens for a
VITRIOL session, of which `VITRIOL/AGENTS.md` is 64,112 bytes. The pre-existing
`officina/.pi/extensions/agents-md` extension (2026-11-14, written when pi did
not read AGENTS.md) *additionally* injects a 3k-char digest as a custom
message — a duplicate that goes away with this change.

---

## Part 1 — Router round-robin card spread

### Current behaviour (verified in `scripts/vitriol-router.py`)

`choose_route()` (:298) steps:
1. affinity hit → same `(upstream, slot)` while healthy/TTL.
2. new session: iterate `views` sorted by `(priority, name)`; first upstream
   that is up and has a free slot (`not is_processing`) wins; spill gate:
   `priority >= 1` upstreams are skipped when `est_tokens > spill_max_tokens`
   and a lower-priority upstream is up. Slot pick = cheapest eviction
   (`n_prompt_tokens`, `slot_assigned`, id).
3. everything busy → queue on highest-priority healthy upstream (LRU slot).

Because step 2 takes the first free upstream by priority, two fresh sessions
concurrently both land on gpu1. `route_completion()` (:596) records
`self.affinity[key] = (upstream, slot, now)` **at routing time**, so affinity
entries are a live per-upstream session census.

### Change

In `choose_route()` step 2 only, among eligible upstreams (up, passes the
spill gate, has a free slot), sort by

```
(reserved_count(name), priority, name)
```

where `reserved_count(name)` = number of entries in `affinity` whose
`(upstream == name)` and `now - last_used <= ttl_s`. Computed inside
`choose_route` from the already-passed `affinity`, `now`, `ttl_s` —
**signature unchanged** (no new parameter, no caller change).

Resulting sequence with 2 slots per card, both empty (priority gpu1=0,
gpu0=1): s1→gpu1 (tie at 0 → priority), s2→gpu0 (0 < 1), s3→gpu1 (1=1 tie
→ priority), s4→gpu0 (1 < 2). Alternation is a consequence of the count, no
extra counter state to persist/restart.

Unchanged by design:
- affinity hits (step 1) and expired-affinity reroute;
- spill gate: gpu0 is still never used while gpu1 has a free slot and the
  prompt is not small with gpu1 full; a long prompt still queues on gpu1;
- queue path (step 3), explicit `id_slot`, failover accounting;
- `slot_assigned` / eviction order within the chosen card.

### Files / tests

- `scripts/vitriol-router.py` — helper `_reserved_counts(affinity, now, ttl_s)`
  (pure) + 4-line sort change in `choose_route`; docstring bullet.
- `scripts/test_vitriol_router.py`:
  - new `PurePolicyTests.test_new_sessions_spread_across_cards_round_robin`:
    simulate 4 sequential `choose_route` calls updating a local `affinity`
    dict; assert upstreams `["gpu1","gpu0","gpu1","gpu0"]` and slots within
    each card follow cheapest-eviction.
  - new `test_spread_tie_prefers_priority` (empty affinity ⇒ gpu1, existing
    `test_priority_prefers_fast` already pins this).
  - new `test_affinity_still_beats_spread`: session s1 pinned to gpu1 keeps
    gpu1 even when gpu0 has fewer reserved.
  - existing pure tests must stay green (`test_expired_affinity_is_rerouted`,
    `test_down_upstream_reassigns`, `test_spill_only_when_fast_full`,
    `test_no_spill_of_large_prompt`).
  - `HttpIntegrationTests`: run suite as-is (26 tests currently) + add
    `test_two_new_sessions_spread_through_http`: POST two distinct
    `prompt_cache_key`s, assert the fake engines' observed `id_slot` requests
    landed on different upstreams (headers/body path) — or assert the router
    log records one route per upstream when both are up.
- `docs/vitriol-router.md` — routing policy bullet: "new sessions spread
  across cards by fewest active sessions; ties by priority".
- No new config keys; no change to `router.toml`.

### Invariants

- I1: with a single healthy upstream, routing is unchanged (it is the only
  eligible upstream).
- I2: an affinity hit still returns the pinned `(upstream, slot)`; TTL expiry
  behavior unchanged.
- I3: the spill gate still prevents large prompts (`est_tokens >
  spill_max_tokens`) from cold-prefilling a `priority >= 1` upstream while a
  `priority == 0` upstream is up.
- I4: `choose_route` remains a pure function of its existing arguments
  (deterministic; no wall-clock read inside).
- I5: with one slot per card and one active session per card, all-busy queues
  on the priority-0 upstream as before (step 3 untouched).

---

## Part 2a — AGENTS.md restructure (move history out)

Measurements (2026-12-24): `VITRIOL/AGENTS.md` = 64,112 bytes / 1,003 lines.
Breakdown: lines 1–364 = 20.9 KB (hardware + dated ship notices), lines
365–522 = 10.1 KB (11 "Anchored summary" sections), lines 523–end = 32.8 KB
(operating conventions + historical notes). Largest single sections: Qwen 27B
HISTORICAL (7.1 KB), Code Conventions (5.1 KB), Testing Protocol (3.7 KB),
Context lifecycle (3.3 KB), Governor (2.4 KB), Host hardware (2.4 KB),
Prior Art Rule (2.1 KB), Cloud Escalation (1.7 KB), Licensing (1.5 KB).

### Change

Create `docs/agents-history.md` and move, **verbatim** (byte-identical section
bodies, no rewriting), the historical/news sections out of `AGENTS.md`:

- all `## Anchored summary — …` sections;
- all dated shipped/incident sections between `## Host hardware` and the first
  `## Anchored summary` (webfetch, Fire strip, PERPETUAL, New-agent handoff,
  Inkling launcher, telemetry, dashboards, Kintsugi/GPU0 experiments, README,
  Caduceus catalog/dashboard, Officina discovery, slot log viewer, Operations
  TUI, provenance, Z440, CPU/memory research, …) — i.e. everything from line
  41 through line 522 except keeping `## Host hardware` in place;
- `## Qwen3.8-27B Dual-GPU Config — HISTORICAL (previous GPU pair …)`
  (explicitly historical, 7.1 KB).

Keep in `AGENTS.md` (the durable contract):
`## Host hardware`, `## Code Style`, `## Testing Protocol`, `## Documentation`,
`## Workflow`, `## Code Conventions`, `## Prior Art Rule`,
`## Vendor Patch Rule`, `## Calibration Tool`, `## Sweep Controller`,
`## MTP`, `## Cloud Escalation Policy`, `## Licensing and Provenance`,
`## Cooperative-VRAM Governor`, `## Context lifecycle`, plus a short
"## Where history lives" pointer at the top naming
`docs/agents-history.md` and `.opencode/plans/`.

Result: `AGENTS.md` ≈ 22–24 KB (~6k tokens) instead of 64 KB (~16k tokens).
Expected no content loss: `git show HEAD:AGENTS.md` and
`docs/agents-history.md` together contain every moved section verbatim (verify
by concatenating kept + moved sections and diffing against the original modulo
the blank lines/pointer).

Also: `/home/randozart/AGENTS.md` (6.2 KB) and `~/Desktop/Projects/AGENTS.md`
(3.9 KB) stay untouched; they are small and operational.

Note the editor rule in `.pi/extensions/_shared/config.test.ts`: this stage
touches only Markdown (`AGENTS.md`, `docs/agents-history.md`, docs/guide) — no
Rust build needed.

### Invariants

- I6: every section kept in `AGENTS.md` is textually identical to the version
  at `HEAD` (no rule weakened, reworded, or dropped).
- I7: every moved section appears verbatim in `docs/agents-history.md`; the
  union of kept + moved section bodies equals the HEAD file's sections
  (archival completeness check run once as a script assertion, not committed).
- I8: the new "Where history lives" pointer names the exact archive path.

---

## Part 2b — Thin compaction extension (toggle + digest cap)

The extension API supports this without touching pi: in `before_agent_start`,
`event.systemPromptOptions` is the mutable normalized options object
(`pi-coding-agent/dist/core/extensions/runner.js:1136`), pi copies
`contextFiles` per run (`normalizeBuildSystemPromptOptions`), and after the
handler chain `_preparePromptAndToolLoadout` rebuilds
`buildSystemPromptSections(options)` and diffs the sections against the
session's current system message. So mutating `contextFiles[i].content`
changes the `project_context` system section only, and pi appends a patch
system message **only when the section text changes**.

### Modes

Mode is per-session runtime state in the `agents-md` extension, default read
from env at load:

- `compact` (**default**): for each entry in `contextFiles`, if
  `content.length <= cap` leave it verbatim; else replace `content` with
  `compactFile(content, path, cap)` — deterministic headings+bullets digest of
  that file (reuse `buildDigest` logic on a single file, without the outer
  "Project rules" banner) capped at `cap` chars, ending with
  `\n[compacted: <N> chars on disk → digest; full text: <path> — read it when a rule is unclear]`.
  `path` is kept unchanged so pi's `<project_instructions path="…">` wrapper
  still names the real file.
- `full`: contextFiles left untouched (pi native full prompt).
- `off`: `contextFiles = []` (system prompt has no `project_context` at all).

`cap` = `Number(OFFICINA_AGENTS_DIGEST_CHARS) || 6000` (one knob; the default
moves 3000 → 6000 and is documented as "max chars per AGENTS file kept in the
system prompt"). Per-file cap, not a global cap — every file gets its own
budget; files smaller than the cap are untouched.

Determinism: the transform reads only `(path, content)` — no timestamps, no
random order, files in the order pi supplied. Same files + same mode ⇒
byte-identical `project_context` every turn ⇒ KV prefix cache stays valid
(the section diff produces no new system message).

### Removals / clean-up in the same extension

- Delete the duplicate custom-message digest injection
  (`registerContextState(pi, "agents-md", …)` and its `turn_start` reload
  path from the old "pi does not read AGENTS.md" era) — under all modes the
  content now lives in the system prompt once. Keep the pure
  `discovery.ts` helpers and `/agents-md` command.
- `OFFICINA_NO_AGENTS_MD=1` keeps its old meaning: extension does nothing
  (⇒ pi native `full`).
- Add knob `OFFICINA_AGENTS_MODE` (`compact` default; `full` | `off`;
  unknown ⇒ `compact`) to `_shared/config.ts` `KNOBS` with a doc line.
- `OFFICINA_AGENTS_DIGEST_CHARS` remains in `KNOBS` (now = per-file cap).

### Command

`/agents-md` (existing command, extended):
- bare: status line (mode, each file path + original chars + what the model
  sees now) + the compact digest preview;
- `/agents-md mode compact|full|off`: switch live (no restart; applies from
  the next turn; pi diffs the section and appends the patch);
- `/agents-md mode` prints current mode.

No persistence file needed (thin): default comes from
`OFFICINA_AGENTS_MODE` in the env (`~/.vitriol/officina/env`), per-session
override via command.

### Files / tests

- `officina/.pi/extensions/agents-md/discovery.ts` — add pure
  `compactFile(text, path, maxChars): string` and
  `applyAgentsMode(files, mode, maxChars)` returning the rewritten
  `{path, content}` list; reuse `buildDigest` line selection.
- `officina/.pi/extensions/agents-md/index.ts` — `before_agent_start` handler
  mutating `event.systemPromptOptions.contextFiles`; drop `registerContextState`;
  extend the command; mode state + env default.
- `officina/.pi/extensions/agents-md/discovery.test.ts` — new cases:
  - compact of a >cap file: output ≤ cap + trailer, contains headings/bullets,
    names the full path, is deterministic across two calls, and never equals
    full text;
  - file ≤ cap: passed through byte-identical;
  - `off` → empty list; `full` → identical content, same order;
  - unknown mode falls back to compact.
- `officina/.pi/extensions/_shared/config.test.ts` — automatic knob checks
  (declared + found) must pass; add `OFFICINA_AGENTS_MODE` to `KNOBS` and
  mention in the header comment.
- `officina/docs/officina-guide.md` — update the "AGENTS.md aware" bullet
  (twice in the current file — lines ~36–44 and ~76–88 both carry it; update
  both or de-duplicate): modes, new knob, `/agents-md mode`, pointer to
  `docs/agents-history.md`.
- Test command: `cd officina && npx vitest run .pi/extensions/agents-md .pi/extensions/_shared/config.test.ts .pi/extensions/_shared/context-state.test.ts`.
  Rust TUI untouched ⇒ no binary rebuild required; extension files are loaded
  by the spawned pi from the project `.pi/extensions` on next session start.

### Invariants

- I9: `full` mode output is byte-identical to today's `contextFiles` (no
  change for users who don't use the compact mode).
- I10: compact output is a pure function of `(path, content, cap)`;
  repeated turns with unchanged files produce the same `project_context`
  section (no section-diff system patch, no prefix-cache invalidation).
- I11: compacted content always contains the literal full-file path and never
  claims to be complete when truncated.
- I12: `off` removes `project_context` from the system prompt and re-enables
  nothing else; the model still sees tool snippets and project cwd.
- I13: a compacted or omitted AGENTS.md never modifies the files on disk
  (read-only transform).

---

## Verification (no benchmarking, per operator)

1. `python3 -m unittest scripts/test_vitriol_router.py -v` — all existing +
   new tests pass.
2. Router live: `systemctl --user restart vitriol-router.service`; `curl
   /router/status` shows `up` both upstreams; two sequential new-session
   probes (`curl /v1/completions` with distinct `prompt_cache_key`) record
   `gpu1` then `gpu0` in `~/.vitriol/router.log`.
3. Extensions: `cd officina && npx vitest run .pi/extensions/agents-md .pi/extensions/_shared/config.test.ts ...`.
4. AGENTS.md split: byte-count before/after (`wc -c AGENTS.md
   docs/agents-history.md`), section-completeness check per I7.
5. Prefix size sanity: sum of `project_context` content in compact mode
   (via pure function on the real three AGENTS.md files) reported in the
   commit message; expect ~9 KB vs 75 KB.

## Commits

- `router: spread new sessions across cards by fewest active sessions`
  (`scripts/vitriol-router.py`, `scripts/test_vitriol_router.py`,
  `docs/vitriol-router.md`).
- `docs: move AGENTS.md history to docs/agents-history.md`
  (`AGENTS.md`, `docs/agents-history.md`).
- `officina: compact/off/full mode for AGENTS.md in system prompt`
  (`officina/.pi/extensions/agents-md/*`, `_shared/config.ts`,
  `docs/officina-guide.md`).

---

## Status (2026-12-24 21:15) — DONE

All stages implemented and committed: `00f085e` (router spread), `41dd8e8`
(AGENTS.md history split), `b08317c` (agents-md compact/full/off). Evidence:
`.opencode/plans/2026-12-24-2115-agents-prefix-and-router-spread-report.md`.
Router suite 29 tests OK; vitest 24 tests OK; live router restarted and observed
spreading/spilling; compact prefix 38,447 → 12,033 chars.
