# Unsloth Qwen4 + engine improvements — research for VITRIOL/Officina

**Date:** 2026-12-05
**Mode:** RESEARCH (no state changed)
**Trigger:** owner shared Daniel Han (Unsloth AI co-founder) LinkedIn post about Qwen4 GGUFs, 30% decode speedup, engram SSD offload, and MoE LRU offload.

---

## 1. What the post claims

- Qwen4-35B-A3B (MoE, 35B total / 3B active, 256 experts, 8+1 active) runs at **250 tok/s on RTX 5090**.
- ~30% extra decode speed from Unsloth engine improvements.
- **Engram switching toggle**: mix n-match with higher-precision engrams (Q5_1, Q8_0, BF16) from an IQ4_NL base.
- **MoE LRU offloading + engrams on SSD by default**: UD-Q4_K_XL (36.2 GB download) fits RTX 5090 (32 GB) with long context because 30% of the model (the 20B n-gram embedding table) lives on SSD and the MoE experts sit in a GPU LRU cache.

## 2. What's actually in mainline llama.cpp (our frozen fork lacks all of it)

### Qwen4 support — upstream PR #33626 (merged 2026-12-03)

- Model arch: 40 layers (10 blocks of 3 Gated DeltaNet linear-attention + 1 Qwen Sparse Attention), each followed by MoE.
- **20B n-gram embedding table ("engram")**: 10M bigram/trigram entries at layer 2. This is the bulk of the model size.
- MTP head embedded in every quant (no separate draft file).
- **`--ple`** flag: swap the engram table to a different precision file (e.g. Q8_0 from a UD-Q4_K_XL base).
- **`--load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU`**: reads the engram from SSD on demand.
- **`--moe-cache-mib N`** (`-cmoe`): GPU LRU cache for MoE expert weights. Measured effect (Unsloth docs):

| VRAM | Decode with `--moe-cache-mib` | Decode normally |
|------|------:|------:|
| 24 GB | 131–138 tok/s (2× faster) | 69–72 |
| 16 GB | 127 | 70 |
| 8 GB | 95 | 53 |

### MoE cache — upstream PRs (all open, none merged as of 2026-12-05)

| PR | Feature | Measured effect |
|----|---------|-----------------|
| #32076 | "run everything without syncs" (GGML_OP_CUSTOM signalling) | ~10% on CUDA Linux, huge on Vulkan/Windows |
| #33248 | Disk-backed host cache (`--moe-cache-host-mib`): GGUF → host cache → device cache | pread reaches steady throughput faster than mmap |
| #33698 | Pipelined O_DIRECT reads (`--moe-cache-direct-io`): ring of 32 pinned 2 MiB slots, disk+copy engine concurrent | 9.53 s prompt / 4.57 t/s decode vs 151.7 s / 0.89 t/s master mmap |
| #33283 | Per-device cache proportions (`--moe-cache-split N0,N1,...`) | +20.9% session t/s on asymmetric multi-GPU |
| #33130 | Deduplicate physical expert banks across looped MoE layers | eliminates cache state duplication |
| #33612 | Pin host experts when MoE cache enabled with `-lm auto` (page-lock) | +40% decode on RTX 5090 |
| #33473 | Borrow idle prefill compute buffer as MoE cache during decode | +12% decode on RTX 5090, +5–25% multi-slot |

### Our frozen fork (`engine/`, imported 2026-10-23 from upstream base ~2026-09)

- **No `llama_moe_cache`** — verified absent.
- **No `--ple`** — verified absent.
- **No Qwen4 arch support** — verified absent.
- Has `--lazy-mode` (llama-model-loader lazy reads) and `-cmoe`/`-ncmoe` (static CPU MoE split), but NOT the dynamic LRU GPU cache.

## 3. What this means for VITRIOL/Officina

### 3a. The 30% decode speed claim

Unsloth's "30% extra decode speed" is primarily the MoE LRU cache (`-cmoe --moe-cache-mib`). On a model where experts don't fit in VRAM, the LRU cache keeps the most-recently-used experts on GPU and streams the rest from SSD/page-cache. The measured 2× on 24 GB and ~1.8× on 16 GB is the headline number.

