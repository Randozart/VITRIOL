# RESEARCH — "Compute error." at 22:31 + is the 4-slot layout killing context resumption?

- Date: 2026-12-24 22:55 (local, UTC+1)
- Mode: RESEARCH (read-only investigation; this note is the only file created)
- Trigger: user hit `Compute error.` on a VITRIOL local turn (transcript line timestamp
  `2026-12-24T21:31:47Z` = 22:31:47 local, duration 50.57 s, response
  `chatcmpl-DkqG41Wu3ahyz8fnZxrgsh8vPdgUtRvW`) and asked whether the 4 slots are
  killing context resumption.
- Live processes observed: GPU1 `vitriol-server.service` PID 1038084 (started 22:10:20,
  log `/tmp/opencode/vitriol_gen.log`), GPU0 `vitriol-server-gpu0.service` PID 1003037
  (started 22:01:34, log `/home/randozart/vitriol-gpu0/.vitriol/logs/vitriol_gen.log`),
  router `127.0.0.1:8279` active.

## TL;DR

1. **"Compute error." is the server's generic message for any `llama_decode()` return
   `< -1`** (`engine/tools/server/server-context.cpp:4309-4325`). Here `ret = -2` came
   from a **failed CUDA graph reserve** (OOM) while GPU1 (8281) was processing two
   concurrent long prompts on its two slots (22:31:45.977 local, elapsed `21.25.977`).
   The reserve wanted **4,879.44 MiB (5,116,463,360 B) on CUDA0**; only ~1.2–2.7 GiB
   were free. The fail-closed allocator (W1) returned an error instead of a SEGV — good —
   but the error path then **errors every processing slot and clears every slot's prompt
   cache** (`server-context.cpp:4331-4343`). So both slots on GPU1 lost their KV and the
   next requests re-prefilled from zero.
