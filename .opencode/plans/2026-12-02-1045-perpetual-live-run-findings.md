# PERPETUAL live-run findings (2026-12-02 10:45)

First run against the restarted TUI. The installed binary and extension load
correctly; two real defects surfaced immediately, plus one state mismatch worth
recording. No code changed in this pass (the session is in PLAN mode, which
blocks non-`.md` writes — correctly).

## L1 — a superseded mode switch fires its enterDirective late (fixed pending)

`agent-mode/index.ts:148` set `enterDirectivePending` only when the NEW mode had
one, so this sequence leaked a stale hint:

1. switch to PERPETUAL → pending = "PERPETUAL armed…"
2. switch to PLAN before any turn → pending untouched (PLAN has no enterDirective)
3. next turn injects "PERPETUAL armed…" while the facts file says `plan`

Observed verbatim on the restarted session: the turn opened with
`PERPETUAL armed: read the work order before planning…` while
`~/.vitriol/officina/agent-mode.json` read `"mode": "plan"`.

Fix (1 line, when BUILD is available):
`agent-mode/index.ts:148` →
`enterDirectivePending = def.enterDirective ?? null;`
plus a test: switch perpetual → plan → first turn must NOT contain "PERPETUAL".

## L2 — the PERPETUAL directive assumed a run is always armed

The directive opened with "The PERPETUAL RUN block appended below is the
contract". With the mode selected and no work order armed there is no block, so
the instruction pointed at nothing.

Fix (text, when BUILD is available): say so explicitly —
"If a PERPETUAL RUN block is appended below, it is the contract… If there is NO
block, no run is armed — say so and stop; only the operator can arm one
(`/eternal <work order>`)."

## L3 — mode vs armed-run mismatch is safe, but noisy

`perpetual/index.ts` gates the loop on the mode read from the facts file, so a
run armed in PERPETUAL and then switching to another mode stops with
`mode-changed`. That is correct (the contract block disappears, so the model
would lose the scope/guardrail frame). It surfaces as a generic stop note; a
clearer line — "paused: left PERPETUAL mode" — would be kinder. Not a bug.

## What the live restart DID prove

- `agent-mode.json` now lists 9 modes, with
  `{"name":"perpetual","label":"PERPETUAL","glyph":"⟳","color":"#c05a7a"}` —
  i.e. the restarted TUI loaded the new extension, and the chip/popup read the
  declared colour from facts (not the palette fallback).
- `~/.vitriol/officina/perpetual.json` is absent ⇒ no run is armed ⇒ the scope
  gate is correctly inert (no false blocks on ordinary work).
- Installed binary md5 `b8272396…` == `tui/target/release/officina` (the atomic
  rename landed; the running session is the new inode).

## Still needed (the real end-to-end)

One operator action arms a run: `/eternal <work-order path>` in PERPETUAL mode.
A small, genuinely useful draft order is ready to arm:

```
.officina/work-orders/wo-2026-12-02-research-child-browsing.md
```

It targets the open D4b gap from the plan (deep-research children have no
browser and no `bash`, so they cannot browse at all in this installation).

## L4 — work orders were NOT reviewable (decision 3 was unmet)

`.gitignore:129` ignored `.officina/`, so the operator's chosen contract file was
local-only — the opposite of "in-repo, reviewable". Git cannot re-include a file
whose parent directory is excluded, so the rule became:

```
.officina/*
!.officina/work-orders/
!.officina/work-orders/**
```

Verified: `git check-ignore -v <order>` matches the negation (not ignored) while
`.officina/tasks` stays ignored. Work orders now show up in a diff/PR; the doc
says never to put secrets in one.

## Post-fix verification

- `agent-mode` 5 tests incl. the new superseded-switch regression; 1903 TS tests
  total, `tsc` clean.
- `perpetual/rollback-git.test.ts` (new) exercises the SHIPPED `planPathRevert`
  against a real repo: scoped `git checkout <ref> -- <path>` restores the file
  and leaves an untouched file alone; a dirty path is refused; a reverted
  decision cannot be reverted twice; the ledger survives a disk round-trip.
