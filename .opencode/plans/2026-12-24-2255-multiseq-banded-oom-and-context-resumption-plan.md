# PLAN — Fix multi-seq banded OOM ("Compute error.") + GPU0 context resumption + router prompt estimate (2026-12-24 22:55)

- Status: DONE (executed 2026-12-24 23:43; see report `2026-12-24-2335-multiseq-banded-oom-and-context-resumption-report.md`)
- Scope: VITRIOL engine (`engine/src`, `engine/tests`, `scripts/test-banded-unified.sh`),
  GPU0 lane config (`/home/randozart/vitriol-gpu0/.vitriol/config`), 4-slot router
  (`scripts/vitriol-router.py`, `scripts/test_vitriol_router.py`), docs.
- Prep: `.opencode/plans/2026-12-24-2250-compute-error-and-context-resumption-research.md`
- Baseline: VITRIOL `main` @ `3303e07`; live GPU1 PID 1038084 (8281), GPU0 PID 1003037 (8280),
  router 8279 active.
- Constraints: **no benchmarking** (functional verification only); keep
  `alias = Lapis Occultus`; restart GPU1 only inside an idle window (poll `/slots`,
  never interrupt a live session); scratch servers on ports 8382–8385; never touch
  `/scratch/kvtier/slot0.bin` or `~/.vitriol/checkpoints-kintsugi-reference`.

## 0. Evidence (condensed from the research note)

1. **"Compute error." = `llama_decode` return < -1** (`engine/tools/server/server-context.cpp:4309-4325`).
   The 22:31:45 local GPU1 event (current PID 1038084, log `/tmp/opencode/vitriol_gen.log`
   elapsed `21.25.977`): `cudaMalloc failed: out of memory`, `failed to allocate CUDA0 buffer
   of size 5116463360` (4,879.44 MiB), `failed to reserve graph`, `llama_decode: ret = -2` →
   `Compute error.` → both active tasks (6781, 6935) failed and **both slots' prompts were
   cleared** (`server-context.cpp:4331-4343`), so the next task 6944 re-prefilled from 0.
