# A Briev inference engine: can the GPU backend carry it?

**Date:** 2026-12-12 16:40
**Mode:** RESEARCH (no code changed; this note only)
**Question:** Can Briev host an inference engine that replaces VITRIOL — max speed,
minimal overhead, a genuinely smaller memory footprint — with **maturing the GPU
backend itself treated as part of the goal** (owner, this turn)?
**Trigger:** Codebender proves Briev is efficient for a harness. The open question is
whether that efficiency extends to tensor work.

---

## 0. Method and its limits

Read locally: `briev-lang` (backend, analysis, stdlib, CLI), `VITRIOL/engine`
(CUDA inventory), `codicil*` (for the web variant, now out of scope).

One network call (`api.github.com/.../ggml/src`) returned repository metadata rather
than directory names, so it contributed nothing. **Everything below marked
"reference" is recalled, not fetched this session** — it needs a verification pass
before any of it becomes a plan assumption. The decisive evidence turned out to be
local anyway.

---

## 1. What Briev's GPU backend actually is today

This is the finding that reframes the project. The backend is **not** a blank slate,
and it is **not** finished; it is mid-migration, with an explicit strangler plan.

### 1.1 There is a real kernel IR, and it reasons about correctness

`briev-lang/src/analysis/kernel_plan.rs` (1,194 lines) defines an ISA-neutral plan:
`MemSpace`, `MemRef`, `FragLayout`, `WorkItem`, `PlanShape`, `ReduceOp`, `ReduceTree`,
`Scope`, `PlanOp`, `KernelPlan` (`kernel_plan.rs:26-163`).

The part that matters for an inference engine is `PlanProofs`
(`kernel_plan.rs:85-95`):

```rust
pub struct PlanProofs {
    pub disjoint_workitems: bool,   // no barrier needed for correctness
    pub associative_reduce: bool,   // may be split across CTAs
    pub single_writer: bool,
}
```

That is exactly the class of proof a GEMM / reduction kernel needs, and it is
**compile-time**. VITRIOL expresses the same facts as hand-written kernel variants
(`mmq`, `mmvq`, `mmvf`) plus comments; here they are a typed property the lowering can
consume.

### 1.2 Emission is the thin part — and it is a deliberate strangler

`briev-lang/src/backend/gpu_lowering.rs` is only **306 lines**, and its header states
the state of play (`gpu_lowering.rs:7-29`):

- the legacy inline path `backend::ptx::build_ptx_kernels` **stays the default**
  (`ptx_plan_lowering: 0`) "until parity licenses the flip";
- PTX has **one adapter per family**: `PtxGeneralLowering` (flag-routed) and
  `PtxTensorLowering` (the `GemmPlan` branch) — "because the PTX …" (`:19-21`);
- the SPIR-V side is a runner with `DispatchGeometry`, `RunnerKernel`, `SsboLayout`
  (`:29`);
- both families "emit 32-wide warp-synchronous code (lane reductions, warp …)"
  (`:68-69`).

So the shape is: **plan (mature, 1.2k lines) → lowering (306 lines, one adapter per
family) → emitter (PTX legacy path, still default)**. The asymmetry is the whole
opportunity: the reasoning is done, the code generation is the frontier.

### 1.3 Supporting analysis is substantial

| pass | lines | what it implies for an engine |
|---|---|---|
| `analysis/accel.rs` | 3,978 | existing accel/offload analysis |
| `analysis/gpu_schedule.rs` | 1,263 | launch geometry + scheduling |
| `analysis/kernel_plan.rs` | 1,194 | the plan IR above |
| `analysis/frgn_dispatch.rs` | 721 | FFI dispatch of foreign kernels |
| `analysis/gemm_shape.rs` | 527 | **GEMM shape reasoning exists** |
| `backend/mod.rs` | 1,883 | backend registry / normalisation |

`gemm_shape.rs` existing is the single most important signal: the compiler already
models the operation that dominates inference.

### 1.4 The language surface is shaped for this

- `lib/std/types/tensor.bv:1-22` — `Matrix<T, R, C>` carries **compile-time** Rows/Cols
  as `spec`s, with an explicit note that "the GPU GEMM tier AND the CPU array tier can
  read it". Shape-specialised codegen is a designed feature, not a wish.
