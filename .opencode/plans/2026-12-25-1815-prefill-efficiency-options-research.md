# RESEARCH — Can prefill be made more efficient? (2026-12-25 18:15)

Mode: RESEARCH (read-only; this note is the only file created).
Follow-up to `.opencode/plans/2026-12-25-1755-prefill-rate-100-vs-500-research.md`.

## Answer

Yes. There is real wasted work and under-used overlap, but the ceilings are
different for the two things being conflated:

- **Wall-clock waste**: the current 121k-token request is **fully re-prefilled
  from zero** (21 minutes and counting) because the prompt-cache disk mirror
  (`cache-*.bin`) has no checkpoint ring. The live slot's next request (task
  9438) shows that **pure-append already works** when the slot is live: it
  accepted `n_past = 101,198` and prefilled only 5,752 new tokens in 73.6 s
  (`/tmp/opencode/vitriol_gen.log:491-508`). Fixing ring persistence for cache
  mirrors cuts the cold-restart case to the new suffix only: roughly **~39k
  tokens (~6 min)** instead of 121,634 (~21 min), about 3× less wall time for
  this workload.
- **Raw split throughput**: the split server's two-concurrent aggregate is
  ~186–241 t/s (per slot ~93–120). A true two-ubatch ping-pong pipeline has a
  measured theoretical ceiling of ~1.65× at the 0.65 GPU0 cap (→ ~300–340 t/s
  aggregate, ~150–170 per slot), not 500. Getting a single stream near the old
  545 requires an uncapped single-card design, which is the opposite trade-off
  from the current 4 × 184k all-VRAM split server.

The evidence and a ranked, gateable list follow.

## What is actually inefficient right now

### 1. Cold cache mirror restore loses the checkpoint ring (biggest, P0)

Live evidence at 18:10–18:12:

- Slot 1 (task 6826): 121,634-token prompt, started from zero, at 94.7 t/s near
  completion (log `:492-520`, ~21 min). Log `:42-43`:
  `checkpoint search (n_past = 82708, slot_prompt = 83110, pos_min = 83109,
  pos_max = 83109, pos_min_thold = 81684, checkpoints = 1)` →
  `forcing full prompt re-processing`.
- Slot 2 (task 9438, after task 6836 finished): `pure append accepted (n_past =
  101198, pos_max = 101197, prompt = 101198)` and then only 5,752 new tokens in
  73.6 s, followed by decode.
- Code cause: the prompt-cache disk mirror writes only state bytes + tokens.
  `server_prompt_cache::disk_spill` (`engine/tools/server/server-task.cpp:2777-2812`)
  calls `server_prompt_cache_disk_write` (`:2249-2290`), whose format
  (`SERVER_PROMPT_CACHE_DISK_MAGIC` / version 2, `:2104-2310`) has no
  checkpoint field. `disk_spill` receives `server_prompt &` (which *does* carry
  `checkpoints`, `server-task.h:609-639`) but never serializes them.
  `disk_load` / `disk_read_best` (`server-task.cpp:2930-3150`) rebuild
  `states` with an empty checkpoint list (`server_prompt_cache_state` at
  `server-task.h:650-670`).
- `save_checkpoint_ring` exists only in the explicit slot-save task
  (`server-context.cpp:3182`) and load only in slot-restore (`:3246`). After a
  cache restore, `launch_slot_with_task` manufactures one singleton checkpoint
  at the restored end (`:2396-2405`); the SWA/rollback gate rejects it for an
  overshoot (`:4110,4261`) and resets.
- Disk evidence: `/scratch/kvtier-inkling2` has **75 `cache-*.bin` files**
  (~11 GiB total) and **0 `cache-*.ckptring` files**. Only old slot/turn ring
  sidecars exist.
- Checkpoints are **~48.6 MiB each** (live log `:432-466` repeatedly:
  `size = 48.626 MiB` / `48.670 MiB`), effectively constant with depth because
  `LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY` stores only the non-rollbackable state
  (`common_prompt_checkpoint::update_tgt`; `llama-memory-hybrid.cpp:195-206`
  skips attention and writes recurrent state). `ctx_checkpoints = 8` therefore
  means up to ~389 MiB per live slot; copying a whole ring into every disk
  cache entry would be too large (75 entries).

Design implication for a PLAN:

1. Bump the cache disk wrapper format to **v3** (accept v1/v2 ringless as now);
   v3 embeds a bounded checkpoint list serialized with the existing pure helpers
   in `engine/tools/server/checkpoint-ring.h` (already unit-tested: 6 tests/27
   assertions).