2. **The dense-attention fallback that needs 4.9 GiB is reachable again because of
   2 concurrent sequences on one engine.** With `--kv-unified`, `llama_memory_hybrid_iswa::init_batch`
   calls `split_equal(n_ubatch, /*sequential=*/false, ...)` (`src/llama-memory-hybrid-iswa.cpp:88`),
   which packs tokens of **both** slots into the same 256-token ubatch
   (`src/llama-batch.cpp:510-640`; 128+128 tokens → `ubatch.n_seqs_unq = 2`). The W1b
   banded path refuses any ubatch with `ub.n_seqs_unq != 1`
   (`src/llama-graph.cpp:3367`, `src/models/inkling2.cpp:702`), so the full-attention
   layers fall into the dense `kq_b` path (`inkling2.cpp:705-724`): 24 heads × n_kv (~91k
   cells) × 256 tokens × 4 B = **2.24 GB per bias tensor**; the graph arena peak ≈
   2× that + overhead = **4.88 GiB** (matches W1b's documented 3.3 GiB at 66k).
   W1b only covered *single-sequence* ubatches with gapped cells; **multi-sequence
   ubatches are the uncovered path** and the 4-slot router makes them routine.
3. **Context resumption is broken on GPU0, but not by the 4-slot capacity itself.**
   GPU0 has `ctx_checkpoints = 1` (the 4-slot hardening left GPU0 at 1, GPU1 has 8;
   `/home/randozart/vitriol-gpu0/.vitriol/config:69`, `~/.vitriol/profiles/kintsugi-inkling2-mini/config:65`).
   Inkling2 is a hybrid/SWA/recurrent model (`n_swa=1024`, `shortconv.l_cache=4`;
   GGUF metadata) and `llama_memory_seq_pos_min` returns the max across components, so
   any deep session has `pos_min > 0` forever. Every reuse that is not a fresh
   `slot.prompt_restored` restore goes through the checkpoint gate
   (`server-context.cpp:3822`, `:3884-3935`): it needs a checkpoint with
   `pos_min < pos_next - n_swa`. A 1-entry ring only keeps the newest checkpoint
   (near the prompt tail, e.g. 58,060 vs threshold 57,397), so it fails and **full
   prompt re-prefill** is forced (`:3972`). GPU0 log: **8** "forcing full prompt
   re-processing" events, prompt eval 58,321 → 60,341 → 62,679 → 67,291 tokens at
   230–240 t/s (~4.5 min each turn), `prompt_tokens_cached_total = 0` (vs GPU1
   `563,305`). GPU1 with ring 8 resumes (current GPU1 slot 1: 32,869 cached of 50,276).
4. **Router spill + affinity amplifies it.** `pck:01a27b3a…` was spilled to GPU0 at
   22:10 while GPU1 was restarting, and router affinity (TTL 1800 s) then pinned it
   there even after GPU1 came back; GPU1 had free slots. `estimate_tokens` is a
   chars/4 heuristic that counts only message text (+instructions/prompt) and ignores
   tool schemas; observed est 21,857 vs actual ~58–67k-token prompts (~3× under).
   So the `spill_max_tokens = 16384` guard can also be bypassed by big Codex prompts.
5. **Per-slot capacity is intact**: two slots × 184,320 = 368,640 pool per card; no
   window shrink. The 4 slots themselves do not starve KV capacity. The damage comes
   from (a) 2-slot concurrency defeating the 1-sequence banded path (OOM → wipes both
   slots), (b) GPU0's 1-checkpoint ring, (c) spill+affinity pinning a long session to the
   capped card, (d) open W3 (restored state has no checkpoint ring → boot re-prefills).

## 1. The 22:31 "Compute error." event — exact trace

GPU1 log (elapsed time since process start 22:10:20; lines as of 22:38):

```
21.23.596.944 I slot      release: id  1 | task 6474 | stop processing: n_tokens = 42269
...
21.25.508.255 I slot get_availabl: id  1 | task -1 | selected slot by id (1)
21.25.508.531 I slot launch_slot_: id  1 | task 6935 | processing task, is_child = 0
21.25.508.543 I slot print_timing: id  0 | task 6781 | prompt processing, n_tokens =   8221, progress = 0.92, t =  49.27 s / 166.85 tokens per second
21.25.977.544 E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 4879.44 MiB on device 0: cudaMalloc failed: out of memory
21.25.977.610 E ggml_gallocr_reserve_n_impl: failed to allocate CUDA0 buffer of size 5116463360
21.25.977.614 E ggml_backend_sched_alloc_splits: failed to reserve graph
21.25.977.615 E process_ubatch: failed to allocate graph
21.25.977.618 W decode: removing memory module entries for seq_id = 0, pos = [57666, +inf)
21.25.977.619 W decode: removing memory module entries for seq_id = 1, pos = [32869, +inf)
21.25.977.625 E llama_decode: failed to decode, ret = -2
21.25.977.691 E srv        decode: Compute error. off = 0, n_batch = 2048, ret = -2
21.25.977.696 E srv    send_error: task id = 6781, error: Compute error.
21.25.977.700 I slot      release: id  0 | task 6781 | stop processing: n_tokens = 57922
21.25.994.214 E srv    send_error: task id = 6935, error: Compute error.
21.25.994.219 I slot      release: id  1 | task 6935 | stop processing: n_tokens = 33125
21.27.109.127 I slot launch_slot_: id  1 | task 6944 | processing task, is_child = 0
21.30.114.975 I slot print_timing: id  1 | task 6944 | prompt processing, n_tokens =   1536, progress = 0.04, ...
```

- Wall clock: process start 22:10:20 + 21:25.977 = **22:31:45.977 local**
  (inside the user's 22:30:56–22:31:47 request; the client surfaced `Compute error.`).
- The error is emitted by `server-context.cpp:4325` (`if (ret < -1) err = "Compute error.";`).
- `ret = -2` here is `LLAMA_MEMORY_STATUS_FAILED_PREPARE` / decode failure, but the log
  makes the immediate cause unambiguous: **graph arena reserve failed**: CUDA0 buffer
  request `5,116,463,360 B = 4,879.44 MiB`, `cudaMalloc` OOM.
- Both slots were in prompt processing: slot 0 task 6781 was 92% into a cached prompt
  (progress 0.92 with n_past ≈ 80% of the prompt; 21.24.710 had reached n_tokens 8192),
  and slot 1 had just launched task 6935 (a ~33k-token prompt, released n_tokens 33125).
- After the error, task 6944 restarted at progress 0.04 on slot 1: **the prompt cache
  was gone** (it re-prefilled from 0). The log shows both sequences cut
  (`seq_id = 0, pos = [57666, +inf)`, `seq_id = 1, pos = [32869, +inf)`).

### Why 4.88 GiB?

- `n_kv` for the graph is the padded count of cells used by the unified stream:
  `llama_kv_cache::get_n_kv` pads `used_max_p1()` to 256 (`src/llama-kv-cache.cpp:1416-1431`);
  with both slots live it was ≈ 91k cells.
- Dense fallback tensor: `kq_b` = `[n_head=24, n_kv≈91k, n_tokens=256]` × 4 B ≈ **2.24 GB**
  (`src/models/inkling2.cpp:705-724`; `self_rel_pos` is `[n_kv, n_tokens]` in
  `src/llama-graph.cpp:4053-4068` and the mask/gather sizes follow `n_kv`).
- The arena reserve ≈ 2 × that + other tensors ≈ **4.88 GiB**. Same formula reproduces
  the W1b report's "3.3 GiB reserve at 66k" (`2 × 24×66,000×256×4 = 3.24 GB` + overhead;
  `.opencode/plans/2026-12-24-1830-4slot-hardening-report.md:40-50`).
- GPU1 VRAM was tight: earlier measured 10,720 MiB used / 1,210 MiB free under load.
  A single 4.88 GiB reserve cannot fit regardless.

### Why the dense fallback is taken again (W1b only covered single-seq ubatches)

1. Factory: `--kv-unified` + `--parallel 2` → the hybrid-iswa memory picks **non-sequential**
   split when the attention KV has one stream (`src/llama-memory-hybrid-iswa.cpp:88`:
   `split_equal(n_ubatch, !unified, n_rs_seq > 0 ? n_rs_seq + 1 : 0)`; `unified=true`
   → `sequential=false`).
2. `split_equal(sequential=false)` puts **all participating sequences into each ubatch**
   (equal shares); with two active sequences each ubatch gets ~128 tokens from seq A +
   128 from seq B → `ubatch.n_seqs_unq = 2`, `ubatch.n_tokens = 256`
   (`src/llama-batch.cpp:520-640`).
3. `build_attn_banded_rel` (`src/llama-graph.cpp:3328-3368`):
   - `get_n_kv_pos_contiguous` returns 0 for a multi-seq ubatch
     (`src/llama-kv-cache.cpp:1434-1441` checks `ubatch.n_seqs_unq != 1`).
   - the `use_pos` fallback also requires `ub.n_seqs_unq == 1` and then `self_pos_q/self_pos_kv`
     (`llama-graph.cpp:3367`). With `n_seqs_unq == 2` it returns `nullptr` → dense path at
     `inkling2.cpp:702-724`.
4. Note `n_rs_seq` is 0 here (`need_n_rs_seq()` only returns >0 for speculative draft types;
   `src/llama-context.cpp:113`, `common/common.h:409-419`), so `n_keep_tail = 0`; nothing
   forces seq-aligned ubatches.
5. The error then propagates through `server-context.cpp:4331-4343`: every processing slot
   receives `send_error(slot, err)` and `slot.prompt_clear()` — **one slot's graph OOM
   destroys the other slot's KV as collateral**. That is the direct "context resumption
   killed" event on GPU1.

## 2. Is the 4-slot layout killing context resumption?

Short answer: **not by capacity, but yes via three of its side effects**;
GPU0 shows a separate, always-on resumption failure.

### 2a. Capacity is not the problem

- Both lanes run `-c 368640 --parallel 2 --kv-unified-per-slot 184320`
  (`/slots`: 2 × `n_ctx = 184320` per card; total 4 × 184,320).
- The server enforces the per-slot cap (`server-context.cpp:1364-1391`); the base
  context has `n_ctx_seq = n_ctx = 368640` when unified (`src/llama-context.cpp:310-326`).
- Two full slots consume exactly the 368,640 pool; per-slot window is unchanged from
  the previous configuration.
- Slot pinning via router `id_slot` + affinity does preserve the same slot for a session
  (e.g. `pck:01a27366…` kept hitting gpu1 slot 1 across turns in `router.log`).

### 2b. GPU0 context resumption is effectively dead — `ctx_checkpoints = 1`

- Config: `/home/randozart/vitriol-gpu0/.vitriol/config:69` `ctx_checkpoints = 1`
  (GPU1 profile: `ctx_checkpoints = 8`, `config:65`). Argv confirms
  `--ctx-checkpoints 1` (GPU0) vs `8` (GPU1). W3 of the 4-slot hardening explicitly
  left GPU0 at 1 (`.opencode/plans/2026-12-24-1830-4slot-hardening-report.md:54-60`).
- Mechanism for a deeply-running session (Inkling2: `sliding_window = 1024`,
  `sliding_window_pattern` = 40 SWA / 8 full blocks; hybrid-iswa memory):
  - On a plain live-slot reuse, `n_past = common_prefix` (`server-context.cpp:3738`),
    `pos_next = pos_next(n_past)` (`:3816`), `pos_min_thold = max(0, pos_next - n_swa - …)`
    (`:3822`) → ≈ `n_past - 1024`.
  - `restored_covered` is only computed for restored states (`:3884-3921`); a live slot
    falls straight into `if (!restored_covered && pos_min >= pos_min_thold)` (`:3935`).
  - For hybrid/SWA memory `seq_pos_min` is the max across components, so once a session is
    >1024 tokens deep, `pos_min` is always near the tail and the condition fires on every
    request. The only way out is a checkpoint with `pos_min < pos_min_thold`
    (`:3947`) — otherwise `do_reset` → `forcing full prompt re-processing` (`:3972`).
  - A 1-entry ring only keeps the latest checkpoint (created near the prompt tail, e.g.
    `pos_min = 58060` against threshold ≈ `58,421 - 1024 = 57,397`) → rejected → full
    re-prefill.
- Evidence on GPU0 (current log, elapsed times from 22:01:34 start):
  - 8 × `forcing full prompt re-processing due to lack of cache data` (lines 22, 64,
    77, 321, 574, 834, 1109, 1384, 1659 — one per prompt, first 8 on tasks 17/197/1148/2013/2943/3828/4709/5589/6471).
  - Prompt eval counts (full prompt each turn, progress starts at 0.00):
    `task 1148: 58,321 tok @ 237.7 t/s (245 s)`, `2013: 60,341 @ 234.1 t/s (258 s)`,
    `2943: 62,679 @ 231.2 t/s (271 s)`, later tasks release at a fixed `n_tokens = 67,291`
    each round. GPU0 `prompt_tokens_cached_total = 0`; GPU1 = `563,305`.
  - Checkpoint ring (`--ctx-checkpoints 1`) visibly erases its only old entry early:
    `erasing old context checkpoint (pos_min = 47130 …)` / `(pos_min = 58060 …)`
    during each prompt.
- GPU1 with ring 8: prompt hits are visible (`prompt processing … progress = 0.80/0.87/0.92`,
  and current `/slots` slot 1 had `n_prompt_tokens 50,276`, `n_prompt_tokens_cache 32,869`).
  Still, every append truncates back to the newest acceptable checkpoint; with 8 entries
  this usually saves most of the prefix instead of losing all of it.

### 2c. Router spill + affinity park long sessions on the capped card (GPU0)

- Router `choose_route` (`scripts/vitriol-router.py:309-389`): affinity is step 1,
  TTL `session_ttl_s = 1800` (`~/.vitriol/router.toml`), then spread across upstreams
  by fewest reserved sessions (`:339-355`), with the spill guard
  `priority >= 1 and est_tokens > spill_max_tokens (16384)` (`:346-351`).
- At 22:10:21 `pck:01a27b3a…` went `gpu1 slot 1 → gpu0 slot 0 reason spill est 21784`
  while GPU1 was restarting; then at 22:14+ every turn was `gpu0 slot 0 affinity`
  (router log). Even after GPU1 came up free, affinity keeps it on GPU0 until 30 min
  idle.
- That session's prompt was ~58k–67k tokens, not ~21k: `estimate_tokens()` (chars/4 of
  message text/instructions/prompt only, `scripts/vitriol-router.py:247-278`) ignores
  tool definitions and other request payload, measured ~3× low (also seen in the S1
  capture: 745 KB of `tools` alone). So:
  - spread by fewest sessions can place a big new session on GPU0 while GPU1 is free if
    GPU0 has fewer reserved sessions and the 16,384 estimate is not exceeded;
  - spill guard is weak because of the underestimate.
