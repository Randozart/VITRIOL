# State of the art, and the architecture it implies

**Date:** 2026-12-12 18:10
**Mode:** RESEARCH (markdown only; nothing else touched)
**Question:** what does the current literature actually say about running LLMs fast and
small, and what architecture should a Briev engine adopt to be *best in class* on this
box rather than merely "another llama.cpp"?

Everything in §1 and §2 is verified this turn from the primary source (URL quoted).
Anything recalled rather than fetched is marked *(recalled)*.

> **CORRECTION (2026-12-12 18:40):** the hardware reasoning in §2–§3, §4 and §6/§8 of this
> note is **superseded**. I assumed a GTX 1070 Ti (from a stale `CLAUDE.md:29`); the box has
> **two RTX 3060 12 GB (sm_86), `PHB` topology, no NVLink**. With the real numbers the engine
> is already at **99.97 % of its single-card bandwidth roofline**, which inverts the "20 %
> overhead headroom" claim below. Read
> [2026-12-12-1840-hardware-correction-two-3060-architecture.md](2026-12-12-1840-hardware-correction-two-3060-architecture.md)
> first; the technique survey in §1 and the "representation decides everything" conclusion
> stand unchanged.

---

## 1. The eight sources, and the one fact each contributes

| source | the fact that matters |
|---|---|
| **PagedAttention / vLLM**, SOSP 2023 — arXiv 2309.06180 | KV as fixed pages with a block table; "near-zero waste" and flexible sharing; **2–4× throughput** vs FasterTransformer/Orca, more pronounced at longer sequences |
| **SGLang**, arXiv 2312.07104 v2 | RadixAttention (prefix reuse as a radix tree) + compressed FSM for structured output; **up to 6.4×** |
| **KIVI**, ICML 2024 — arXiv 2402.02750 | **Key cache should be quantized per-CHANNEL; value cache per-TOKEN.** Tuning-free 2-bit; **2.6× less peak memory**, 4× batch, **2.35–3.47× throughput** |
| **QTIP**, NeurIPS 2024 Spotlight — arXiv 2406.11235 | Trellis-coded quantization (TCQ) "separates codebook size from bitrate and effective dimension", giving state-of-the-art quality **and** inference speed; spectrum of *lookup-only* to *computed lookup-free* codes on a "bitshift trellis" |
| **DeepSeek-V2**, arXiv 2405.04434 | MLA compresses KV into a **latent vector**: **−93.3 % KV cache**, 5.76× max throughput, 236B total / 21B active, 128K ctx |
| **PowerInfer**, SOSP 2024 — arXiv 2312.12456 | Neuron activation is **power-law**: a small "hot" set is always active, the rest varies. Hot → GPU, cold → CPU. **11.69×** vs llama.cpp; OPT-30B at **82 % of an A100's token rate on one RTX 4090** |
| **LLM in a flash**, ACL 2024 — arXiv 2312.11514 | Flash-resident weights with **windowing** (reuse previously activated neurons) and **row-column bundling** (contiguous chunks); models **up to 2× DRAM**; **4–5× CPU / 20–25× GPU** vs naive loading |
| **MLC-LLM** (README, Apache-2.0) | one engine **compiled** to Vulkan/CUDA/ROCm/Metal/WebGPU/OpenCL via TVM/TensorIR/MetaSchedule |
| **ExLlamaV3** (README) | EXL3 = QTIP-derived, **2–8 bit weights *and* 2–8 bit cache**, tensor/expert parallel, CPU offload (AVX2/512), Triton kernels; **NVIDIA floor = Turing `sm_75`**, ROCm needs wave32 |

Two consequences are immediate and uncomfortable:

1. **Every technique that produces a step change is a *representation* decision made
   before the kernel runs** (per-channel vs per-token, latent KV, trellis codes, hot/cold
   partition, page geometry). None of them is a better inner loop.
