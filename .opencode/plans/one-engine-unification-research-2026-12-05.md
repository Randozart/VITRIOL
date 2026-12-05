# Making `vitriol-server` the one engine — research

**Date:** 2026-12-05
**Mode:** RESEARCH (deep research-first)
**Question (owner):** what would it take to make `vitriol-server` "the one engine to rule them all" — i.e. one binary that serves both the VITRIOL lanes and the Kintsugi/reference lane?
**Short answer:** the porting question is mostly *already answered* — our tree has absorbed nearly the whole Kintsugi engine feature set (HEAD2, escha/EXL3, replay rollback, GDN). What is missing is (a) **one measurement** that has never been taken since those ports landed, and (b) a small, enumerated list of launcher-side flags. The hard question is therefore not "can we port it" but "**is our tree at parity yet, and what does the live lane cost us until it is**".

---

## 1. The question has three possible meanings

| reading | what it implies | cost shape |
|---|---|---|
| **A. One binary for every model** (ours serves Kintsugi-27B *and* Inkling *and* Qwen4) | finish the feature port, prove parity, flip the launcher | medium — mostly done, needs proof |
| **B. One tree, not two** (rebase everything onto one base) | migrate our features onto their base, or theirs onto ours | very large — both trees are fully divergent (§2) |
| **C. One engine, many builds** (a pinned upstream + an ordered patch series, Kintsugi's features as patches) | restructure the repo into patches over a vendored base | large, but ends fork roulette permanently |

This note argues **A now, C eventually, B never**.

## 2. How far apart the trees actually are

Both are llama.cpp forks. Measured today (file-level `diff -rq`):

| subtree | identical | differ | only in Kintsugi | only in VITRIOL |
|---|---:|---:|---:|---:|
| `src/` | **0** | 215 | 1 | 14 |
| `common/` | **0** | 73 | 6 | 1 |
| `ggml/src/ggml-cuda/` | **0** | 277 | 59 | 29 |
| `tools/server/` | **0** | 77 | 0 | 8 |

**Not one file is byte-identical.** These are not two branches of one tree; they are two independent forks that share an ancestor from different upstream vintages:

- ours: `version: 0.4.0-dev (build 1372, commit 2665e9f)`
- theirs: `version: 0.2.0-dev (build 10858, commit 8f12baacf)` (binary dated Nov 22, source at `~/kintsugi/engine-src/kintsugi-engine-8f12baacf/`)

That kills reading **B** on cost grounds alone: "rebasing" either way means re-applying ~300 fork-specific files onto a foreign base.

## 3. The asymmetry (the decisive table)

| capability | Kintsugi engine | `vitriol-server` |
|---|---|---|
| Escha W2 / EXL3 trellis weights (the 2.47-bit format) | ✅ `ggml_escha_mul_mat` (`ggml.h:2832`), `ggml-cuda/exl3/` | ✅ `ggml_escha_mul_mat` (`ggml.h:2707`), `ggml_escha_moe` (`:2681`), `escha-gemv.cu`, `escha-moe.cu`, `ggml-cuda/exl3/` |
| two-stage output head (`LLAMA_HEAD2`) | ✅ `head2.cu` | ✅ `head2.cu`/`.cuh`; `llama-model.cpp:2221-2238` registers it through `ggml_backend_cuda_head2_register` |
| GDN generation (raw gates, chunked prefill) | ✅ | ⚠️ `gated_delta_net.cu` imported (numerically correct), **raw-gate path failed parity once** and was reverted; `036bc00` restarted it |
| MTP at every depth + lookup drafting | ✅ `--spec-draft-window`, `--spec-draft-n-max-tail` | ⚠️ `--spec-type draft-mtp,ngram-mod` exist; the two extra tuning flags do **not** (0 files) |
| tiered K/V (VRAM + pinned RAM, one CUDA range) | ✅ `--kv-vram-cells N` | ✅ same feature, different name: `VITRIOL_KV_VRAM_CELLS` (`llama-kv-cache.cpp:322-327`), plus disk mirror and slot persistence they lack |
| replay rollback (DFlash2 partial rejection) | ✅ server→memory→graph→op | ⚠️ op + graph wiring present (`gated_delta_net.cu:46,563`, `delta-net-base.cpp:567`), server-side checkpoint integration not verified |
| batch-invariant kernels | ✅ `GGML_CUDA_BATCH_INVARIANT` | ⚠️ 3 files (backported helper only) |
| `--kq-mask-packed`, `--reasoning-effort-*` | ✅ | ❌ 0 files |
| **Inkling-2 (`inkling2_loop`)** | ❌ **0 hits in `llama-arch.cpp`** | ✅ arch + looped-layer model + `n_layer_phys()` |
| **Qwen4 (`qwen4exp`)** | ❌ **0 hits** | ✅ full arch (`models/qwen4exp.cpp`) |
| `/kv-policy`, `/ctx/resize`, `llamacpp:kv_ejected_total` | ❌ (all 404 on the live binary) | ✅ |
| TurboQuant KV (`tq3_*`), VITRIOL store/buffer/copy-engine, `moe-weighted-reduction` | ❌ | ✅ |
| MoE cache (`--moe-cache-mib`) | ❌ | ❌ (both on old bases) |

**Their engine cannot load our models. Ours can plausibly load theirs.** That asymmetry decides the direction: unification must happen *in our tree*.

## 4. The four "stacked" features that made them fast — where we stand

From `.opencode/plans/kintsugi-what-works-research-2026-11-26.md` (their speed is four multiplicative effects, not one kernel):

| # | feature | our state today |
|---|---|---|
| 1 | HEAD2 two-stage head (~½ head bandwidth, ~606 MiB freed) | **ported** (`head2.cu`, `llama-model.cpp:2221`, `LLAMA_HEAD2` in 4 files) — never measured on our engine |
| 2 | GDN raw gates (fold activations into the op; ~260 fewer kernels/token) | **attempted twice**; kernel imported and parity-clean, raw-gate graft produced garbage because the publish/consume handoff needs their `delta-net-base.cpp` *and* `qwen35.cpp` taken whole (ours 606 lines vs theirs 688, 1,294 diff lines) |
| 3 | DFlash2 replay rollback (rejections cost a fused op, not a re-prefill) | **op + graph present** (`ggml_gated_delta_net_replay`), `38301ae`/`7e745e8` added sizing and a fusion guard; server-side checkpoint path not verified |
| 4 | launcher sizing (UB 1024, `--fit off`, `--kq-mask-packed`, `--kv-vram-cells`, cache-ram 4096) | **partial**: tiered KV under our own env name; the other flags absent from our arg table |

## 5. The missing number — and it is the whole question

The last apples-to-apples parity figure is from **2026-11-25/26**: ours 8.07-8.80 t/s vs theirs 14.55 t/s on Kintsugi-27B (c 8192, ts 1,1, `-ub 128`). **Every port since — HEAD2, escha, replay, GDN — landed after that measurement.** Nobody has re-measured. So the honest statement today is: *we do not know how far behind we are*, and the answer decides whether "one engine" is a two-week flip or a quarter-long project.

For calibration, their published numbers (README, launcher defaults, MTP + lookup): RTX 4070 67/59/49/31 tok/s at 64k/117k/200k/245k; RTX 3060 33.2/31.6/25.6/16.8 tok/s at the same depths, ~11.6 GB VRAM. Our engine's own Inkling measurement (16.2 t/s at 204800 ctx) is a different model and not comparable.

## 6. What "making it the one engine" concretely requires

1. **Measure parity, per feature** (no code): run *our* binary on `Kintsugi-27B-12G.gguf` with their launcher's argv, ablating `LLAMA_HEAD2=0|512`, replay on/off, `-ub 128|1024`. This is the missing number, and it is a few hours of work.
2. **Close the launcher-flag gap** (small): port `--kq-mask-packed`, `--spec-draft-window`, `--spec-draft-n-max-tail`, `--reasoning-effort-*`; alias `--kv-vram-cells` to our env-based tier knob so their argv works verbatim. Without this, their launcher cannot drive our binary, so no A/B is even possible.
3. **Land GDN raw gates the way the evidence says**: take `delta-net-base.cpp` + `qwen35.cpp` **as whole files** from their tree (keeping our chunk kernel), gated behind a runtime check, with an op-level unit test before any benchmark. The previous failure was a spot-patch into a 1,294-line-divergent file.
4. **Verify replay rollback end-to-end**: force a mid-draft rejection and require the next forward to be byte-identical to a cold re-prefill.
5. **Flip the lane** only if 1-4 hold: change `[server] launcher` back to the VITRIOL path with a saved rollback profile, keep both engines installed, and gate on `/health` + a decode A/B + a needle test at 200k.

## 7. Why not rebase onto theirs (reading B)

- Their `llama-arch.cpp` has **zero** `inkling2` and **zero** `qwen4exp`; porting our model support *upstream-ward* would move a year of arch work into a tree we do not control.
- Their tree has **zero** VITRIOL features (`/kv-policy`, `/ctx/resize`, kv-probe, `tq3_*`, store/buffer/copy-engine) — a second full port in the other direction.
- 0 of 642 compared files are identical: a rebase is a re-fork, not a merge.

## 8. Industry pattern, and the seam we already have

Every project that survives engine divergence ends in one of two shapes: (i) a **pinned upstream + an ordered patch series** that is re-applied on bumps (kernels as patches, never hand-edited vendored files), or (ii) **capability registration** — kernels loaded through a stable interface so a vendor kernel is not a scheduler fork. Our HEAD2 integration already uses (ii): `ggml_backend_reg_get_proc_address(reg_h, "ggml_backend_cuda_head2_register")` (`llama-model.cpp:2230`). That is the seam to put the *rest* of the Kintsugi kernels behind: it is how their `head2.cu` lives in our tree without touching our scheduler.

Kintsugi's engine is MIT, public, 82 commits, released on a weekly cadence (`v1.2.5`), with the engine source in the same repo — so it is a viable **patch source** to track, not a black box. Their README also states their model "needs our engine", i.e. they treat engine+format as one unit: our tree must carry the escha/EXL3 codec to serve that lane, which §3 shows we already do.

## 9. Recommended sequencing

| stage | content | gate |
|---|---|---|
| **S0** | measure ours vs theirs on Kintsugi-27B with argv parity + HEAD2/replay ablations | a number, per feature; stop if we are already within ~5% |
| **S1** | flag parity (kq-mask-packed, draft-window, n-max-tail, reasoning-effort, kv-vram-cells alias) | their launcher drives our binary unchanged |
| **S2** | GDN raw gates as whole-file adoption + op-level test | output parity vs activated-gate path on a fixed prompt corpus |
| **S3** | replay rollback verification (forced rejection ⇒ byte-identical to cold re-prefill) | equality test |
| **S4** | flip the live lane, keep the rollback profile | `/health`, decode A/B, needle at 200k, 24 h soak |

Invariants to pin when this becomes a plan: our archs still load (Inkling/Qwen4 smoke), our server endpoints still answer (`/kv-policy`, `/ctx/resize`), the fingerprint gains an engine identity, and no lane regression when the new flags are absent.

## 10. Risks and failure modes

- **Parity illusion**: their 14.55 t/s was measured *with* HEAD2 + UB 1024 + their launcher; comparing a bare our-engine run to it is the mistake that cost three earlier sessions. S0 must ablate.
- **Spot-patching divergent files**: already failed once (garbage output, §4 row 2). Whole-file adoption or nothing.
- **Two binaries in one unit**: the systemd unit runs whichever launcher the config names; flipping without a rollback profile means the operator's lane is one config line from a regression.
- **Silent feature loss**: their engine already fails `/kv-policy` and `/ctx/resize` (both 404 today) — the governor's RELIEVE/RESIZE rungs are dead on the live lane *right now*. Any flip must not repeat that; the flip checklist should assert each endpoint.
- **Stale measurement discipline**: no parity number has been taken since the ports landed. Whatever we do next, the first commit should be the measurement, not the code.

## 11. Unknowns this research could not close

1. Whether our binary actually loads `Kintsugi-27B-12G.gguf` — the codec and ops are present (§3), but that is inference, not a test.
2. Our current t/s on that model with HEAD2/escha/replay active.
3. Whether the server-side half of replay rollback is complete (op and graph are wired; `server-context.cpp` checkpoint integration unverified).
4. Whether `escha-moe` (ours, `ggml.h:2681`) exists in their tree at this commit — our tree has the *larger* escha API surface, which is one more sign the two trees crossed in opposite directions.

## 12. Sources

Local: `engine/src/llama-arch.cpp` (inkling2 at :141-142, qwen4exp), `engine/src/models/models.h:2152-2167`, `engine/src/llama-model.cpp:1728-1748, 2221-2238`, `engine/src/llama-kv-cache.cpp:322-327`, `engine/ggml/include/ggml.h:2681,2707`, `engine/ggml/src/ggml-cuda/{head2.cu,escha-gemv.cu,escha-moe.cu,exl3/,gated_delta_net.cu:46,563}`.
Prior plans: `.opencode/plans/kintsugi-what-works-research-2026-11-26.md` (four stacked features), `gdn-port-plan-2026-11-25.md` §6-§8 (raw-gate failure, whole-file conclusion), `gdn-generation-gap-2026-11-25.md`, `docs/ENGINE_PROVENANCE.md` (FROZEN sync policy), `moe-expert-placement-research-2026-12-05.md` §2 (upstream MoE cache).
External: Kintsugi-27B repo <https://github.com/professorpalmer/Kintsugi-27B> — MIT engine, engine source in-repo, releases `v1.2.5`, published 3060 numbers 33.2/31.6/25.6/16.8 tok/s at 64k/117k/200k/245k; engine README inside `~/kintsugi/engine-src/kintsugi-engine-8f12baacf/README.md` (Escha W2, EXL3, tiered K/V, HEAD2, batch-invariant).
Measured today: file-level divergence (§2), `--version` strings, live-binary endpoint probes (`/kv-policy` 404, `/ctx/resize` 404, `kv_ejected_total` absent).

---

## 13. MEASURED (2026-12-05, after the research was written)

The unknowns in §11 are now closed. Method: `engine/build/bin/vitriol-server` (ours, built today),
physical GPU0 (`CUDA_VISIBLE_DEVICES=0`, live lane untouched on GPU1), model
`~/kintsugi/models/Kintsugi-27B-12G.gguf`, `-c 8192 -b 1024 -ub 128 -t 6 -ngl 99 -fa on -ctk q4_0
-ctv q4_0 -np 1`, greedy 64 tokens, no launcher flags from their tree.

| run | pp t/s | tg t/s |
|---|---:|---:|
| ours, no speculation | 38.2 | **13.35** |
| ours, `LLAMA_HEAD2=0` | 40.5 | 13.45 |
| ours, `LLAMA_HEAD2=512` | 28.1 | 13.29 |
| ours, `--spec-type draft-mtp --spec-draft-n-max 3` | 29.0 | **31.89** |

Reference numbers from the 2026-11-25/26 notes: their engine **no-draft 14.1-14.55 t/s**;
their engine + DFlash2 drafter **37.7 t/s @4k, 50.6 @60k**.

### 13.1 What this says about "a quarter"

- **Our engine loads their model.** `arch: qwen35`, 9.8 GiB, 2069 tensors, `output.weight` Q8_0
  (1288.3 MiB), dense (0 experts). The metafile is fully readable by our loader — no codec work
  outstanding for this lane.
- **Pure decode is within ~7% of theirs** (13.35 vs 14.1-14.55), *before* the fixes below. The
  8.07-8.80 figure the earlier notes quote is stale by ~52%.
- **With the model's own MTP head we reach 31.89 t/s**, i.e. 2.2x their no-draft number, using
  speculation we already had. It is *not* an apples-to-apples win against their 37.7 (that used the
  separate DFlash2 drafter, which we also carry as `draft-dspark`-style support but did not load
  here).
- ~~**HEAD2 is ported but does not engage.**~~ **CORRECTED — HEAD2 engages, and this bullet was my
  error twice over.** Measured properly: VRAM drops **9016 -> 8414 MiB** with `LLAMA_HEAD2=512`
  (the exact Q8_0 head, 1288.3 MiB, moves to system RAM while a 682.0 MiB q4_0 stage-1 copy lands in
  VRAM), and with `-lv 5` the engine logs it:
  `two-stage head: stage 1 q4_0 682.0 MiB in VRAM, exact q8_0 1288.3 MiB in system RAM, 512
  candidates, tail correction on`. Decode moves 13.35 -> 13.79 t/s.
  **Two process errors, both worth keeping:** (1) I grepped for the string `head2` when the log says
  `two-stage head`; (2) I inferred non-engagement from a missing log line instead of from a resource
  counter. Our engine routes INFO through the common logger, which is **silent unless `-lv 5`** — so
  *absence of output is not absence of engagement* in this tree. Engagement must be proven by VRAM/RSS
  deltas and verbose logs. `engine/tests/check-one-engine.sh::head2_engaged` now pins both.

### 13.2 Revised residual gap list

| item | evidence it is real | size |
|---|---|---|
| HEAD2 engagement bug | §13.1: env honoured, no effect, no log | small (hours) |
| their launcher flags (`--kv-vram-cells`, `--kq-mask-packed`, `--spec-draft-window`, `--spec-draft-n-max-tail`) | our `--help` parses 1 of 5 | small (days) |
| GDN raw gates correctness | §4 row 2: whole-file adoption needed | medium |
| replay server half | op + graph wired, `server-context.cpp` unverified | medium |
| decode parity on the draft path | ours 31.89 (MTP) vs theirs 37.7 (DFlash2) — different drafters, not yet like-for-like | medium (measure first) |

**Conclusion for the confirm gate:** the project is real but it is **not a quarter**; the measurable
remaining work is weeks, and its first deliverable is a bug fix (HEAD2) plus flag parity, both of
which can be verified in a single session each. The quarter-scale risk is not "porting" — it is
"proving each port is engaged and correct on the live lane", which is why every stage below carries an
engagement check, not just a build gate.
