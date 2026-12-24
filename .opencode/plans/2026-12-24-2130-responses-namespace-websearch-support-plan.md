# PLAN — Responses `namespace` tools + `web_search_call` history + aggregated skips (2026-12-24 21:30)

Mode: PLAN. Scope: VITRIOL engine Responses conversion (`engine/tools/server`),
tests (`engine/tests/test-chat.cpp`), Civilis catalog (`caduceus-standalone`),
one disposable capture harness, and live verification.

## 0. Evidence (2026-12-24 21:00–21:25)

- GPU1 engine log `/tmp/opencode/vitriol_gen.log`: **1,048** `unsupported Responses`
  lines today: `tool type 'namespace'` **998**, `tool type 'web_search'` **48**,
  `input item type 'web_search_call'` **2**.
- GPU0 log `/home/randozart/vitriol-gpu0/.vitriol/logs/vitriol_gen.log`: **36**
  (`namespace` 30, `web_search` 6).
- Engine source `engine/tools/server/server-chat.cpp:322-340`: the tool loop only
  forwards `type == "function"`; everything else is skipped with one `SRV_WRN` per
  tool per request (`998/…` ≈ 5–6 namespace tools × ~160–190 requests).
- Input item loop (`server-chat.cpp:266-306`): `web_search_call` falls to the
  unknown-item branch and is skipped whole (its `action` lost from history).
- Codex CLI `0.180.0` (openai/codex `main`, fetched 2026-12-24):
  - `codex-rs/tools/src/responses_api.rs`: `LoadableToolSpec::Namespace` →
    `{"type":"namespace","name":"<ns>","description":"…","tools":[…]}`, inner tools
    are `{"type":"function",…}` (`ResponsesApiNamespaceTool::Function`) or
    `{"type":"custom",…}` (`ResponsesApiNamespaceTool::Custom`, freeform:
    `format:{type,syntax,definition}`).
  - `codex-rs/protocol/src/tool_name.rs`: `DEFAULT_FUNCTION_NAMESPACE = "functions"`;
    default namespace renders **bare** name, other namespaces render `flat_tool_name`
    = `namespace + name` concatenated (namespace strings carry their own separator,
    e.g. `mcp__codex_apps__` + `lookup_order`).
  - `codex-rs/protocol/src/models.rs`: `ResponseItem::FunctionCall` has an **optional
    `namespace` field** alongside `name` (unit test
    `function_call_deserializes_optional_namespace`, namespaces like `slack`,
    `mcp__codex_apps__gmail`). `ResponseItem::WebSearchCall` fields: `id`, `status`,
    `action` (`WebSearchAction::{Search{query,queries}, OpenPage{url},
    FindInPage{url,pattern}, …}`), `encrypted_content` — **no results field**.
  - `codex-rs/core/src/tools/router.rs:306-330` `build_tool_call`: replaces the call's
    `namespace` + `name` into `ToolName { namespace, name }`; a flat name without
    the `namespace` field resolves only through the default namespace or narrow
    legacy maps (`request_tool_namespace`, `mcp_resource_tool_namespace`). So a
    namespaced tool invoked by the model **must come back with the `namespace`
    field set**.
  - `codex-rs/protocol/src/openai_models.rs:493`: `web_search_tool_type` defaults to
    `Text` (Codex declares `web_search` unless configured otherwise).
  - Codex telemetry flags seen locally (`~/.codex/logs_2.sqlite`):
    `feature.omit_tool_namespace_descriptions:"false"`,
    `feature.non_prefixed_mcp_tool_names:"false"`.
- Output builders in `engine/tools/server/server-task.cpp` emit `function_call`
  items with `name` only (non-stream final :577, stream final :668, stream
  `response.output_item.added` :1254); `server_task_result_cmpl_final` copies
  `slot.task->params` into `generation_params`, and `send_partial_response`
  (`server-context.cpp:2367-2400`) copies `res_type`/`oaicompat_*` from the slot task
  — but no request tool metadata is currently carried to output.
- Civilis catalog (`/home/randozart/Desktop/Projects/caduceus-standalone/src/gateway.rs:690-706`):
  `catalog_model(LOCAL_ALIAS, "VITRIOL local", None)` — `context_window` omitted
  for `civilis-vitriol` because `context` is `None`; cloud models pass a number.

## 1. Goals

1. **Namespace tools become usable**: flatten each `type:"namespace"` tool entry
   into chatcmpl function tools; the model can call them; the call round-trips back
   to Codex with the right `namespace` + `name`.
2. **web_search_call history preserved**: convert the item into an assistant text
   note instead of dropping it.
