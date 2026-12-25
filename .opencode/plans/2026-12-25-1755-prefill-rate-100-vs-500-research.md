# RESEARCH — Why prefill shows ~100 instead of the ~500 t/s I'm used to? (2026-12-25 17:55)

Mode: RESEARCH (read-only investigation; this note is the only file created).
Question: "Why is prefill still only about 100 rather than the 500 I'm used to?"

## Short answer

**Two different measurements are being compared.**

1. The **~545 t/s you remember** was a **single 1,676-token prompt on one
   uncapped GPU with one slot** (2026-12-23 parity, `profile par=1`, GPU1 alone;
   `.opencode/plans/2026-12-23-1823-inkling2-perf-parity-verification.md:4,38-41,77`).
   Even on that old single-card setup, a 61–66k prompt fell to **288–332 t/s**
   (`.opencode/plans/2026-12-24-1830-4slot-hardening-report.md:51`,
   `.opencode/plans/2026-12-24-1603-4slot-hardening-plan.md:18-21`), and two
   concurrent deep slots on the same GPU measured **91–98 t/s each**
   (`.opencode/plans/2026-12-25-1140-prefill-slowness-diagnosis.md:9-10,175-177`).
2. **Right now there are two simultaneous 100k+ prompts** (tasks 6826 and 6836)
   on the single split server. Each receives ~half of the server's concurrent
   prefill budget, so each displays ~102–107 t/s while the true aggregate is
   **~206 t/s**. This is exactly the split server's measured two-concurrent
   aggregate (~220–241 t/s; `.opencode/plans/2026-12-25-1710-prefill-telemetry-gpu-utilization-report.md:86,109`).
   It is **not** a 500-capable engine throttled to 100; the per-slot dashboard
   value is ~100 because two streams are sharing ~206–214 t/s.

There is also **a second, real "still from zero" problem**: both live prompts
are being **fully re-prefilled**, not resumed. The new checkpoint-ring sidecar
covers explicit slot files (`save_checkpoint_ring` at
`engine/tools/server/server-context.cpp:3182`, load at `:3246`), but **not** the
automatic prompt-cache disk mirror `cache-*.bin` (`server_prompt_cache::disk_spill`
writes only the state bytes: `engine/tools/server/server-task.cpp:2777-2812`).
The restored cache state therefore has only the synthetic singleton checkpoint
(`server_context.cpp:2399-2403`), which the 1024-token SWA threshold rejects
(`:4110,4261`) after the 402-token overshoot, producing
`forcing full prompt re-processing` at log line 43. So each task must prefill
its whole 121,634 / 106,950 tokens (~19 / ~17 minutes at current per-slot rate),
even though slot 1 had an 83,110-token cached prefix available.

## Live evidence (captured 2026-12-25 17:52–17:55 CET)

### What is running

`vitriol-server.service` PID 2107009, argv (from `pgrep -fa`):
`-m Kintsugi-Inkling-2-Mini-12G.gguf -ngl 99 -c 737280 --parallel 4
--kv-unified-per-slot 184320 -ts 12,13 --cache-type-k q4_0 --cache-type-v q4_0
-fa on --cache-ram 2048 --no-mmap --checkpoint-min-step 8192 --ctx-checkpoints 8
--no-cache-idle-slots --ubatch-size 256`; profile
`~/.vitriol/profiles/kintsugi-inkling2-split/config` (`sm_cap = 0.65,1.0`,
`vram_cells = 0`).

`/slots` at 17:55:38:

| slot | processing | filled / total prompt tokens | per-slot `prompt_tps` |
|---|---:|---:|---:|
| 1 (task 6826) | yes | 29,729 / 121,634 | 104.2 |
| 2 (task 6836) | yes | 28,750 / 106,950 | 101.6 |
| 0,3 | no | — | — |

`/metrics` at the same sample: `requests_processing=2`,
`prompt_tokens_inflight=53,359`, `prompt_live_tokens_per_second=205.71`
(mirrored under `vitriol:`; sum of the two per-slot rates).

### GPU utilisation (1 Hz samples, 17:53:45–17:53:58)

