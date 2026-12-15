---
schema: "codex-work-plan/v1"
created_at: "2026-12-15T11:30:00+01:00"
timezone: "Europe/Amsterdam"
status: "planned"
baseline_commit: "1857ce3"
supersedes: []
superseded_by: []
related:
  - ".opencode/plans/2026-12-15-1115-officina-improvements-research.md"
  - ".opencode/plans/2026-11-26-145644-officina-model-catalog.md"
---

# Officina improvements: composer scroll, unified /model, GPT + Imagen, SSH image display

## Purpose

Implement four operator-requested improvements without regressing existing Officina routing or the transcript:

1. The composer grows to a bounded height and then becomes vertically scrollable with a cursor-following window.
2. `/model` and `/models` collapse into one canonical `/model` command, and the `/models` lifecycle defects (streaming rejection, mid-turn abort, stale model header) are fixed.
3. Port GPT chat access and the Codex `imagegen` skill into Officina, with a persisted GPT/Gemini image-provider toggle and explicit provider errors.
4. Generated images are visible in Officina (bounded inline preview) and openable in a fullscreen overlay that works over plain SSH, reusing `mediapane`/`ttyimg`.

Research evidence and citations: `.opencode/plans/2026-12-15-1115-officina-improvements-research.md`.

## Approach and alternatives

### 1. Composer scrolling (Rust TUI)

Current behavior: `COMPOSER_MAX_ROWS = 8` clamps the height (`officina/tui/src/tui/layout.rs:4056-4081`) but the render path (`layout.rs:1119-1129`) draws a `Paragraph` from wrapped row 0 with no scroll offset, so content past 8 rows — including the cursor — is clipped.

Implementation:

- Add a pure composer-model helper in `layout.rs`:
  - split input on `\n` into logical lines (paste already preserves newlines, e.g. `state.rs:6818`) and build a ratatui `Text` with the `"> "` prompt and cursor cell inserted at `state.cursor`;
  - use the renderer’s own `Paragraph::line_count(width)` (already depended on for COMPOSER-1) to compute total visual rows and the cursor’s visual row;
  - return `(text, total_rows, cursor_row)`.
- Keep `COMPOSER_MAX_ROWS = 8` and `composer_box_height()` cap. Render the box with `Paragraph::scroll((offset, 0))`, where `offset` keeps `cursor_row` in `[offset, offset + visible_rows - 1]`. Clamp on width changes; reset when the draft is cleared.
- Add a compact indicator when `total_rows > visible_rows` (for example a dim `↕ {cursor_row+1}/{total_rows}` suffix in the composer border title or right edge); do not change the box height.
- Optional in the same stage: wheel events over the composer temporarily scroll the view; any edit/cursor key returns to cursor-follow. Up/Down retain their existing prompt-history behavior; cursor movement uses Left/Right/Home/End and wrapped-row edits.
- Tests:
  - ≤ 8 rows: exact render parity with current tests (`rows_are_clamped_so_the_transcript_keeps_its_space`, `composer_box_fits_a_wrapped_prompt`, `long_token_lands_on_more_than_one_physical_row` remain green).
  - > 8 rows: with cursor at end, last wrapped row and cursor cell are visible; with cursor at start, first row is visible; moving cursor back/forth updates the window; narrowing the terminal re-clamps; pasted multiline text keeps the cursor row visible; blank/short drafts stay 3 rows.
  - Indicator appears only above the cap.

Alternatives rejected: raising the cap indefinitely (squeezes the transcript; owner asked for scroll); horizontal scrolling only (loses context in long drafts); reimplementing ratatui wrapping (drifts from drawing).

### 2. Unified `/model` and model-switch lifecycle fixes

Current split: Rust TUI local `model` (`state.rs:4669`, `local_dispatch` `state.rs:4780-4805`, modal at `layout.rs:1984+`) vs pi extension `models`/`providers` (`officina/.pi/extensions/model-catalog/index.ts:254-271`). Sorted command candidates put `/model` before `/models` (`state.rs:4690-4740`), and `/mod` is ambiguous (`expand_unique_command`, `state.rs:4919-4934`).