- `lib/std/gpu.bv` (46 lines) — SPIR-V builtins (`get_global_id`, `get_local_id`,
  `get_group_id`, `get_num_groups`, `barrier`) with LLVM CPU fallback (`gpu.bv:1-9`).
  Deliberately minimal: work-item identity + barrier, which is the right minimal set.
- `src/main.rs:185` — `--backend` accepts `llvm, circt, webstack, gpu, spirv, vulkan,
  ptx, vm`; `--backend vulkan requires an .abv reactor` (`main.rs:526-532`), i.e. Vulkan
  is gated to the reactor model, not the default path for `.bv`.

---

## 2. What VITRIOL already has that must not be re-derived

`engine/ggml/src/ggml-cuda/`: **74 `.cu` files**. Top by size:

| file | lines | relevance |
|---|---|---|
| `ggml-cuda.cu` | 6,723 | graph execution, allocation, multi-device |
| `escha-moe.cu` | 1,724 | MoE quant path (in-tree, VITRIOL-specific) |
| `mmvq.cu` | 1,605 | quant×quant mat-vec (the decode hot path) |
| `allreduce.cu` | 971 | tensor parallel |
| `rope.cu` | 941 | positional |
| `mmvf.cu` | 890 | quant×float mat-vec |
| `convert.cu` | 870 | layout/quant conversion |
| `ssm-scan.cu` | 859 | recurrent scan (hybrid models) |
| `fattn.cu` | 789 | flash attention |
| `gated_delta_net.cu` | 758 | GDN (the *older generation*: the reference fork's version
differs by 1,425 lines — `AGENTS.md`, Prior Art Rule) |

18 files are quant/attention kernels proper. **This library is the asset.** Any new
engine that rewrites it starts ~18 kernels and several years behind, on hardware
(sm_61 + sm_86) where tuning is the difference between 9 and 25 t/s.

---

## 3. The economics: why this is a bytes problem, not a FLOPs problem

Pinned to numbers already measured on this host:

- 27B dense at the live operating point ≈ **11.5 GiB of weights**, split across
  12 GB + 8 GB → 16.5 t/s at ~49k, 25 t/s shallow (memory), with MTP n=2.
- KV at q4_0 ≈ **19.1 KiB/token** (≈3.9 GiB at 208k); only ~17 of 65 layers attend
  (hybrid GDN). Inkling's f16 KV needs ~15.6 GB/card and is **pool-bound, not
  buffer-tunable**.
- The 54,692-token "wall" on the older quant was **VRAM creep**, not KV bits.

Decode at batch 1 reads (weights touched) + (KV touched) per token and does one MAC
per byte. On a 3060 (≈360 GB/s) 11.5 GiB of weights alone bounds decode at
≈360/11.5 GiB ≈ **30 tok/s**, before KV, attention and launch overhead. Measured 25
t/s shallow is ~83 % of that bound — i.e. **VITRIOL is already near the roofline for
its representation.** (Roofline model — reference, Williams/Waterman/Patterson 2009.)

Consequence: the only large lever left is **touch fewer bytes per token**, and the
only way to touch fewer bytes without losing quality is **choose the smallest
representation per tensor/per layer that holds quality**, which is a *compilation*
decision. That is the thesis:

> A model-specialised plan (shape-, quant-, hardware- and context-specific) can pick
> representations and kernel variants that a runtime-generic engine cannot, and at
> batch 1 that is directly tok/s.

The corollary is uncomfortable and worth stating: **specialisation cannot beat the
roofline either.** It can only move the roofline down (fewer bytes). A plan that
"optimises launches" on an unchanged byte count buys a few percent at most.

---

## 4. Comparable systems, and what they teach

*(reference — to be verified before plan assumptions)*

- **llama.cpp CUDA vs Vulkan** (`ggml/src/ggml-cuda`, `ggml/src/ggml-vulkan`): two
  backends over one graph. Vulkan is shader-based (GLSL → SPIR-V) and generally
  trails CUDA on NVIDIA by a wide margin; the gap is *codegen quality per architecture*,
  not the graph. Lesson: a SPIR-V path is a portability play, not a speed play, and
  Vulkan's shader toolchain is a second full-time backend.
