---
schema: "codex-work-plan/v1"
created_at: "2026-11-28T09:48:49+01:00"
timezone: "Europe/Amsterdam"
status: "active"
baseline_commit: "73b75106925f7cf60961af932eb2d1fd4fa41d95"
supersedes: []
superseded_by: []
related: []
---

# codex-caduceus-gateway

## Purpose

Evaluate and configure a single opt-in Codex endpoint for cheaper inference through Caduceus.

## Approach and alternatives

Reuse Caduceus HTTP forwarding and parking. Use a verified OpenCode Go DeepSeek V4.1 Flash route as the first candidate, with the existing direct OpenCode Go setup as control. Define evidence for tool continuity, failed streams and cost per completed task.

- A separate translator like the earlier Claude proxy adds duplication for backends that already support Responses. A VITRIOL-local route could eliminate per-token API spend if the active build and model pass the same tool and depth checks.

## Scope and documentation

Compatibility and cost feasibility with a config example and validation recipe. Baseline 73b7510 with clean worktree, Caduceus on loopback and OmniRoute pinned and installed at 3.8.53. No changes to live routes, credentials, Codex defaults or backend services.

## Verification

- Parse the example TOML and inspect pinned source. Check live loopback access without credentials. If available, verify a complete Codex tool round-trip and a follow-up, then measure billed usage for matched tasks. Reuse is falsified if the pinned gateway drops IDs, replayable state, or terminal events on a route which works directly.

## Results and evidence

Record actual outcomes, affected contracts/docs, commits and evidence links as work completes.

## Change history

- 2026-11-28T09:48:49+01:00 — Plan created before implementation.

## Feasibility findings

- Caduceus on `73b7510` launches the pinned OmniRoute 3.8.53 gateway on port 20128. Its optional loopback router on 20129 forwards the incoming path, method and stream, can replace the requested model, parks failed lanes and avoids a fallback once stream bytes have been delivered. See [the router](../../officina/scripts/caduceus-router.mjs) and [the gateway bootstrap](../../officina/scripts/caduceus.mjs).
- [OpenCode documents a Codex Responses endpoint for Go](https://opencode.ai/docs/console/harnesses/codex#go), including translation for models listed with another native API. This makes the existing direct OpenCode Go setup the control. The catalog ID exposed by the installed OmniRoute connection still needs to be checked at runtime.
- [OpenAI's gateway contract](https://learn.chatgpt.com/docs/enterprise/gateway-compatibility) requires completed streams, replayed conversation input and a full tool loop. [OmniRoute's earlier DeepSeek V4 routing issue](https://github.com/diegosouzapw/OmniRoute/issues/10641) gives a concrete failure mode: a translated tool call could lose reasoning needed for the continuation. The issue documents earlier models and a fix trail. It does not verify the current installed route.
- [The previous Claude proxy](https://github.com/Randozart/deepseek-claude-proxy#how-it-works) is precedent for using a familiar coding client with a cheaper backend. Its README describes planning versus implementation model selection, tool-result truncation, and Anthropic compatibility. The source directory was unavailable in this session, so these are README claims. Codex speaks a different client protocol.
- The VITRIOL engine source registers a local [Responses endpoint](../../engine/tools/server/server.cpp), with [stream fixtures](../../engine/tools/server/tests/unit/test_compat_oai_responses.py). An installed engine and selected model still need to pass the Codex tool loop and representative context-depth checks.

## Opt-in Codex trial

First use the gateway directly so the observed result comes from one route. Confirm DeepSeek V4.1 Flash is listed for the configured OpenCode Go connection in the gateway's authenticated `GET /v1/models` result. Use the exact gateway model ID, including its prefix when one is listed. Give the Codex process the gateway's scoped bearer key as `OFFICINA_CADUCEUS_API_KEY`. Define the provider in the user-level config.

```toml
[model_providers.caduceus]
name = "Caduceus"
base_url = "http://127.0.0.1:20128/v1"
wire_api = "responses"
env_key = "OFFICINA_CADUCEUS_API_KEY"
supports_websockets = false
```

On the gateway host, start a new CLI session with
`codex -c 'model_provider="caduceus"' -m '<model ID from Caduceus>'`.
For Desktop select Caduceus under Model Providers and use an explicit model default or a matching Codex model catalog. A work laptop's loopback address refers to the laptop itself. It needs its own gateway or an approved private connection to the gateway host.

Use a scratch project with a small text fixture. Ask Codex to read it, use the result in its answer, and answer one follow-up that uses prior context. Compare direct Go with Caduceus on the same model. Check that the gateway resolves the expected subscription route, forwards matched tool-call IDs and results, and delivers a terminal `response.completed`. A health response or ordinary text reply cannot establish this.

Trial fallback separately through port 20129 after that check passes. Use only explicitly approved lanes. A fallback after a quota failure can send the replayed prompt and tool history to a second provider. Keep the route pinned when continuation depends on provider-owned state or that history cannot be shared. Exercise a quota failure before the first stream byte and a stream failure after delivery begins. Confirm one final outcome and no reroute in the latter case.

## Cost decision

A transparent hop adds a destination choice and a place to observe usage. Savings come from shifting completed tasks to the local engine or included plan capacity. Compare the same set of small edits and tests on direct Go, Caduceus and the existing OpenAI setup. Record success, retries, elapsed time, input/cache/output tokens and whichever debit the provider exposes. Keep required checks identical. A cheaper token rate is insufficient if tool failures and repeated work erase the gain.

## Observed verification

- `git rev-parse --short HEAD` returned `73b7510`. The initial worktree was clean. The installed OmniRoute package reported `3.8.53`, matching the repo pin.
- Credential-free loopback health probes on ports 20128, 20129 and 8279 returned curl exit 7 / HTTP 000. A disposable Node listener on loopback returned `EPERM`. This environment could not execute the live tool loop or measure cost. No service changes or provider requests were made.

- 2026-11-28T09:49:37+01:00 — Recorded the integration decision, an opt-in provider stanza and verification procedure. TOML parsing and repository-relative evidence-link checks passed. Live compatibility and savings remain unverified due to unavailable loopback access.