2. **Both cards are modern enough; the interconnect is the constraint.** ExLlamaV3's `sm_75`
   floor excludes nothing here — this box is **2 × RTX 3060 12 GB, both sm_86**, so there is
   one kernel target, not two. The real limit is the **`PHB` topology with no NVLink**: ~4 %
   of on-card bandwidth across the bus, which makes tensor parallelism non-viable and batch-1
   pipeline splitting a capacity tool, not a speed tool (see the correction note §4).

---

## 2. The arithmetic that must discipline every design argument

Batch-1 decode reads, per token: the weight rows it touches + the KV it attends to. It
does one MAC per byte read. So:

```
tok/s ≈ BW_effective / bytes_touched_per_token
```

With the numbers measured on this host (27B class, ~3.1 bpw ≈ 10.5–11.5 GiB of weights,
3060 ≈ 360 GB/s):

| representation | weights | ceiling @360 GB/s | note |
|---|---|---|---|
| 3.1 bpw (the live `Kintsugi-27B-12G` point) | 9.82 GiB | **≈ 34.15 t/s** | measured lifetime avg **34.14 t/s** → **at the roofline** |
| 2.5 bpw (TCQ-class) | 9.3 GiB | **≈ 38 t/s** | needs trellis decode |
| 2.0 bpw | 7.4 GiB | **≈ 45 t/s** | quality risk |
| 1.58-bit ternary | 5.9 GiB | **≈ 57 t/s** | requires training co-design (BitNet b1.58, arXiv 2402.17764) |

Two readings, both important:

- **There is no meaningful overhead headroom left on this card.** The earlier "~20 %" came
  from comparing a 25 t/s number against a ceiling computed for the wrong GPU. With 9.82 GiB
  at 360 GB/s the ceiling is 34.15 t/s and the engine measures 34.14 — so graph capture and
  arena work are *correct engineering* but are not where the next large gain is.
- **The larger prize is below 3 bpw**, and it is unavailable without a different
  representation *and* a kernel that can decode it at memory speed. TCQ's "lookup-only vs
  computed lookup-free" split exists precisely because the decode cost decides whether the
  bytes saving survives.

KV at depth, same frame of reference: q4_0 ≈ 19.1 KiB/token → 4.4 GiB at 229k. KIVI's
2-bit result implies roughly a **2× KV cut** (estimate, flagged), and MLA's −93 % shows
what an architectural change achieves when the model cooperates. Our Qwen hybrid already
has only ~17 of 65 layers attending, so KV is proportionally less dominant than in a dense
transformer — **which means for *our* model the weights, not the KV, are the wall.** That
single observation should reorder the tranches:

> For this model on this box, per-token weight bytes dominate. KV work is correctness and
> long-context insurance; weight representation is the speed story.

---

## 3. The architecture

Five layers, with the ownership boundary drawn so that *every* step-change technique in §1
lives in a compile-time artefact rather than in a runtime heuristic.

### L0 — Kernel library (small, ABI-stable, per-arch)

Twelve primitives, not seventy: dequant-matvec (the decode hot path), dequant-matmul
(prefill), split-K flash attention (decode) and tiled attention (prefill), paged-KV
attention variant, RMSNorm, RoPE, SwiGLU, embedding gather, KV pack/unpack, sampler,
strided copy.

Per-arch variants are *selected by the plan*, not by runtime branching. With **both cards
sm_86** there is a single target today (fp16/tensor paths, no fp32-pipe fallback needed); the
capability model still exists so a different box does not silently select an mma path. The
real heterogeneity on this host is the **link** — GPU 0 reports PCIe **Gen 1 while idle**
(max Gen 3), which must be re-checked under load before anything is designed around it.

### L1 — The oven (Briev, and the whole differentiator)

Input: GGUF + hardware profile + context budget + quality target + a calibration set.
Output: a **Plan** that fixes, before a single token is generated:

1. **Shapes and strides** — `Matrix<T,R,C>` carries the shape; the plan must also carry the
   *layout* (fragment/stride), because that is what decides the GEMM.