- **TensorRT-LLM / exllamav2 / Marlin**: the fast path is always
  architecture-specialised, tensor-core, and quant-format-specialised kernels with
  fused dequant. Lesson: fusion is where the wins are, and fusion needs the plan to
  know the shapes — which is what `kernel_plan` + `gemm_shape` already give us.
- **vLLM PagedAttention**: KV as fixed-size pages with a block table. Lesson: the
  pager should be a first-class data structure from day one, not a bolt-on; VITRIOL's
  checkpoint/eviction machinery is the empirical proof of how much pain lives there
  (161 GB leak, 60–230× state bloat, rewind SIGABRT on hybrid memories).
- **BitNet b1.58 / ternary**: the only route to a *step change* in bytes/token, at
  real quality cost and requiring training-side co-design. Lesson: treat sub-2.5 bpw
  as a separate research bet, not an engine feature.

---

## 5. What "maturing the GPU backend" concretely means

This is the owner's stated goal, so it deserves a work list with tests rather than a
slogan. In dependency order:

| # | work item | proof it is done |
|---|---|---|
| B1 | flip `ptx_plan_lowering` default from 0 to 1 for one family | every existing GPU golden test passes with the plan path; a diff harness shows the emitted kernels are equivalent |
| B2 | `PtxTensorLowering` covers GEMM with fragment layouts for sm_86 | a 128×128×128 fp16 GEMM matches a cuBLAS/reference result within tolerance; `PlanProofs` recorded per kernel |
| B3 | honest per-arch capability model | `capabilities.rs` distinguishes sm_61 (no tensor cores, weak fp16) from sm_86; a plan for sm_61 never selects an mma path |
| B4 | warp-synchronous reduction correctness under `ReduceTree::Split` | property test: split-CTA reduce == single-CTA reduce, randomised shapes |
| B5 | SPIR-V runner at feature parity for *one* kernel family | same kernel, same inputs, PTX vs SPIR-V outputs agree bit-for-bit (or a stated tolerance) |
| B6 | FFI seam for hand-tuned kernels (`frgn`) | one VITRIOL kernel (e.g. `mmvq` for IQ3_S) callable from a Briev plan, numerically equal to the .cu original |
| B7 | launch/scheduling overhead measured, not assumed | per-token wall time split into {bytes moved, kernel time, launch, sync} on a fixed decode trace |

B6 is the pragmatic bridge and it also *is* backend maturity: a plan that can call a
foreign kernel keeps the 74-file library as an oracle while the native path grows.

---

## 6. Failure modes to design against now

1. **Two-generation drift.** `gated_delta_net.cu` here is 1,425 lines behind the
   reference fork. Any parity work must start with an inventory diff (Prior Art Rule),
   not with profiling.
2. **Determinism vs parity.** Different accumulation orders break token-identical
   comparison. Decide up front: bit-exact (fix reduction order) or bounded tolerance
   (then token equality is impossible and the gate must be PPL/KLD, as the RCO
   qualification already uses).
3. **sm_61.** No tensor cores, slow fp16. A generic "32-wide warp-synchronous" emitter
   is *correct* there but will lose badly unless it can pick an fp32-pipe variant.
4. **Multi-GPU is a correctness swamp** (the Kintsugi 2-GPU layer-split deadlock).
   Single-device first, and treat split as its own project.
5. **State bloat.** Budget the KV/checkpoint representation as a tested invariant, not
   an implementation detail — VITRIOL's two leaks prove what happens otherwise.

---

## 7. Recommendation

**Do not start with an engine. Start with the two artefacts that make an engine
provable: an oracle and a format-parity reader. Then flip B1.**

Rationale: B1 (flip the plan-lowering default) is *already* the project's own next
step — it is gated on parity, so building the parity harness serves both the backend
and the engine. And the oracle is the only thing that can stop the two-generation trap.

Order:

1. **O1 — oracle.** Drive `vitriol-server`, record token-exact output + per-phase
   timings on a frozen prompt set, hash the transcript. No engine code.
