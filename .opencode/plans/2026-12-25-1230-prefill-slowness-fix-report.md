# Report — Prefill slowness fix: pure-append cache reuse, decode batching, router affinity TTL/persistence + spill policy (2026-12-25 12:30)

- Plan: `.opencode/plans/2026-12-25-1150-prefill-slowness-fix-plan.md`
- Diagnosis: `.opencode/plans/2026-12-25-1140-prefill-slowness-diagnosis.md`
- Commits: engine `d952c02`, router `0d70153`, docs/report this commit
- Status: implemented, tested, deployed; live verification recorded below.

## Changes

### Engine (`d952c02`)

- `engine/tools/server/server-context.cpp` (`launch_slot_with_task`, SLOT_STATE_STARTED):
  - **pure-append fast path**: after the restored-state coverage block and before the SWA
    checkpoint gate, compute
    `pure_append = !has_mtmd && has_new_tokens && n_past > 0 && n_past == slot.prompt.tokens.size() && pos_max == n_past - 1`;
    if true set `restored_covered = true` (log INFO
    `prompt cache: pure append accepted (n_past = …, pos_max = …, prompt = …)`). No change
    to `keep_first`/`seq_rm`/checkpoints; divergent/restored-overshoot paths unchanged.
  - **diagnostics**: INFO `prompt cache: checkpoint search (n_past, slot_prompt, pos_min,
    pos_max, pos_min_thold, checkpoints)` when the gate fires.
- `engine/src/llama-memory-hybrid-iswa.cpp` / `llama-memory-hybrid.cpp`: per-seq ubatching
  for Inkling2 is now gated on `balloc.get_n_tokens() > 8` so decode-sized batches
  (two 1-token decoding slots) still pack into one multi-seq ubatch (one forward pass),
  while prompt batches stay single-sequence (preserving the 2026-12-24 banded-OOM fix).
- `engine/tests/test-batch-alloc.cpp`: new `split_equal_small_multi_seq` case (two
  1-token sequences with `per_seq=false` -> one ubatch, `n_tokens=2`, `n_seqs=2`,
  `n_seqs_unq=2`); existing per-seq cases retained.
- `scripts/test-pure-append.sh` (new): two concurrent ~8k-token slots; turn 1 then
  `P+suffix` turn 2; asserts turn-2 `timings.prompt_n` small, no
  `forcing full prompt re-processing`, cached-token delta ≥ 70% of turn-1 prompt tokens,
  and deterministic output equal to a fresh-cache reference server.

### Router (`0d70153`)

- `scripts/vitriol-router.py`:
  - `affinity_ttl_s` (0 = fallback to `session_ttl_s`) separates sticky session lifetime
    from the short `session_ttl_s` active-reservation window used by `_reserved_counts`;
  - `affinity_state_file` persists `{session: [upstream, slot, last_used]}` atomically
    (throttled ≤1/s, pruned to `affinity_ttl_s` at load); load/save logging to stderr;
  - failover checks and `_evict_sessions_locked` use `affinity_ttl_s`; `/router/status`
    exposes `ttl_s`, `affinity_ttl_s`, `affinity_state_file`;
  - **large-prompt spill policy**: for `est_tokens > spill_max_tokens`, GPU0 is skipped
    only while a faster upstream is **completely idle** (`o.slots` non-empty and all
    `is_processing` false). Once GPU1 has an active session or no free slot, GPU0 is
    eligible and the reserved-count sort sends the new large prompt there (2+2 spread);
    both busy still queues on the highest-priority healthy upstream.
- `scripts/test_vitriol_router.py`: 36 tests pass — added
  `test_no_spill_of_large_prompt_when_fast_idle`,
  `test_large_prompt_spills_when_fast_busy`, `test_large_prompt_spills_when_fast_full`,
  `test_large_prompt_queues_when_both_busy`, `test_affinity_outlives_active_reservation`,
  `test_affinity_state_persistence`; updated old spill expectations and tool-estimate
  spill expectation.
- `scripts/router.toml.example`, `docs/vitriol-router.md`: config fields and policy
  wording/test count (36) updated.
- Live config `~/.vitriol/router.toml` (backup `/scratch/router.toml.bak-20261225`):
  `affinity_ttl_s = 86400`, `affinity_state_file = "/home/randozart/.vitriol/router-affinity.json"`
  (kept `session_ttl_s = 1800`, `spill_max_tokens = 16384`).

## Tests (all pass)

- `engine/build/bin/test-batch-alloc`: **34 tests / 240 assertions, 0 failures**
  (includes new small-multi-seq + earlier per-seq cases).
