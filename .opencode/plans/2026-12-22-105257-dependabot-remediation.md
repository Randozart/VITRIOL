---
schema: "codex-work-plan/v1"
created_at: "2026-12-22T10:52:57+01:00"
timezone: "Europe/Amsterdam"
status: "planned"
baseline_commit: "0daf9ee28ea114459bc1b86f84ffc1838aca7170"
supersedes: []
superseded_by: []
related: [".opencode/plans/2026-12-22-094805-implement-caduceus-dispatch.md"]
---

# dependabot-remediation

## Purpose

Clear all 167 open Dependabot alerts in the VITRIOL repository without weakening functionality or suppressing findings.

## Approach and alternatives

Update resolved dependencies by ecosystem in separately verified commits: Rust lockfiles; Officina npm; shared engine Python requirement pins; engine UI npm dependencies. Choose patched releases that satisfy all advisories for each package, use minimal overrides only for unresolvable transitive ranges, and validate each affected build/test surface plus a fresh advisory inventory.

- Dismiss unfixed or development-only alerts, or remove the vendored UI tooling. Rejected because the request is to clear vulnerabilities and the tools are still used.

## Scope and documentation

Dependency manifests and lockfiles in vitriol-tui, demiurge, officina, engine requirements/pyproject files, and engine/tools/ui. No dismissal, ignore list, alert suppression, or unrelated application refactor. Dependabot alerts refresh only after a push; local verification will map every open alert to a patched resolved version.

## Verification

- Confirm npm audit returns zero for officina and engine/tools/ui; confirm every recorded alert version no longer falls in its vulnerable range for pip requirements and Cargo lockfiles; run Officina tests/typecheck, UI build/unit checks, Rust checks/tests for the two affected crates, and Python import/requirements checks in an isolated environment. Preserve pre-existing unrelated untracked files.

## Results and evidence

Record actual outcomes, affected contracts/docs, commits and evidence links as work completes.

## Change history

- 2026-12-22T10:52:57+01:00 — Plan created before implementation.

## Invariants

1. Every open alert's package is either absent from the graph or resolved to a version outside its vulnerable range; no alert is dismissed, ignored, or hidden from scans.
2. Affected build and runtime behavior is preserved. Verify with existing tests and builds for each ecosystem.
3. Dependency changes stay scoped to manifests and lockfiles. No unrelated source changes or removal of working requirements.
4. Existing uncommitted work remains untouched; all temporary install environments and logs live outside the repository.
