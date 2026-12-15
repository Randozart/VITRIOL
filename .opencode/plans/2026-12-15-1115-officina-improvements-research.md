---
schema: "research-note/v1"
created_at: "2026-12-15T11:15:00+01:00"
timezone: "Europe/Amsterdam"
status: "research"
mode: "RESEARCH"
---

# Officina improvements research — composer scrolling, `/model` unification, GPT + Imagen port, SSH image display, `/models` failure

Owner asks covered:

1. Composer should grow, then become scrollable instead of clipping/growing forever.
2. Unify `/model` and `/models` (remove `/model` or rename `/models` → `/model` and remove `/models`).
3. Port GPT + the Imagen skill from Civilis/Codex into Officina, with a GPT/Gemini image-provider toggle and image display / clickable hotlink (including over SSH).
4. Make the current `/models` path actually work — the owner reports Officina would not run inference with it.

Method: read-only inspection of the VITRIOL repo, live Officina session/routing artifacts, local Codex/Civilis install, and official OpenAI / Gemini / Kitty / pi-tui docs. Only this Markdown file was written; no code or state was changed and no live API calls were made.

---

## 1. Composer growth and internal scrolling

### What exists today

- `officina/tui/src/tui/layout.rs:4056-4081` defines `COMPOSER_MAX_ROWS = 8`, `composer_rows()` (asks ratatui `Paragraph::line_count` with `Wrap { trim: false }`, then clamps to 8), and `composer_box_height()` (`rows + 2` border).
- `layout.rs:468` uses `composer_box_height()` for the area calculation; `layout.rs:1119-1129` builds `composer_line()` and renders:
  `Paragraph::new(Text::from(vec![line])).wrap(Wrap { trim: false })` — with **no vertical scroll offset**.
- Existing tests (`layout.rs:4247-4330`) pin wrapped row counting and the clamp (`rows_are_clamped_so_the_transcript_keeps_its_space`), but never assert that the cursor / newest text remains visible once the content exceeds 8 visual rows.
- The input can contain embedded newlines (see `state.rs:6818` test input `"refactor...\nsecond line"`), but `composer_line()` treats the whole input as one ratatui `Line`.

### Finding

The box grows up to 10 rows total (8 content + 2 border), then **silently clips** the tail: `composer_rows()` stops counting at 8, but the renderer still starts drawing at wrapped row 0, so when the operator types past the cap the cursor and newest text are below the visible inner area. There is no composer scroll state, no cursor-follow offset, no scrollbar/“more lines” affordance, and no page/wheel handling scoped to the composer. This matches the owner’s “grows, but at some point it should really just become scrollable”.

### Direction and tradeoffs

- Keep the grow-until-cap behaviour (cap 8 content rows, or optionally `min(8, max(3, area.height / 4))` so small terminals don’t lose the transcript). Above the cap, render a windowed slice with `Paragraph::scroll((offset, 0))`.
- Make the offset **cursor-following** (compute the wrapped row of the cursor, not merely the final row: split on logical lines, compute `Paragraph::line_count(width)` for the prefix up to the cursor, then `offset = max(0, cursor_row - visible_rows + 1)` and clamp). This keeps `Left/Right/Home/End/Up/Down` and pasted multiline text legible.
- Expose the fact that content continues (dim `↕ N more`/scrollbar marker, or title suffix) and decide whether wheel over the composer scrolls the composer while the pointer is over it (the chat currently owns wheel scrolling in `mod.rs` mouse handler).
- Implementation notes: measure only when input/cursor/width changes (cache the prefix row count) to avoid a full `line_count` on every 90 ms redraw; `Paragraph::line_count` is available via the already-enabled `unstable-rendered-line-info` feature in `officina/tui/Cargo.toml`.
- Invariants to pin in a future plan: with content ≤ cap, rendering is byte-identical to today; at > cap the cursor row is always inside the visible window; shrinking the terminal/narrowing width re-clamps the offset; pasting 10k chars does not make the composer taller than the cap; a blank/short draft is still exactly 3 rows.

