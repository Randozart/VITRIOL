# Report — Responses namespace tools, web_search_call history, aggregated skips (2026-12-24 22:20)

Plan: `.opencode/plans/2026-12-24-2130-responses-namespace-websearch-support-plan.md`
(+ S1 capture results appended).

## Problem

Codex 0.180 sends its Responses tool list through `type:"namespace"` wrappers
and repeats `web_search`; the engine logged one `unsupported Responses ...`
line per skipped tool/item (~1,084 lines on GPU1, 36 on GPU0 in one day) and
silently dropped namespaced tools and `web_search_call` history.

## S1 — live capture (disposable logproxy)

`/scratch/vitriol-capture/logproxy.py` (8379 → 20133 gateway) + isolated
`CODEX_HOME=/scratch/vitriol-capture/codex-home`; one Codex exec turn
("Reply with just OK.", session `01a2a9cf-a784-7bd2-9e2a-67257b71725c`).

Captured `POST /civilis/v1/responses` body: **752,956 bytes**, `tools` **745,020
bytes** — 32 entries:

| group | entries | tools | bytes |
|---|---|---|---|
| flat `function` (exec_command, write_stdin, list/read_mcp_resources, view_image, list_agent_models) | 7 | 7 | 5,080 |
| `mcp__codex_apps__*` namespaces (19: chatgpt_space 111,799; outlook_email 94,783; github 80,434; drive 75,484; atlassian 75,163; … hotline 794) | 19 | 476 | 722,419 |
| small namespaces (`multi_agent_v1` 9,166; `goals` 3,381; `mcp__node_repl` 2,403; `message_user` 1,525; `mcp__caduceus_dispatch` 944) | 5 | 14 | 17,419 |
| `web_search` (`external_web_access:false`) | 1 | — | — |

No `defer_loading` anywhere; inner tools carry explicit `strict:false`.
Real Codex rollouts confirm input `function_call` items carry `namespace`
(`mcp__caduceus_dispatch`/`dispatch_routes`, `collaboration`/`spawn_agent`).

**Consequence**: flattening every namespace would add ~740 KB (≈ 180k tokens)
to every Codex prompt — not viable on 184,320-token slots. The plan was amended
(S1 section): `mcp__codex_apps__*` always skipped; the rest flattened under a
32 KiB per-request budget (`VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES`).

## Changes (VITRIOL)

`engine/tools/server/server-chat.cpp/.h`:
- `r2c_flat_tool_name`: `functions` namespace → bare inner name, else
  `<namespace>.<name>`.
- `r2c_flatten_namespace` + `r2c_namespace_budget`: `r2c_codex_apps` prefix
  (`mcp__codex_apps__`) skipped as `namespace(codex-apps)`; entry JSON byte size
  charged against the 32 KiB budget (over → `namespace(over-budget)`); inner
  `function` tools appended in order with `strict` default true, inner `custom`/
  unknown types counted as `namespace.<type>`; malformed entries counted.
- Input `function_call` items with `namespace` use `r2c_input_tool_name`
  (`<ns>.<inner>`) so history matches the flattened declarations.
- `web_search_call` items → `r2c_web_search_message`: compact assistant note
  `[web_search] search: "query" (completed)` / `open page: url` /
  `find in page: url / pattern`, clamped 2 KB (Codex never resends results).
- Aggregated warnings: `r2c_join_skips` / `r2c_warn_skips` — at most one
  `Responses: skipped unsupported tool type(s): …` and one `… input item type(s): …`
  line per request.
- `server_chat_split_namespaced_tool_name` (public, in header) splits `<ns>.<name>`
  at the first dot.

`engine/tools/server/server-task.cpp`:
- `r2c_set_output_tool_name` applied to all three `function_call` emitters
  (`to_json_oaicompat_resp` final :574, stream final :665, partial
  `response.output_item.added` :1242): `<ns>.<name>` → `namespace` + `name`
  fields; dot-less names unchanged.

