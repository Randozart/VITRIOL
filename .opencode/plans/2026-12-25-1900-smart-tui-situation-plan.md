# PLAN — Smart TUI: one trustworthy view of the whole inference situation

Date: 2026-12-25 18:55 CET. Mode: PLAN (research-first; only Markdown changed).
Status: **DONE (2026-12-25 19:12 CET)** — report:
`.opencode/plans/2026-12-25-1910-smart-tui-situation-report.md`.
Commits: `2567579` (router-aware telemetry foundation + router `reserved`),
`ddae63c` (smart dashboard + `--dump`), `63f22a4` (per-engine logs/composite
slots), `68b3346` (parallel engine polls + decimal GPU temp parsing), final
docs/report commit.
Research: `.opencode/plans/2026-12-25-1850-per-engine-token-visibility-research.md`.
Related: `.opencode/plans/2026-12-25-1900-per-card-2slot-cutover-report.md`,
`.opencode/plans/2026-12-24-1913-vitriol-slot-router-plan.md`,
`.opencode/plans/2026-12-25-1245-hardening-and-dashboard-research.md`.

## 0. Goal

Turn `vitriol-tui` from a **single-engine dashboard** into a **situation console**
for the current two-full-model, per-card stack, with honest fallbacks for split
and direct single-engine deployments.

When the operator opens `vitriol tui`, the answer to "what is going on right
now?" should be obvious in one screen:

- which engines are up, on which physical GPU, with which model/topology/cap;
- what every slot is doing (prefill/decode/idle), with live tokens, percent
  and rate per engine and per active request;
- per-engine completed token counters (**clearly labelled Done**) and correctly
  summed pool rates/totals — never the router's flattened max masquerading as a
  pool value;
- VITRIOL router health, per-upstream sessions/health, counters, and the latest
  routing decision;
- GPU/host resource facts and explicit warnings when something is actually
  wrong (engine down, cap not applied, router down, free VRAM below 1 GiB);
- logs/completed-request data scoped to the right engine, not silently GPU1's
  log shown under GPU0.

Non-goals for this plan:

- No engine C++ changes (in particular, do **not** change cumulative
  `prompt_tokens_total`/`tokens_predicted_total` flush semantics here; show
  live `/slots` values separately from completed `/metrics` counters).
- No router routing/affinity/spread policy changes, and no change to the
  existing flattened `/router/metrics` semantics. Per-upstream Prometheus
  labels are a separate follow-up plan; this plan only adds an additive
  `/router/status` field if needed for session counts.
- No TypeScript Officina redesign; this is `vitriol-tui` (the `vitriol tui`
  binary). The embedded `vitriol-tui/src/officina/*`, `subsystems.rs`,
  `guide.rs`, etc. are not wired into `main.rs` today and are not in scope.

---

## 1. Findings that shape the design

1. **Endpoint selection is why GPU0 is invisible.** `vitriol-tui` takes
   `VITRIOL_GEN_PORT`, else active profile `[server] port` (8281 for the GPU1
   per-card config), else 8279 (`vitriol-tui/src/poller.rs:90-99`), and polls
   one base URL (`:155-239`). The live TUI process is connected only to 8281.
   It never reads `/router/status`.
2. **The data model and renderer assume one engine.** `GenSnapshot` has one
   slots vec and one totals struct (`model.rs:9-44,202-232`); `Snapshot` has
   one `gen` (`:362-373`); `ui.rs` has one Engine card and one Decode card
   (`ui.rs:178-291,451-600`); `parse_slots` drops `upstream`/`upstream_slot`.
   Only ~29 `.gen` references in `src` (mostly `app.rs`/`ui.rs`/`poller.rs`),
   so a multi-engine migration is bounded.
3. **Per-engine live token data already exists and is fresh.**
   `/slots` has `n_prompt_tokens_total`, `_processed`, `_cache`, `prompt_tps`,
   `decode_tps`, `next_token.n_decoded` (`server-context.cpp:930-935`).
   `/metrics` per engine has live gauges `prompt_tokens_inflight`,
   `prompt_live_tokens_per_second`, `decode_live_tokens_per_second`,
   `requests_processing` (`:1096-1122`) plus completed counters
   (`server-task.cpp:1526-1552`).
