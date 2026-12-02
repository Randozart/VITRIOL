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

## End-to-end lap proved (real model, isolated HOME)

The operator's TUI cannot arm a run from here, so the same production path was
exercised headlessly with a throwaway `HOME` (`/tmp/perpetual-e2e/home`) so the
run could not touch the live session. Setup: a work order with
`status: running` whose object is "create lap.txt containing exactly lap1",
plus an armed facts file — i.e. the RESUME path (I10), not the arm dialog.

Run: `pi --mode json -p --no-session --model vitriol/Lapis Occultus
-e llama-cpp-provider -e tool-gating -e perpetual "Work the armed work order"`.

What the transcript shows (5 assistant messages, exit 0):

1. `read` of the work order file first (the contract is read, not assumed);
2. `bash "printf 'lap1' > lap.txt"` — allowed by the scope gate (target inside
   `.`), i.e. the gate permits real work rather than blocking it;
3. `perpetual_log` with `summary` / `because` / `paths` → ledger `seq 1`;
4. `bash` verification (`[ "$(cat lap.txt)" = "lap1" ]` → VERIFY-OK);
5. final text ends with `PERPETUAL: DONE`, and the run STOPS there — the loop
   does not treat a DONE claim as permission to finish (I11). The work order
   status stays `running` for the operator to accept.

Byte check: `od -c lap.txt` → `l a p 1` (4 bytes, no trailing newline — the
model's own reasoning about `printf` vs `echo` is in the ledger's `because`).
The contract block appeared in every turn's system prompt (3 occurrences).

Two defects this run exposed, both fixed:

- **stderr leak**: `git status` in a non-repo workspace printed
  `fatal: not a git repository` on every lap. `git()` now runs with stderr
  silenced (a non-repo workspace still runs; it just cannot snapshot).
- **lap numbering**: the first lap logged `lap: 0` because `rounds` counts
  COMPLETED laps. Ledger writes now use `rounds + 1`.

Re-run after both fixes: clean stderr, `lap 1`, same result.

**Operational note for future probes**: `pi -p` waits for stdin EOF. A manual
child run needs `</dev/null` (or `stdio: ["ignore", …]` as `spawn.ts` does) or it
hangs with no output — that cost one 240 s timeout here.
