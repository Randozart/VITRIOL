---
schema: "codex-work-plan/v1"
created_at: "2026-12-22T09:44:13+01:00"
timezone: "Europe/Amsterdam"
status: "planned"
baseline_commit: "1cb70c1ab85761a442be0cbfcb1fe72785cf5f5e"
supersedes: []
superseded_by: []
related: [".opencode/plans/2026-11-28-094849-codex-caduceus-gateway.md", ".opencode/plans/2026-12-02-0900-perpetual-mode-plan.md"]
---

# caduceus-dispatch-civilis

## Purpose

Investigate Caduceus as the default Officina dispatch broker and expose the same bounded delegation to Civilis and Codex.

## Approach and alternatives

Share route eligibility, quota observations and dispatch results across clients. Keep the parent in charge of task-specific model choice. Expose Officina dispatch over local stdio MCP before evaluating a native Civilis child alias.

- A native Civilis model alias can retain Codex child threads but depends on Responses and tool-loop compatibility for each eligible route. Direct gateway fallback uses existing plumbing but lacks the required dispatch-specific scope, cost and outcome contract.

## Scope and documentation

Source investigation and a proposed rollout for Officina dispatch, Caduceus route status, and Civilis/Codex integration. The source and installed CLI establish interface constraints. Live routes and commercial entitlements still need qualification.

## Verification

- Baseline router, catalog and child reporting tests. Before rollout, use a fake gateway for quota versus burst, lane selection, retry boundaries, parallel admission, cancellation and parent-visible outcomes. Qualify one approved live free route through Officina and Codex.

## Results and evidence

### Officina and Caduceus

- [Child model selection](../../officina/.pi/extensions/subagent/model.ts) prioritizes the operator override, then a resolvable parent model, then the local engine. The [child launcher](../../officina/.pi/extensions/subagent/spawn.ts) explicitly loads the engine, tool gating and webfetch extensions. The December 2 repair preserved dispatch by taking virtual Caduceus parents to the local engine. Give dispatch children a small Caduceus provider registration for the admitted model. Put the policy at the dispatch entry point because Plan Mode and Deep Research also call the shared launcher. Keep the existing child permissions and operator override.
- [Catalog policy](../../officina/.pi/extensions/_shared/caduceus-catalog.ts) already identifies tool-capable candidates and distinguishes free tiers from paid subscriptions such as OpenCode Go. Reuse that classification, context metadata and operator preferences. [The router](../../officina/scripts/caduceus-router.mjs) currently has a general fallback list and model-keyed parking. Its default maximum park is 900 seconds, and all upstream HTTP errors enter the parking branch. This means the current status cannot distinguish a model quota reset tomorrow from a short queue rejection or classify a 400 as a caller error. The optional router decision path also omits cost metadata from its candidate facts. Avoid inheriting global fallbacks for dispatch.
- Add a read-only route inventory for the caller and an exact-model dispatch option. Report billing class, tool and context fit, observation time, last usable time if known, normalized provider error, provider reset/retry hint if supplied, and the router cooldown separately. Record quota at the scope the provider actually identifies, such as a model or shared account pool, using an opaque scope where applicable. A bare 429 or expired cooldown leaves quota unknown. Prefer fresh observations from real dispatch traffic, with bounded probes only when necessary. Label caller errors, temporary capacity, exhausted quota and authentication distinctly.
- Dispatch can pick the first eligible route automatically, with an explicit eligible model available to the parent for task-specific judgment. Report the actual model, outcome, and alternatives in the tool's model-visible result. Enforce approved data destinations and billing policy independently of agent suggestions. Give private workspace research a local policy by default. Allow approved cloud use for public or explicitly scoped material. Offer a subscription or paid route only under an explicit policy that covers that route. Freeze the model for the child run after inference is accepted. A failed child can be redispatched as a fresh brief under the same policy.

### Civilis and Codex

- Civilis at `852d39e` is a distinct Rust Responses gateway. Its [combined handler](https://github.com/Randozart/codex-civilis/blob/852d39e/src/gateway.rs#L424) resolves an exact model against the OpenAI, Go and VITRIOL routes, then scopes provider replay to the chosen route. It has no VITRIOL Caduceus cloud catalog route.
- [Codex custom agent documentation](https://developers.openai.com/codex/subagents/#custom-agents) says child agents inherit the parent provider and MCP servers. The local Codex CLI reported `0.179.0` and exposes stdio and Streamable HTTP MCP configuration via `codex mcp add --help`. A Caduceus provider in a custom agent file cannot move that child to a different gateway. No live child was started.
- **First integration:** expose route status and bounded dispatch as two local stdio MCP tools that call the same dispatcher as Officina. This works independently of the Codex parent provider and yields a structured tool result in the parent. Reuse the runner for approved read-only workspace tasks. A cloud call should start with the supplied brief and approved excerpts. It needs an explicit scope before gaining repository tools. Apply the same restrictions in the launcher with a sandbox or scoped working directory. Codex parent approvals are not a substitute for MCP-side enforcement. The existing `vitriol-delegate` adapter demonstrates fresh, tool-free briefs through local VITRIOL or OpenCode Go, and provides a smaller first trial if workspace tooling can wait.
- **For native Codex child threads:** add an opt-in model alias to the Civilis catalog. Keep a stable upstream mapping for the child and use Civilis's existing replay checks. First qualify Responses SSE completion, tool call/result IDs, follow-up, cancellation, and quota failures on the exact candidate. A stateless per-request fallback alias can change scopes between tool calls even when the previous response completed cleanly. If the gateway cannot preserve affinity and pass the tool loop, keep that route on the MCP path.

### Invariants and acceptance

1. A dispatch stays inside its approved data scope and billing classes. Verify with a private fixture, an approved public brief and free-to-paid rejection.
2. The parent can distinguish quota exhaustion, burst pressure and failure. Feed a mock gateway a shared quota reset hours away, a temporary 429, and an unrelated 400. Confirm that daily quota claims require explicit evidence and that parallel children do not all probe an exhausted pool.
3. An accepted child keeps its route across tool turns. Verify a read/follow-up, cancellation and a mid-stream failure, with no silent model change or retry storm.
4. Existing Plan Mode and Deep Research keep their current routing unless they opt in. Verify regression fixtures and operator overrides. Exercise Caduceus unavailable, local fallback under policy, and a clear no-route outcome.
5. Officina and Codex see the same route state. With approved test data, run one child from each client, then simulate quota exhaustion and verify the parent can compare candidates and pick an eligible alternative. For the native alias, run the matching task directly as control. Failure to preserve the tool loop or route affinity falsifies that alias design.

### Baseline and limits

- On VITRIOL `1cb70c1`, Vitest passed 76 tests across the router policy, catalog, child selection and report suites. The initial `node --test` invocation used the wrong runner for the Vitest suite. The proper invocation was `./node_modules/.bin/vitest run scripts/caduceus-router-lib.test.mjs .pi/extensions/subagent/model.test.ts .pi/extensions/subagent/report.test.ts .pi/extensions/caduceus/catalog.test.ts` from `officina/`.
- The investigation covered source, local tests, installed CLI help and current official Codex subagent documentation. Live provider quotas, an MCP integration run and route tool-loop compatibility remain unverified. No provider calls, gateway changes, credential access, or default changes were needed.

## Change history

- 2026-12-22T09:44:13+01:00 — Plan created before implementation.
- 2026-12-22 — Added source findings and proposed acceptance checks. Implementation remains planned.
