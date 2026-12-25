# PLAN — Per-slot progress display + log-noise reduction, without removing timing data, and output-length cap removal (2026-12-25 14:10)

- Status: **DONE (2026-12-25 14:40)** — W1–W4 executed, deployed, verified; report
  `.opencode/plans/2026-12-25-1440-slot-progress-logs-and-output-caps-report.md`.
  Commits `be6834c` (engine), `e4172e9` (TUI), `c14d591` (officina),
  caduceus-standalone `4f35275` (catalog).
- Inputs: `.opencode/plans/2026-12-25-1245-hardening-and-dashboard-research.md` §2.6
  (log noise), §2.7 (output caps), §4 (dashboard architecture and data sources);
  operator direction 2026-12-25: "keep print timing for the gauges and calculations to
  work, but we can just update that one line in the dashboard for each separate slot
  unless the full logs are expanded. I believe KoboldCPP does it that way."
- Scope: engine log emission cadence + TUI/Officina log displays (per-slot progress
  row, full detail on expand), engine timing data keeps flowing for gauges/calculations,
  and optional removal of artificial output-token caps at Officina/Civilis layers.
- Constraint reminder: only markdown now (PLAN); no benchmarking; keep
  `alias = Lapis Occultus`; restarts only at idle windows; scratch ports 8382–8385.
- Baseline `main` @ `8ac6c99` (engine `ad2c017`, `5f7b6c4`, router `0d70153`).

## 0. What we observed (evidence)

### 0.1 Log flood vs. signal (live 2026-12-25 12:20–12:25)

- `/tmp/opencode/vitriol_gen.log`: 474 lines, 428 are `I slot print_timing` (440 `I slot`).
- GPU0 `~/.vitriol/logs/vitriol_gen.log`: 241 lines, 179 `print_timing`.
- Useful lines: 22 `W srv` + 6 `I srv` + 2 `I cmn` on GPU1, 15 `W srv` + 6 `I srv` on
  GPU0 (skipped Responses tools, disk fetch, override notes) — buried under chunk/3s
  progress lines.
- Producer: `engine/tools/server/server-context.cpp`
  - `print_timings_pp()` `:671-683` — emits `prompt processing, n_tokens = …, progress = …,
    t = … s / … tokens per second` every decode iteration (called at `:4087`) once prompt
    time ≥3 s; a 60k prompt yields ~230 lines.
  - `print_timings_tg()` `:650-668` — emits `n_gen = …, tg = …, tg_3s = …` every ≥3 s
    after `n_gen ≥ 100` (`:4558,4722`); a 1,900-token generation at 2 t/s yields ~180 lines.
  - `print_timings()` (final totals) stays 4–7 lines per task (`:685-…`, call sites
    `:3693,4558,4714`).
- **Why keep `print_timing`**: consumers parse these exact log lines for live gauges and
  request metrics:
  - `vitriol-tui/src/poller.rs` — `parse_decode_t_s` (`:608-634`, `eval time = …` final),
    `parse_decode_speed` (`:541-590`, live heartbeat marker; uses `last_offset` guard +
    `DECODE_SPEED_SANITY_CAP`), `parse_perf`; `LogTail::record` (`:748-849`) feeds
    `request_metrics.rs` (`CompletedRequest` from `prompt eval time =` and `eval time =`,
    `:41-113`), `slot_tails` (`crate::logs::slot_id`), `slot_entries`.
  - `officina/.pi/extensions/_shared/vitriol-log.ts` — parses `prompt processing`,
    `n_gen =`, `eval time =`, `draft acceptance =`, `stop processing|release` from the last
    96 KiB, yielding a task snapshot (prefill progress/tps, decode gen/tps/tg3s, eval tps,
    draft acceptance); consumed by `vitriol-decode/index.ts` (`◈ log task N · …`) and
    `_shared/vitriol-log.test.ts`.
  - `officina/tui/src/tui/heal.rs`, `mod.rs`, `state.rs` read engine `/slots`, `/props`,
    `/metrics` (not log text).