For our setup (2× RTX 3060 12 GB, running Qwen3.8-27B dense or Inkling-2-Mini MoE):
- **Inkling-2-Mini** (17.6 GB IQ4_NL, ~31B total, ~1/16 active MoE) is a prime candidate. The MoE cache could keep the active experts on GPU while the rest streams.
- **Qwen3.8-27B** is dense (no MoE), so the MoE cache doesn't apply directly. But the engram-SSD pattern is relevant: if a future model has a large embedding table that doesn't need to be GPU-resident, the `--lazy-mode on -ot per_layer_token_embd=CPU` pattern saves VRAM.

### 3b. Engram SSD offload — the key architectural insight

Qwen4's 20B engram table is **not a weight matrix** — it's a lookup table of pre-computed n-gram embeddings. It's accessed by token ID (not by layer position), so:
1. It's **random-access**, not sequential.
2. It's **small per-token** (one row lookup per token).
3. It's **cache-friendly on NVMe** (page cache + O_DIRECT pipelining).

This is fundamentally different from KV cache (sequential, growing) or MoE experts (LRU by expert ID). The engram is a **static, addressable table** that benefits from OS page-cache + lazy mmap.

**For VITRIOL**: if a future model has a similar static lookup table (embedding table, n-gram table, or similar), the `--load-mode mmap --lazy-mode on -ot <tensor>=CPU` pattern is the right approach. Our fork already has `--lazy-mode` (verified in `common/arg.cpp:2740`), so the infrastructure exists. The missing piece is the `-ot per_layer_token_embd=CPU` tensor override for the specific engram tensor.

### 3c. MoE LRU cache — the biggest win for our hardware

For Inkling-2-Mini on our 2×12 GB setup:
- Model is 17.6 GB IQ4_NL. With 12 GB per GPU, the full model doesn't fit on one card.
- With `--moe-cache-mib 4096` (4 GB GPU LRU), the active experts stay on GPU, the rest streams from SSD/page-cache.
- The measured 2× decode improvement is the target.

**But**: our fork has no `llama_moe_cache`. Porting it would be a significant engine change (new C++ module, CUDA backend integration, LRU eviction logic, DMA transfer pipeline). The upstream PRs show this is an active area with multiple open PRs — the design is still evolving.

### 3d. MTP depth recommendation

Unsloth's MTP data for Qwen4:
- n_max 1: 1.22–1.30× speedup, acceptance 0.89
- n_max 2: 1.20–1.35× speedup, acceptance 0.68 ← **recommended default**
- n_max 3: 1.04–1.27×, acceptance 0.48–0.51

This aligns with our existing finding that n_max 2 is the sweet spot (2026-11-11 A/B: mtp2 acceptance 0.953 vs mtp3 0.735 for Qwen3.8 BuffedMod).

## 4. What we can do NOW (no engine change)

### 4a. Run Qwen4 via a fresh mainline llama.cpp build

