# RESEARCH — Why is prefill currently so slow? (2026-12-25 11:40)

Question: "Could it be that prefill is currently terribly slow?"
Mode: RESEARCH (read-only; this note is the only file created).
Snapshot time: 2026-12-25 11:34–11:38 local.

## Answer

**Yes — prefill is running at ~90–100 tokens/s per active GPU1 slot while GPU0 sits
completely idle.** Two long Codex sessions were placed on both GPU1 slots and contend for
the same card; each still re-prefills 16k–23k tokens per turn because the SWA checkpoint
gate rolls back to an older checkpoint instead of doing a pure append. Under that load
decode has also collapsed to ~0.8–1.1 tokens/s per slot (both generating concurrently).

## Measured state (11:34–11:37)

- `nvidia-smi`: **GPU0 0 % util (10,604/12,288 MiB), GPU1 100 % util (10,772/12,288 MiB,
  84 °C, 1837 MHz SM clock)**.
- GPU1 `/slots`:
  - slot 0: `is_processing=True`, `n_prompt_tokens=81,327`, cached `64,740`,
    processed `16,574` (task 17527) → **~16.6k tokens re-prefilled**.
  - slot 1: `is_processing=True`, `n_prompt_tokens=70,171`, cached `47,131`,
    processed `23,028` (task 17579) → **~23.0k tokens re-prefilled**.
- GPU1 log `/tmp/opencode/vitriol_gen.log`:
  - task 17527 prompt processing: `n_tokens = 16,570, progress = 1.00, t = 181.40 s /
    91.34 tokens per second` (line 964; ~3 min for prefill).
  - task 17579 prompt processing: `n_tokens = 23,024, progress = 1.00, t = 234.47 s /
    98.19 tokens per second` (latest lines; ~4 min for prefill).
  - both slots hit **~91–98 t/s** while both prompt-process; earlier single-slot prefill
    in the same build got `288–335 t/s` at 66k depth (2026-12-24 parity) and 545 t/s
    shallow; the log's max observed prompt rate is 427.9 t/s, median 143.1 t/s across
    mixed workloads.
  - after both prompts finished, both slots decoded simultaneously:
    `id 0 | task 17527 | n_gen = 100, tg = 0.78 t/s, tg_3s = 0.79 t/s` (and
    `n_gen = 116, tg_3s = 1.09 t/s`); slot 1 `n_decoded = 82` at 11:37 — decode is also
    very slow while both stay pinned to one card with deep host-tiered KV.
- GPU0 log `/home/randozart/vitriol-gpu0/.vitriol/logs/vitriol_gen.log`: last entry
  2026-12-24 23:58:04 (task 3158, 11,952 tokens at 138.96 t/s single-slot SM-capped);
  no requests all night or this morning. `/slots` idle, slots retain an old cached
  80,096/9,481 prompt.
- Router `~/.vitriol/router.log` (after the 11:15 return of the two Codex sessions):
  ```
  11:15:21 pck:01a27366… -> gpu1 slot 0 reason=free-fast est_tokens=63492
  11:15:29 pck:01a27b3a… -> gpu1 slot 1 reason=free-fast est_tokens=55611
  11:20:26 pck:01a27366… -> gpu1 slot 0 reason=affinity est_tokens=63492
  11:20:33 pck:01a27b3a… -> gpu1 slot 1 reason=affinity est_tokens=55611
  11:32:09 pck:01a27366… -> gpu1 slot 0 reason=affinity est_tokens=64145
  11:32:27 pck:01a27b3a… -> gpu1 slot 1 reason=affinity est_tokens=55746
  ```
  Both sessions are pinned to GPU1; GPU0 is never eligible (see below).

## Root causes (ranked)

### 1. Router's spill gate blocks both large Codex sessions from GPU0 entirely

`scripts/vitriol-router.py` `choose_route`:

- affinity sticks a session to its `(upstream, slot)` while healthy (`:375-387`);
- for a new session, the `priority >= 1` spill gate skips GPU0 when
  `est_tokens > spill_max_tokens` (default **16,384**, `:400-406`), as long as GPU1 is up;
- only then does spread-by-fewest-reserved-sessions sort the remaining eligible
  upstreams (`:392-425`).

Both Codex sessions have `est_tokens` **55,611–64,145** (the new tool-aware estimate
counts their Responses schemas), so GPU0 is excluded at step 2 for both; the
spread rule can only ever choose GPU1's two slots. Affinity then keeps them there.
This is why the intended 2 + 2 four-stream shape is actually 2 + 0 for Codex traffic:
GPU0 only receives small (≤16k est) requests or requests during a GPU1 outage, plus the
direct background lane. GPU0's 6/2 route counters date from yesterday's spills/tests,
not today's Codex sessions.