- TUI Log tab: `vitriol-tui/src/ui.rs::render_logs` (`:819-920`) renders ALL lines for
  the active `LogSource` (`Engine`/`Slots`/`Service`/`Autosave`/`Events`/`Caduceus`),
  `render_log_entries` with `filtered_lines(verbose)` (`:873-955`), `logs_verbose` Detail
  toggle; no per-slot collapsing — repeated `print_timing` lines fill the view.
  `LogSource::Slots` (`app.rs:281-310`) already filters by `log_slot` but still shows
  every chunk line; sidebar log (`log_sidebar`, `render_logs(..., compact=true)`)
  also streams them.

### 0.2 Output caps (if included in this lap; §2.7 research)

- Engine defaults `n_predict = -1` (`engine/common/common.h:464`), generation stops at
  EOS or slot window (`ctx_shift=false` default; `server-context.cpp:2196-2205,3413-3420`);
  `-c 368640 --kv-unified-per-slot 184320` per slot.
- Artificial caps: Officina `resilient-default/index.ts:1232` (`lapis` virtual
  `maxTokens: 4_096`), `llama-cpp-provider/config.ts:132-134` `engineMaxTokens` 16,384
  for ctx ≥32k (apply at `index.ts:229,290,393`); pi-ai clamps request to
  `model.maxTokens` (`pi-ai/dist/api/simple-options.js:26-37`,
  `openai-completions.js:534-537`), Anthropic shim defaults `max_tokens=4096`
  (`server-chat.cpp:824-828`), Civilis catalog `catalog_model` omits
  `max_output_tokens`/`max_tokens` for `civilis-vitriol` (`gateway.rs`).
- Tests today: `officina/.pi/extensions/llama-cpp-provider/engine-max-tokens.test.ts`
  (asserts 16,384/4,096), `progress.test.ts`, `config.test.ts`; `vitriol-tui` parsers
  have log-format tests in `poller.rs` (fixtures `:1087-1240`) and `request_metrics.rs`.

## 1. Goals

1. **Keep every timing datum** that drives gauges/calculations (`eval time`,
   `prompt eval time`, `n_gen`, `prompt processing`, `draft acceptance`) — no parser
   break, values stay fresh for the live decode-speed heartbeat/TUI gauges/Officina
   decode band.
2. **Stop the flood**: at most one dynamically updated per-slot progress line/row while
   expanded in the TUI Logs view (KoboldCPP-style: one line per slot that gets replaced,
   full log only when expanding/Detail), with engine-side cadence reduced to a
   configurable cadence (default ~1 line per slot per 5–10 s or 10% progress), plus
   optional suppression toggle.
3. **Per-slot progress visibility in the Dashboard** from `/slots` + latest timing facts
   (prefill phase %, processed/cached, tps; decode gen count, tps/tg3s, remaining).
4. **Output caps removed** where feasible (§0.2), keeping context-window safety and
   remote-provider behavior.

## 2. Design

### 2.1 Engine log emission (keep data, lower line count, no semantic change)

File: `engine/tools/server/server-context.cpp` (plus optional `common/common.h`/`arg.cpp`
env knob), tests under engine (`test-chat` or new `test-slot-log`?), and scripts.

- **Keep the exact line formats** for all existing consumers on a **heartbeat cadence**:
  - `print_timings_pp` (`:671`) — still emits `prompt processing, n_tokens = …, progress = …,
    t = … s / … tokens per second` but **throttle** to once per ~5 s OR when progress
    (0..1) advances ≥0.10, and always emit the final chunk line when `progress ≥ 1.0`
    (so parsers/TUI finish). Implementation: per-slot `t_pp_last` timestamp + `pp_last_pct`
    fields initialized at task launch; default interval env
    `VITRIOL_LOG_PP_INTERVAL_MS` (default 5000, 0 restores per-iteration), pct step
    `VITRIOL_LOG_PP_STEP` (default 0.10). `SLT_INF` stays at `I slot print_timing`.
    Guard: only emit from the slot owning the batch once per decode iteration (existing
    call site is per slot already).
  - `print_timings_tg` (`:650`) — keep `n_gen = …, tg = …, tg_3s = …` (consumed by
    `vitriol-log.ts DECODE`) but throttle from 3 s to e.g. 5 s via
    `VITRIOL_LOG_TG_INTERVAL_MS` (default 5000), and keep the existing `n_gen ≥ 100`
    gate (the `vitriol-decode` widget's live tps relies on these + engine `/metrics`;
    not removing).
  - `prompt eval time =` / `eval time =` / `total time =` / `graphs reused =` in
    `print_timings()` remain untouched (request_metrics + gauges).
  - `decode heartbeat` line: locate emitter (`grep "decode heartbeat"` in engine) and keep
    (TUI `parse_decode_speed` marker) — throttle only if it currently fires per token
    (check; if so, 1/s).
  - Do **not** move lines to DBG by default (would hide data from `logs_verbose` and
    Officina). `--verbose` (`params_base.verbosity` / `LLAMA_LOG_DEBUG`? the server's
    `-lv`) can still show everything.
