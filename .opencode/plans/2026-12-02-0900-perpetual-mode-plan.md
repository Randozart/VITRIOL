# PERPETUAL mode + dispatch repair — implementation plan (2026-12-02 09:00)

Follows `.opencode/plans/2026-12-02-0811-perpetual-mode-research.md` (evidence,
prior art, failure modes). This is the PLAN phase output; it is not started
until the owner confirms (PIPELINE confirm gate).

## 1. Scope of v1

Ships:

1. **Dispatch repair** (independent, first — it is the tool we use for every
   piece of research below it).
2. **Injection hygiene**: dedupe mode directives, re-inject after compaction.
3. **PIPELINE gate wiring**: `pipeline-rules.ts` gains its runtime consumer.
4. **PERPETUAL mode**: work-order file, intake dialogue, loop, uncertainty
   modal, decision ledger, path-scoped rollback, TUI chip + band row.

Deliberately **not** in v1 (recorded so it is not lost): cloud-€ budget
enforcement, multi-session claims on the same work order, automatic pairing of
KV restore with code revert, a `/wo` editor in the TUI (v1 is list + start).

## 2. Dispatch repair — confirmed defects, evidence first

### S0 status: DONE (2026-12-02)

| Defect | Fix | Proof |
|---|---|---|
| D1 unresolvable model | `subagent/model.ts` (pure): engine/built-in passthrough, virtual → engine, else fail loudly; `resolveEngineModel` probes `/v1/models` (60 s cache) via the new `_shared/engine-endpoint.ts` | live: parent `officina/lapis` and `caduceus/x` now produce `SUBCODER-OK` / `SUBCODER-OK-2` with `stopReason: "stop"` |
| D2 error as empty success | `spawn.childFailed()` + `index.failureText()`; `buildContent`/`renderResult`/`isError` all use it | `subagent/report.test.ts` (4 cases) |
| D3 bare `exited 143` | abort sets `"aborted (tool call cancelled)"` + a stderr note; dispatch passes a 10 min `timeoutMs` with one retry | `spawn.test.ts`, `index.ts` (`SINGLE_TIMEOUT_MS`) |
| D4 browser that isn't there | `capabilityNote()` appends the child's real tool gaps + the curl fallback | `spawn.test.ts` (4 cases) |