---

## 2. `/model` vs `/models`, and the reported `/models` inference failure

### Current split (two unrelated pickers)

- **Rust TUI local command `model`**: registered in `AppState::LOCAL_COMMANDS` (`officina/tui/src/tui/state.rs:4669`), dispatched by `local_dispatch()` (`state.rs:4780-4805`) to RPC `GetAvailableModels` / `SetModel`; the modal is `render_models_modal` (`layout.rs:1984+`) and key handling at `mod.rs:1644-1698`. Typed `/model provider/id` switches directly via RPC.
- **Pi extension command `models` (and `providers`)**: registered by `officina/.pi/extensions/model-catalog/index.ts:254-271`; its flow is model-first → provider/Auto-route (`browseModels`, lines 169-205), with catalog refresh (`createDiscovery`), recent-route persistence, and exact `caduceus-exact` routes (`catalog.ts`, `policy.ts`). Selection goes through `applyModel()` (`_shared/routing/apply.ts`), which is the single recorded `pi.setModel` caller and emits an `lc-route switch` event.
- **Command menu ordering**: `command_candidates_for()` merges pi's extension commands and `LOCAL_COMMANDS`, then sorts by name (`state.rs:4690-4740`), so `/model` always sorts before `/models`; `/mod` is ambiguous for `expand_unique_command()` (`state.rs:4919-4934`), so Enter autocompletes to whichever row is hovered/first (`/model`).
- Docs still present both: `officina/docs/officina-guide.md:177-183` tells the operator to use `/models` and says `/model [provider/id]` remains.

### Defects found while tracing `/models`

**D1 — Switching model through the local `/model` modal during a streaming turn aborts the in-flight request.**
Evidence: session transcript `~/.pi/agent/sessions/.../2026-12-15T09-57-57-866Z_officina-1797328667044.jsonl`:
- `09:58:34.988` user message sent on `officina/lapis`;
- `09:58:47.793` `model_change` to `opencode-go/deepseek-v4.1-flash`;
- `09:58:48.854` assistant message `stopReason: "aborted"`, `errorMessage: "Request was aborted"`, provider `vitriol` / model `Lapis Occultus` (started `09:58:35.047`, `durationMs: 13799`).
- `~/.vitriol/officina/state/events.jsonl` at `09:58:48` has `lc-local-http transport_error ... origin=http://127.0.0.1:8279 route=chat/completions`, and no `lc-route switch` event (the switch was the TUI’s direct `SetModel` path, not model-catalog’s `applyModel`).
The TUI modal calls `RpcCommand::SetModel` immediately (`mod.rs:1680-1697`), with no `waitForIdle`. By contrast `model-catalog`’s `chooseModel()` does `await ctx.waitForIdle()` before `applyModel` (`model-catalog/index.ts:128-135`). Persisting the switch should not silently destroy an in-flight answer; the operator should either queue the switch until settle or confirm that stopping the in-flight turn is intended.

**D2 — Extension commands typed while streaming are sent as `Steer`, which pi rejects.**
`mod.rs:2552-2585`: while `state.is_streaming`, every non-local command (including `/models`, `/providers`, etc.) is sent as `RpcCommand::Steer`; if a tool is running it is queued as a plain prompt instead. Pi’s steer/followUp path explicitly refuses extension commands: `_queueUserInput` calls `_throwIfExtensionCommand()` (`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1770-1850`), producing `Extension command "/models" cannot be queued...`. So `/models` cannot open its picker during a turn, while `/model` (a local modal) does open and hits D1. This is a concrete way “`/models` doesn’t work” from the operator’s point of view.

**D3 — The TUI can keep showing the old model after an extension-driven switch.**
Pi’s `model_select` event is emitted only on the extension bus and is not forwarded over RPC (the repo memory note from 2026-11-18 says the same; TUI only asks `get_state` on `agent_end`, `mod.rs:760-771`). A `/models` switch happens through the extension’s `pi.setModel`, with no `agent_end` until the next turn completes. The header, `/status`, and `model_is_lapis()` heal logic (`mod.rs:3493+`) can therefore still believe the old model is selected right after `/models`. That also makes “which model is running?” unreliable at the exact moment the operator just picked one.

