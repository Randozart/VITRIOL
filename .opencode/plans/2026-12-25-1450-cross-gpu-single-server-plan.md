# Single VITRIOL server split across both GPUs (Inkling 2 Mini) — plan

Date: 2026-12-25 14:50 CET. Mode: PLAN. Status: **DONE (2026-12-25 15:20)** —
R1 (`efbaf7e`), C2 (`9c81f50`), split engine fixes + gate script (`a776afe`),
launcher/sidecar (`0df9a9b`, `cb2d18b`); R2/R3 gates PASS; R4 cutover live on
8281, router single upstream, autosave following `/scratch/kvtier-inkling2`;
report `.opencode/plans/2026-12-25-1520-cross-gpu-split-report.md`. R5 = old
GPU0 units disabled, configs kept ≥48 h for rollback.
Related:
`.opencode/plans/2026-12-25-1350-deep-decode-regression-plan.md` (deep-decode fix),
`.opencode/plans/2026-12-25-1410-slot-progress-logs-and-output-caps-plan.md` (logs/caps),
`.opencode/plans/2026-12-24-1913-vitriol-slot-router-plan.md` (router),
`.opencode/plans/inkling-2-mini-dual-gpu-bringup-2026-11-22.md` (earlier 2-GPU bring-up).

Operator ask: stop running one full server per GPU (two 9 GB copies, 21 GB VRAM for one
model); split one model+server across both cards, using the looped core layers (the most
used layers) so throughput does not collapse.

## 0. Verdict (TL;DR)

- **Yes, do the layer split — with no duplicated layers.** The loop layout makes a plain
  contiguous split at physical layer 12 *exactly* balanced, because the loop core is
  visited 3× and the split point 12 is a whole number of blocks-of-6:
  - GPU0 = physical layers **0–11** (outer 0–5 once + core 6–11 three times) = **24 of 48
    layer visits**; weights **4,151.4 MB**.
  - GPU1 = physical layers **12–23** (core 12–17 three times + outer 18–23 once) = **24 of
    48 visits**; weights **4,151.4 MB** + output head 492.1 MB = **4,643.5 MB**.
  - Full-attention KV slots split **4/4** (visits 5,11,23,35 on GPU0; 17,29,41,47 on GPU1).
  - Only **5 cross-device hops per token** (at visits 12, 18, 24, 30, 36) — every one is a
    residual-block boundary (`attn_res_block_size=6`), so only the 2,304-dim hidden state
    (4.6 KB bf16) and small loop controls cross; ~0.05–0.15 ms/token at PHB latency.
- **The real win is VRAM/KV, not single-stream FLOPs.** Halving weights frees ~4.2–4.6 GB
  per card: a 4-slot unified pool (4 × 184,320 = 737,280 cells) with **all KV in VRAM**
  costs only ~3.40 GB (full-attn) + ~0.10 GB (SWA) per card, so the host-tier tail and the
  whole PCIe KV problem disappear. One model copy, one KV pool, one server.
- **Throughput expectation:** single-stream latency ≈ one current card (same total weight
  bytes/token + 5 hops; better at depth once KV is all-VRAM); aggregate with 2–4 active
  slots ≈ parity with two independent servers because decode is weight-bandwidth bound
  and a 4-token batch amortises the weight pass — but the two stage halves run
  sequentially per forward, so the theoretical 2× compute of two cards is *not* realised
  without microbatch pipelining (explicitly out of scope; measured in a gate).