Since our engine is frozen, the zero-cost path is:
1. Build mainline llama.cpp (≥ PR #33626, i.e. post-2026-12-03).
2. Download `unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL` (36.2 GB) or `UD-IQ4_XS` (32 GB, 24 GB target).
3. Launch: `llama-server -hf unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU --spec-type draft-mtp --spec-draft-n-max 2 --moe-cache-mib 4096`
4. Point Officina's Caduceus router at the new server.

This is a **new model profile**, not an engine change. The existing `vitriol config load` mechanism can handle it.

### 4b. Run Inkling-2-Mini with MoE cache (requires engine port)

The bigger prize is porting `llama_moe_cache` into our frozen fork. This is a multi-week engine project:
- New module: `src/llama-moe-cache.cpp` (LRU cache, DMA pipeline).
- CUDA backend: expert bank allocation, O_DIRECT reads, pinned memory rings.
- Integration: graph builder must route MoE layers through the cache.
- The upstream design is still evolving (7 open PRs), so porting a moving target.

**Recommendation**: Wait for upstream to stabilize the MoE cache design before porting. The open PRs (#32076, #33248, #33698, #33283, #33130, #33612, #33473) collectively define the architecture. A port that misses the latest changes would need rework.

### 4c. Engram-precision switching (`--ple`)

If we run Qwen4, the `--ple` flag lets us swap the engram to Q8_0 (21.8 GB) from a UD-Q4_K_XL base, reducing mean KLD by ~6% at the cost of 3.3 GB more on SSD. This is a **free quality upgrade** for long-context work.

## 5. What's NOT worth doing

### 5a. Porting Qwen4 arch support into our frozen fork

The Qwen4 arch (Gated DeltaNet + Qwen Sparse Attention + 256-expert MoE) is a large new model family. Porting it means:
- New arch string in `llama-arch.cpp`.
- New graph builder for the hybrid attention layers.
- New MoE routing for 256 experts.
- New engram lookup kernel.

This is a **new model support project**, not an improvement. Our frozen fork policy is to port only what VITRIOL needs operationally. Qwen4 is a new model, not a fix.

### 5b. Porting the 30% decode speedup without MoE cache

The 30% is the MoE LRU cache. Without it, there's no speedup for dense models. The "Unsloth engine improvements" are specifically for MoE models where experts don't fit in VRAM. Our Qwen3.8-27B (dense) doesn't benefit.

### 5c. The Unsloth Desktop app

Unsloth Desktop is a separate product (GUI, training, chat). It's not relevant to VITRIOL's headless TUI architecture. The engine improvements are in llama.cpp, not in the Desktop app.

## 6. Recommendations (ordered by value/effort)

1. **Run Qwen4 via mainline llama.cpp** (zero engine change, new model profile).
   - Download UD-Q4_K_XL or UD-IQ4_XS.
   - Launch with `--lazy-mode on -ot per_layer_token_embd=CPU --moe-cache-mib 4096 --spec-type draft-mtp --spec-draft-n-max 2`.
   - Add to `vitriol config` profiles.
   - Measure on our 2× RTX 3060.

2. **Monitor upstream MoE cache PRs** for stabilization.
   - When the design settles (PRs merged), port `llama_moe_cache` into our fork.
   - Priority: #33698 (O_DIRECT pipelining) + #33612 (page-lock) + #33473 (compute buffer borrowing).
   - This is the biggest win for Inkling-2-Mini on our hardware.

3. **Consider engram-precision switching** (`--ple`) for Qwen4 long-context work.
   - Q8_0 engram from UD-Q4_K_XL: -6% mean KLD, +3.3 GB on SSD.
   - Free quality upgrade, no engine change.

4. **Do NOT port Qwen4 arch support** into our frozen fork.
   - It's a new model, not an improvement.
   - Use mainline llama.cpp for Qwen4 instead.

5. **Do NOT port the 30% decode speedup** without MoE cache.
   - The speedup IS the MoE cache. No separate "30% engine improvement" exists for dense models.

---

## 7. Invariants

- **I1: Engine frozen** — no changes to `engine/` without an explicit plan + PROVENANCE note.
- **I2: Lapis lane unchanged** — running Qwen4 via mainline llama.cpp is a new profile, not a change to the existing Lapis (BuffedMod) lane.
- **I3: Caduceus router** — a new model profile is a new lane candidate; the router's probe-weighted ordering (2026-11-21) handles it automatically.
- **I4: No GPU tenant disruption** — running Qwen4 on a separate port doesn't affect the live engine (systemd service on port 8080).

## 8. Sources

- Unsloth Qwen4 docs: https://unsloth.ai/docs/models/qwen4.md (fetched 2026-12-05)
- Unsloth Studio docs: https://unsloth.ai/docs/new/studio.md (fetched 2026-12-05)
- Upstream PR #33626 (Qwen4 model): https://github.com/ggml-org/llama.cpp/pull/33626 (merged 2026-12-03)
- Upstream MoE cache PRs: #32076, #33248, #33698, #33283, #33130, #33612, #33473 (all open as of 2026-12-05)
- Our fork provenance: `docs/ENGINE_PROVENANCE.md` (imported 2026-10-23, upstream sync FROZEN)
- Prior Inkling-2-Mini research: `.opencode/plans/inkling-2-unsloth-upstream-research-2026-11-22.md`