**D4 — Two pickers with different semantics.**
The local modal lists `get_available_models` grouped by owner and switches immediately; the extension picker adds discovery refresh, recents, model identity grouping across providers, strict `caduceus-exact` routes, and Auto-route virtual models. Operators cannot tell which `/model`-family path they are in, and only one of them has the `waitForIdle` safety and route policy.

**What was not found:** `lc-route switch model-catalog: opencode-go/deepseek-v4.1-flash — operator selection` at `09:54:05` in `events.jsonl` shows the model-catalog `/models` path did switch successfully in the preceding session and subsequent assistant turns ran on `opencode-go/deepseek-v4.1-flash`. The failure evidence available is therefore the lifecycle seams above (busy-turn `Steer` rejection, immediate local switch aborting the active request, stale model state), not a missing command or an auth failure in the catalog.

### Options

| Option | What changes | Pros | Cons |
|---|---|---|---|
| **A (recommended)**: one `/model` owned by `model-catalog` | Rename the pi extension command `models` → `model`; remove the TUI local `model` picker from `LOCAL_COMMANDS` (or make it only handle `provider/id` direct switch and delegate bare `/model` to the extension); keep `/providers` | Aligns with pi’s documented `/model` (`pi-coding-agent/docs/slash-commands.md`), keeps refresh/recents/exact routes/Auto-route, removes ambiguity and `/mod` collision | Requires ensuring slash extension commands execute while streaming; requires TUI refresh after extension switch; docs/tests update |
| B: keep `/models`, delete `/model` | Remove local `model`; leave extension `models` | Fewer extension renames; matches current docs guide | Diverges from pi’s standard command name; muscle memory; still need streaming fix |
| C: keep both | Only fix streaming/abort bugs | Smallest diff | Two pickers with different semantics remains a UX trap; owner explicitly asked to remove one |

Additional required fixes regardless of naming:

1. **Route extension commands through `Prompt` even when `is_streaming`** (or have the TUI execute/queue the extension command itself). Pi’s `prompt()` executes extension commands immediately even while streaming (`agent-session.js:1656-1663`), because handlers manage their own interaction; the TUI should not convert them to `Steer`.
2. **Never silently abort a turn on model switch.** Either keep the extension’s `waitForIdle()` behaviour (and show “waiting for current turn to settle…”), or ask confirm before aborting.
3. **Refresh model identity after any switch.** Request `GetState` after the extension dialog/switch completes (or on `extension_ui_request` close/notify of model-catalog), not only on `agent_end`; consider forwarding/handling `model_select` via the extension bus or a lightweight RPC refresh.

---

## 3. Porting GPT and the Imagen skill from Civilis/Codex

### 3.1 What Civilis/Codex actually provides on this host

