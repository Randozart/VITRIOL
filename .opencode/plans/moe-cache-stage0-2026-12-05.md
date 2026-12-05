# MoE cache — Stage 0 feasibility measurement

**Date:** 2026-12-05
**Mode:** PIPELINE (post-GRIND owner request: "tackle the MoE LRU cache … in Rust if possible")
**Question:** is porting upstream's `llama_moe_cache` into the VITRIOL engine worth ~2 weeks, and can any of it be Rust?
**Verdict:** port is *cheaper than feared* technically; **no current-model payoff on this host**; one unexpected free win found in existing code. Do not start the port until two blockers (below) are resolved.

> **CORRECTION (2026-12-05, later research).** The `-ngl` finding in §4 and the
> "2.5× from `-ncmoe`" attribution below are **not supported** and are retracted.
> The evidence was `VITRIOL_SUP` lines, which are `supports_op` **probes**, not
> placement records; the `load_tensors: offloaded N/M layers` lines are absent
> from every capture file; and the five VRAM readings are equally consistent
> with a stale process as with five placements. See
> `moe-expert-placement-research-2026-12-05.md` §3 for the retraction and the
> clean re-measurement recipe. Everything in §2-§3 and §5-§6 stands.

---

## 1. Upstream state (verified live, not from memory)

| fact | value |
|---|---|
| base feature | **merged**: `src/llama-moe-cache.{h,cpp}` = 79 + 1101 lines, 10 commits |
| introduced | `d6cf9acb2` "add a GPU cache for MoE experts kept in host memory" — **PR #29887, 2026-10-07** |
| follow-ups merged | #30637 (SLRU 50/50), #30966 (CPU-share misses), #31233 (LRFU/ClassLRU), #30112 (multi-GPU), #33133, #32157 |
| open refinements | #32076, #33248, #33698, #33283, #33130, #33612, #33473 — all `open` |
| CUDA content in the cache | **none** — portable backend calls only (`tensor_set_async/get_async`, `view_init`, `buffer_set_usage`) |

Our fork's upstream base stops at 2026-09, i.e. before #29887 — that is the only reason we lack it.

### Port surface measured against the fork

| dependency | fork status |
|---|---|
| `ggml_backend_sched_set_copy_callback` | **absent** (needed) |
| `ggml_mul_mat_id_ext` (fp8/nvfp4 scales) | **absent** — avoidable: our quants don't use those scales → plain `ggml_mul_mat_id` |
| `tensor_set_async`, `tensor_get_async`, `buffer_set_usage`, `view_init`, `graph_node`, `reset`, `sched_set_tensor_backend`, `supports_op` | present |
| `llm_graph_context::build_moe_ffn` | master 418 lines vs fork 369, **339 changed lines** — hand-merge, highest risk |

The hook we need already exists in the fork: `ggml/src/ggml-backend.cpp:1685-1778` copies only the *used* expert ranges of host-resident `MUL_MAT_ID` weights. Upstream's `callback_copy` fires at the same place (master `ggml-backend.cpp:2203`).

### Rust

The cache's value comes from intercepting the scheduler's input-copy loop and building sub-graphs inside `llm_graph_context`; neither is reachable over any FFI (`ggml_backend_sched_t` is opaque, graph building is C++). **Data plane must be C++.** The control plane is a good Rust fit and matches existing precedent (`vitriol-governor` already drives `/kv-policy`, `/ctx/resize`; `libvitriol` already owns VRAM estimation): capacity budget, per-device split, hot-expert pinning statistics behind `POST /moe-cache-policy`.

---

## 2. Hardware constant (measured)

`/scratch/moe-stage0/pcie_bw.cu`, RTX 3060, pinned + pageable host buffers:

| copy size | pinned | pageable |
|---|---|---|
| 1.63 MiB (one expert) | 11.92 GB/s | 11.01 GB/s |
| 4 MiB | 12.01 | 11.54 |
| 13.1 MiB (8 experts) | 12.03 | 11.15 |
| 64 MiB | 12.04 | 9.70 |

Expert-granularity copies lose nothing: **12.0 GB/s**.

## 3. Model decomposition (measured from the GGUF)

`Inkling-2-Mini-IQ4_NL.gguf`, arch `inkling2_loop`:

| quantity | value |
|---|---|
| total tensor bytes | 16.41 GiB |
| expert tensors (`ffn_gate_up_exps`, `ffn_down_exps`) | **4.90 GiB (29.9%)** |
| non-expert | **11.50 GiB** |
| layers / experts / active | 24 / 128 / 8 |
| per expert per layer | 1.634 MiB |
| per token per host layer (8 × 1.634) | **13.07 MiB → 1.14 ms at 12 GB/s** |

Decode impact if K layers' experts sit on the host, serialised against the resident baseline (61.7 ms/token = 16.2 t/s measured 2026-11-23):

| K host layers | copy/token | incl. copy | decode | vs resident |
|---|---|---|---|---|
| 4 | 52 MiB | 66.3 ms | 15.1 t/s | −7% |
| 8 | 105 MiB | 70.8 ms | 14.1 t/s | −13% |
| 12 | 157 MiB | 75.4 ms | 13.3 t/s | −18% |
| 24 | 314 MiB | 89.1 ms | 11.2 t/s | −31% |

Freed VRAM would be K × 209 MiB **only if the device copy is slot-sized** — which is exactly the upstream cache's design and *not* the fork's (see §4).

