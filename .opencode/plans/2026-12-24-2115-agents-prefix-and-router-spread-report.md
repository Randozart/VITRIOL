# Report — router card spread + AGENTS.md prefix compaction (2026-12-24 21:15)

Plan: `.opencode/plans/2026-12-24-2050-agents-prefix-compaction-and-router-spread-plan.md`
Commits on `main`: `00f085e` (router spread), `41dd8e8` (AGENTS history split),
`b08317c` (agents-md compact/full/off).

## Part 1 — Router round-robin card spread (`00f085e`)

- `scripts/vitriol-router.py`: pure `_reserved_counts(affinity, now, ttl_s)` counts
  unexpired affinity entries per upstream; `choose_route` step 2 now collects eligible
  upstreams (up, spill-gate satisfied, has a free slot) and sorts by
  `(reserved_count, priority, name)` before the unchanged cheapest-eviction slot pick.
  Signature unchanged; affinity, spill gate, queue path, explicit id_slot untouched.
- Tests (`scripts/test_vitriol_router.py`, **29 tests OK**):
  - `test_new_sessions_spread_across_cards_round_robin`: four sequential sessions →
    `["gpu1", "gpu0", "gpu1", "gpu0"]`, four distinct slots once each chosen slot's
    `n_prompt_tokens` grows (cheapest-eviction prefers the untouched slot).
  - `test_affinity_still_beats_spread`: pinned session stays on gpu1.
  - `test_two_new_sessions_spread_through_http`: two fresh HTTP sessions land one per
    engine.
  - `test_sticky_and_priority_through_http` updated to the new policy (new session B
    spreads to gpu0 slot 0, keeps affinity there, new C spills to gpu0 slot 1).
- Docs: `docs/vitriol-router.md` routing-policy bullet rewritten.
- Live: `systemctl --user restart vitriol-router.service` → active; status shows both
  upstreams up, 4 slots. Probes `x-session-id: spread-probe-a/b` both landed on
  `gpu0 slot 0` (`reason: spill`) because GPU1 had the active Codex session pinned and
  later both GPU1 slots `is_processing=true` — i.e. the session-count spread and busy
  spill behaved as designed. Router log lines at 21:16:30/31 confirm `hdr:spread-probe-*`
  → `gpu0`.

## Part 2a — AGENTS.md history split (`41dd8e8`)

- New `docs/agents-history.md` (36,113 bytes): verbatim move of the dated ship notices
  (former lines 41–522: webfetch, fire strip, PERPETUAL, Inkling/Kintsugi notes,
  telemetry, TUI, provenance, research updates, all `Anchored summary` sections) plus
  `## Qwen3.8-27B Dual-GPU Config — HISTORICAL` (lines 801–901).
- `AGENTS.md`: 64,112 → **28,524 bytes** (952 → 378 lines); added `## Where history
  lives` pointer after `## Host hardware`.
- Completeness check: 60 `## ` sections at HEAD; 15 kept in `AGENTS.md` (plus the new
  pointer section), 45 moved to `docs/agents-history.md`; every HEAD section body is
  present verbatim (the only extraction difference is the `---` separator after the
  last moved section).

## Part 2b — agents-md compact/full/off (`b08317c`)

- `officina/.pi/extensions/agents-md/discovery.ts`: added `AgentsMode`,
  `normalizeAgentsMode` (unknown → compact), `compactFile(text, path, maxChars)`
  (deterministic headings+bullets digest, clipped lines, trailer with original char
  count, truncation flag and full file path), `applyAgentsMode` (off → `[]`, full →
  copies unchanged, compact → per-file rewrite preserving order/fields).
- `index.ts`: rewritten as system-prompt policy owner — `before_agent_start` mutates
  `event.systemPromptOptions.contextFiles`; duplicate `registerContextState` digest
  message and `turn_start` reload removed; `/agents-md` shows mode/cap/disk→prompt sizes
  and previews the compacted file; `/agents-md mode compact|full|off` (or bare keyword)
  switches live for the next turn. `OFFICINA_NO_AGENTS_MD=1` still disables the
  extension (pi native).
- `_shared/config.ts`: `OFFICINA_AGENTS_MODE` added to `KNOBS`; default cap for
  `OFFICINA_AGENTS_DIGEST_CHARS` now 6000.
- Tests: `npx vitest run .pi/extensions/agents-md .pi/extensions/_shared/config.test.ts
  .pi/extensions/_shared/context-state.test.ts` → **3 files, 24 tests passed**
  (new: mode normalization, deterministic compaction + path trailer, small file
  byte-identical, full identical copies, off empty, compact preserves order/paths).
- Docs: `officina/docs/officina-guide.md` AGENTS.md bullet updated (both copies).
- Measured real prefix (compact mode, cap 6000):
  - `~/AGENTS.md` 6,195 → 2,005 chars
  - `~/Desktop/Projects/AGENTS.md` 3,897 → 3,897 chars (under cap)
  - `VITRIOL/AGENTS.md` 28,355 → 6,131 chars
  - total **38,447 → 12,033 chars** (≈ 9.6k → ≈ 3.0k tokens; full * 0.313).
- No Rust changes → installed TUI binary unchanged; extension loads on next session
  start. Per-session mode switch applies from next turn; compact output is pure function
  of (path, content, cap) so unchanged files emit no new system section.

## Invariant check vs plan

- I1–I5 router: single-upstream, affinity, spill gate, purity, queue all covered by the
  existing 26 + new tests; all pass.
- I6–I8 AGENTS split: verified section-by-section (see above).
- I9–I13 extension: full byte-identical copies, deterministic compact, path always
  present, off removes contextFiles, files on disk never touched — all covered by the
  new tests.