2. **F1 — format parity.** Briev GGUF reader + quant block tables reproduce VITRIOL's
   tensor layouts and dequant values **bit-exactly** for the profiles in use
   (IQ3_S_XL, Q4_0/Q6_K, tq3_0). Cheap, no GPU, immediately reusable by the backend.
3. **B1/B2 — backend.** Flip plan lowering for one family; extend tensor lowering to a
   real GEMM on sm_86 with recorded proofs.
4. **K1 — one kernel through the new path.** `mmvq`-class mat-vec for one quant type;
   compare bytes/s against the .cu original on a fixed decode trace (B7).
5. **E1 — one 0.5–1B model end-to-end**, token-identical to llama.cpp on the oracle.
6. **Only then** the compression thesis: per-layer KV formats, paged KV, and a measured
   budget (e.g. 27B / 262k window / ≥200k filled / ≥18 t/s / ≤16 GB across both cards).

**Do not** plan the HTTP face, the governor, or a serving layer before E1. They are
solvable engineering; they are not where this can fail.

---

## 8. Open questions (blocking a plan)

1. **Is `backend::ptx` a text PTX emitter or an LLVM NVPTX path?** The comments mention
   `build_ptx_kernels` and inline "emitters"; whether it produces PTX text assembled by
   the driver, or goes through LLVM's NVPTX target, decides how much B2 costs.
2. **How mature is `PtxTensorLowering`'s `GemmPlan` branch?** Does any test exercise a
   real GEMM today?
3. **What exactly gates `ptx_plan_lowering`'s flip?** The comment says "until parity
   licenses the flip" — which parity suite?
4. **Does `frgn` pass device pointers/streams** (needed for B6), or only host values?
5. **What is Briev's target profile mechanism** (`--target <name>` from `folio.toml`)?
   Per-arch kernel selection needs it to be load-bearing.
6. **Which quant family first?** IQ3_S (the live model) is the highest value and the
   hardest; Q4_0 is the cheapest proof.

---

## 9. Citations

Local (all paths relative to `/home/randozart/Desktop/Projects`):

- `briev-lang/src/backend/gpu_lowering.rs:7-29, :19-21, :29, :68-69` — strangler state,
  per-family PTX adapters, SPIR-V runner seam, 32-wide warp-synchronous emission.
- `briev-lang/src/analysis/kernel_plan.rs:26-163` — plan IR; `:85-95` — `PlanProofs`.
- `briev-lang/src/analysis/` — `accel.rs` 3,978; `gpu_schedule.rs` 1,263;
  `frgn_dispatch.rs` 721; `gemm_shape.rs` 527.
- `briev-lang/src/backend/mod.rs` 1,883 — backend registry.
- `briev-lang/lib/std/types/tensor.bv:1-22` — `Matrix<T,R,C>` with compile-time shape
  specs, read by "the GPU GEMM tier AND the CPU array tier".
- `briev-lang/lib/std/gpu.bv:1-16` — SPIR-V builtins with CPU fallback.
- `briev-lang/src/main.rs:185, :526-532` — `--backend ptx|spirv|vulkan|…`; Vulkan gated
  to `.abv` reactors.
- `VITRIOL/engine/ggml/src/ggml-cuda/` — 74 `.cu`; sizes per §2 (measured with `wc -l`).
- `VITRIOL/AGENTS.md` — Prior Art Rule (the 1,425-line GDN generation gap), residency
  rule, window-vs-depth rule, checkpoint/state-bloat history.

Web (reference — not fetched this session, verify before use):

- llama.cpp backends: <https://github.com/ggml-org/llama.cpp/tree/master/ggml/src/ggml-cuda>
  and `…/ggml-vulkan` (shader-based SPIR-V path).
- NVIDIA PTX ISA: <https://docs.nvidia.com/cuda/parallel-thread-execution/>
- Roofline model: Williams, Waterman, Patterson, *CACM* 2009.
- PagedAttention: <https://arxiv.org/abs/2309.06180>
- BitNet b1.58: <https://arxiv.org/abs/2402.17764>
- TensorRT-LLM: <https://github.com/NVIDIA/TensorRT-LLM>