- **Do not duplicate the loop-core layers.** Each token must traverse all 48 visits in
  order, so a replica cannot shorten the chain; two independent streams need the full
  chain on each card (i.e. today's layout). Duplicating core 6–17 on both cards would cost
  ~+1.34 GB/card (each card holding the other half of the core: ~6 core layers ×334–419 MB)
  and only helps a pipeline whose stages already need cross-request overlap, which the
  engine does not do. The work-weighted balance is achieved by the split point, not by
  copies.

## 1. What the source says today (blockers found)

1. **Looped-arch tensor_split regression.** `llama-model.cpp:1734-1762`:
   `n_layer_real = min(n_layer_all, n_layer_phys()) + 1` (=25 for this model) is computed
   but **unused**; `act_gpu_layers = min(n_gpu_layers, n_layer_all + 1)` (=49) after
   provenance commit `3394a8d` (the output-head fix). `get_layer_buft_list(il)` divides
   `il / act_gpu_layers`. Weight tensors are created for physical `i = 0..23` with
   `tn.bid = i` (`models/inkling2.cpp:170`; `llama-model.cpp:2371` indexes
   `pimpl->dev_layer[bid]`), so with `-ts 1,1` every physical weight layer has
   `i/49 < 0.5` → **all 24 weight layers land on device 0**; only the output layer (il=48)
   goes to device 1. The 2026-11-22 bring-up fixed this (`10d5842`), then `3394a8d` re-broke
   it while fixing the output head.
2. **Repeat-slot device mapping.** `dev_layer` is filled over all 48 logical visits
   `il = 0..47` (`llama-model.cpp:1772-1774`). KV cache (`llama-kv-cache.cpp:283`,
   `:344`) and recurrent state (`llama-memory-recurrent.cpp:107,131`) call
   `model.dev_layer(il)` with the **visit** index. Repeat visits (e.g. 23, 29, 35, 41) must
   use the device of their physical layer (`hparams.loop_layer(il)`), not a linear visit
   split, or KV/conv state lands on the wrong card and the scheduler inserts copies per
   layer.
3. **Model geometry (exact GGUF parse, 793 tensors, 9.06 GB):** 24 physical blocks; outer
   layers 0–4,18–22 = 329.4 MB; full-attn outer 5,23 = 414.6 MB; core 6–10,12–16 =
   334.1 MB; full-attn core 11,17 = 419.3 MB; output.weight 492.1 MB; token_embd 260.5 MB
   (dev_input = CPU host, unchanged); other tensors < 1 MB. Visit mapping
   (`hparams.loop_layer`, `llama-hparams.cpp:362-368`): visits 0–17 → phys 0–17;
   18–29 → core 6–17; 30–41 → core 6–17; 42–47 → phys 18–23. Full-attn visits =
   {5,11,17,23,29,35,41,47} (8 KV layer slots), SWA = 40 slots.
   Note: earlier analyses saying "12 full-attn layers / 72 visits" were wrong — it is
   8 full KV slots / 48 visits; KV VRAM estimate improves accordingly.
4. **Global SM cap.** `ggml-cuda.cu:260-280` reads `VITRIOL_GPU_SM_CAP` once into a static
   scalar applied to **every** physical device that creates a green context. In a split
   server a global 0.65 would cap GPU1 too. Needs per-device selection.
5. **Launcher plumbing exists:** `scripts/vitriol:2569-2573` sets
   `CUDA_DEVICES="0,1"` when `exclude_secondary=false`; `:3129-3133` emits
   `-ts $TENSOR_SPLIT`; `:512-513,605` parse `[gpu] tensor_split` / `split_mode` (`layer`
   default; `row` rejected by backend); `[server] slot_context` → `-c parallel×slot_context
   --kv-unified-per-slot` (W2 launcher). Fingerprint includes `ts=`.
6. **KV tier is one global env value** (`VITRIOL_KV_VRAM_CELLS`) applied per layer on its
   own device (`llama-kv-cache.cpp:330-366`); `vram_cells = 0` disables the tier (plain
   `cudaMalloc` per device). For a fully-VRAM pool this is enough; per-device values are a
   later refinement.
7. **Router** (`scripts/router.toml.example:20-30`, `~/.vitriol/router.toml`): two
   upstreams gpu1:8281 / gpu0:8280. A single upstream pointing at the split server keeps
   session→slot injection and its tests (single-upstream route path is an existing
   invariant). Router can be retired later.
8. **Relevant prior art / known limits:** PHB ~16 GB/s, no P2P (`nvidia-smi topo -m`),
   cross-device copies are host-staged; `llama-context.cpp:448-460` enables
   `pipeline_parallel` in `ggml_backend_sched` for layer split + offload (async/event
   overlap of copies, not cross-request stages); Kintsugi-27B's dual-GPU deadlock was the
   reference engine, not this tree, but the **current Escha/EXL3 port has never been run
   on two devices**.

## 2. Engine changes required

### C1 — looped-arch physical split + visit mapping (engine, prerequisite)

In `llama_model_base::load_tensors` (`src/llama-model.cpp:1734-1786`):

- Define the slot denominator as **`n_layer_slots = n_layer_phys() + 1`** (24 + 1 = 25;
  equals `n_layer_all + 1` for every non-looped arch, identity):
  - `act_gpu_layers = min(n_gpu_layers, n_layer_slots)` and `i_gpu_start =
    max(n_layer_slots - n_gpu_layers, 0)`.
  - `physical_device(ip)` for `ip = 0..n_layer_phys()-1`: `rel = ip`,
    `layer_gpu_i = upper_bound(splits, rel / n_layer_slots)`.
  - output layer: use `rel = n_layer_phys()` (slot 24) → `rel/25 = 0.96` → last device.
  - Fill `pimpl->dev_layer[0 .. n_layer_all-1]` (visit index) from
    `physical_device(hparams.loop_layer(il))` for looped archs (capacities/weights on
    `dev_layer[physical]` are the same entry, so visit KV/recurrent state co-locates with
    the weight device); non-looped archs keep `il → il`.
  - Keep `pimpl->dev_output = get_layer_buft_list_slot(n_layer_phys())` and
    `dev_input = CPU` unchanged.
- Extract the split math as a pure helper (e.g., `llama_layer_split_plan` returning slot
  device per physical layer / visit) so it can be unit-tested without a model load.
- Keep the `-ngl` partial-offload warning for looped archs as-is; split deployment uses
  `ngl=99`.
- **Unit test** (`tests/test-layer-split.cpp` or extend an existing model-utils test):
  24 physical + 1 output over splits `{12,13}` → GPU0 12 physical, GPU1 12 + output; visits
  0–17 map to phys same; 18–47 map by `loop_layer`; non-looped identity cases; 3-GPU
  generic cases.
- Commit: `engine: work-weighted layer split for looped archs (n_layer_phys slots + visit device map)`.

### C2 — per-device SM cap (engine + launcher)

- `ggml-cuda.cu`: parse `VITRIOL_GPU_SM_CAP` as either a single scalar (existing meaning =
  all devices) or a comma list indexed by physical device (`"0.65,1.0"`), cached per
  physical device; out-of-range entries warn and fall back to 1.0 for that device only.
  `ggml_cuda_get_green_context(physical_device)` uses the per-device cap.
- Launcher (`scripts/vitriol`): `[gpu] sm_cap` accepts the same list (or comma string),
  passes it through as `VITRIOL_GPU_SM_CAP`; fingerprint adds per-device caps only when
  multi-valued (`smcap=0.65,1.0`). Existing single-value profiles keep `smcap=0.65`
  byte-identical.
- Gate: scratch launch on both GPUs logs GPU0 capped context and GPU1 full context; a
  10-min GPU0 frame-capture soak (`kwin` stays responsive) and decode t/s on GPU1 half
  unaffected.
- Commit: `cuda+launcher: per-device VITRIOL_GPU_SM_CAP for split servers`.

### C3 — multi-device correctness fixes (only as found by the fence gate)

Expected but not yet verified on the current port:
- Banded attention and `ggml_escha_moe` local to the layer's device (should be fine, both
  dispatch via `ggml_cuda_get_device`); verify per-device `GGML_LOG` no CPU fallbacks
  (`VITRIOL_TENSOR_DEBUG`, scheduler split count, no `CUDA0 does not support` errors).
