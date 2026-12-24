# Officina — The Workshop Guide

> *"The forge, the crucibles, the stills."* Officina is the interactive workshop
> where the model runs: sessions, models, gateway lanes and cloud routing,
> driven from the Rust TUI (`officina`).

## Usage

- **The prompt**: `┌──(☿ ALKA)-[model: …]-[context: …]-[drift: …]` then
  `└───> `. Telemetry blocks are toggled in `~/.vitriol/officina.toml`.
- **Prompt history**: **↑/↓** step through earlier prompts (persisted at
  `~/.vitriol/officina/input-history.jsonl`); stepping past the newest
  entry restores your in-progress draft.
- **Agent modes**: TAB cycles **BUILD → GRIND → STEER → INQUIRE → PLAN**.
  GRIND (violet, ∞) is a persistent build: writes unlocked like BUILD, and
  the harness re-prompts until the model finishes with `GRIND: DONE` (task
  list empty + changes verified) or `GRIND: BLOCKED: <reason>`. Verify
  runs on a DONE claim and every 3rd continuation; caps: 24 continuations
  / 120 min (`OFFICINA_GRIND_MAX_TURNS`, `OFFICINA_GRIND_MAX_MINUTES`);
  any input while the loop runs, Esc, or switching modes stands it down;
  `OFFICINA_NO_GRIND=1` removes it. STEER (amber) applies a course
  correction to the work in flight and keeps going. INQUIRE (green)
  answers and steers without acting — its replies land in `/answers`
  (scrollable panel, also pinged after each turn). PLAN is research-only
  (`*.md` writes); BUILD unlocks writes.
- **Clarifying questions**: the model's question tool opens a menu
  directly on top of the prompt (options list; the RPC path stages it as
  a facts file, so it works on every lane and can never hang the wire).
  No response in 10 minutes fail-opens; esc cancels.
- **Clean code by default** (2026-11-14): every `edit`/`write` is formatted
  with the project-canonical tool (project-local `node_modules/.bin` first,
  then PATH; rustfmt edition from `Cargo.toml`), syntax-checked, and — after
  the turn — cheaply verified (typecheck/cargo check/rustfmt/ruff); failures
  come back to the model as one bounded tail. Praetor advisories are on by
  default (`vitriol caduceus config set praetor off` disables). The explicit
  `code` tool formats + verifies on demand: `code({action:"all"|"format"|
  "verify", paths, tier:"cheap"|"full"})` and returns a ✓/⚠/✗ report.
  Write/edit blocks show the code (syntax-highlighted) and the diff; click
  cycles closed → formatted → full.
- **AGENTS.md aware** (2026-11-14; modes 2026-12-24): pi injects the
  discovered `AGENTS.md`/`CLAUDE.md` files into the system prompt; Officina
  caps that context per mode — `compact` (default: each file over
  `OFFICINA_AGENTS_DIGEST_CHARS` chars, default 6000, becomes a deterministic
  headings+bullets digest that names the full file path on disk; smaller
  files stay verbatim), `full` (pi native), `off` (no project_context).
  `/agents-md` shows sizes and previews the result; `/agents-md mode
  compact|full|off` switches live for the next turn. Default mode:
  `OFFICINA_AGENTS_MODE`, file list override: `OFFICINA_AGENTS_FILES`,
  kill switch `OFFICINA_NO_AGENTS_MD=1` (extension idle = pi native).
  Historical AGENTS.md material moved to `docs/agents-history.md`.