4. **Cumulative engine counters lag by design.** `metrics_flush_prompt` runs
   only at prompt final batch or idle (`server-context.cpp:5044-5050,5102`);
   prediction stats flush on slot reset (`:1738-1748,5111-5115`). The live
   prefill of 120k can be in flight while `prompt_tokens_total` still reads a
   two-digit number. Therefore "Now" must come from `/slots` (and live gauges),
   "Done" from `/metrics`, and the UI must label them distinctly.
5. **Router `/metrics` is flattened and lossy.** `merge_metrics`
   (`scripts/vitriol-router.py:492-581`) sums counters and takes max for
   gauges, so `prompt_tokens_inflight` and live TPS on :8279 are max of the two
   cards, not the pool total; only `requests_processing` is summed. But
   `/router/status` already has per-upstream health, URL, priority, slots,
   session count, routed counters and recent decisions (`:835-867`). It lacks
   an unexpired-session count per upstream; adding that read-only derived value
   is small and useful.
6. **Process/GPU discovery already exists.** `discover_engines()` maps local
   engine PIDs to ports from `/proc/*/cmdline` (`poller.rs:370-398`);
   `nvidia::query_processes` maps PIDs to physical GPU indices
   (`nvidia.rs`). `/props.split.device` is logical `CUDA0` for both servers
   because of `CUDA_VISIBLE_DEVICES`; physical mapping must use process/GPU
   data, not that field.
7. **The TUI layout has spare structure to repurpose.** The current top row is
   a 55/45 Engine/Decode split; the per-GPU hardware cards below already show
   both physical cards. Replacing the single top pair with two engine cards
   (one per upstream/engine) plus a one-line situation strip fits the existing
   visual language without adding a new tab.

---

## 2. Target UX (what "smart" means)

### 2.1 Dashboard skeleton

```
 [c] Caduceus  ... existing cloud-router summary ...
 Situation  2/2 engines up · 2/4 slots active (1 prefill, 1 decode) · pool prefill 238 t/s · router 2/2 · 0 warnings
 ┌ Engine gpu1 · GPU1 · :8281 · ready · pid 2266919 · uncapped ──────────────┐ ┌ Engine gpu0 · GPU0 · :8280 · ready · pid 2267839 · cap 0.65 (18/28 SM) ─┐
 │ Kintsugi-Inkling-2-Mini-12G.gguf · 24L · 48 visits · 8 full-attn       │ │ Kintsugi-Inkling-2-Mini-12G.gguf · 24L · 48 visits · 8 full-attn       │
 │ Slot 0  idle · 23/184,320 filled                                      │ │ Slot 0  task 4235 decode · 1,362 gen · 15.0 t/s · 109,403 ctx          │
 │ Slot 1  task 3783 prefill 53% · 66,081/121,639 new · 0 cached · 336 t/s │ │ Slot 1  idle · 867/184,320 filled                                      │
 │ Now    prefill 66,081 new · 336 t/s · decode —                         │ │ Now    prefill 45,312 new + 36,770 cached · 236 t/s · decode 15 t/s     │
 │ Done   33 new + 0 cached prompt · 12 generated · cache hit 0%         │ │ Done   565 new + 36,770 cached prompt · 324 generated · cache hit 98%   │
 │ Detail TTFT mean 5.2s · restore — · KV I/O —                           │ │ Detail TTFT mean … · restore … · KV I/O —                              │
 └───────────────────────────────────────────────────────────────────────┘ └────────────────────────────────────────────────────────────────────────┘
 Router :8279 up · gpu1 ready 0.3s (1 reserved) · gpu0 ready 0.4s (1 reserved) · sessions 5 · spills 1 · failovers 0
 Last route  pck:…4235 → gpu0 slot 0 · reason affinity · 12s ago
 GPU0 card (existing hardware rows + free VRAM label)   GPU1 card (existing hardware rows + free VRAM label)
 Host  24 GiB available
 (!) warnings, only when factual (e.g. "gpu0 unreachable from router", "gpu0 cap 0.65 NOT applied", "router down — showing direct :8281")
```

Exact formatting is implementation-defined, but the plan requires:

- **Per-engine card always identifies upstream name + URL + physical GPU +
  health + model + topology/cap.** For split fallback (one upstream `split`,
  4 slots), one engine card shows all 4 slots and its per-device topology/caps.