2. Do **not** persist all 8 checkpoints per cached state. Persist the minimal
   usable rollback set: keep the newest checkpoint whose `pos_min <
   cached_tokens - n_swa - margin` (the gate threshold is `pos_next - n_swa`,
   `server-context.cpp:4110`), e.g. keep 1–2 such checkpoints (≤~100 MiB per
   deep cache entry), bounded configurable (`VITRIOL_CKPT_RING_CACHE_MAX_MIB`
   or reuse `VITRIOL_CKPT_RING_MAX_MIB`). Account the added bytes in the disk
   cache cap trim (`server_prompt_cache_disk_cap_bytes` / `disk_trim`), or the
   existing 16 GiB cap will silently overflow.
3. `disk_load` / `disk_read_best` / `disk_fetch` must restore
   `server_prompt_cache_state.prompt.checkpoints`; then the existing
   `launch_slot_with_task` selection at `:4110-4270` can pick an older
   checkpoint instead of resetting.
4. Add a gate (extend `scripts/test-pure-append.sh` or new
   `scripts/test-cache-ring.sh`): warm a >8k prompt, cleanly stop/restart so
   the cache mirror is loaded from disk, send a longer prompt whose restored
   state overshoots by >n_swa, assert `checkpoint search` finds ≥1 accepted
   entry, `forcing full prompt re-processing` absent, reused prefix ≈ old
   prompt, output parity matches golden; also v2 ringless files still load and
   malformed ring payloads are ignored/truncated safely.

Expected result for the current failure shape: state at 83,110, match at
82,708, accepted checkpoint at ≤81,684; instead of 121,634 tokens, prefill the
~39–40k suffix (about 6 min at ~100 t/s instead of 21 min). Initial warm turns
still pay their first full prefill; subsequent restarts and fork/rollbacks stop
paying it.

### 2. Scheduler "pipeline parallelism" gives +9%, not stage overlap (P1, high effort)

Why the current pipeline flag under-delivers:

- `VITRIOL_PIPELINE_PARALLEL` only enables the scheduler's copy/event mode
  (`engine/src/llama-context.cpp:448-487`; `ggml-backend.cpp:1927` sets
  `n_copies = GGML_SCHED_MAX_COPIES`). Measured reserve at ubatch 256:
  CUDA0 585.39 MiB, CUDA1 1470.60 MiB, host 30.04 MiB, graph nodes 8593,
  graph splits 23, sched copies 4 (1710 report `:104-112`, `:150-152`).
- Actual graph execution is still per-ubatch sequential. `process_ubatch`
  explicitly synchronizes the scheduler before reusing a graph for the next
  ubatch (`llama-context.cpp:1397-1403`); `decode()` runs the ubatch loop
  sequentially (`:1880-2085`), and `ggml_backend_sched_compute_splits`
  walks splits in order with one compute allocation per backend
  (`ggml-backend.cpp:1693-1905`). The full graph for one 256-token ubatch
  traverses GPU0↔GPU1 5 times (`/props.split`: 24 physical layers, 48 visits,
  5 hops; 23 graph splits), so there is no independent work in flight to hide
  the capped GPU0 stage.
- Measured A/B (1710 report `:104-112`): single-stream deep prefill
  233.1 → 233.5 t/s (parity); two concurrent prefill aggregate
  221.3 → 241.3 t/s (+9.0%); concurrent decode +7.9%. The theoretical
  two-stage overlap ceiling with GPU0 at 0.65 (stage time ratio ~1.54:1) is
  `(1/0.65 + 1) / (1/0.65) = 1.65×`; current is using ~1/7 of that headroom.

What a real two-ubatch ping-pong needs:

- Two graph results / double-buffered input and split-boundary tensors, with
  per-backend event handoff: while GPU1 executes ubatch A's stage, GPU0
  executes ubatch B's next stage; commit KV/memory state in order.
- Memory reality check: doubling 585/1471 MiB compute reserve (plus boundary
  copies) would need ~1.2 GiB GPU0 and ~2.9 GiB GPU1; GPU1 currently has
  ~2.5 GiB free (`nvidia-smi` 9,424–9,434 MiB used / 12,288), so ubatch 256
  double-buffering likely does **not** fit without reducing copies/ubatch,
  e.g. ping-pong 2×128-token ubatches (same token capacity as 1×256 but
  different attention/GEMM efficiency). This must be a short, time-boxed
  prototype gate; fallback to serial if it cannot stay ≥1 GiB free both cards.
