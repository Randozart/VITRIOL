# Perpetual mode — research note (2026-12-02 08:11)

Status: RESEARCH only, no code touched. Owner question: *"a perpetual mode: give it a
task, it never stops until explicitly stopped; a modal when the agent is unsure; it
still keeps going, but if your feedback contradicts what it chose, it rolls the
change back. On start it discusses edge cases and guardrails with you, then produces
a work-order file that can also start other perpetual tasks. Should it be in the
system prompt?"*

## 0. Answers in one page

1. **System prompt: yes, but only the *stable contract*, and only via
   `systemPromptOptions.sections` — never by returning a rebuilt `systemPrompt`, and
   never by repeating the directive as a tail message every turn.** pi diffs prompt
   sections and appends a patch for *changed* sections only
   (`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:657`), so a
   section written once at arm time costs one patch, not one per turn. The existing
   `_shared/inject.ts` rule ("never rewrite the system prompt", issue #73,
   `_shared/inject.ts:1-30`) is about *per-turn churn*, not about stability, and
   officina currently violates its own rule in the other direction: the mode
   directive is re-sent as a tail message every single turn with no dedupe
   (`agent-mode/index.ts:154-166`), so GRIND accumulates one hidden ~1.5 KB block
   per turn. Both halves need fixing together.
2. **The work order must live on disk, not in the prompt.** It is the durable
   anchor: compaction drops tail messages, session restart drops everything, and a
   100-turn loop would otherwise carry the same 2 KB of contract 100 times. Prompt
   gets: path + ≤10 lines of contract. The agent reads the file.
3. **Everything the request needs already exists as primitives** — mode registry,
   continuation loop, clarifying-question dialogs, a real Rust-rendered question
   modal, per-turn git snapshots, worktree+KV rewind, task-state, verify gates, the
   composer band. Perpetual mode is ~80 % composition, ~20 % new policy (uncertainty
   protocol, decision ledger, contradiction→rollback).
4. **The one *unsafe* part is rollback**, because `snapshot_rewind` restores the whole
   worktree (`snapshot/index.ts:52-70`, `rewind/rewind.ts:14-44`) while a perpetual run
   needs "revert decision #7", not "revert reality to 03:14". Design therefore needs a
   decision ledger that maps decisions → snapshot ref → touched paths, and a
   path-scoped revert, with confirm-before-destructive always on.
5. **"Never stops" must mean "never stops *by itself*"**: ESC/abort, `/eternal off`, a
   no-progress detector, and a hard error-stop are all mandatory. An infinite loop
   that also survives operator intent is a bug, not a feature.
6. Precedent is strong and cheap to reuse: plan-mode already runs a
   *discuss → clarifying questions → plan → approve* pipeline
   (`plan-mode/index.ts:438-470`, `:783-820`), which is exactly the intake half of the
   request, and its approved plan file `.officina/approved-plan.md`
   (`plan-mode/index.ts:25`) is the work-order file's ancestor.

## 1. What the repo already has (reuse map)