2. **Per-tensor representation** — k-quant vs TCQ vs f16 for the tensors that cannot be
   quantized (embeddings, `output.weight`), chosen by measured sensitivity, not uniformly.
3. **Per-layer KV format** — K per-channel, V per-token (KIVI), 2/3/4-bit by layer
   sensitivity, f16 for the attention-sink layer, f16 for the first/last few blocks.
4. **KV page geometry** — block size, table layout, sharing policy (PagedAttention's real
   gift is *sharing*, which matters for multi-turn and agents, not for batch 1).
5. **Hot/cold neuron partition** — PowerInfer's power-law, computed **offline** from
   calibration activations and baked as a per-layer index set. This is a compiler job: it
   needs a profile pass, a predictor, and a static artifact. Briev's compile-time model is
   the natural home, and this is the single most "best-in-class" item on the list.
6. **Arena map and graph capture points** — every buffer offset known at build time; the
   decode step is captured once as a graph.
7. **Proofs** — `PlanProofs` per kernel (`disjoint_workitems`, `associative_reduce`,
   `single_writer`), which is what licenses barrier removal and split reductions.

Why this is the differentiator and not MLC's territory: MLC compiles *for a target*; this
compiles *for a model, a device pair, a context budget and a quality target*, and refuses to
emit a plan whose proofs do not hold. The novelty is the **refusal**, not the compilation.

### L2 — Runtime (no allocation in the token loop)

- **Arenas only.** All buffers from the plan; zero malloc between tokens. (The 161 GB
  checkpoint leak and the 60–230× state bloat are the empirical price of not doing this.)
- **One graph per step.** Launch overhead is the 20 % headroom in §2; a captured graph plus
  double-buffered command submission is how it is recovered.
- **Paged KV with a block table**, so prefixes can be shared and a page can be evicted
  without moving anything.
- **Weight streaming with windowing + row-column bundling** (LLM-in-a-flash) for the case
  the plan says does not fit: read contiguous rows, reuse the previous token's activated
  rows. This is the mechanism that lets "27B at 229k" be a memory-budget question instead
  of a hard wall.
- **Speculation** (MTP/DFlash class). Already measured here at 37.7/50.6 t/s vs 14.1/12.3 —
  a 2.6× lever that costs nothing at the representation level. The plan must carry the
  drafter's own KV format and acceptance threshold.

### L3 — Memory governor (a state machine, with invariants)

Tiers: VRAM → host → flash/disk. States: `resident`, `windowed`, `streaming`, `evicted`.
Invariants (testable, not aspirational):

- **I-KV-1** no page is freed while referenced by an in-flight graph;
- **I-KV-2** eviction order is a deterministic function of (policy, seed, access trace);
- **I-KV-3** state serialisation is **incremental and bounded**: a delta, never the full
  slot, and never per-turn.
- **I-KV-4** a restored state whose length exceeds the current sequence is rollback-bounded
  (the 2026-10-12 outage: growth-based checks re-prefilled 127–164k tokens per switch).

### L4 — Face

OpenAI-compatible HTTP + VITRIOL's control plane (`/slots`, `/metrics`,
`VITRIOL-FINGERPRINT:`). This is the seam that makes the migration invisible to Officina
and Caduceus. It is deliberately the *last* thing built.

---

## 4. What we adopt, defer, and refuse

**Adopt now (tranche 1–2):**
- compiled plan (MLC-shaped) with proofs — the existing `kernel_plan` IR is already this;
- per-channel K / per-token V KV formats (KIVI) — a classification, cheap to implement,
  measurable;
- paged KV block table from day one (retrofitting it later is the expensive path);
- CUDA-graph capture + arenas;
- prefix reuse keyed by content hash (already present in VITRIOL).

**Adopt later, when a gate says the bytes justify it:**
- TCQ/trellis weights (QTIP): highest ceiling, highest kernel cost. Needs `PlanOp` table
  gather. Do it *after* a k-quant baseline is bit-exact.