Implementation (option A from research — one `/model` backed by `model-catalog`):

- **Rename the extension command** `models` → `model` in `model-catalog/index.ts`; keep `providers`. Update descriptions/tests (`catalog.test.ts` currently asserts `commands.get("models")`).
- **Support direct switch args** in the extension handler: if `args` matches `provider/id` and resolves in the available catalog, call `chooseModel` directly (preserving today’s `/model provider/id`); otherwise treat args as the picker’s filter/initial query.
- **Remove the TUI local `model` command** from `AppState::LOCAL_COMMANDS` and delete the unused local picker code/state (`models_open`, `models_filter`, `models_sel`, `models`, `render_models_modal`, `filtered_models`/`model_group_identity` if no other consumers). Ensure `/model` is no longer intercepted by `is_local_command`; it must flow to pi as an extension command. Update `model_command_opens_picker_or_switches_directly`, `expand_unique_command` tests (`/models` no longer exists; `/mod` becomes unique → `/model`), the local-command advertisement test (`state.rs:8973-9030`), `session-panel` hints, `docs/officina-guide.md`, and `/help` text.
- **Route extension slash commands through `Prompt` while streaming.** In `mod.rs:2552-2585`, before sending `Steer`/queueing a held message, detect an exact slash command that is an extension command from `state.commands` (`source == "extension"` or matching pi’s extension command list) and send it via `RpcCommand::Prompt` even if `is_streaming` is true. Pi executes extension commands immediately during streaming (`agent-session.js:1656-1663`); its `steer()` path rejects them (`agent-session.js:1770-1850`). Unknown/ordinary text and non-extension slash commands keep current streaming behavior. Extract the routing decision into a pure helper with unit tests (streaming + `/model` → `Prompt`; streaming + text → `Steer`; streaming + local command → local dispatch; streaming + unknown slash → existing behavior).
- **Never abort a turn on switch.** `model-catalog.chooseModel` already awaits `ctx.waitForIdle()`; add a visible notice when busy (e.g. “waiting for current turn to finish before switching model…” using `ctx.isIdle()`) so the dialog does not appear to hang. Because local `/model` is removed, no TUI path sends `SetModel` directly from the picker. Heal auto-switches remain unchanged.
- **Refresh TUI model state after extension-driven switch.** In `handle_response`/main loop (`mod.rs:704-709`), when a `prompt` response has `data.disposition == "handled"` request `GetState` only (do NOT call `GetMessages`, whose handler appends without clearing and would duplicate the transcript). Add a test that a handled prompt triggers a `GetState` request and that the header updates from the response (`a_get_state_response_republishes_the_model_header` already covers state consumption).
- **Tests / acceptance**: one `/model` candidate; `/mod` completes uniquely to `/model`; streaming `/model` opens the picker without an “cannot be queued” error; choosing while idle switches immediately; choosing while streaming waits for settle then switches without aborting; header reflects new model right after selection; `/model provider/id` still switches; `/providers`, recents, Auto-route, `caduceus-exact` behaviour unchanged.

Alternatives rejected: keeping `/models` and deleting `/model` (diverges from pi’s standard `/model` name and docs); keeping both (owner explicitly asked to remove one; leaves divergent semantics).

### 3. GPT chat + imagegen skill + provider toggle

Current state: Codex/Civilis credentials live in `~/.codex/auth.json` (ChatGPT OAuth, client id matches pi’s `openai-codex` OAuth flow and carries `chatgpt_account_id`); `~/.pi/agent/auth.json` is empty; `~/.vitriol/officina/env` has neither `OPENAI_API_KEY` nor `GEMINI_API_KEY`. Pi already exposes `openai-codex` and `openai` providers, but the Rust TUI has no `/login` UI. Pi has `ModelRegistry.generateImages` and extension `ProviderConfig.images`, but only OpenRouter image models built in. The Codex `imagegen` skill (`~/.codex/skills/.system/imagegen/`, Apache-2.0) is not in Officina.

