# Deep-context decode collapse (2 t/s) — diagnosis correction + plan (and cross-GPU question)

Status: **DONE (2026-12-25 14:45)** — D0–D3 executed. Report:
`.opencode/plans/2026-12-25-1445-deep-decode-fix-report.md`. Commits `6623081`
(D0 diagnostics + probe script), `0e9e484` (D2 banded decode default on + parity
test/script); live config `vram_cells` raised to 196,608 on both lanes. Residual
host-tail/cell-placement cost tracked by plan 1450.

Date: 2026-12-25 13:50 CET. Mode: PLAN (research-first, no state changes).
Trigger: live logs show `tg = 2.00 t/s` on GPU1 / `2.72 t/s` on GPU0 at 92–98k filled; my
prior explanation ("this is the intrinsic deep-context scan cost, not a regression") was
**wrong** — the counter-evidence below shows the cost sits in the decode branch, not in
reading the KV at depth.

## 1. What contradicts the earlier assessment

Evidence, newest first:

| # | fact | source |
|---|---|---|
| E1 | **Prefill at 80k depth runs at 310 t/s on the same card/build** (no drop at the `vram_cells=65536` boundary: 65819 tok → 320.6 t/s, 69916 → 316.5, 79900 → 309.8). Attention over an 80k KV tail is cheap when the banded path is used. | `/tmp/opencode/vitriol_gen.log` task 127 |
| E2 | **Clean solo 66k decode was 14.80 t/s** (67.55 ms/tok) on 2026-12-24 16:27 UTC: production 8279 stopped (`inactive`, healthy check 8279 down), GPU1 otherwise idle (20 MiB used), args `c=368640 par=2 kvc=65536 q4_0/q4_0 fa=on ub=256`, prompt 66,001 tokens. | `/scratch/builds/dream-engine-logs/scratch8385.log` task 0; transcript 16:27:19Z `stop` → `inactive (8279 down)` |
| E3 | **Same argv, same GPU, 10 minutes later → 2.73 t/s** (366.83 ms/tok), prefill identical (336 t/s), production still stopped (restarted 17:11 UTC). Only delta: the 16:35:56Z edits (`get_n_kv_pos_contiguous` returning `cell_start` + banded view offsets) were rebuilt at 16:36:23Z. Those edits should not touch decode — this is unexplained and must be bisected. | `scratch8385b.log` task 0; transcript 16:36:23Z build |
| E4 | **A short (881-token) decode runs at 30.40 t/s when the pool has been cleared**, and 2.58 t/s when a sibling slot still held 66k cells — same build, 2 s apart. Pool-wide `n_kv` inflates every decode. | `scratch8385b.log` tasks 527 vs 564 |
| E5 | Shallow decode today on an emptied pool: **31.3 / 32.8 t/s**; 20,700 filled on GPU0 (all inside 32,768 VRAM cells): **21.3 t/s** (47 ms/tok). | manual probes 2026-12-25 13:04–13:06, GPU0 log tasks 13130/13148/13214 |
| E6 | A 16-token probe on GPU1's free slot decoded at **3.80 t/s** while slot 0 held 92,515 tokens; probe's own prompt was 1 token. | GPU1 log task 9898 |
| E7 | Today's live deep decodes: GPU1 92k solo **1.99 t/s** (task 5371, 2840 tok), GPU0 98k solo **2.72–2.88 t/s** (tasks 9453/11276/12985), GPU0 86.6k after restore **2.66 t/s** (task 13277). | live logs 12:50–13:00 |

So: "30+ deep decode in the past" is consistent with E2/E4 — deep decode does **not**
have to cost hundreds of ms/token. My earlier "physics" explanation is withdrawn.

## 2. What the decode path actually does (the fragile part)

- `engine/src/models/inkling2.cpp:702`: `build_attn_banded_rel()` is used only when
  `!is_swa && n_tokens > 32 && flash_attn`. **Decode (1–32 query rows) always takes the
  dense fallback** (`:707-724`): per full-attention layer it computes `table`, gathers
  `kq_b = ggml_get_rows(table, rel_pos)` of shape `[n_kv, n_tokens, n_head]`, adds it to
  the F16 causal mask, casts, and calls generic `ggml_flash_attn_ext` (VEC kernel for
  q4_0 K/V, 24 q heads / 8 KV heads, gqa 3 → K/V re-read 3×).
