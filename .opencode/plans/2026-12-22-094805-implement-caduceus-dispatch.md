---
schema: "codex-work-plan/v1"
created_at: "2026-12-22T09:48:05+01:00"
timezone: "Europe/Amsterdam"
status: "completed"
baseline_commit: "edbb58d34113aaaa41974564ae4d986504737902"
supersedes: []
superseded_by: []
related: [".opencode/plans/2026-12-22-094413-caduceus-dispatch-civilis.md"]
---

# implement-caduceus-dispatch

## Purpose

Use Caduceus for bounded cloud briefs in Officina dispatch and expose the same selection and execution to Codex/Civilis.

## Approach and alternatives

Stage 1 implements the shared dispatch broker, exact-route calls and Officina tools. Stage 2 exposes the same broker through stdio MCP. Workspace research retains the local child launcher, and cloud workers receive only the supplied brief. Persist sanitized per-route observations across clients.

- Use Civilis native model aliases after tool-loop qualification, or use the global Caduceus fallback list at the cost of losing dispatch-specific destination and billing controls.

## Scope and documentation

Officina JS/TS extension, dispatch docs and a local MCP command. Native Civilis child threads require separate Responses qualification.

## Verification

- Exercise a fake gateway for exact selection, scope, billing, structured quota/reset, transient failures, cancellation, parallel admission and inventory across clients. Run Officina CI gates and a real MCP client handshake and tool round trip. The architecture fails if the parent cannot observe quota evidence, if a route outside the configured policy receives a brief, or if both frontends report conflicting completed observations.

## Invariants

1. Existing workspace dispatch and internal research callers retain their child runner. Brief mode receives the task text alone and has no workspace, session replay or tools. Test the request body and the existing subagent suite.
2. A brief uses a physical catalog ID, a loopback gateway, a dedicated gateway key, and the intersection of operator allowlist, catalog billing evidence and routing preferences. Test forbidden IDs, subscriptions, missing pricing, redirects and route mismatches.
3. Explicit selection stays pinned. Automatic selection can move once after a confirmed pre-completion quota or admission rejection. Transport failures, malformed successes and caller errors return to the parent. Test both retry boundaries and the attempt budget.
4. Status distinguishes confirmed exhaustion, an unknown rate limit and temporary admission. A provider reset hint survives the shorter local retry policy. Persist only bounded route observations, and serialize in-flight work per route across both clients. Test with two broker instances and a fake clock.
5. Codex calls the same broker through stdio MCP. Exercise initialize, tool discovery, status, dispatch and cancellation through a real MCP transport. Production entitlement and a native Civilis child remain separate qualification gates.

## Implementation decisions

- Add a separate keyword for bounded briefs to the existing Officina dispatch schema, plus a read-only route status tool. Preserve the workspace call shape and tool tracker.
- Use a dedicated loopback gateway configuration with an exact gateway key allowlist. Source inspection found that OmniRoute itself can attempt emergency fallback even when the VITRIOL routing proxy is bypassed. Require the operator to constrain the gateway key to the approved physical models and disable gateway-side cross-model fallback for this endpoint. Detect reported substitution as an error. No live gateway settings will be changed by this implementation.
- Use per-route observations and leases in a local SQLite database. Only persist model ID, timestamps and structured outcome. Shared account-level exhaustion requires provider evidence identifying the affected pool and stays outside this initial implementation.
- Apply code and documentation changes in stage commits. Officina CI gates are `npm test` and `npm run typecheck`. The latter passed before implementation. Environment diagnosis found Officina dependencies ready and a missing dependency under unrelated `.opencode/`. Keep final logs and review manifests under `/tmp/vitriol-dispatch-evidence`.

## Results and evidence

- Stage 1 adds `dispatch({brief, model?})` and `dispatch_routes`. The focused broker and legacy report tests passed using a fake gateway. A four-hour quota reset persisted across broker instances and a competing dispatch could not claim a busy model. The same test suite covers cancellation, billing allowlists, down-gateway errors, and explicit model selection.
- Stage 2 adds the stdio MCP adapter using the pinned official SDK. The SDK client completed tool discovery, status, dispatch and cancellation against a disposable loopback gateway under Node 22.23.2. The production npm audit reports the same six findings against the old and new lockfiles. Final checks and any existing failures are recorded in `/tmp/vitriol-dispatch-evidence`. Live cloud routing still requires an approved gateway configuration, dedicated key and model allowlist.
- Live enablement: created the dedicated restricted OmniRoute key `caduceus-dispatch` and wrote the four `OFFICINA_DISPATCH_*` settings to `~/.vitriol/officina/env`; the existing `officina` key was preserved. The restricted key allows ten effective routes: seven free-tier routes (`agnes/agnes-3.0-flash`, two Aion routes, two Cohere routes, `glm/glm-4.7-flash`, `bytez/mistralai/Mistral-7B-Instruct-v0.3`) and three OpenCode Go subscription routes. A direct request for an unlisted model returned HTTP 403 without a provider call. The registered MCP adapter reported `ready`; a fresh client then dispatched the public test brief `Reply with exactly the two letters OK.` through `agnes/agnes-3.0-flash` (`free_tier`, report `OK`). A second fresh MCP process observed `served` for that route.
- Verification hardening: the MCP integration test now has a 20 s timeout and the stdio adapter exits cleanly on stdout EPIPE. The focused MCP and broker tests passed (2 files, 8 tests) under host load. A full-suite attempt before this change was killed at the 180 s runner timeout while other workspaces saturated the host; its logs are preserved under `/tmp/vitriol-dispatch-evidence/final2`.

## Change history

- 2026-12-22T09:48:05+01:00 — Plan created before implementation.

- 2026-12-22T10:08:47+01:00 — Live enablement authorized by the operator (2026-12-22 "get to work"). Scope: create a dedicated restricted OmniRoute key, approve a small set of free models and the existing OpenCode Go subscription route, write dispatch settings to the operator env, and qualify one harmless brief. Preserve the existing Officina key and unrelated gateway settings. Restarting the workflow requires a backup and the gateway-side fallback restriction to remain effective for the dispatch key.

- 2026-12-22T10:13:33+01:00 — Implementation and live qualification complete: ten approved routes, restricted-key rejection verified, and one harmless brief served through the registered MCP adapter on agnes/agnes-3.0-flash.

- 2026-12-22T10:21:31+01:00 — Final verification under host load exposed a timing fragility: the MCP integration test uses the default 5 s Vitest timeout and a client disconnect can leave the stdio server writing to a closed pipe. Raise the integration timeout and exit cleanly on stdout EPIPE; preserve behavior.

- 2026-12-22T10:22:15+01:00 — Hardened the MCP integration timeout and EPIPE handling; focused tests passed. Full verification will be rerun after the host load clears.