- `ggml_backend_sched` cross-device copies: expect only at the 5 block boundaries; any
  per-layer copies indicate a `dev_layer` mismatch (fix C1, not a kernel).
- Recurrent/conv state (`llama-memory-recurrent`) and loop control tensors cross-device:
  confirm with `VITRIOL_GRAPH_DUMP` + copy count; they are tiny (< 100 KB/token).
- `--load-mode none` with two devices: check loader staging memory and load time
  (`MemAvailable` stays > 12 GiB; load C17).
- Fixes land as their own commit(s) if anything fails.

## 3. Profile, memory, and topology

### New profile `kintsugi-inkling2-split` (staged; not loaded live until R4)

```
[gpu]
device = 0
exclude_secondary = false      # launcher -> CUDA_VISIBLE_DEVICES=0,1
tensor_split = 12,13           # 12/25 = 0.48 -> phys 0-11 on CUDA0; phys 12-23 + output on CUDA1
sm_cap = 0.65,1.0              # GPU0 display-safe, GPU1 full (after C2)
[model]
path = /home/randozart/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf
context = 737280               # 4 x 184320 pool (launcher emits -c 737280 --kv-unified-per-slot 184320)
threads = 4; ngl = 99; alias = Lapis Occultus; mmap = off
[server]
port = 8281                    # scratch port 8385 during gates
parallel = 4
slot_context = 184320
slot_save_path = /scratch/kvtier-inkling2-split
cache_ram = 2048; cache_max_gb = 16; cache_idle_slots = off; ctx_resize = 0
[kv]
quant_mode = q4_0; quant_mode_v = q4_0
vram_cells = 0                 # tier off -> all KV in VRAM on each layer's device
ubatch_size = 256; checkpoint_every_n_tokens = 8192; ctx_checkpoints = 8
[engine] mode = native ; [memory] mode = off ; [vitriol] mode = off
```