- **Every slot appears** (2 per card, or 4 for split). Active slot row includes
  global/local identity cleanly (`gpu1 · slot 1` or within the labelled card),
  task id, phase, progress, live counts and rate. Idle slots show filled/window.
- **Now vs Done are separate labels.** Now comes from `/slots` and live gauges;
  Done comes from that engine's `/metrics`. Do not present a cumulative counter
  as active work. If a value is unavailable, show `—`/`unknown`, never copy
  another engine's value.
- **Pool aggregates are computed from per-engine data, not router `/metrics`.**
  Pool live prefill/decode TPS = sum of per-engine live gauges (or slot rates
  when a gauge is absent); pool completed tokens = sum of per-engine completed
  counters; cache-hit ratio = summed cached / (summed new + cached). If one
  engine is down, show partial pool and say `1/2 engines` rather than
  pretending the pool is complete.
- **Router strip** shows router reachability, upstream health ages, per-upstream
  reserved session count (new additive status field), total sessions, spills,
  failovers, and the latest routed decision (shortened session key, upstream,
  slot, reason, age). Missing `/router/status` is an explicit warning; direct
  fallback is named as direct, not silently treated as the pool.
- **Warnings are facts, not guesses** (visible, highest priority first, capped
  so the dashboard never becomes a wall of alarms): engine down/unreachable,
  router down, `sm_cap_requested < 1 && !sm_cap_applied`, no GPU process found
  for an engine, free VRAM < 1024 MiB, config/profile mismatch. Idle is not a
  warning. No speculative "slow" or "cache bad" alarms.
- **Host and hardware facts:** GPU cards keep VRAM/util/temp/power/clocks/
  PCIe/processes; add free-VRAM text; add a compact host `MemAvailable` line
  from `/proc/meminfo` (cheap read, no new crate).
- **Responsive:** wide (>=100 cols) puts two engine cards side by side; narrow
  (80-ish) stacks them compactly. Both engine names, active token counts, and
  warnings must remain visible at 80x24; long model paths and IDs are elided,
  not overflowing. Existing Caduceus dashboard line, log sidebar toggle and
  Logs tab behavior remain usable.
- **Old per-engine detail is retained per engine**, folded into the card or a
  compact detail line: TTFT mean, cache hit %, last completed request (if log
  available), restore/checkpoint I/O (where correctly attributable), decode
  velocity history keyed per engine. Do not delete useful facts silently; if a
  detail has no source for engine B yet, mark it unavailable for that engine.

### 2.2 `--dump` one-shot mode

