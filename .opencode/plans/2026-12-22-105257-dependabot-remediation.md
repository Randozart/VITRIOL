---
schema: "codex-work-plan/v1"
created_at: "2026-12-22T10:52:57+01:00"
timezone: "Europe/Amsterdam"
status: "completed"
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

- Baseline inventory: 167 open alerts — 93 npm, 69 pip, 5 rust — captured from GitHub Dependabot at `/tmp/vitriol-dependabot-alerts.json`.
- Rust (`c68dbaf`): `demiurge/Cargo.lock` rustls `0.23.45` → `0.23.46`; `vitriol-tui/Cargo.lock` cookie `0.18.2` → `0.18.3`. All demiurge and vitriol-tui tests passed; all 5 rust alerts now resolve outside their vulnerable ranges.
- Officina (`da74f13`): Pi runtime packages upgraded to `1.11.0` and the lockfile resolves semver `7.8.6` through the package override. Typecheck, 1,967 tests and `npm audit` (0 vulnerabilities; `/tmp/officina-audit-final.json`, 11:53) passed. No Officina dependency file changed afterward.
- Engine Python (`f2cbbdb`): pinned transformers `5.25.0`, torch `2.13.0` (CPU index), torchvision `0.28.0` in mtmd, pytest `9.0.3`, urllib3 `2.8.1`, certifi `2026.10.18`, idna `3.15`; `engine/pyproject.toml` now requires Python `>=3.11`. Isolated resolution in `/tmp/vitriol-dependabot-venv-20261222` (`pip check` clean) and an end-to-end tiny GGUF conversion passed. All 69 pip alerts resolve to patched pins.
- Engine UI (`1f9060c`, lint repair `f244740`): migrated to SvelteKit `3.6.0`, Vite `8.4.5`, Storybook `10.6.11`, TypeScript `6.0.3`, Vitest `4.1.12` and related packages. The patched SvelteKit release is a major version that removed APIs the UI used, so the migration replaced `sveltekit()`/`SvelteKitPWA` with `withPwa(svelteConfig, ...)`, moved to `$app/tsconfig` and `svelte-config.js`, relocated the `server`-named modules, and applied the required lint/import repairs.
  - `npm run build` passed (`/tmp/dependabot-ui-build-final.log`).
  - `npm run check` passed: 0 errors, 118 pre-existing warnings (`/tmp/dependabot-ui-check-final.log`).
  - `npm run lint` passed (Prettier + ESLint).
  - `npm run test:unit -- --run`: 50 files / 674 tests passed (`/tmp/dependabot-ui-unit-final.log`).
  - `CI=1 npm run test:client -- --run`: 20 files / 117 tests passed headlessly (`/tmp/dependabot-ui-client-final3.log`). Headed Chromium cannot connect without a display here; `CI=1` selects the configured headless path.
  - Fresh `npm audit` returned 0 vulnerabilities (`/tmp/dependabot-ui-audit-final.json`, 12:22). 22 alert entries are absent from the dependency graph (baseline-browser-mapping, browserslist, tar, terser).
- Final mapping check (`/tmp/verify-dependabot-map.py`): 167/167 alerts accounted for, 0 failures. NPM: 93 alerts — 22 absent from the graph and 71 present covering 79 locked-version checks, all outside vulnerable ranges. PIP: 69/69. Rust: 5/5.
- The fresh Officina `npm audit` upload was rejected by the approval policy because it sends the dependency graph to the public npm registry; its 11:53 zero-vulnerability audit and the unchanged lockfile mapping cover it. No alert was dismissed, ignored, or suppressed.
- Dependabot alerts update after the commits are pushed; these commits remain local pending authorization.

## Change history

- 2026-12-22T10:52:57+01:00 — Plan created before implementation.
- 2026-12-22T12:26:00+01:00 — Completed all four remediation commits and the UI lint repair. Amendment to invariant 3: the patched SvelteKit 3.6.0 release removed APIs the UI used, so the migration and lint-only source edits inside `engine/tools/ui` were required to consume the patched dependency while preserving behavior. Fresh Officina npm audit submission was blocked by policy; its lockfile is unchanged since the verified zero-vulnerability audit. Not pushed.

## Invariants

1. Every open alert's package is either absent from the graph or resolved to a version outside its vulnerable range; no alert is dismissed, ignored, or hidden from scans.
2. Affected build and runtime behavior is preserved. Verify with existing tests and builds for each ecosystem.
3. Dependency changes stay scoped to manifests and lockfiles. No unrelated source changes or removal of working requirements.
4. Existing uncommitted work remains untouched; all temporary install environments and logs live outside the repository.