- The model has **8 full-attention layer visits** (logical visits 5, 11, 17, 23, 29, 35,
  41, 47 — the loop core 6–18 makes physical 11 and 17 appear 3×) and 40 SWA layers whose
  cache is a 2,304-cell ring. Full-layer K/V: 8 × n_kv × 1,152 B (q4_0) = 0.85 GB scanned
  per token at 92k (2.5 GB with the 3× GQA re-read).
- `n_kv` for mask/attention is **pool-wide**: `llama_kv_cache::get_n_kv(sinfo)` =
  `min(size, max(256, PAD(cells.used_max_p1(), 256)))` over the unified pool's single cell
  array (`src/llama-kv-cache.cpp:1416-1429`). One deep sibling, or fragmented/restored
  cells placed high in the pool (`used_max_p1` is the highest used cell index + 1), makes
  every decode scan up to 368,640 cells including masked/empty ones.
- `vram_cells` was cut on 2026-12-24: daily profile / Stage D launch had `131072`; the
  18:30 hardening config uses `65536` (GPU1) and `32768` (GPU0). Beyond the VRAM head,
  cells are host VMM pages read in place over PCIe (no staging/prefetch).
- In-tree but unused for decode: `ggml/src/ggml-cuda/fattn-banded-dec.cu` supports
  **1–32 query rows** with f16/q8_0/q4_0 K/V, KV split + merge, per-query sinks, window,
  and explicit `pos_q`/`pos_kv` (any cell layout). The banded prefill path
  (`llama-graph.cpp:3328-3450`) is what gives E1's 310 t/s at 80k depth.

## 3. Hypotheses (ranked) and what discriminates them

- **H1 (dense decode fallback is the bottleneck).** Enabling the banded decode kernel
  behind an env gate should recover most of the gap at fixed depth/n_kv.
  Discriminator: decode t/s with `VITRIOL_INKLING_BANDED_DECODE=1` vs today, same prompt,
  same slot; `VITRIOL_FATTN_TRACE=1` kernel geometry; per-op timing.
- **H2 (pool-wide `n_kv`).** Decode cost follows `used_max_p1` (pool high-water), not the
  sequence's own depth. Discriminator: log `n_kv`, `used_max_p1`, `cell_start`,
  `n_kv_pos_contiguous` per decode ubatch; E4 already shows the sibling effect; compare
  fresh contiguous slot at 92k vs fragmented slot at 92k.