Implementation stages:

**3A. GPT chat auth bridge (small, explicit command).**
- Add a new extension (or a command in a small `auth-bridge` extension, loaded like other `.pi/extensions/*`): `/codex-import-auth`.
  - Reads `~/.codex/auth.json` only; validates it has ChatGPT OAuth tokens and extracts `accountId` from the access-token JWT claim `https://api.openai.com/auth.chatgpt_account_id` (same shape as pi’s `openai-codex` OAuth credential).
  - Writes provider `openai-codex` into `~/.pi/agent/auth.json` as `{type:"oauth", access, refresh, expires, accountId}` (mode 0600, lock/merge preserving other providers, backup before change, never print tokens), only after asking/confirming and only if `openai-codex` is not already present (or with explicit overwrite flag).
  - Prints the refresh-rotation warning: pi and Codex CLI may both rotate the same refresh token; prefer signing in separately if both are used heavily. If the operator prefers, document the fallback: run pi interactively once (`pi` → `/login openai-codex` or `/login openai`) to populate pi’s auth store.
  - Verify with `pi auth check --provider openai-codex` and with `/model` showing GPT models (e.g. `gpt-6.1-sol`/`gpt-6-*`) from `openai-codex`; test the import function with temp `HOME` fixtures and JWT fixtures (no live token in tests).
- Do not silently import credentials on startup; auth is an explicit operator action.

**3B. `imagegen` extension — provider adapters + toggle.**
- New `officina/.pi/extensions/imagegen/`:
  - `index.ts` registers the `image_generate` tool (TypeBox params: `prompt`, optional `provider: "gpt"|"gemini"`, `reference_paths`, `size`/`aspect_ratio`, `quality`, `background`, `output_format`, `out_path`, `save_dir`), `/image-provider [gpt|gemini]` (bare opens picker dialog; persists choice), optional `/image <prompt>` convenience command.
  - `config.ts`: persist provider to `~/.vitriol/officina/image-provider` (plain `gpt`/`gemini` line, atomic write; env override `OFFICINA_IMAGE_PROVIDER`; default `gpt`). Pure read/write/normalize functions + tests; corrupt file falls back to default with a notice, never silently changes provider mid-call.
  - `providers/gpt.ts`: adapter with injectable `fetchImpl`.
    - Auth/model mode order: (1) `OPENAI_API_KEY` → Images API `POST https://api.openai.com/v1/images/generations` (and `/v1/images/edits` multipart for `reference_paths`), default model configurable via `OFFICINA_GPT_IMAGE_MODEL` (start with `gpt-image-2` from the skill until a live probe confirms current `gpt-image-2.5-*`/`2.6-*` entitlement); request fields `prompt`, `model`, `n`, `size`, `quality`, `background`, `output_format`; parse `data[0].b64_json`. Never silently downgrade models.
    - (2) ChatGPT/Codex OAuth fallback experiment: if no API key and a ChatGPT OAuth credential exists, probe Responses API `image_generation` (`tools:[{type:"image_generation", model:...}]` on `api.openai.com/v1/responses` or the Codex backend), parse `output[].type=="image_generation_call".result`. If the entitlement/endpoint fails, return an actionable error (set `OPENAI_API_KEY` or sign in), do not silently use another provider.
  - `providers/gemini.ts`: adapter with injectable `fetchImpl`. `POST https://generativelanguage.googleapis.com/v1beta/interactions`, headers `x-goog-api-key: $GEMINI_API_KEY|$GOOGLE_API_KEY`, `Content-Type: application/json`, `Api-Revision: 2026-05-20`; default model `gemini-nano-banana-3` (configurable `OFFICINA_GEMINI_IMAGE_MODEL`); body `{model, input:[{type:"text",text}, ...reference image blocks {type:"image", mime_type, data}], response_format:{type:"image", mime_type, aspect_ratio, image_size, background}}`; parse `output_image.data` and/or iterate `steps[].content[]` for multiple images. Missing key → actionable error.
  - `store.ts`: decode base64 → validate magic bytes (PNG/JPEG/WebP), enforce max bytes, read dimensions from headers (simple PNG/JPEG/WebP parsers), choose non-destructive filename (`output/imagegen/<slug>.png`, `-v2` on collision) or explicit `out_path`; atomic temp+rename; never overwrite unless explicit; return relative/absolute path, mime, dimensions, provider, model, revised prompt.
  - Tool result: text with provider/model/prompt/path + `details.image = {path, mime, width, height, provider, model}`; do not embed `{type:"image"}` in the model context by default (avoids paying vision tokens every turn); model can `read` the saved image if it wants to inspect it. Keep error results `isError: true` with honest reasons.
  - Security: keys only in env/auth store; never log/echo keys or full headers; cap response size/timeouts; bounded reference file reads; no URL references (local paths only in first pass); offline tests use mocked fetch.