2. **Trigger = 2 concurrent prompt sequences on one engine** (`--parallel 2` per card):
   with `--kv-unified`, `llama_memory_hybrid_iswa::init_batch` calls
   `split_equal(n_ubatch, !unified=false, …)` (`engine/src/llama-memory-hybrid-iswa.cpp:88`),
   which packs both sequences into one 256-token ubatch (`ubatch.n_seqs_unq = 2`,
   `engine/src/llama-batch.cpp:510-551`). Inkling2's banded-attention path refuses
   multi-seq ubatches (`ub.n_seqs_unq != 1` at `engine/src/llama-graph.cpp:3367`; call site
   `engine/src/models/inkling2.cpp:702`), falls back to dense `kq_b`
   (`inkling2.cpp:705-724`): 24 heads × ~91k cells × 256 tok × 4 B ≈ 2.24 GB/bias tensor,
   arena peak ≈ 4.88 GiB (matches W1b's "3.3 GiB at 66k"). VRAM headroom under load was
   ~1.2–2.7 GiB → OOM. W1b only covered single-seq gapped-cell layouts.
3. **GPU0 context resumption is dead**: `/home/randozart/vitriol-gpu0/.vitriol/config:69`
   `ctx_checkpoints = 1` (GPU1 profile `:65` has 8). Inkling2 is hybrid-iswa
   (`sliding_window=1024`, 8/48 full-attention blocks, shortconv recurrent):
   `llama_memory_hybrid_iswa::seq_pos_min` is `max(attn, recr)` (`:177-180`) and
   `llama_kv_cache_iswa::seq_pos_min` is the SWA cache min (`llama-kv-cache-iswa.cpp:142-145`),
   so deep sessions always have `pos_min` near the tail. The server's checkpoint gate
   (`server-context.cpp:3822, 3935-3947`) needs a checkpoint with `pos_min < pos_next − n_swa`;
   a 1-entry ring only keeps the newest tail checkpoint → `do_reset` → full re-prefill
   (`:3972`). GPU0 log: 8 `forcing full prompt re-processing`, every turn re-prefills
   58k–67k tokens at ~230–240 t/s (~4.5 min), `prompt_tokens_cached_total = 0`; GPU1
   has `563,305` cached and currently `n_prompt_tokens_cache = 32,869`.
4. **Router spill/affinity**: `pck:01a27b3a…` spilled to GPU0 at 22:10 during the GPU1
   restart, then affinity (TTL 1800 s) pinned it there. `estimate_tokens`
   (`scripts/vitriol-router.py:247-278`) counts only message/input text, not tool schemas
   (observed 21.8k est vs actual ~58–67k-token prompts). Spread-by-fewest-sessions
   (`:341-355`) is intentional (4 streams 2+2) and stays.
5. Per-slot capacity is fine: 2 × 184,320 = 368,640 pool per card, server per-slot cap
   enforced (`server-context.cpp:1364-1391`).

## 1. Goals

1. Multi-sequence ubatches on Inkling2 never take the dense `kq_b` path → no graph-reserve
   OOM, no `Compute error.`, and no collateral wipe of the sibling slot's KV.
2. A continuing session on GPU0 resumes with a non-zero prompt cache (incremental turns)
   instead of re-prefilling its whole prompt; ring memory stays bounded.
3. The router's prompt-size estimate reflects the engine's Responses flattening so
   `spill_max_tokens` blocks oversized cold prompts from GPU0 while GPU1 is up, without
   changing the intended 2+2 spread for normal sessions.
4. No behavioural change to single-slot operation, existing test outputs, or the
   4-slot capacity/affinity/spill invariants.

## 2. Invariants

- **I1 (single-seq banded guarantee)**: For `LLM_ARCH_INKLING2` / `LLM_ARCH_INKLING2_LOOP`
  on a unified KV pool, every ubatch with `n_tokens > 32` that reaches the graph has
  `ub.n_seqs_unq == 1`; the dense fallback is never exercised for large multi-seq
  ubatches. Pinned by `test-batch-alloc` per-seq split tests + `scripts/test-banded-unified.sh`
  concurrent mode asserting no `[banded] dense` and no reserve/OOM lines.
- **I2 (fail-closed reserve stays)**: No weakening of `ggml_gallocr` fail-closed
  behaviour (W1 regression `test-alloc::test_sched_reserve_failure_no_segv` still passes).
- **I3 (output parity)**: Greedy outputs for the existing serial/gapped banded test and
  single-slot requests are unchanged; `test-chat`, `test-alloc`, `test-batch-alloc` pass.
- **I4 (checkpoint ring)**: GPU0 runs with `ctx_checkpoints = 8` (same as GPU1; ~48.7 MiB
  host per checkpoint × 8 = ~390 MiB per slot worst case); `MemAvailable` stays > 12 GiB.
- **I5 (resumption)**: A continuing session on GPU0 emits `prompt_tokens_cached_total > 0`
  and does not print `forcing full prompt re-processing` for plain appends (after warm-up);
  GPU1 keeps its existing cache hits.
- **I6 (router policy)**: Single upstream / affinity / spill gate / spread invariants
  unchanged (29 existing router tests + new estimate tests pass); `spill_max_tokens`
  still 16384; the 4-slot 2+2 spread for small new sessions is preserved.
- **I7 (idle restarts)**: Every live restart (GPU0, GPU1, router) happens only when the
  relevant `/slots` show no in-flight processing (3 s poll, ≤240 s deadline; abort and
  report rather than interrupt a live session). No sudo required for config-only changes.

## 3. Work packages

### W1 (P0) — Engine: per-sequence ubatching for Inkling2 banded attention

Files:
- `engine/src/llama-batch.h` / `.cpp` (`split_equal` signature + implementation)
- `engine/src/llama-memory-hybrid-iswa.h/.cpp` (store per-seq flag; pass to `split_equal`)
- `engine/src/llama-memory-hybrid.h/.cpp` (same conditional for completeness; Inkling2 uses
  hybrid-iswa because it has SWA)
- `engine/src/llama-arch.h/.cpp` (optional small helper `llm_arch_requires_single_seq_ubatch`
  returning true for `INKLING2` / `INKLING2_LOOP`; or inline arch check in the two memory
  classes if helper is overkill)
- `engine/src/llama-graph.cpp` (diagnostic only)
- `engine/tests/test-batch-alloc.cpp` (new splitter unit tests)
- `scripts/test-banded-unified.sh` (concurrent regression mode)

Design:
1. Extend `llama_batch_allocr::split_equal(uint32_t n_ubatch, bool sequential,
   uint32_t n_keep_tail, bool per_seq = false)` (or add a sibling method; keep default
   `false` so every existing caller is byte-identical). When `per_seq` is true, stop the
   sequence-set collection loop after the first sequence set (`n_seqs = 1`); the existing
   expansion loop and `n_keep_tail` logic then apply to that one sequence set. Coupled
   sequences (shared token seq_set) keep their existing semantics because the first
   seq_set may contain multiple coupled seq ids.
2. In `llama_memory_hybrid_iswa` (and `llama_memory_hybrid`), remember whether the model
   requires single-seq ubatches (`model.arch == LLM_ARCH_INKLING2 ||
   model.arch == LLM_ARCH_INKLING2_LOOP`). In `init_batch`, call
   `balloc.split_equal(n_ubatch, /*sequential=*/!unified, keep_tail, per_seq)` where
   `per_seq` is the arch capability (only when `!embd_all`; `embd_all` already uses
   `split_seq`).
3. Add a `VITRIOL_INKLING_BANDED_LOG`-gated diagnostic when `build_attn_banded_rel` is
   bypassed for an ineligible large ubatch, e.g.
   `[banded] dense il=%d n_tokens=%lld n_seqs_unq=%u` (also promote the existing
   `banded_log` static to the top of the function so early returns can use it). No log
   change when the env var is unset.
4. Keep the banded CUDA kernel unchanged; multi-seq banded support is out of scope
   (per-seq ubatches make the single-seq kernel sufficient and preserve current graph
   shapes for single-slot traffic).

Tests:
- `engine/tests/test-batch-alloc.cpp`: add per-seq cases near `test_split`/`test_keep_tail`:
  - two independent sequences (e.g. 4 and 2 tokens): `split_equal(8,false,0,true)` yields
    ubatch 1 = seq 0 only (`n_seqs_unq == 1`, `n_seqs == 1`, positions/tokens in order),
    ubatch 2 = seq 1 only, then empty; total used == 6;
  - interleaved batch order (seq 0 tokens then seq 1 tokens, and interleaved cases) still
    yields one seq per ubatch;
  - `per_seq=true` + `n_keep_tail > 0`: tail preservation behavior matches existing
    `test_keep_tail` expectations per sequence;
  - `per_seq=false` paths unchanged (existing tests pass).
- `scripts/test-banded-unified.sh`: add `concurrent` mode:
  - start scratch server (port from arg, default stays overridable; use port 8385),
    `VITRIOL_INKLING_BANDED_LOG=1`, par=2, unified, same flags as today;
  - Python `ThreadPoolExecutor` sends two concurrent `/completion` requests pinned to
    `id_slot` 0 and 1 with prompts ~3–4k tokens each (repeated sentences, greedy temp 0);
  - assert both return 200 and the server log has no `failed to reserve graph`,
    `failed to allocate CUDA`, `Compute error`, or `[banded] dense` lines;
  - keep existing `ref` / `gap` modes and exit codes.
- Build/test commands (foreground, bounded):
  - `cmake --build engine/build --target test-batch-alloc -j 12 && ./engine/build/bin/test-batch-alloc`
  - `cmake --build engine/build --target test-batch-alloc test-alloc test-chat -j 12` (if
    target syntax requires one target per invocation, build each) and run each binary;
  - `cmake --build engine/build --target llama-server -j 12` (produces
    `engine/build/bin/vitriol-server`).
- Acceptance: unit tests pass; concurrent script passes on a scratch GPU; after deploy
  no `Compute error` / `failed to reserve graph` in either live log under concurrent
  two-slot prompts.

### W2 (P0) — GPU0 checkpoint ring (context resumption)

Config change (no code):
- `/home/randozart/vitriol-gpu0/.vitriol/config:69`: `ctx_checkpoints = 1` → `8`
  (matches GPU1; `checkpoint_every_n_tokens = 8192` stays; ring reach = 65,536 tokens;
  host cost ≈ 48.7 MiB per checkpoint per slot; worst-case 2 slots ≈ 780 MiB).
- Leave `cache_ram = 512` unchanged for now (optional follow-up: 2048 for parity if
  disk restores are frequent; would add ~1.5 GiB host cache; MemAvailable currently
  23.4 GiB and I4 requires > 12 GiB).
- Update `docs/CONFIG_REFERENCE.md` daily-lane paragraph (currently says
  `ctx_checkpoints = 8` on the daily lane) to state both lanes use 8; update the
  `.opencode/plans/2026-12-24-1830-4slot-hardening-report.md` note? (prior report is a
  record — do not rewrite; put the delta in the new report).
- Backup the config before edit (e.g. copy to `/scratch/vitriol-gpu0-config.bak-20261224`
  or note exact line; no repo change needed for backup).

Restart + verification:
- Wait for GPU0 `/slots` idle (`is_processing` false on both slots; 3 s poll, ≤240 s
  deadline; abort/report if a long prefill is active beyond deadline).
- Terminate MainPID of `vitriol-server-gpu0.service` (Restart=always re-execs
  `scripts/vitriol serve --detach` with the new config; single-unit polkit path is fine).
- Verify argv includes `--ctx-checkpoints 8` and `/slots` shows 2 × `n_ctx = 184320`.
- Live acceptance: observe at least two consecutive turns of the active GPU0 session:
  - `/metrics` on 8280: `prompt_tokens_cached_total` increases (was 0);
  - GPU0 log: no `forcing full prompt re-processing` on a plain continuing turn (or
    markedly fewer than every turn); `prompt processing` progress no longer starts at
    0.02 for every turn;
  - `MemAvailable` > 12 GiB (`free -m`); no new `Compute error` lines.
  - If the ring-8 change does not yield cache hits (e.g. because the session's LCP
    mismatch requires a checkpoint beyond the ring), record the exact log lines and stop
    for a follow-up instead of changing engine restore semantics in this plan.

### W3 (P1) — Router: engine-aware prompt token estimate

Files: `scripts/vitriol-router.py`, `scripts/test_vitriol_router.py`,
`docs/vitriol-router.md` (+ `docs/CONFIG_REFERENCE.md` router note if needed).

Design:
- Replace the chars/4 count over a few fields with an estimate that mirrors what the
  engine actually sends to the prompt for Responses requests:
  - text content: sum string lengths collected from `instructions`, `messages`/`input`
    content (reuse/extend the existing recursive collector; also count plain input
    strings), `prompt`;
  - tools: iterate `body.get("tools")` (and `functions` for legacy chat):
    - `type == "function"` (flat): add `len(json.dumps(tool, separators=(",",":")))`;
    - `type == "namespace"`: skip when `name.startswith("mcp__codex_apps__")` (matches
      engine `namespace(codex-apps)` skip); otherwise add the serialized entry length only
      while cumulative namespace bytes are within the engine budget (default 32768 B,
      read `VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES` with the same default 32768) and
      count the entry even if `<namespace>` inner tools are unknown types (engine counts
      their bytes against the budget);
    - other types (`web_search` etc.): add 0 (skipped, not passed to the model).
  - return `max(1, total_chars // 4)` (preserve `estimate_tokens({}) == 0` and existing
    `{"input": "y"*400}` behavior).
- Keep `spill_max_tokens` default 16384 and the spread-by-fewest-sessions rule unchanged.

Tests (`scripts/test_vitriol_router.py`):
- extend `test_estimate_tokens`: a body with a huge `mcp__codex_apps__*` namespace is
  not counted as thousands of tokens; a flat `function` tool and a small namespace do
  increase the estimate; budget cutoff ignores an over-budget namespace; deterministic.
- new route test: body-derived `est_tokens` > `spill_max_tokens` with gpu1 busy routes
  to `queue` on gpu1 (not `spill` to gpu0); a small-prompt session still spreads to gpu0
  by fewest-sessions; existing 29 tests remain green.
- Update `docs/vitriol-router.md` "New session" wording (chars/4 → engine-aware estimate)
  and test count.

Restart + verification:
- Run unittest suite (`python3 -m unittest scripts/test_vitriol_router.py -v`).
- Restart `vitriol-router.service` only at an all-four-slots-idle window (router restart
  drops in-flight streams; poll merged `/slots` via 8279, 3 s interval, ≤240 s deadline).
- Verify `GET /router/status` healthy and an upstream probe decision logs an updated
  `est_tokens`; no new `spill` of >16k-token sessions to gpu0 while gpu1 is up.

### W4 — Rollout, report, commit hygiene

- Build and unit tests before any live restart.
- Scratch-band test execution: to run `scripts/test-banded-unified.sh` without disturbing
  the display or live GPU1, use a window where `vitriol-server-gpu0.service` is stopped
  (after its idle poll), run `VITRIOL_TEST_DEVICE=0 VITRIOL_GPU_SM_CAP=0.65
  VITRIOL_KV_VRAM_CELLS=32768 scripts/test-banded-unified.sh <model> 8385` (green-context
  SM cap keeps desktop safe; port 8385 in the 8382–8385 test range; script uses its own
  scratch slot dir), then restart GPU0 after the test. Do not run it against a live
  card's occupied VRAM.
- Restart order (each after idle poll): GPU0 (new binary + ctx_checkpoints=8) → GPU1
  (new binary; same-idle-window recipe as 2026-12-24: poll 8281 `/slots`, `kill -TERM
  MainPID`, wait `/health` 200) → router (all-idle).
- Commit plan as its own docs commit or with W1 per convention; separate commits:
  1. engine: per-seq ubatch split + diagnostic + tests (`llama-batch`, hybrid memory,
     graph, `test-batch-alloc.cpp`, `test-banded-unified.sh`);
  2. router: engine-aware estimate + tests + docs;
  3. docs/report: GPU0 config note, `CONFIG_REFERENCE.md`, report
     `.opencode/plans/2026-12-24-<time>-multiseq-banded-oom-and-context-resumption-report.md`.
  Include the new plan + research note links; do not touch unrelated untracked plans.
- Rollback: revert the engine commit and rebuild/restart at idle; restore GPU0 config
  line `ctx_checkpoints = 1` from backup and restart GPU0 at idle; revert router script
  and restart router at all-idle.

## 4. Verification gates (summary)

1. `engine/build/bin/test-batch-alloc` — new per-seq split cases + existing suite pass.
2. `engine/build/bin/test-alloc` (`test_sched_reserve_failure_no_segv`) + `test-chat`
   pass.
3. `scripts/test-banded-unified.sh <model> 8385` passes `ref`, `gap`, and `concurrent`
   modes on scratch GPU (after GPU0 stopped with smoke cap env) — no reserve/OOM/dense
   large multi-seq lines, outputs match greedy reference.
4. `python3 -m unittest scripts/test_vitriol_router.py -v` — all existing + new tests.
5. Live (`/slots`, `/metrics`, logs, `router/status`):
   - `/slots` 4 × 184,320; GPU0 process argv shows `--ctx-checkpoints 8`;
   - GPU0 `prompt_tokens_cached_total > 0` and no repeated `forcing full prompt
     re-processing` on a continuing session; GPU1 cache hits preserved;
   - 0 `Compute error`, 0 `failed to reserve graph` in both live logs after deployment;
   - `MemAvailable > 12 GiB`; desktop/kwin undisturbed (GPU0 smoke cap unchanged);
   - router status healthy, log decisions show expected estimates; 2+2 spread preserved.

## 5. Out of scope / follow-ups

- Multi-sequence visibility in the banded CUDA kernel (per-seq mask/positions in
  `ggml-cuda/fattn-banded.cu`); revisit only if mixed-seq ubatches become important.
- Pure-append skip of the checkpoint gate for hybrid/SWA live slots (would avoid
  rollback-back-to-checkpoint truncation even with ring 8); requires careful verification
  against upstream SWA semantics and is not needed for the reported failure once ring 8
  is active.
- W3 checkpoint-ring persistence across restarts / restore selection; `--cache-idle-slots`
  evaluation; GPU0 `cache_ram = 2048` optional parity.
- The pre-existing untracked research/plans from earlier laps (`.opencode/plans/2026-12-18*`
  etc.) — leave untouched.
