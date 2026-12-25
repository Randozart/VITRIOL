# PLAN — Fix slow prefill: pure-append cache reuse, decode batching, router affinity TTL (2026-12-25 11:50)

- Status: DONE (executed 2026-12-25 12:28; see report
  `.opencode/plans/2026-12-25-1230-prefill-slowness-fix-report.md`)
- Diagnosis: `.opencode/plans/2026-12-25-1140-prefill-slowness-diagnosis.md`
- Scope: VITRIOL engine prompt-cache path (`engine/tools/server/server-context.cpp`),
  small-batch ubatching (`engine/src/llama-memory-hybrid*.cpp`), new scratch regression
  script, router affinity TTL/persistence (`scripts/vitriol-router.py`, tests, live
  `~/.vitriol/router.toml`), docs/report.
- Baseline: `main` @ `8ac6c99` (engine `ad2c017` + `5f7b6c4`, router `48d2e88`).
- Constraints: **no benchmarking** (functional verification only); keep
  `alias = Lapis Occultus`; restart GPU1 / router only at idle windows; scratch servers on
  ports 8382–8385; never touch `/scratch/kvtier/slot0.bin` or
  `~/.vitriol/checkpoints-kintsugi-reference`.

## 0. Evidence (2026-12-25 11:34–11:38, fp: no code changes since)

- GPU1 both slots active, **~91–98 tokens/s per slot** while prompt-processing:
  - task 17527: `16,570` tokens in `181.40 s` = **91.34 t/s**
  - task 17579: `23,024` tokens in `234.47 s` = **98.19 t/s**
  - same build log max **427.9 t/s**, median 143.1 t/s; earlier 66k parity 288–335 t/s.
- GPU0 idle at **0 % util** since 2026-12-24 23:58; both sessions pinned to GPU1:
  - `pck:01a27366…` gpu1 slot0, `pck:01a27b3a…` gpu1 slot1 (`~/.vitriol/router.log`
    11:15:21/11:15:29 `free-fast`, thereafter `affinity`).
- Per-turn re-prefill is huge relative to new content:
  - slot0: previous release `n_tokens = 80,530`; next prompt `~81,327`; cache hit only
    `64,740` → **16.6k tokens re-prefilled** for a ~800-token delta.
  - slot1: previous release `n_tokens = 70,091` (earlier 70,585); cache hit `47,131` →
    **~23k tokens re-prefilled**.
- Mechanism: SWA checkpoint gate (`server-context.cpp:3827,3940-3952`) requires a
  checkpoint with `pos_min < pos_next - n_swa` (`n_swa = 1024`). For hybrid-iswa,
  `seq_pos_min` is `max(attn_swa.min, recr.min)` and the recurrent component returns a
  position near the tail, so with two concurrent deep sequences filling the shared SWA
  cache the condition fires every turn; the newest near-end checkpoint is rejected and
  selection falls back to the last user-start checkpoint, 16–23k tokens back. On
  single-slot runs with spare SWA cache (`size_swa = n_swa*n_seq_max + n_ubatch`,
  `llama-kv-cache-iswa.cpp:72-75`), `pos_min` stays older than the threshold and the same
  code reuses the full prefix (our two-turn GPU0 probe earlier: turn1 8,401 tokens →
  turn2 `prompt_n = 1080`, full prefix cached).
- **First turn after overnight idle was even worse**: at 11:15:21/11:15:29 the two
  requests hit **stale restored sidecar slot states** (`slot0.bin`/`slot1.bin` restored
  at the 23:43 GPU1 start) with `restored state overshoots the match (overshoot = 5,878 /
  61,582)` and an empty checkpoint ring → `forcing full prompt re-processing`; the first
  80k/70k-token prompts were re-prefilled from zero at ~190–428 t/s (GPU1 log lines
  20–30). Both happened because the sessions returned to a different slot/card than the
  one holding their state after affinity expired, not because the prompt cache was
  missing on their original card.
- Router spill gate (`vitriol-router.py:400-406`) excludes GPU0 for every prompt with
  `est_tokens > 16,384` while GPU1 is up; both Codex sessions are 55.6k–64.1k est, so
  GPU0 can never receive them. GPU0 was used only during yesterday's restarts/small
  traffic. Affinity TTL is `session_ttl_s = 1800` (`vitriol-router.py:64,716`): the two
  sessions were idle ~11 h overnight, their `(upstream, slot)` affinity expired, and at
  11:15 both were reassigned as fresh sessions to GPU1 (even though GPU0 slot0 still held
  an 80,096-token cached prompt matching `pck:01a27366…` from 23:58 the night before).