- Skill port: place adapted skill at `officina/.pi/extensions/imagegen/skills/imagegen/SKILL.md` + `LICENSE.txt`; register via `pi.on("resources_discover", () => ({ skillPaths: [skillDir] }))` so it loads in every project the TUI carries extensions into. Adapt the Codex skill’s workflow (structured prompt schema, transparency/size guidance, generate/edit rules, report path + prompt + provider) to Officina’s `image_generate`/`/image-provider` names and GPT/Gemini toggle. Add attribution to `officina/THIRD_PARTY_NOTICES.md` (Apache-2.0).
- Update `docs/officina-guide.md` with `/image-provider`, `image_generate` tool usage, auth setup, and output locations.
- Tests:
  - Provider parsing/request/error unit tests with mocked fetch (PNG/JPEG response, 401, 429, malformed JSON, Gemini multi-image, reference images).
  - Config persistence/env override/corrupt file tests.
  - Store collision/atomic write/magic/size cap tests; no secrets in tool text.
  - Tool registration smoke test with a fake `ExtensionAPI`; `npm run typecheck`; extension boundary test (must not import other extensions, only `_shared/*` if needed).
- Acceptance: `/image-provider` toggles and persists; with a configured key/token each provider writes a valid image into `output/imagegen/` and reports path/provider/model/prompt; missing credentials produce one clear message; no provider silently switched.

### 4. TUI image display + overlay preview (works over SSH)

Current TUI has no image entry type; tool results are text only (`mod.rs:4452-4504`), tool click hitboxes exist (`layout.rs:681-718`, `mod.rs:3733+`), `suspend_external` already leaves/restores the alternate screen (`mod.rs:536-570`), `ansi.rs` parses truecolor SGR, and the host already ships `mediapane`/`ttyimg`/`preview-image`.

Implementation:

- Add `ChatEntry::Image` (or image metadata attached to the tool entry plus a dedicated rendered block) with fields: `path: PathBuf`, `mime`, `width`, `height`, `provider`, `model`, `preview: Option<ImagePreviewCache>`. In `handle_event` `tool_execution_end`, read `result.details.image`; after `tool_end`, append a `ChatEntry::Image` when present. Replay (`get_messages` `toolResult`) also reads `details.image` and appends the same entry for resumed sessions.
- Render:
  - Generate a bounded inline preview once per `(path, width, mtime)` by running `ttyimg --cols <min(width-2, 80)> --rows <bounded, default 18> <path>` via `std::process::Command` with timeout; parse its ANSI lines with `ansi::parse_line` and store in the entry cache. If `ttyimg` or ImageMagick is missing or fails, render a compact card: `[image] <path> · <WxH> · <provider/model>` (never crash the transcript).
  - Cap preview rows and account for them via `chat_lines`/`line_entries` like any other entry; clear/recompute on width change; keep `line_entries` accurate for scrolling and hitboxes.
  - Add `image_hitboxes: Vec<(u16, u16, usize)>` in `layout.rs` alongside thinking/tool hitboxes; click on an image block sets `state.image_suspend = Some(preview argv)` (see below).