- PowerInfer hot/cold partition: needs an offline profiler and a predictor. Huge on
  consumer GPUs; but it changes the execution model (CPU participation), so it goes after
  single-device GPU parity.
- Flash-windowed streaming (LLM-in-a-flash): the answer for "does not fit", which is not
  today's problem on a 12 GB card with a 10 GB model.
- RadixAttention-style sharing: valuable for agent loops (Officina's actual workload), not
  for a single batch-1 session. Tranche 4, with the harness as the customer.

**Refuse:**
- Continuous batching as an early feature — a solution to throughput, and our workload is
  one interactive session at a time. Building it first would optimise the wrong metric.
- MLA — it is a *model architecture* choice, not something an engine can retrofit. Support
  it if a checkpoint has it; do not pretend to invent it.
- Ternary/1.58-bit as an engine feature — it requires training co-design (BitNet b1.58).
  Treat as a separate research bet with its own quality gate.

---

## 5. Briev extensions this architecture demands

Ordered by dependency. Every one of these is a *language* improvement that the engine
merely exposed first.

1. **`mmap_ro(path) -> Mapping`, `read_at(fd, off, n)`** — weights are mmapped and streamed;
   `fs_open` taking an `Int` path means ever reader writes pointer plumbing first.
2. **`PlanOp` table-gather / codebook lookup** — TCQ and k-quant both index a table per
   block. Without it, the sub-3 bpw path cannot even be expressed.
3. **A profile-then-emit pipeline** (calibration run → activation statistics → baked
   partition). This is a *compiler* feature: it needs deterministic replay, a data
   artifact, and a contract that the partition is a pure function of the calibration set.
4. **Paged-index memory op** — a load whose address comes from a block table, with the
   proof obligation "index is within page bounds".
5. **Graph capture** in the emitter (or an FFI seam to `cudaGraph`): a plan must be able to
   become one launchable unit.
6. **Capability database that is load-bearing** — `--target` profiles must select kernels,
   not decorate them. On this box that is a single target (`sm_86`, fp16/mma); the DB exists so
   a different machine cannot silently take an mma path.
7. **Matrix/Tile types carrying layout, not just shape** — fragment layout decides GEMM.
8. **Kernel golden-diff harness as a language tool** — "plan path == legacy path" is
   currently per-project plumbing; the backend needs it as a first-class test kind.

Items 1–2 are the immediate blockers. Item 3 is the one that makes the engine genuinely
distinctive, and it is the one that could only plausibly be built in a language that treats
compile-time facts as first-class.

---

## 6. Gates, revised with what the literature says

| gate | passes when | why it is the right gate |
|---|---|---|
| **G-P0** oracle | transcript hash stable 3× | any comparison needs a frozen referent |
| **G-P1** format parity | k-quant (Q4_0 → IQ3_S) bit-exact, mutation test fails | the two-generation trap is real here (1,425-line GDN gap) |
| **G-P2** plan==legacy | byte-identical emission at flag 0, equal at flag 1 | the flip must be provably neutral |
| **G-P3** GEMM | 128³ fp16 `BAD == 0` on sm_86, proofs recorded, no mma when the capability DB says none | **thesis kill switch** |
| **G-P4** FFI parity | one tuned kernel bit-exact vs the `.cu` original | keeps the 74-file library as an oracle |
| **G-P5** KV formats | per-channel K / per-token V, 2-bit, quality within stated PPL/KLD at 32k | KIVI's claim is quality-neutral at 2.6× less memory; we must reproduce it *on our model* |
| **G-P6** graph capture | per-token time splits into {bytes, kernel, launch, sync} and launch ≤ 10 % | still worth measuring, but on this hardware the engine is already bandwidth-bound — expect this gate to *confirm* saturation rather than find headroom |
| **G-P7** compression thesis | 27B class / ≥200k **filled** / ≥30 t/s decode / **≤11.5 GiB on one 12 GiB card** | the actual product statement — restated for one card, because `PHB` cannot pool the two at full bandwidth |

G-P6 is new since the landscape pass, and it is the one that decides whether "minimal
overhead" is real or rhetorical.

---

## 7. Failure modes the literature predicts

1. **2-bit quality cliff.** KIVI is quality-neutral *with per-channel K / per-token V*;
   quantize both per-token and it degrades. The classification is the contribution, not the
   bit width.
2. **TCQ decode cost.** Trellis codes are stateful; a naive decoder is sequential and can
   eat the bandwidth win. QTIP's lookup-free "bitshift" variants exist for this reason.
   Measure decode throughput, not just bits.
3. **PowerInfer's predictor accuracy.** The hot set is a prediction; a misprediction is a
   CPU round-trip. The plan must carry the observed hit rate and the fallback path.
4. **Flash streaming latency variance.** "Models up to 2× DRAM" at 4–5× (CPU) means *still
   slow*; it is a viability technique, not a speed one.
5. **Prefix sharing and cache invalidation.** RadixAttention's win depends on exact prefix
   identity; a single changed system prompt invalidates the tree. Our band/registry
   experience with TTLs and staleness is directly transferable.
6. **Determinism vs parity.** Split-K reductions change accumulation order. Either fix the
   order for reference kernels or compare PPL/KLD, never tokens (I7 in the plan).

---

## 8. Revised tranche order

1. **T1 (as planned)** — oracle, k-quant parity, plan-lowering flip, one GEMM, one FFI
   kernel. Unchanged, because every source above still assumes you can read the model.
2. **T1.5 (new)** — **G-P6**: graph capture + arena + per-token time split. Cheap, and it
   converts "minimal overhead" into a number before any representation work.
3. **T2** — end-to-end one small model, token-identical, then resident vs VITRIOL.
4. **T3** — KV: paged block table, per-channel K / per-token V, per-layer formats, G-P5.
5. **T4** — representation: TCQ path (needs extension 2), then G-P7 — the product gate.
6. **T5** — the harness-scale wins: radix prefix sharing for agent loops (Officina's real
   workload), RadixAttention-style; continuous batching only if a second session justifies
   it.

Rationale for T1.5 before T2 **has been withdrawn**: the premise was launch overhead worth ~20 %,
which the corrected hardware analysis (§3 there) refutes — the engine is at the roofline. What
replaces it is the KV-bytes/token work (T3 promoted) and speculation acceptance, because those
are the only two ways to move the roofline or to move more tokens per byte-pass.

---

## 9. Citations

Verified this turn:
- PagedAttention: <https://arxiv.org/abs/2309.06180> (SOSP 2023)
- SGLang: <https://arxiv.org/abs/2312.07104> (v2, Jun 2024)
- KIVI: <https://arxiv.org/abs/2402.02750> (ICML 2024)
- QTIP: <https://arxiv.org/abs/2406.11235> (NeurIPS 2024 Spotlight)
- DeepSeek-V2 / MLA: <https://arxiv.org/abs/2405.04434>
- PowerInfer: <https://arxiv.org/abs/2312.12456> (SOSP 2024)
- LLM in a flash: <https://arxiv.org/abs/2312.11514> (ACL 2024)
- BitNet b1.58: <https://arxiv.org/abs/2402.17764>
- MLC-LLM: <https://github.com/mlc-ai/mlc-llm>
- ExLlamaV3: <https://github.com/turboderp-org/exllamav3>

Recalled, **not verified this turn**: FlashAttention-2/3, FlashInfer, Marlin, TensorRT-LLM,
ktransformers, YOCO, SnapKV/H2O, Medusa/EAGLE.

Local anchors: `.opencode/plans/2026-12-12-1710-…-plan.md` (I1–I10, gates),
`.opencode/plans/2026-12-12-1730-…-kintsugi-research.md` (live engine: `:8279`,
229,376 ctx, 34.14 t/s lifetime), `briev-lang/src/analysis/kernel_plan.rs:85-95`
(`PlanProofs`), `briev-infer/README.md` (the `fs`/mmap gap).