| Need | Existing primitive | Where | Reuse verdict |
|---|---|---|---|
| A named mode with a per-turn directive | `DEFAULT_MODES` registry, `modes.json` overrides | `_shared/agent-mode.ts:38-151` | add one entry |
| A loop that actually continues | GRIND loop: `agent_settled` → one `sendUserMessage` | `grind/index.ts:162-260`, `grind/rules.ts` | clone to `perpetual/`, do not fork grind |
| Marker grammar + fail-closed decision | `parseMarker`, `decide`, Prometheus-style stop reasons | `grind/rules.ts:39-110`, `_shared/pipeline-rules.ts:15-42` | reuse grammar |
| Phase gate that a directive alone cannot enforce | `PLAN_CONFIRMED_MARKER` + `gateDecision` | `_shared/pipeline-rules.ts` | **currently dead code — see §2.1** |
| Clarifying questions in the UI | `ctx.ui.select` + `ui.input` escape ("Other") | `plan-mode/index.ts:438-470` | reuse verbatim |
| A modal that definitely renders in the Rust TUI | facts-file question: `question.json` → Rust panel → `question-response.json`, 10-min freshness | `ask/index.ts:36-140`, `tui/src/tui/question.rs:1-60` | reuse; it exists *because* RPC `ui.select` hung once (`ask/index.ts:1-20`) |
| Yes/no confirmation | `ctx.ui.confirm` (RPC-supported) | `rewind/index.ts:78`; `docs/rpc-extension-ui.md:48-63` | reuse for "roll back?" |
| Per-turn git snapshot, non-destructive | `refs/trismegistus/turns/<session>/<n>` via throwaway `GIT_INDEX_FILE` | `snapshot/snap.ts:30-60`, `snapshot/index.ts:52-70` | arm it for perpetual runs |
| Restore worktree + engine KV | `/rewind <turn>`, `vitriol_checkpoint` | `rewind/rewind.ts`, `rewind/index.ts:51-98` | reuse, add path-scoped variant |
| Task list as the work queue | `task-state` (`update_tasks` tool, `getTaskItems`) | `task-state/index.ts:65-95` | reuse |
| Verification before "done" | `detectGates`/`runVerify`, strict DONE | `grind/index.ts:100-130`, plan I-invariants | reuse |
| Ambient status without a chat turn | composer band (`setBandRow`) | `_shared/band.ts:107-146` | new row: `∞ 12 · 3 assumptions · 1 rollback` |
| Compaction without killing the loop | `compact-on-finish` + loop-mode allowance | `_shared/compact-on-finish.ts`; `grind/index.ts:160-170` | reuse |
| Mode chip in the TUI | `mode_chip` table + popup fallback list | `tui/src/tui/layout.rs:68`, `tui/src/tui/mode_popup.rs:36-60` | **must be updated in lockstep** |

Note the naming trap already recorded in memory: the Rust chip and popup carry their
own hard-coded tables "kept in lockstep with `_shared/agent-mode.ts`" (`mode_popup.rs:36`),
so a new mode that is only added in TS ships invisible.

## 2. Gaps and bugs this design must not inherit

### 2.1 The PIPELINE confirm gate is not wired
`_shared/pipeline-rules.ts` is imported by exactly one file: its own test. No runtime
consumer (`grep -rn "pipeline-rules" .pi --include=*.ts` → only
`pipeline-rules.test.ts:10`). PIPELINE's "HARD GATE between phases" is therefore prose
in a directive (`_shared/agent-mode.ts:124-151`) — the loop in `grind/index.ts` only
checks `mode === "grind" || mode === "pipeline"` for *continuation*, never for the gate.
A perpetual mode whose guardrails are prose will fail the same way. **Every gate in
this design needs a runtime consumer and a test that fails when the consumer is deleted.**

### 2.2 Directives accumulate every turn
`agent-mode/index.ts:154-166` returns `injectionResult(...)` unconditionally; there is no
`makeDedupe()` (`_shared/inject.ts:79-95`) even though skill-inject, knowledge-inject,
praetor and bash-title all use it. Tail messages persist in the conversation, so a
long GRIND run pays for its own directive N times. For a loop that can run for
*hours*, this is the difference between 24 turns and 300 turns of context budget.

### 2.3 GRIND's caps are the opposite of "perpetual"
`OFFICINA_GRIND_MAX_TURNS` default 24, hard 100; `OFFICINA_GRIND_MAX_MINUTES` default
120 (`grind/rules.ts:20-47`). A perpetual mode needs a different *shape* of bound:
no turn ceiling, but (a) no-progress detection, (b) optional wall-clock/€ budget with
`0 = unbounded`, (c) hard stop on model-call errors. Note that `decide()` already tracks
`flatRounds`/`lastSignature` for a no-progress guard — reuse it as the primary bound,
because it is the only bound that correlates with "the loop is wasting your GPU".

### 2.4 ESC currently means "stop the loop"
`grind/rules.ts` I3: abort never re-prompts (`grind/index.ts:13`). For perpetual, ESC
should *pause* (resumable state, loop disarmed, work order untouched) and only
`/eternal off` or ESC-ESC should *stop*. This is a deliberate divergence and must be
documented, or the first accidental ESC eats a 40-minute run.