3. **Warning noise eliminated**: at most one aggregated `SRV_WRN` per request
   naming the skipped tool/item types with counts.
4. **Civilis catalog**: advertise `context_window`/`max_context_window` for
   `civilis-vitriol` (184,320) so Codex plans against the real window.

## 2. Invariants

- **I1 (parity)** — A request whose `tools` contain no `type:"namespace"` entries
  and whose `input` contains no `web_search_call` items converts **byte-identically**
  to today. Pinned by: all existing `test_convert_responses_to_chatcmpl` cases
  unchanged; new "control" case asserting a plain function-tools request equals the
  expected JSON exactly.
- **I2 (flattening)** — `namespace` entry inner `function` tools become chatcmpl
  function tools in order; name is **bare** for namespace `"functions"`, otherwise
  `<ns>.<inner name>`; `strict` defaults to `true` like flat function tools; every
  other field of the inner tool is preserved (only `type` erased).
- **I3 (history name match)** — Input `function_call` items carrying a non-default
  `namespace` are converted to chatcmpl tool_calls with the same `<ns>.<inner>`
  name as the flattened tool, so the prompt's tool list and its tool-call history
  agree.
- **I4 (output namespace)** — When the model calls a tool whose name contains the
  `<ns>.` prefix, emitted `function_call` items (non-stream final, stream final,
  stream `output_item.added`) carry `namespace` = `<ns>` and `name` = the part after
  the first `.`; names without a dot are unchanged (no `namespace` field).
- **I5 (web_search_call)** — Never throws; every `web_search_call` item yields a
  plain message containing the search query / opened URL / find pattern and status.
- **I6 (one-line warnings)** — Per request, at most one warning for skipped tool
  types and one for skipped item types, each `'<type>' x<count>`, only when
  non-empty. No per-tool/per-item lines.
- **I7 (freeform in namespace)** — `namespace` inner `custom` (freeform) tools and
  unknown inner types remain unsupported: skipped, counted in the aggregated
  warning, never advertised.
- **I8 (Civilis catalog)** — `/civilis/v1/models` entry for `civilis-vitriol`
  carries `context_window` and `max_context_window` (default 184,320, env override
  `CADUCEUS_VITRIOL_CONTEXT_WINDOW`), keeping the existing `truncation_policy`;
  other catalog entries unchanged.

## 3. Stages

### S1 — Capture the real namespace payload (disposable, before engine edits)

- Recreate a stdlib `logproxy.py` under `/scratch/vitriol-capture/` listening on
  8379 → forwards to the Civilis gateway `127.0.0.1:20133` (records request bodies
  to `requests.jsonl`).
- Run Codex with a temporary `CODEX_HOME=/scratch/vitriol-capture/codex-home`
  whose `config.toml` is a copy of `~/.codex/config.toml` with the gateway provider
  `base_url` pointing at `http://127.0.0.1:8379/civilis/v1`; one
  `codex exec --skip-git-repo-check --sandbox read-only "reply OK"` turn.
- Extract and record in this plan (or the report): each namespace entry (names,
  inner function names, inner custom names), the `web_search` declaration, and
  `tools` array ordering. Confirm the exact namespaces Codex 0.180 sends (expected:
  `functions` + `goals`/MCP namespaces if enabled).
- Delete the capture home + proxy after recording (keep only the extracted JSON
  snippet in the report).

### S2 — Engine input conversion (`engine/tools/server/server-chat.cpp`)

- Add `#include <map>` if absent; small helpers in the anonymous namespace:
  - `r2c_flatten_function_tool(const std::string & ns, const json & inner, json & out)`
    — builds the chatcmpl function tool; name = bare when `ns == "functions"`, else
    `ns + "." + name`; `strict` default `true`; erase `type`.
  - `r2c_flatten_namespace_tools(const json & ns_tool, std::vector<json> & out,
    std::map<std::string,int> & skipped_tools)` — validates `tools` is an array and
    `name` is a string (missing → count skip `"namespace(malformed)"`); iterates
    inner tools: `function` → flatten; anything else → count
    `"namespace." + inner_type`.
  - `r2c_web_search_text(const json & item)` — returns the rendered text, e.g.
    `[web_search] search: "query" (completed)`, `queries: q1 | q2`,
    `open_page: <url>`, `find_in_page: <url> (<pattern>)`, fallback
    `[web_search] <status>`; bounded (e.g. 4 kB) to protect the prompt.
- Tool loop: keep the existing `function` branch byte-identical; add
  `else if (type == "namespace") r2c_flatten_namespace_tools(...)`; other types →
  count into `skipped_tools` (replaces the per-tool `SRV_WRN`). After the loop emit
  one line if non-empty:
  `SRV_WRN("Responses: skipped unsupported tool type(s): %s\n", summary.c_str())`
  with `format_skip_summary(map)` producing `'namespace.custom' x1, 'web_search' x2`.
