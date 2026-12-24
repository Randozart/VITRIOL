# Report — multi-seq banded OOM ("Compute error.") + GPU0 context resumption + router estimate (2026-12-24 23:35)

- Plan: `.opencode/plans/2026-12-24-2255-multiseq-banded-oom-and-context-resumption-plan.md`
- Research: `.opencode/plans/2026-12-24-2250-compute-error-and-context-resumption-research.md`
- Commits: engine `ad2c017`, router `48d2e88` (+ this docs/report commit)
- Status: deployed and verified live; see Verification below.
- Extra fix found during live verification: `server-context: busy pinned slot must not run prompt cache update` (included in this change set).

## Root causes (confirmed)

1. **`Compute error.` = decode `ret = -2` after CUDA graph reserve OOM** on GPU1
   (22:31:45.977 local, 4,879.44 MiB CUDA0 buffer request, `server-context.cpp:4309-4343`).
   Trigger: `--kv-unified` → `llama_memory_hybrid_iswa::init_batch` used non-sequential
   `split_equal`, packing both slots into one 256-token ubatch (`ub.n_seqs_unq = 2`);
   Inkling2 banded attention declined (`llama-graph.cpp:3367`) → dense `kq_b` reservation
   (~4.88 GiB). Error path then cleared the sibling slot's prompt as collateral.
   W1b had only covered single-sequence gapped cells.
2. **GPU0 re-prefilled its whole prompt on every turn**: `ctx_checkpoints = 1` in the
   isolated GPU0 config while Inkling2 hybrid-iswa needs a checkpoint older than
   `pos_next − n_swa` (1024) for any deep-session reuse (`server-context.cpp:3822,
   3935-3972`). GPU0 log showed 18 × `forcing full prompt re-processing` and a stuck
   Codex session (`pck:01a27b3a…`) whose growing prompt took 11+ minutes to re-prefill,
   was canceled by the client, and immediately retried (logs at 23:21: cancel task 11947).
   `cache_ram = 512` was also too small for the 140k-token state (`prompt state size
   710.401 MiB exceeds cache size limit 512.000 MiB, skipping`).
3. **Router estimate ignored tool schemas** (est ~21.8k vs actual ~55–82k-token prompts),
   so `spill_max_tokens` could not protect GPU0 from large cold prompts.

## Changes

### Engine (commit `ad2c017`)

- `engine/src/llama-batch.h/.cpp`: `split_equal(..., bool per_seq = false)`; `per_seq`
  stops sequence-set collection after the first set so each ubatch carries one sequence
  set while keeping the existing expansion + `n_keep_tail` logic.
- `engine/src/llama-arch.h/.cpp`: `llm_arch_requires_per_seq_ubatch(arch)` (true for
  `LLM_ARCH_INKLING2`, `LLM_ARCH_INKLING2_LOOP`).
- `engine/src/llama-memory-hybrid-iswa.h/.cpp` and `llama-memory-hybrid.h/.cpp`: store
  the arch capability; pass `per_seq_ubatch` into `split_equal` in `init_batch`.
- `engine/src/llama-graph.cpp`: under `VITRIOL_INKLING_BANDED_LOG`, emit
  `[banded] dense il=… n_tokens=… n_seqs_unq=… n_kv_b=…` when the banded path declines an
  ubatch.
- `engine/tests/test-batch-alloc.cpp`: new tests `split_equal_per_seq`,
  `split_equal_per_seq_coupled`, `per_seq_preserves_tail` (33 tests, 234 assertions, 0 failures).
- `scripts/test-banded-unified.sh`: new `concurrent` mode — two concurrent pinned prompt
  requests (`id_slot` 0/1), asserts both reply, no reserve/OOM/`Compute error`, no
  `[banded] dense` line, banded path logged.

### GPU0 config (`/home/randozart/vitriol-gpu0/.vitriol/config`)

- `ctx_checkpoints = 1` → `8` (same as GPU1; ~48.7 MiB host per checkpoint, ring reach
  65,536 tokens).