- **Civilis** is the Rust loopback Responses gateway + Ratatui dashboard in `/home/randozart/Desktop/Projects/caduceus-standalone` (`README.md`; `src/gateway.rs:1-60`): it routes Codex turns to ChatGPT, OpenCode Go, or VITRIOL on `127.0.0.1:20133`; ChatGPT requests forward to `https://chatgpt.com/backend-api/codex`, and the client supplies its own ChatGPT token (README: “Codex supplies its current ChatGPT token to the gateway”). Codex’s `~/.codex/config.toml` uses `model = "gpt-6.2-sol"` with provider `caduceus-civilis`; `~/.codex/auth.json` is `auth_mode: "chatgpt"` OAuth tokens (no `OPENAI_API_KEY`).
- On this host, `~/.vitriol/officina/env` has many provider keys but **no `OPENAI_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, or `OPENROUTER_API_KEY`**; `~/.pi/agent/auth.json` is `{}`; no `~/.gemini` or gcloud auth directory was found. So a direct API-key image path requires adding a key, while GPT chat via ChatGPT subscription needs an OAuth arrangement.
- **The Imagen/imagegen skill** is at `~/.codex/skills/.system/imagegen/` (`SKILL.md`, `references/{cli.md,image-api.md,prompting.md,sample-prompts.md,codex-network.md}`, `scripts/image_gen.py`, `LICENSE.txt` Apache-2.0). Its rules: prefer Codex built-in `image_gen` (no `OPENAI_API_KEY`, saves to `$CODEX_HOME/generated_images`, then copy project-bound assets into the workspace, never overwrite silently); CLI fallback `scripts/image_gen.py` requires `OPENAI_API_KEY`, defaults to `gpt-image-2`, supports generate/edit/generate-batch, quality/size/background/format/masks, model-specific constraints; report saved paths + final prompt + mode. This is NOT present in Officina’s skills (`officina/skills/` only has knowledge/protocols/tools; pi skill discovery roots are documented in `pi-coding-agent/docs/skills.md`: user `<agent-dir>/skills/`, project `.pi/skills`, `~/.agents/skills`, `.agents/skills`, plus extension `resources_discover`).

### 3.2 What Officina/pi already gives us

- Pi has **image models as a first-class model type**: `ImageModel`, `ModelRegistry.generateImages()`, `ModelRegistry.getAvailableOfType("image")`, docs “Use image models” (`pi-coding-agent/docs/models.md:186-203`) and codemode `models.generateImages()` (`docs/codemode.md:186-215`).
- Built-in image provider registry currently registers **only** `openrouter-images` (`pi-ai/dist/providers/images/register-builtins.js`); built-in `IMAGE_MODELS` for OpenAI/Google have no image entries (only OpenRouter’s catalog contains e.g. `google/gemini-3-pro-image`). However extension `ProviderConfig` supports `images?: Partial<Record<ImageApi, ProviderImages>>` (`pi-coding-agent/dist/core/extensions/types.d.ts:1458`) and an extension can implement `generateImages` via a custom image API, so Officina can add direct GPT/Gemini providers without waiting for pi built-ins.
- Pi’s `openai` provider (`pi-ai/dist/providers/openai.js`) supports **API key** (`OPENAI_API_KEY`) and **“Sign in with ChatGPT” OAuth** (`openai-chatgpt.js`, Responses API at `api.openai.com/v1`, scope includes `chatgpt.tokens.use.direct`); the legacy `openai-codex` provider (`openai-codex.js`) uses ChatGPT Codex OAuth (`openai-codex.js`, base `https://chatgpt.com/backend-api`, models gpt-6.1-sol etc.). Pi interactive mode has `/login [provider]` (`docs/slash-commands.md`), but the Rust TUI speaks RPC and has no login UI/command; `/login` handling lives in `modes/interactive/interactive-mode.js:2688+`. Options for GPT auth: run pi’s interactive login once to populate `~/.pi/agent/auth.json`, add an Officina login bridge/suspend flow, or (with care) import `~/.codex/auth.json` tokens — importing risks refresh-token rotation conflicts and `openai` vs `openai-codex` scope differences, so it needs an explicit experiment rather than an assumption.
- OpenAI official docs (`https://developers.openai.com/api/docs/guides/image-generation.md`): current GPT Image models include `gpt-image-2.5-sunburst` / `gpt-image-2.5-flare` and `gpt-image-2.6-*`; **Images API** `POST /v1/images/generations` and `/v1/images/edits` return `data[0].b64_json`; **Responses API** accepts `tools: [{type:"image_generation", model: ...}]` on a mainline model and returns base64 in `output` entries of type `image_generation_call.result` (multi-turn edits via `previous_response_id`/image IDs; streaming partial images available).
- Gemini official docs (`https://ai.google.dev/gemini-api/docs/image-generation`): native image generation/editing via Gemini **Nano Banana** models (`gemini-nano-banana-3`, `gemini-nano-banana-2.1`, `gemini-3.1-flash-image`, `gemini-3-pro-image`, legacy `gemini-2.5-flash-image`). REST example: `POST https://generativelanguage.googleapis.com/v1beta/interactions` with `x-goog-api-key: $GEMINI_API_KEY`, `Api-Revision: 2026-05-20`, body `{model, input:[{type:"text",text:...}, optional {type:"image",mime_type,data}], response_format:{type:"image", mime_type, aspect_ratio, image_size, background}}`; output is base64 in `interaction.output_image.data` (or iterate `steps[type=model_output].content[type=image]`). Supports transparent RGBA (`background:"transparent"` on Nano Banana 3), reference images, aspect ratios/1K–8K, SynthID watermarking. The separate Imagen page redirected to AI Studio and returned little extractable text in this fetch; the Gemini image-generation doc is the canonical current endpoint reference used here.

