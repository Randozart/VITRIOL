# Plan — Briev inference engine, tranche 1: oracle, format parity, backend lift

**Date:** 2026-12-12 17:10
**Mode:** PLAN (research-first; nothing implemented yet)
**Research:** [2026-12-12-1640-briev-inference-engine-gpu-backend-research.md](2026-12-12-1640-briev-inference-engine-gpu-backend-research.md)
**Thesis:** at batch 1 decode is bandwidth-bound, so the only large lever is
*touching fewer bytes per token* — a compile-time representation decision. Briev's
leverage is therefore the **plan**, not the kernel. Tranche 1 builds the two things
that make any later claim provable (an oracle and bit-exact format parity) and then
lifts the backend off its legacy emitter default.

---

## 0. Corrections to the research note (measured after it was written)

The note under-reported the backend. Measured:

| artefact | note said | actually |
|---|---|---|
| `src/backend/gpu_lowering.rs` | "emission is the frontier, 306 lines" | that file is the **seam**; the emitter is `src/backend/ptx/` = **14,427 lines** (`general.rs` 6,896, `tensor.rs` 4,036, `mod.rs` 2,536, `pipeline.rs` 582, `integer.rs` 377) |
| PTX strategy | unknown (LLVM NVPTX vs text) | **hand-written PTX text emitter**. `grep -rl nvptx src/` → no matches |
| flip gate | "until parity licenses the flip" | `config_tuning.rs:337/473` declares `ptx_plan_lowering: u32` default **0**; `ptx/mod.rs:2108,2216` already install it to 1 **inside tests** via `SettingsGuard` |
| GEMM parity harness | none known | `tests/saltpetre_gemm_baseline.rs` already gates a 512³ f32 GEMM (BAD=0 vs an independent CPU dot) |

Also corrected: `tq3_0` is a **KV cache** format, not a weight format. Tranche 1's
parity work covers **weight tensors only**; KV formats belong to the memory tranche.

Consequence: the backend is much closer to usable than the note implied. Tranche 1 is
therefore smaller and more valuable than expected — it is mostly *proof*, plus one
default flip.

---

## 1. Scope

**In:** the oracle harness; a Briev GGUF reader + quant block tables with bit-exact
parity to the live engine; the `ptx_plan_lowering` flip for the general family behind
that parity; a real fp16 GEMM through `PtxTensorLowering` on sm_86; an FFI bridge that
can call one tuned VITRIOL kernel as an oracle.

**Out (later tranches, explicitly):** model end-to-end execution, KV formats and the
pager, speculation, the serving face, multi-GPU. No engine loops, no governor, no HTTP.

**Home:** a new sibling repo `Projects/briev-infer/` with its own `toolchain.toml` pin.
It consumes `briev-lang` through the pin (Codebender Principle: no private stdlib copy)
and treats `VITRIOL/engine/ggml/src/ggml-cuda/` as an **oracle only** — never vendored.

---

## 2. Work packages

### P0 — Oracle (no engine code)

A harness that drives the live `vitriol-server` over its HTTP API with a frozen prompt
set, records per-request: prompt tokens, filled depth, generated tokens, per-phase
prefill/decode timings, the `VITRIOL-FINGERPRINT:` line, and a **transcript hash** over
the canonical JSON of the outputs.

- Fixtures: 8 prompts (2 short, 2 long-prefill, 2 continuation/prefix-cache, 2
  tool-shaped JSON) — each with a fixed seed, temperature 0, and a fixed `n_predict`.
- Output: `oracle/<profile>/<fixture>.json` + `run.json` carrying argv, fingerprint,
  filled depth, and the hash.
- Why it matters: this is the only defence against the two-generation trap. The
  in-tree `gated_delta_net.cu` is 1,425 lines behind its reference fork; we must be able
  to say whether a difference is the engine or our code.

### P1 — Format parity (Briev, no GPU)

- GGUF v3 reader in Briev (`briev-infer/src/gguf.bv`): header, KV metadata, tensor
  table, alignment, mmap views.
- Quant block tables + dequant for the **weight** profiles in use:
  `IQ3_S` (the live BuffedMod weights, with its Q6_K `output.weight` override),
  `Q4_K`, `Q6_K`, `Q4_0`.
- The deliverable is not "a reader" but **equality**: for each profile, a table of
  `(tensor, first N blocks, dequantised values, sha256 over the raw block bytes)` that
  matches the engine's own view.

### P2 — Flip `ptx_plan_lowering` for the general family

- Gate: plan-path emission must equal legacy emission on the existing GPU test suite
  (both are already exercised: `ptx/mod.rs:2108,2216` toggle the flag in tests).