- Item loop:
  - `function_call` branch: before building the tool_call, if
    `exists_and_is_string(item, "namespace")` and non-empty and `!= "functions"`,
    use `ns + "." + item.at("name")` as the name (I3). Same for `custom_tool_call`
    conversion helper if it carries a namespace string (check field).
  - New branch for `type == "web_search_call"` → push assistant message
    `{role:"assistant", content:[{type:"text", text: r2c_web_search_text(item)}]}`.
  - Unknown item types → count into `skipped_items`, one aggregated `SRV_WRN` after
    the loop (I6).
- Keep helper functions short (Praetor: ≤15 decision paths per function; intent
  comments on every new function).

### S3 — Engine output conversion (`engine/tools/server/server-task.cpp`)

- Add a shared helper in `server-chat.cpp` / declared in `server-chat.h`:
  `bool server_chat_split_namespaced_tool_name(const std::string & flat,
  std::string & ns, std::string & name)` — splits at the first `.`, returns false
  when there is none. (Placed in server-chat so test-chat can unit-test it.)
- In the three `function_call` emission sites (`to_json_oaicompat_resp` :577,
  `to_json_oaicompat_resp_stream` :668, partial `output_item.added` :1254): when
  the model's tool_call name splits, set `"namespace": ns` and `"name": name`; else
  keep today's `"name": flat` only (I4). No request plumbing needed because the
  flattened name is self-describing.
- Do not touch the reasoning/anthropic paths.

### S4 — Tests (`engine/tests/test-chat.cpp`)

- Update the two existing mixed-tool cases: give the `namespace` entry a `tools`
  array (inner function) and assert the flattened tool appears (the current
  `{"type":"namespace","name":"browser"}` with no tools stays valid and just
  counts as a skip).
- New cases in `test_convert_responses_to_chatcmpl`:
  1. namespace `"functions"` with inner function `exec_command` → tool name
     `exec_command` bare, strict true.
  2. namespace `"goals"` with `get_goal` → tool name `goals.get_goal`; description
     and parameters preserved.
  3. namespace with a `custom` inner tool and an unknown inner type → only the
     function tool present, no throw.
  4. input `function_call` with `"namespace":"goals","name":"get_goal"` → chatcmpl
     tool_call name `goals.get_goal` (I3); control item without namespace → bare.
  5. `web_search_call` with `action:{type:"search",query:"weather SF"}` → message
     text contains `weather SF`; `open_page` case too (I5).
  6. control: plain function tools request → exact-equality with today (I1).
- Unit-test `server_chat_split_namespaced_tool_name` (dot → split; no dot → false).
- Build/run: `cd engine && cmake --build build --target test-chat -j 12` then
  `build/bin/test-chat` (build tree is CUDA 13.5 `build-ku-cu12-native`).

### S5 — Rebuild + restart live engines + live gates

- `cmake --build build --target llama-server -j 12` (recompiles
  `libllama-server-impl.so` + `vitriol-server` launcher).
- Restart each unit separately (`vitriol-server.service` then
  `vitriol-server-gpu0.service`) via TERM MainPID (polkit denies multi-unit calls);
  confirm `/health` 200 and `/slots` 4 entries through 8279; autosave sidecars
  keep running (8281/8280 direct).
- Verify the log warning count drops to ≤1 line per request and shows the aggregate.

### S6 — Codex e2e + live probes

- Direct API probe through the router (`POST http://127.0.0.1:8279/v1/responses`,
  `stream:true`, one namespace tool e.g. `{"type":"namespace","name":"goals","tools":[
  {"type":"function","name":"get_goal",…}]}` plus a user message "Call get_goal")
  → SSE `response.output_item.added` and `response.completed` show a `function_call`
  item with `namespace:"goals", name:"get_goal"` (I4) if the model calls it; at
  minimum assert the `tools` reached the engine prompt (prompt tokens grow by the
  namespace tool text).
- Real Codex e2e (disposable CODEX_HOME, connectivity to the live gateway or to
  the router as in the 20:24 lap) → 200, no reconnects, engine log has no per-item
  `unsupported` lines; `~/.vitriol/router.log` shows the session pinned normally.
- Optional: `[tools] web_search = false` in Codex config to stop the remaining
  `web_search` declaration (record if the key exists in 0.180).

### S7 — Civilis catalog (`/home/randozart/Desktop/Projects/caduceus-standalone`)