```
sample 1: GPU0 100 % / GPU1 89 %    slots 107.5 / 103.2 t/s
sample 2: GPU0  10 % / GPU1 100 %
sample 3: GPU0 100 % / GPU1  0 %
sample 4: GPU0 100 % / GPU1 94 %
sample 5: GPU0 100 % / GPU1 100 %
sample 6: GPU0 100 % / GPU1 39 %
```

Both cards are active and alternating/sometimes overlapping; this is not one
card idle. GPU0 is at 100% on its capped **18/28 SMs** green context; GPU1 is
uncapped. Pipeline parallelism is on (`pipeline parallelism enabled`; default in
`engine/src/llama-context.cpp:448-487`, opt-out `VITRIOL_PIPELINE_PARALLEL=0`).

### Engine log: full re-prefill and rate curve

From `/tmp/opencode/vitriol_gen.log`:

- line 42–43 (task 6826, the 121k prompt):
  `checkpoint search (n_past = 82708, slot_prompt = 83110, pos_min = 83109,
  pos_max = 83109, pos_min_thold = 81684, checkpoints = 1)` →
  `forcing full prompt re-processing due to lack of cache data`.
- line 46 first progress line: `n_tokens = 1024, t = 4.46 s / 229.35 t/s` — the
  brief head-start while slot 2 was just launching (`slot 2` started ~2.9 s
  later at 46.09).
- line 74: `n_tokens = 11297, progress = 0.09, t = 102.75 s / 109.94 t/s`.
- line 104: `n_tokens = 20001, progress = 0.16, t = 187.19 s / 106.85 t/s`.
- latest lines at 17:55: `n_tokens = 29,217, t = 280.27 s / 104.25 t/s`
  (slot 1) and `28,494, t = 280.40 s / 101.62 t/s` (slot 2).

So per-slot rate settles at ~102–107 as soon as both slots are active; the
two-slot aggregate stays ~205–214. Progress is honest now (total shown is
121,634 / 106,950; `n_prompt_tokens_total`; `n_prompt_tokens` is filled prefix).

### Filesystem: rings exist only for slot saves, not cache mirrors

`/scratch/kvtier-inkling2` currently has **75 `cache-*.bin` files** and only
two `.ckptring` files: an old Officina per-turn checkpoint
(`…-turn-120.bin.ckptring`), and a stale `slot1.tmp.bin.ckptring` from an
interrupted slot save at 17:10. **No `cache-*.bin.ckptring` exists.**

Relevant code:
- `server_prompt` holds `std::list<common_prompt_checkpoint> checkpoints`
  (`engine/tools/server/server-task.h:609-639`), and the in-RAM cache state
  carries the whole `server_prompt` (`:650-670`).
- The disk mirror writes only the serialized llama state bytes + metadata
  (`server-task.cpp:2777-2812` → `server_prompt_cache_disk_write`, `:2249`);
  the checkpoint ring is **not** part of that wrapper.
- Disk restore (`disk_load`/`disk_fetch`/`disk_read_best`, `:3019-3160`) builds
  a `server_prompt_cache_state` with tokens + state, no ring.
- When a restored state is launched, the server synthesizes a single checkpoint
  spanning its whole restored KV (`server-context.cpp:2396-2405`). That gives
  the log's `checkpoints = 1`.
- Checkpoint selection requires an entry with `pos_min < pos_min_thold`
  (or 0), where `pos_min_thold = pos_next - n_swa - …`
  (`server-context.cpp:4110,4256-4261`); the sole end checkpoint
  (`pos_min = 83,109`, thold `81,684`) fails, and with no older ring entry the
  code resets and logs `forcing full prompt re-processing`
  (`:4242-4270` and log line 43).

This is **the same failure mode Stage 1 fixed for `/slots?action=restore`**,
but the prompt-cache disk tier is a parallel restore path that still lacks ring
persistence. The 17:04 restart restored 20 prompt states from
`/scratch/kvtier-inkling2/` (log line 16), none with a persisted ring; those
entries were created by older builds too. Slots saved after Stage 1 (e.g.
autosave at 17:10) do get `.ckptring` sidecars when ring entries exist, so the
slot-save path is working; cache-mirror fetch is not covered.