Add `vitriol-tui --dump` (plain text to stdout, exit 0; no TUI/ratatui init,
one poll cycle, print the Situation summary + engine cards/router/GPU lines).
This makes live verification scriptable and lets the operator snapshot the
situation without opening the interactive terminal. It must share the exact
same pure `situation`/render text model as the Dashboard so it cannot drift.
(**Verification contract:** `--dump` output contains both upstream names and
both cards' live token numbers when both are active.)

---

## 3. Architecture / data contract

### 3.1 New snapshot types

In `vitriol-tui/src/model.rs`:

```rust
pub struct EngineSnapshot {
    pub upstream: String,      // router upstream name, e.g. "gpu1"/"gpu0"/"split";
                               // direct fallback synthesizes "direct"
    pub base_url: String,      // e.g. "http://127.0.0.1:8281"
    pub priority: u8,
    pub pid: Option<u32>,      // engine process pid, when discovered
    pub gen: GenSnapshot,      // existing per-engine payload stays intact
}

pub struct RouterSnapshot {
    pub base_url: String,
    pub up: bool,
    pub upstreams: Vec<RouterUpstreamSnapshot>, // name,url,priority,up,last_ok_age_s,reserved
    pub sessions_count: usize,
    pub routed: BTreeMap<(String,u64),u64>, // upstream,local slot -> routed count
    pub affinity_hits: u64,
    pub spills: u64,
    pub failovers: u64,
    pub last_decision: Option<RouterDecisionSnapshot>,
}

pub struct HostSnapshot { pub mem_available_mib: u64 }

pub struct Snapshot {
    pub engines: Vec<EngineSnapshot>,
    pub router: Option<RouterSnapshot>,
    pub host: HostSnapshot,
    // existing gpus/gpu_processes/logs/caduceus/service/profile fields stay
}
```

Migration note: Stage 1 may temporarily keep a compatibility `gen` field (the
first engine) while existing UI compiles; Stage 2 removes it and updates the
~29 references after the multi-engine renderer is live. No permanent duplicate
source of truth.

### 3.2 Poller behavior (`vitriol-tui/src/poller.rs` + new `router.rs`)

- **Endpoint precedence**:
  1. `VITRIOL_GEN_PORT` explicitly set → **direct single-engine mode** (current
     behavior; engine synthesized with upstream `direct`; no router lookup).
  2. Otherwise `VITRIOL_ROUTER_URL` (default `http://127.0.0.1:8279`) →
     GET `/router/status` with a short timeout.
     - Success → multi-engine mode: use returned upstream names/URLs/priorities,
       optionally merge/refresh live slots directly from each engine.
     - 404/timeout/non-JSON → fall back to the current single-engine endpoint
       resolution (`server.port` from active config, default 8279). Label it
       `direct` and set a warning `router unavailable · direct :PORT`.
- **Per-engine polling**:
  - For each router upstream: if `up` is false, create a down `EngineSnapshot`
    from cached/stale status without waiting on engine timeouts; show last-ok
    age. If up, poll that upstream's `base_url` directly: `/v1/models`, `/props`,
    `/slots`, `/metrics` using existing parsers. Keep/attach the upstream name.
  - Do **not** rely on `/router/status`'s cached slots for live values if
    direct `/slots` works; direct gives fresh data and preserves local slot ids.
    (Use router status slots as immediate/bootstrap fallback if direct poll
    fails, marked stale.)
  - Bound/fan out polling so a hung engine does not delay the other engine's
    fresh data. Use parallel poll workers/threads per engine (or per-engine
    independent workers), each with the existing request timeout; never let one
    unreachable engine block the whole cycle. Skip engine calls known down by
    router status.
  - Discover `pid` per engine by matching port from `discover_engines()`; map
    physical GPU indices via the existing `gpu_processes` snapshot. Do not use
    `/props.split.device` for physical mapping.
  - Split fallback (one upstream with 4 slots) naturally becomes one
    `EngineSnapshot` with 4 slots; direct fallback one engine with its slots.
- **Router status parsing** (new `router.rs`, unit-tested against a realistic
  fixture): parse upstreams (`name`, `url`, `priority`, `up`,
  `last_ok_age_s`, optional new `reserved`), slots passthrough, sessions count,
  counters (`routed`, affinity, spills, failovers), and most recent decision.
  Tolerate missing `reserved` / partial older router fields.
- **Router additive change** (`scripts/vitriol-router.py` `status()`):
  - Add `reserved` (unexpired `session_ttl_s` affinity sessions assigned to
    that upstream) to each upstream object in `/router/status`. Reuse the
    existing unexpired-count logic; do not change routing, affinity writes,
    slot assignment or `/metrics`.
  - Update `scripts/test_vitriol_router.py` to assert per-upstream reservation
    path and backwards-compatible existing status keys; keep router tests green.
- **Host memory**: read `/proc/meminfo` `MemAvailable` into `HostSnapshot`
  (fallback 0/unknown on error).

### 3.3 Situation derivation (`vitriol-tui/src/situation.rs`, pure)

Keep all "smart" calculations pure and unit-testable, separate from drawing:

- `EngineSituation` / `PoolSituation`:
  - active slot count / total slots per engine; phase counts
    (prefill vs decode vs idle);
  - live per-engine totals derived from `/slots`: prompt new processed,
    cached, prompt total, generated current, per-phase live rate; use
    `/metrics` live gauges where present and clearly non-zero, fall back to
    slot values; never sum `n_remain` incorrectly;
  - completed per-engine totals from `/metrics`: prompt new, cached, generated,
    cache-hit %; TTFT mean; keep separate labels;
  - global pool aggregate computed as sums of per-engine live/completed values
    only; if some engines are down, flag `partial`.
- `Situation::warnings(snapshot)` returns ordered factual warnings:
  router unavailable (when direct fallback), upstream down/unreachable,
  cap requested not applied (from `SplitDeviceSnapshot`), engine process
  missing, free VRAM under 1024 MiB, model/profile mismatch, missing metrics.
  Cap warning only when data says requested < 1 and `!applied`; never warn on
  uncapped engines.
- Tests for exact numeric behavior on fixtures:
  - two engines active: live counts/labels and pool sums differ from flattened
    max; no conflation;
  - one down: partial pool, both cards present, warning;
  - cap not applied; router down; split 1 upstream/4 slots; direct fallback;
  - idle engines; unavailable metrics/log fields show `—`.

---

## 4. Stages (each ends green, committed separately)

### Stage 1 — Router-aware multi-engine telemetry foundation

Files: `vitriol-tui/src/{config.rs,model.rs,poller.rs,main.rs}`, new
`vitriol-tui/src/router.rs`; `scripts/vitriol-router.py`,
`scripts/test_vitriol_router.py`.

Tasks:
1. Router status additive `reserved` per upstream + router test. Run
   `python3 -m unittest scripts/test_vitriol_router.py -v` (37+ tests).
2. Add `config.router_url` (`VITRIOL_ROUTER_URL`, default
   `http://127.0.0.1:8279`), keep `gen_port` explicit override semantics.
3. Add `RouterSnapshot` parsing + fixtures (two upstreams, partial/older
   fields, down upstream, last decision/counters).
4. Refactor poller to fetch router status, poll each upstream directly with
   bounded parallel engine calls, populate `Snapshot.engines` and
   `Snapshot.router`; keep compatibility `gen` (first engine) so existing UI
   and tests compile unchanged this stage. Add PID/GPU mapping and host memory.
5. Direct/split/fallback tests: router success (2 engines), router missing
   (direct single), explicit `VITRIOL_GEN_PORT` bypass, split 1 upstream/4
   slots, one upstream down, malformed/partial JSON no panic.

Acceptance: `cargo test` green; existing 80 TUI tests still green (or
fixture updates only for new fields); router 37+ green; no live services
restarted; no UI behavior claim yet.

Suggested commit:
`tui: router-aware multi-engine telemetry foundation + router reserved counts`

### Stage 2 — Situation brain + Dashboard + `--dump`

Files: new `vitriol-tui/src/situation.rs`; `model.rs` (remove compatibility
`gen`, migrate ~29 refs), `app.rs`, `ui.rs`, `main.rs`, `poller.rs`; tests.

Tasks:
1. Implement `situation.rs` pure derivation/warning model + unit tests above.
2. Extend `app.rs`: decode history keyed by `(upstream, slot)` / upstream;
   slot transition history keyed by `(upstream, local_slot)` (no local-id
   collision between gpu0/gpu1); preserve existing log sidebar and Caduceus
   behavior.
3. Redesign Dashboard:
   - Situation strip (headline summary + factual warnings; warning priority
     and width-aware truncation);
   - per-engine cards (all slots, Now/Done, topology/cap, PID/GPU placement,
     model, per-engine rates; fold TTFT/cache/last/restore details in each
     card);
   - Router strip + latest route;
   - GPU cards with free VRAM; host MemAvailable line;
   - split fallback single card with 4 slots; direct fallback warning;
   - preserve log sidebar toggle, clickable Caduceus row, existing tab keys.
4. Add `vitriol-tui --dump`: run one poll cycle and print Situation + cards
   (shared text helpers with Dashboard). No ratatui init; exit 0 on poll even
   if some services down (state shown, exit code only non-zero for fatal
   argument/internal error).
5. Tests:
   - pure situation tests;
   - UI render fixture with two engines (GPU1 prefill + GPU0 decode) at
     widths 80/100/132, asserting both names, both active token lines, per-
     engine Done totals, router line, warnings; split 4-slot fixture; direct
     fallback fixture; old existing UI tests updated to the new model.
   - `--dump` formatting unit test (pure formatter).
6. Build and unit-test; verify against live stack with `--dump` (read-only)
   while both cards are active, comparing printed values with direct `/slots`/
   `/metrics` calls. Do not restart servers for this stage; the running old TUI
   stays until final verification / operator restart.

Suggested commit:
`tui: smart multi-engine situation dashboard + dump mode`

### Stage 3 — Per-engine logs and completed details (honest attribution)

Files: `vitriol-tui/src/{poller.rs,model.rs,logs.rs,app.rs,ui.rs}` and tests.

Tasks:
1. Per-engine log tails: discover each engine's stdout log path from
   `/proc/<pid>/fd/1` (only accept regular log file; fallback to primary
   `cfg.gen_log()` for the main engine). Maintain independent `LogTail`,
   decode heartbeat offsets, and completed-request/restore/perf state per
   engine; do not share mutable parser state across engines.
2. Attach per-engine `completed_requests`, `restores`, `checkpoint_io`,
   `decode_speed`/`perf` to the correct `EngineSnapshot.gen`. If an engine log
   or matching autosave journal cannot be attributed, show `—` rather than
   borrowing GPU1's data.
3. Logs tab: Engine source combines/labels engines (`gpu1 · …`,
   `gpu0 · …` or per-engine chip/selection); Slots/Events include upstream in
   the slot key and label (`gpu0 slot 0`), so cycling slot filters doesn't
   collide local id 0/1. Keep existing source number keys 1–6 working; no huge
   log view regression.
4. Tests: log path attribution, two engines with same local slot ids,
   unrelated log not attributed, per-engine completed request/restore fixture,
   log source rendering labels. Run existing log tests (`logs.rs`,
   `request_metrics.rs`, poller tail tests) + new ones.

Suggested commit:
`tui: per-engine log attribution and composite slot/source display`

(If Stage 3 proves too large for one lap, land items 1–2 and keep Logs tab
labeling as a separately committed follow-up; do not show wrong engine logs in
the meantime.)

### Stage 4 — Docs, build, live gate, report

Files: `docs/OPERATIONS.md`, `docs/CONFIG_REFERENCE.md` (TUI endpoint/env and
router status `reserved`), `docs/vitriol-router.md` (`/router/status`
reserved), `README.md` only if screenshot/text update is needed; new report
`.opencode/plans/2026-12-25-<HHMM>-smart-tui-situation-report.md`.

Tasks:
1. Document: router-aware TUI discovery (`VITRIOL_ROUTER_URL`,
   `VITRIOL_GEN_PORT` direct override), per-engine cards, Now vs Done, dump
   mode, fallback modes; update router status field docs.
2. Gates:
   - `cd vitriol-tui && cargo fmt --check && cargo test` (record exact test
     count; expected 80 + new);
   - `python3 -m unittest scripts/test_vitriol_router.py -v` (37+);
   - release build `cd vitriol-tui && cargo build --release` (use `/scratch`
     target if disk constraints; do not build in `/tmp`);
   - live verification: with two per-card engines behind router, run
     `vitriol-tui --dump` and capture both engine cards + token figures,
     compare with direct `/slots` and `/metrics` per card; verify no router
     flattening (pool live TPS is sum); verify warnings/fallback by inspecting
     direct mode via `VITRIOL_GEN_PORT=8281 --dump` and (if no disruptive
     restart) router-down behavior; do not stop production services for a
     cosmetic test.
   - restart/update the operator's TUI only with operator awareness (or leave
     a note that running TUI binary must be restarted after build/reinstall);
     commit report + docs.