- Change: default `0 → 1` in `config_tuning.rs:473` **only after** the diff harness is
  green and a legacy-vs-plan snapshot exists for every covered kernel.
- Keep the legacy path selectable (flag 0) for one release: the flip must be reversible
  by configuration, not by revert.

### P3 — Tensor lowering: a real GEMM on sm_86

- Extend `PtxTensorLowering`'s `GemmPlan` branch to fp16 128×128×128 with fragment
  layouts, recording `PlanProofs` per kernel (`kernel_plan.rs:85-95`).
- Parity: extend the `saltpetre_gemm_baseline.rs` shape — same closed-form inputs,
  independent CPU reference, `BAD == 0`, plus a recorded wall-clock.
- Capability honesty: a plan for a capability set without tensor cores must never select
  an mma path. On this host that is vacuous (both cards are sm_86) — the check stays so a
  different machine cannot silently take an mma path.

### P4 — FFI bridge to one tuned kernel

- Make `mmvq`-class mat-vec for **one** quant type callable from a plan through `frgn`,
  passing device pointers and a stream.
- Parity: bit-exact against the `.cu` original on a fixed decode trace.
- Why: this is the pragmatic bridge *and* a backend-maturity item — it keeps the 74-file
  CUDA library usable as an oracle while the native path grows.

---

## 3. Invariants

Each is a property that survives refactors, tied to the test that pins it.

- **I1 — Format parity is bit-exact.** For every pinned weight profile, Briev's parsed
  tensor view and dequantised values are identical to the engine's.
  *Pinned by:* `formats::iq3s_dequant_matches_engine_golden`,
  `formats::q4k_q6k_block_layout_matches`, `formats::mmap_views_are_zero_copy`.
- **I2 — The oracle is reproducible.** The same frozen run yields the same transcript
  hash three times in a row, and the recorded filled depth is non-zero (window ≠ depth).
  *Pinned by:* `oracle::transcript_hash_is_stable_3x`, `oracle::records_filled_depth`.
- **I3 — No private copies.** `briev-infer` vendors no stdlib module and no CUDA kernel
  source; kernels are reached by FFI or re-expressed through the plan.
  *Pinned by:* a repo gate `gate::no_vendored_kernels_or_stdlib`.
- **I4 — The flip is not accidental.** `ptx_plan_lowering` stays 0 in release until P2's
  diff harness passes for every covered kernel.
  *Pinned by:* `config::default_lowering_flag_is_legacy_until_parity` + the snapshot set.
- **I5 — Capability honesty.** No plan for a capability set without tensor cores selects
  an mma/tensor path.
  *Pinned by:* `plan::sm61_never_selects_mma` (fake capability table → plan dump).
- **I6 — Proofs drive barriers.** A kernel whose plan has `disjoint_workitems == false`
  emits a barrier; `associative_reduce == false` forbids `ReduceTree::Split`.
  *Pinned by:* `lowering::proofs_decide_barriers` (property test over randomised plans).
- **I7 — Reference kernels are deterministic.** Fixed reduction order ⇒ identical bits
  across runs and thread counts. Any kernel that cannot promise this is excluded from
  bit-exact gates by name.
  *Pinned by:* `lowering::reference_kernels_are_bit_repeatable`.
- **I8 — The FFI boundary is guarded.** A foreign kernel launch with a mismatched grid or
  shape is refused before it reaches the driver.
  *Pinned by:* `ffi::rejects_mismatched_grid_and_shape`.
- **I9 — Every number carries its provenance.** Any benchmark row records argv, engine
  fingerprint, model id, filled depth and timestamp.
  *Pinned by:* `bench::row_requires_fingerprint_and_filled_depth`.
- **I10 — Flag 0 is unchanged.** With `ptx_plan_lowering = 0`, emitted PTX for the whole
  covered suite is byte-identical to the pre-change snapshot.
  *Pinned by:* `lowering::legacy_emission_snapshot_unchanged`.

---

## 4. Gates and stop rules

| gate | passes when | if it fails |
|---|---|---|
| **G-P0** | oracle hash stable 3×; filled depth recorded for every fixture | fix the harness; do not proceed on a flaky oracle |
| **G-P1** | all pinned weight profiles bit-exact, **and** a deliberately mutated table entry makes the test fail (meta-test) | downgrade to "block bytes exact, dequant within 1 ULP" **and record the deviation**; never silently loosen |
| **G-P2** | plan path == legacy on the covered suite; legacy byte-identical at flag 0 | keep flag 0; file the failing kernel as the next work item |
| **G-P3** | 128³ fp16 GEMM `BAD == 0` vs CPU reference; proofs recorded; no mma when the capability DB says none | stop; a GEMM that cannot be proven on sm_86 will not survive 27B |
| **G-P4** | IQ3_S mat-vec via FFI bit-exact vs the `.cu` kernel; bytes/token measured | drop the FFI route, keep the native path as the only path |