- Result: a long Codex tool-loop session runs on the SM-capped (0.65) GPU0 where its
  ring cannot resume → 4.5–5 min per turn instead of ~30–60 s.

### 2d. Other resumption gaps (not caused by 4 slots, but related)

- **Restored states carry no checkpoint ring** (W3 not implemented,
  `.opencode/plans/2026-12-24-1830-4slot-hardening-report.md` §W3). Disk/RAM restored states
  (`disk fetch`, `disk restore`) with `overshoot > n_rs_seq` (n_rs_seq=0, so any overshoot)
  hit the gate and, with an empty/insufficient ring, force full re-prefill. GPU1 log at
  boot: `restored state overshoots the match (overshoot = 38606 …)`, `(1605)`, `(1663)`
  → 3× `forcing full prompt re-processing` in the first 5 minutes after restart.
  Same on GPU0 at task 1148 (`overshoot = 1742`).
- `--no-cache-idle-slots` (both lanes) means idle slot prompts are not saved to the RAM
  prompt cache when another slot needs room (and `try_clear_idle_slots` can purge without
  a saved copy if the KV cache ever needs space). With 4 slots and two 60k+ prompts per
  card the pool is not near 368k today, so this is secondary, but worth noting.
- Router affinity has no "demote to a faster free slot when pinned upstream is priority ≥ 1"
  rule; combined with 2b it means a spilled long session never recovers to GPU1.