- `cache_ram = 512` → `2048` (same as GPU1; 512 MiB skipped a 710 MiB prompt state).
- Backup of pre-change config: `/scratch/vitriol-gpu0-config.bak-20261224`.
- `docs/CONFIG_REFERENCE.md` updated (both lanes `ctx_checkpoints = 8`, reasoning).

### Router (commit `48d2e88`)

- `scripts/vitriol-router.py`: `estimate_tokens` now counts message/input text +
  engine-flattened tool schemas: flat `function` tools, non-`mcp__codex_apps__` namespace
  entries up to `VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES` (default 32768); Codex app
  namespaces and skipped tool types ignored. Also counts `arguments`/`output` text.
- `scripts/test_vitriol_router.py`: 31 tests pass (added tool-schema cases + spill-gate
  test using the tool estimate).
- `docs/vitriol-router.md`: estimate formula + updated test count.

## Verification

- `test-batch-alloc`: 33 tests / 234 assertions, 0 failures.
- `test-chat`: `[chat] All tests passed!`.
- `test-alloc`: all passed incl. `test_sched_reserve_failure_no_segv`.
- `scripts/test-banded-unified.sh` on scratch GPU0 (`VITRIOL_TEST_DEVICE=0
  VITRIOL_GPU_SM_CAP=0.65 VITRIOL_KV_VRAM_CELLS=32768`, port 8385, GPU0 engine stopped):
  ref/gap/concurrent all passed; `concurrent ok 34 34`; no reserve/OOM/dense lines.
- Router tests: `python3 -m unittest scripts/test_vitriol_router.py` → 31 tests OK.
- Deployed binaries/config:
  - GPU0 `vitriol-server-gpu0.service` PID 1192557 (started 23:22), argv
    `--cache-ram 2048 --checkpoint-min-step 8192 --ctx-checkpoints 8`.
  - GPU1 `vitriol-server.service` PID 1195454 (started 23:24, NRestarts=1), argv
    `--cache-ram 2048 --ctx-checkpoints 8`, `/slots` 2 × 184,320.
  - Router `vitriol-router.service` restarted with new estimate; `/router/status` healthy.
  - Note: GPU1 had no idle window at 23:24 (both slots busy with full 70k prefills and the
    old binary approaching the dense-reserve OOM at n_kv > 34k); restarted during that
    window instead of waiting for the OOM to fire; the two sessions retried, landed on GPU0
    while GPU1 was down (spill allowed when fast upstream is down), and are now running
    concurrently on the new GPU0 binary.
- **Live proof of the per-seq fix** (GPU0, two concurrent ~70–82k-token prompts on the new
  binary): at 23:27 the combined used-cell count passed 43k with VRAM steady at 10,648 MiB
  and **0** `failed to reserve graph` / `cudaMalloc failed` / `Compute error` lines — the old
  binary's dense fallback would have needed >2 GiB and OOMed around 34k cells.
- **GPU0 resumption check — PASSED**:
  - synthetic two-turn probe on 8280 slot 1 (P = 8,401 prompt tokens; P + suffix):
    turn 1 `prompt_n = 8401` (27.7 s); turn 2 `prompt_n = 1080` (4.1 s) with
    `prompt_tokens_cached_total` delta **+8401** (full prefix reuse), no
    `forcing full prompt re-processing` in the new GPU0 log.
  - live Codex session on GPU0 slot 0 (`pck:01a27366…`, spilled during the GPU1 restart):
    `/slots` showed `n_prompt_tokens = 48410`, `n_prompt_tokens_cache = 36378`
    (75% cache hit) and GPU0 log has **0** `forcing full prompt re-processing` lines and
    **0** `Compute error` / `failed to reserve graph` / `cudaMalloc failed` lines.
- GPU0 log (new process PID 1215290): zero `forcing full prompt re-processing`, zero
  reserve/OOM errors. GPU1 log (new process PID 1232614): zero errors.

## Extra fix found during live verification — busy pinned slot cache corruption