- Fullscreen overlay/click:
  - Add `image_suspend: Option<Vec<String>>` to `AppState` and handle it in `run_loop` after input exactly like `editor_suspend`/`caduceus_suspend` (`suspend_external`), then redraw. Prefer argv `["mediapane", "tty", <path>]` when `mediapane` is on PATH (its `have_graphics` uses `kitten icat` on kitty and `ttyimg` over plain SSH/tmux); else `["preview-image", <path>]`; else show a notice with the path. The image card text includes the plain path so copy/export remains portable.
  - Add a `/image-preview <path>` local command (and advertise it in `LOCAL_COMMANDS`/help) for keyboard use outside a click; validate path exists/readable and size cap.
  - Defer OSC 8 hyperlinks: crossterm 0.29 has no hyperlink command, `strip_ansi` removes OSC, and `file://` links break over plain SSH. The click-to-preview overlay provides the "clickable/display somehow" behavior without terminal-specific escapes; document `kitten ssh` as the way to get native Kitty graphics when desired.
- Tests:
  - `tool_execution_end` with `details.image` creates an image entry and preserves tool text; replayed `toolResult` with details does the same; no image details → unchanged.
  - Layout renders the card fallback when preview generation fails (inject a fake/preview-disabled seam; no real subprocess in unit tests); preview ANSI parses to colored spans; width change invalidates cache; hitbox ranges cover the image rows (separate from tool/thinking hitboxes).
  - Mouse click on image hitbox sets `image_suspend`; `/image-preview` rejects missing/oversize paths with a diagnostic; suspend restores alt screen path is exercised through the existing suspend tests (or extracted argv-builder unit tests).
  - Document in `officina/docs/officina-guide.md`.

## Scope and documentation

Touched areas:

- Rust TUI: `officina/tui/src/tui/{layout.rs,state.rs,mod.rs}`, plus tests in those files; `officina/docs/officina-guide.md`.
- Pi extensions: `officina/.pi/extensions/model-catalog/{index.ts,catalog.test.ts}`; new `officina/.pi/extensions/imagegen/` (+ skills/LICENSE); new `codex-auth` extension (or equivalent small extension) + tests; `session-panel` hints; `.pi/extensions/NOTICE`/`officina/THIRD_PARTY_NOTICES.md` attribution.
- Documentation: `/help` command table (generated from `LOCAL_COMMANDS`), `officina/docs/officina-guide.md` (`/model` replaces `/models`, `/image-provider`, `/image-preview`, GPT auth setup).
- No engine changes, no provider billing changes, no deletion of user credentials or Codex auth file (import only copies/merges into pi auth with backup).
- Install gate (AGENTS.md): after Rust TUI changes, run `cargo test` + `cargo fmt --check`, rebuild `cargo build --release`, copy to `~/.local/bin/officina`, and confirm the visible behaviour in the running TUI.

## Invariants