- **One-line live state per slot**: add a single-line progress event/line updated in
  place conceptually:
  - Engine cannot rewrite a log file line; instead emit the throttled heartbeat line
    (above) with task/slot prefix, and expose authoritative live state on `/slots`
    (existing fields + `prompt_phase`, `n_prompt_tokens_processed`, `n_prompt_tokens_cache`,
    `n_decoded`, `n_remain`, `n_ctx`; already present except maybe phase; derive phase
    from `is_processing && n_decoded == 0` → `prefill`, else `decode`).
  - Optionally add `VITRIOL_LOG_TIMING_MODE=full|throttled|off` (default throttled;
    `off` suppresses `prompt processing`/`n_gen` lines only after first/final so parsers
    still see completion lines). Keep names documented in `docs/CONFIG_REFERENCE.md` and
    a single fingerprint line `logtiming=throttled/…`.
- **No loss for gauges**: TUI `parse_decode_speed` still sees a beat at least every 5 s
  while generating (its freshness window in `poller.rs`? check `DECODE` staleness: the
  `live_decode` uses `busy` flag from `/slots` to keep last live t/s — `:129-136` keeps
  `last_live_t_s` when `busy` true, so 5 s cadence is fine). `officina vitriol-log`
  caches tail 96 KiB/400 ms; 5 s lines keep the tail well within bounds. Draft lines
  are per-task final only (`print_timings()`), unchanged.
- **Tests**: engine unit test for the throttle function if extracted into a pure helper
  (e.g. `should_emit_slot_progress(now_us, last_us, pct, last_pct, interval_ms, step)`
  in `slot_log.h/.cpp` or directly in `server-context.cpp` anonymous namespace) — cases:
  first emit, spacing <interval suppressed, ≥step advances emit, final 1.0 always emits,
  env 0 restores per-iteration, `n_gen<100` unaffected (existing behavior via tg helper).
  Update `scripts/test-banded-unified.sh`/`test-pure-append.sh` if they grep progress
  lines (they grep `use_pos=1`, errors, `forcing full prompt` — check for
  `prompt processing` matches; none required).

### 2.2 Dashboard/TUI: one live line per slot, full logs on expand (KoboldCPP-style)

- **`vitriol-tui` Logs tab**: default view **compact per-slot rows**: group `print_timing`
  lines by slot/task and keep only the latest per slot (one line showing
  `#0 task 127 · prefill 74% · 61,467 tok · 323 t/s` or `#1 task 17579 · decode 1,925 gen ·
  1.96 t/s (3s 1.96)`), plus all non-`print_timing` lines in chronological order. Expand
  (Detail toggle / `log_sidebar` expanded / `Enter`? follow existing `logs_verbose` and
  scroll controls) shows the full unfiltered stream from the retained tail (engine file
  remains full).
  - Where: `vitriol-tui/src/logs.rs` already has `slot_id`/`compact_slot`/`strip_ansi`.
    Add `collapse_slot_timings(lines: &[String], collapse: bool) -> Vec<String>` (pure,
    testable; or map slot→last line + pass order) and/or parse into `SlotProgress` rows:
    `slot, task, phase, percent, tokens, tps, gen, tg, tg3s, done`.
  - `ui.rs::filtered_lines`/`render_log_entries` applies collapse when
    `!logs_verbose` (Concise); Detail (`V`/toggle `logs_verbose`) shows all lines as now.
    `LogSource::Slots` default also collapsed; `Engine` shows non-timing lines + one row
    per active slot (pinned top or bottom); preserve search filter.
  - Keep `app.rs::log_lines` history intact; only presentation collapses. `slot_history`
    event lines (acquire/release) remain.
  - Tests (`logs.rs` unit tests + a render/`filtered_lines` test): 200 repeated
    `prompt processing` lines collapse to 1 per slot; a release line ends the row and the
    next task starts a new row; Detail mode returns all; order preserved for warnings.