- **H3 (host-tier tail reads).** Cost scales with host cells inside `[0, n_kv)`.
  Discriminator: sweep `vram_cells` ∈ {0 (tier off), 65536, 131072} on a solo scratch GPU
  at fixed 66k/92k prompts (E2 vs E3 both used 65536, so H3 alone does not explain the
  14.8 → 2.73 A/B; it can still dominate today's 92–98k sessions).
- **H4 (binary delta between the 16:27 and 16:36 builds).** Only the 16:35:56Z edits
  differ, and they are decode-invisible by inspection — but E3 says one of them, the
  rebuild, or something environmental changed decode 5.4×. Bisect binaries
  (`41904ea` build vs `bc232e1` build) on a scratch server.
- **H5 (historical 30+ figure provenance).** The 2026-12-23 parity table's "context
  204800, decode 35.83–36.24 t/s" row was measured with a 981-token prompt (~1k filled),
  not a deep fill. The other known 30+ deep number on this box is Kintsugi-27B DFlash2
  (50.6 t/s @60k; no-draft 12.3 @60k). If the operator has a specific deep session where
  Inkling 2 decoded at 30+ (time/port/log), we will reproduce that exact state first.

## 4. Plan

### Stage D0 — make the invisible visible (no behaviour change)
- Add a throttled diagnostic (env `VITRIOL_DECODE_LOG=1`, or permanent single line per
  reserve) printing per decode ubatch: `n_tokens`, `n_seqs`, `n_kv`, `used_max_p1`,
  `n_kv_pos_contiguous`, `cell_start`, `host_cells_in_range`, `vram_cells`, `n_full_layers`.
- Enable `VITRIOL_FATTN_TRACE=1` and `VITRIOL_INKLING_BANDED_LOG=1` on the scratch server.
- Gate: one logged decode line at 92k live/scratch shows which `n_kv` the kernel actually
  sees (e.g. 92k vs 368k), and the `GGML` FATTN geometry line shows kernel + splits.

### Stage D1 — controlled A/B on a solo scratch GPU (port 8385, service stopped)
Matrix (fresh prompt each, `cache_prompt:false`, `n_predict:16`, temperature 0):
- depths {1k, 8k, 20k, 40k, 60k, 66k, 92k} with `VITRIOL_KV_VRAM_CELLS` ∈ {0, 65536,
  131072}, pure VRAM tier vs host tier; record decode ms/tok and E1 prefill rates.
- sibling test: slot 0 deep (66k), slot 1 shallow (1 token) → measure slot 1 decode.
- fragmented-layout test: fill both slots, free one, continue the other → measure
  `used_max_p1` and decode (tests H2/H3).
- binary bisect if needed: current build vs `41904ea` pre-W1b build on the same 66k prompt
  (tests H4).
- Gate: a table of ms/tok vs (own depth, `n_kv`, host cells, `vram_cells`, binary) that
  identifies the dominant term; no live service touched.

### Stage D2 — fix (depends on D1 winner)
- **If H1/H2**: enable `build_attn_banded_rel` for `n_tokens <= 32` behind
  `VITRIOL_INKLING_BANDED_DECODE` (1 → default after parity):
  - single-seq decode: view K/V over the sequence's contiguous run via
    `get_n_kv_pos_contiguous(cell_start)` (n_kv_b = own used length, not pool extent);
  - non-contiguous cells: use the banded op's explicit `pos_q`/`pos_kv` path;
  - SWA layers stay on the dense fallback (n_kv ≤ 2,304, negligible);
  - check `fattn-banded-dec` handles the per-head relative bias + sinks + `window=INT32_MAX`
    (it takes `rel` table + `rcur`; verify the same bias/sink semantics as the dense
    `kq_b` path) and that `gqa=3`, `n_tokens=1`, q4_0 K/V hit its fast path.
  - helper: also make dense decode's mask/bias width sequence-local (use `cell_start`
    view when contiguous) so even the fallback never scans a sibling's cells.
- **If H3**: raise `vram_cells`/add per-device env so the active window (≥ 96k) stays in
  VRAM head; measure headroom on both cards; longer term port upstream staging/prefetch.
- **If H4**: bisect and revert/fix the offending delta.

### Stage D3 — verification
- Token-identical greedy output vs current dense path at depths 1k/20k/66k/92k, single
  and two-slot (existing `scripts/test-banded-unified.sh` + new decode-depth test).
- Engine unit tests: `test-batch-alloc`, `test-chat`, `test-alloc`; `test-banded-decode`
  or a scratch script asserting decode t/s recovery and sibling-independence.
- Invariants:
  - I1: no change to prefill output or bandwidth (E1 stays ≥ ~300 t/s at 80k).
  - I2: decode at 1k stays 30+ t/s; deep single-slot decode returns to ≥ the measured
    clean baseline (E2: 14.8 t/s at 66k, target higher with the banded kernel).
  - I3: shallow slot decode on a card with a deep sibling is within 10% of solo (fixes
    E6-style inflation).
  - I4: no increase in reserve failures / OOM at 368,640-cell unified pool.
  - I5: rollback via env gate (`VITRIOL_INKLING_BANDED_DECODE=0`) restores old path.
- Deploy only in an idle window (poll `/slots`), one unit at a time; docs + report +
  COMMIT at each stage.

## 5. Second question: one server split across both GPUs + duplicating hot layers

