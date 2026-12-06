# Plan: one engine — `vitriol-server` serves the Kintsugi lane too (full scope)

**Date:** 2026-12-05
**Mode:** PIPELINE (owner: "Full scope. Kintsugi should still load and work. Shall we?")
**Research:** `one-engine-unification-research-2026-12-05.md` (inventory §2-§3, feature state §4, measurements §13)
**Standing requirement (owner):** the Kintsugi-27B lane must keep loading and working on our engine at every stage. It is I1 below.

---

## 1. Baseline (measured 2026-12-05, §13 of the research note)

Our engine on `Kintsugi-27B-12G.gguf` (`arch qwen35`, 9.8 GiB, Q8_0 head, dense):

| run | tg t/s |
|---|---:|
| ours, no speculation | 13.35 |
| ours + `--spec-type draft-mtp --spec-draft-n-max 3` | **31.89** |
| reference engine, no draft | 14.1–14.55 |
| reference engine + DFlash2 drafter | 37.7 @4k |

Also measured: `LLAMA_HEAD2=512` changes nothing and logs nothing — the port is **inert**.

## 2. Stages

| stage | goal | exit gate |
|---|---|---|
| **S0** | *DONE* — HEAD2 engagement proven (no bug existed; it was already working) | log line + VRAM 9016->8414 MiB + decode 13.35->13.79; pinned by `head2_engaged` |
| **S1** | *DONE* — flag parity: `--kv-vram-cells`, `--spec-lookup-n-max` (both real), `--kq-mask-packed`, `--spec-draft-window`, `--spec-draft-n-max-tail` (accepted, loud NOT-IMPLEMENTED warning) | their full 63-word live argv parses; tier flag drives the real tier — pinned by `argv_parity` + `kv_tier` |
| **S2** | *DONE (verified)* — GDN raw gates were already adopted in-tree (`qwen35.cpp:460-478` publishes, `delta-net-base.cpp:402-408/613-616` consume, per-layer CUDA device check); this stage proved engagement, parity and cost | `GDN gates: raw` in the log; golden corpus 8/8 both ways; A/B shows raw ON 13.68 vs OFF 13.63 t/s |
| **S3** | Replay rollback server half completed and verified | forced mid-draft rejection ⇒ next forward byte-identical to cold re-prefill |
| **S4** | Like-for-like draft measurement (ours MTP vs their DFlash2 on the same file) and close any real gap | same model, same drafter, same args, one table |
| **S5** | Flip the lane: `[server] launcher` → VITRIOL path, rollback profile saved | `/health`, decode A/B, needle@200k, endpoint checklist, 24 h soak |
| **S6** | Patch-series restructure: pinned base + ordered patches, no hand-edited vendored trees | a clean rebuild from patches reproduces the binary's `--version` and passes S0-S5 gates |

## 3. Invariants

Numbered properties that must hold at the end of **every** stage; each is tied to the check that pins it.

- **I1 — The Kintsugi lane keeps working.** `Kintsugi-27B-12G.gguf` loads on our engine and decodes at ≥ the S1 baseline (13.35 t/s no-draft, 31.89 t/s with MTP) at `c 8192, ub 128, ngl 99, fa on, q4_0/q4_0`, single card.
  *Pinned by:* `engine/tests/check-one-engine.sh::kintsugi_loads` (load + 64-token greedy decode, asserts t/s floor and a non-empty completion).
- **I2 — No regression on our own models.** Inkling-2-Mini (`inkling2_loop`) and a Qwen4-class file still load and register the same tensor counts.
  *Pinned by:* `check-one-engine.sh::our_archs` (load-only smoke for Inkling; `-ngl 0` CPU-only load when no card is free).
- **I3 — Inert by default.** With no new env var and no new flag, behaviour is byte-identical to today: same t/s within noise, same token ids for a fixed greedy prompt.
  *Pinned by:* `check-one-engine.sh::default_parity` (golden token ids recorded before the stage).
- **I4 — Every ported feature proves engagement.** A feature is "done" only when a log line or counter shows it active at runtime; compiling is not evidence.
  *Pinned by:* `check-one-engine.sh::engaged` (per-feature assertion: HEAD2 log line, `kvc=` in fingerprint, replay counter, raw-gate flag).
- **I5 — Their launcher drives our binary.** `scripts/serve-kintsugi.sh`'s argv, unmodified, is accepted by `vitriol-server`.
  *Pinned by:* `check-one-engine.sh::argv_parity` (parse-only run of the captured argv).
- **I6 — Our server features survive the flip.** `/kv-policy`, `/ctx/resize`, `/props`, `/slots`, `/metrics` all answer on the flipped lane.
  *Pinned by:* `check-one-engine.sh::endpoints` (HTTP status assertions).
- **I7 — Output correctness is not traded for speed.** After S2/S3, greedy output on a fixed corpus matches the pre-change baseline exactly (raw gates / replay are transformations, not approximations).
  *Pinned by:* `check-one-engine.sh::golden_corpus` (token-id equality over ≥ 8 prompts).
- **I8 — Rollback is one line.** `~/.vitriol/config` flip is reversible without a rebuild, and a saved profile exists.
  *Pinned by:* `check-one-engine.sh::rollback_profile` (profile file present, `launcher =` value restorable).
- **I9 — Provenance.** Every adopted file carries a `PROVENANCE:` header naming `kintsugi-engine 8f12baacf (MIT)`; `docs/ENGINE_PROVENANCE.md` records the port per stage.

## 4. Named tests

New: `engine/tests/check-one-engine.sh` with the checks above (`kintsugi_loads`, `our_archs`, `default_parity`, `engaged`, `argv_parity`, `endpoints`, `golden_corpus`, `rollback_profile`). Reuses `engine/tests/check-moe-placement.sh`, `ctest -R "backend-ops|chat|gguf|arg-parser|shard-loader"`.

## 5. Rollback

- Per stage: revert the commit(s); `LLAMA_*` env switches default off.
- S5: `[server] launcher = kintsugi-reference` restores the reference engine with the saved profile; both binaries stay installed.

## 6. Non-goals