While observing the two spilled concurrent prompts on GPU0 (old 23:22 process), the log
showed a deferred retry arriving on a busy pinned slot (`id_slot`) caused
`get_available_slot` to run the similarity/cache-update block with `f_sim_best = 0`
(`ret` came from `get_slot_by_id`, not the LCP loop), so `update_cache = true` →
`prompt_save` + `prompt_load` on the **in-flight** slot. The log showed
`disk fetch: restored … 6147 tokens` while the running task's progress dropped from 0.48
back to 0.09 (`prompt.n_tokens` reset mid-prefill). The router queues duplicate requests
on busy pinned slots, so this repeatedly clobbered GPU0 prefills.

Fix (`engine/tools/server/server-context.cpp:1806-1815`): in `get_available_slot`, after
the explicit `id_slot` lookup, return immediately when that slot is `is_processing()`
(the caller defers the task). The busy slot's prompt is never touched; free pinned slots
keep the existing LCP/cache-update behaviour.

Scratch regression (GPU0 stopped, `CUDA_VISIBLE_DEVICES=0`, `VITRIOL_GPU_SM_CAP=0.65`,
`VITRIOL_KV_VRAM_CELLS=32768`, port 8385, fresh cache dir):
- prompt A = 4,201 tokens, pinned `id_slot=0`; 1 s later a different prompt B pinned
  `id_slot=0` (deferred while A runs);
- result: `A prompt_n = 4201` (expected 4201, elapsed 13.1 s), B then ran on the same slot
  (`prompt_n = 2`, elapsed 12.2 s); no errors/dense/reserve lines. `PINNED_BUSY_OK`.

## Final live topology (2026-12-24 23:44)

- `vitriol-server.service` (GPU1, 8281) PID 1232614, NRestarts=2, active;
  `vitriol-server-gpu0.service` (GPU0, 8280) PID 1215290, active; router user unit active.
- Both engine argv: `-c 368640 --parallel 2 --kv-unified-per-slot 184320`,
  `--cache-ram 2048`, `--checkpoint-min-step 8192`, `--ctx-checkpoints 8`.
- `/slots` 4 × `n_ctx = 184320`; GPU0 slot 0 processing a real Codex turn with
  `n_prompt_tokens = 48410`, `n_prompt_tokens_cache = 36378`; GPU1 idle after restart.
- Router live `est_tokens` 55435 / 59477 / 61071 for the two Codex sessions (tool-aware
  estimate), vs ~22k before the change; spill decisions now mostly gated by
  `spill_max_tokens` while GPU1 is up (the 23:43 spill occurred only because GPU1 was
  restarting at that moment).
- `MemAvailable` ≈ 23.1 GiB (> 12 GiB invariant).
- Note on restarts: GPU1 had no idle window at 23:24 (two full ~70k prefills, old binary
  nearing the dense OOM); it was restarted, then again at 23:42 in an idle window (both
  slots idle for ~1 s) to load the busy-slot fix. GPU0 was restarted once at 23:22 (ring
  config) and once at 23:35 (busy-slot fix) during the client cancel/retry loop because no
  idle window existed while old-binary prefills kept being clobbered.

## Files changed

- Engine: `engine/src/llama-{arch,batch,graph}.{h,cpp}`,
  `engine/src/llama-memory-hybrid{,-iswa}.{h,cpp}`,
  `engine/tests/test-batch-alloc.cpp`, `scripts/test-banded-unified.sh`,
  `engine/tools/server/server-context.cpp` (busy pinned slot guard).
- Router: `scripts/vitriol-router.py`, `scripts/test_vitriol_router.py`,
  `docs/vitriol-router.md`.
- Docs/config: `docs/CONFIG_REFERENCE.md`; live
  `/home/randozart/vitriol-gpu0/.vitriol/config` (backup at
  `/scratch/vitriol-gpu0-config.bak-20261224`).
- Plan/research/report in `.opencode/plans/`.

## Follow-ups (not in this change)

- Persist checkpoint rings with saved slot states (W3) so restored states do not need
  ring-less full prefills on boot.
- Optional pure-append shortcut around the SWA checkpoint gate (if ring-8 truncation is
  still noticeable).
- Add the scratch busy-pinned-slot check as a committed regression script (currently
  documented here from the live scratch run).