- Expected realistic gain if it works: 1.3–1.5× concurrent aggregate
  (~270–350 t/s aggregate; per active slot ~135–170), not 500. Single-stream
  prefill could also benefit from chunk ping-pong, unlike today's parity.

### 3. Shared tiny tables cause 17 extra graph splits (P1/P2, moderate effort, small memory)

`/props.split` and model loader show the cross-device shared tensors are tiny:

| tensor | GGUF shape | type / bytes |
|---|---|---|
| `escha_lut` | [65536] | F16, 128 KiB |
| `escha_dep_k2`, `escha_dep_k3` | [16, 256] | 8 KiB each |
| `loop_res_query`, `loop_kv_res_query` | [2304, 24] | F32, 221 KiB each |
| `output_res_query` | [2304] | F32, 9 KiB |

(`engine/src/models/inkling2.cpp:150-167`, `:390-434`, `:858-860`; shapes from
the GGUF catalog via `scripts/vitriol_split_plan.py::_read_meta_and_tensors`).
They sit on the output device and are consumed by every MoE/loop op on both
cards; the CUDA `supports_op` exemption
(`engine/ggml/src/ggml-cuda/ggml-cuda.cu:5856-5874`) allows the scheduler to
insert cross-device copies, giving 23 graph splits instead of the ~6 hop
boundaries. Replicating these tables locally per device (total < 1 MiB) and
pointing each device's graph ops at its local copy should drop the 17 extra
splits/copies. Expected gain is **modest** (copy bytes are small; the cost is
split synchronization/scheduling), so gate it: require graph splits ≤ ~7, parity
golden, memory delta negligible, and ≥3–5% aggregate prefill/decode or keep the
change only if no regression. Do not assume it fixes 100→500.

### 4. Deep-context attention is a real but secondary cost (P2)

Live per-slot rate decays with depth: ~104–107 t/s around 20–30k, ~93 t/s at
100–115k (log `:491-520` vs 17:55 samples). That is ~10–15% depth penalty at
100k relative to 20k on top of concurrency. The model has 8 full-attention
visits of 48 total (4 per card; `/props.split` `full_attn_visits=4` each;
pattern `[1,1,1,1,1,0]` repeated, GGUF metadata via planner); the other 40
visits use 1024-token sliding windows (`inkling2.cpp:82-90`). The banded MMA
prefill kernel already reads q4_0 K/V natively via tensor-core tile loaders
(`engine/ggml/src/ggml-cuda/fattn-banded.cu:6-7,935-1029,1318-1365`), so a
generic "quantized attention" rewrite is not low-hanging fruit. Optimizing it
would require profiling attention's share at 100k first; at ~10–15% depth loss
the ceiling is ~20–30 t/s, not 400.

### 5. Rebalance / cap options are constrained (P2, mostly policy)

- `-ts 12,13` is the only split that gives 4/4 full-attention visits and 24/24
  looped visits; GPU0 capped at 0.65 (18/28 SMs) is the slow stage.
- `-ts 11,14` fails at 4-slot depth: GPU1 gets 13 physical layers / 27 visits /
  7 full-attn visits, adding ~2.5 GiB full-attn KV; Stage 4 trial failed
  `failed to allocate CUDA1 buffer of size 1693029888` (1710 report `:113-114`;
  layout math in 1450 plan `:374-380`). Smaller pools/slots could fit but would
  sacrifice the 4 × 184,320 all-VRAM promise.
- Raising GPU0 to 0.70–0.75 would buy roughly 4–7% (stage ratio changes from
  1.54 to ~1.43–1.36) but is a display-safety policy change; not a free win.
  Keep 0.65 unless the operator explicitly re-tests desktop contention.

### 6. Scheduling/latency: long prefill starves concurrent decode (P2, policy)

While slot 1 was still doing the 121k cold prefill, slot 2's decode ran at
**0.60 t/s** (`vitriol_gen.log:510,512,515,517,519,521`, `tg_3s = 0.60–0.75`).
That is the fair-share batching interaction: the prefill occupies 256-token
ubatches that delay the other slot's single-token decode. Options: prioritize
decode ubatches over prefill chunks (latency win, may lower aggregate prefill
slightly), or serialize/reduce concurrent deep prefills (first response in
~half the time; aggregate total similar). These are scheduling policy choices,
not a kernel efficiency bug, and need an explicit operator preference.

## Ranked plan candidates (for PLAN/PIPELINE, not yet implemented)

