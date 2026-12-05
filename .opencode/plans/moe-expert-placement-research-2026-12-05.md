# MoE expert placement, scheduler fast paths, and the Ozaki paper

**Date:** 2026-12-05
**Mode:** RESEARCH (deep research-first, online allowed)
**Trigger:** Stage-0 measurement (`moe-cache-stage0-2026-12-05.md`) surfaced two anomalies — `-ngl` apparently inert for `inkling2_loop`, and a 2.5× decode difference from `-ncmoe 24` at identical VRAM. Owner asked what it means for VITRIOL in general, and to read arXiv:2609.37693.
**Outcome:** the anomalies resolve into *three* concrete improvement candidates (one is a bug), one mandatory dependency if we ever port the cache, and a clear "not for this hardware" verdict on the paper.

---

## 1. What is actually in our fork (source-verified)

### 1.1 Dead debug instrumentation in the CUDA hot path

`engine/ggml/src/ggml-cuda/ggml-cuda.cu:6229-6249`:

```cpp
/* O1b probe wrapper: log the verdict for expert MUL_MAT_ID placement. */
static bool ggml_backend_cuda_device_supports_op(ggml_backend_dev_t dev, const ggml_tensor * op) {
    const bool r = ggml_backend_cuda_device_supports_op_inner(dev, op);
    static std::set<std::string> s_seen;
    if (op->op == GGML_OP_MUL_MAT_ID && op->src[0] && op->src[0]->name &&
        strstr(op->src[0]->name, "ffn_")) {
        ...
        std::string key = std::string(op->src[0]->name) + "|dev" + std::to_string(dev_ctx->device);
        if (s_seen.insert(key).second) {
            fprintf(stderr, "VITRIOL_SUP dev=%d tensor=%s supported=%d\n", ...);
        }
    }
    return r;
}
```

This is the "O1b" probe from the greedy-defect investigation, **still compiled into the production CUDA backend**. Cost profile:

- `supports_op` is called by the scheduler while resolving graph splits — i.e. **every graph build, every ubatch**, for every node.
- For each `ffn_*` `MUL_MAT_ID` the wrapper does a `std::string` concatenation (two allocations) plus a `std::set<std::string>` lookup under a static (unsynchronised) set.
- Inkling-2-Mini: 24 layers × 2 expert ops = 48 probes per build, per device probed.
- It also emits 48 unbounded lines to stderr at load, which (a) pollute the log and (b) **silently misled this investigation**: the probe fires for placement *candidates*, not for placement. I read those lines as evidence that all 24 blocks were on the device — they are not.

Actions: delete it, or gate it behind `VITRIOL_DEBUG_SUP=1` evaluated once into a `static const bool`. No behaviour change either way.

### 1.2 The sparse expert-copy path and its precondition

`engine/ggml/src/ggml-backend.cpp:1686-1690`:

```cpp
ggml_tensor * node = split->graph.nodes[0];
if (split->graph.n_nodes > 0 &&
    ggml_backend_buffer_get_usage(input->buffer) == GGML_BACKEND_BUFFER_USAGE_WEIGHTS &&
    ggml_backend_buffer_is_host(input->buffer) && (
    (node->src[0] == input_cpy && node->op == GGML_OP_MUL_MAT_ID)
    )) {
```

then lines 1690-1778 read the router ids, build a used-expert bitset, coalesce consecutive ids and issue `ggml_backend_tensor_set_async` per range (plus 512-byte padding so MMQ never sees NaNs in the last expert's padding).

Two structural properties worth stating plainly:

- The path is **ours**, not upstream's. `ggml/src/ggml-backend.cpp` in upstream master has **zero** occurrences of `used_ids`/expert-range logic (verified against master's copy). Upstream solves the same problem with the MoE cache callback instead.
- It only engages for a weight in a **host** buffer with `USAGE_WEIGHTS`. Anything that places experts in a different buffer (device buffer, VITRIOL store-backed buffer, `VITRIOL_LAZY`) silently falls back to whole-tensor copies at `:1778`.