- `engine/build/bin/test-chat`: `[chat] All tests passed!`.
- `engine/build/bin/test-alloc`: all pass incl. `test_sched_reserve_failure_no_segv`.
- `scripts/test-pure-append.sh` on scratch GPU0 (`VITRIOL_TEST_DEVICE=0
  VITRIOL_GPU_SM_CAP=0.65 VITRIOL_KV_VRAM_CELLS=32768`, port 8385):
  `PASS: pure append cache reuse verified: [8361, 7601] -> [264, 240] cached_delta 15962.0`
  (both concurrent slots' turns re-prefilled only the suffix; outputs equal fresh
  reference).
- `scripts/test-banded-unified.sh` on scratch GPU0 (same env): ref/gap/concurrent pass
  (`concurrent ok 34 34`, `use_pos=1`, no dense/OOM lines).
- `python3 -m unittest scripts/test_vitriol_router.py`: **36 tests OK**.

## Deployment

- GPU0 `vitriol-server-gpu0.service`: started 12:07 with new engine binary
  (PID 1488545); config retains `ctx_checkpoints = 8`, `cache_ram = 2048`.
- GPU1 `vitriol-server.service`: restarted 12:24:48 at an all-idle window
  (PID 1534631, NRestarts=3); new engine binary, argv `--cache-ram 2048 --ctx-checkpoints 8`.
- Router: restarted at the same idle window with new code/config; `vitriol-router.service`
  active; `/router/status` reports
  `{'count': 0, 'ttl_s': 1800, 'affinity_ttl_s': 86400.0,
    'affinity_state_file': '/home/randozart/.vitriol/router-affinity.json', 'max': 256}`
  and both upstreams up with 2 slots each.

## Live verification (2026-12-25 12:25–12:28)

- **Router spill policy live**: at 12:25:33 `pck:01a27b3a…` routed `gpu1 slot 0
  free-fast` (GPU1 fully idle); at 12:26:14 `pck:01a27366…` (large est 65,135) routed
  **`gpu0 slot 0 reason=spill`** while GPU1 was busy, i.e. the new policy produced a
  2-card spread instead of two sessions on GPU1. Affinity file created:
  `{"pck:01a27b3a…":["gpu1",0,…],"pck:01a27366…":["gpu0",0,…]}`.
- **GPU0 pure-append live**: task 2936 (restored slot state, 80,096 cached tokens; only
  1,792 new tokens processed, progress 0.99) released with `n_tokens = 82,811`; next
  request task 3067 on the same slot logged
  `prompt cache: pure append accepted (n_past = 82811, pos_max = 82810, prompt = 82811)`
  — exactly the fast path, and generation proceeded (single-slot deep decode ~3.44 t/s).
- **GPU1 first post-restart request**: at 12:25:33 task 127 landed on gpu1 slot0 whose
  sidecar-restored state belonged to another point (log:
  `prompt cache: checkpoint search (n_past = 7706, slot_prompt = 83110, pos_min = 83109,
  pos_max = 83109, pos_min_thold = 6682, checkpoints = 1)` then `forcing full prompt
  re-processing`); it is single-slot full prefilling at ~338 t/s. This is expected once
  after the router restart because the new `router-affinity.json` was empty at 12:24
  (affinity from before the restart was lost); with persistence now writing, subsequent
  sessions keep their card/slot. (The diagnostic line confirms `n_past`/`slot_prompt`
  values live; no silent bypass.)
- **Router affinity persistence file** now exists at
  `~/.vitriol/router-affinity.json`; subsequent restarts will reload it (unit-tested).
- No `Compute error` / `failed to reserve graph` / `cudaMalloc failed` in either engine
  log after deployment; both engines active; `/slots` 4 × 184,320.

## Notes / residual follow-ups

- The 12:25 GPU1 stale-restore full prefill was a transient consequence of restarting
  the router without pre-seeding its new state file; after the first request the state is
  persisted. Future restarts should keep the matching session/slot.
- Restored states that overshoot a genuinely shifted/compacted prompt still fall back to
  full re-prefill (honest; checkpoint-ring persistence not implemented).
- Decode speed with deep host-tiered KV (~3.4 t/s GPU0 single-slot; earlier ~0.8–1.1 t/s
  per slot with two slots) remains host-memory bound; W2 only removes the doubled
  forward pass for concurrent decode. `vram_cells` tuning / per-card deep-session policy
  left as follow-up (no benchmarking in this lap).
- Live PyPI/CI not run; repo-local tests/verification only.