- No rebase onto their tree (0/642 files identical; their tree lacks our archs and endpoints).
- No Mirai-S, WDDM, or Blackwell MMA work (not applicable to sm_86/sm_61).
- No MoE cache (separate plan, needs upstream PR #33130).

## 7. Execution log

(append per stage)

### S0 — 2026-12-05 — DONE (no code change; the bug did not exist)

- HEAD2 **engages**: `LLAMA_HEAD2=512` moves the exact Q8_0 head (1288.3 MiB) to system RAM and
  allocates a 682.0 MiB q4_0 stage-1 copy in VRAM; **VRAM 9016 -> 8414 MiB**; decode 13.35 -> 13.79
  t/s. Runtime evidence: `two-stage head: stage 1 q4_0 682.0 MiB in VRAM, exact q8_0 1288.3 MiB in
  system RAM, 512 candidates, tail correction on`.
- The earlier "inert" claim was mine and wrong twice: I grepped `head2` (the log says `two-stage
  head`) and I inferred from a missing line instead of a resource counter. **This tree suppresses
  INFO unless `-lv 5`**, so silence proves nothing.
- New harness `engine/tests/check-one-engine.sh`: `kintsugi_loads` (I1, floor 12 t/s),
  `head2_engaged` (I4, log + VRAM), `token_parity` (I3, identical greedy ids with and without the
  env var), `endpoints` (I6), `rollback_profile` (I8). All green on GPU0.
- I6 note recorded: the engine currently serving the live lane answers `/props|/slots|/metrics` but
  **404s `/kv-policy` and `/ctx/resize`** — the governor's rungs are dead there. S5's flip is what
  fixes it; the harness reports rather than fails while the reference engine is live.

### S1 — 2026-12-05 — DONE (launcher parity)

Their live argv (`ps -p 812`, 63 words) now parses **unchanged** on our binary. Five flags added in
`engine/common/arg.cpp`:

| flag | treatment | evidence |
|---|---|---|
| `--kv-vram-cells N` | **real**: bridges to the VMM tiered-KV feature we already had (`VITRIOL_KV_VRAM_CELLS`) | run at c 8192 with `--kv-vram-cells 4096` logs `layer 3: tiered KV: cells [0, 4096) VRAM, [4096, 8192) host` |
| `--spec-lookup-n-max N` | **real alias**: sets `speculative.ngram_mod.n_max` (max lookup draft tokens) | parses; maps to the same field `--spec-ngram-mod-n-max` drives |
| `--kq-mask-packed` | **accepted + loud warning**: no packed-mask kernel in this tree | `LOG_WRN("... not implemented in this engine; ignored")` |
| `--spec-draft-window N` | **accepted + loud warning**: draft-scheduling window not implemented | same |
| `--spec-draft-n-max-tail N` | **accepted + loud warning**: tail depth not implemented | same |

Deviation recorded: the three warned flags are *not* implemented, so I5 ("their launcher drives our
binary") holds but feature parity does not. **S1b** = implement `--kq-mask-packed` and the draft
window/tail semantics; they are kernel/scheduler work, not aliases, and are consequences of S4's
like-for-like measurement rather than prerequisites for it.

Harness: `check-one-engine.sh` gained `argv_parity` (captures the live argv from `/proc` and parses it)
and `kv_tier` (asserts the tier line). Both green.

### Session end state — 2026-12-05

- **S0 DONE**, **S1 DONE** (both committed: `1e3fdca`, `af7438c`). Baseline for the remaining stages:
  our engine on their model = **13.2-13.8 t/s** no-draft (floor 12 enforced by `kintsugi_loads`),
  **31.9 t/s** with the model's own MTP head, HEAD2 free of charge (−602 MiB VRAM, +0.4 t/s).
- Harness `engine/tests/check-one-engine.sh` green on GPU0 for I1, I3, I4 (head2 + tier), I5, I6, I8.
  `/kv-policy` and `/ctx/resize` are reported, not failed, while the reference engine serves the lane.
- Gates: full engine build clean, `ctest` subset 4/4, live `vitriol-server.service` untouched.

### Why grinding stops here (not a checkpoint — a safety rule)

S2 is the next stage and it is **not** blocked by missing information: it is blocked by the plan's own
rule that a hot-path port lands whole or not at all. Adopting their `delta-net-base.cpp` (606 lines
here vs 688 there, **1,294 diff lines**) plus `qwen35.cpp` wholesale means resolving their
`llama-graph.h` members, their `ggml.h` op signature and their model-class fields in one pass, and
verifying output parity in the same session — the previous attempt produced `///////` garbage because
it was spot-patched instead of adopted.

Entry criteria for S2 (all must be in place before the first edit):
1. an op-level raw-gate test that compares raw vs activated-gate GDN output on a fixed input, runnable
   without a full model;
2. the two files copied in as whole units (not patches), behind a compile-time switch that falls back
   to the activated path;
3. a golden-corpus baseline captured from the current binary (I7) *before* the change.

S3 (replay server half) needs a forced-rejection rig; S5 (the flip) needs a maintenance window on
GPU1. Both are multi-hour units of the same kind.

### S2 — 2026-12-05 — DONE (verified; no adoption needed)

The stage was scoped as "adopt `delta-net-base.cpp` + `qwen35.cpp` whole". That work is **already in
the tree**, guarded exactly as the plan demanded:

- `src/models/qwen35.cpp:460-478` publishes `gdn_raw_beta/alpha/dt_bias/a` only when the layer is on a
  GPU, `ssm_dt`/`ssm_a` are F32, and `GGML_GDN_RAW_GATES_DISABLE` is unset; otherwise it publishes nulls.
- `src/models/delta-net-base.cpp:402-408` and `:613-616` consume with
  `raw = gdn_raw_beta && gdn_raw_alpha && gdn_raw_dt_bias && gdn_raw_a`, then call
  `ggml_gated_delta_net_set_raw_gates`. The replay site (`:559-569`) asserts raw.
- So the prior `///////` failure (gdn-port-plan §8) has been fixed; what was missing was **proof**.

Proof added this stage:

| check | result |
|---|---|
| engagement (new `gdn_raw` harness check) | `GDN gates: raw (activations folded into the kernel) (layer 0, dt=f32, a=f32, dev=CUDA0)` |
| correctness vs golden corpus (I7) | raw ON **8/8**, raw OFF **8/8** — identical output both ways |
| cost on this host | raw ON **13.68 t/s** vs OFF **13.63 t/s** (median of 8 prompts, c 8192 ub 128) |

Honest read: the raw-gate path is **numerically equivalent and cost-neutral here**. Their claim
("~260 elementwise kernels removed per token") is structurally true, but at ub 128 on one 3060 those
kernels were already hidden behind the memory-bound matmuls. It is kept on because it is the
prerequisite for the replay path (S3), not because it buys decode.

Code touched: one `LLAMA_LOG_INFO`/`std::call_once` block in `qwen35.cpp` so the chosen path is
observable (I4) — no behavioural change.

Prerequisite delivered: `engine/tests/golden/kintsugi-corpus.json` + `capture-golden.sh` +
`golden_corpus` check (I7), plus the `.gitignore` exception so the fixture is tracked.

### S3 — 2026-12-05 — DIAGNOSED, not fixed (findings + exact scope)

**The finding: greedy MTP speculation changes the answer on 1 of 8 prompts.** This is the first real
divergence between our engine and exact greedy decoding, and it is reproducible.

Method: replay the golden corpus (I7) with `--spec-type draft-mtp`.

| run | prompts matching no-spec baseline | tg |
|---|---:|---:|
| `--spec-draft-n-max 3` | **7/8** | ~29.6 t/s |
| `--spec-draft-n-max 1` | 7/8 (same prompt) | — |
| `--spec-draft-n-max 3 --spec-draft-p-split 0` | 7/8 (same prompt) | 34.6 t/s |
| `--spec-draft-n-max 3` + `GGML_CUDA_BATCH_INVARIANT=1` | 7/8 (same prompt) | — |

Drifting prompt and shape of the drift:

```
prompt:   "Write a Python function that returns the sum of two numbers."
baseline: ...return a + b\n```\n\n**Usage ex...
with MTP: ...return a + b\n```\n\n**Example ...
```

Both continuations are coherent and share a long prefix; they diverge at one position and then each
stays fluent. That is the signature of **one wrongly accepted draft token**, not of state corruption.

**Why `GGML_CUDA_BATCH_INVARIANT=1` does not fix it:** our tree has the helper
(`ggml/src/ggml-cuda/common.cuh:192`) but honours it in **2 places** (`gated_delta_net.cu` tail sizing,
`escha-moe.cu`); the reference tree honours it in **19**. With coverage that thin, a token verified
inside a 2-4 row batch can still see different logits than the same token decoded alone, so a
near-tie at the verify position flips argmax and a wrong draft is accepted.

**So S3's real work is batch-invariant kernel selection across the matmul paths** (mmq/mmvq/gemm
split and config decisions), not replay plumbing: the replay op and its graph wiring are already
present (`gated_delta_net.cu:46,563`, `delta-net-base.cpp:559-569`) and `llama-memory-recurrent`
carries the pending plane with `get_replay()` (`:120-123`, `:185-192`).

Scope for S3 (next session, kernel work):
1. inventory diff of the 19 batch-invariant sites vs our 2, per kernel family;
2. port the selection logic (`GGML_CUDA_BATCH_INVARIANT_MAX_ROWS` = 48 is already defined in our tree);
3. test: the same token decoded alone vs verified in a speculative batch must produce identical
   logits — pin with the golden corpus at `--spec-draft-n-max 3` requiring **8/8**;
4. only then measure the spec speedup with the drift gone.

Until (3) passes, treat MTP speculation on this engine as *faster but not exact*: correct answers
still appear, but a greedy run is not reproducible against a no-draft run. That is a truthfulness
issue worth stating plainly, and it is why no default config was changed here.

### S3 — 2026-12-05 (continued) — ROOT CAUSE FOUND: q4_0 V-cache in flash attention

Bisected with a single-prompt reproducer (the drifting prompt reproduces deterministically in ~2 min,
so configs are cheap to compare). **Every row is compared within its own config** — spec vs no-spec,
same flags — because the golden corpus is config-specific.

| config | spec vs no-spec |
|---|---|
| **q4_0 K/V, fa on, ub 128** (baseline) | **DRIFT** (7/8) |
| q4_0 K/V, ub 4 | DRIFT |
| q4_0 K/V, `--spec-draft-n-max 1` (2 rows) | DRIFT |
| q4_0 K/V, `--spec-draft-p-split 0` | DRIFT |
| q4_0 K/V, `GGML_CUDA_BATCH_INVARIANT=1` | DRIFT |
| **f16 K/V, fa on** | **identical** |
| f16 K/V, fa off | identical |
| **q8_0 K/V, fa on, full 8-prompt corpus** | **8/8 identical** |
| reference engine, q4_0 K/V, n_max 1 and 3 | 8/8 identical |

So the drift is **not** mat-vec, not draft depth, not sampling and not merely "batch invariance missing
everywhere": it is specific to the **q4_0-family V-cache path inside flash attention**, whose
per-column dequant/tiling changes with the query-batch width. The reference engine handles this by
padding query rows into fixed groups of 8 under `GGML_CUDA_BATCH_INVARIANT`
(`fattn.cu:21,521,1568-1571`; `fattn-common.cuh:1364,1376,1426,1434`) — a geometry change this fork
has not ported, which is why flipping our (2-site) batch-invariant flag changes nothing.

**What landed:** an engine warning (`common/common.cpp`, at model load) whenever speculative decoding
is combined with a q4_0-family V cache, stating that greedy output is not bit-exact and naming
`-ctv f16`/`q8_0` as the exact alternatives. It fires only in that combination — verified silent for
`-ctv q8_0 --spec-type draft-mtp` and for `-ctv q4_0` without speculation. Harness check
`spec_exactness` pins both directions.

**Exact configuration, measured:** `-ctv q8_0 --spec-type draft-mtp --spec-draft-n-max 3` reproduces
the no-draft baseline **8/8** at ~27.9 t/s (vs 13.4 no-draft). That is the configuration to use until
the FA geometry is ported.

**Remaining S3 work (unchanged in kind, now precisely targeted):** port the query-group padding so the
q4_0 V path is batch-invariant; then the warning can be narrowed to nothing. Test: 8/8 with
`-ctv q4_0 --spec-draft-n-max 3`.

#### S3 follow-up experiment (negative result, knob reverted)

Hypothesis: our VITRIOL dispatch rule sends quantized-KV batches of <= 4 rows to the VEC kernel
(`fattn.cu:628-635`, `VITRIOL_QUANT_KV_VEC_MAX_ROWS = 4`) and the MMA path above 4 rows, so the kernel
choice itself might be the row-dependence. Tested by making the cutoff tunable
(`VITRIOL_KV_VEC_MAX_ROWS`) and running verify batches on the MMA path instead:

| run | tg | spec vs no-spec (same config) |
|---|---:|---|
| cutoff 4 (default), spec | 28.50 t/s | 7/8 |
| cutoff 1 (MMA verify), spec | 28.19 t/s | **7/8** |
| cutoff 4 vs cutoff 1, no-spec | 13.48 / 13.31 t/s | 8/8 (knob does not touch decode) |

**Both quantized-KV paths are row-dependent**, and the knob changes neither exactness nor speed, so it
was reverted rather than left in the tree. This matches the reference implementation, which fixes the
problem for *both* families by padding query rows into fixed groups of 8
(`fattn.cu:21` sets `n_q = 8` when `Q->ne[1] <= 8`; `:521`; `:1568-1571` group 9..48 queries into
groups of 8; `fattn-common.cuh:1364,1376,1426,1434` adjust launch geometry).

**Therefore S3's remaining work is exactly one thing:** pad/group the query rows for quantized-V
attention so a 1-row decode and a 2-4 row verify run identical arithmetic. Gate unchanged: 8/8 with
`-ctv q4_0 --spec-draft-n-max 3`, and the current warning then narrows to nothing.

#### S3 attempt log — 2026-12-05 (four hypotheses, one instrument, three refutations)

Added `VITRIOL_FATTN_TRACE=1` to `ggml/src/ggml-cuda/fattn.cu`: one env-gated WARN line per distinct
(kernel, rows, KV heads, KV length, K/V type, mask) so the geometry chosen for a 1-row decode can be
compared with a verify batch. Inert unless the env var is set. **This is the durable output of the
session** — it turned a guess into a measurement:

```
no speculation : FATTN kernel=100 rows=1 nkv=8192 K=q4_0 V=q4_0     (decode)
with MTP n=3   : FATTN kernel=400 rows=2 nkv=256  K=q4_0 V=q4_0     (verify)
                 FATTN kernel=400 rows=4 nkv=256  K=q4_0 V=q4_0
enum: 100 = VEC, 200 = TILE, 400 = MMA_F16
```

So a token decoded alone runs the **VEC** kernel and the same token verified in a speculative batch
runs **MMA_F16**. That is the difference the drift comes from.

| hypothesis | test | result |
|---|---|---|
| parallel-block sizing (their `fattn-common.cuh:1426-1450`) | ported, 4-arm run with `GGML_CUDA_BATCH_INVARIANT=1` | **refuted**: spec still 7/8; inert for decode (8/8) — reverted |
| VEC column pinning (`cols_per_block=1` for all rows) | ported | **refuted** on its own — reverted |
| VEC-vs-MMA dispatch (their `fattn.cu:519-523`: force VEC for ≤8 rows) | ported; trace confirms `kernel=100` for rows 1/2/4/8 | **dispatch fixed, drift remains** — reverted, because it changed decode output (BI 7/8 vs non-BI) without fixing spec |
| the drift is inside the attention kernel's own math | — | **still open**: with the dispatch unified the output still drifts, so the remaining difference is `launch_fattn` geometry (nbatch_fa / nthreads / ntiles) for multi-row batches, or the q4_0 dequant path |

Next step (precise): extend the trace to print `nbatch_fa`, `nthreads`, `ntiles_x`, `ntiles_KV`,
`parallel_blocks` and diff the 1-row against the 4-row call. Only then choose the knob. The trace
already prints the decisive field (kernel id); the geometry fields are the missing half.

**Test-infrastructure defect fixed this session** (it cost ~20 min of misattributed OOMs): a check that
was interrupted left a 6.9 GiB `vitriol-server` running, and every later run then failed with
`failed to create MTP context` — which reads exactly like a code regression. `check-one-engine.sh` now
keeps a `LAUNCHED_PIDS` list with an `EXIT INT TERM` trap, and every GPU check calls `require_vram`
so an OOM is attributed to the environment (desktop tenants, leaked server) rather than to the change.

#### S3 geometry measurement — the attention hypothesis is REFUTED

Added a second trace (`GEOM`, same `VITRIOL_FATTN_TRACE` env) inside `launch_fattn` printing
ncols1/ncols2, rows, n_kv, nbatch_fa, nwarps, ntiles_x/dst/KV, parallel_blocks, blocks, stream_k, K/V types.

What the traces show, with and without MTP:

```
no spec:  kernel=100 rows=1 n_kv=8192   GEOM ncols=1/1 nbatch_fa=256 nwarps=4 stream_k=0
          kernel=400 rows=2/4/8 n_kv=256 (MTP draft head, present in BOTH arms)
with MTP: kernel=100 rows=1 n_kv=8192   (identical decode geometry)
          kernel=400 rows=2/4/8 n_kv=256 (same draft-head lines)
```

**There is no attention call with rows > 1 at the real KV length, in either arm.** The main model's
attention always runs one row during generation, even when the MTP head verifies four tokens. Therefore:

1. The "q4_0 V-cache in flash attention" conclusion is **withdrawn**. It rested on the fa-off/f16 arm,
   which changed the KV quantisation *and* the attention kernel at once, and whose baseline was a
   different configuration — a confounded comparison.
2. The `kernel=100 vs 400` difference I read as decode-vs-verify is decode-vs-draft-head: the draft
   head legitimately attends over a short KV (256) and is present in both runs.
3. The row-count difference that can actually flip a greedy token is elsewhere: the ops that see 4
   rows during a verify step are the **matmuls** (QKV, FFN, and above all the output head), the norms,
   and the GDN/recurrent ops. A 4-row matmul takes a different kernel from a 1-row one, so its
   accumulation order differs; on a near-tie that flips argmax and a draft gets accepted wrongly.
   This is precisely the class the reference engine addresses with its 19 batch-invariant sites, of
   which the mat-vec ones (`mmvq.cu`: 8 sites, `MMVQ_MAX_BATCH_SIZE`, the wide-kernel rule, and
   "run 5..8 columns as two launches of at most 4") are the relevant half.

**Consequence for the earlier claim:** `-ctv q8_0` reproducing 8/8 is **eight samples, not a property**.
If the cause is row-count-dependent matmul accumulation, it is quantisation-independent and simply did
not hit a near-tie in those eight prompts. The warning added earlier names q4_0 as the trigger, which
overstates what we know; it should be reworded to "speculative decoding is not guaranteed bit-exact"
until the matmul paths are pinned.

**Next unit (replacing the attention work):** port the mat-vec batch-invariant selection
(`mmvq.cu`: cap the batch, `mmvq_batch_invariant_wide`, split 5..8 columns into two <=4 launches), then
gate on a *harder* corpus than 8 prompts — a near-tie prompt repeated with several temperatures of 0
and longer generations — because 8/8 has already shown it cannot distinguish a fix from luck.

#### S3 discriminator attempt — inconclusive, and why

Tried to separate "verify machinery" from "MTP head" by swapping the drafter:

| run | tg | vs plain |
|---|---:|---|
| plain | 13.48 t/s | — |
| `--spec-type ngram-mod --spec-ngram-mod-n-max 4` | 13.34 t/s | identical |
| `--spec-type draft-mtp --spec-draft-n-max 3` | 28.17 t/s | **drift** |

The ngram result is **not** evidence: 13.34 vs 13.48 t/s means lookup produced no accepted drafts on
this prompt, so nothing was verified and "identical" is vacuous. A meaningful version needs a prompt
where lookup actually drafts (strong repetition), or the acceptance path instrumented directly.

**What is now established about the drift:**
1. Not attention: the main model's attention always runs 1 row at the real KV length, in every arm.
2. Not the drafter's kernel choice or the VEC/MMA dispatch (three ports tested, all reverted).
3. Not `p_split`, not draft depth, not ubatch size.
4. Only MTP drafts produce it; it is a single-token substitution on a near-tie.

**Next discriminator (precise, cheap):** log the accept decision in `common/speculative.cpp` — for each
verified position, the drafted token, the target argmax and the top-2 target logits. If the target
argmax is stable and the accept test is what differs, it is the acceptance predicate; if the target
logits themselves move between the 1-row and multi-row evaluation, it is row-dependent accumulation in
the matmuls (the `mmvq` half of the reference's 19 sites). One instrumented run answers it.

#### S3 acceptance trace — the predicate is exact; the drift is a 0.0066-margin near-tie

Instrumented `common_sampler_sample_and_accept_n` (`VITRIOL_SPEC_TRACE=1`, inert unless set): for every
verified position it logs the drafted token, the target's own choice, whether they matched, and the
top-2 logit gap. Result on the drifting prompt:

```
SPEC i=0 draft=2784 target=2784 match=1 argmax=2784 runnerup=22517 gap=0.8790
SPEC i=1 draft=11   target=11   match=1 argmax=11   runnerup=25    gap=2.2802
SPEC i=0 draft=727  target=71093 match=0 argmax=71093 runnerup=8160 gap=0.6478   <- rejection, correct
... accepted gaps sorted: 0.0066, 0.8070, 0.8790, 2.2802, 2.8569
```

Two conclusions:

1. **The acceptance predicate is correct.** Every accept has `draft == target`, every rejection has
   `target == its own argmax`, and the sampled token equals the logged argmax throughout. There is no
   predicate bug and no sampling-probability involvement.
2. **The drift is a near-tie at 0.0066.** A token is accepted on a margin of 0.0066 logits. At that
   distance any numeric difference between evaluating the token inside a 4-row verify batch and in a
   1-row decode flips argmax; the no-draft run then legitimately picks the runner-up and the two
   sequences diverge from there.

Also measured, and it constrains where the difference can be: **batch width does not change prompt-path
results** — `-ub 2`, `-ub 4` and `-ub 128` produce identical 32-token generations. So the matmuls are
not row-dependent for those shapes, which leaves the decode-path reduction (mat-vec `nwarps` varies with
`ncols_dst`, so the K-sum is split differently for 1 row and 4 rows) or the recurrent/GDN state update
at 4 tokens as the remaining candidates.

**State of S3:** five hypotheses tested, four refuted by measurement, the fifth (attention) refuted by
geometry; the acceptance path is now positively cleared; the remaining surface is one decode-path
reduction difference on a 0.0066 margin. That is a small, well-bounded kernel question — and it is
worth noting that *no default was changed* and the shipped warning still tells the operator the truth.

#### S3 — nwarps hypothesis refuted by source inspection

`mmvq.cu:443 calc_nwarps(type, ncols_dst, table_id, …)` returns the **same** value for `ncols_dst` 1..4
(4 for `MMVQ_PARAMETERS_GENERIC`, 2 for `MMVQ_PARAMETERS_GCN`), and the same for 5..8 (2 / 1). So the
K-reduction is not split differently between a 1-row decode and a 4-row verify — the last remaining
"geometry" hypothesis is dead as well.

Residual surface after six refutations and one cleared predicate:
1. per-`ncols_dst` code paths *inside* the mat-vec kernel (the template parameter selects different
   inner loops, so accumulation order can still differ even with identical nwarps), or
2. the recurrent/GDN state update at 4 tokens.

Next instrument (the one that settles it): a ggml-level test that computes the same row with n=1 and
n=4 and compares **bitwise** — `test-backend-ops` only compares against CPU within tolerance, which
cannot answer this. If bitwise differs, the site is the mat-vec template; if identical, it is the GDN
state path. That is a ~100-line standalone test, and it is the right next unit rather than a seventh
kernel guess.

Also recorded: bug 3 in `BUGS.md` was **not a bug** — the engine states
`quantized V cache requires flash_attn to be enabled` (`llama-context.cpp:3845`); my claim came from
tailing three log lines. Entry corrected same day.

#### S3 — MECHANISM CONFIRMED: CUDA MUL_MAT is not batch-invariant (measured)

New probe `engine/tests/test-matvec-batch-invariance.cpp` (build-only, not a ctest gate): computes
`r1 = A*b[0]` (1 column) and `r4 = A*B` (4 columns, first column identical) on the same device and
compares `r1` against `r4`'s first column **bit for bit**. K=4096, N=256, f32, random data.

| device | rows differing | max abs diff | max abs result | rows above 1e-4*max|r| |
|---|---:|---:|---:|---:|
| CPU | 234/256 | 1.05e-05 | 13.2 | **0** |
| **CUDA0** | 256/256 | **9.84e-03** | 13.2 | **185** |

Two things follow:

1. **CPU is effectively invariant** (8e-7 relative, no row materially differs). **CUDA is not**: a
   9.84e-03 absolute error on results of magnitude ~13, i.e. ~7.5e-4 relative, on every row.
2. That error is **three orders of magnitude larger than the 0.0066 logit gap** the drift happens on.
   The MTP divergence is therefore fully explained: the verify batch's mat-vec for 4 columns does not
   produce the same numbers as the decode's 1-column mat-vec, so a near-tie flips.

This confirms the "per-`ncols_dst` code paths inside the mat-vec kernel" hypothesis that survived the
nwarps refutation — the difference is in the CUDA kernel's per-column-count inner loop, not in the
dispatch, the attention, or the acceptance logic.

**Consequence for the port:** the fix is the reference's batch-invariant mat-vec work (their `mmvq.cu`
8 sites: `MMVQ_MAX_BATCH_SIZE`, `mmvq_batch_invariant_wide`, and "5..8 columns as two launches of at
most 4"), applied to whichever kernel serves `ncols_dst` 1..4 — and the probe above is the gate: it must
report BIT-IDENTICAL on CUDA before the exactness warning can be removed.

#### S3 probe caveat + next refinement (recorded, not yet done)

The committed probe uses **f32 weights**, which on CUDA may be served by a different kernel family
(cuBLAS/SGEMM or `mmvf`) than the model's **quantized** weights (`mmvq`). So the 9.84e-03 figure proves
that *a* matmul path is not batch-invariant, not yet that the quantized one the model uses is.

Attempted extension to Q8_0/Q4_0 weights (quantise the f32 source with `ggml_quantize_chunk` into the
tensor's own layout) **segfaults before its output flushes** — location unknown, and it was reverted
rather than shipped crashing. Next step: bisect that (likely the `ggml_quantize_chunk` call signature or
a `ggml_nbytes`/row-size mismatch for quantized tensors) and then re-run the probe for
`Q8_0`/`Q4_0`, because that is the case the model actually exercises.

Until then the mechanism stands as: **CPU is effectively batch-invariant (8e-7 relative), CUDA is not
(7.5e-4 relative, every row)** — measured on f32.

#### S3 — ROOT CAUSE LOCATED: the batch-variant matmul is the F16/F32 path, and the GDN layers use it

Fixed the probe's own bug first: `ggml_quantize_chunk` writes at `(start / n_per_row) * row_size`
inside `dst`, so pre-offsetting `dst` as well overran the buffer — that was the segfault. With the call
corrected, the probe now covers four weight types. On CUDA0, same row, n=1 vs n=4, bitwise:

| weights | result | max abs diff | rows materially different |
|---|---|---:|---:|
| **f32** | **DIFFERS** | 9.84e-03 | 185/256 |
| **f16** | **DIFFERS** | 8.65e-03 | 161/256 |
| q8_0 | BIT-IDENTICAL | — | 0 |
| q4_0 | BIT-IDENTICAL | — | 0 |

So the **quantized** mat-vec (`mmvq`) is already batch-invariant; the **non-quantized** path
(`mmvf`/cuBLAS) is not.

Now look at what the model actually contains. `Kintsugi-27B-12G.gguf` has 144 non-quantized 2-D
tensors: **96 F16** (`blk.N.ssm_alpha.weight`, `blk.N.ssm_beta.weight`, [5120, 48]) and **48 F32**
(`blk.N.ssm_conv1d.weight`, [4, 10240]). Those are the **GDN gate projections and convolution** of
every linear-attention layer — i.e. the gated-delta-net path that `qwen35`/Kintsugi runs.

That closes the chain:

1. the drift needs a multi-row batch — only MTP creates one through the GDN path, which is why lookup
   and plain decoding never showed it;
2. those GDN projections are F16/F32, the two weight types whose CUDA mat-vec is batch-variant;
3. a ~8.7e-03 logit error at 4 rows versus 1 row flips the 0.0066 near-tie the acceptance trace found;
4. quantized KV quantisation was a red herring — `-ctv q8_0` reproducing 8/8 was near-tie luck, exactly
   as the earlier caution said.

**Concrete fix target:** make the **non-quantized** mat-vec batch-invariant — the `mmvf`/cuBLAS path
(the reference's `mmvf.cu` has 4 batch-invariant sites and `ggml-cuda.cu` 3). The quantized `mmvq`
work is not needed. Gate: the probe must print `BIT-IDENTICAL` for **f16 and f32** on CUDA.

#### S3 — MMVF batch-invariant selection ported (probe passes, end-to-end drift persists)

Ported the reference's batch-invariant mat-vec selection into `ggml/src/ggml-cuda/mmvf.cu`: in
`ggml_cuda_batch_invariant()` mode the F32/F16/BF16 NVIDIA-Ampere branches keep every 2-D matrix on
MMVF for up to `MMVF_MAX_BATCH_SIZE` (8) columns, instead of `ne11 <= 3` (f32) / `ne11 == 1` (f16/bf16).
That is the reference's own rule (`mmvf.cu:826-861`), whose comment names our case: *"a few dozen rows
(the qwen35 gated-delta-net gate projections) run faster as a mat-vec than through the tensor-core path
at 2 to 8 columns"*.

**Probe gate: PASSES.** With `GGML_CUDA_BATCH_INVARIANT=1` all four weight types are BIT-IDENTICAL for
n=1 vs n=4. Without it f32/f16 still differ, so the default path is unchanged.

**End-to-end gate: FAILS.** Fresh 4-arm run (all arms completed, stale results deleted):

| comparison | result |
|---|---|
| BI no-spec vs BI spec | 7/8 |
| noBI no-spec vs noBI spec | 7/8 |
| BI no-spec vs noBI no-spec | 7/8 (mode changes decode output, as expected) |

So pinning MMVF fixes *a* batch-variant path (measured at kernel level) but **at least one more
batch-variant site remains on the MTP path**. Two candidates worth testing next, both cheap:
1. the GDN gate projections may not reach `should_use_mmvf` at all — check whether they are MUL_MAT
   with the weight as `src0` (our patch) or arrive via `src1` / the MMA path;
2. `ssm_conv1d` (F32, [4, 10240]) and the recurrent state update at 4 tokens.

Honest position: this is progress with a verified kernel-level improvement and a clearly-stated
non-result end to end. No default behaviour changed; the exactness warning stays.

#### S3 — probe now covers the model's real shapes; matvec is fully invariant under the flag

The probe was extended to a shape x type matrix (and one of my own bugs fixed: it had moved the weight
and activation generation *inside* the per-call helper, so the two calls were measuring different random
data — everything "differed" by ~20). Corrected results on CUDA0, same weights, same row, n=1 vs n=4:

| shape | f32 | f16 | q8_0 | q4_0 |
|---|---|---|---|---|
| synthetic 4096x256 | DIFFERS 9.84e-03 | DIFFERS 8.65e-03 | identical | identical |
| **gdn alpha/beta 5120x48** | DIFFERS 2.38e-06 (0 material) | **DIFFERS 0.11 (48/48 material)** | identical | identical |
| gdn conv1d 10240x4 | DIFFERS 5.58e-03 | DIFFERS 0.0119 | identical | identical |

With `GGML_CUDA_BATCH_INVARIANT=1`: **every shape, every type, BIT-IDENTICAL.** So the MMVF port does
what it claims, on the real tensors, including the F16 GDN gate projections that differ by 0.11 without
it — those are exactly `blk.N.ssm_alpha/ssm_beta` in this GGUF.

**And the engine is deterministic**: two identical runs (noBI and BI) produce identical 32-token
outputs. So the remaining 7/8 end-to-end drift is real batch-dependence, not run-to-run noise.

**Therefore the remaining site is not a matmul.** With the matvec provably invariant, the candidates
left are the ones that have separate code paths for 1 token versus 4:
1. the **GDN recurrent update** — chunked at n>1 versus per-token at n=1 (`gated_delta_net.cu`), which
   is an algorithmic difference, not a rounding one, and is what the reference's replay-rollback
   mechanism exists to work around rather than to equalise;
2. `ssm_conv1d` (F32 [4,10240], a convolution op, not MUL_MAT).

That reframes the remaining work: "make speculation bit-exact" is not a dispatch-pinning job; it is the
replay/rollback design (S3's original subject) or an explicit statement that chunked GDN at n>1 is
numerically distinct from n=1 and the exactness warning is permanent for this architecture.

#### S3 — DECISION (owner, 2026-12-05): option A, accept and record

Recorded rather than pursued:

- **What is fixed and proven:** the mat-vec half. `GGML_CUDA_BATCH_INVARIANT=1` makes `MUL_MAT`
  bit-identical across column counts for f32/f16/q8_0/q4_0, verified on the synthetic shape *and* this
  model's real GDN tensors (`5120x48` F16 gate projections, `10240x4` F32 conv) by
  `engine/tests/test-matvec-batch-invariance.cpp`.
- **What is not, and cannot be by dispatch pinning:** the GDN kernel split. Chunked MMA at n>1 and the
  per-token recurrent kernel at n=1 "do not give the same bits" — our own imported kernel says so
  (`gated_delta_net.cu:459-466`), and `GGML_CUDA_BATCH_INVARIANT` equalises the *split* between
  speculative and non-speculative runs, not the numerics of the two kernels.
- **So:** greedy speculation on qwen35/inkling2 is faster and valid but not reproducible against a
  no-draft run. The engine now warns at load, gated on the model's architecture (not on the KV cache
  type — the q4_0 attribution was a red herring, and `-ctv q8_0` was never actually safe either).
- **Documented for operators:** `engine/docs/models.md` ("Speculative decoding exactness") and
  `docs/engine-settings.md` (E-model.spec). `BUGS.md` entry 2 carries the full evidence chain and the
  list of refuted hypotheses.
- **If we ever want it exact:** the reference's replay/rollback design, which accepts drafts without
  re-running the GDN path. That remains the one unit that would close it, and it is S3's original scope.

#### S4 — like-for-like draft measurement (2026-12-05)

Same model, same engine (ours), same card, same corpus, greedy, HEAD2 on, `-c 8192 -ub 128 -ngl 99
-fa on -ctk/ctv q4_0`:

| configuration | tg (median of 8 prompts) | vs no-spec |
|---|---:|---:|
| no speculation | 13.19 t/s | 1.0x |
| **`--spec-type draft-mtp --spec-draft-n-max 3`** | **29.99 t/s** | **2.27x** |
| `--spec-type draft-dspark` + their `dflash-Qwen3.8-27B-Q4_0.gguf`, `n_max 2`, draft KV q4_0 | 19.21 t/s | 1.46x |
| same drafter, `n_max 4` / `n_max 7` | **cannot load** | — |

The depth-4/7 arms fail in the drafter's own allocation (`llama_model_load: error loading model:
unable to allocate CUDA0 buffer` for `dflash-...gguf`), even at `-c 4096`: the 1.04 GiB drafter plus its
context does not fit next to the main model on a 12 GB card with the desktop resident. Their published
**37.7 t/s @4k** is a 4070 running draft depth 7 with their replay path — not reproducible here.

What this says:
1. **Our MTP path is the better drafter on this hardware**: 29.99 t/s versus 19.21 for the DFlash2
   drafter we have, at 2.27x over no-draft.
2. Their headline number is out of reach for a **configuration** reason (draft depth needs VRAM we do
   not have with the desktop resident), not because our engine is slower.
3. Both speculators show the same 7/8 near-tie drift, which is consistent with the GDN cause — it is
   the architecture, not the drafter.

Conclusion for the lane decision: flipping the live lane to `vitriol-server` does not cost decode. With
the drafter we actually have, MTP on our engine is the fastest configuration measured here.

#### Regression gate for the mat-vec invariance (2026-12-05)

`engine/tests/test-matvec-batch-invariance.cpp` is now both a probe and a ctest gate:

- **by hand** (`build/bin/test-matvec-batch-invariance CUDA0`) it reports per shape and type and always
  exits 0, so the documented non-invariance of the default path never becomes permanent red;
- **under ctest** it runs with `GGML_CUDA_BATCH_INVARIANT=1` (set via `set_tests_properties(... ENVIRONMENT)`)
  and **fails** if any shape or type still differs — pinning the batch-invariant MMVF selection
  (`c75be42`) against regressions.

Non-vacuity proven: the same binary run on CPU with the flag set exits **1** (`f32 DIFFERS 234/256 rows`),
because the flag is CUDA-only and the CPU path genuinely differs; on CUDA0 it exits 0. So the gate can
fail, and it does fail when invariance is absent.

#### S5 preflight (2026-12-05) — the flip's benefit is real, and two probe errors corrected

**The launcher path works with their model.** `HOME=<sandbox> scripts/vitriol serve --dry-run` with the
VITRIOL engine path (no `launcher` key) resolves Kintsugi-27B cleanly and prints a fingerprint:
`VITRIOL-FINGERPRINT model=Kintsugi-27B-12G.gguf ts=1 c=4096 kv=q4_0/f16 fa=on ub=256 …`.

**The endpoints the reference engine lacks are present on ours** (probed correctly this time):

| probe | reference engine (live, :8279) | ours |
|---|---|---|
| `POST /kv-policy` `{}` | **404** | **200** `{"floor":…,"buffer_bytes":171966464}` |
| `POST /ctx/resize` `{}` | **404** | **501** by default (handler present, opt-in disabled), **400** with `VITRIOL_CTX_RESIZE=1` (enabled, bad body) |

Two errors of mine, both now fixed in `check-one-engine.sh`, worth recording because each could have
hidden the opposite result:

1. **I probed POST-only endpoints with GET.** `GET /kv-policy` returns 404 even where the handler
   exists. My "the live lane lacks these endpoints" conclusion was right by luck, not method.
2. **I treated `501` as absence.** `/ctx/resize` is opt-in: 501 means "present, `VITRIOL_CTX_RESIZE`
   unset", 400 means "enabled, bad body". Only 404 means absent.

Also recurred: a manual endpoint test of mine leaked an 8.5 GiB engine and the next check failed on
VRAM. `require_vram` caught it and said so — which is exactly what it was added for. Second leak this
session, both mine, both from one-off shell commands rather than the harness.

**S5 remains blocked on a window**: `scripts/vitriol serve` refuses a bare serve while
`vitriol-server.service` is active, so flipping means stopping the live lane, changing `[server]
launcher`, restarting, and running the checklist. Everything on the other side of that flip is now
verified in advance.

#### S1b — scoped, not implemented (and why the flags stay warnings)

Investigated the three accepted-but-warned flags against the reference source. Two are implementable and
one is kernel work, but **one of them cannot be implemented faithfully without a rework**:

| flag | reference implementation | verdict |
|---|---|---|
| `--spec-draft-window N` | `common_params_speculative_draft::n_window`; the draft (MTP) context keeps only the last N rows so a draft pass costs the same at any depth (`arg.cpp:4215-4223`) | implementable: bounds the draft context's KV window |
| `--spec-draft-n-max-tail N` | `draft.n_max_tail` + `spec_tail_depth = n_kv_vram_cells`; the cap becomes `tail ? n_max_tail : n_max` once `prompt.n_tokens() >= spec_tail_depth` (`server-context.cpp:215-217,473-474,1350-1351`) | **blocked**: the flag *raises* the depth above `--spec-draft-n-max`, and our per-call cap is clamped to the configured `n_max` inside the spec impl (`common/speculative.cpp:1526` and friends). A downward-only clamp would accept their argv (`n_max 3`, `tail 4`) and silently do nothing — exactly the "accepted and ignored" trap these warnings exist to avoid |
| `--kq-mask-packed` | the reference's packed KQ-mask attention kernel | kernel work; this fork carries the unpacked path |

What changed today: the three warnings now state **what** is missing and why, instead of a generic
"not implemented" (`engine/common/arg.cpp`). Verified: 3 precise warnings emitted; their full live argv
still parses (parity preserved).

**To land `--spec-draft-n-max-tail` properly** (next session, ~1-2 h):
1. make the per-call draft cap authoritative — `common_speculative_get_draft_params(...).n_max` must not
   be re-clamped by `params.draft.n_max` (audit `common_speculative_impl` ctors at
   `speculative.cpp:252,523,1048,1526`);
2. in the server, apply `cap = tail ? n_max_tail : n_max` with
   `tail = n_max_tail > 0 && tier_cells > 0 && prompt.n_tokens() >= tier_cells`, reading the KV tier as a
   **param** rather than the env bridge the flag currently uses;
3. test: a prompt below the tier drafts to `n_max`, above it to `n_max_tail`, with acceptance stats
   unchanged for the below-tier case.

#### S1b — the exact blocker, verified in source (two lines, and a memory-safety reason)

I said "our per-call cap is clamped" — checked it, and the mechanism is precise:

1. **The stop condition makes `dp.n_max` a lower bound only** (`common/speculative.cpp:416-417`):
   ```cpp
   if ((params.n_max <= (int) result.size()) || (dp.n_max > 0 && dp.n_max <= (int) result.size()))
   ```
   drafting stops at the first of the two, i.e. effectively `min(params.n_max, dp.n_max)`. A tail depth
   **above** `--spec-draft-n-max` therefore cannot take effect, which is exactly what their launcher asks
   for (`--spec-draft-n-max 3 --spec-draft-n-max-tail 4`).
2. **And allowing it is a memory question, not a clamp**: the MTP impl reserves its chained-head buffers
   from the configured maximum (`speculative.cpp:1609-1613`):
   ```cpp
   this->params.n_max = std::min(this->params.n_max, n_mtp_layers);
   c.reserve((size_t) (this->params.n_max + 1) * n_embd);
   ```
   so a per-call `dp.n_max` larger than that reservation would write past it.

So the faithful minimal port is: construct the impl with `n_max = max(draft.n_max, draft.n_max_tail)` (so
every reservation is sized for the largest), and make the stop condition `dp.n_max > 0 ? dp.n_max :
params.n_max`. Two edits, one of which is buffer sizing — which is why I am not doing it at the end of a
long session with an overflow as the failure mode. The next attempt starts from these two lines instead
of the clamp audit.

#### S5 — FLIP ATTEMPTED (2026-12-06, authorised window) — blocked on memory parity

Three flip attempts on the live lane, each rolled back within ~10 s. The lane is currently served by
the reference engine again (`alias Lapis Occultus`, `n_ctx 229376`, `/health ok`).

| attempt | profile | result |
|---|---|---|
| 1 | `c=229376 ub=512 kvc=112640` (their settings, no HEAD2) | fail: tiered-KV VRAM `62.0 MiB` short |
| 2 | + `head2=512` (key did not parse — see below) | fail: tiered-KV `36.0 MiB` short |
| 3 | + HEAD2 actually applied, `ub=128 kvc=65536` | fail: **recurrent-state cache 598.5 MiB** |

**Root cause of the block: our engine's memory per context token is much larger than theirs.**
Measured ceiling on GPU0 (10.2 GiB free) with the full flip profile (spec, tier, HEAD2, q4_0 KV):

| ctx | tier | result |
|---|---|---|
| 32768 | 16384 | loads |
| 49152 | 16384 | loads |
| 65536 | 32768 | **fails (out of memory)** |
| 98304 / 131072 / 229376 | 32768 / 65536 | fail |

The live window is 229376. Our ceiling on a comparable card is ~49k, so a flip would cut Lapis's
context by ~4x — a product regression, not a configuration detail. The blocker is structural:
`llama-memory-recurrent.cpp` sizes the rs cache as `mem_size * (1 + n_rs_seq)` rows, i.e. **proportional
to the window** (598.5 MiB at 229376), on top of the draft context's KV and the pp buffers. The
reference engine serves the same model at 229376 in ~11.9 GiB.

**Two launcher bugs found and fixed by the attempt** (both real, both committed):
1. `model.head2` never parsed: the config key regex was `^([a-zA-Z_]+)`, which cannot match a digit.
   Widened to `[a-zA-Z0-9_]+`. Without this the HEAD2 env var was silently never set.
2. There was no way to express HEAD2 in a VITRIOL profile at all, even though the reference launcher
   sets it by default and it frees ~600 MiB. Added `[model] head2 = N` (exported as `LLAMA_HEAD2`) and
   `h2=` in the fingerprint.

**Next unit before S5 can be retried:** close the memory gap. In order of expected value: (a) size the
recurrent-state cache from the rollback depth rather than the whole window (the reference's
`LLAMA_RS_REPLAY` work, partly landed here as groundwork in `38301ae`); (b) shrink the draft context's KV
(would also implement `--spec-draft-window`); (c) reduce the pp-buffer floor. Until then the lane stays
on the reference engine, which is the honest place for it.

#### S5 — attempts 3 and 4, and the env-ordering bug (2026-12-06, same window)

| attempt | profile | result |
|---|---|---|
| 4a | their exact profile (`c 229376 ub 512 kvc 112640`) + `head2=512` | fail: tiered-KV **62.0 MiB** short — byte-identical to attempt 1 |
| 4b | same, after making the head2 env inline | fail again; the lane was restored within ~12 s each time |

The byte-identical shortfall was the clue: **HEAD2 was never reaching the engine**. Reading
`/proc/<pid>/environ` during a restart showed no `LLAMA_HEAD2` at all, while the same run's
`VITRIOL-FINGERPRINT` showed `h2=512`. Cause: `ENV_HEAD2` is assigned early in the serve block, before
the config is parsed in that scope, so it captured an empty value; the fingerprint is built later and
sees the parsed 512. Fixed by computing the variable inline at every launch site
(`${CFG_HEAD2:+LLAMA_HEAD2=$CFG_HEAD2}`). **Not yet verified end-to-end** — attempts 4b still failed and
the log cannot confirm engagement because the `two-stage head` line is INFO (suppressed without `-lv 5`),
which is the same trap recorded in BUGS.md #6, hit for the third time today.

**State:** the lane is back on the reference engine (`alias Lapis Occultus`, `n_ctx 229376`,
`/health ok`, `launcher = kintsugi-reference`), restored in ~12 s after every attempt. I stopped at four
attempts: the window should not absorb more outages while the verification of the env plumbing is still
missing.

**Next session, in order — no flipping until (1) and (2) pass:**
1. Verify the env plumbing *without* touching the lane: sandbox `HOME` with the same profile at a small
   context, `serve --detach`, then read `LLAMA_HEAD2` from `/proc/<pid>/environ`.
2. Re-measure the ceiling with HEAD2 actually applied (attempt 1 + 602 MiB ⇒ ~540 MiB of headroom).
3. Only then one flip attempt with their exact profile; if the rs-cache/tier allocation still fails, the
   remaining gap is the engine's memory model (rs cache proportional to the window) and the flip waits
   for that work.