- **Dashboard engine card** (`ui.rs::render_engine` + `model.rs`): show the current
  per-slot progress from `/slots` directly (not logs):
  - extend `SlotSnapshot` with `phase` (derived: `is_processing` + `prompt_processed>0 &&
    n_decoded==0`? engine `/slots` has `n_prompt_tokens_processed`, `n_prompt_tokens_cache`
    already parsed in `pollSlots`: `prompt_processed`, `prompt_cached`), `filled`,
    `n_ctx`, `n_decoded`, `n_remain`; add derived `percent` = `filled/n_ctx` during
    prefill or generated/remaining during decode.
  - render row per slot: `Slot 0 · prefill 74% (61,467/81,327) · 323 t/s` or
    `Slot 1 · decode 1,925 gen · 1.96 t/s`; keep existing `filled/window · busy` fallback.
  - Optionally add `vitriol-tui/src/pui`? no — keep within `ui.rs` line budget and Praetor
    limits (split render helpers as needed).
- **Officina band (`vitriol-decode`)**: already renders one line from `vitriol-log`
  (`◈ log task …`); keep working with throttled 5 s lines; optionally make it pick the
  **slot the current session is pinned to** (it currently shows newest task across slots;
  can use engine snapshot slots / router affinity — out of minimal scope, note
  optional).
- **KoboldCPP reference note**: KoboldCPP's UI shows a live per-request line/status
  refreshed in place from generation state, with raw logs only in the terminal/logs
  pane; our equivalent is the collapsed per-slot row (TUI/Officina band) + engine file
  full log for Detail.

### 2.3 Output-length caps (§2.7; can be its own work package W3)

- Engine: no change needed (`n_predict=-1` already unlimited to slot window).
- Officina:
  - `llama-cpp-provider/config.ts`: make `engineMaxTokens(contextWindow)` return the
    context-derived unbounded/default: either `0`/`undefined` meaning "omit max_tokens"
    or `contextWindow` (pi `clampMaxTokensToContext` still bounds it safely to
    `context_window − input − margin`). Recommended: use `contextWindow` (no magic
    sentinel in pi) but skip sending `max_tokens` if the model is local and no explicit
    `options.maxTokens`? pi builds `maxTokens` in `buildBaseOptions`
    (`simple-options.js:26-37`) as `options.maxTokens ?? model.maxTokens`; if model
    `maxTokens` is huge (=window), request carries ~184,320 and pi clamps by input.
    Verify pi's `clampMaxTokensToContext` with 184k context and 70k input leaves room
    ~110k (`MIN_OUTPUT_WITH_RATIO_MARGIN` path) — fine. Better: set local model
    `maxTokens = 0`? pi treats 0 as falsy `options?.maxTokens` and then `clamp` uses
    room? `buildBaseOptions` `options?.maxTokens ?? model.maxTokens` → 0, then
    `clampMaxTokensToContext(...,0)` → `Math.min(0, room)=1` — BAD. So use
    `contextWindow` value (184,320) or omit `max_tokens` only via compat `maxTokensField`
    path (`openai-completions.js:534` checks `if (options?.maxTokens)`). Safer minimal
    change: `engineMaxTokens` returns `contextWindow` (`Math.max(1024, ctx)`), tests
    updated; update `resilient-default` `lapis` `maxTokens` from 4,096 to `184_320`
    (or current virtual contextWindow 262,144? it's a virtual 262k model; use 262_144
    so pi clamps to actual engine's 184,320? `lapis` route returns engine alias model
    with `contextWindow` from `/props` 184,320 after routing; virtual maxTokens only
    pre-response display; set to 262_144 or 184_320). Check `officina/.pi/extensions/
    model-catalog` clamps virtual? `resilient` route likely passes through physical
    alias model with engine's maxTokens.
  - `progress.test.ts`/`engine-max-tokens.test.ts`/`config.test.ts` expectations
    updated (16,384/4,096 → ctx-derived; keep small-window floor rule).
  - Anthropic shim `server-chat.cpp:824-828`: only set default 4096 if no max_tokens?
    for local routes drop the default? That code is for Anthropic-compatible API;
    leaving 4,096 for Anthropic clients unless `disable`; optional: if
    `params_base.n_predict == -1` omit `max_tokens` in OAI body (check downstream
    treats absent as -1; `server-common.cpp:1055,1452`). Include as small change or skip
    (not part of local Loop/Officina usage). Prefer skip; mention.