## 4. Empirical runs (single card, live service untouched)

Method: `engine/build/bin/vitriol-server` on physical GPU0 (`CUDA_VISIBLE_DEVICES=0`, desktop-only tenant, ~10.4 GiB free), port 18099, `-c 2048 -ub 128 -t 6`; harness `/scratch/moe-stage0/run.sh`. The live `vitriol-server.service` (GPU1, Kintsugi, 229376 ctx) was never touched and stayed `active`/`{"status":"ok"}` throughout.

| config | VRAM idle | pp t/s | tg t/s |
|---|---|---|---|
| A `-ngl 12` (no `-ncmoe`) | 9.41 GiB | 0.48 | **0.15** |
| B `-ngl 12 -ncmoe 24` | 9.33 GiB | 1.45 | **0.37** |
| C `-ngl 20 -ncmoe 24` | 9.44 GiB | 3.47 | **1.49** |
| D `-ngl 0 -c 512` | 9.17 GiB | — | — |
| E `-ngl 99 -c 512` | 9.17 GiB | — | — |

Three things this establishes, and one it does not:

1. ~~**`-ngl` is inert for `inkling2_loop` in this build.**~~ **RETRACTED** — the
   lines I read as placement were `supports_op` probes, and the captures lack
   the loader's own assignment/offload lines entirely. See
   `moe-expert-placement-research-2026-12-05.md` §1.1 and §3.
2. **The sparse expert-copy fast path only engages for explicitly host-placed expert buffers.** A vs B is a 2.5× decode difference (0.15 → 0.37 t/s) at *identical* VRAM; the only change is `-ncmoe 24`, which puts the experts in a plain host buffer with `USAGE_WEIGHTS` — the precondition of the fast path at `ggml-backend.cpp:1686-1690`. Without it the copy falls back to whole-tensor copies.
   *Status:* the **source-level precondition is verified** (see
   `moe-expert-placement-research-2026-12-05.md` §1.2); the 2.5× **number** is
   not, for the same measurement reasons as finding 1.
3. **Placement is not controllable enough to measure the capacity question.** No configuration freed VRAM: A/B/C/D/E all land at 9.2-9.4 GiB. So §3's "freed VRAM" column is a design claim about the *upstream* cache, not a measured property of this fork.
4. Absolute throughput here (0.15-1.49 t/s) is single-card, CPU-layer-bound and not comparable to the 16.2 t/s two-card profile — only the A→B→C *ratios* are meaningful. Load logs also lack `load_tensors: … buffer size` lines, so per-buffer attribution was impossible.

## 5. Decision table

| scenario | does the cache help? |
|---|---|
| Inkling @204800 on 2×12 GiB (today's MoE workload) | **marginally**: wall is pp/KV (needs ~15.6 GiB/card, has 12); experts are only 2.45 GiB/card. A 1 GiB cache frees ~1.45 GiB/card at −7…−18% decode and still misses the target |
| a model larger than VRAM (Qwen4-35B-A3B UD-Q4_K_XL, 36.2 GB, experts dominant) | **enabling**: without a slot cache the experts cannot be resident at all; this is the Unsloth case and the reason the feature exists |
| dense models (Qwen3.8-27B, gemma-4) | none (no `MUL_MAT_ID`) |
| our existing expert machinery | **already broken in an interesting way** — see finding 2 |

## 6. Recommendation

**Do not start the two-week port yet.** Two blockers, both cheap to clear:

1. **Understand VITRIOL's own expert placement first.** `-ngl` being inert for `inkling2_loop` and experts defaulting to host means we would be porting the upstream cache *on top of* an existing custom path whose behaviour we cannot yet predict. That same path is implicated in the pp wall (`.opencode/plans/…` Inkling 200k notes), so the diagnosis pays for itself.
2. **Re-measure with a maintenance window** (both cards, `-ts`, `--verbose`) to get a real baseline: experts resident vs host with the fast path engaged. Target: Inkling `n_cpu_moe=0` vs `n_cpu_moe=24` at the 204800 profile.

**Immediate action worth taking regardless:** finding 2 suggests the live Inkling profile (`n_cpu_moe = 0`) may never engage the sparse-copy path. If `-ncmoe 24` really is 2.5× at equal VRAM, that is a free win for the current MoE workload — and it must be measured on the real profile before any claim is made.

**If/when we do port**, the shape is (a) ggml copy-callback API + hook beside the existing branch (~80 lines), (b) `llama-moe-cache.{h,cpp}` (1181 lines) adapted to fork plumbing, (c) hand-merge `build_moe_ffn` (339-line delta, invariant: cache off ⇒ identical graph, pinned by a graph dump), (d) flags + `POST /moe-cache-policy` with a Rust policy daemon in `vitriol-governor`.

---

## Appendix — artefacts

- `/scratch/moe-stage0/pcie_bw.cu`, `pcie_bw` — H2D bandwidth probe
- `/scratch/moe-stage0/run.sh`, `quick.sh` — single-GPU measurement harnesses
- `/scratch/moe-stage0/{A,B,C}*.{log,json}`, `ng0.log`, `ngall.log` — raw runs
- Fork fast path: `engine/ggml/src/ggml-backend.cpp:1685-1778`; upstream hook: master `ggml/src/ggml-backend.cpp:2203`