### Per-card VRAM budget (card = 12,288 MiB = 12.0 GiB = 12.88 GB decimal; gate in MiB)

| item | GPU0 | GPU1 |
|---|---:|---:|
| physical weights (layers) | 4,151.4 MB | 4,151.4 MB |
| output head | — | 492.1 MB |
| token_embd (dev_input=CPU host) | 0 | 0 |
| KV full-attn slots (4 × 737,280 cells × 1,152 B) | 3,397 MB | 3,397 MB |
| KV SWA slots (20 × 4,352 cells × 1,152 B ≈) | 100 MB | 100 MB |
| compute buffers (split of ~1.5 GiB single-card figure; measure) | ~500–800 MB | ~500–800 MB |
| CUDA context + kwin/desktop | ~250–500 MB | ~100–250 MB |
| **expected total** | **≈ 8.5–9.0 GB** | **≈ 8.8–9.2 GB** |
| free on 12.0 GiB (12,288 MiB) card | ≥ 2.8 GB | ≥ 2.6 GB |

2-slot gate (pool 368,640) halves KV to ~1.70 GB/card → ≥ 4.4 GB free per card.
(Estimate from current single-card numbers: 10,774 MiB total − 8,640 MiB weights − 576 MiB
tier − ~100 MiB ctx ≈ 1.45 GiB compute. Measure in R2/R3.)

### Topology during cutover

- New systemd unit/env or profile switch: the main `vitriol-server.service` runs the split
  profile (port 8281) — GPU0 lane unit stopped, GPU1 old lane stopped in the same idle
  window. `vitriol-server-gpu0.service` is kept disabled for rollback, not deleted.
- `~/.vitriol/router.toml` → single upstream `[[upstream]] name="split"
  url="http://127.0.0.1:8281" priority=0` (all other keys unchanged; the router still
  injects `id_slot` for session affinity now across 4 slots). Keep router on 8279 so
  Officina and Codex need no reconfiguration.
- Autosave sidecar: add `/scratch/kvtier-inkling2-split` to `scripts/lull_slot_persist.py`
  whitelist and point a unit/env at it (or `select_save_dir` follows the new
  `--slot-save-path` once whitelisted); old dirs `/scratch/kvtier-inkling2` and
  `-gpu0` untouched for rollback.
- Prerequisite/ordering: run 1350 D0–D1 (deep-decode diagnostics) first or in parallel;
  the banded-decode / sequence-local `n_kv` fix is **strongly recommended before R3**
  (4 slots make the dense decode fallback's `n_kv` up to 737,280 cells; even all-VRAM,
  the dense fallback at that extent is the same risk that produced 2 t/s).

