# Inference-engine landscape (2026-12) — what to adopt, what to refuse

**Date:** 2026-12-12 17:45 · **Mode:** RESEARCH · **Purpose:** inform the Briev engine design
(tranche-1 plan: `.opencode/plans/2026-12-12-1710-…-plan.md`).

Two sources verified this turn; everything else is marked *(recollected — unverified)*.

## 1. Verified

**MLC-LLM** — "machine learning compiler and high-performance deployment engine"; one engine
compiled to Vulkan, CUDA, ROCm, Metal, WebGPU/WASM, OpenCL, built on TVM/TensorIR/MetaSchedule.
<https://raw.githubusercontent.com/mlc-ai/mlc-llm/main/README.md> (Apache-2.0)
→ *The compile-per-target architecture we are proposing is the one MLC already ships. This is
validation, not novelty — and it means the bar is "match a mature compiler", not "invent one".*

**ExLlamaV3** — EXL3 quant "based on QTIP", 2–8 bit weights **plus 2–8 bit cache quantization**;
tensor- and expert-parallel; CPU offload (AVX2/AVX512) for MoE; continuous batching; speculative
decoding; attention/cache/recurrent kernels are **Triton**.
<https://raw.githubusercontent.com/turboderp-org/exllamav3/master/README.md>
→ Two hard constraints: **supported NVIDIA = Turing `sm_75` and newer**, and ROCm requires wave32
(**CDNA excluded**).

> **CORRECTION (18:40):** this note was written assuming a GTX 1070 Ti. The box is **2 × RTX
> 3060 12 GB, both sm_86** — above ExLlamaV3's floor, so it is *not* excluded. See
> [2026-12-12-1840-hardware-correction-two-3060-architecture.md](2026-12-12-1840-hardware-correction-two-3060-architecture.md);
> items 2 and 6 in §3 and the target line in §4 below are superseded.

## 2. Landscape by what the engine actually decides

| family | exemplars | the decision it owns | adopt? |
|---|---|---|---|
| generic runtime | llama.cpp / ggml | graph + per-op kernels, any GGUF *(recollected)* | as **oracle**, not as architecture |
| static compiler | MLC-LLM, TensorRT-LLM *(recollected)* | shapes/kernels fixed at build | **yes — the thesis** |
| quant-specialised | ExLlamaV3/EXL3, Marlin, GGUF k-quants | representation + fused dequant | **yes**, weights only |
| sparsity/offload | PowerInfer, ktransformers, EXL3 CPU offload *(recollected)* | hot set resident, cold set streamed | **later**, MoE only |
| serving | vLLM (PagedAttention, arXiv 2309.06180), SGLang (RadixAttention, 2312.07104) *(recollected)* | batching, paging, prefix reuse | **later**; prefix cache we already have |
| KV compression | MLA (DeepSeek-V2), YOCO, SnapKV/H2O, KIVI (arXiv 2402.02750) *(recollected)* | bytes/token | **yes**, tranche 3 |

## 3. What this changes in our design

1. **Don't claim novelty for compile-per-target.** MLC owns it; our differentiator must be the
   *proof discipline* (`PlanProofs`) and the Briev host, not "a compiled engine".
2. **One kernel target, and the interconnect is the real exclusion.** ExLlamaV3 needs `sm_75`;
   both cards are `sm_86`, so there is nothing to exclude — and no fp32-pipe fallback to build.
   What *is* excluded is anything that assumes pooling two cards: the `PHB` link carries ~4 % of
   on-card bandwidth, so tensor parallelism is out and batch-1 pipeline splits buy capacity only.
3. **Weight quant is a solved-enough market; KV is not.** EXL3 ships 2–8 bit *cache* quant because
   that is where the remaining bytes are. Our tranche-3 target must be **bytes/token of KV**, with
   per-layer formats — not "a new weight format".
4. **Trellis/QTIP-style codebook quant is the credible sub-3 bpw path** (EXL3; QTIP arXiv
   2401.04360 *(recollected)*). It is also the most demanding on the emitter (table lookups,
   irregular access). Sequence it *after* a k-quant baseline works, not before.
5. **Compiled engines ship per-toolchain wheels** (exllama: `cu124…cu132`, per torch version).
   Our `toolchain.toml` pin + `--target` profiles are the same idea; keep them first-class, and
   expect the same matrix pain.
6. **Triton is the modern kernel-authoring default** in that ecosystem. Briev has no Triton; the
   equivalent is our own emitter. That is a cost ExLlamaV3 avoided and we are choosing.

## 4. Recommendation (one line each)

- Architecture: **MLC-shaped compiler pipeline, llama.cpp-class kernels, our own proofs.** Not a
  novel structure — a stricter one.
- Target: **sm_86 only** (both cards), and treat the `PHB` interconnect as the binding constraint:
  one card runs the model, the other runs the draft/side work.
- Compression: **weights via k-quants first**, trellis as a second bet; **KV per-layer** as the
  real footprint win.
- Serving: **out of scope until end-to-end parity** — PagedAttention-class batching at batch 1 is
  a solution to a problem we do not have yet.

## 5. Gaps this implies for `briev-lang`

- `mmap_ro` + `read_at` (already listed; every engine above mmaps weights).
- A codebook/lookup-table access pattern in the plan IR (trellis needs it; `PlanOp` has no
  gather-from-table today — verify in `analysis/kernel_plan.rs:123`).
- Per-target build profiles that actually select kernels (`--target` exists; it must be
  load-bearing, not cosmetic).

## 6. Citations

Verified: MLC-LLM README (URL above); ExLlamaV3 README (URL above). Recollected and **unverified**:
vLLM 2309.06180, SGLang 2312.07104, KIVI 2402.02750, QTIP 2401.04360, PowerInfer, Marlin,
TensorRT-LLM. Local anchors: plan §3 invariants I5/I7, research §3 roofline numbers,
`briev-lang/src/analysis/kernel_plan.rs:123` (`PlanOp`), `briev-infer/README.md` (stdlib gap).