## Why not ~500 even with one stream in the split topology?

Measured reference points (same host, RTX 3060 ×2, sm_86, PHB, q4_0 KV,
ubatch 256):

| setup / workload | prefill t/s | source |
|---|---:|---|
| Single card, uncapped, 1 slot, fresh 1,676-token prompt | **545.4** | `2026-12-23-1823…:4,38-41` (`par=1`) |
| Single card, 61–66k prompt | **288–332** | `2026-12-24-1830…:51`; `2026-12-24-1603…:18-21` |
| Old GPU1 two concurrent 70–82k slots | **91–98 each** (~180–200 agg) | `2026-12-25-1140…:9-10,175-177` |
| Split, R2 2-slot pool 131,072 / slot 65,536, 4,950-token prompt | **401.5** | `2026-12-25-1520…:59` |
| Split, R3 4-slot pool 737,280 / slot 184,320, 4,950-token prompt | **340.2** | `2026-12-25-1520…:60` |
| Split R3 concurrent two 4.7k prompts | ~142 each (~284 agg) | `2026-12-25-1520…:65` |
| Split final profile, pipeline on, 4,950-token prompt | **291–297** | `2026-12-25-1710…:150-152` |
| Split final profile, 20.9k deep prompt | **232–233** | `2026-12-25-1710…:86,108` |
| Split final profile, concurrent 2-prompt aggregate | **221.3 → 241.3** (pipeline off → on) | `2026-12-25-1710…:86,109` |

(Note the pre-split R2/R3 gates were single-request 4.95k; final gate numbers
291–297 are with the final profile/pipeline on. The ubatch sweep at ub=512 was
only +9% concurrent aggregate at +350/+470 MiB, rejected; ub=1024 worse:
`2026-12-25-1710…:85-89`.)

Factors that separate split single-stream ~290 from old uncapped single-card
shallow 545:

1. **Serial layer chain per ubatch.** The model is split 12/12 physical layers
   across the two cards (`/props.split`: 24 physical layers, 48 visits, 5 hops,
   4 full-attn visits per card, output on device 1). Every 256-token ubatch
   traverses GPU0 → GPU1 … with 5 cross-device hops; scheduler graph has 23
   splits and needs cross-device copies for tiny shared Escha/loop tables.
   Layer split is sequential per token, unlike tensor parallel (which PHB
   ~16 GB/s rules out) or data-parallel replicas. The engine is not summing
   both cards' compute for a single stream.
2. **GPU0 SM cap 0.65 (18/28 SMs).** With equal nominal stage weights, stage
   times are ~1.54 : 1 (GPU0 : GPU1), so serial single-stream throughput is at
   most `2 / (1.54 + 1) = 0.787×` the uncapped two-card ideal, and GPU1 cannot
   make GPU0's capped stage faster (`engine/ggml/src/ggml-cuda/ggml-cuda.cu:285-390`,
   `/props.split` confirms `sm_cap_applied=true`, `target_sms=18`, `total_sms=28`).
   Pipeline parallelism overlaps independent microbatches and gave a measured
   ~9% uplift (`2026-12-25-1710…:104-112`), not a free 2×: with
   `(T0+T1)/max(T0,T1) ≈ 1.65×` theoretical overlap ceiling and small 256-token
   ubatches/splits, actual gain was ~9%. This matches the general pipeline
   parallelism lesson: stage imbalance and pipeline bubbles limit speedup
   (`arXiv:2104.04473` Megatron-LM: naive pipeline parallelism spends time
   waiting on stage progress; scheduling/interleaving matters).
3. **Depth / long-context attention.** Inkling2 is a hybrid: most visits use a
   1024-token sliding window, while **4 visits per card (8 of 48 total)** are
   full attention over the whole context (`/props.split` full_attn_visits=4 on
   each device; model code `engine/src/models/inkling2.cpp:82-84`,
   `engine/src/llama-model.cpp:3559-3560`). At 100k-token prompts those
   full-attention layers attend ~100k keys per token, on top of the MoE linear
   layers. Attention runtime grows with sequence length and is the long-context
   bottleneck even with IO-aware kernels (FlashAttention-2 abstract:
   `https://arxiv.org/abs/2307.08691`). Observed on the old single card: 545
   at 1.7k vs 288–332 at 61–66k; on the split server: 292 at 4.95k vs 233 at
   20.9k. So a large fraction of the 545→290 gap is simply context depth, and
   the live 100k+ prompts are deeper than any of those quick measurements.