### 2.5 Checkpoint/disk churn scales with turns
`snapshot` arms only under `TRIS_SNAPSHOT=1`; but `vitriol-checkpoint` writes a slot
state per turn, and the 2026-11-29 incident produced 161 GB of turn files from a
single long session (memory: "Checkpoint leak root cause #2"). A perpetual loop
multiplies turn count by ~10×. The plan must pin retention (`cache_max_gb`, janitor
sweep) *before* perpetual mode is enabled by default.

### 2.6 The single local slot
One engine slot, `parallel=1`: a perpetual loop that never yields will starve every
other session and keep the slot hot for hours. Needs a "yield between laps" policy
and an idle-awareness check (the router's park/lane machinery already models
contention).

## 3. The system-prompt question (evidence)

Three candidate surfaces, with what actually happens to the KV cache:

| Surface | Persistence | Cache cost | Compaction | Verdict |
|---|---|---|---|---|
| **A. Stable prompt section** (`systemPromptOptions.sections`, set once at arm time) | rebuilt each turn from a byte-identical value | one patch message at arm; zero per-turn churn — pi "diffs the resulting prompt sections against what the model already has and appends one system message patching only the changed sections" (`docs/extensions.md:657`) | survives | **use for the contract** |
| **B. Returned `systemPrompt`** (whole-prompt replacement) | per-turn rewrite | cache miss whenever it differs (`docs/extensions.md:657`) | survives | never |
| **C. Tail message** (`injectionResult`) | appended, persists | cheap *if deduped*; expensive *if repeated* | **dropped** | use for turn-varying guidance only |
| **D. File on disk** | exactly as durable as the repo | zero | survives trivially | **use for the work order body** |