Trade-off: the gate exists to avoid cold-prefilling a huge prompt on the SM-capped GPU0
(0.65 cap; single-slot deep ~139–236 t/s). But with both Codex sessions on GPU1, each
turn's prompt and decode contend, and both cards' 2+2 capacity is not used. A second
consideration: a spilled session loses its GPU1 prompt cache (per-lane slot dirs), so
the first turn on GPU0 is a cold prefill; subsequent turns would reuse GPU0's cache.

### 2. Every turn re-prefills 16k–23k tokens instead of just the new turn delta

Even with `ctx_checkpoints = 8`, the slot prompt only reuses a prefix ending at an older
checkpoint:

- `server-context.cpp:3827` sets
  `pos_min_thold = max(0, pos_next - n_swa - (has_new_tokens ? 0 : 1))`
  (`n_swa = 1024` for Inkling2);
- the checkpoint search (`:3940-3952`) accepts only checkpoints with
  `cur.pos_min < pos_min_thold || cur.pos_min == 0`;
- if none qualifies it logs `forcing full prompt re-processing` (`:3977`) and resets;
  otherwise it rolls `pos_next` back to the chosen checkpoint and re-prefills from there.

Checkpoints are created at user-message starts spaced at least
`checkpoint_min_step = 8192` (`common/common.h:644-646`; config
`checkpoint_every_n_tokens = 8192`) plus a near-end checkpoint ~4–260 tokens before the
prompt end. The near-end checkpoint is **always rejected** by the `pos_min <
pos_next − n_swa` rule (its positions sit inside the trailing SWA window), so selection
falls back to the latest user-start checkpoint before the end. With large Codex tool
results (tens of thousands of tokens after the last user message), that fallback can be
16k–23k tokens back:

- slot 0: cached 64,740 of ~81,362; **16.6k uncached**.
- slot 1: cached 47,131 of ~70,171; **23.0k uncached** (the 47,131 position looks like
  the last user-start checkpoint; the 70k end checkpoint was excluded by the 1024 margin).

