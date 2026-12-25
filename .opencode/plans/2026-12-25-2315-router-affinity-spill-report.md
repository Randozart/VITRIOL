# Report — Router affinity spill policy hardening

Date: 2026-12-25 23:15 CET.
Follow-up to `.opencode/plans/2026-12-25-2300-engine-reload-report.md` and the
GPU0-idle diagnosis.

## Problem

After the sequential engine reload, the router briefly observed GPU0 down while
GPU1 was already healthy. Both active sessions failed over to gpu1 via
`free-fast`, overwriting their affinity entries to gpu1 slots 0/1. Because
`choose_route()` always returned affinity while the upstream was healthy —
regardless of whether all its slots were busy — both sessions kept queueing on
gpu1's two long prefills while GPU0's two slots sat idle.

## Change

`scripts/vitriol-router.py`:

- Added pure helpers `_upstream_full(view)` (slots exist and all processing)
  and `_has_other_free_upstream(views, pinned)`.
- Affinity step now yields only when:
  - pinned upstream is healthy and sticky within TTL/slot existence,
  - **all** pinned-upstream slots are processing, and
  - another healthy upstream has at least one idle slot.
  In that case it falls through to existing spread/spill selection (reason
  `spill` for capped card, `free-fast` for fast card), and the normal
  route-completion path updates affinity to the new slot.
- If all upstreams are busy, affinity still wins on the pinned slot so queued
  sessions keep their cached card. If the pinned slot is busy but another slot
  on the same upstream is free, affinity still wins (existing behavior).
- Existing new-session spread/reservation/spill rules unchanged.

Tests (`scripts/test_vitriol_router.py`): added
- `test_affinity_spills_when_pinned_upstream_full_and_other_free` (gpu1 full →
  gpu0 spill),
- `test_affinity_keeps_pinned_queue_when_all_upstreams_busy`,
- `test_affinity_moves_from_full_slow_card_to_free_fast_card` (gpu0 full →
  gpu1 free-fast).
All **41 router tests** / 46 total Python suite tests pass.

## Live activation

- Backup before restart: `/scratch/vitriol-preserve-20261225-230649-router-policy`
  (router.toml, router-affinity.json, router script, before status, SHA256SUMS).
- Restarted `vitriol-router.service` (user unit) → active; loaded 5 affinity
  sessions and both upstreams up.
- Live effect observed immediately at `23:06:50`: both active sessions routed
  to gpu0 via `reason: "spill"`:
  - `pck:01a27b3a…` → gpu0 slot 0
  - `pck:01a27366…` → gpu0 slot 1
- Both cards now active:
  - gpu1 slots: tasks 310 and 172 (active),
  - gpu0 slots: tasks 1089 and 1070 (active; GPU0 log shows tasks 1070/1089
    launched and prompt processing at ~334 t/s).
- `router/status` reserved counts updated in memory; affinity state writes are
  debounced (1 s) so the on-disk file may lag one route until the next save —
  next routed request writes both updated entries.

## Verification

- `python3 -m unittest scripts/test_vitriol_router.py`: **41 tests OK**
- Python suites all: **46 tests OK**
- `scripts/verify-fast.sh --no-engine`: **PASS** (TUI 119 tests, 0 warnings,
  static knob check, router tests)
- Docs updated: `docs/vitriol-router.md` affinity spill policy + test count.
