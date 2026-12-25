# Per-slot progress logs + output caps removal — execution report

Date: 2026-12-25 14:40 CET. Plan:
`.opencode/plans/2026-12-25-1410-slot-progress-logs-and-output-caps-plan.md`
(all W1–W4 completed; deployed live).

## Commits

- `be6834c` `server: throttle per-slot progress log cadence (env knobs, final prompt line kept)`
  — `engine/tools/server/slot-log.h` (new, pure throttle helpers),
  `server-context.cpp` (`print_timings_pp` / `print_timings_tg` cadence, final
  prompt line at prompt completion), `tests/test-slot-log.cpp` (new, 13 tests/28
  assertions), `tests/CMakeLists.txt`, `docs/CONFIG_REFERENCE.md` (env knobs).
- `e4172e9` `vitriol-tui: concise one-row-per-slot logs, Detail full stream, /slots progress in engine card`
  — `vitriol-tui/src/logs.rs` (`collapse_slot_timings` + tests), `model.rs`
  (`prefill_percent`, `context_percent` + tests), `ui.rs` (`filtered_lines` uses
  collapse when concise; engine/slot rows show prefill % / decode ctx %; status
  hint `Concise · one row/slot · v Detail`; tests). `cargo test -p vitriol-tui`:
  **76 passed**. Release binary rebuilt (`vitriol-tui/target/release/vitriol-tui`,
  14:54; symlink `~/.local/bin/vitriol-tui` already points at it).
- `c14d591` `officina: remove artificial output-token caps; output budget follows context window`
  — `llama-cpp-provider/config.ts` `engineMaxTokens(ctx) = ctx >= 4096 ? ctx : 4096`
  (no 16,384 cap), tests updated; `resilient-default/index.ts` lapis virtual
  `maxTokens: 262_144` (was 4_096), test checks it.
- caduceus-standalone `4f35275` `catalog: expose max_output_tokens (context window) for local and remote models`
  — `gateway.rs` catalog_model adds `max_output_tokens = context`; catalog tests pass;
  `civilis` release built and installed via rename (`~/.local/bin/civilis`,
  2026-12-25 13:55), user unit `civilis-gateway.service` restarted 14:22.

## W1 — engine throttle (data preserved, cadence lowered)

- Knobs (read once at startup): `VITRIOL_LOG_PP_INTERVAL_MS` default 5000,
  `VITRIOL_LOG_PP_STEP` default 0.10, `VITRIOL_LOG_TG_INTERVAL_MS` default 5000,
  `VITRIOL_LOG_TIMING_MODE=full` restores legacy (PP per iteration, TG 3 s);
  env `0` disables the corresponding throttle. Formats unchanged.
- `print_timings_pp(bool force_final)`: first emission, interval, step advance, and
  progress 1.0 emit; `DONE_PROMPT` transition calls `print_timings_pp(true)` so a
  final `prompt processing … progress = 1.00` line always appears (only when
  prompt time ≥ 3 s, same gate as before).
- `print_timings_tg`: interval knob replaces hardcoded 3 s; `n_gen ≥ 100` gate kept.
- `prompt eval time`, `eval time`, `total time`, `graphs reused`, `draft acceptance`
  unchanged. No `decode heartbeat` emitter exists in this tree (TUI parser handles
  absence; nothing to throttle).
- Unit test: `test-slot-log` 13 tests / 28 assertions PASS.

## W2 — TUI + dashboard

- `collapse_slot_timings(lines, enabled)`: keeps only the latest
  `prompt processing` / `n_gen =` line per `(slot, task, epoch)` (epoch bumped by a
  release line), all other lines preserved in order; Detail (`v`) returns the full
  stream. Tests: 200 prompt lines → 1 row; prefill→decode same task → 1 row; release
  ends row and next task starts new one; interleaved slots independent.