1. **Composer parity under the cap** — drafts with ≤ 8 visual rows render identically to today (same 3-row minimum, same wrapping, same box height). Pinned by existing `composer_wrap_tests` and a new golden render fixture for a short prompt.
2. **Composer cursor visibility above the cap** — for any draft taller than 8 visual rows, after any edit/cursor move/width change the cursor row is inside the rendered window and the window offset is clamped to `[0, total-8]`. Pinned by new tests in `layout.rs` (long unbroken token, long prose, pasted multiline, narrow width).
3. **Single model command** — exactly one discoverable model picker command named `model`; `/mod` uniquely expands to `/model`; `/models` no longer exists; the local `/model` interception is gone. Pinned by command-table tests in `state.rs` and `catalog.test.ts`.
4. **Model switch never silently aborts** — a model selection started during streaming does not abort the in-flight turn; it either waits for settle or cancels only after explicit confirmation. Pinned by extension/TUI unit tests for the wait-for-idle path and the prompt-routing helper.
5. **Immediate model truth** — after a handled `/model` picker selection, the TUI requests `GetState` and renders the selected model without requiring a completed turn; transcript entries are not duplicated (no `GetMessages` on handled prompt). Pinned by a `handle_response` test.
6. **Route parity** — `/providers`, recents, Auto-route, exact `caduceus-exact` routes, `officina/lapis`, `officina/nimbus`, and budget/cooldown policy behave unchanged on the same inputs. Pinned by the existing `model-catalog` tests plus a new `/model` parity matrix/golden fixture.
7. **Explicit image provider** — the selected image provider is persisted and never silently switched by a failed call or missing credential; missing credentials return an actionable error. Pinned by `config.test.ts` and provider adapter tests.
8. **Credential safety** — imported/used tokens and API keys never appear in tool output, notices, logs, or TUI facts; codex auth import preserves the original file and is explicit/confirmed. Pinned by unit tests with fixture secrets and a canary assertion on messages.
9. **Image artifact contract** — generated images validate magic bytes/size cap, are written atomically and non-destructively, and return a path + metadata; existing user files are never overwritten without explicit `out_path`. Pinned by `store.test.ts`.
10. **Terminal-safe image display** — image rendering never panics on missing decoders/oversized data, reserves exactly the rows it draws, keeps hitboxes aligned with `line_entries`, and restores the alternate screen after overlay preview. Pinned by layout/hitbox tests and existing suspend tests.

## Verification

- Stage 1: `cd officina/tui && cargo test` (new composer tests + existing wrap tests), `cargo fmt --check`; manual check in a terminal with a 10k-char draft and resized width.
- Stage 2: `cd officina && npx vitest run .pi/extensions/model-catalog && npm run typecheck`; `cd tui && cargo test`; manual: `/mod` completion, `/model` picker while idle and during streaming (no error/abort, header switches), `/model provider/id` direct switch, `/providers`.
- Stage 3: `cd officina && npx vitest run .pi/extensions/imagegen .pi/extensions/codex-auth` (mocked fetch/auth), `npm run typecheck`, extension boundary test; `pi auth check --provider openai-codex` after explicit import; live smoke: `/image-provider gemini` + generate with key, `/image-provider gpt` + generate with key/token; validate saved PNG and reported path; verify missing-key error path and no secrets in output.
- Stage 4: `cd officina/tui && cargo test`; manual: click generated-image block in kitty and via `ttyimg` fallback/plain SSH; `/image-preview <path>`; confirm transcript scroll/hitboxes and alt-screen restore; `cargo fmt --check`, release build + install gate.
- Regression gates: full `npm test` (existing unrelated known baseline failures documented in research; compare against baseline), `cargo test` all TUI tests, boundary test, Praetor `validate --warn` on touched paths if configured.

## Open questions / assumptions

- Default GPT image model: the Codex skill defaults to `gpt-image-2`, while current OpenAI docs list `gpt-image-2.5-sunburst/flare` and `2.6`. Plan keeps it configurable and starts with the skill default until a live entitlement probe confirms newer models; the probe is part of Stage 3B verification, not a block for mocked implementation.
- ChatGPT/Codex OAuth image-generation entitlement is unproven: Stage 3B must probe Responses `image_generation` with the ChatGPT credential before relying on it; `OPENAI_API_KEY` Images API is the guaranteed fallback.
- Importing `~/.codex/auth.json` into pi’s `openai-codex` credential is probable (same client id/claims) but refresh-token rotation is a real risk if both clients run often; the plan makes import explicit and documents independent pi login as the safer alternative.
- OSC 8 hyperlinks and native Kitty inline graphics are intentionally deferred; they are optional follow-ups after the click-overlay + `ttyimg` block-art path works over SSH.