| rank | item | expected gain | risk / cost | gate |
|---|---|---|---|---|
| 1 | Persist bounded checkpoint ring in prompt-cache disk mirror (v3) | ~3× less prompt tokens on cache-restarted/overshoot turns (21 min → ~6 min on this case) | format + disk budget; ~1–2 × 48 MiB per cold state; tests | warm → restart → overshoot prompt: no full reset, prefix reused, golden parity; old v2 files load; caps hold |
| 2 | Aggregate prefill display + optional decode-priority/serialize policy | visibility; interactive latency (first token ~2× sooner) | no kernel risk; policy | /metrics aggregate already exists; gate latency vs aggregate |
| 3 | Per-device replication of tiny Escha/loop tables | remove 23→~6 splits; low-single-digit speedup (measure) | small engine change; <1 MiB VRAM | splits ≤7, parity MATCH, ≥3% or keep only if neutral, tests |
| 4 | True 2-ubatch double-buffered ping-pong prefill | up to ~1.3–1.5× aggregate (theoretical 1.65×), per slot ~135–170 | high effort; memory tight at ubatch 256 (need 2×128 or copies tuning); large code surface | ≥1.3× concurrent aggregate, ≥1 GiB free/card, parity, fallback serial |
| 5 | Attention/deep-context profiling and kernel tuning | maybe 5–15% at 100k only | needs profiling, complex kernels; not first | measure attention share and A/B at depth |
| 6 | Revisit two-replica / single-card mode for per-stream speed | restores shallow ~500 / deep 288–335 on a card, but loses 4×184k all-VRAM pool; old lane host-tier KV / router bugs | architecture rollback; operator tradeoff | only with explicit requirement change |

## Bottom line

The biggest immediate efficiency win is not a faster kernel; it is **not
re-prefilling prompts whose KV is already in the cache disk mirror**. Separately,
the split server leaves ~35–40% of its two-GPU overlap headroom unused (23
splits, sequential ubatch scheduling, cap imbalance); both are addressable, but
even full overlap lands around ~300–350 t/s aggregate under the 0.65 cap, not
the old single-card 545. The 545 path required one uncapped card, one shallow
stream, and the old memory layout.

## Evidence index

- Live log: `/tmp/opencode/vitriol_gen.log` lines 42–43 (full reset + synthetic
  single checkpoint), 46–104 (25k–30k progress), 432–466 (`create_checkpoint`
  ~48.6 MiB each), 491–508 (task 9438 pure append 5,752 new tokens), 510–521
  (decode 0.60 t/s under concurrent prefill).
- Live snapshots 18:10–18:12: slot 1 121,634 tokens at ~94 t/s; slot 2 pure
  append / decode.
- Cache/ring format and gap: `engine/tools/server/server-task.cpp:2104-2310`
  (disk wrapper v2), `:2249-2290` (`server_prompt_cache_disk_write`),
  `:2777-2812` (`disk_spill` ignores checkpoints), `:2930-3150` (load/read best),
  `engine/tools/server/server-task.h:609-670`; `server-context.cpp:2396-2405`,
  `:3182,3246`, `:4110,4261`.
- Scheduler/pipeline: `engine/src/llama-context.cpp:448-487`, `:1397-1403`,
  `:1880-2085`; `engine/ggml/src/ggml-backend.cpp:1693-1905`.
- Shared tables / splits: `engine/src/models/inkling2.cpp:150-167,390-434,858-860`;
  `engine/ggml/src/ggml-cuda/ggml-cuda.cu:5856-5874`; split report
  `2026-12-25-1520-cross-gpu-split-report.md:44,60-65`;
  `2026-12-25-1710-prefill-telemetry-gpu-utilization-report.md:91,104-114`.
- Prior plans: `2026-12-25-1600-prefill-telemetry-and-gpu-utilization-plan.md:329-345`
  (shared tables), `:348-385` (two-ubatch ping-pong, `-ts` rebalance),
  `2026-12-25-1150-prefill-slowness-fix-plan.md:102-143` (pure append),
  `2026-12-25-1450-cross-gpu-single-server-plan.md:374-380` (11,14 layout).

## Not verified / caveats

- No benchmarks or requests were sent; all live numbers are passive samples
  plus historical gates.
- The exact checkpoint position the ring fix would restore is unknown until
  tested; estimate assumes the accepted checkpoint is within ~1k tokens of the
  old state, leaving ~39–40k new tokens of the 121,634 prompt.
- The ping-pong memory estimate is an upper bound (+1× graph compute reserve);
  actual double-buffering may need less if only cross-stage boundary buffers
  are duplicated, but GPU1 has only ~2.5 GiB free so it must be measured.
- Attention's share of the 100k prefill was not profiled; the depth-only
  penalty (~10–15% from 20k to 100k+ in live logs) bounds the opportunity.