- Civilis (`caduceus-standalone/src/gateway.rs::catalog_model`): add
  `max_output_tokens` (and/or `max_tokens`) = context for `civilis-vitriol` (Codex
  models_cache lacked it) if Codex honors; rebuild+install `civilis`; test catalog
  assertion. Verify real Codex long-output behavior after (no synthetic 20k generation
  in Codex; at least unit + `GET /models` field).
- Acceptance: a local completion via engine with `max_tokens` omitted defaults unbounded
  (already); an Officina/pi request to `lapis` carries max_tokens ≈ ctx (observe via
  `OFFICINA_TRACE_MAXTOKENS`), no longer 4,096/16,384; >16k-token local generation
  doesn’t stop at old cap (write a simple `scripts/test-unbounded-output.sh` fetching
  engine `/completion` with `n_predict: -1`? already default; validate pi path via unit
  tests + `OFFICINA_TRACE_MAXTOKENS` trace), context window still stops at n_ctx.

### 2.4 Documentation/tests/CI additions

- `docs/CONFIG_REFERENCE.md`: document `VITRIOL_LOG_PP_INTERVAL_MS`,
  `VITRIOL_LOG_PP_STEP`, `VITRIOL_LOG_TG_INTERVAL_MS`, `VITRIOL_LOG_TIMING_MODE` (if
  added), and note TUI concise vs Detail logs; update `AGENTS.md` anchored summary via
  plan report.
- Tests: engine throttle helper unit tests; TUI `logs.rs` collapse tests + snapshot
  render; `poller.rs` fixtures check with 5 s cadence; `vitriol-log.test.ts` unchanged
  (same line shapes); Officina `engine-max-tokens.test.ts`/`config.test.ts` updated.
- No raw logs removed; file remains complete for postmortems (throttle only).

## 3. Invariants

- **I1 (data preserved)**: Every timing datum used by gauges (`eval time`, `prompt eval
  time`, `n_gen`, `prompt processing`, `draft acceptance`, decode-heartbeat marker) is
  still emitted; cadence changes only. Existing parsers (`poller.rs`,
  `request_metrics.rs`, `vitriol-log.ts`) pass with 5 s spacing and final chunk lines.
- **I2 (no flood / concise)**: At default settings, a 60k prompt emits ≤ ~25
  `prompt processing` lines (≤1 per 10% or 5 s) and a 1,900-token decode emits ≤ ~1 line
  / 5 s (not 3 s), while remaining readable; `VITRIOL_LOG_PP_*` env restores old
  behavior. TUI Logs concise view shows one line per active slot plus all non-timing
  lines; Detail shows all.
- **I3 (single source of per-slot progress)**: Dashboard slot rows derive from `/slots`
  (authoritative state) + latest heartbeat for tps; no duplicate timing lines per chunk
  in UI.
- **I4 (output caps)**: Local engine stays unbounded (`n_predict=-1`), request-level
  max_tokens from Officina is context-derived (not 4,096/16,384); remote/cloud provider
  behavior unchanged; engine still stops at slot n_ctx.
- **I5 (no benchmark)**: Verification by log counts, parser tests, `OFFICINA_TRACE_MAXTOKENS`,
  and small deterministic `/completion` checks — no benchmarking.
- **I6 (safe restarts)**: Engine/TUI/Civilis restarts at idle windows; no live stream
  interrupted; scratch port 8385 for GPU tests; no `/tmp` builds.

## 4. Work packages

### W1 — Engine timing-log throttle (keep formats/data) — P0