- `filtered_lines` applies collapse only in Concise; search still filters.
- Dashboard engine card: each `/slots` slot row now shows
  `prefill 76% · filled/window · N new` or `decode N gen · P% ctx` (idle unchanged
  `filled/window · idle`), so per-slot progress no longer depends on log lines.
- `SlotSnapshot::prefill_percent()` = `(cached + processed) / filled` clamped 0..1;
  `context_percent()` = `filled / n_ctx`.
- Tests at 13:54: `cargo test` 76 passed; `code` gate green (praetor advisories only
  pre-existing complexity in `ui.rs`).

## W3 — output caps

- `engineMaxTokens`: 262144→262144, 131072→131072, 32768→32768, 4096→4096,
  undefined/NaN→4096 (small floor); pi `clampMaxTokensToContext` still keeps room
  for the prompt (`simple-options.js:26-37`). `fillModelDefaults` tests updated.
- `officina` lapis virtual maxTokens 4,096 → 262,144; nimbus (cloud) unchanged.
- Civilis catalog verified live with gateway key:
  `civilis-vitriol: {context_window:184320, max_context_window:184320,
  max_output_tokens:184320}`; `deepseek-v4.1-flash: max_output_tokens:1000000`.
- Engine stays unbounded (`n_predict = -1`; stops at EOS or slot window).
- Anthropic shim default 4,096 left as-is (explicit Anthropic clients; out of local path).

## W4 — verification & deploy

- Tests: `test-slot-log` (13/28), `vitriol-tui` cargo (76), officina full vitest
  (1993 passed / 24 skipped), caduceus catalog tests (2), engine builds green,
  pre-commit praetor `NEW diagnostics: 0` on both repos.
- Engine + config deploy (14:22–14:23): restarted `vitriol-server.service` (GPU1) and
  `vitriol-server-gpu0.service` (GPU0); both active `/health ok`; 4 slots idle with
  `n_ctx=184320`; GPU0 10,168 MiB used / 1,761 free, GPU1 10,026 / 1,906 (at
  `vram_cells=131072`; later raised to 196,608 for 1350, see that report).
- Live throttle evidence (GPU0 log, task 15 / 824):
  `prompt processing` lines every ~5.5–6.6 s instead of per 256-token chunk
  (task 824: 768 tokens per line at ~127 t/s; old rate would be 3 lines per 6 s).
- Live functional probe (GPU0 slot 1, 4,723-token prompt, task 138):
  9 `prompt processing` lines including final `progress = 1.00` (old ~18), then
  `prompt eval time = … 183.52 t/s`, `eval time = …`, `total time = …`,
  `graphs reused = 24`, `release` line — all parsers intact; output non-empty.
  (Same probe ran while another slot prefilled a 100k Codex prompt, so its 1.31 t/s
  decode is contention, not a regression.)
- Codex traffic re-representation: `r2c_warn_skip` lines, `pure append accepted`,
  checkpoint messages still present; no reserve/alloc/Compute errors in either log.
- TUI binary rebuilt; a running TUI process needs a restart to pick up the new UI.

## Rollback

- Engine: set `VITRIOL_LOG_TIMING_MODE=full` for legacy cadence; TUI Option
  `logs_verbose` (v) shows full stream; revert commits `be6834c`/`e4172e9`/`c14d591`
  to restore previous caps. Civilis previous binary not backed up in ~/.local/bin;
  rebuild from `4f35275^` if needed. Config backups from the earlier deploy:
  `/scratch/vitriol-config.bak-20261225-1415`, `.../kintsugi-inkling2-mini-config...`,
  `/scratch/vitriol-gpu0-config.bak-20261225-1415`.

## Residual

- `VITRIOL_LOG_TIMING_MODE=off` intentionally not implemented (would hide lines the
  Officina widget uses when idle); only `full`/`throttled`.
- 60k-token prompts at 5 s interval still produce ~35 lines (≈6× fewer than the old
  ~230 per-chunk lines); `VITRIOL_LOG_PP_INTERVAL_MS=10000` available if quieter.
- Running TUI process picks up the new collapse only after restart.