`-cmoe`/`-ncmoe` (`common/arg.cpp:2790-2803`) push `llm_ffn_exps_cpu_override()` buft overrides, which is exactly what puts the experts into a host buffer — so the flag *is* the switch for the fast path, not just a placement hint. That is a documentation gap in `docs/engine-settings.md` (which describes `n_cpu_moe` only as "CPU-MoE: keep first N layers' expert weights in host RAM").

### 1.3 Looped architectures change what `-ngl` even means

`engine/src/models/models.h:2152-2167`:

```cpp
// the cache slots after the physical layers repeat the core [core_start, core_end) for each later pass
struct llama_model_inkling2_loop : public llama_model_inkling2 {
    int n_layer_phys() const override { return n_phys; }
    int layer_phys(int il) const;
    int      n_phys     = 0;
    uint32_t core_start = 0;
    uint32_t core_end   = 0;
    uint32_t n_passes   = 0;
```

and `engine/src/llama-model.cpp:1728-1748`, which already carries a fix for exactly this:

```cpp
// looped archs (e.g. inkling2_loop) expose n_layer_all cache slots but only
// n_layer_phys() physical layers carry weight tensors: the repeat slots share
// the physical weights and allocate nothing. Dividing the split by n_layer_all
// therefore pushes every real tensor onto the FIRST device ...
const int n_layer_real   = std::min(n_layer_all, n_layer_phys()) + 1;
const int i_gpu_start    = std::max(n_layer_all + 1 - n_gpu_layers, 0);
const int act_gpu_layers = devices.empty() ? 0 : std::min(n_gpu_layers, n_layer_all + 1);
```

So: physical weights (§per-file: 24 blocks, all with `ffn_*_exps`) vs virtual execution slots (`n_layer_all` = physical + repeats). `-ngl` counts **virtual** slots while VRAM scales with **physical** weights. Any cache or placement feature has to respect this split, which is precisely the problem upstream hit.

## 2. What upstream does instead (and what it costs)

### 2.1 The scheduler features our fork lacks

Diffing master's `ggml/src/ggml-backend.cpp` (3074 lines) against ours (2506):

| upstream feature | where | fork |
|---|---|---|
| `callback_copy` hook for host weights | master:2203 (inside `ggml_backend_sched_copy_input`) | absent |
| `ggml_backend_sched_is_host_weight()` helper | master:2153 | inlined at 1686-1690 |
| **input prefetch** (`prefetch_split`, `n_prefetched`, `prefetch_events`) | master:1267-1270, 2167, 2277 | **absent** |
| **`fast_async_host_input`** (per-backend capability + `set_tensor_async`) | master:1278, 2178, 2437 | **absent** |
| used-expert range copy | — | ours only (:1690-1778) |

The two bolded items are independent of the MoE cache and are the cheapest general win available:

- `prefetch_split` is **not** an H2D weight prefetch: it issues `ggml_backend_tensor_get_async` (master:2265) to pull the **results of earlier splits back to host** into the next split's host-side copy, before the next split runs, and records an event so the consumer waits on that copy instead of stalling the whole backend. Its guards are `USAGE_COMPUTE` (only compute results, never weights), "not written by this split", and a host-buffer destination (master:2240-2280). So its payoff is **cross-backend ping-pong** (a GPU split followed by a CPU split), which is exactly the shape of a partially offloaded model — including our expert-on-host MoE case, where the same ubatch alternates GPU and CPU expert ops.
- `fast_async_host_input` lets a backend declare that `set_tensor_async` from host memory is genuinely async, and then the copy is issued without a synchronise first.

Our Stage-0 arithmetic assumed a **serialised** copy (compute + copy added); overlap is exactly what makes that estimate pessimistic. This is ~150-250 lines of scheduler work against code we already carry, with no new subsystem, no CUDA kernels, and no change to graph construction — unlike the cache, which touches `llm_graph_context::build_moe_ffn` (339-line delta).

