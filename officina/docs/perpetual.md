# PERPETUAL mode

A **work-order run**: you hand over one task, it keeps going until you stop it,
and every autonomous choice it makes is recorded, scoped and revertable.

Where other modes stop at a checkpoint, PERPETUAL asks "is the work order still
open?" — and the work order is a file, not a vibe.

```
/eternal new add the streaming KV cache          # intake → draft → confirm → run
/eternal .officina/work-orders/wo-….md           # run or resume a work order
/eternal off                                     # stop (pauses the order)
/eternal status                                  # lap, status, ledger size
/wo                                              # list work orders
```

## The work order is the contract

`.officina/work-orders/<id>.md`, front-matter machine-readable, body for you.

**Work orders are tracked by git** (`.gitignore` keeps `.officina/*` ignored but
re-includes `work-orders/`): they are the reviewable contract, so a work-order
change shows up in a PR. Never put secrets in one — the rest of `.officina/`
(session tasks, memory) stays local.

| field | meaning | enforced? |
|---|---|---|
| `objective` | what the run is for | prompt + digest |
| `scope.write_paths` | where it may write (`a/**` subtrees) | **yes** — `tool_call` gate |
| `scope.forbidden` | commands it must never run (`git push`, `sudo`, …) | **yes** — `tool_call` gate |
| `guardrails[]` | invariants, each with `pinned_by` (a named test) | prompt digest |
| `done_criteria[]` | what "done" means | the DONE claim is checked against it by you |
| `budget.max_minutes` | wall clock, `0` = unbounded | yes — stops the loop |
| `uncertainty.policy` | `proceed-and-record` \| `ask-and-wait` | see limits |
| `uncertainty.irreversible` | always `fail-closed` | fixed by the parser |
| `rollback.*` | `propose-and-confirm`, `paths` or `turn` | yes — no auto-revert |

`status` lifecycle: `draft → confirmed → running ↔ paused → done | abandoned`.

**Only you can confirm a draft** — `/eternal <draft path>` opens the same
dialog as `/eternal new` (Start now / leave as draft / discard); a dismissed
dialog arms nothing. And
**only you can declare `done`/`abandoned`**. The loop may start and pause. A
`PERPETUAL: DONE` claim ends the lap, not the run.

## What happens on a lap

1. The contract block is appended to the system prompt — byte-identical for the
   whole run, so the prompt prefix is patched once when the run arms.
2. The model works **one item**, then verifies it.
3. The worktree diff is recorded in the ledger automatically; `perpetual_log`
   adds the intent (`summary`, `because`, `paths`, `reversible`).
4. It ends with `PERPETUAL: DONE`, `PERPETUAL: BLOCKED: <why>`, or
   `PERPETUAL: YIELD`. No marker ⇒ the harness continues.

Bounds: identical activity for `OFFICINA_PERPETUAL_NO_PROGRESS_ROUNDS` laps
(3) ⇒ `YIELD` (stuck, not done); `budget.max_minutes` ⇒ stop; Esc pauses;
`/eternal off` stops; a model-call error stops (never a retry loop).

## Contradictions and rollback

Say something that contradicts a recorded decision:

```
no, keep the draft KV at f16          # topic match → proposes the decision
ROLLBACK: 7                           # exact decision number
```

You get a dialog with the paths, the snapshot ref, and what would be restored.
**Nothing is reverted without that answer.** A revert is refused when the paths
changed since the snapshot (that change may be your own edit), and every revert
is itself a ledger line.

Snapshots are opt-in (`TRIS_SNAPSHOT=1`); without them the ledger still records
what happened, but rollback degrades to "review the diff and fix it by hand" —
which it says out loud rather than pretending.

## Limits (stated, not hidden)

- **Scope is a net, not a sandbox.** Writes are path-checked and obvious shell
  writes/forbidden phrases are blocked; a determined obfuscated command can slip
  through. Irreversible work is *also* fail-closed at the question policy.
- **Uncertainty timeout.** The modal is the `question` tool (10 min, fail-open).
  The work order's `timeout_ms` is recorded and shown, but the harness does not
  yet own that timer — v1 relies on the ask tool's own timeout.
- **Intake is scripted.** v1 asks three fixed questions (scope, done, never-do).
  Model-proposed edge cases are the next iteration.
- **Tier-3 contradiction detection** (a model call to adjudicate an ambiguous
  correction) is not implemented; tier 1 (explicit) and tier 2 (negation +
  ledger overlap) are.
- One armed run per machine (`~/.vitriol/officina/perpetual.json`).

## Knobs

| variable | default | meaning |
|---|---|---|
| `OFFICINA_NO_PERPETUAL` | unset | disable the mode entirely |
| `OFFICINA_PERPETUAL_MAX_MINUTES` | `0` | wall-clock budget, 0 = unbounded |
| `OFFICINA_PERPETUAL_NO_PROGRESS_ROUNDS` | `3` | identical laps before YIELD |
| `OFFICINA_PERPETUAL_QUESTION_BUDGET` | `5` | intake questions, one round |

## Invariants

I1 parity (mode ≠ perpetual ⇒ zero sends/writes) · I2 stop only on operator
intent · I3 no-progress yields · I4 irreversible is fail-closed · I5 scope is
enforced at `tool_call` · I6 no revert without a dialog, dirty paths refused ·
I7 every worktree-changing lap has a ledger line · I8 one continuation per
settle · I9 the contract block is byte-stable · I10 a restarted process resumes
from the file · I11 only the operator finishes the work.