Files: `engine/tools/server/server-context.cpp` (+ optional small helper header/impl),
`engine/tests/` (throttle unit test; register in `tests/CMakeLists.txt` or add to
`test-chat` if server-context link), `docs/CONFIG_REFERENCE.md`.

1. Add per-slot throttle fields (`t_pp_last`, `pp_last_pct`, `t_tg_last`?) — `print_timings_tg`
   already uses `t_print_last` for 3 s cadence; change interval to 5 s via env
   `VITRIOL_LOG_TG_INTERVAL_MS` default 5000 (keep `n_gen ≥ 100` gate and formats).
2. `print_timings_pp`: add timestamp/pct throttle with env
   `VITRIOL_LOG_PP_INTERVAL_MS` default 5000, `VITRIOL_LOG_PP_STEP` default 0.10;
   always emit when `f_progress >= 1.0` or no prior emit; keep exact format.
3. Optional `VITRIOL_LOG_TIMING_MODE` (full|throttled|off): `full` old per-iteration,
   `throttled` default, `off` only final/low-frequency (keep heartbeat marker every 5 s?
   — check `parse_decode_speed` needs a marker line; keep `decode heartbeat` untouched
   unless found noisy).
4. Locate the "decode heartbeat" emitter (grep) and ensure it is not per-token; throttle
   to 1 s if it is (TUI/gauge depends on it).
5. Pure helper + unit tests (first emit, interval, step, final, env=0); make plain
   function in anonymous namespace or a small `slot_log.h` for `test-chat`/new test.
   Acceptance: synthetic 10 calls over 30 s at 1% steps → ~7 lines (5 s), final line
   present; existing line regex tests all pass.

### W2 — TUI per-slot live row + expandable full logs; dashboard slot progress — P0

Files: `vitriol-tui/src/logs.rs`, `app.rs`, `ui.rs`, `model.rs` (+ tests in
`ui.rs`/`logs.rs`/`poller.rs`), `officina/.pi/extensions/_shared/vitriol-log.ts` only
if needed (parser already matches; add tests for 5 s cadence fixture?).

1. `logs.rs`: add pure `visible_log_lines(lines, slot, verbose, query)` or
   `collapse_timings(lines)`:
   - identify timing lines via `slot_id` + body (`prompt processing`, `n_gen =`,
     `prompt eval time`, `eval time`, draft, `create_checkpoint`); keep one latest
     per `(slot, task, phase)` when concise; keep all non-timing lines in order;
     on `stop processing`/release drop the slot's active row (or show done summary).
   - parse fields with small regexes (mirror `vitriol-log.ts`): prefill
     `n_tokens`, `progress`, `t`, `tps`; decode `n_gen`, `tg`, `tg3s`.
2. `ui.rs`: `render_log_entries` in concise mode renders collapsed rows for Engine and
   Slots; Detail (`logs_verbose` toggle; confirm key binding) renders all lines. Sidebar
   compact log uses same collapse. Search/query still filters; count footer mentions
   hidden lines (`+N hidden — v Detail`).
3. `model.rs`/`poller.rs`: extend `SlotSnapshot` display in `render_engine` card — use
   existing fields: `is_prompt_eval()`, `prompt_processed`, `prompt_cached`, `filled`,
   `n_ctx`, `n_decoded`, `n_remain`; row:
   `Slot 0 · prefill 76% · 61,467/81,327 · 323 t/s` or `Slot 1 · decode 1,925/… · 1.96 t/s`
   where tps from latest log heartbeat (or `gen.decode_speed` for active slot; keep
   simple with stats). Tests: synthetic snapshots render expected row; no engine
   dependency.
4. Officina `vitriol-decode` band already consumes `getVitriolLogSnapshot` (newest task);
   keep; optionally select slot via `getEngineSnapshot()` pinned session slot if easy —
   not required.
5. Acceptance: live Logs concise shows 1 row per slot; Detail shows full file; Dashboard
   Engine card has per-slot percent/phase/tps; existing `cargo test -p vitriol-tui`
   passes; `npx vitest` Officina passes.

### W3 — Output-length caps removal (feasible; include unless deferred) — P1