At ~95 t/s per slot (caused by item 1 + sharing GPU1), 16k–23k tokens cost **3–4 minutes
per turn** before any generation starts. With the pre-fix GPU0 ring=1 this turned into
the 60k–140k full re-prefill loop observed earlier; ring=8 fixed the reset, but not the
rollback distance. This is exactly the **pure-append bypass** left as a follow-up in the
2026-12-24 23:35 report: for a live pinned slot where the prompt is a strict extension
(`n_past` at the slot's existing end, no overshoot), no rollback is needed and the
checkpoint ring should be skipped entirely (only the new turn tokens are prefilled).

### 3. Two deep slots on one GPU also split compute and increase host-tier KV traffic

- With two prompt-processing slots on one engine, the GPU processes both slots' ubatches
  sequentially each iteration: per-slot rate halves from the single-slot rate; at these
  depths both slots also decode concurrently, and each decode is another full forward.
- `vram_cells = 65536` on GPU1 (`~/.vitriol/profiles/kintsugi-inkling2-mini/config:61`;
  host-tier implementation `engine/src/llama-kv-cache.cpp:330-363`). Two sessions at
  ~81k + ~70k tokens use ~151k cells; at most 65,536 stay in VRAM, so **more than half
  the KV is in pinned host RAM read over PCIe** during deep attention.
- The previous single-slot 66k parity measurement fitted mostly inside the 65,536 VRAM
  cells (288–335 t/s); today's two-slot ~150k working set exceeds the tier and adds
  host-memory bandwidth to the contention. (No benchmark was run for this note; this is
  the mechanism visible in the config and code.)
- The prefill kernel is also using the banded explicit-position path for gapped unified
  slots (`engine/src/llama-graph.cpp:3360-3375`); that is the correct path, not a
  fallback, but added with the same 2026-12-24 fixes.

### 4. Side observation — concurrent decode got 2× worse from per-seq ubatching

From the 2026-12-24 fix, `llama_memory_hybrid_iswa::init_batch` always requests
`per_seq` ubatches for Inkling2 (`llama-memory-hybrid-iswa.cpp:88-90`,
`llama-batch.cpp:547`). For two slots each decoding 1 token, that emits **two 1-token
ubatches / two full forward passes** instead of one 2-token mixed ubatch (which would be
tiny and safe: banded attention already skips `n_tokens <= 32` at
`inkling2.cpp:702`). That doubles the compute cost of concurrent decode on top of the
deep host-tier KV cost — matching the observed 0.78–1.09 t/s decode with both slots
generating. Prefill throughput is not reduced by `per_seq` (two 256-token ubatches
either way), but decode is.

## Options / directions (not implemented; for a PLAN)

1. **Pure-append fast path in `launch_slot_with_task`** (biggest per-turn win):
   when the request is a strict extension of the slot's live prompt and the memory
   has no overshoot (`n_past == slot.prompt.tokens.size()` and memory `pos_max < n_past`),
   accept the live state without the checkpoint search; expect cache hit ~whole previous
   prompt and prefill only newly appended tokens (likely ~0.5–2k instead of 16k–23k).
   Needs a SWA/hybrid correctness check + a scratch test (turn 1 then turn 2 append;
   assert `prompt_tokens_cached` delta ≈ previous prompt, no `forcing full`, output parity).
2. **Router placement for large returning sessions**:
   - Keep the cold-start spill guard but allow GPU0 when GPU1 already has a large active
     session / both GPU1 slots would otherwise contend (or when the session's affinity
     expired recently and GPU0 has a matching cached state), so 2+2 actually happens.
   - Alternatively add a `max_active_large_per_upstream = 1` spreading rule using
     `est_tokens > spill_max_tokens` to place the second large session on GPU0; first turn
     on GPU0 is a cold prefill (SM-capped ~139–236 t/s) but both sessions then run on
     separate cards and later turns hit GPU0's ring/cache.
   - Consider remembering the last upstream beyond the 1800 s affinity TTL (a per-session
     "last used slot" cache hint) so a returning session resumes where its disk KV lives.
3. **Restore/checkpoint tuning**: create a checkpoint at the prompt end that is accepted
   for pure appends, or relax the `pos_min_thold` gate for live (non-restored) slots
   exactly when no trim is needed; raising `ctx_checkpoints` alone does not fix the
   fallback distance because checkpoints only exist at user starts.
4. **Decode-side per-seq guard** (small, safe follow-up): only force `per_seq` ubatches
   when the batch is large (e.g., total `n_tokens > 32`); allow multi-seq packing for
   decode-sized batches so two concurrent decodes run in one forward again.
5. **GPU1 KV tier**: evaluate whether `vram_cells` can be raised within the ~1.5 GiB
   VRAM headroom, or cap deep concurrent sessions / prefer one deep session per card.
   Note GPU0's tier is 32,768 (`~/.vitriol/config`), lower; moving a deep session there
   puts even more KV in host RAM.

## Evidence index

- `/tmp/opencode/vitriol_gen.log` lines 833/852 (launch 17527/17579), 949-978 (rates),
  964 & tail (prompt eval 91.34/98.19 t/s), 990+ (gen 0.78–1.09 t/s).
- `/home/randozart/vitriol-gpu0/.vitriol/logs/vitriol_gen.log` (last write 23:58:04;
  task 3158: `prompt eval time = 86,012.51 ms / 11,952 tokens (7.20 ms/token, 138.96 t/s)`).
- `scripts/vitriol-router.py:362-425` (`choose_route`, spill gate at `:400-406`,
  spread sort at `:409-425`), `:66,95` `spill_max_tokens=16384`.
- `~/.vitriol/router.toml` (`spill_max_tokens = 16384`, `session_ttl_s = 1800`).
- `engine/tools/server/server-context.cpp:3827,3940-3952,3977` (checkpoint threshold/
  selection/forced reset), `:4080` checkpoint enable.
- `engine/common/common.h:644-646` (`n_ctx_checkpoints` default 32, `checkpoint_min_step`
  8192).
- `~/.vitriol/profiles/kintsugi-inkling2-mini/config:43,61,65` (`cache_ram=2048`,
  `vram_cells=65536`, `ctx_checkpoints=8`).
- `engine/src/llama-kv-cache.cpp:330-363` (VITRIOL tiered KV: cells [0,N) in VRAM,
  rest host RAM via VMM), `engine/src/llama-memory-hybrid-iswa.cpp:88-90` (per-seq split),
  `engine/src/llama-batch.cpp:547`, `engine/src/models/inkling2.cpp:702`,
  `engine/src/llama-graph.cpp:3367`.
- `/home/randozart/.vitriol/router.log` lines at 11:15:21/11:15:29/11:20:26/11:20:33/
  11:32:09/11:32:27 (both sessions gpu1 free-fast/affinity).

## Not verified

- Whether a pure-append bypass is safe for every Inkling2 hybrid/SWA state without a
  checkpoint (source comment says pure growth is a plain append, but the current gate
  still forces a checkpoint rollback for live slots; needs a targeted test).
- Actual single-slot depth-80k prefill rate on GPU1 right now (no non-interfering
  measurement taken; the log's max 427.9 t/s and earlier 288–335 t/s at 66k are the
  nearest references).
- Whether `vram_cells` can be raised safely on GPU1 within VRAM headroom.