### 3.3 Recommended architecture for Officina

1. **One `imagegen` extension** (suggested `officina/.pi/extensions/imagegen/`), exposing:
   - a model-callable tool (e.g. `image_generate`) matching the Codex skill workflow: prompt + optional reference image paths/attachments, optional size/aspect/quality/background/format, optional explicit provider override;
   - `/image-provider [gpt|gemini]` command (picker when bare) that persists the chosen provider in `~/.vitriol/officina/image-provider` or a small JSON with versioned shape, plus `/image` convenience command if useful;
   - provider adapters behind a small `ImageProvider` interface returning normalized `{dataBase64, mimeType, width?, height?, savedPath}` so both GPT and Gemini share saving/versioning, error reporting, and TUI notification.
2. **Provider implementations**:
   - **GPT**: first choice that works without new billing setup is Responses API `image_generation` using the ChatGPT-subscription OAuth token via pi’s `openai` provider (or the legacy `openai-codex`/Codex route if verified); if that entitlement is unavailable, fall back to the documented **Images API** with `OPENAI_API_KEY` (`gpt-image-2.5-sunburst`/`flare` or configurable `gpt-image-2` per skill). Support edits via `/images/edits` (or Responses API reference images) and never silently downgrade models (preserve the Codex skill’s guardrail).
   - **Gemini**: `POST /v1beta/interactions` with `GEMINI_API_KEY`/`GOOGLE_API_KEY`; default model `gemini-nano-banana-3` (configurable to `gemini-nano-banana-2.1` / `gemini-3-pro-image` / `gemini-2.5-flash-image`); support image inputs for references/edits by base64-encoding workspace files; map `size`/aspect/background/format to `response_format`; parse `output_image.data` and multi-image `steps` output. Explicitly surface a missing key as an actionable error (no silent provider switch).
   - **Why not use Civilis directly as the image provider**: Civilis currently exposes only Responses routes and requires the client’s ChatGPT token (`gateway.rs` `x-caduceus-key` + forwarded `authorization`); it has no image-generation endpoint, and pi already has native OpenAI/ChatGPT auth plumbing. Keep Civilis as optional chat gateway if desired, not the image transport.
3. **Port the skill safely**: copy/adapt `~/.codex/skills/.system/imagegen` into a pi-discovered skill location (e.g. `officina/.pi/skills/imagegen/SKILL.md` or user `~/.pi/agent/skills/`), retaining Apache-2.0 `LICENSE.txt` and attribution. Adapt its built-in-first/CLI-fallback wording to Officina’s provider toggle and tool/command names; keep the structured prompt schema, transparency/size guidance, non-destructive naming, and “report final saved path + prompt + provider” rules. Do not copy private Codex host internals; the local skill files are the portable contract.
4. **Output handling**: save into the workspace (e.g. `output/imagegen/<slug>.png`, versioned on collision) or a configured `~/.vitriol/officina/generated-images/` for preview-only; never leave a project-referenced asset only in a cache dir; return path + dimensions + provider/model + revised prompt if available; atomic write / bounded max bytes; never log API keys; avoid sending prompts containing private repo content unless the operator’s prompt asks for image generation (same trust boundary as any cloud call).
5. **Toggle semantics**: provider choice is explicit and sticky; tool/command shows current provider (`gpt`/`gemini`) and `/status` or `/image-provider` echoes it. Auto-fallback between providers is not required and should be opt-in (it would change billing and model identity silently).