- `src/gateway.rs`: `catalog_model(LOCAL_ALIAS, "VITRIOL local", vitriol_context())`
  where `vitriol_context()` reads `CADUCEUS_VITRIOL_CONTEXT_WINDOW` (default
  `184_320`).
- Update/add gateway unit test (alongside the existing
  `assert_eq!(model["context_window"], 1_000_000)` at :1095): a local-catalog test
  asserts `context_window`/`max_context_window` = 184_320 and `truncation_policy`
  present.
- `cargo test`, `cargo build --release`, `cp target/release/civilis ~/.local/bin/`,
  restart the user unit `civilis-gateway.service`.
- Requires a separate commit in that repo (not the VITRIOL monorepo).

## 4. Commit plan (VITRIOL)

1. `server-chat: flatten Responses namespace tools, keep web_search_call history, aggregate skips`
   — S2 + S3 + S4.
2. `docs: AGENTS.md anchored summary + report` — report under `.opencode/plans/`.

Separate repo commit: `caduceus-standalone` catalog context window.

## 5. Risks / rollback

- **Model hallucinating dotted names**: the model may emit a tool call name that is
  not in the list; unchanged behaviour (Codex rejects unknown tool).
- **A flat tool name that already contains a dot** (MCP edge): S3 splits at the
  first dot blindly; mitigation is the S1 capture confirming no flat Codex tool name
  contains a dot (tokens like `apply_patch`, `exec_command`, `mcp__...` do not).
  If one does appear, fall back to carrying the namespace map in `task_params`.
- **Prompt-size change**: flattened namespace tools add their descriptions to the
  prompt (the model finally sees them); this is the intended capability win. Prompt
  prefix stays deterministic (same request => same bytes) so KV reuse still works.
- **Rollback**: revert commit 1 and rebuild `llama-server`; no state/data migration.

## 6. Not in scope

- Implementing hosted web search (no engine-side search; `web_search` remains
  skipped/unsupported, now aggregated).
- Chatcmpl emulation of `custom` freeform tools inside namespaces (still skipped).
- Codex catalog capabilities beyond `context_window`/`truncation_policy`.

---

## S1 capture results (2026-12-24 21:40) — plan amended

Captured one real Codex 0.180 `POST /civilis/v1/responses` body through a
disposable logproxy (`/scratch/vitriol-capture/logproxy.py`, 8379 → 20133,
isolated `CODEX_HOME=/scratch/vitriol-capture/codex-home`):

- Request body **752,956 bytes**; `tools` array **745,020 bytes** — 32 entries:
  - 7 flat `function` tools (`exec_command`, `write_stdin`, `list_mcp_resources`,
    `list_mcp_resource_templates`, `read_mcp_resource`, `view_image`,
    `list_agent_models`) — 5,080 bytes total.
  - **24 `namespace` entries, 495 inner tools, 739,886 bytes**:
    - 19 `mcp__codex_apps__*` namespaces (**722,419 bytes**: chatgpt_space 111,799;
      microsoft_outlook_email 94,783; github 80,434; google_drive 75,484;
      atlassian 75,163; … hotline 794).
    - 5 small namespaces (**17,419 bytes, 14 tools**): `multi_agent_v1` (9,166,
      5 tools), `goals` (3,381, 3), `mcp__node_repl` (2,403, 3), `message_user`
      (1,525, 1), `mcp__caduceus_dispatch` (944, 2).
  - 1 `{"type":"web_search","external_web_access":false}` entry.
- Inner namespace tools carry explicit `strict:false`; no `defer_loading` flag
  anywhere.
- Real Codex history `function_call` items carry `"namespace"` (e.g.
  `namespace:"mcp__caduceus_dispatch", name:"dispatch_routes"`,
  `namespace:"collaboration", name:"spawn_agent"`) — confirming I3 and I4.

**Deviation from §3 S2** (flatten-all would inject ~740 KB ≈ 180k tokens into the
prompt — not viable on the 184,320-token slots):

1. `mcp__codex_apps__*` namespaces are always skipped, counted as
   `'namespace(codex-apps)' x19` in the single aggregated warning line.
2. The remaining namespaces flatten under a per-request JSON byte budget of
   32 KiB (`VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES` override), first-come in
   request order; an over-budget entry counts as `'namespace(over-budget)'`.
   With the captured list: 5 small namespaces = 17,419 bytes = 14 flattened
   tools; prompt grew from ~2k to **6,144 input tokens** on the replay probe
   (Probe A) instead of ~180k.
3. `namespace(over-budget)` and `namespace(codex-apps)` share the same one-line
   warning as `web_search`; unknown input item types are one separate line.
