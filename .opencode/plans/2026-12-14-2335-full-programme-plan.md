# Programme plan — "all of it": perf, tokenizer, long context, governor, 12G model

**Date:** 2026-12-14 23:35
**Status:** DONE (P1, A7, A8, A5R) · Q12 PARTIAL — see [verification](2026-12-15-0040-full-programme-verification.md)
**Repo:** `briev-infer` (HEAD `22892bb`, 29/29), `briev-lang` `8f98ff14b`

One programme, five phases in dependency order, plus one blocked item:

```
P1  performance      (makes every later test affordable)
A7  tokenizer        (decode + SPM-BPE encode → text in / text out)
A8  long context     (KV MAX_POS 512 + sliding-window mask)
A5R governor/paging  (madvise-windowed weights + RSS budget, identical logits)
Q12 12G Qwen         (new quant decoders → metadata → hybrid SSM+attn forward)
A4  PTX              BLOCKED on upstream #248 (not scheduled)
```

Each phase ends with its own commit(s) and a green `brievc test src`.

---

## Phase P1 — performance

**Goal:** 2–4× faster matvec; `a6_generate` 24 s → ≤ 12 s, `a3r_fwd1` 2.8 s → ≤ 1.4 s, suite 79 s → ≤ 45 s.

**Current measurements:** 1.0 G MAC / token = 2.79 s → layers 698 M MAC @ 413 M MAC/s (1.69 s), lm_head 302 M MAC @ 277 M MAC/s (1.09 s). Compiler flags are already `-O3 -flto -march=x86-64-v3` (AVX2+FMA), so gains must come from code shape:

- **WP P1.1 — wide loads.** q8_0/q5_0 read 1 byte per element via `Load#`; load 8 `qs` bytes with one `ld8` and unpack with shifts/masks (q6_K: restructure the `l` loop in 8-wide chunks over `ql[l]`, `ql[32+l]`, `qh[l]`). 4–8× fewer loads.
- **WP P1.2 — independent accumulators.** two accumulators per dot to break the FMA dependency chain (and/or split the block loop in two).
- **WP P1.3 — measure & pick.** build a no-lm_head variant and time per-op; keep only what helps. Record before/after table (like the A3R verification §).

**Invariants**
- **P1-I1 — numeric equivalence.** After the change the exact-math logits stay within 1e-4 absolute of the pre-P1 dump (saved before the change); `a6_generate` `chain_bad=0` (llama chain preserved); `a3r_fwd1` top-5 unchanged (argmax 1106); `a6_kv_parity` `KV_PARITY=true`. *Pinned by the re-frozen goldens + the pre/post logits diff.*
- **P1-I2 — determinism.** 3-run md5 == golden for `a3r_fwd1`, `a3r_prefill`, `a6_generate`, `a6_kv_parity` after re-freezing.
- **P1-I3 — speed.** `a6_generate` wall time ≤ 12 s and `a3r_fwd1` ≤ 1.4 s (2× floor, measured 3×).
- **P1-I4 — parity tests unchanged.** `brievc test src` 29/29 (goldens re-frozen where float sums moved).

**Note:** goldens whose printed float sums change are re-frozen (the golden pins determinism; parity claims re-checked against llama via `verify_logits.py`).

---

## Phase A7 — tokenizer

**Goal:** text → token ids and token id → text, matching llama.cpp (`llama-tokenize`).

**Data in the GGUF:** `tokenizer.ggml.tokens` (array of 262 144 strings), `tokenizer.ggml.scores` (f32[262 144]), `tokenizer.ggml.token_type` (i32[262 144]), `tokenizer.ggml.model = "llama"` (SPM), `bos=2`, `eos=106`, `unk=3`, `add_bos_token=true`, `add_space_prefix=false`.

- **WP A7.1 — token table walk.** `tok_find_kv` → array value offset; one pass builds `tok_off: Int[262144]`, `tok_len: Int[262144]` (4 MB globals; probed class of array OK).
- **WP A7.2 — decode** (`a7_tok_decode.bv`): `id → piece String` (copy bytes, ▁ handling per llama, byte-token `<0xXX>` display). Test ids: the generated chain `[9079, 236761, 108, 818, 7488, 3207]`, `236764` (`,`), `108` (`\n\n`), a byte token, plus a hash/len summary over the whole vocab.
- **WP A7.3 — encode** (`a7_tok_encode.bv`): SPM-BPE like `llama-vocab.cpp` `llm_tokenizer_spm_session`:
  normalise (spaces → ▁), split into UTF-8 chars, bigram merge ordered by token score (priority queue), fallback to byte tokens; needs a string→id map (open-addressed hash table over the 262 144 pieces, e.g. `Int[524288]` + a hash of the piece bytes).
  Tests: `"Hello"` → `[2, 9259]`, `"The capital of France is"` → `[2, 818, 5279, 529, 7001, 563]`, `"Hello, world!"`, a string with a newline — equal to `llama-tokenize`.