---

## 4. Displaying / linking images in Officina, including over SSH

### Existing host facilities worth reusing

- `~/.local/bin/mediapane` already implements a kitty dock + universal terminal fallback: its header says over SSH (Termux/plain ssh/tmux) it cannot speak kitty graphics and falls back to `ttyimg` coloured block characters; `mediapane tty <path>` is documented as the one-shot any-terminal entry point, with `kitten icat --place` on kitty and `ttyimg --cols --rows` otherwise (`mediapane:75-95, 454-475`). `mediapane show <path|url>` publishes an image into the dock/state dir (with path allowlists, URL SSRF checks, history bounds).
- `~/.local/bin/preview-image` runs `kitten icat` for a file; kitty.conf maps it to an overlay (`~/.config/kitty/kitty.conf:78`) and mediapane dock to `ctrl+shift+d` (`:79`). `~/.local/bin/ttyimg` (Python + ImageMagick) emits truecolor half-block ANSI sized to the terminal and handles up to 200×100 cells.
- The Rust TUI already parses ANSI-styled lines including truecolor SGR into ratatui spans via `officina/tui/src/tui/ansi.rs:1-140` (unknown RGB falls through to `Color::Rgb` at `ansi.rs:201`), used for widget/extension lines (`layout.rs:830`, `:1573`). It also has mouse hitbox handling for clickable rows (`layout.rs:643-700`; `mod.rs` mouse handler) and `xdg-open` only in one caduceus signup path (`mod.rs:1181`). There is no OSC 8 hyperlink implementation and `strip_ansi()` (`state.rs:4935-4960`) strips OSC sequences; crossterm 0.29 (per `tui/Cargo.toml`/lockfile) has no built-in hyperlink command in the vendored source.
- Pi’s own TUI prior art is highly relevant: `node_modules/@earendil-works/pi-tui/dist/terminal-image.js` detects terminal capabilities from env (`KITTY_WINDOW_ID`/`TERM_PROGRAM`, Ghostty, WezTerm, Warp, iTerm2, tmux/screen conservative rules; lines 25-111), supports `PI_IMAGE_PROTOCOL`/`PI_HYPERLINKS` overrides (`pi-coding-agent/docs/terminal-setup.md:211-219`), encodes Kitty graphics (chunked base64, explicit columns/rows/image id; lines 172-221), iTerm2 inline OSC 1337 (lines 224-240), OSC 8 hyperlinks (lines 588-601), and a text fallback that wraps `file://` path in OSC 8 when supported (`imageFallback`, lines 604-616). Its layout/alt-screen code carefully reserves image rows, re-emits placements on redraw and deletes kittens on exit (`pi-tui/dist/tui-alt-screen.js`).

### SSH / terminal constraints

- Plain SSH into a remote Officina: the remote process can emit ANSI escapes to the local terminal, but `mediapane` deliberately treats “not kitty / no `KITTY_LISTEN_ON` socket” as no-graphics and uses half-block `ttyimg`; `kitten ssh` sets up shell integration, remote terminfo, and forwards the remote control socket (Kitty ssh docs `/usr/share/doc/kitty/html/_sources/kittens/ssh.rst.txt`), which makes Kitty graphics usable on remote hosts *if* the operator connects via `kitten ssh`.
- OSC 8 hyperlinks require terminal support and forwarding (pi-tui disables them under tmux unless `#{client_termfeatures}` includes `hyperlinks`, and under screen; unknown terminals conservatively hide them). A `file://` link points at the client machine: over plain SSH the file lives on the remote host, so `file://` will not resolve locally; a public/HTTP URL can be clicked, or the TUI itself must open the viewer remotely (suspend TUI and run local `mediapane tty`).

### Design options