4. **Concurrency sharing.** Two active slots split the split engine's compute;
   `/metrics` aggregate ~206 t/s, so each reports ~102–107. This is why the
   dashboard row says ~100 rather than ~210 or ~290. Both slots on the one
   split server cannot independently get a full card: every request uses
   layers on both GPUs, so two concurrent prefills contend for both cards'
   stage times. Also the current workload is **full prompt prefill** (see next
   section), not a short incremental append.

These factors are multiplicative; the exact attribution between split overhead
and depth would require an isolated single-stream 100k measurement, which was
not taken (operator does not want benchmarking against the cap; no request was
sent in this research). The measured endpoints already bracket the live value:
a single active split stream at 20.9k is ~233; two active streams are ~206–214
aggregate (~103–107 each).

## The "still" part: full re-prefill after restart

The current requests are not normal per-turn deltas: slot 1 restored an
83,110-token cache state against a 121,634-token prompt, but because the cache
mirror has no `.ckptring`, the 402-token overshoot could not be resolved to an
older checkpoint and the server fell back to re-processing all 121,634 tokens;
slot 2 started with no warm state and pre-processes all 106,950. At ~105 t/s
each that is ~19 and ~17 minutes of wall time respectively (running in
parallel, ~19 minutes until both finish), versus seconds/minutes if the cached
prefix were resumed and only the new suffix prefilled.

This is why the user-visible symptom can feel unchanged despite Stage 1/2/6
work:
- Stage 1's ring sidecar is wired to the **manual/autosave slot save+restore
  path** (`server-context.cpp:3182,3245-3247`), and to the cross-topology gate
  (`scripts/test-split-restore.sh`), not to the **prompt-cache LRU disk mirror**
  (`cache-*.bin`) that service requests normally restore from.
- Even if ring persistence is added to cache mirrors, a prompt that has grown
  by ~38k tokens (83k cached → 121k new) can only reuse up to the checkpoint’s
  matched prefix; it still has to prefill the 38k new suffix. A pure-append
  fast path can skip the checkpoint-rollback machinery when the live slot is
  a strict extension, but a cold restart or a slot swap still pays the suffix
  prefill. The 402-token overshoot specifically is what turned a 38k suffix
  into a 121k full prefill here.

## What would actually raise the displayed numbers

Not done in this research (Markdown only); options for a PLAN:

1. **Persist/restore the checkpoint ring in the prompt-cache disk mirror** (and
   consider a pure-append path when the restored state is a strict prefix with
   a valid live checkpoint). Acceptance: save 8k+ prompt, restart, send a
   longer prompt that overshoots the cached state by a few hundred tokens;
   expect no `forcing full prompt re-processing`, cached prefix reused, only
   suffix prefilled; output parity golden. This attacks the 19-minute wait
   directly and is independent of the raw t/s.
2. **Show both per-slot and aggregate prefill rate in the dashboard/card**
   (or label the row explicitly) so a 2-slot run shows "104 t/s each · 206 t/s
   aggregate"; the current per-slot figure is accurate but easy to compare
   against the old single-stream 545 number. `/metrics` already exposes
   `prompt_live_tokens_per_second` aggregate.
3. **Decide whether the operator values single-stream speed or concurrent
   aggregate.** Current split: ~206–241 t/s aggregate for two deep prompts,
   all-VRAM 4×184k KV, GPU0 display-capped. Reverting to two independent model
   copies could give a single large prompt the uncapped card’s throughput
   (historically ~288–335 at 66k), but restores host-tier KV and halves the
   per-card pool; not automatically better and conflicts with the 4-slot
   all-VRAM dream config. Do not change cap silently.