`engine/tests/test-chat.cpp`: namespace flattening (`functions` bare, `goals`
dotted, inner `custom` dropped), oversized namespace skip + malformed entry,
`mcp__codex_apps__*` always skipped even when small, namespaced input
`function_call` name, `web_search_call` → assistant note, output split helper
edges (`goals.get_goal`, `exec_command`, `.hidden`, `trailing.`,
`mcp__s__x._create`).

## Verification

- `cmake --build build --target test-chat -j 12` + `./build/bin/test-chat` →
  `[chat] All tests passed!` (2 runs, including after the codex-apps change).
- `cmake --build build --target llama-server -j 12`; `libllama-server-impl.so`
  contains `Responses: skipped unsupported`, `namespace(over-budget)`,
  `[web_search]`.
- Engines restarted (TERM MainPID, warm restore): GPU1 `1038084` (8281), GPU0
  `1003037` (8280); `/health` ok; `/slots` 4 × 184,320.
- **Probe A** (captured 32-tool list, tiny prompt, GPU0 8280): 200, SSE
  `response.completed`, usage `input_tokens: 6144` (interim 19-app/2-app
  build was 10234; final: 7 flat + 14 namespace tools). Log:
  `Responses: skipped unsupported tool type(s): 'namespace(codex-apps)' x19, 'web_search' x1`
  — exactly 1 line.
- **Probe B** (model asked to call `get_goal` in `goals` namespace): SSE
  `response.output_item.added` and `.done` items:
  `{"type":"function_call", …, "namespace":"goals", "name":"get_goal", "arguments":"{}"}`
  — namespace field round-trips; `namespace.custom` + `web_search` in one line.
- **Probe C** (`web_search_call` search + open_page items, namespaced
  `function_call` history, unknown `future_item_kind` item): 200 completed;
  one line `… input item type(s): 'future_item_kind' x1`; no throw.
- **Codex e2e** through capture proxy → gateway → router (`CODEX_HOME` capture
  home, "Reply with just OK."): reply `OK`, tokens used 7,674 (was 3,077 before
  the fix); router log: session `pck:01a2a9e4-…` → `gpu1 slot 0 free-fast`;
  GPU1 engine log shows one aggregated `'namespace(codex-apps)' x19, 'web_search' x1`
  line for the request.
- Old per-item `unsupported Responses` lines in both live logs after restart:
  **0**.

## Civilis catalog (separate repo)

`caduceus-standalone` commit `e1973f4` (`catalog: advertise VITRIOL context
window for civilis-vitriol`): `vitriol_context_window()` reads
`CADUCEUS_VITRIOL_CONTEXT_WINDOW` (default 184,320) and is passed to
`catalog_model` in `merged_catalog` and the `/civilis` route catalog
(`src/gateway.rs`); new test `catalog_exposes_vitriol_context_window`.
`cargo test` 15 passed + 1 desktop test; `cargo build --release`; binary
installed atomically to `~/.local/bin/civilis` (md5 87cb047be83d7e7e11a571320a15faba);
`civilis-gateway.service` restarted. Live `GET /civilis/v1/models`:
`civilis-vitriol context_window 184320 max 184320 trunc {'limit': 10000, 'mode': 'tokens'}`.

## Docs / cleanup

- `docs/CONFIG_REFERENCE.md`: new section "Responses API conversion for Codex".
- Plan + report committed; capture scaffolding `/scratch/vitriol-capture/`
  removed after the run (proxy stopped).

## Not changed / follow-ups

- `web_search` remains skipped (the model is not offered it; no engine-side
  search exists). The `web_search_call` history conversion preserves whatever
  old history items arrive (2 seen).
- Codex plugins/apps still send 722 KB of `mcp__codex_apps__*` tools per
  request; disabling unused plugins in `~/.codex/config.toml` would shrink the
  request 745 KB → ~25 KB (operator decision, not done).