- **Learned context limits + aware compaction** (2026-11-14): a provider 400
  ("maximum context length is N tokens" or "estimated N input tokens, limit
  L") is recorded per model (shared facts file), the registered window is
  clamped to it on refresh, and lane selection plans with the ACTUAL request
  size (message estimate) — the catalog can overstate windows. On an
  overflow retry the router goes straight to local (262k) instead of
  gambling on another cloud lane. Compaction's summarizer is chosen by fit
  (whole transcript + reserve): the small lane first when enabled, then the
  largest fitting windows, always including the local stone, retrying past
  429/403 summarizers before falling back to pi's default.
- **Colour semantics** (2026-11-14): cyan = active (running tools, working),
  green = success/healthy, gold = completed work/accents, amber = observation
  worth a look (watchdog HUNG, warnings — no longer red-looking), red = real
  failure only. Informational transcript notices are neutral; `Warn` is
  amber, `Error` is red. Watchdog cards tint by verdict (ALIVE green,
  JUDGING gold, HUNG amber) and update in place for identical facts.
- **Thinking traces**: rendered as dimmed markdown (headings, bold,
  code, lists). Click any thinking block to close it — it collapses to a
  one-line marker with its character count; click again to reopen.
  Tool calls work the same way: click a tool block to open the full args
  and output, click again to collapse to the one-line form (per-block; the
  `/tools` default is untouched). Tool blocks show formal titles ("Update
  Tasks", "Scratchpad Write", "List Directory"); args render as key/value
  rows — the clicked view lists every field (no raw JSON).
  `/thinking-view collapse|expand` collapses or expands all traces;
  `/thinking-view default collapsed|expanded` sets what NEW traces start
  as (default: collapsed); bare `/thinking-view` shows the current state.
- **Thinking display**: `/thinking-view hide|show` collapses thinking
- **Clean code by default** (2026-11-14): every `edit`/`write` is formatted
  with the project-canonical tool (project-local `node_modules/.bin` first,
  then PATH; rustfmt edition from `Cargo.toml`), syntax-checked, and — after
  the turn — cheaply verified (typecheck/cargo check/rustfmt/ruff); failures
  come back to the model as one bounded tail. Praetor advisories are on by
  default (`vitriol caduceus config set praetor off` disables). The explicit
  `code` tool formats + verifies on demand: `code({action:"all"|"format"|
  "verify", paths, tier:"cheap"|"full"})` and returns a ✓/⚠/✗ report.
  Write/edit blocks show the code (syntax-highlighted) and the diff; click
  cycles closed → formatted → full.
- **AGENTS.md aware** (2026-11-14; modes 2026-12-24): pi injects the
  discovered `AGENTS.md`/`CLAUDE.md` files into the system prompt; Officina
  caps that context per mode — `compact` (default: each file over
  `OFFICINA_AGENTS_DIGEST_CHARS` chars, default 6000, becomes a deterministic
  headings+bullets digest that names the full file path on disk; smaller
  files stay verbatim), `full` (pi native), `off` (no project_context).
  `/agents-md` shows sizes and previews the result; `/agents-md mode
  compact|full|off` switches live for the next turn. Default mode:
  `OFFICINA_AGENTS_MODE`, file list override: `OFFICINA_AGENTS_FILES`,
  kill switch `OFFICINA_NO_AGENTS_MD=1` (extension idle = pi native).
  Historical AGENTS.md material moved to `docs/agents-history.md`.
- **Learned context limits + aware compaction** (2026-11-14): a provider 400
  ("maximum context length is N tokens" or "estimated N input tokens, limit
  L") is recorded per model (shared facts file), the registered window is
  clamped to it on refresh, and lane selection plans with the ACTUAL request
  size (message estimate) — the catalog can overstate windows. On an
  overflow retry the router goes straight to local (262k) instead of
  gambling on another cloud lane. Compaction's summarizer is chosen by fit
  (whole transcript + reserve): the small lane first when enabled, then the
  largest fitting windows, always including the local stone, retrying past
  429/403 summarizers before falling back to pi's default.
- **Colour semantics** (2026-11-14): cyan = active (running tools, working),
  green = success/healthy, gold = completed work/accents, amber = observation
  worth a look (watchdog HUNG, warnings — no longer red-looking), red = real
  failure only. Informational transcript notices are neutral; `Warn` is
  amber, `Error` is red. Watchdog cards tint by verdict (ALIVE green,
  JUDGING gold, HUNG amber) and update in place for identical facts.
- **Thinking traces**: rendered as dimmed markdown (headings, bold,
  code, lists). Click any thinking block to close it — it collapses to a
  one-line marker with its character count; click again to reopen.
  Tool calls work the same way: click a tool block to open the full args
  and output, click again to collapse to the one-line form (per-block; the
  `/tools` default is untouched). Tool blocks show formal titles ("Update
  Tasks", "Scratchpad Write", "List Directory"); args render as key/value
  rows — the clicked view lists every field (no raw JSON).
  `/thinking-view collapse|expand` collapses or expands all traces;
  `/thinking-view default collapsed|expanded` sets what NEW traces start
  as (default: collapsed); bare `/thinking-view` shows the current state.
- **Thinking display**: `/thinking-view hide|show` collapses thinking
  blocks to a one-line marker (char count) or shows them again. Display
  only — the model's thinking *level* remains pi's `/thinking`.
- **Janitor**: `/janitor [dry]` removes stale runtime artifacts —
  expired prompt suggestions, watchdog facts older than a day, finished
  longjob logs (7 days / cap 50), probe reports (30 days), KV slot
  mirrors (14 days, `slot0.bin` protected), and superseded session-chain
  snapshots (7 days). Protections: the newest file of every session
  store, base sessions, corrupt quarantines, ledgers, prefs, history.
  Auto-runs once a day with a notice only when it removed something;
  `OFFICINA_NO_JANITOR=1` disables.
- **Model lanes** (`/model`): `officina/lapis` ("Lapis Occultus") is the
  local-first resilient default; `officina/nimbus` is the **cloud-only**
  lane — every turn routes to the best verified-FREE cloud model, the
  local engine is never selected, and the lane dies loudly (no silent
  local fallback) when no free lane fits the context.
- **Decision trail** (`/routes`): at a glance — the latest routing
  decisions newest-first: time, tier (local/cloud), outcome, provider/model,
  reason (user/retry/continuation), engine state at decision time, latency,
  tokens. The last decision also shows on the `/caduceus` Status tab as
  `last route`. `/cost` remains the aggregate per-model view.
- **Lane order** (2026-11-13): free-tier models come first, in catalog
  order; the paid subscription lanes (`opencode-go`) rank after every
  free lane. A free lane that hits its quota (429/quota response) is put
  on cooldown and the router walks down the line; only when free lanes
  are exhausted/cooling does it use the subscription lanes.
- **Lane health** (`/nimbus`): caduceus marks unhealthy endpoints on its
  provider connections — `isActive=false` owners are excluded from lane
  selection before the first wasted turn, `backoffLevel>0` owners are
  demoted behind healthy ones, and provider-health cooldowns (429/5xx)
  rotate lanes reactively. `/nimbus` prints the lane table with gateway
  marks, cooldowns, and the next pick.
- **Autofill**: press **Right Arrow** at the end of input to accept the selected
  slash completion or suggested prompt. Up/Down selects slash candidates; Enter
  confirms a command selection. Tab cycles agent mode and never accepts autofill.
- **Scroll**: **PgUp**/**PgDn** (and the wheel) scroll the output. Scrolling
  up **locks the view**: incoming streaming output never drags the lines
  you are reading. A hint row above the prompt shows the lock; click it or
  press **End** (empty input) to jump back to the live tail (the hint row
  says "press END to go back to bottom"). **Home** jumps to the oldest
  line; sending a message also returns to the tail.
- **Held messages**: anything typed while the agent is busy shows above
  the prompt as `⏳ held — steering/queued/follow-up: "…"` until the
  agent actually reaches it (steering lands at the next step; a queued
  message behind a running tool is delivered when the tool settles;
  Alt+Enter follow-ups go with the next turn).
- **Compaction**: a bordered "compacting context" banner above the prompt
  (with spinner + elapsed) plus a live inline marker — the auto-continue
  is signalled when the summary lands.
- **Command recall**: Up/Down recall command
  history; Enter runs a command.

## Models and providers

**Lapis Occultus** tries the local engine first on a new turn when a slot
is idle and the request fits its context window. An oversized session can
use a cloud fallback under the session's routing policy. Use `/route-why`
to see the selection reason. Compact the session or start a new one to
get back within the local window.

- `/model` is the single model command: it lists recent choices first, then
  models grouped by identity. Pick a model, then choose a provider or
  **Auto-route** when more than one provider advertises that model ID.
  `/model <provider>/<id>` switches directly when that exact route exists.
- `/providers` lists connected providers first. Their model lists put recent
  choices at the top. A recent choice in `/model` reopens that exact route.
- Add a filter after either command or choose **Search catalog** in the picker.
  If a turn is running, `/model` opens immediately and applies the switch after
  the turn settles instead of aborting it.

Officina shows the cached registry immediately and refreshes supported
listings from connected providers when stale. Reopening the picker shows
the refreshed catalog. Recent selections are stored as model and provider
IDs under `~/.vitriol/officina/`.

A named Caduceus provider selection uses the exact provider-owned ID on
the local gateway. Auto-route keeps the advertised model ID fixed and
applies provider, budget, and cooldown policy on each request. A retry
can choose another eligible provider for the same ID. The picker offers
strict Caduceus routes for catalogs served by the standard local gateway.
Custom endpoints remain selectable through `/model`.

If the Caduceus router runs out of eligible routes, Officina reports whether
they are cooling down or the attempted routes failed. The Caduceus pane in
`vitriol tui` shows the active cooldowns and the router event log.

## GPT chat and image generation

- **GPT chat models**: `/codex-import-auth` copies the ChatGPT OAuth tokens
  from `~/.codex/auth.json` into Pi's `openai-codex` credential so GPT models
  appear in `/model`. It refuses to overwrite an existing credential without
  `--force` and backs up `~/.pi/agent/auth.json` first. Refresh-token rotation
  can invalidate one client when Codex CLI and Pi both run often; sign in
  separately via Pi if that matters.
- **Images**: the `imagegen` extension adds an `image_generate` tool (and
  loads the `imagegen` skill) plus two commands:
  - `/image-provider [gpt|gemini]` — choose and persist the provider
    (`~/.vitriol/officina/image-provider`); bare `/image-provider` shows it.
  - `/image <prompt>` — generate an image directly.
- GPT uses `OPENAI_API_KEY` (Images API, default `gpt-image-2`) or a Pi
  ChatGPT OAuth credential through the Responses image-generation tool; Gemini
  uses `GEMINI_API_KEY` or `GOOGLE_API_KEY` (Interactions API, default
  `gemini-nano-banana-3`). Override models with `OFFICINA_GPT_IMAGE_MODEL` /
  `OFFICINA_GEMINI_IMAGE_MODEL`. A missing credential returns an actionable
  error and never silently switches provider.
- Generated images are validated and saved non-destructively under
  `output/imagegen/` (or `out_path` / `save_dir`), with a path, dimensions,
  provider and model reported. The TUI renders a bounded inline preview (via
  `ttyimg`, which also works over SSH) and clicking the image or running
  `/image-preview <path>` opens a fullscreen overlay through `mediapane tty`.

## Subscriptions via Caduceus

Caduceus is Officina’s name for its local gateway integration; the upstream
OmniRoute vendor remains separately installed and MIT-attributed.

Officina remains engine-first through the resilient `officina/lapis` default
(local when up, Caduceus failover when down). To use subscription providers
such as OpenCode Go, run:

    vitriol caduceus setup --opencode-key-stdin < keyfile
    vitriol caduceus status

Then open `vitriol officina` and select `/model` → `caduceus/<model>`. The
choice persists. The resilient virtual default prefers the local VITRIOL engine
and falls back to Caduceus only when it is busy or down.
`vitriol caduceus up|down|sync` manages the gateway. See `docs/OFFICINA.md`
for the passthrough contract and rollback steps.

Zero-key free providers:

    vitriol caduceus setup --free
    vitriol caduceus doctor
    vitriol caduceus service install
    vitriol caduceus use ddgw/gpt-5.4-mini         # persist cloud default (raw gateway id, no caduceus/ prefix)
    vitriol caduceus accounts free --template    # fill-in free API-key list
    vitriol caduceus accounts free --apply
    vitriol caduceus accounts discover --apply   # reuse OpenCode auth

Guided free-tier signup (all 123 API-key providers, one at a time):

    vitriol caduceus signup              # open pages + paste keys (hidden)
    vitriol caduceus signup --status     # progress
    vitriol caduceus signup --reset      # start over

Check what is actually configured:

    vitriol caduceus keys              # present keys, masked, with source
    vitriol caduceus keys --all        # include missing entries
    vitriol caduceus accounts status   # provider + env name + gateway link
    vitriol caduceus preflight         # local/gateway/keys/keepalive/cooling
    vitriol caduceus stats --today     # route/token usage

In the TUI: `/model-profile auto|fast|deep|local`, `/route-why`, `/free`,
`/cost` (ledger) or `/budget` (usage), `/provider-keys`, `/provider-health`.

Session safety:
```bash
officina --new                         # force a clean session
vitriol caduceus session-doctor        # validate the newest session
vitriol caduceus recover-session       # offline only; refuses while TUI runs
```
The TUI holds `~/.vitriol/officina/tui.lock` and quarantines corrupt
sessions (`.corrupt-*`) at startup instead of resuming them.

If the engine rejects a saved KV checkpoint, Officina continues cold and
moves its recovery marker into `.pi/ckpt/failed-restores/` (under
`TRIS_CKPT_DIR` when set), preserving the original marker in a unique
backup directory. This stops repeated automatic restore attempts. The
engine's "No available space in KV cache or invalid slot save file" error
is ambiguous; the backup allows manual retry after correcting the cause.
Network failures, authentication errors, rate limits and server outages
keep the active marker for a later retry. A successful subsequent autosave
creates a fresh active marker normally.

Bulk key import (one file, one pass):

    vitriol caduceus accounts import-keys ~/keys.env   # KEY=VALUE bundle
    vitriol caduceus accounts enable --present --sync  # enable all present keys
    vitriol caduceus accounts keys --all               # verify present/missing

Bulk accounts:

    vitriol caduceus accounts init       # ~/.vitriol/officina/accounts.json
    vitriol caduceus accounts sync       # API keys via credential_env refs
    vitriol caduceus accounts status
    vitriol caduceus accounts oauth list
    vitriol caduceus accounts oauth login openference
    vitriol caduceus accounts oauth login agy
    vitriol caduceus accounts oauth login freebuff

API-key providers import in bulk. OAuth is assisted, not unattended: browser
or device consent is still required except `cursor`/`zed` system imports.
Web-cookie and local providers stay manual.

Config toggles:

    vitriol opencode                       # import an OpenCode session
    vitriol opencode compact <session.jsonl>  # re-budget an old oversized import
    vitriol settings                       # full-screen searchable settings TUI
    vitriol caduceus config set cache auto
    vitriol caduceus config set praetor on

### Caduceus dispatch briefs

Use `dispatch({brief})` for a self-contained task whose text is approved for
cloud processing. Caduceus selects an eligible model and returns the model ID,
billing class, attempts and report. Use `dispatch_routes` to see the current
catalog match and each route's last observation. Pass `model` with an eligible
ID to make one exact attempt. Ordinary `task` and `tasks` dispatch calls use
the workspace child runner. Brief workers receive just the supplied text.

MCP callers can request a larger report with `maxOutputTokens`, an integer
from 1 through 8192 including model reasoning. The default remains 1024.
The dispatcher caps the request by the model limit and remaining context.
Effective budgets above 1024 allow 180 seconds per attempt instead of 45.
Set the client timeout accordingly. Cancellation releases the route. A
truncated answer fails with `output_limit` and no partial report. Restart an existing stdio client after an
upgrade to discover the new field.

Configure these values in `~/.vitriol/officina/env` or the launch environment.
The key belongs in the user environment, outside the project.

- `OFFICINA_DISPATCH_API_KEY` is a dedicated OmniRoute inference key with
  model access restricted to the approved physical IDs.
- `OFFICINA_DISPATCH_GATEWAY` is the direct loopback gateway's `/v1` URL.
  The default is `http://127.0.0.1:20128/v1`. Configure this gateway with
  cross-model fallback disabled, including `OMNIROUTE_EMERGENCY_FALLBACK=false`.
- `OFFICINA_DISPATCH_FREE_MODELS` is a comma-separated list of exact catalog
  IDs with explicit zero input and output prices.
- `OFFICINA_DISPATCH_SUBSCRIPTION_MODELS` is an optional comma-separated
  list of exact OpenCode Go IDs approved for the included subscription quota.

Route status uses a user-local database shared by Officina and the Codex MCP
adapter. It stores observations and timestamps, including the last successful
response, a provider retry/reset hint where supplied, and the local cooldown.
A rate-limit response with no quota code leaves the daily allowance unknown.

#### Codex and Civilis

Register the stdio adapter from a checkout with Officina dependencies
installed. Use the absolute path and Node.js 22.19 or later.

```sh
codex mcp add caduceus_dispatch -- node /absolute/path/to/officina/scripts/caduceus-dispatch-mcp.mjs
```

In a new Codex session, the server exposes `dispatch_routes` and `dispatch`
as MCP tools. The adapter applies the same environment file and route policy
when the parent session uses Civilis. Results appear in Codex as tool calls.

## Cloud cache, Praetor, egress

Cloud cache mode is automatic for non-local providers:

    vitriol caduceus cache enable --providers opencode-go,glm
    vitriol cache-report

Praetor is advisory and opt-in:

    OFFICINA_PRAETOR=1 vitriol officina

Fixed egress only (no quota-based IP rotation):

    vitriol caduceus egress set --proxy socks5://127.0.0.1:1080
    vitriol caduceus egress status
    vitriol caduceus egress test

See `docs/OFFICINA.md` for cache-safe rules, Praetor budgets, and egress policy.

## Codex-inspired QoL

- **/status** — session snapshot: model, agent mode, routing profile, ctx
  fill, cwd, session, permissions, gateway lanes, routing policy.
- **/review** — read-only review of `uncommitted` / `commit [ref]` /
  `base [branch]` / a custom focus. The review turn cannot edit (write
  tools are blocked); findings land in `.officina/review.json` and open in
  **/review-findings** (severity-sorted, j/k, detail pane).
- **Alt+E** — edit the composer draft in `$VISUAL`/`$EDITOR` (the TUI
  suspends and restores; the draft is never lost).
- **^o** — attach the clipboard image (Wayland `wl-paste` / X11 `xclip`,
  magic-byte validated, 8 MiB / 4 images); ⎙N chip in the composer title;
  **alt+o** clears. Images ride the next send as attachments.
- **Resume filter** — type in `/resume` to narrow sessions by title/path.
- **Composer predictions** — one muted "next step" line after a turn
  (failing gates → fix; dirty tree → commit). `OFFICINA_NO_PREDICTIONS=1`
  disables.
- **Sandboxed mode** — a fourth permissions mode: bash runs in a bwrap box
  (read-only filesystem, writable cwd + /tmp, no network unless
  `OFFICINA_SANDBOX_NET=1`). bwrap missing → runs unwrapped with one
  warning. ask/auto/yolo are untouched.
- **/mode is gone** — the old alias shadowed typing `/model`; agent modes
  live at `/agent` (the legacy `/mode plan` widget format still parses).

- **Compaction**: progress and elapsed time appear in the chat and scroll with
  the transcript; the completion or failure message stays in chat.

## Headless, cost, and automation

- **Liveness evidence** — the running-tool row shows `· cpu +3.2s`
  (green): real CPU seconds burned by the tool's process tree in the last
  sample window, straight from /proc. `cpu flat 120s` (amber) means the
  subtree has consumed nothing — that's a true hang, not a quiet compile.
- **Working indicator** — the header and transcript tail show an animated
  braille spinner + elapsed seconds while a turn runs, on any lane
  (local, cloud, hybrid — the spinner runs on stream evidence). When
  activity goes quiet mid-turn it switches to muted `working… · stalled
  Ns` instead of pretending. Quitting mid-turn arms a 5 s confirm.
- **No-hang bash (longjob)** — known long-runner commands (cargo, make,
  brievc, npm, pytest, go, …) are **auto-dispatched** instead of blocking:
  the tool returns a job id + log path in ~50 ms; the agent polls
  `bg_status`, waits bounded with `bg_wait`, or ends its turn — and is
  woken with the result when the job finishes. Append `#fg` to force
  foreground; `OFFICINA_NO_AUTOBG=1` restores blocking behaviour.
- **/engine + Vitriol tab** — `vitriol-server.service` control from inside
  the TUI: `/engine [start|stop|restart|status]`, or the **Vitriol** tab on
  the caduceus page (unit state, pid, since, last journal line; **S**/X/R
  start/stop/restart with press-twice confirmation). No sudo — the polkit
  rule scopes you to the two vitriol units. Your daily-driver config is
  untouched: the unit runs the live config; profile changes stay with
  `vitriol config load <name>`.
- **Hang watchdog** — quiet bash calls get a notice at 60 s
  (`OFFICINA_HANG_SOFT_S`) and an advisory judgment at 180 s
  (`OFFICINA_HANG_JUDGE_S`). Structured Pi output updates and equal-length
  rolling output count as activity; unchanged repeated callbacks do not.
  Malformed replies, unavailable judges and abstentions show **UNKNOWN**.
  There are at most three semantic attempts per quiet episode, spaced five
  minutes apart; deterministic notices continue after that budget is spent.
  Fresh output rearms the episode. Tool completion, progress and session changes
  invalidate pending old judgments. Facts live under
  `~/.vitriol/officina/watchdog/<session-id>.json`; cards retain their own call's
  facts carried in each notification, so queued events cannot read a newer call's
  file snapshot. Countdown leases cover the next check and remain bounded to six minutes.
  This advisory extension never kills or aborts. The Rust harness's existing
  hard-recovery deadlines remain separate; Esc is the operator's abort control.

  Optional typed judge: set `OFFICINA_WATCHDOG_DECISION_URL` to an independently
  served Laya-compatible `POST /v1/systemone` URL (for example
  `http://127.0.0.1:8000/v1/systemone`). Optional bearer authentication uses
  `OFFICINA_WATCHDOG_DECISION_KEY`; keep it outside source control. The adapter
  sends only the bounded command/output evidence and a fixed ALIVE/HUNG/UNKNOWN
  question. `OFFICINA_WATCHDOG_DECISION_MIN_SCORE` defaults to `0.9` for both
  answer and action scores. Truncated coverage, collapsed options, abstention,
  invalid scores and service failures remain UNKNOWN; they do not add a cloud
  retry. Without the URL, the existing free-cloud judge remains selected.
  Both paths share the 30-second deadline, episode budget and stale-result guards.
  A high answer score is not measured watchdog accuracy; no checkpoint has been
  qualified for VITRIOL here. This setting does not install or load a model.

  Opportunistic preparation currently has an **offline admission policy only**
  ([source](../.pi/extensions/hang-watchdog/preparation.ts),
  [test matrix](../.pi/extensions/hang-watchdog/preparation.test.ts)); no background
  scheduler or GPU warmup is enabled. It requires fresh resource facts (at most
  two seconds old), no foreground prefill/queue, explicit decode-overlap
  qualification, bounded work, explicit model/tokenizer/schema identities, and
  memory headroom including a reserve. GPU utilization must be at most 50% and
  the decision model must already be resident; CPU preparation has a separate
  load/memory check. Missing telemetry denies admission. These are conservative
  candidate rules, not measured latency guarantees. See the
  [source assessment](../../.opencode/plans/2026-11-15-143726-watchdog-decision-warmup.md)
  for runtime qualification and encoder/KV limitations.

- **Settings**: `/fire`, `/glimmer` (alias `/shimmer`), `/sidebar`, `/thinking`,
  `/thinking-view`, and `/diag` open small choice menus. Up/Down selects, Enter
  applies, Escape cancels. `/settings` opens the settings list; explicit arguments
  still work (for example `/sidebar hide` or `/settings fire emerald`). `/yolo`
  opens the permissions picker. `/fx` retains its live preview.
  Fire obeys the liveliness contract: it only burns
  while the session is actually working (streaming text or live tool
  CPU); when stalled the flames die and the preview says so. Glimmer
  stays decorative on a fresh screen.
- **Compaction**: progress and elapsed time appear in the chat and scroll with
  the transcript; the completion or failure message stays in chat.

## Headless, cost, and automation

- **`vitriol officina exec "task"`** — one-shot run through the full
  harness (same extensions, lanes, prefs, permissions as the TUI).
  `--lane auto|lapis|nimbus`, `--max-minutes N` (default 30, hard kill),
  `--json`, `--tools csv`, `--no-trust`. `--detach` runs it in the
  background with a log under `~/.local/share/officina/exec/` and a
  desktop ping on completion; `--list` shows every run. Exec always uses
  a FRESH session — it can never touch your store's sessions.
- **/sessions** — search sessions across EVERY project store. Enter
  resumes only this project's rows; foreign rows print `cd <proj> &&
  officina` (read-only by contract).
- **/cost** — today's route ledger: requests, tokens in/out, failures per
  provider/model, day/month budget bars. Euro only when the ledger itself
  priced the route.
- **/fix-loop [N]** — verify → fix → re-verify, up to N rounds (default 3,
  max 10, 6/day). Any manual input disarms it. With
  `OFFICINA_FIXLOOP_AUTOCOMMIT=1` it commits the green tree automatically.
- **Backups** — `scripts/officina-backup.sh` snapshots the session store
  nightly (systemd user timer 04:00, 14-day retention); restore = manual
  rsync from `~/.local/share/officina-backups/sessions/<date>/`.
- **Desktop notifications** — long turns (≥20 s) ping via notify-send;
  `OFFICINA_NO_DESKTOP_NOTIFY=1` disables.
- **GitHub tools** — when origin is a GitHub remote, `gh_pr_list`,
  `gh_pr_view`, `gh_pr_diff`, `gh_issue_list`, `gh_ci_status` give the
  model structured read-only repo access (auth via your gh keyring).

## Caduceus page

`/caduceus` opens the gateway page (full-screen, four tabs):

- **Providers** — every account plus the OAuth registry: routing on/off,
  rank, key presence, gateway bucket, free model count, signup method.
  `space` toggles routing, `+`/`-` rank, `enter` detail, `r` reload.
- **Models** — tool-capable lanes with derived free/paid flags.
  `space` cycles pin → deny → neutral, `/` filters, `h` hides the selected
  model (display only — routing is untouched) and `H` shows hidden rows.
- **Health** — gateway reachability, catalog freshness, budget, cooling,
  connection buckets (read-only).
- **Policy** — `free_only`, per-owner cap, max candidates, per-provider
  `allow paid`. `space` toggles, `+`/`-` adjusts.

Facts come from `~/.vitriol/officina/caduceus-state.json` (written by the
caduceus extension every 60 s). Policy lives in
`~/.vitriol/officina/caduceus-prefs.json`, written by the TUI and honoured
by the routers on the next candidate-pool rebuild — no restart needed.

Free-ness is derived from gateway pricing and the costless-owner list; the
page only ever toggles policy. Removing prefs (or a corrupt file) restores
the default routing exactly; the page footer says when prefs were ignored.

Adding a provider:

- `a` — quick key: an extension dialog asks for the key (visible while
  typing), writes the env file, enables the account and syncs the gateway.
- `A` — hidden-entry signup wizard: the TUI suspends,
  `vitriol caduceus signup --only <provider>` runs, then the TUI resumes.
- `o` — OAuth providers: suspend and run
  `vitriol caduceus accounts oauth login <id>`; API-key providers open
  their signup page.

Accounts remain gateway state (`vitriol caduceus accounts … --sync`); the
TUI only changes routing preferences.

## Running multiple sessions

With VITRIOL, `vitriol cache-lifetime --disk-dir /path/to/disk-mirror` runs the
native Rust snapshot-lifetime audit (`--json` gives structured output). It
reports retained entries and conditional retirement eligibility. Existing
anonymous mirror files lack session/branch ownership, so this audit retains
them all. It has no delete mode. Automatic reclamation still requires engine
ownership and lifecycle acknowledgments; newer session heads alone are not
enough to discard recurrent rollback states safely.

Local background code reviews require at least two reported engine slots.
With one slot (or unknown capacity), pending reviews wait rather than replace
the foreground KV cache. On recurrent models, restoring a displaced cache can
require a full prefill when its state cannot rewind to the matching prefix.
This guard also applies to `OFFICINA_BG_GATE=always`; idle-only scheduling
does not protect a single slot's cached state. Reload extensions in each running
session to apply the guard; it cannot recover a prefill already underway.

Sessions can share the same Caduceus cloud model. The gateway queues requests
at its configured account/model concurrency limit and releases capacity when
each response finishes. Officina retries explicit gateway queue-full/queue-timeout
429 errors on that same model up to twice, within a 120-second admission budget,
using an abortable wait of at least one second and respecting `Retry-After`.
These rejected admissions do not start inference or cool the lane as exhausted
quota. Accepted streams run to completion; no answer is interrupted to switch
sessions. Genuine quota errors and exhausted admission retries follow ordinary
SDK retry and routing handling. `OFFICINA_NO_CAPACITY_WAIT=1` disables the extra
capacity retries. Reload extensions in running sessions to activate changes.

The same internal recovery also handles temporary HTTP failures (408, 500,
502–504, 520, 524 and 529). It shares the two-extra-attempt budget with queue
recovery, backs off for one then two seconds by default, and respects
`Retry-After` and `x-should-retry: false`. Successful recovery emits the normal
answer without intermediate assistant errors. `OFFICINA_NO_CAPACITY_WAIT=1`
disables this recovery too. Invalid requests, authentication failures and
unrecognized/quota 429 errors retain ordinary handling. Accepted streams are
not silently replayed after partial output; final failure still reaches the
existing session retry/failover path. Recovery cannot create capacity or quota.
Internal waits leave `lc-route` / `gateway-recovery-wait` records in the harness
event log with status, retry count and delay; they contain no request bodies.

Gateway model-cooldown refusals retain an explicit `429 model_cooldown` signal
and reset hints through SDK error normalization. Nimbus uses that failure to
exclude the failed lane and select another admitted cloud model, even when the
SDK emits no response callback for HTTP errors. It never resurrects a cooling
lane merely because its context window fits. If every candidate is unavailable,
or the configured cloud retry budget is spent, Nimbus reports the final refusal
and remains cloud-only. Running extensions need `/reload` to apply this behavior.

Local llama.cpp streams request native prefill progress (`return_progress`)
by default. These events belong to the actual inference request, keeping
its HTTP response active while the prompt is processed; they are not
assistant text and generate no extra model tokens. This prevents a healthy
long prefill from becoming a silent stream that hits the transport's
inactivity timeout. Cloud transports and timeout limits are unchanged;
cancellation, genuine stream failures and silent stalls still work normally.
`OFFICINA_NO_PREFILL_PROGRESS=1` restores the previous local streaming path.
The server must support `return_progress`; queued requests that have not
started processing remain subject to normal transport timeouts. Reload
extensions or restart Officina to apply the adapter; no engine restart is
required for servers that already support the flag.
The engine also supports SSE comment keepalives, so a timeout alone does
not establish why a live stream went silent. Local completion transport
errors now record their raw code (such as `UND_ERR_BODY_TIMEOUT`) as
`lc-local-http` events in `~/.vitriol/officina/state/events.jsonl`, with
process and endpoint identity but no request headers or prompt content.

No flags, no per-launch env — the router adapts per session, per turn
(multi-session routing, 2026-11-10; hardening 2026-11-11):

- Every Officina TUI publishes its turn decision to the routing registry
  (`~/.vitriol/officina/routing-registry.d/<pid>.json`, one shard per
  TUI, 60 s TTL) — no prompt text, only ids/tokens/tier/model/role.
  Shards are written independently, so concurrent TUIs never overwrite
  each other's entries. The legacy single
  `routing-registry.json` is no longer written.
- Session age and heartbeat freshness are separate (2026-11-14): activity
  cannot make an older session appear younger. Active runs refresh their
  shard every 10 seconds through the existing engine poller, including
  during long prefill; settled sessions expire normally and shutdown
  removes the shard. Reload extensions in both TUIs to adopt the fix.
- `/route-why` describes this session's requested physical backend and
  selection reason while a request is in flight, or its last completed
  route. It does not borrow
  another session's latest ledger entry. A local request may still be
  queued; this is not proof of slot ownership. The route badge is refreshed
  on continuations too, and new ledger rows carry session and process IDs.
- The arbitration lives in **resilient-default** (lapis is the default
  model); adaptive-router mirrors it for non-virtual selections.
  All sessions start local-first (Lapis Occultus). When every engine slot
  is committed, the **junior** session yields to a free cloud lane; the
  senior session (oldest, then largest context) keeps the stone. When a
  slot frees, the junior returns — its KV is reused by the engine's LCP
  slot matching.
- Switch-cap fairness (2026-11-11): peer demotions never charge the
  cache-affinity cap, returning to local resets it, and an idle local
  sheds accrued switches — a session can no longer strand itself after
  two contention events.
- Free-lane auto router (2026-11-11): every cloud lane is a verified
  free model (zero-priced or costless owner — opencode-go, dahl,
  freeinference, agentrouter, …; `OFFICINA_OVERFLOW_FREE_ONLY=1`
  default). Adaptive routing for non-virtual selections can promote a
  complex turn under `OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE`. Lapis starts
  fitting new turns on a confirmed idle local slot. Paid ascensus
  escalation stands down while
  free-only is on — classification stays live as a status line.
- Sub-agent visibility (2026-11-11): children run without the router,
  so the parent publishes a `role: subagent` registry entry for the
  child at spawn and removes it at completion — peers see (and rank
  last) a sub-agent while it holds the local slot.
- Second TUI in the same project (2026-11-11): a kernel-held flock per
  session store fences auto-resume. A second TUI refuses to resume the
  same session file and starts a fresh session (notice printed at
  launch, `/resume` to switch later); repair/quarantine also refuse
  while another TUI owns the store. Locks auto-release on crash.
- Cache discipline (2026-11-14): the session ledger records durable
  snapshots at conversation boundaries and tool-result stubbing defers until ctx
  fill ≥ `OFFICINA_CACHE_CLEAR_PCT` (92) — mid-history rewrites used to
  truncate the engine's KV prefix reuse and re-prefill the whole tail
  every turn.
- Durable context state (2026-11-14): scratchpad, tasks and the AGENTS.md
  digest and session ledger are recorded before a run and after complete tool-result groups
  when their contents change. Unchanged snapshots stay in place; recording
  one does not request another model call. If mid-run compaction discards a
  snapshot, request-time recovery supplies it until the next safe recording
  boundary; that recovery can cause one prefix break.
  Tool-result clearing still defaults to 92% context fill and keeps the
  newest 12 results. `OFFICINA_CACHE_CLEAR_PCT=85` enables an earlier
  clearing experiment; `LITTLE_CODER_CLEAR_KEEP` controls the retained
  result count. Compare engine cached/prompt-evaluated tokens and elapsed
  task time on equivalent sessions before adopting a lower threshold:
  fewer context tokens can require more prefill when history changes.
- Checkpoints/snapshots are session-scoped (2026-11-11): KV autosave/
  restore gate on live peers (slot may be foreign at parallel=1) and
  markers must carry the session stem; git snapshots live under
  `refs/trismegistus/turns/<session-stem>/<n>` so concurrent sessions
  never clobber each other's rewind points (flat refs stay readable).
- Privacy still beats utilization: confidential turns never route cloud
  by default. Engine-down failover is unchanged.
- `parallel` stays 1 unless the operator wants true dual-local; the
  routing works identically at `parallel=1` (one senior local, the rest
  cloud).

### Checker execution failures

Post-edit syntax checks distinguish rejected source from unavailable execution. A
missing executable, denied launch, timeout, or interrupted checker displays
`? syntax unavailable` on the tool result and warns once per checker outage. It
does not tell the model to repair the source or count the file as passing. A
completed nonzero syntax-check exit still produces the normal bounded repair
message. Successful checks stay silent. Older facts without an availability
field retain their existing pass/fail display.

### Native frontend verification

From the Officina directory, run `cargo test --locked --manifest-path tui/Cargo.toml`
and `cargo clippy --locked --all-targets --manifest-path tui/Cargo.toml -- -D warnings`.
The crate exposes the pinned, golden-tested Pi wire types as
`officina_tui::protocol`; the terminal client consumes that same schema.
The unused HTTP client dependency has been removed. On this 64-bit host,
inline `ChatEntry` storage decreased from 352 to 208 bytes; optional tool JSON,
check facts and render caches have separate heap ownership. Existing rendering,
cache invalidation, tool-liveness and wire-contract tests cover behavior parity.

The extension test runner uses four isolated workers by default to limit SDK/jiti
startup contention while inference shares the host. This keeps all test cases and
existing timeouts; Vitest's `--maxWorkers` option can override the resource budget.
