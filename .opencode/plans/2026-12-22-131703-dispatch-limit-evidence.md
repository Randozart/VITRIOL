---
schema: "codex-work-plan/v1"
created_at: "2026-12-22T13:17:03+01:00"
timezone: "Europe/Amsterdam"
status: "planned"
baseline_commit: "8809e3b4ebfba90f985f4323428b641425d1c028"
supersedes: []
superseded_by: []
related: []
---

# dispatch-limit-evidence

## Purpose

Expose gateway-reported request and token limits on Caduceus MCP dispatch and route observations. Baseline 8809e3b stores retry times only.

## Approach and alternatives

Whitelist safe integer limit and remaining headers after route checks. Keep scoped, timestamped latest observations across clients. Never infer daily budgets or change routing. Preserve old SQLite state, leases and cooldowns. Document partial data and freshness in dispatch guidance.

- No alternative selected yet; record any material tradeoff before implementation.

## Scope and documentation

Identify affected files, contracts and documentation before implementation.

## Verification

- Test legacy state, partial and malformed values, zero remaining, error replies, mismatches and supersession across clients. Run Caduceus and MCP tests, typecheck and inspect fresh MCP response. Reject header leakage or stale values.

## Results and evidence

Record actual outcomes, affected contracts/docs, commits and evidence links as work completes.

## Change history

- 2026-12-22T13:17:03+01:00 — Plan created before implementation.

## 2026-12-22 13:19 CET — implementation

Agnes and Cohere provided parsing and failure-control suggestions. Keep
limits separate from balances and ignore contradictory pairs. Use SQLite
schema discovery inside a write transaction on migration, preserving leases.
Model and gateway scope follows existing dispatch health records. Counts
do not drive scheduling. Live provider visibility depends on the gateway.
The old implementation produced 9 failed and 10 passed tests. Both dispatch
files then passed all 19 tests. Final evidence is in briev-eleven.cqkPAUUq.