**Hard stop rule for the whole tranche:** if G-P3 fails, the "specialised engine beats
the generic one" thesis is unproven and no further tranche is planned until it is
restated. That is the honest kill switch.

---

## 5. Measurement discipline

- Every benchmark row: `VITRIOL-FINGERPRINT:` line verbatim, model id, filled token
  count (not window), thread/stream config, and wall clock.
- Build trees under `/scratch/briev-builds/…`, never `/tmp` (20 GiB tmpfs; the linker
  SIGBUS history).
- Report bytes/token and bytes/s alongside tok/s: at batch 1 that is the mechanism, and
  a tok/s number alone cannot distinguish "better kernel" from "smaller representation".

---

## 6. Risks

1. **Accumulation order.** Bit-exact GEMM across thread counts is achievable only with a
   fixed reduction; if P3 cannot hold I7, restrict bit-exact gates to the quant/dequant
   path and use PPL/KLD (the RCO qualification precedent) for the rest.
2. **IQ3_S specifics.** The live model is ISTA-RCO with a Q6_K `output.weight` override;
   the reader must not assume a uniform quant per tensor.
3. **~~sm_61 vs sm_86~~ — withdrawn.** Both cards are sm_86 (see the amendment below), so
   there are not two architectures to serve. This removes a doubling of the kernel budget
   and the risk that tranche 1 under-promised on one of them.
4. **Scope creep into the engine.** P0–P4 produce no model execution. That is deliberate:
   a model loop before G-P3 would hide exactly the failure we are testing for.
5. **Correction debt.** The research note's line-count and PTX-strategy errors are fixed
   in §0 of this plan; anyone reading the note first should read §0 here.

---

## 7. Rollback

- P2 alone: set `ptx_plan_lowering` back to 0 (one config line, no revert needed).
- P1/P3/P4: additive files in `briev-infer/`; deleting the repo removes the work.
- Oracle: fixtures are data; hash drift is a signal, never "update the golden".

---

## 8. Deferred (named, not planned here)

- **T2 — model end-to-end**: one 0.5–1B model, token-identical to llama.cpp on the
  oracle, then resident in VRAM against VITRIOL's tok/s.
- **T3 — memory**: per-layer KV formats, paged KV + block table, a tested state-size
  invariant (the 161 GB leak and 60–230× state bloat are the design inputs).
- **T4 — serving face**: OpenAI-compatible HTTP + VITRIOL's control plane, so Officina
  and Caduceus cannot tell the swap happened.
- **T5 — the compression thesis**: measured budget — **27B class, ≥200,000 filled tokens,
  ≥30 t/s decode, ≤11.5 GiB on a single 12 GiB card** (restated in the amendment; the
  earlier "≤16 GB across both cards" assumed pooling that `PHB` does not provide).

---

## Amendment — 2026-12-12 18:55: the corrected hardware picture

**Trigger:** the owner corrected a hardware claim in the research notes. The plan was
written against a GTX 1070 Ti; the box has **2 × RTX 3060 12 GB**. The stale fact came from
`CLAUDE.md:29`, which described the pre-2026-11 pair. Two documents and four lines of this
plan inherited the error.

### What is now canonical

`AGENTS.md` §"Host hardware (verified 2026-12-12)" is the single source: 2 × 12,288 MiB,
both **sm_86**, `PHB` topology (no NVLink), driver 620.73.04, 360 GB/s per card derived from
the reported 7,501 MHz clock. `CLAUDE.md` now points there instead of naming a card. The
Qwen3.8 Dual-GPU section is marked **HISTORICAL** — its `ts 27,21` placements describe the
asymmetric old pair and must be re-certified before use.

Full analysis: `.opencode/plans/2026-12-12-1840-hardware-correction-two-3060-architecture.md`.

### Three conclusions that change this plan

1. **The engine is at the roofline, so launch overhead is not the prize.**
   `Kintsugi-27B-12G` = 9.82 GiB; `9.82 GiB / 360 GB/s = 29.28 ms` ⇒ a **34.15 t/s**
   single-card ceiling, against a measured **34.14 t/s** lifetime average (99.97 %).
   Graph capture and arenas remain correct engineering (they make latency predictable), but
   **T1.5 as "the cheapest 20 %" is withdrawn** — that claim came from a wrong ceiling. The
   two real levers are *fewer bytes per token* and *more tokens per byte-pass*.