Files: `officina/.pi/extensions/llama-cpp-provider/config.ts`, `index.ts`,
`engine-max-tokens.test.ts`, `config.test.ts`, `progress.test.ts` if expectations;
`officina/.pi/extensions/resilient-default/index.ts`; `caduceus-standalone/src/gateway.rs`
(+ test `catalog_exposes_*`); optionally `server-chat.cpp` Anthropic default.

1. `engineMaxTokens(contextWindow)`: return the context window (min floor e.g. 4,096 for
   tiny contexts) instead of 16,384 cap; update tests.
2. `lapis` virtual model `maxTokens`: 262,144 (its contextWindow) or 184,320; ensure
   routed physical engine alias re-stamp uses engineMaxTokens(new ctx).
3. Civilis `catalog_model`: add `max_output_tokens: context` (and `max_context_window`
   already) for `civilis-vitriol`; update `gateway.rs` unit test; rebuild/install
   `civilis` (commit in caduceus repo), restart at idle; verify `/civilis/v1/models`
   includes field.
4. Check `OFFICINA_TRACE_MAXTOKENS` output on a local turn; expect payloadMax ≈ 184,320
   (clamped by pi for input) not 4,096/16,384; run an engine `/completion` sanity check
   that no default output cap exists beyond n_ctx (`n_predict` omitted stops at EOS or
   n_ctx). Do not force a 20k live turn unless idle; can use scratch port 8385 with
   local endpoint.
5. Anthropic shim `server-chat.cpp:824-828`: optional follow-up; leave 4096 default for
   explicit Anthropic clients (note).

### W4 — Verification, deployment, docs/report

1. Unit/build gates:
   - engine: build test target(s) for throttle test + `test-chat`/`test-batch-alloc`
     pass; `cmake --build engine/build --target llama-server -j 12`.
   - `cargo test` in `vitriol-tui` (fmt check); `npx vitest run` in `officina`
     for changed extensions; `cargo test` in caduceus-standalone.
2. Scratch: run `scripts/test-pure-append.sh`? Optional: main check is log throttle —
   use scratch server (port 8385, GPU0 stopped) with 8k prompt + 200 tokens; capture
   log size with `VITRIOL_LOG_PP_INTERVAL_MS=5000`: assert ≤ ~6 `prompt processing`
   lines and ≤ ~3 `n_gen` lines; then `VITRIOL_LOG_PP_INTERVAL_MS=0` reproduces per
   chunk; and `officina/.pi/extensions/_shared/vitriol-log.test.ts` + TUI collapse unit
   tests pass.
3. Deploy: idle-window TERM GPU0 then GPU1 (same poll recipe; abort/report if busy
   > deadline); restart Civilis only if W3 built (user unit). Refresh logs are new per
   process (engineering: log rotation handled by process restart/truncate? current log
   path reused).
4. Live check (`/tmp/opencode/vitriol_gen.log`, GPU0 log): count `print_timing` lines
   per Codex turn vs before (expect ~5–10 vs ~300); verify TUI concise log view shows
   one row per active slot (if operator open) and dashboard engine card shows slot
   progress; verify `vitriol-decode` still shows prefill/decode tps; `/metrics` and
   request_metrics gauges unchanged.
5. Docs: `docs/CONFIG_REFERENCE.md` new env knobs + log behavior; report
   `.opencode/plans/2026-12-25-<time>-per-slot-log-progress-and-output-caps-report.md`
   with before/after line counts, test outputs, trace of max_tokens, commit refs; update
   plan status; update `AGENTS.md`? report only unless operator asks.
6. Commit separate: engine throttle + tests; vitriol-tui progress UI; officina caps +
   tests; caduceus catalog (separate repo commit); docs/report final.

## 5. Out of scope / follow-ups

- Extraction of pure `*_plan` decision modules / `/decisions` ring / `/memory` endpoint
  (from the larger hardening research §3–4) — separate plan; this plan only covers the
  slot progress display + log throttling + caps.
- `cooling/` extra TUI features; changing router policy; `VITRIOL_LOG_TIMING_MODE=off`
  may hide lines needed by Officina `vitriol-log`; default remains `throttled`.
- Remote/cloud provider max-token handling; Anthropic shim default (unless included).
- Grand unbounded-output guarantees in Codex CLI itself (catalog field only; Codex may
  still cap per turn in its own client).
- Benchmarking (not run).