Why the historical rule (`_shared/inject.ts:1-30`) is not a counter-argument: it exists
because four extensions *recomputed a different block every turn* and appended it to
the system prompt, churning 120 k tokens of prefix ("manueloverride caught it with
`cache-hunter`"). A section whose text is constant for the whole run does not churn.
Two honest caveats before relying on this:

- The section API is newer than the issue-#73 fix; confirm the installed pi version
  actually supports `systemPromptOptions.sections` in RPC mode and that a *removed*
  section does not replay the whole prompt (verify with `/metrics` cache counters and
  a two-turn experiment before shipping).
- Models that do not accept mid-conversation system messages get "the replayed prompt
  … a cache miss once per change" (`docs/extensions.md:657`) — i.e. one miss at arm
  time, still fine, but it must be *one*, which means the section must not embed a
  timestamp, counter, or task description that changes.

**Recommended split**

- **Stable section (once per armed run):** identity ("PERPETUAL"), authority
  ("in-scope work needs no permission"), the *stop grammar* (`PERPETUAL: DONE` /
  `PERPETUAL: BLOCKED` / `PERPETUAL: YIELD`), the uncertainty rule, the rollback rule,
  the work-order path, and the 6-line guardrail digest.
- **Tail message (only when it changes):** lap number, current task, last verify
  result, open assumptions — and deduped via `makeDedupe`.
- **On disk:** the full work order (objective, edge cases, invariants, scope,
  forbidden ops, done criteria, decision ledger). Re-read on resume, after compaction,
  and after any rollback.
- **Never:** the work-order body in any prompt surface; a per-turn rebuilt directive.

## 4. Prior art (verified in this pass)

- **Ralph loop** (ghuntley.com/ralph): `while :; do cat PROMPT.md | claude-code; done`
  — "deterministically bad in an undeterministic world". Directly relevant mechanics:
  *one item per loop* ("I need to repeat myself here"), *deterministically allocate the
  stack the same way every loop* (plan + specs re-read each lap), specs written out
  one-per-file **after** a long requirements conversation, and heavy use of subagents
  so the scheduler context stays small ("~170 k of context window"; advertised 200 k
  clips at ~147-152 k). Its tuning method is "signs" — adding one explicit prohibition
  each time a failure recurs. This is exactly the work-order-as-guardrails idea, with
  the file as the sign.
- **GitHub spec-kit**: `/speckit-constitution` (project principles, once) →
  `/speckit-specify` → `/speckit-plan` → `/speckit-tasks` → `/speckit-implement` →
  `/speckit-converge`, "one at a time, reviewing each result before continuing", repeat
  implement/converge until it reports `Converged`. Take: constitution = guardrails;
  converge = the loop's exit condition is *convergence*, not a turn count.
- **Kiro specs** (kiro.dev/docs/specs): three files — `requirements.md` (user stories +
  acceptance criteria), `design.md`, `tasks.md` (discrete trackable tasks) — three-phase
  workflow with approval between phases. Take: acceptance criteria are the work order's
  `done_criteria`; tasks.md maps onto `task-state`.
- **Claude Code**: `--permission-mode plan` / shift-tab plan mode — "reads files and
  proposes a plan but makes no edits until you approve" (docs.claude.com/en/docs/claude-code/common-workflows.md);
  structured `AskUserQuestion` for genuine forks; `PreToolUse` hooks / deny rules are
  the hard guardrail, not the prompt. Take: hard guardrails are *tool gates*, not prose.
- Unverified in this pass (network child failed): OpenHands/SWE-agent trajectory
  checkpointing and Devin-style escalation. Worth a second look at PLAN time, since
  per-decision revert is precisely where they have prior art.

## 5. Proposed design

### 5.1 Surface: one mode, one loop extension, one file type

- Mode id `perpetual`, label `PERPETUAL`, glyph `∞∞` (GRIND already owns `∞`) or `⟳`,
  colour distinct from violet (`_shared/agent-mode.ts:38-151`; also update
  `mode_popup.rs:36-60` and `layout.rs:68` in the same commit).
- Extension `perpetual/` = `rules.ts` (pure, mirrors `grind/rules.ts`) + `index.ts`
  (wiring) + tests. Do not bolt perpetual into grind: grind's caps, ESC semantics and
  DONE grammar are load-bearing for daily use.
- Knobs declared in `_shared/config.ts` `KNOBS` (the registry fails the build on
  undeclared `OFFICINA_*`): `OFFICINA_NO_PERPETUAL`, `OFFICINA_PERPETUAL_MAX_MINUTES`
  (0 = unbounded), `OFFICINA_PERPETUAL_QUESTION_BUDGET` (5), `OFFICINA_PERPETUAL_QUESTION_TIMEOUT_MS`
  (600000), `OFFICINA_PERPETUAL_NO_PROGRESS_ROUNDS` (3), `OFFICINA_PERPETUAL_YIELD_SECONDS`,
  `OFFICINA_PERPETUAL_LEDGER` (path override).

### 5.2 Phase 0 — the intake dialogue (before any code is touched)

Reuse the plan-mode question machinery rather than inventing a new one
(`plan-mode/index.ts:438-470`: options + "✎ Other (type my own answer)"). The model is
*asked* to propose, not to interrogate:

1. **Scope probe** (1 question): "Which of these is the real target — A/B/C/other?"
2. **Edge cases** (1-2): "I see these three edge cases: … Which of these do you want as
   a hard requirement, a soft preference, or explicitly out of scope?" (multi-line
   answer via `ui.input`).
3. **Guardrails** (1-2): "I will treat these as hard guardrails: no pushes, no config
   writes, no `sudo`, no deletions outside `path/`. Anything to add or remove?"
4. **Stop condition** (1): "What proves this is done — tests green, a diff I can read,
   a spec's acceptance criteria?"

Budgets: ≤ `question_budget` questions, each with a default answer, **one round only**.
Ralph's and spec-kit's shared lesson is that ambiguity is cheapest in prose — but a
perpetual loop that spends its first hour interviewing is worse than a GRIND run. The
dialogue ends by *writing the file*, never by starting work.

### 5.3 The work-order file (durable, parseable, reusable)

Location `.officina/work-orders/<id>.md` (branded dir already used by
`plan-mode/index.ts:25`), with YAML-ish front-matter so both the TS extension and the
Rust TUI can read it without a markdown parser in Rust:

```markdown
---
wo: 1
id: wo-2026-12-02-0840-perpetual-mode
objective: "Add a perpetual mode to officina with work orders and rollback"
status: draft            # draft|confirmed|running|paused|done|abandoned
created: 2026-12-02T08:40:00+01:00
scope:
  write_paths: ["officina/.pi/extensions/perpetual/**", "officina/tui/src/**"]
  read_paths:  ["officina/**", ".opencode/plans/**"]
  forbidden:   ["git push", "git commit --no-verify", "vitriol config load",
                "sudo", "rm -rf", "systemctl"]
done_criteria:
  - "cargo test + bun test green"
  - "PRAETOR clean on touched files"
  - "operator reads the final diff"
guardrails:
  - id: I1
    statement: "mode != perpetual ⇒ zero extra sends (parity)"
    pinned_by: "perpetual/rules.test.ts::parity"
  - id: I2
    statement: "no write outside scope.write_paths"
    pinned_by: "perpetual/scope.test.ts"
budget:
  max_minutes: 0          # 0 = unbounded
  max_cloud_eur: 0
uncertainty:
  policy: proceed-and-record       # or ask-and-wait
  timeout_ms: 600000
  irreversible: fail-closed        # config writes, pushes, deletions
rollback:
  policy: propose-and-confirm
  granularity: paths
---

## Edge cases considered
## Assumptions (recorded by the loop, append-only)
## Out of scope
## Run log
```

Six properties this file must have, each with a reason:

1. **Machine-readable guardrails** → the loop *enforces* scope on `tool_call`
   (`write|edit|bash|multi_edit` path/program match), like the plan-mode md gate
   (`agent-mode/index.ts:268-284`). Prose guardrails are what got PIPELINE into §2.1.
2. **Stable `id`** → the decision ledger, snapshots and logs key off it; copying a file
   to start a new task must mint a new id (or the ledger collides).
3. **Acceptance criteria, not "done"** → Kiro's tasks.md lesson; `decide()` keeps
   requiring green gates (`grind/index.ts:100-130`).
4. **No secrets, ever** → work orders are committed and shared; forbid tokens, keys and
   personal paths. (Repo rule: anything under `officina/` ships publicly.)
5. **Human-only `status` transitions except `draft→confirmed`**, which requires an
   explicit modal answer. A loop must never be able to flip its own `status: done`.