## 4. Stages, gates, commits

### R0 — research complete (this doc). No code.

### R1 — C1 engine fix + unit test (commit per stage)
- Files: `engine/src/llama-model.cpp`, `engine/src/llama-model.h` (if helper), new unit
  test + `tests/CMakeLists.txt`; no behaviour change for non-looped archs.
- Gate: new unit test passes; `test-batch-alloc`, `test-chat`, `test-alloc` pass;
  single-card fingerprint unchanged; single-card 8385 smoke (greedy output identical to
  pre-change) passes.
- Commit: C1.

### R2 — scratch bring-up on both GPUs (2 slots first)
- Scratch port 8385, profile variant `parallel=2`, `context=368640`, `vram_cells=0`,
  `-ts 12,13`, `sm_cap=0.65,1.0`, separate save dir `/scratch/kvtier-test-split`.
- Gates (I1–I5 below): load log names per-device buffer assignment; both GPUs carry their
  predicted weights (GPU0 ~4.15 GB, GPU1 ~4.64 GB; delta ≤ 250 MB); greedy output
  **token-identical** to the single-GPU reference on 3 fixed prompts (short, 1k, with
  cache reuse); prompt 60k prefill runs (rate within 15 % of single-card 320 t/s) and
  4-token decode at depth ≥ 14 t/s (all-VRAM, post-1350 expects higher); no CPU fallback
  ops in graph; no `failed to reserve graph`; copy count per token ≤ 8.
- Commit: `test: two-GPU split bring-up script + verified engine fixes` (incl. any C3
  fixes, their own commits first).

### R3 — 4-slot 184,320 all-VRAM gate
- Same scratch server at `parallel=4`, `context=737280`, `vram_cells=0`.
- Gates: 4 slots live, per-card VRAM ≤ 11.0 GiB with ≥ 1.0 GiB free after a 60k-filled
  slot ×2; two concurrent 60k-deep slots decode with no OOM/Compute error; `MemAvailable`
  > 12 GiB (checkpoint ring); GPU0 link Gen3 x16 under load; kwin soak ok.
- Measure and record: single-stream decode at 1k / 20k / 60k / 90k; 2-slot and 4-slot
  concurrent aggregate throughput vs current two-server baseline (same prompts, idle
  windows), prefill at 1k/60k, per-token cross-device copy count/bytes, load time.
- Commit: profile `kintsugi-inkling2-split` + docs.

### R4 — deploy in an idle window (one unit per command; polkit)
- Poll both `/slots` until all idle; stop old lanes (one `systemctl stop`/TERM per unit),
  install/start split profile on 8281 with `kintsugi-inkling2-split`; update
  `~/.vitriol/router.toml` to the single upstream and restart router at all-idle; update
  autosave whitelist/unit.
- Live gates: `/slots` = 4 × 184,320; `/router/status` shows one upstream and 4 slots;
  Codex→Civilis→router request works end-to-end; long-session append works (pure append);
  deep decode observed ≥ 14 t/s at ≥ 60k; nvidia-smi both GPUs ≤ 11 GiB used; MemAvailable
  > 12 GiB; no Compute error/reserve logs for 30 min.
- Commit: `docs: split server activated ...` (report + profile).

### R5 — decide retirement of legacy lanes
- Keep `vitriol-server-gpu0.service` disabled + old save dirs for ≥ 48 h rollback; then
  decide whether to remove the 2-upstream router config/old profiles (separate commit).
- Rollback: stop split unit → restore `~/.vitriol/router.toml` two-upstream (backup
  `/scratch/router.toml.bak-*`) → start `vitriol-server.service` (old profile, GPU1) and
  `vitriol-server-gpu0.service`; old profile/config backups untouched.

## 5. Invariants (each gate-pinned)

- **I1 non-looped identity:** for non-looped archs, slot assignment, fingerprint, and
  single-card behaviour are byte-identical (unit test + blessed fingerprint diff empty).