- Concurrent decode after the prompt finished is also slow: `n_gen=100, tg=0.78 t/s,
  tg_3s=0.79–1.09 t/s` (both slots generating). Per-seq ubatching
  (`llama-memory-hybrid-iswa.cpp:88-90`, `llama-batch.cpp:547`) forces two 1-token
  ubatches/forward passes for two decoding slots even though `build_attn_banded_rel` is
  only called for `n_tokens > 32` (`inkling2.cpp:702`) and a 2-token multi-seq ubatch uses
  a tiny dense bias.

## 1. Goals

1. A continuing live session on a pinned slot resumes from its **full cached prompt**
   when the new request is a strict extension (no re-prefill of 16–23k tokens; only the
   new turn tokens are processed).
2. Concurrent decode of two slots costs one forward pass for the pair, not two.
3. Returning sessions after long idle prefer the upstream/slot where their cache lives
   and still count as inactive for new-session spreading.
4. No correctness change for divergent prompts, restored states, checkpoint rollback, or
   the existing banded/dense safety rules.

## 2. Invariants

- **I1 (strict pure-append only)**: The fast path applies only when
  `n_past > 0`, `has_new_tokens`, `!slot.prompt.tokens.has_mtmd`,
  `n_past == slot.prompt.n_tokens()`, and memory
  `llama_memory_seq_pos_max(...) == n_past - 1`; it only sets the cache-coverage flag and
  skips the checkpoint search. `keep_first(n_past)` and
  `seq_rm(slot.id, pos_next, -1)` still run unchanged (no-op for a pure append:
  `llama-memory-recurrent.cpp:291-300` returns true when `p0 > cell.pos`).
- **I2 (output parity)**: Greedy output for a two-turn pure-append sequence with reused
  cache equals the output from a fresh cache / same prompt prefilled from zero.
- **I3 (rollback untouched)**: Any prompt divergence, restored state with overshoot, or
  non-exact prefix keeps the existing checkpoint ring / reset behaviour; the
  `forcing full prompt re-processing` path remains as the honest fallback.
- **I4 (small-batch safety)**: Multi-seq ubatches are only allowed for Inkling2 when the
  whole batch is small (≤ 8 tokens in this plan), so the dense path reserve stays small
  at max depth; large/mixed batches keep `per_seq` single-sequence ubatching.
- **I5 (router compatibility)**: Default router behaviour unchanged when `affinity_ttl_s`
  is unset; spill gate, spread, single-upstream handling, and `id_slot` injection
  unchanged; all 31 existing router tests pass plus new TTL/persistence tests.
- **I6 (no benchmarking)**: Verification is correctness, logs, `/slots`, `/metrics`
  counters and prompt-eval token counts — no timing benchmarks.
- **I7 (safe restarts)**: Engine binary restarts and router restarts happen at idle
  windows (poll `/slots`; 1–3 s poll; abort/report rather than interrupt a live stream);
  scratch tests use ports 8382–8385 and run on GPU0 while the GPU0 engine is stopped with
  `VITRIOL_GPU_SM_CAP=0.65`.

## 3. Work packages

### W1 (P0) — Engine: pure-append prompt-cache fast path + instrumentation

File: `engine/tools/server/server-context.cpp` (`launch_slot_with_task`,
SLOT_STATE_STARTED block around lines 3743–3995).

Implementation:
1. After the `slot.prompt_restored` coverage block (`:3889-3939`) and before
   `if (!restored_covered && pos_min >= pos_min_thold)` (`:3940`), compute:
   ```
   if (!restored_covered) {
       const llama_pos pos_max = llama_memory_seq_pos_max(llama_get_memory(ctx_tgt), slot.id);
       const bool pure_append =
           !slot.prompt.tokens.has_mtmd && has_new_tokens && n_past > 0 &&
           (size_t) n_past == slot.prompt.tokens.size() &&
           pos_max == (llama_pos) n_past - 1;
       if (pure_append) {
           restored_covered = true;  // or rename to cache_covered
           SLT_INF(slot, "prompt cache: pure append accepted (n_past = %d, pos_max = %d, prompt = %d)\n", ...);
       }
   }
   ```
   Use a clear local name (`cache_covered` preferred; keep the restored-state logic
   identical). No changes to `keep_first` / `seq_rm` / checkpoint creation.
2. Add one INFO diagnostic in the checkpoint branch when `!cache_covered` and the gate
   fires, including `n_past`, `slot.prompt.n_tokens()`, `pos_min`, `pos_max`,
   `pos_min_thold`, and chosen checkpoint/full-reset so we can confirm on live Codex
   whether exact `n_past == prompt.n_tokens()` holds. Keep it to one line per affected
   request. (Existing `forcing full prompt re-processing` WARN and `restored context
   checkpoint` TRC stay.)