3. Mark this plan DONE with report path, update task tracker to 0 remaining
   at end of GRIND lap.

Suggested commit:
`docs: smart TUI situation plan/report; router status reserved docs`

---

## 5. Invariants

- **I1 — One truth per engine; no silent single-engine truncation.** In
  router mode every upstream returned by `/router/status` gets an engine card
  (up or down). With two active upstreams, both are visible and polled.
  Pinned by parser + multi-engine UI fixture tests and live `--dump`.
- **I2 — Fallbacks preserved.** Explicit `VITRIOL_GEN_PORT` forces direct
  single-engine mode; router missing falls back to the old profile-port engine
  with an explicit `direct` label/warning; split single-upstream router mode
  renders one engine card with 4 slots (not four engines). No panic on partial
  JSON or down services.
- **I3 — Now vs Done cannot be conflated.** Active token values come from live
  `/slots`/live gauges; cumulative values from each engine's `/metrics` are
  clearly labelled Done/completed. Pool live TPS is the sum of per-engine
  values, never the router's flattened max; unavailable data is `—`, never
  copied from the other engine.
- **I4 — Composite identity.** Slots/history/logs are keyed by
  `(upstream, local_slot)`, not bare local slot id; GPU1 slot 0 and GPU0 slot 0
  never collide in state, logs, or display. Physical GPU mapping comes from
  process placement (`gpu_processes`), not `/props.split.device`.