- **WP A7.4 — wire** (`a7_gen_text.bv`, optional): prefill+generate prints decoded text of the 6 generated tokens (`" Paris.\n\nThe largest"`).

**Invariants**
- **A7-I1 — decode parity:** `decode(id)` equals llama's piece for every tested id; the vocab summary (e.g. sum of piece lengths over all 262 144 ids) equals the llama-derived value. *Pinned by `a7_tok_decode.bv`.*
- **A7-I2 — encode parity:** `encode(text) == llama-tokenize(text)` for each sample string (incl. the BOS prefix and byte fallback). *Pinned by `a7_tok_encode.bv`.*
- **A7-I3 — round-trip:** `decode(encode(text))` round-trips the sample strings. *Pinned by `a7_tok_encode.bv`.*
- **A7-I4 — determinism** (3-run md5).

---

## Phase A8 — long context

**Goal:** KV cache sized for the gemma3 sliding window (512 positions) and the SWA mask implemented; short-context results unchanged.

- **WP A8.1 — MAX_POS 64 → 512.** `g_kc`/`g_vc` = `Float[3407872]` each (13.6 MB; **probed OK**); stride `il*131072 + pos*256`.
- **WP A8.2 — SWA mask.** gemma3: layers with `il % 6 != 5` are SWA (window 512, base 1e4); `il % 6 == 5` global (base 1e6). Attention lower bound `lo = max(0, pos + 1 - 512)` for SWA layers, 0 for global. Before pos 512 this is identity → old goldens unchanged.
- **WP A8.3 — tests.**
  - `a8_swa_mask.bv`: fill the KV arrays with a synthetic pattern, run `attention(il,pos)` at the boundary (pos 510/511/512/513) and assert a token placed before the window is excluded for SWA layers and included for the global layer (checked by the returned attention output).
  - `a8_long.bv`: a ~16-token prompt prefill → top-5/argmax vs llama `--save-logits` (this works before 512 too; exercises multi-position prefill beyond a6's 6 tokens). Run length after P1: ≈16×0.5 s + 1.5 s ≈ 10 s.

**Invariants**
- **A8-I1 — short-context invariance:** for every existing test (pos < 512) the goldens are byte-identical after the change.
- **A8-I2 — window correctness:** at pos ≥ 512 SWA layers ignore positions < pos-511 and global layers do not; pinned by `a8_swa_mask.bv`.
- **A8-I3 — long prompt parity:** 16-token prompt argmax/top-5 identical to llama (`a8_long.bv`).
- **A8-I4 — determinism.**

**Non-goal of A8:** a full 513-position prefill (costs minutes even after P1) — covered by the mask unit test; can be added later as an opt-in run.

---

## Phase A5R — memory governor / paging

**Goal:** run the forward with a bounded resident weight window (madvise) and prove logits unchanged; close the gap between the `a5_governor` sim and the real engine.

- **WP A5R.1 — per-layer window.** Before layer `il`: `advise(m, range(il+1), MADV_WILLNEED)`; after layer `il`: `advise(m, range(il-1), MADV_DONTNEED)`. `advise` + `MADV_DONTNEED=4`/`MADV_WILLNEED=3` exist in `lib/std/os/mem.bv` (M1 lane).
- **WP A5R.2 — RSS metric.** read `/proc/self/statm` (or `/proc/self/status` VmRSS) in-program; print RSS before, peak, after each phase.
- **WP A5R.3 — test** `a5r_paged.bv`: single-token forward (R5 path) with paging on vs off → identical logits (sum/argmax/top-5) and RSS samples showing the drop.
- **A5R.4 (state machine)** — optional: track each layer-window via the `a1_memory` transition predicate (`legal(from,to)`) and print the counts (7 legal / 6 refused asserts).

**Invariants**
- **A5R-I1 — paged == unpaged:** logits bit-identical (same sum/argmax/top-5) with paging on and off.
- **A5R-I2 — resident window bounded:** RSS while paging stays under a threshold (e.g. ≤ 400 MB; the model is 806 MB), and RSS drops after `MADV_DONTNEED` (the eviction is real). *Pinned by `a5r_paged.bv`.*
- **A5R-I3 — determinism.**

---

## Phase Q12 — the 12G Qwen model (`qwen35`)

**Goal:** first-token parity for the real 27B model (`~/Models/Qwen3.8-27B-GSQ-RCO-BuffedMod-IQ3_S_XL-mtp-Q6K.gguf`).

**Facts gathered (metadata dump):** arch `qwen35`; 65 layers; embd 5120; ff 17408;
head 24 / kv 4; key/value len 256; rope base 1e7, `rope.dimension_count` 64,
`rope.dimension_sections [11,11,10,0]`; `full_attention_interval 4` (every 4th
layer full attention, others linear/SSM); `ssm.conv_kernel 4`, `ssm.state_size 128`,
`ssm.group_count 16`, `ssm.time_step_rank 48`, `ssm.inner_size 6144`.
Tensor types (counts): F32 360, Q2_K 13, Q4_K 38, Q6_K 9, IQ2_XXS 5, IQ2_XS 9,
IQ3_XXS 78, IQ3_S 144, IQ2_S 17, IQ4_XS 96, IQ1_M 1, BF16 96.
Reference graph: `engine/src/models/qwen35.cpp` (791 lines) + `qwen35-mtp.cpp`.

- **WP Q12-A — decoders** (11 formats): Q2_K, IQ2_XXS, IQ2_XS, IQ2_S, IQ3_XXS,
  IQ3_S, IQ4_XS, IQ1_M, BF16 (+ existing Q4_K, Q6_K, F32). Reference
  `ggml-quants.c` + the codebook tables (iq2xxs_grid, iq3xxs_grid, kvalues_iq4nl, …).
  Extend `tools/dequant_oracle.c`; test one real block per type → golden +
  oracle diff ≤ 1 ulp.
- **WP Q12-B — metadata + tensor classification**: qwen35 keys, per-layer tensor
  names (`attn_qkv`, `attn_gate`, `ssm_alpha/beta/out`, `ffn_*`, `nextn.*`).
- **WP Q12-C — forward**: hybrid layer (gated-delta-net / linear-attention for
  `il % 4 != 3`, full attention with qkv+gate for `il % 4 == 3`), RoPE per
  `rope.dimension_sections`; MTP (`nextn`) layers excluded from the plain
  forward. Test: single-token (BOS) forward → argmax/top-5 vs llama
  `--save-logits` with tolerance (same renegotiated rule as A3R-I6).
- **WP Q12-D — perf sanity**: 27B → ~27 G MAC/token; measured and reported
  (expect ~20–60 s/token after P1 — a single parity run is minutes).

**Invariants**
- **Q12-I1 — decode parity per new type** (≤ 1 ulp vs ggml `dequantize_row_*`)
  — pinned by a per-type block test + the oracle.
- **Q12-I2 — metadata/tensor table** = independent GGUF parse (as R2/R3).
- **Q12-I3 — first-token parity** (argmax identical, top-5 agreement, logits
  within llama's own spread) — pinned by `q12_parity.bv`.
- **Q12-I4 — determinism.**

**Risk:** the biggest phase — the SSM/delta-net forward is the hard part; split
into Q12-A/B (mechanical) and Q12-C (architecture) checkpoints.

---

## Phase A4 — PTX (BLOCKED, not scheduled)

Upstream issue **#248** is still open: the ptx build exits non-zero after
writing the `.ptx` (`assignment to a non-field target`, `runner.rs:681` — host
body assigns an array element). Re-check when `briev-lang` moves past
`8f98ff14b`. No work in this programme.

---

## Programme invariants (apply to every phase)

- `brievc test src` green at every commit; the test count only grows
  (29 → 33 by A7/A8/A5R, more for Q12).
- Every new test has a `.golden`; deterministic across 3 runs (md5 pinned).
- Existing A3R/A6 parity claims stay true after each phase (argmax / chain /
  KV parity).
- No silent fallback: unknown quant type / missing tensor / missing KV key →
  hard failure.
- Commit per work package; the verification evidence goes in a per-phase
  `.opencode/plans/` note.

## Stop rules

- After each phase: report the measured numbers and commit; continue to the
  next phase in the same GRIND run.
- If a phase's invariant cannot be met without contradicting an earlier one,
  stop and report (e.g. P1 numeric drift beyond 1e-4).
- Q12 is large: if Q12-A/B finish and Q12-C looks multi-session, stop after
  reporting what landed.

## Confirm gate

1. Phase order `P1 → A7 → A8 → A5R → Q12` (A4 blocked) — confirm.
2. P1 target 2× (`a6_generate` ≤ 12 s) — confirm/set another bar.
3. A8: 512-position SWA covered by a mask unit test + a 16-token prefill parity
   (not a full 513-token prefill) — confirm.
4. Q12: stop after Q12-A/B if Q12-C is too large? or push through?