2. **`PHB` makes the second card a parallelism resource, not bandwidth.** ~16 GB/s
   theoretical ≈ 4 % of on-card bandwidth: tensor parallel is out, and a batch-1 layer split
   is sequential. Card 0 hosts the draft/side work.
3. **One kernel target.** sm_86 only. I5 is restated as *a plan must never select a path the
   capability DB forbids* (vacuous here, load-bearing elsewhere).

### Invariants added

- **I11 — no cross-card pooling of one token stream.** A plan may not tensor-parallelise or
  layer-split a single request across the `PHB` link; it may assign *separate* workloads to
  separate cards. *Pinned by:* `plan::rejects_phb_pooling_of_one_stream` (plan-level
  assertion) + a bench guard that refuses to emit a split plan for this topology.
- **I12 — filled depth, not window.** Every memory/latency claim records the filled token
  count; a 229,376-token window holding 2,620 tokens is the normal state, not a bug.
  *Pinned by:* `bench::row_requires_filled_depth` (extends I9).

### Gates amended

| gate | change |
|---|---|
| **G-P6** (graph capture) | kept, but demoted: it now *confirms* saturation rather than finding headroom. Per-token time split into {bytes, kernel, launch, sync}. |
| **G-P7** (product) | **a frontier, not two independent minimums** — publish `(filled depth, decode t/s, bytes/token)` and meet one of: **≥23 t/s @200k with 4-bit KV**, **≥27 t/s @200k with 2-bit KV**, **≥30 t/s with eviction / low-rank attention**. "≤16 GB across both cards" withdrawn. Arithmetic: attention reads the whole KV, so 200k filled at 19.1 KiB/token is **13.46 GiB read per token** ⇒ ≈23.5 t/s practical, and "30 t/s at 200k" is unreachable without a KV mechanism. |
| **G-P8** (new) | GPU 0's PCIe link is Gen3 under load (it reports Gen1 while idle, `gen.max = 3`). A card that stays Gen1 must not host weight streaming. Cheap, and it decides card 0's role. |

### Ordering changes

- **Withdrawn:** T1.5 as a standalone headroom tranche.
- **Promoted:** KV bytes/token (per-channel K, per-token V, per-layer formats) — previously
  tranche 3, now the first thing after end-to-end parity, because weights are at the roofline
  and KV is the only large per-token byte term left that we control.
- **Promoted:** speculation acceptance. More tokens per weight pass is the other legal way to
  move the effective roofline; it is already measured here (14.1 → 37.7 t/s).
- **Unchanged:** T1's oracle → parity → plan-flip → GEMM → FFI ladder. Nothing above removes
  the need to read the model bit-exactly.

### Documents fixed (this amendment)

- `CLAUDE.md` — the 1070 Ti line replaced with a pointer to the verified inventory.
- `AGENTS.md` — new §"Host hardware"; the Qwen3.8 Dual-GPU section retitled HISTORICAL with a
  re-certification banner; the two 1070 Ti measurement lines annotated as the previous pair.
- Research notes 1745/1810 — correction banners + corrected claims (done in the preceding turn).

### Gate status after GRIND (2026-12-12 18:45)

| gate | status | evidence |
|---|---|---|
| **G-P0** oracle | **PASS** | 3 passes, hashes identical (`8d831ab4…`); pre-run slot `1263 tok, idle`; decode mean 30.2 t/s over 8 fixtures |
| **G-P8** GPU0 link | **PASS** | Gen3 idle *and* under load; 8.6 GB/s with pageable buffers (pinned should reach ~12–13) |
| G-P1..G-P4 | open | T1 parity ladder, unaffected by the amendment |
| G-P6, G-P7 | open | G-P7 restated as the frontier above |

Two corrections the measurements forced (details in
[2026-12-12-1845-gp0-gp8-results.md](2026-12-12-1845-gp0-gp8-results.md)):

1. **"99.97 % of the roofline" was an artefact of the cumulative `/metrics` average.** Fresh
   controlled fixtures give **30.2 t/s** against a *practical* ceiling of ≈30.1 t/s (88 %
   achievable bandwidth on a 3060) — still at the roofline, but the honest statement is
   "~88 % of theoretical / ~100 % of achievable", not 99.97 % of theoretical.
2. **G-P7 was arithmetically impossible as written** (see the restatement above): attention
   reads the whole KV every token, so filled depth and t/s cannot be specified independently.

Also observed, and now the highest-value thing to measure: per-fixture decode spread
**24.6 – 40.2 t/s** on near-identical prompts. That is wider than any representation change
we could buy, and it is probably a mix of per-request fixed cost and draft acceptance — the
plan promotes speculation work on that basis, but the sweep to separate the two does not
exist yet.