Full staged plan (write-up complete): `.opencode/plans/2026-12-25-1450-cross-gpu-single-server-plan.md`.
Key correction to this section from that plan: the model has 24 physical layers / 48 logical
visits and 8 full-attn KV slots (not 12); weights split exactly at physical layer 12 =
4,151.4 MB per card (+492.1 MB output head on GPU1), visits 24/24 each, full-attn KV 4/4
per card; no layer duplication. Engine blockers: `llama-model.cpp` `act_gpu_layers` uses
`n_layer_all+1` (49) so looped-arch weight tensors all land on device 0, and `dev_layer[visit]`
must map through `hparams.loop_layer()`; per-device SM cap is also required.

Facts gathered (no work done):
- Layer split is already in-tree: `-ts/--tensor-split` + `LLAMA_SPLIT_MODE_LAYER` (default);
  `--split-mode row` is rejected (no split buffers). The looped-arch tensor-split bug
  (`n_layer_phys()` / phantom repeat slots) was fixed in the Nov-22 Inkling bring-up
  (`inkling-2-mini-dual-gpu-bringup-2026-11-22.md`: `-ts 27,21 -ub 32 -c 1024` worked,
  `llama-cli` 10.3 t/s). The current Escha/EXL3 port has never been run across two GPUs;
  the Kintsugi-27B dual-GPU deadlock was their engine, not this tree. PHB = ~16 GB/s
  theoretical; cross-device hop carries only `n_embd=2304 × 2 B = 4.6 KB/token` (1.2 MB
  per 256-tok ubatch) — bandwidth is trivial; latency ~10–30 µs/hop.
- Current layout: model file 9.07 GB, ~8.5–9.0 GB resident per card, leaving ~1.5 GB
  free; 24 physical weight layers (logical visits = 48; loop core 6..18 applied 3×;
  physical layer count = `n_layer_all - loop_n_extra = 48 - 24 = 24`).
- **Hot-layer finding**: the loop core (physical 6..17, 12 layers ×3 = 36 of 48 layer
  visits) is 75% of compute; the other 12 physical layers are 25%. Naive contiguous split
  is imbalanced; **duplication is not needed to balance**: assign GPU0 = outer 0..5 +
  core 6..11 (24 visits), GPU1 = core 12..17 + outer 18..23 (24 visits) → 50/50 weights
  (12 physical layers each, ~4.5 GB) AND 50/50 compute (24 visits each), zero duplicate
  weights, ~7 inter-device hops per token. Full-attn physical layers {5, 11, 17, 23}
  split 2/2 as well.
- **What the split buys**: half the weights per card → ~4.5 GB extra VRAM per card →
  full 368,640-cell pool's 8 full-attn KV layers (2 × 184,320 per slot × 8 × 1,152 B =
  3.4 GB total) fits **entirely in VRAM** (≈1.7 GB per card by layer parity), removing
  the host-tier tail; one server, 4 slots, one KV pool, simpler router.
- **What it does not buy**: single-stream decode latency is the sum of both GPUs' layer
  work plus hops (same as one card, ~1–2% slower); aggregate throughput with concurrent
  slots needs pipelined microbatches and the scheduler does not overlap two devices
  (llama-context.cpp pipeline_parallel flag is about async/events, not U-shaped micro-batch
  overlap) — expect no aggregate gain vs two independent servers unless we add overlap.
  Duplicating core layers on both cards would add ~1.1–2.2 GB/card (each card holds a
  full core copy) and only helps concurrent independent streams; for one token stream it
  cannot shorten the sequential chain.
- Open risks for the split: Escha MoE/banded attention per-device performance on sm_86,
  cross-device KV tier (`VITRIOL_KV_VRAM_CELLS` is one global value), recurrent/conv
  state placement, no P2P (host-staged), and freshness of the Nov-22 multi-GPU fixes in
  today's upstream merge. Needs its own scratch bring-up gate (port 8385, both cards,
  small ctx, `-ts` balanced split) before any profile change.

Recommendation: keep two independent single-GPU servers until the deep-decode fix (D0–D3)
lands; then evaluate the layer-split single-server as the memory/KV-capacity play, with
the work-weighted 6-core/6-core split (no weight duplication) first.