6. **Idempotent resume** → `status: running` + a fresh process = resume the loop, re-read
   the file, print "resumed wo #… at lap N" and continue. That is what makes `--wo <file>`
   a usable entry point for *other* tasks (the request's second ask).

### 5.4 The loop

Trigger: `agent_settled` (the documented "nothing will run automatically" point,
`docs/extensions.md:660-700`), one `sendUserMessage` per settle, exactly as
`grind/index.ts:162-260` does — plus the `agent_before_settle` alternative
(`docs/extensions.md:672-690`) if we want the continuation to be part of the same
settle cycle rather than a fresh turn (worth a 20-line experiment; it avoids one
scheduler round-trip per lap).

Per-lap continuation prompt, bounded to ~6 lines: lap number, current task, last verify
result, unresolved assumptions, and the **one** next action. Ralph's "one item per loop"
is the strongest empirical rule in the prior art; multi-item laps are how the context
gets polluted.

Bounds, in priority order:

- **no-progress**: identical `activitySignature` for `NO_PROGRESS_ROUNDS` laps → `YIELD`
  (not DONE: honest about being stuck).
- **error stop**: `stopReason === "error"` never re-prompts (`grind/index.ts:148-158`;
  live incident: the loop hammered a dead router every 14 s).
- **budget**: wall-clock/€ if set.
- **operator**: ESC = pause, `/eternal off` = stop, `/eternal <wo>` = start.
- **yield**: between laps, if another session holds the engine slot, wait (single-slot
  reality; the router already models contention).

Compaction: allowed mid-run; after any compaction the loop re-injects the *contract
digest + work-order path* once (not the body) — this is the concrete reason the file is
on disk.

### 5.5 Uncertainty protocol ("modal when unsure")

The agent is told a tri-state rule, not "ask when unsure" (which produces either
endless questions or none):

- **Reversible + in scope** → decide, record the assumption in the ledger, continue.
- **Irreversible** (config writes, pushes, deletions, spending, anything outside
  `write_paths`) → stop and ask. Fail-closed.
- **Ambiguous but reversible and expensive to redo** (>N files or >X minutes of work) →
  ask, with a timer.

Modal: reuse `ask` (facts-file question → Rust panel, `ask/index.ts:36-140`), because it
is the only path proven to render in RPC mode (`ask/index.ts:1-20`), with options
`[Proceed with A (recommended), Do B instead, Stop here, ✎ something else]`.

Timeout is the subtle part. On timeout: **reversible ⇒ take the recommended option and
record "operator did not answer; assumed X"** — this is what "it will still try to keep
going" means, and it keeps the loop alive when the operator has walked away.
**Irreversible ⇒ do not act**; park the run (`status: paused`, reason recorded) because
a wrong irreversible action is not recoverable by rollback.

### 5.6 Contradiction → rollback

Detect in three tiers, cheapest first (the loop must not spend a model call per turn
just to watch for disagreement):

1. **Explicit operator marker** — `ROLLBACK: <seq|topic>` or "undo that" → exact ledger
   entry, no inference. Document it in the mode directive so the operator can be precise.
2. **Deterministic heuristic** — negation cue ("no", "don't", "actually", "revert",
   "not that", "instead") + topical overlap with a ledger `summary` from the last K
   laps → *propose* a rollback, never execute.
3. **Model self-report, gated** — only when tier 2 is ambiguous and a decision was
   recorded since the operator's last message: one cheap structured call ("does the
   message contradict decision #n? ANSWER: n | none") — the same pattern the repo already
   uses for structured lanes (`_shared/structured-output.ts`).

Then a modal, using `ctx.ui.confirm`/`select` (RPC-supported,
`docs/rpc-extension-ui.md:48-63`; precedent `rewind/index.ts:78`):

```
Contradiction with decision #7 (lap 23)
  chose:      "q4_0 KV for the draft model"
  touched:    engine/common/.../llama-kv-cache.cpp, 1 more
  snapshot:   refs/trismegistus/turns/<stem>/23
  your words: "no, keep the draft KV at f16"
[A] Revert decision #7 only (2 paths from snapshot 23)
[B] Revert everything after lap 20 (5 decisions, 11 paths)
[C] Keep the code, record the correction, continue
[D] Stop the run
```

Revert mechanics, in order of safety:

1. **Path-scoped**: `git checkout <ref> -- <paths recorded for that decision>` — only
   files this decision touched. Safe against unrelated operator edits *if* we check that
   those paths have not been modified since (`git diff <ref> -- <paths>` empty ⇒ clean
   revert; otherwise show the conflict and offer [C]).
2. **Turn-scoped**: full worktree restore from a ref (`snapshot/index.ts`,
   `rewind/rewind.ts:14-44`) — only when the operator explicitly chooses "everything
   after lap N".
3. **KV/session**: `vitriol_checkpoint restore` is *advisory* here — the conversation may
   not match the rewound files, and the repo already warns about that
   (`rewind/index.ts:97`). Never pair them automatically.

Non-negotiables: never auto-revert (destructive, and the operator's own edits may be in
the same paths); always append a `contradiction` record to the ledger (so the same
assumption is not re-made next lap); after a revert, re-run the work order's gates
before continuing.

### 5.7 Decision ledger (the missing data structure)

`.officina/work-orders/<id>.decisions.jsonl`, append-only, one line per autonomous
decision:

```json
{"seq":7,"ts":"2026-12-02T09:14:03+01:00","lap":23,"turn":61,
 "snapshot":"refs/trismegistus/turns/abc/61",
 "kind":"choice","summary":"draft KV q4_0 to fit the 200K window",
 "paths":["engine/common/llama-kv-cache.cpp"],
 "reversible":true,"because":"window fit dominated in the plan",
 "operator":"unasked|answered:A|timeout-assumed:A"}
```

This is simultaneously the audit trail, the contradiction-matching corpus, the rollback
index, and the resume briefing. `snapshot` is only present when `TRIS_SNAPSHOT=1`; when
it is absent the ledger must say so and rollback degrades to "show me the diff, I'll fix
it by hand" (honest degradation, same philosophy as `rewind`).

### 5.8 TUI surface

- chip: `⟳ PERPETUAL` in the mode colour (`layout.rs:68`, `mode_popup.rs:36`);
- band row: `⟳ lap 23 · 0 open · 2 assumptions · last verify ✓ 12 m ago`
  (`_shared/band.ts:107-146` — the single composer-strip registry; a status row, not a
  suggestion);
- work-order panel: `/wo` lists `.officina/work-orders/*`, shows status/objective/lap,
  and writes a **new** run file from an existing order (the request's "can also be used
  to initiate other perpetual tasks"): copy, re-mint `id`, reset `status: draft`;
- the two new modals ride the existing question/confirm paths, so no RPC protocol change
  is required.

## 6. Invariants (draft, for the plan to pin)

- **I1 parity** — mode ≠ perpetual ⇒ zero extra sends, zero file writes, zero modals.
- **I2 explicit stop only** — no path reaches "stopped" without operator intent, and no
  path reaches "still running" after operator intent (ESC pauses, `/eternal off` stops).
- **I3 no-progress** — identical activity signature for N laps ⇒ `YIELD`, never a silent
  spin.
- **I4 irreversible fail-closed** — an unanswered modal never authorises a config write,
  push, deletion or spend.
- **I5 scope is enforced, not described** — a write/edit/bash outside
  `scope.write_paths`/`forbidden` is blocked by a `tool_call` gate, not by a prompt line.
- **I6 rollback is confirmed** — no code path reverts files without a modal answer; a
  revert of paths modified since the snapshot is refused.
- **I7 ledger completeness** — every autonomous choice that changes the worktree has a
  ledger line with paths; a lap that writes without a line is a bug (assert in tests).
- **I8 single continuation** — at most one auto-prompt per settle; TUI auto-continue
  suppressed while armed (pin like grind I5).
- **I9 cache-safe** — the contract section is byte-stable for the run; no timestamp,
  counter or task text inside it; tail injections are deduped.
- **I10 resume** — a fresh process with `status: running` resumes from the file, not from
  conversation memory.
- **I11 status authority** — only the operator can move `running → done|abandoned`.
- **I12 typed knobs** — every new knob is declared in `_shared/config.ts` (the registry
  gate fails otherwise).

## 7. Failure modes and mitigations

| Failure | Why it happens | Mitigation |
|---|---|---|
| Infinite thrash on one bug | no-progress invisible to the model | signature-based `YIELD`; ledger shows repeats |
| "DONE" without verification | model optimism | strict DONE (task list empty + gates green), one reminder then accept |
| Context rot / 200 K wall | directive re-sent each turn; no compaction | dedupe + stable section + file anchor + compaction re-inject |
| Rollback clobbers operator edits | whole-worktree restore | path-scoped revert + dirty-path refusal + modal |
| Modal never answered | operator away / RPC hiccup | 10-min timeout, reversible ⇒ proceed-and-record, irreversible ⇒ pause |
| Irreversible action taken on a guess | timeout treated as consent | irreversible class is fail-closed; explicit allow-list |
| Run burns cloud budget overnight | unbounded by design | `max_cloud_eur`, router lane caps, `OFFICINA_PERPETUAL_MAX_MINUTES` |
| Disk fills with turn checkpoints | per-turn slot writes × 100s of laps | retention pinned before enabling; janitor backstop |
| Engine slot starved for other sessions | single slot, `parallel=1` | yield-between-laps; idle-aware admission |
| Prompt injection from repo content | agent reads untrusted files | work order is the only instruction source; file content framed as data; forbidden ops gated |
| Gate exists but is dead code | precedent: §2.1 | every gate ships with a runtime consumer + a test that fails if it is removed |
| Mode invisible in the TUI | 3 hard-coded mode tables | add mode in TS + `mode_popup.rs` + `layout.rs` in one commit; test the popup |

## 8. Decisions for the owner (needed before PLAN)

1. **Where does "stop" live?** `/eternal off` only, or ESC-pause + `/eternal off`?
   (Recommend ESC = pause, double-ESC = stop.)
2. **Rollback default**: propose-and-confirm always (recommended), or auto-revert when
   the revert is provably confined to untouched paths?
3. **Work-order sharing**: per-repo `.officina/work-orders/` (committed, reviewable) or
   `~/.vitriol/officina/work-orders/` (private)? Committed files can leak target paths
   and client names; private files cannot be reviewed in a PR.
4. **Uncertainty policy default**: `proceed-and-record` (keeps going, as requested) or
   `ask-and-wait` for the first hour, then `proceed-and-record`.
5. **Does perpetual subsume PIPELINE?** PIPELINE already promises research→confirm→plan→
   grind. Either perpetual eats it (one mode, one gate) or they stay separate and the
   PIPELINE gate finally gets wired (§2.1). Recommend: wire PIPELINE's gate first (small,
   independent, high value), then build PERPETUAL as "PIPELINE × loop × ledger".
6. **Contract in system prompt — go/no-go on the experiment**: if the installed pi
   version's section diffing behaves as documented, use it; otherwise fall back to a
   single tail injection at arm time + dedupe (still cache-safe, slightly weaker
   persistence).

## 9. Side finding — the `dispatch` tool is broken (observed today, not investigated)

Three parallel children were dispatched from this session:

- `web-loops` returned a report but stated it had **no websearch/webfetch tools** — so
  the deployment does not actually give children the browsing tools the tool's own
  schema promises;
- `pi-api` exited **143 (SIGTERM)** with no report;
- `modes-local` returned nothing at all.

Signal 143 = the child was terminated, not that it failed to answer — consistent with a
harness-level timeout/kill rather than a model error. Two concrete next probes: (a) run
`dispatch` with a trivially small task and check whether children have network and
whether one child alone survives; (b) look for a child timeout in the pi/extension layer
that owns `dispatch` (it is not in `officina/.pi/extensions` — no source found for it in
this repo, so it is harness-side). Until then: no dispatch, as instructed.

## 10. Sources

Local (all read in this session):
`officina/.pi/extensions/_shared/agent-mode.ts:38-151`,
`officina/.pi/extensions/agent-mode/index.ts:154-166,268-284`,
`officina/.pi/extensions/_shared/inject.ts:1-95`,
`officina/.pi/extensions/_shared/pipeline-rules.ts:15-42`,
`officina/.pi/extensions/grind/index.ts:1-30,148-260`,
`officina/.pi/extensions/grind/rules.ts:20-110`,
`officina/.pi/extensions/plan-mode/index.ts:25,438-470,590-660,735-820`,
`officina/.pi/extensions/ask/index.ts:1-140`,
`officina/.pi/extensions/snapshot/snap.ts:30-60`, `snapshot/index.ts:52-70`,
`officina/.pi/extensions/rewind/rewind.ts:14-44`, `rewind/index.ts:51-98`,
`officina/.pi/extensions/_shared/band.ts:107-146`,
`officina/.pi/extensions/_shared/config.ts:1-60`,
`officina/tui/src/tui/question.rs:1-60`, `mode_popup.rs:36-60`, `layout.rs:68`,
`officina/node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:615-700,827-844`,
`docs/rpc-extension-ui.md:7-25,31-63`,
`.opencode/plans/grind-mode-2026-11-14.md` (GRIND invariants I1-I6).

Web (fetched this session):
- https://ghuntley.com/ralph/
- https://github.com/github/spec-kit (README, raw main)
- https://kiro.dev/docs/specs/
- https://docs.claude.com/en/docs/claude-code/common-workflows.md
- https://code.claude.com/docs/en/permission-modes (linked from the page above)