Boundary: the engine-URL knowledge moved to `_shared/engine-endpoint.ts` and the
provider now re-exports `modelsUrlFor`, so `subagent` imports no other extension
(the gate's rule: extensions → `_shared` only). `OFFICINA_SUBCODER_MODEL` is
declared in `_shared/config.ts`.

**D4b — CLOSED 2026-12-02** (`webfetch`): research children could not browse at
all (no webfetch/websearch registered, `bash` deliberately excluded). Rather
than widen the bash surface, the harness now SHIPS the tool it had been
advertising: `officina/.pi/extensions/net-fetch/` registers a first-party
`webfetch` (GET only, http(s) only, 3 re-validated redirects, 20 s, 1 MB cap,
HTML→text, SSRF policy incl. a DNS-answer check). Children load it via
`spawn.ts`; `OFFICINA_NO_NET=1` kills it everywhere.

Proved end to end: a sub-coder with `allowedTools=read,grep,glob,find,ls,webfetch`
fetched `https://example.com/` and reported its `h1` ("Example Domain") plus a
real sentence and the exact URL. See `officina/docs/webfetch.md`.

### D1. Children inherit an unresolvable model and 401 (root cause of "empty report")

`subagent/spawn.ts:298-302` passes `--model <parent model id>`. The child loads
**only** `llama-cpp-provider` and `tool-gating` (`spawn.ts:296-300`), so a
virtual/officina-routed id (`officina/lapis`, `caduceus/...`) has no resolver in
the child. With no `--model`, the child falls back to pi's settings default
(`~/.pi/agent/settings.json`: `defaultProvider: officina`, `defaultModel:
lapis`) — equally unresolvable. Captured verbatim in a direct child probe:

```
exit=0
assistant | stopReason: error | err: 401: {"message":"Wrong API Key",
  "type":"invalid_request_error","param":"api_key","code":"wrong_api_key"}
```

`tests/subagent/spawn.test.ts` does not catch this: it asserts the argv, not the
model's resolvability.

### D2. A failed child is reported as a successful empty report (why one of three vanished)

`runSubCoderOnce` returns `exitCode 0` for that run (pi `-p` exits 0 on a model
error), and both `buildContent` (`subagent/index.ts:38-40`) and `renderResult`
(`:178`) branch on `exitCode !== 0` only. `result.stopReason`/`errorMessage` are
captured (`spawn.ts:372-380`) and then ignored. Symptom seen live:
`### modes-local` with no body, counted as a success.

### D3. `exited 143` is an unexplained SIGTERM

`kill()` on the tool's `AbortSignal` (`spawn.ts:412-416`) sends SIGTERM and sets
**no** `errorMessage`, so `spawn.ts:437-439` falls back to `exited 143`
(128+SIGTERM). Nothing in the repo aborts dispatch (hang-watchdog "never
aborts", `longjob` wraps bash only); the abort came from the tool-call signal.
Hypothesis to confirm in S0: the harness aborts long tool calls. Independent of
the cause, the result must say *why* it died, and the tool must pass a
`timeoutMs` (currently unset — `subagent/index.ts:120-135` sets neither timeout
nor retry, so a wedged child blocks the whole call forever).

### D4. `webfetch`/`websearch` do not exist in this installation

No extension registers them (`grep` across `.pi/extensions`), and pi's docs do
not define them; only `--tools "+grep,+find,+ls"` is added
(`spawn.ts:296`). Three extensions nevertheless instruct models to use them
(`deep-research/pipeline.ts:31`, `skill-inject/index.ts:71-72`,
`_shared/agent-mode.ts:114`). A child that is told to browse and has no browser
improvises — which is exactly what happened in the first dispatch call (the
child wrote "no websearch/webfetch tools are available").

Plan:

| Fix | File | Test |
|---|---|---|
| Resolve the child model to a *concrete* provider/id; fall back to the local llama.cpp model; if unresolvable, fail loudly before spawning | `subagent/spawn.ts` (`buildChildEnv`/argv), `subagent/model.ts` (new pure fn) | `subagent/model.test.ts` |
| Treat `stopReason === "error"` and an empty report as failures, surfacing `errorMessage` | `subagent/index.ts::buildContent`, `spawn.ts::runSubCoderOnce` | `subagent/index.test.ts` (new cases) |
| Name the abort: `errorMessage = "aborted (tool call cancelled)"`; default `timeoutMs` (10 min) + `retryOnTimeout: true`; log `signal.aborted` | `spawn.ts`, `index.ts` | `subagent/spawn.test.ts` extension |
| Capability discovery: pass the web tools only when they are registered (probe the child session's tool list), and put one line in the child task saying what is unavailable | `spawn.ts` (`availableTools()`), `deep-research/pipeline.ts` text | `subagent/capabilities.test.ts` |
| Clarify the three over-promising prompts | `deep-research/pipeline.ts:31`, `_shared/agent-mode.ts:114` | text assertions in existing tests |

Verification: `cd officina && npx vitest --run extensions/subagent extensions/deep-research`, then one real single-task dispatch in a session whose model is local, asserting a non-empty report.

## 3. Injection hygiene (bug found during research)

`agent-mode/index.ts:154-166` re-sends the mode directive as a tail message on
**every** turn with no dedupe, while `_shared/inject.ts:79-95` provides
`makeDedupe()` for exactly this. On a 100-lap run that is ~150 KB of duplicated
contract.

- apply `makeDedupe()` in `agent-mode/index.ts`;
- reset the dedupe after compaction (`compact-on-finish` stamp or
  `context` event): the block must be re-injected once after the history is
  rewritten, or the loop loses its contract;
- same audit for `plan-mode/index.ts:739` (already one-shot, fine).

Test: `agent-mode/injection.test.ts` — two consecutive turns produce one
injection; a compaction event produces exactly one re-injection.

## 4. PIPELINE gate wiring (dead code today)

`_shared/pipeline-rules.ts` has one consumer: its own test. Wire it in
`grind/index.ts` where the loop admits `mode === "pipeline"`:

- before continuing in pipeline mode, `gateDecision(lastAssistantText)` must
  return `proceed`; otherwise the loop stops with a `note` telling the operator
  to confirm, and the gate is retried only on a new operator turn;
- `remindersSent` capped at 2 (the module already reserves it).

Test: `_shared/pipeline-rules.test.ts` stays; add `grind/gate-wiring.test.ts` —
pipeline + unresolved gate ⇒ no continuation; marker line present ⇒ continues;
inline mention of the marker in prose ⇒ still blocked (already pinned).

## 5. PERPETUAL mode

### 5.1 Files

```
officina/.pi/extensions/perpetual/
  workorder.ts        pure: parse/serialise the work order + validity rules
  rules.ts            pure: loop decision (continue/yield/pause/stop), markers,
                      no-progress signature, uncertainty policy, contradiction tiers
  ledger.ts           pure: append/read decisions.jsonl, match by seq/topic
  rollback.ts         pure: plan a revert (paths, ref, dirty-path refusal)
  scope.ts            pure: write/edit/bash path + forbidden-op gate
  index.ts            wiring: intake dialogue, loop, modals, tools, commands
  workorder.test.ts   rules.test.ts   ledger.test.ts
  rollback.test.ts    scope.test.ts   index.test.ts
```

Plus: `_shared/agent-mode.ts` (mode entry), `_shared/config.ts` (knobs),
`tui/src/tui/layout.rs` (`mode_chip`), `tui/src/tui/mode_popup.rs` (fallback
list), `officina/docs/` (operator doc).

### 5.2 Mode entry

```
name: perpetual, label: PERPETUAL, glyph: ⟳, color: "#c05a7a" (distinct from GRIND violet)
hint: "work order · runs until stopped · ⟳ pause · /eternal off"
directive: 6 lines max — see §5.7 (stable contract lives in the prompt section)
enterDirective: announces the armed loop once
```

### 5.3 Work order (`workorder.ts`)

Front-matter keys exactly as in the research note §5.3 (`wo`, `id`, `objective`,
`status`, `scope.write_paths|read_paths|forbidden`, `done_criteria`,
`guardrails[{id,statement,pinned_by}]`, `budget`, `uncertainty`, `rollback`).
Validation rules (each a failing test): unknown key ⇒ error; missing
`objective`/`done_criteria` ⇒ error; `status` outside the enum ⇒ error; `id`
not unique in the directory ⇒ error; `write_paths` must be relative and inside
the repo; `forbidden` may not be empty.

`status` transitions: operator-only except `draft→confirmed` (modal) and
`running↔paused` (loop, recorded).

Commands: `/eternal <wo|new>` (start/resume), `/eternal off` (stop),
`/eternal off` while paused = abandon, `/wo` (list: id, status, objective, lap).

### 5.4 Intake (before any work)

`plan-mode`-style `ui.select` + `ui.input` with a hard budget
(`OFFICINA_PERPETUAL_QUESTION_BUDGET`, default 5) and one round:

1. scope probe, 2. edge cases (as requirements/soft/out-of-scope), 3. guardrails
(hard-fail list), 4. stop condition, 5. uncertainty policy for this run.
Then write `status: draft` and open a confirm modal:
`[Start now] [Edit the file first] [Discard]`. Only `Start now` sets
`status: confirmed` and arms the loop. **The loop never starts on a draft.**

### 5.5 Loop (`rules.ts` + `index.ts`)

- trigger `agent_settled` (one `sendUserMessage` per settle), same shape as
  `grind/index.ts:162-260`; continuation prompt ≤ 6 lines;
- markers: `PERPETUAL: DONE` (operator may still reject),
  `PERPETUAL: BLOCKED: <why>`, `PERPETUAL: YIELD` (stuck, resumed on next
  operator turn);
- bounds: `NO_PROGRESS_ROUNDS` (3) identical signatures ⇒ YIELD;
  `budget.max_minutes` (0 = unbounded); error stop; operator pause/stop;
  yield-between-laps when another session holds the engine slot;
- snapshot per turn is armed for the run (`TRIS_SNAPSHOT=1` in the child env of
  this session — set by the extension's own note; never silently for other
  modes);
- after compaction: re-inject contract digest + work-order path once.

### 5.6 Uncertainty + contradiction + rollback

Uncertainty (`rules.ts::uncertaintyPolicy`): reversible+in-scope ⇒ decide and
record; irreversible (`forbidden` match, or `scope.write_paths` miss, or a
listed class: push, config write, delete, spend) ⇒ fail-closed, always ask.
Modal = `ask` facts-file question (proven in RPC, `ask/index.ts:36-140`), timeout
`OFFICINA_PERPETUAL_QUESTION_TIMEOUT_MS` (600000); timeout ⇒ reversible: take
the recommended option and record `operator: "timeout-assumed"`; irreversible:
pause the run.

Contradiction: tier 1 explicit `ROLLBACK: <seq|topic>`; tier 2 negation +
ledger-topic overlap ⇒ propose; tier 3 one gated structured call when ambiguous.
Then `ctx.ui.select` with the four options in the research note §5.6.

Rollback (`rollback.ts`): path-scoped `git checkout <ref> -- <paths>`, refused
when `git diff <ref> -- <paths>` is non-empty; turn-scoped restore only on an
explicit "everything after lap N"; ledger append on both outcomes; re-run gates
after a revert. Never automatic.

### 5.7 Prompt surfaces (the answer to "should it be in the system prompt")

**Probe result, pi 1.5.0 (S0, run 2026-12-02).** A throwaway extension logged
`before_agent_start` on a headless run:

```
optionKeys: customPrompt, forceSystemPrompt, selectedTools, hiddenTools,
toolSnippets, toolGuidelines, promptGuidelines, appendSystemPrompt,
sections, cwd, contextFiles, skills
sections:   object, EMPTY (no keys)   ← the documented "sections" is not
                                        populated on this build
appendSystemPrompt: string, default "" ← the working lever
chains within a turn: YES (a later handler sees an earlier handler's append)
pi.getAllTools(): present (10 tools) — absent from the 1.5.0 type defs
```

So on this build the stable-prompt surface is **`appendSystemPrompt`**, not
`systemPromptOptions.sections`: it is a plain string, the mutation chains inside
the turn (verified: the next handler saw the marker), and pi's documented diff
(`docs/extensions.md:657`) means an unchanged string produces no patch. `sections`
stays in the design as the forward-compatible path if a later pi fills it.

- `before_agent_start` adds a **stable section** via
  `event.systemPromptOptions.appendSystemPrompt` **only while a run is armed**,
  with byte-identical text for the whole run (no timestamps, no counters, no
  task text): identity, authority, stop grammar, uncertainty rule, rollback rule,
  work-order path, guardrail digest ≤ 6 lines. On disarm it is removed (one
  patch).
- **S0 experiment (done, see above)**: the 2-turn `/metrics` cache experiment is
  replaced by the cheaper, decisive API probe — it showed `sections` empty and
  `appendSystemPrompt` live. The remaining cache check (arm = one prefix patch,
  next turn = zero churn) rides the S4 stage gate, where a run is observable.
- Turn-varying guidance (lap, task, last verify, open assumptions) rides the
  deduped tail message.

### 5.8 Scope gate (`scope.ts` + `index.ts`)

`tool_call` gate: `write|edit|multi_edit` path must be inside
`scope.write_paths`; `bash` first token/segment must not match `forbidden`
(push, `--no-verify`, `config load`, `sudo`, `rm -rf`, `systemctl`) and must not
escape `write_paths` via obvious writes (`>`, `tee`, `dd`, `mv`, `cp` into the
tree). Deeper shell parsing is explicitly out of scope — the gate is
belt-and-braces, the same honesty as `agent-mode/index.ts:16-18`.

### 5.9 TUI

- `layout.rs:68` `mode_chip` + `mode_popup.rs:36-60` fallback list: one entry
  each, in the same commit as the mode (the two hard-coded tables drift
  otherwise).
- Band row via `_shared/band.ts:107`: `⟳ lap 23 · 0 open · 2 assumptions · verify ✓`.
- `question.rs` needs no change (reused for the uncertainty modal).
- Rust tests: chip mapping test next to the existing `mode_chip("GRIND")` test
  (`layout.rs:4635`); popup fallback lockstep test.

## 6. Invariants → pinning test

| # | Property | Pinned by |
|---|---|---|
| I1 | mode ≠ perpetual ⇒ no sends, no writes, no modals | `perpetual/index.test.ts::parity` |
| I2 | stop only on operator intent; no run after it | `rules.test.ts::operatorStop` |
| I3 | identical signature × 3 ⇒ YIELD, never silent spin | `rules.test.ts::noProgress` |
| I4 | unanswered modal never authorises an irreversible act | `rules.test.ts::irreversibleFailClosed` |
| I5 | writes/commands outside scope are blocked at `tool_call` | `scope.test.ts::gate` |
| I6 | no revert without a modal answer; dirty paths refused | `rollback.test.ts::refuseDirty` |
| I7 | every worktree-changing choice has a ledger line | `ledger.test.ts::completeness` |
| I8 | one continuation per settle; TUI auto-continue suppressed | `index.test.ts::singleContinuation` |
| I9 | contract section byte-stable per run; tail deduped | `agent-mode/injection.test.ts` + `perpetual/index.test.ts::stableSection` |
| I10 | fresh process with `status: running` resumes from file | `workorder.test.ts::resume` |
| I11 | only the operator moves `running → done|abandoned` | `rules.test.ts::statusAuthority` |
| I12 | every new knob declared in `_shared/config.ts` | existing `config.test.ts` |
| D1 | child model resolves or the spawn fails loudly | `subagent/model.test.ts` |
| D2 | `stopReason: error` / empty report ⇒ failure, message surfaced | `subagent/index.test.ts::errorNotSuccess` |
| D3 | aborted child says so; unset timeout cannot wedge the call | `subagent/spawn.test.ts::abortReason` |
| D4 | prompts never claim a tool the child does not have | `subagent/capabilities.test.ts` |
| G1 | pipeline cannot continue past research without the marker | `grind/gate-wiring.test.ts` |

## 7. Stages (each one commit, each verified before the next)

| Stage | Work | Gate |
|---|---|---|
| **S0** | dispatch D1-D4 (incl. the 2-turn system-prompt section probe, which decides §5.7) | vitest subagent/deep-research; one live single dispatch with a non-empty report |
| **S1** | injection dedupe + post-compaction re-inject | vitest agent-mode; manual 2-turn check |
| **S2** | PIPELINE gate wiring | vitest grind + pipeline-rules |
| **S3** | `workorder.ts`, `rules.ts`, `ledger.ts`, `rollback.ts`, `scope.ts` + tests (pure, no wiring) | vitest perpetual (pure only) |
| **S4** | `perpetual/index.ts` wiring: intake, loop, modals, commands, ledger writes | vitest perpetual + a scripted end-to-end on a throwaway work order |
| **S5** | TUI: chip, popup, band row, `/wo` list; rebuild + **install** (`cp target/release/officina ~/.local/bin/officina`) | `cargo test` + visible chip in the running TUI |
| **S6** | docs (`officina/docs/perpetual.md`), anchored-summary entry, memory line | docs review |

`cargo fmt --check` / `tsc --noEmit` / `vitest --run extensions scripts` are
gates on every stage that touches their language.

## 8. Decisions needed at the confirm gate (defaults in **bold**)

1. Stop semantics: **ESC = pause, `/eternal off` = stop**, double-ESC = stop.
2. Rollback: **always propose + confirm** (no auto-revert).
3. Work orders live **in-repo** at `.officina/work-orders/` (reviewable;
   alternative: `~/.vitriol/officina/work-orders/`).
4. Uncertainty default: **proceed-and-record for reversible, fail-closed for
   irreversible**.
5. PERPETUAL vs PIPELINE: **keep both**; S2 wires PIPELINE's gate, PERPETUAL
   reuses the same marker machinery.
6. System prompt: **run the S0 2-turn probe first**, then use the stable section
   if pi behaves as documented, else the tail fallback.

## 9. Risks / rollback

- A perpetual loop on one engine slot can starve other sessions ⇒ yield
  between laps + no-progress YIELD; the run is always pausable.
- Long runs multiply per-turn checkpoint files (161 GB incident,
  2026-11-29) ⇒ verify `cache_max_gb` + janitor before enabling; do not ship
  the mode enabled by default.
- The scope gate is path/pattern based, not a shell parser ⇒ document the
  limit; irreversible classes are also fail-closed at the modal.
- Every stage is revertable: pure modules + wiring are separate commits, the
  mode entry is one line-plus-block, and the TUI changes are two tables.

## 10. Execution log (2026-12-02, same day)

| Stage | Commit | Result |
|---|---|---|
| S0 dispatch | `2bab0e6` | D1-D4 fixed; engine model resolved live (`vitriol/Lapis Occultus`); parent `officina/lapis` **and** `caduceus/x` now return a real report (`SUBCODER-OK`, `SUBCODER-OK-2`) |
| docs | `2de8224` | research + plan |
| S1 injection | `a82e214` | dedupe + `session_compact` reset |
| S2 pipeline gate | `e2239b7` | `pipeline-rules.ts` now has a runtime consumer; 7 wiring tests |
| S3 pure modules | `1c53208` | frontmatter/workorder/rules/ledger/scope/rollback + 76 tests |
| S4 wiring | `11d5555` | mode entry, `/eternal`, loop, gate, ledger, rollback, resume |
| S5 TUI | `e0f55e5` | ⟳ chip + popup entry, rebuilt + installed |

### Deviations from this plan (honest list)

1. **`sections` is unusable on pi 1.5.0** — it is an empty object. The contract
   rides `systemPromptOptions.appendSystemPrompt` (verified to chain within a
   turn). Recorded in §5.7.
2. **Intake is scripted**, not model-proposed: three fixed questions (scope,
   done, never-do). The plan's "model proposes the edge cases" is deferred —
   it needs a sub-coder call inside a modal flow, and dispatch only just
   became reliable.
3. **Uncertainty timeout is not harness-owned**: the modal is the `question`
   tool (10 min, fail-open). `uncertainty.timeout_ms` is parsed and displayed but
   the run does not yet arm its own timer. `irreversible: fail-closed` is still
   honoured because irreversible actions are blocked by the scope gate and the
   directive.
4. **Tier-3 contradiction detection** (one gated structured call) is not
   implemented; tiers 1-2 are.
5. **No live end-to-end run yet**: the wiring is covered by 8 fake-pi tests, and
   the model-facing loop needs a restarted TUI session plus an operator watching
   the first laps. That is the next gate, not a claim.
6. **`git status` is the signature + auto-ledger source**: a lap is "no progress"
   when the changed-path set is identical 3 times. This is deterministic and
   cheap, but blind to textual rewrites that leave the same paths — acceptable
   because the model also logs intent.
