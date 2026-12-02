---
wo: 1
id: wo-2026-12-02-research-child-browsing
objective: "Give deep-research children a working way to read the web (or refuse to start)"
status: draft
created: 2026-12-02T10:45:00.000Z
scope:
  write_paths: ["officina/.pi/extensions/deep-research/**", "officina/.pi/extensions/subagent/**", "officina/.pi/extensions/perpetual/**"]
  read_paths: ["officina/**", ".opencode/plans/**"]
  forbidden: ["git push", "git commit --no-verify", "sudo", "rm -rf", "vitriol config load", "systemctl"]
done_criteria:
  - "a research child either has a real browse path or the pipeline refuses to start and says why"
  - "the decision is pinned by a test (not just prose in a prompt)"
  - "vitest + tsc green; the operator reads the final diff"
guardrails:
  - id: I1
    statement: "research children still never edit or write files"
    pinned_by: "subagent/spawn.test.ts::buildChildEnv"
  - id: I2
    statement: "no cloud spend or model change is introduced by this work"
    pinned_by: "deep-research/budget.test.ts"
  - id: I3
    statement: "an installation WITHOUT web tools must say so instead of silently degrading"
    pinned_by: "subagent/capabilities.test.ts"
budget:
  max_minutes: 90
  max_cloud_eur: 0
uncertainty:
  policy: proceed-and-record
  timeout_ms: 600000
  irreversible: fail-closed
rollback:
  policy: propose-and-confirm
  granularity: paths
---

## Intent

The plan's open item D4b (2026-12-02): `SUBCODER_ALLOWED_TOOLS` advertises
webfetch/websearch/browser, but no extension in this installation registers
them, and research children deliberately exclude `bash`
(`deep-research/pipeline.ts:31`) so they cannot `curl` either. A research child
is therefore a read-only *local* agent wearing a web-research prompt.

## Edge cases considered

- Adding `bash` re-opens the scaffolding risk the exclusion was written for
  (`cargo build`, `go build` in the working tree) — a read-only allow-list for
  bash is not something pi can express today.
- A "refuse to start" path is honest but makes deep-research unusable on this
  box; it must explain the missing capability and the one-line fix.
- The capability probe must not depend on the parent having the tools: a child
  loads fewer extensions than the parent.

## Assumptions

- 2026-12-02: resolved by hand while the work order was still a draft — the
  harness shipped `webfetch` (`officina/.pi/extensions/net-fetch/`, loaded into
  children) instead of widening their bash surface. Arming this order now would
  start from an already-satisfied objective; keep it as a record or delete it.
  Status is untouched on purpose: only the operator can move a work order.

## Out of scope

- Writing a browser or search provider integration.
- Changing the dispatch tool's advertised description (already honest via
  `capabilityNote`).