4. **Split overhead reductions already identified:** replicate the tiny shared
   Escha/loop tables (`escha_lut`, `escha_dep_k2/k3`, `loop_res_query`) per
   device to drop 23 graph splits toward ~6 (`2026-12-25-1600…:329-338`;
   deferred in 1710 report residual); true two-ubatch ping-pong pipeline
   (Stage 4.2, not implemented) could approach the ~1.65× overlap ceiling.
   Neither gets a single stream to 545 with the 0.65 cap and serial stage
   chain; both are incremental.
5. **Serialise competing deep prefills?** Running two 100k prefills concurrently
   maximizes aggregate (206 vs one-slot ~233, only ~12% aggregate benefit) but
   makes the first token for either take ~19 minutes instead of one finishing
   in ~8–9 minutes and then the other. If interactive latency matters, queue
   large prefills or avoid two simultaneous deep full prefills; that is a
   scheduling/router policy choice, not a kernel speed issue.

## Wider-world references (fetched 2026-12-25)

- FlashAttention-2 (Dao, 2023), arXiv:2307.08691 — attention is the
  long-sequence bottleneck; runtime/memory scale with sequence length, IO-aware
  kernels improve constant factors but do not make long-context attention free
  (`https://arxiv.org/abs/2307.08691`).
- Megatron-LM pipeline parallelism (Narayanan et al., SC 2021),
  arXiv:2104.04473 — naive pipeline stages spend time waiting on dependent
  stages; stage imbalance and bubbles bound throughput gains; interleaved
  scheduling improves ~10+% but cannot remove dependency per microbatch
  (`https://arxiv.org/abs/2104.04473`).

## Files / evidence index

- Live argv/config: `/home/randozart/.vitriol/profiles/kintsugi-inkling2-split/config`;
  `/props.split` (`sm_cap_effective 0.65 / applied true / 18 of 28 SMs`, device 1
  uncapped, 24 layers / 48 visits / 5 hops / 4 full-attn visits per card).
- Live log: `/tmp/opencode/vitriol_gen.log` lines 16 (restored 20 prompt states),
  17 (split topology), 27–43 (checkpoint search + forcing full), 46–104
  (progress rates), 132+ (latest 101–104 t/s per slot).
- Engine topology: `engine/src/llama-context.cpp:448-487` (pipeline parallel
  default on), `engine/src/llama-model.cpp:3522-3614` (split info), `:3559-3560`
  (full-attn visit count), `engine/ggml/src/ggml-cuda/ggml-cuda.cu:285-390`
  (SM cap green contexts), `engine/src/models/inkling2.cpp:82-90` (SWA/full
  attention pattern).
- Ring gap: `engine/tools/server/server-context.cpp:2396-2405` (synthetic
  checkpoint), `:3182`/`:3245-3247` (slot-file ring only), `:4110,4256-4261`
  (checkpoint acceptance threshold), `engine/tools/server/server-task.h:609-670`
  (prompt/cache state structures), `server-task.cpp:2249,2777-2812,3019-3160`
  (cache disk write/read without ring).
- Historical rates: `2026-12-23-1823-inkling2-perf-parity-verification.md:4,38-41,77`;
  `2026-12-24-1830-4slot-hardening-report.md:51`;
  `2026-12-24-1603-4slot-hardening-plan.md:18-21`;
  `2026-12-25-1140-prefill-slowness-diagnosis.md:9-10,175-177`;
  `2026-12-25-1520-cross-gpu-split-report.md:57-65`;
  `2026-12-25-1710-prefill-telemetry-gpu-utilization-report.md:85-114,150-152`.

## Not verified

- No new requests or benchmarks were issued (read-only research; live tasks
  were already running). An isolated single-stream split rate at 100k depth
  was not measured; the ~206 t/s live aggregate and the 20.9k 233 t/s gate
  bracket it.
- The exact ring fix for `cache-*.bin` mirrors is a design choice (sidecar vs
  wrapper field vs in-memory-only); a PLAN/gate is needed before changing it.
- Attention-vs-FFN time split at 100k on this kernel was not profiled; the
  long-context cost is inferred from measured depth scaling and the hybrid
  full-attention schedule.