- **I2 exact split:** with `-ts 12,13`, physical layers 0–11 + their visits land on CUDA0;
  12–23 + output land on CUDA1; weight buffers within ±250 MB of 4,151 / 4,644 MB;
  no weight tensor on CPU (except dev_input token_embd).
- **I3 correctness:** greedy output token-identical to single-GPU reference at temp 0 for
  fixed prompts, shallow and ≥ 60k depth, with and without cache reuse; prompt-cache
  restore across restarts preserved.
- **I4 KV residency:** with `vram_cells=0`, every full-attn and SWA KV tensor is allocated
  on its layer's GPU (no VMM host-tier); `vram_cells` tier fallback still functions if
  requested; all-VRAM 4-slot geometry recorded (`/metrics` / logs).
- **I5 memory/display:** per-card used ≤ 11.0 GiB with ≥ 1.0 GiB free in the 4-slot gate;
  `MemAvailable` > 12 GiB; kwin survives GPU0 0.65 SM cap and frame soak; GPU0 PCIe
  Gen3 x16 under load.
- **I6 latency/throughput:** 1k single-stream decode ≥ 30 t/s (same as one card);
  ≥ 60k single-stream decode ≥ the max measured all-VRAM baseline (≥ 14 t/s pre-1350,
  higher after banded decode); 2-slot/4-slot aggregate ≥ 90 % of the current two-server
  baseline measured in the same idle window; prefill at 60k within 15 % of single-card.
- **I7 crossing cost:** cross-device transfers per decode step ≤ 8 tensors and ≤ 128 KB
  (expected ~5 × 4.6 KB); no per-layer device bounce.
- **I8 rollback:** old units, profiles, slot dirs, and router backup remain; one idle-window
  sequence restores the two-server topology; no cross-writes between split dir and old
  dirs.
- **I9 no hidden layer copies:** exactly 24 physical weight layers loaded once each
  (793 tensors); no duplicated loop-core weights.

## 6. Risks / open questions

- **Multi-GPU never exercised on the current Escha/EXL3 port.** Escha MoE kernels,
  banded attention, recurrent conv state, and graph scheduler across two devices are
  untested together; R2 is the fence gate and may produce engine fixes (C3).
- **Stage serialisation:** per-forward the two halves run sequentially; aggregate
  throughput parity relies on weight-bandwidth batching across slots. If R3's measured
  4-slot aggregate misses 90 %, options are: keep two servers (split only for single-deep
  sessions), or add a separate PLAN for inter-slot microbatch overlap (scheduler work).
- **GPU1 carries the 492 MB output head** → 4.64 vs 4.15 GB weights; still leaves ≥ 2.5 GB
  headroom in the 4-slot all-VRAM layout. If it ever binds, `-ts 12.5,12.5` or move output
  assignment in a follow-up.
- **KV full-attn count correction:** 8 full-attention KV slots (not 12) means the earlier
  5.1 GB KV estimate was high; actual 4-slot all-VRAM full KV is 3.40 GB/card.
- **ctx_checkpoints ring under 4 slots:** check host RAM in R3; reduce `ctx_checkpoints`
  per slot if needed.
- **Router slot affinity with 4 slots in one upstream:** verify router's slot selection
  spreads sessions across slots 0–3 and `affinity_ttl_s=86400` still pins sessions.
- **Deep-decode fix ordering:** 4-slot unified pool makes the dense decode `n_kv` up to
  737,280 cells; without 1350's banded decode / sequence-local `n_kv`, deep decode could
  still be slow. Do 1350 D0–D2 before or with R2.

## 7. Commit sequence

1. `engine: work-weighted physical-layer split for looped archs (n_layer_phys + visit map)` + unit test
2. `cuda+launcher: per-device VITRIOL_GPU_SM_CAP`
3. (as needed) C3 multi-device fixes, one commit each
4. `test: two-GPU split bring-up gate script + results`
5. `profile: kintsugi-inkling2-split (4×184320, tensor_split 12,13, all-VRAM KV)`
6. `router+autosave: single-upstream split config + split save dir`
7. `docs: split server activation report` (per-stage commits above; report at cutover)