3. Contingency gate (do not implement pre-emptively): after deploy, inspect the new
   diagnostic on live Codex turns. If pure append fires (expected), done. If it does not
   because `n_past < slot.prompt.n_tokens()` by a small trailing amount, **stop and
   report** — do not silently bypass the gate for non-exact prefixes; follow-up would be
   bounded recurrent rollback (increase `n_rs_seq` from `need_n_rs_seq()` or accept a
   near-end checkpoint) which needs its own design/test.
4. Tests:
   - New `scripts/test-pure-append.sh [model] [port=8385]` (model-based scratch test,
     same style/flags as `test-banded-unified.sh`: par=2, unified, per-slot 184320,
     `--ctx-checkpoints 8 --checkpoint-min-step 8192 --cache-ram 2048 --ubatch-size 256
     -fa on q4_0 KV`, `VITRIOL_INKLING_BANDED_LOG=1` optional):
     * two slots concurrently prefill base prompts `P0`, `P1` of ~8k tokens each
       (`n_predict=1`) so the shared SWA cache is pressured; record each response
       `timings.prompt_n` (≈ tokenized prompt length);
     * concurrently send turn-2 prompts `P0 + S0`, `P1 + S1` (same slots, suffix
       ~200–300 tokens, greedy `temperature=0`, `n_predict=8`); assert turn-2
       `timings.prompt_n` ≤ ~1,500 (pre-fix: ~full prompt/8k rollback) and no
       `forcing full prompt re-processing` for turn 2; optionally assert `/metrics`
       `prompt_tokens_cached_total` increased by ≥ turn-1 prompt token counts;
     * correctness: stop/start a fresh scratch server (empty slot cache), send turn-2
       prompt directly and assert identical deterministic output to the cached turn-2
       response.
     * Use a separate scratch slot dir (`/scratch/kvtier-test-append-$$`) and clean it up;
       document the run in the report including whether the pre-fix binary fails the
       assertion.
   - Existing engine tests: `test-batch-alloc`, `test-chat`, `test-alloc` still pass.

### W2 (P1) — Engine: keep multi-sequence ubatching for decode-sized batches

Files: `engine/src/llama-memory-hybrid-iswa.cpp`, `engine/src/llama-memory-hybrid.cpp`
(`init_batch` around `split_equal` call), `engine/tests/test-batch-alloc.cpp`.

Implementation:
- In both hybrid memory `init_batch` methods, compute the per-seq flag with a small
  batch-size guard:
  ```
  // decode-sized batches fit the dense bias easily; keep multi-seq packing
  // so two concurrently decoding slots share one forward pass.
  constexpr uint32_t PER_SEQ_MIN_BATCH_TOKENS = 8;
  const bool per_seq = per_seq_ubatch && balloc.get_n_tokens() > PER_SEQ_MIN_BATCH_TOKENS;
  ubatch = balloc.split_equal(n_ubatch, !unified, n_rs_seq > 0 ? n_rs_seq + 1 : 0, per_seq);
  ```
  Rationale: banded attention is only selected for `n_tokens > 32`
  (`inkling2.cpp:702`); ≤8 tokens in a multi-seq dense ubatch is tiny at max n_kv.
  Large prompt batches (>8 tokens) still split per sequence, preserving the 2026-12-24
  dense-OOM fix (I4).
- Unit test in `test-batch-alloc.cpp`: add a case with two sequences of 1 token each and
  `per_seq=false` verifying a single ubatch `n_tokens=2, n_seqs_unq=2`, plus confirm the
  per_seq path still splits single-sequence ubatches. (Condition itself is in memory
  class; additionally verify `test-batched`/scratch decode requests complete correctly.)
- Functional verification: scratch server two concurrent `/completion` requests each
  `n_predict=16`; both produce expected deterministic output; log shows decode proceeds
  without error. Note residual deep-KV decode cost (host-tier KV) is not solved here; W2
  removes only the doubled forward-pass overhead from per-seq splitting.

### W3 (P1) — Router: separate active reservation TTL from affinity TTL + persist affinity

Files: `scripts/vitriol-router.py`, `scripts/test_vitriol_router.py`,
`scripts/router.toml.example`, `docs/vitriol-router.md`, live `~/.vitriol/router.toml`.