## 3. Fix options (for a PLAN — not implemented)

Ordered by impact on the reported symptoms:

1. **Make Inkling2 banded attention safe for multi-sequence ubatches** (fixes `Compute
   error.` and protects both slots' KV).
   - Minimal: in `llama_memory_hybrid_iswa::init_batch`, force sequential splitting
     (`split_equal(n_ubatch, true, …)`) for Inkling2 (or whenever the banded op is enabled)
     so each ubatch carries `n_seqs_unq == 1`; or detect multi-seq ubatches and route them
     through sequential splits in the model's memory setup.
   - Complete: teach `get_n_kv_pos_contiguous` / `build_attn_banded_rel` the multi-seq case
     (per-seq positions already exist in op inputs: `set_input_pos_kv` fills only for
     `n_seqs_unq == 1` today, `src/llama-kv-cache.cpp:2076-2098`; would need per-token pos
     plus visibility). More invasive.
   - Regression: extend `scripts/test-banded-unified.sh` with **two concurrent sequences**
     (one 50k+ prompt, one 30k prompt, `n_ubatch=256`), assert no dense fallback (`use_pos`
     or contiguous banded engaged), no `cudaMalloc`/reserve error, and both slots produce
     correct greedy output; ideally assert reserved CUDA0 buffer < 1 GiB.
   - Do not weaken fail-closed reserve (W1 stays).
2. **Make pure-append reuse bypass the checkpoint ring** or at least **give GPU0 a useful
   ring**:
   - Code fix candidate (best): in `server-context.cpp` only require checkpoint coverage
     when the memory must roll back (token divergence / restored overshoot); when the
     request is a strict extension (`n_past == slot.prompt.tokens.size()` and memory
     pos_max ≤ n_past), accept the live state as `restored_covered` (pure append is valid
     for hybrid/recurrent memory — comment at `:3898-3904` already states this for restored
     states). Verify against upstream semantics for `iswa`+SWA. Acceptance: GPU0 next turn
     prompt eval ≈ 1–2k tokens (not 60k), `prompt_tokens_cached_total > 0`, no
     `forcing full prompt re-processing` on a continuing session.
   - Stopgap (config only, reversible): set GPU0 `ctx_checkpoints = 2` minimum (8 = ~390 MiB
     host like GPU1; host has ~25 GiB free) and/or raise `cache_ram` from 512 MiB.
     Enables resume from an older checkpoint, e.g. 47k instead of full 60k.
3. **Router: stop trapping long sessions on GPU0**
   - Include tool definitions/instructions in `estimate_tokens` (or compute a tokenizer
     count / use request `max_completion_tokens`-free heuristic in `prompt_tokens` estimate);
     at minimum count `tools`/`functions`/`input` schema JSON so a 60k-token Codex request
     cannot slip under `spill_max_tokens = 16384`.
   - At affinity step: if the pinned upstream is priority ≥ 1 and a higher-priority
     upstream has a free slot and the session has been spilled (or estimated request >
     `spill_max_tokens`), route to the free fast slot instead of sticking on GPU0
     (needs care to preserve KV reuse: only move when the pinned upstream is capped and
     the prompt is over the spill budget, or after the capped upstream has no useful cache).
   - Consider not spilling `Responses`/Codex traffic at all; keep GPU0 for the background
     lane (which already uses `VITRIOL_BG_BASE_URL=8280`).
4. **W3 (deferred)**: persist the per-slot checkpoint ring with the slot state, or
   rehydrate from the restored state; removes the boot-time full re-prefills. Also evaluate
   enabling `--cache-idle-slots` (with the 16 GB disk mirror and RAM cache) after testing
   with sparse/thresholded KV and par=2.

## 4. Proposed invariants (for a PLAN)

- **I1** A multi-sequence ubatch on Inkling2 never enters the dense `kq_b` path; the banded
  op handles it or the splitter keeps ubatches single-sequence.
- **I2** A decode failure on one slot does not silently destroy another slot's KV state
  without that being required (or is prevented at the source: no OOM).
- **I3** A continuing session on a pinned slot is a pure append; it must resume with
  `prompt_tokens_cached_total > 0` and must not emit `forcing full prompt re-processing`
  regardless of `ctx_checkpoints` (or GPU0 must have a ring ≥ 2/8).
- **I4** `spill_max_tokens` is evaluated against a conservative (not 3× low) token
  estimate; a >16k-token prompt never cold-starts on GPU0 while GPU1 is up.
- **I5** Existing 4-slot guarantees stay: per-slot 184,320 window; affinity for healthy
  same-slot reuse; no cross-card migration when the pinned slot is busy.

## 5. What was verified vs not

Verified from logs/source (read-only):
- 22:31:45.977 GPU1 OOM → `Compute error.` → both task 6781 and 6935 errored; slots
  cleared; task 6944 re-prefill from 0 (log lines 1014-1035, as of 22:38).
- GPU1 arena request 5,116,463,360 B = 4,879.44 MiB; matches dense kq_b formula.
- GPU0 `ctx_checkpoints = 1` and 8 full prompt re-prefills; cached_total 0; GPU1
  cached_total 563,305.
- Router spill/affinity sequence for `pck:01a27b3a…` (`~/.vitriol/router.log`), TTL 1800 s,
  est 21,784 vs actual tens of thousands of tokens.

Not verified here (needs a state change / reproduction, out of RESEARCH mode):
- Direct confirmation of `ub.n_seqs_unq == 2` with `VITRIOL_INKLING_BANDED_LOG=1` during
  a two-concurrent-prompt run (repro would also show `use_pos=0` / dense path).
- Whether a pure-append bypass in `server-context.cpp` matches upstream IsWa semantics
  without losing needed SWA/checkpoint rollback (needs source comparison and a targeted
  test).
- Exact `n_rs_seq` runtime value (inferred 0 from no speculative draft type:
  `need_n_rs_seq`, `common/common.h:409-419`, `llama-context.cpp:113-118`); visible in
  `--verbosity` startup log if needed.
