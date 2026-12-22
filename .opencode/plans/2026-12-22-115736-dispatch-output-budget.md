---
schema: "codex-work-plan/v1"
created_at: "2026-12-22T11:57:36+01:00"
timezone: "Europe/Amsterdam"
status: "planned"
baseline_commit: "1f9060cd96a9fe2ae0dd2ae4734469bee45c6b88"
supersedes: []
superseded_by: []
related: []
---

# dispatch-output-budget

## Purpose

Allow larger tool-free MCP implementation reports from approved routes.

## Approach and alternatives

Optional explicit output budget capped at 8192 with context and provider limits. Extend deadline and lease only for larger requests.

- Avoid globally increasing cost for ordinary calls.

## Scope and documentation

Officina shared dispatch, stdio schema, tests and guide. No credential, provider, or routing changes.

## Verification

- Vitest broker and stdio tests with controls for omitted, invalid and oversize budgets, cancellation, route identity and context. Verify a fresh live client.

## Results and evidence

Record actual outcomes, affected contracts/docs, commits and evidence links as work completes.

## Change history

- 2026-12-22T11:57:36+01:00 — Plan created before implementation.

## Invariants

1. Existing clients send the same 1024-token request. Pin in stdio and broker tests.
2. Invalid output limits never contact a provider. Test both interfaces.
3. No request exceeds its context or route output cap. Exercise both limits.
4. A long request owns its route until cancellation or timeout. Test lease exclusion and release.

## 2026-12-22 12:01 CET — verification

Before implementation three tests failed for validation, a larger request and lease expiry. A fourth disproof showed a truncated result was indistinguishable from transport failure. Return output_limit without retrying another model. The first large live request failed with the earlier generic error. A shorter live Rust implementation request with a 6144-token allowance returned a complete DeepSeek Flash report via a fresh stdio client. Test evidence is in briev-ten.rPfKLExX.