Implementation:
1. Config additions in `RouterConfig` / `load_config`:
   - `affinity_ttl_s: int = 0` meaning unset → falls back to `session_ttl_s` at runtime
     (keeps old configs/tests identical); load from `[router] affinity_ttl_s`.
   - `affinity_state_file: str = ""` from `[router] affinity_state_file`.
   - Keep `session_ttl_s` as the **active reservation** TTL used by `_reserved_counts`
     and failover counting, and use `affinity_ttl_s` for sticky affinity check and
     `_evict_sessions_locked`. Pass both to `choose_route` (add optional argument
     `active_ttl_s: Optional[float] = None`, default `ttl_s`; or explicit parameter update
     tests) so existing 31 tests keep working.
2. Persistence: `RouterState` loads `affinity_state_file` (JSON object
   `{session: [upstream, slot, last_used]}`) at startup, discarding entries older than
   `affinity_ttl_s` or with unknown upstream/slot; writes it atomically
   (`tmp` + `os.replace`) on affinity updates (throttled ≤1/s to avoid write churn) under
   `self.lock`. Missing/corrupt file → empty affinity, logged at start.
3. Tests (add to `scripts/test_vitriol_router.py`):
   - affinity entry older than `session_ttl_s` but within `affinity_ttl_s`: same session
     gets `reason=affinity` and same `(upstream, slot)`; a *new* session's reserved counts
     ignore that idle entry (spread picks by active reserved counts as before).
   - persistence round-trip with temp file: route session, construct a new `RouterState`
     with same config, verify affinity survives restart and expired entries are pruned;
     temp dir cleanup.
   - existing affinity/spread/persistence tests pass; the large-prompt spill tests are
     updated for the new policy in item 6 (31 → 35+).
4. Live config (`~/.vitriol/router.toml`): add `affinity_ttl_s = 86400` (24 h) and
   `affinity_state_file = "/home/randozart/.vitriol/router-affinity.json"`; back up the
   file first (`/scratch/router.toml.bak-20261225`). Update
   `scripts/router.toml.example` + `docs/vitriol-router.md` config snippet.
5. Router restart at all-four-slots idle (poll merged 8279 `/slots`, abort/report if no
   idle window). Verify `/router/status` reports both TTLs and the state file path;
   subsequent routing decisions retain affinity for returning sessions across >30 min
   gaps. Persisted affinity also makes a returning session land on the exact card/slot
   whose sidecar `slotN.bin` holds its state (prevents the 11:15 stale-restore overshoot
   and first-turn full 80k/70k prefill). A restored slot whose state is longer than the
   matched prefix for a genuinely different/shifted prompt still falls back to full
   re-prefill (honest; see follow-ups).
6. Spill-gate policy (REQUIRED, not deferred): a large prompt should use GPU0 when the
   fast card would otherwise contend or be full, instead of queueing while GPU0 idles.
   Current gate (`choose_route`, around `vitriol-router.py:400-406`) blocks GPU0 for any
   `est_tokens > spill_max_tokens` whenever *any* faster upstream is up. Replace the
   faster-upstream test with a **fully-idle** test:
   ```python
   # Block a cold large spill only while a faster upstream is completely idle
   # (it can take the prompt alone). Once the fast card already has an active
   # session or has no free slot, allow GPU0 so the 2+2 slots actually spread.
   def _faster_idle_view(o, view):
       return (
           o.up
           and o.priority < view.priority
           and bool(o.slots)
           and all(not s.get("is_processing") for s in o.slots)
       )
   if view.priority >= 1 and est_tokens > spill_max_tokens:
       if any(_faster_idle_view(o, view) for o in ordered):
           continue
   ```
   Net effect:
   - GPU1 fully idle + big prompt → GPU1 (free-fast), as today (no cold capped prefill).
   - GPU1 has an active/busy slot (e.g. one session prefilling/decoding) + new big prompt
     → GPU0 becomes eligible; spread's `(reserved, priority, name)` sort usually picks
     GPU0 (reserved 0 vs GPU1 1) → reason `spill` → 2+2 instead of two sessions
     contending on GPU1.
   - GPU1 both slots busy + new big prompt → GPU0 eligible → `spill` instead of queueing
     on GPU1 while GPU0 idles.
   - Both cards busy → no eligible → existing `queue` path on the highest-priority
     healthy upstream.
   Update `scripts/test_vitriol_router.py`:
   - replace/rename `test_no_spill_of_large_prompt` (currently fast both busy → expects
     `queue` on gpu1) with `test_large_prompt_spills_to_gpu0_when_fast_busy` expecting
     `("gpu0", 0, "spill")` when fast is busy (or fast has one busy slot and reserved
     affinity on gpu1);
   - add `test_no_spill_of_large_prompt_when_fast_idle`: fast slots both free, est
     50k/10k → `("gpu1", 0, "free-fast")` (still never cold-prefills GPU0 while GPU1 is
     idle);
   - add both-busy case → `queue` on gpu1;
   - keep small-prompt spill tests unchanged.
   Update `docs/vitriol-router.md` routing-policy wording and `scripts/router.toml.example`
   comment accordingly. Trade-off documented: a spilled fresh large prompt performs its
   first prefill cold on SM-capped GPU0 (~139–236 t/s single-slot deep) instead of
   contending on GPU1; after W1 pure-append subsequent turns are incremental, and two
   cards in parallel avoid the 91–98 t/s/slot GPU1 contention observed.