| Option | How it works | Works over plain SSH? | Tradeoffs |
|---|---|---|---|
| **A. Inline half-block preview in transcript** (recommended default) | After generation, run `ttyimg` (or a small Rust decoder) once at transcript width, cache its ANSI lines, parse through `ansi::parse_line`, and render as a bounded image block (e.g. 20-30 rows) in the transcript/entry | **Yes** — only truecolor + Unicode half-blocks, no graphics protocol | Subprocess/ImageMagick dependency; must cache per width and invalidate on resize; must account for image rows in scroll/line_entries and selection; avoid decoding on every frame |
| **B. Transcript card + click/key overlay viewer** (also recommended, complementary) | Entry shows `[image: path | provider | WxH | prompt]` with an “open/preview” hint; mouse click hitbox or key suspends TUI and runs `mediapane tty <path>` (universal) / `preview-image` or `mediapane show` on kitty | **Yes** via `mediapane tty` | Best readability/cost compromise; no alt-screen corruption; click works remotely; user leaves transcript briefly; add hitbox in layout and restore/redraw on return |
| **C. Native inline Kitty/iTerm2 graphics** | Emit `\x1b_G...` placements sized in rows, reserve rows, re-emit on redraw/scroll, delete on exit, detect capability | Only local Kitty/Ghostty/WezTerm/iTerm2 or `kitten ssh` (with socket); not plain SSH/tmux | Best fidelity; high complexity with ratatui cell-diff renderer and scrolling (pi-tui needed dedicated placement/redraw logic); scope behind opt-in after A/B |
| **D. OSC 8 clickable path/URL** | Wrap path (file://) or URL with OSC 8; show plain URL/path when unsupported | URL yes in supporting terminals; file:// no over plain SSH (path is remote) | Zero-row links; needs width-safe emission outside ratatui cell strings (ANSI parser strips OSC; crossterm 0.29 has no hyperlink command); terminal/tmux capability detection; unknown terminals hide URLs (pi-tui uses plain `text (url)` fallback) |

**Recommended first implementation:** combine **A + B** — render a small truecolor block-art preview inline (or a fallback card with dimensions) and register a click hitbox / command that suspends the TUI and runs `mediapane tty <path>` (or `kitten icat` when local Kitty is detected). Add OSC 8 link for a hosted/public URL only when capability detection positively identifies a supporting terminal, and do not rely on `file://` over SSH. Reuse `mediapane show <path>` for the local kitty dock as an optional convenience, and keep a plain path in the transcript so copy/paste and HTML export remain portable.

---

## 5. Cross-cutting invariants, open experiments, and evidence limits

### Candidate invariants (for the eventual plan)

1. **Composer parity**: drafts ≤ 8 visual rows render exactly as today; above cap the cursor is always visible and content is never clipped without a scroll indicator.
2. **Single model command**: there is exactly one discoverable `/model` entry; its picker preserves recents, provider-exact routes, Auto-route, and `/providers`; switching while busy never silently aborts an active turn, and the TUI’s model header refreshes immediately after a switch.
3. **Model routing parity**: `officina/lapis`, `officina/nimbus`, `caduceus-exact`, budget/cooldown filtering and continuation behaviour remain unchanged (existing model-catalog plan invariants).
4. **Image provider isolation**: GPT and Gemini adapters share one normalized result contract; provider selection is explicit/persisted; missing credentials produce an actionable error rather than a silent provider change; keys never appear in TUI widgets/facts/logs.
5. **Terminal safety**: image output never corrupts the alt-screen or transcript geometry; capability detection is conservative and explicit overrides (`PI_*`/Officina env) exist; the universal fallback works over plain SSH and in tmux/screen.

### Open experiments / unknowns

- Confirm actual `/models` failure mode with a live reproduction (idle vs streaming invocation; check whether the owner’s report was D1/D2/D3, and capture the TUI error line/notice).
- Test whether pi’s ChatGPT-subscription OAuth token (`openai` provider, or imported Codex `openai-codex` auth) can call Responses API `image_generation` and return images; if not, confirm the `OPENAI_API_KEY` Images API path and key placement (`~/.vitriol/officina/env` or secret store).
- Confirm Gemini API key availability / whether Vertex or another Google auth should be supported; test `gemini-nano-banana-3` interactions response parsing and transparent PNG handling.
- Check resize/scroll cost of rendering `ttyimg` block art through `ansi::parse_line` inside the ratatui chat cache; test terminal capability detection over plain SSH vs `kitten ssh` vs tmux.
- Decide whether an image-model provider should be wired through pi’s `ProviderConfig.images`/`modelRegistry.generateImages` (so codemode `models.generateImages()` and future image tools see it too) versus a standalone extension tool; both can share the same adapters.

### Sources consulted

Local (paths relative to `/home/randozart/Desktop/Projects/VITRIOL` unless noted):
- `officina/tui/src/tui/layout.rs` (composer height/render; model modal), `state.rs` (commands, prompt state, ANSI strip), `mod.rs` (send paths, streaming/Steer, response/event handling), `ansi.rs`, `officina/tui/Cargo.toml`.
- `officina/.pi/extensions/model-catalog/{index.ts,catalog.ts,policy.ts,recent.ts,catalog.test.ts}`, `_shared/routing/apply.ts`, `_shared/caduceus-catalog.ts`, `caduceus/{index.ts,base-url.ts}`, `officina/docs/officina-guide.md`, `.opencode/plans/2026-11-26-145644-officina-model-catalog.md`.
- `~/.pi/agent/sessions/--home-randozart-Desktop-Projects-VITRIOL--/2026-12-15T09-57-57-866Z_officina-1797328667044.jsonl`, `~/.vitriol/officina/state/events.jsonl`, `input-history.jsonl`, `recent-models.jsonl`, `env`, `gateway-health.json`.
- `/home/randozart/Desktop/Projects/caduceus-standalone/{README.md,src/gateway.rs}`, `~/.codex/config.toml`, `~/.codex/auth.json` (metadata only), `~/.codex/skills/.system/imagegen/{SKILL.md,references/*,scripts/image_gen.py,LICENSE.txt}`.
- `~/.local/bin/{mediapane,preview-image,ttyimg}`, `~/.config/kitty/kitty.conf`, `/usr/share/doc/kitty/html/_sources/kittens/ssh.rst.txt`.
- `officina/node_modules/@earendil-works/pi-coding-agent/dist/core/{agent-session.js,model-runtime.js,model-registry.js,extensions/runner.js,extensions/types.d.ts}`, `docs/{models.md,codemode.md,slash-commands.md,skills.md,terminal-setup.md}`, `pi-ai/dist/{providers/openai.js,providers/openai-codex.js,auth/oauth/*,providers/images/*,models.generated.js}`, `pi-tui/dist/{terminal-image.js,tui-alt-screen.js,components/markdown.js}`.

Web:
- OpenAI Image generation guide: `https://developers.openai.com/api/docs/guides/image-generation.md` (Models gpt-image-2.5-sunburst/flare, 2.6; Images/Responses APIs; edit/mask/markup; streaming; revised prompt).
- Gemini Nano Banana image generation: `https://ai.google.dev/gemini-api/docs/image-generation` (model list incl. `gemini-nano-banana-3`, `gemini-3-pro-image`, `gemini-2.5-flash-image`; REST `/v1beta/interactions`; response format; transparency).
- Kitty graphics protocol: `https://sw.kovidgoyal.net/kitty/graphics-protocol/`; Kitty hyperlinks referenced by pi-tui docs (the direct `/hyperlinks/` URL returned 404 on this fetch; protocol behavior cross-checked in local `pi-tui/dist/terminal-image.js` and `pi-coding-agent/docs/terminal-setup.md`).

Evidence limits: RESEARCH mode performed no live image API calls, no OAuth login, no build/test execution, and no code edits. The `/models` diagnosis is from code tracing plus timestamped session/event evidence; the exact operator-observed error message was not present in the captured transcript beyond the aborted-request path described above.

---

Switch to **PLAN** to turn this into a plan, or **PIPELINE** to run research→plan→confirm→grind end-to-end.