- **I5 — Router routing untouched.** Affinity, priority, spill, session
  persistence and `/router/metrics` flattening semantics do not change in this
  plan; `/router/status` `reserved` is additive/read-only. Existing router
  tests stay green and new test pins the field.

- **I6 — Degrade gracefully / bounded polling.** One hung or down engine does
  not block or blank the other engine card or GPU hardware cards; the poller
  keeps bounded HTTP timeouts and parallel/fan-out polling; UI never panics on
  no router/direct/partial data.
- **I7 — Honest logs.** No GPU1 log lines, checkpoint events, completed
  requests or KV I/O are rendered under GPU0; if per-engine attribution is not
  available, show unavailable.
- **I8 — Layout/readability.** At 80, 100 and 132 columns, both engine
  identities, active token counts, router state and factual warnings are
  reachable/visible; no unbounded card height or clipped critical status;
  existing Caduceus click, log sidebar and Logs tab continue working.
- **I9 — No new crates / no risky engine change.** Keep the existing TUI
  dependency set (`ratatui`, `crossterm`, `ureq`, `serde_json`); no engine
  build required for this plan; no changes to `~/.vitriol/config` or live
  service units.
- **I10 — Verification gate.** `cargo fmt --check`, `cargo test` in
  `vitriol-tui`, router unittest suite, release build, and live `--dump`
  cross-check against `/slots` + `/metrics` both engines are recorded in the
  report before GRIND: DONE.