### W4 — Verification, deployment, report

1. Build/test sequence (foreground; no `/tmp` builds):
   - `cmake --build engine/build --target test-batch-alloc test-chat test-alloc -j 12`
     and run each binary (all pass).
   - `cmake --build engine/build --target llama-server -j 12`.
   - Router tests: `python3 -m unittest scripts/test_vitriol_router.py` (all pass).
   - Scratch script: stop `vitriol-server-gpu0.service` at an idle window;
     `VITRIOL_TEST_DEVICE=0 VITRIOL_GPU_SM_CAP=0.65 VITRIOL_KV_VRAM_CELLS=32768
     scripts/test-pure-append.sh <model> 8385`; restart GPU0 afterward. Run once on the
     current binary if feasible to confirm the pre-fix assertion fails, then after W1
     build to confirm pass (record both in report).
   - Also rerun `scripts/test-banded-unified.sh` concurrent mode once on scratch to ensure
     W2 didn't regress the multi-seq banded OOM guard.
2. Deploy:
   - GPU0: restart at idle window (new binary; config unchanged unless W2 threshold
     requires none; `ctx_checkpoints=8`, `cache_ram=2048` stay).
   - GPU1: restart at idle window (poll 8281 `/slots`, `kill -TERM` MainPID, wait
     `/health` 200; never interrupt an active stream — if no idle window within the
     poll deadline, abort and report).
   - Router: restart at all-idle window after config updated; verify
     `vitriol-router.service` active and `/router/status` healthy.
3. Live verification:
   - Watch the next 2–3 turns of each Codex session (`~/.vitriol/router.log`,
     `/tmp/opencode/vitriol_gen.log`, `/home/randozart/vitriol-gpu0/.vitriol/logs/vitriol_gen.log`):
     expect `prompt cache: pure append accepted` lines, next-turn `timings`/log
     `prompt eval time … / N tokens` where N is roughly the new turn delta (hundreds–2k,
     not 16–23k), `/slots` `n_prompt_tokens_cache` near `n_prompt_tokens` while
     processing, and `prompt_tokens_cached_total` growing. Record observed numbers.
   - If pure append does not fire on real Codex turns, stop according to W1 step 3,
     report the diagnostic values (`n_past` vs `slot.prompt.n_tokens()`), do not force a
     bypass.
   - Check `MemAvailable > 12 GiB`, `/slots` 4 × 184,320, no `Compute error` /
     `failed to reserve graph` / `cudaMalloc failed`, and decode of two concurrent
     requests no longer errors.
4. Commits / docs:
   - Commit W1+W2 engine changes + tests/scripts separately from router W3; docs/report
     in a final commit. Update plan status line and write
     `.opencode/plans/2026-12-25-<time>-prefill-slowness-fix-report.md` with measured
     before/after prompt-eval token counts (cached ratio), router TTL config verification,
     and any residual decode/host-tier observations. Include this diagnosis/plan links.

## 4. Out of scope / follow-ups

- Bounded rollback for small trailing prompt divergence (`n_rs_seq` / near-end checkpoint
  semantics) — only if W1 contingency shows `n_past < prompt.n_tokens()` on live Codex.
- Stale sidecar-restored state that overshoots a different/shifted prompt (e.g. after
  conversation compaction) still falls back to full re-prefill; persisting checkpoint
  rings would be needed to avoid that rare cold start.
- Changing the large-prompt spill gate is **included in W3 item 6** (fully-idle fast
  upstream check); only moving already-active sessions between cards remains out of
  scope. Returning sessions stay on their original card via affinity TTL/persistence,
  and new large prompts spill to GPU0 when GPU1 is not fully idle or is full.
- Raising `vram_cells` / KV host-tier tuning (GPU1 65,536; GPU0 32,768) and deep decode
  cost: under two concurrent 70–80k sessions, >50% of KV is host RAM over PCIe and decode
  drops to ~0.8–1.1 t/s per slot; W2 only removes the doubled forward pass. Evaluate
  VRAM headroom or a per-card single-deep-session policy separately; do not benchmark
  in this lap.