### 2.2 The MoE cache's real design constraints (PR #29887, merged 2026-10-07)

Straight from the merged PR body:

> Port of the [qvac-fabric](https://github.com/tetherto/qvac-fabric-llm.cpp) MoE cache. `MUL_MAT_ID` ops on host experts run on the GPU with an LRU cache of experts, only the misses are uploaded. **Small batches only (<= 32 tokens), large batches use the regular offload path.** Layers with different expert layouts get separate banks.
>
> Enable with `--moe-cache-mib N`. In experiments it was found **10% of the total expert size is good.**

Measured on Qwen3.8-Flash-Next Q4_0 (93.7 GiB total, **65.4 GiB of experts**), SPEED-Bench `qualitative`, `--osl 512`, `-fa on -c 32768 -b 2048 -ub 2048 -t 16`, EPYC 7742 (16 cores), PCIe 4.0 x16:

| GPU | config | experts in VRAM (layers + cache) | tg t/s | speed-up | hit rate |
|---|---|---|---:|---:|---:|
| RTX 4090 | master `--fit` | 16.5 + 0.0 GB | 25.0 | 1.00× | — |
| RTX 4090 | `--fit --moe-cache-mib 6544` | 10.4 + 6.4 GB | 39.4 | 1.57× | 72% |
| RTX 4090 | `-cmoe --moe-cache-mib 11000` | 0.0 + 10.7 GB | 40.7 | 1.62× | 77% |
| RTX 5090 | master `--fit` | 24.5 + 0.0 GB | 30.8 | 1.00× | — |
| RTX 5090 | `--fit --moe-cache-mib 6544` | 17.9 + 6.4 GB | 54.5 | 1.77× | 77% |
| RTX 5090 | `-cmoe --moe-cache-mib 19000` | 0.0 + 18.6 GB | 67.8 | 2.20× | 89% |

Three facts that matter for us and were not in the earlier assessment:

1. **`--fit` counts the cache.** Upstream's parameter fitter trades whole expert layers for cache bytes — that is a `common/fit.cpp` integration we would also need, otherwise the cache competes with KV for VRAM instead of cooperating.
2. **Hit rate 72-89% at ~10% of expert size** — so the analytic Stage-0 estimate (55-75%) was conservative; the useful range is 0.72-0.89.
3. **It is a small-batch device.** Upstream routes batches >32 tokens through the ordinary offload path. Our workload is single-user decode at `ub=32` — i.e. precisely inside the window, and our 204800-token prefills (ub 32) would also qualify per ubatch.

Applied to Inkling (experts 4.90 GiB → 0.5 GiB cache at the 10% heuristic, 24 host layers): miss 0.25 ⇒ ≈78 MiB/token ⇒ ≈6.5 ms ⇒ ~−10% decode while freeing ~4.4 GiB. That is inside the region where the trading makes sense, but see §3.

### 2.3 Looped layers ⇒ duplicated cache banks, and the fix is still open

PR **#33130** (`open`, verified today): *"Looped MoE architectures can expose multiple virtual layers backed by the same physical expert weight tensors. Treating each virtual layer as an independent cache owner can duplicate cache state for the same physical experts."* The patch canonicalises aliases onto a `phys_il` and shares slot maps.

`inkling2_loop` is exactly such an architecture (§1.3). So if we ported the cache today, without #33130 the 24 physical blocks × repeated core passes would each get their own banks — the cache would be several times larger and less effective than intended. **#33130 is a prerequisite for this arch, not a nice-to-have.**

## 3. Correction to the Stage-0 report

The Stage-0 note claimed "`-ngl` is inert for `inkling2_loop`". That claim is **not supported** and should be read as retracted:

- The evidence was `VITRIOL_SUP` lines, which are `supports_op` **probes**, not placement records (§1.1).
- The decisive log lines (`load_tensors: offloaded N/M layers to GPU`, `llama-model.cpp:2119-2136`) are **absent** from all five capture files, and the logs are only 91 lines — so the captures never contained placement information at all.
- The VRAM readings (9.17/9.17/9.41/9.33/9.44 GiB across five different configurations) are mutually consistent with a single confound — a previous instance still holding VRAM when the next measurement was taken — not with five different placements.

What survives: the *source-level* facts of §1 and §2. What does not: any numeric claim about placement, and the "2.5× from `-ncmoe`" attribution. A clean re-measurement recipe is in §5.

## 4. The paper: arXiv:2609.37693

**"FP64 Is All You Want, INT8 Is All You Need, FP4/6/8 Is All You Have"** — Pratyai Mazumder, Alexandru Calotoiu, Torsten Hoefler (ETH Zurich), submitted 29 Sep 2026, 12 pp., preliminary; extended version with proofs promised. cs.DC. https://arxiv.org/abs/2609.37693

### 4.1 What it does

Ozaki scheme II emulates FP64 matrix products with low-precision GEMMs: scale FP64 operands to integers (< 2⁵³, products < K·2¹⁰⁶), reduce modulo **pairwise-coprime** moduli, run one low-precision GEMM per modulus (or 3-4 GEMM "limbs" per modulus for FP8/FP4), then reconstruct with CRT once the modulus product exceeds the operand range. Products of the truncated integers are exact; total error is bounded by the single truncation at conversion.

The contribution is a **combinatorial program** over (choice of moduli × per-modulus GEMM forms) minimising the GEMM count subject to the CRT window and accumulator-exactness caps, plus lower bounds that certify minimality. Results: first FP6 schemes; FP8 (E4M3/E2M3) at **30 GEMMs** vs 42 previously; FP4 (E2M1) at **59**, certified least for moduli ≤ 474; INT8 at **16**, certified minimal. Up to **83× vs native FP64** (FP4 config on a B300).

### 4.2 Hardware it needs

B200 (sm_100), B300 (sm_103), RTX PRO 6000 (sm_120); driver 580.95.0, CUDA 13.4.1, cuBLAS 13.8.0.4; GEMMs via cuBLASLt (E4M3/E2M1) and CUTLASS 4.7.0. **No code release announced.**

### 4.3 Verdict for VITRIOL: no, not on this hardware

- Our cards are **sm_86 (RTX 3060) and sm_61 (1070 Ti)**. Blackwell-only formats (FP4/FP6/FP8 block-scaled MMA) do not exist there; sm_61 has no tensor cores at all. The headline schemes are simply unreachable.
- The INT8 path is theoretically reachable on sm_86. But VITRIOL's inference is **bandwidth-bound**, not FP64-bound: nothing in the token path multiplies in FP64, so there is nothing to accelerate.
- Where FP64 *is* used in this repo's workflow is **verification and calibration** — reference matmuls in `test-backend-ops`, imatrix/importance computation, KLD and perplexity certificates. INT8-emulated FP64 could make those cheaper on sm_86. That is a tooling win, worth noting, not an engine feature.
- The strongest reason to keep the paper on file: it is the state of the art for *exact-ish* math on low precision, which is the direction any "start from an exact reference and measure quantisation damage" methodology wants. But adopting it now would buy nothing measurable here.

## 5. Improvement catalogue, ranked by value ÷ effort

| # | change | effort | risk | why it matters |
|---|---|---|---|---|
| **A** | Remove/gate the `VITRIOL_SUP` probe (`ggml-cuda.cu:6229`) | XS (30 min) | none | dead debug code in the per-ubatch graph-build path; unbounded stderr; already cost one misleading investigation |
| **B** | Port scheduler **prefetch_split + fast_async_host_input** from master (`ggml-backend.cpp`) | S-M (~1-2 d) | low | overlaps PCIe with compute for *any* host-resident weights; no new subsystem; makes the Stage-0 serialised arithmetic pessimistic |
| **C** | Make expert host placement explicit: document that `-cmoe`/`-ncmoe` is the **switch** for the sparse path (§1.2), and have the launcher set it when a MoE model does not fit | S (2-4 h) | low | today a user with an oversize MoE gets whole-tensor copies and no explanation |
| **D** | Port `llama_moe_cache` + `--fit` cache accounting | L (1-2 wk) | high (`build_moe_ffn` 339-line delta) | only pays when a model exceeds VRAM; needs #33130 for looped archs |
| **E** | Ozaki / INT8-emulated FP64 for imatrix + KLD tooling | M | low, but **zero** benefit on sm_86 today | track for a Blackwell upgrade |

Recommended order: **A → C → B**, and only then decide on **D** (with #33130 merged and a model that actually needs it). A and C are also exactly what a clean re-measurement needs.

## 6. Open questions this research could not close

1. Whether `-ngl` works as documented for `inkling2_loop` — needs the measurement in the recipe below, not more code reading. The `i_gpu_start`/`act_gpu_layers` code reads correctly, so if it is inert, the cause is upstream of `load_tensors` (flag parse, `--fit`, or `n_layer_all` semantics).
2. Whether the sparse expert path is ever *slower* than whole-tensor copies on PCIe 3.0 x16 — the coalescing logic reads the ids tensor back to the host and synchronises, which costs ~1-2 ms per ubatch at our scale; that can exceed the saved bytes for small ubatch. Worth measuring before recommending C widely.
3. Actual hit rate on Inkling (upstream's 72-89% was on a 65 GiB expert set; ours is 4.9 GiB with 128 experts/layer — routing skew may differ).

### Clean re-measurement recipe

Per configuration, explicitly, one process at a time:

```sh
CUDA_VISIBLE_DEVICES=0 vitriol-server -m <model> -ngl N -c 2048 -lv 5 ... &
# attribute VRAM to the PID, not the card:
nvidia-smi --query-compute-apps=pid,used_memory --format=csv --id=0
grep -E "offloaded .*layers to GPU|assigned to device" <log>   # needs -lv 5 (DEBUG)
```

- `-lv 5` is mandatory: layer assignment is `LLAMA_LOG_DEBUG` (`llama-model.cpp:1749`), and the summary line at `:2136` only appears if the loader actually reaches it — its absence is itself a signal to check the log capture.
- Measure VRAM by **PID**, and assert the previous PID is gone (`pgrep`) before the next run.

## 7. Sources

Local: `engine/ggml/src/ggml-cuda/ggml-cuda.cu:6229-6249` · `engine/ggml/src/ggml-backend.cpp:1686-1778` · `engine/src/llama-model.cpp:1728-1748, 2119-2136, 2396-2398` · `engine/src/models/models.h:2152-2167` · `engine/common/arg.cpp:2790-2803` (via earlier plan citation) · `docs/engine-settings.md` (E-model.n_cpu_moe) · `.opencode/plans/moe-cache-stage0-2026-12-05.md` · `.opencode/plans/inkling-2-mini-dual-gpu-bringup-2026-11-22.md` (O1b probe origin)

Upstream (fetched today): `ggml/src/ggml-backend.cpp` master — `callback_copy` :2203, `is_host_weight` :2153, `prefetch_split` :1267/:2277, `fast_async_host_input` :1278/:2437, no used-expert logic · PR #29887 <https://github.com/ggml-org/llama.cpp/pull/29887> (merged 2026-10-07) · PR #33130 <https://github.com/ggml-org/llama.cpp/pull/33130> (open) · `src/llama-moe-cache.{h,cpp}` master (79 + 1101 lines) · `llama-graph.cpp` master `build_moe_ffn` 418 lines vs fork 369, 339 changed.

Paper: arXiv:2609.37693 <https://arxiv.org/abs/2609.37693> · qvac-fabric <https://github.com/tetherto/qvac-fabric-llm.cpp>