---

## 6. Risks / rollback

- **Poller latency with two engines + logs** — direct polling doubles HTTP
  calls and log tails; mitigate with parallel per-engine polling, skip down
  engines, incremental `LogTail`s, and avoid adding new per-poll `journalctl`
  shellouts. If needed, poll `/metrics` at the existing 2 s cadence and reuse
  router `/slots` only as fallback; benchmark UI refresh with both engines
  active and one simulated down (e.g., direct curl / `VITRIOL_GEN_PORT` to
  unused port).
- **Router status `reserved` semantics** — count unexpired sessions under
  `session_ttl_s` vs `affinity_ttl_s`; use the router's active-reservation
  convention (`session_ttl_s`, same as spreading) and document it; if ambiguous
  omit label or expose both names only in plan follow-up. (Default: `reserved`
  uses `session_ttl_s`, matching active spread accounting.)
- **Layout regression on small terminals** — multiple fixtures at 80/100/132
  cols and existing screenshots/tests; keep critical live rows/warnings above
  decorative detail; allow horizontal truncation only for non-critical IDs.
- **Terminal process stale** — TUI runs in operator terminal; rebuild/reinstall
  changes binary on disk but a running TUI keeps old process until restarted.
  Report note and `vitriol tui` restart required; `--dump` lets verification
  happen without touching the operator's current TUI.
- **Rollback**: each stage is a normal commit; reverting the TUI commits and
  router status field restores current behavior. No persistent state/schema
  migration; no engine/GPU cutover changes. `VITRIOL_GEN_PORT` direct override
  is a permanent rollback/opt-out for the TUI.

---

## 7. Open questions / defaults (confirm or correct at CONFIRM GATE)

1. **Dashboard focus**: default plan replaces the old single Engine+Decode top
   row with two per-engine cards (one per upstream, two slots each) and keeps
   existing GPU hardware cards + Caduceus line. Good, or prefer a single
   compact "Situation" table first?
2. **Logs depth**: include Stage 3 per-engine log attribution now, or ship
   Stage 1–2 first and defer per-engine logs? Default: include Stages 1–3 in
   the GRIND, with Stage 3 separable if it grows.
3. **Router `/metrics` labeling**: deferred to a follow-up plan (this plan
   reads each engine's existing `/metrics` directly and uses router `/metrics`
   nowhere for per-engine display). Confirm that's acceptable.
4. **Router auto-discovery**: default checks `VITRIOL_ROUTER_URL` /
   `http://127.0.0.1:8279/router/status` automatically unless `VITRIOL_GEN_PORT`
   is explicitly set. Confirm no need for a separate `VITRIOL_TUI_DISABLE_ROUTER`
   env in this pass.
5. **`reserved` counter**: default `/router/status` upstream field counts
   unexpired `session_ttl_s` sessions per upstream (matching spread). Confirm
   whether to also display longer-TTL affinity session count (recommended: no,
   keep one clear number).

Ready for **PIPELINE** (research → plan → confirm → grind) or a direct GRIND
lap after this plan is confirmed. This PLAN lap modified no files outside this
Markdown plan.
