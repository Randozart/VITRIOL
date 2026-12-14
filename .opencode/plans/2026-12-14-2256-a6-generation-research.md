# After A3R: what is the next rung (research)

**Date:** 2026-12-14 22:56
**Context:** A3R shipped (briev-infer `3b7261e`, 27/27 tests): real-weight
gemma-3-1b forward, parity with llama.cpp on argmax/top-5, exact-f32
reference matched to 2e-4.
**Purpose:** ground the next step — options, what exists in the language,
what a realistic plan looks like. Nothing implemented yet.

---

## 1. Where the engine stands (one paragraph)

`a3r_prefill.bv` runs a 2-token prompt through all 26 layers of
gemma-3-1b with a 2-position per-layer KV cache (f32) and prints top-5 +
argmax. It is a complete single-shot forward pass, not yet a generator:
the KV cache is sized for exactly 2 positions (`Float[13312]`), the
per-layer loop is written once inside `foreach pos in 0..2`, and each
invocation recomputes everything from the mmap. Cost: 2.8 s for 1 token
(1.69 s layers + 1.09 s lm_head), 4.1 s for 2 tokens, scalar single
thread (pprof-free measurement by building a no-lm_head variant).

## 2. Candidate next rungs

| candidate | what | effort | value |
|---|---|---|---|
| **A6 generation** | persistent KV over N positions + greedy decode loop → token sequence == llama.cpp's | medium | high: makes it a generator, tests KV/RoPE at positions > 1 |
| **P1 performance** | faster dequant-dot (8-byte loads, dual accumulators, ...) | medium | medium: 2–4×, test runtime down |
| **A5-real governor** | Memory FSM + block table + madvise over weights/KV | medium | low for 1B (806 MB fits); matters for the 12G model |
| **12G Qwen** | 10 quant types (IQ2/IQ3/Q4_0/…), SSM layers, MTP nextn | large | high but a separate multi-session project |
| **tokenizer** | BPE/SentencePiece encode + piece decode from the GGUF token table | medium | nice-to-have (text in/out); not needed for token parity |
| **A4 PTX** | real op on device | blocked | #248 still open (`assignment to a non-field target`, runner.rs:681) |

## 3. Facts gathered for A6 (generation)

### 3.1 Reference token chain (llama.cpp, greedy)

`llama-simple -m gemma-3-1b … -n 12 "Hello"` (greedy sampler,
`examples/simple/simple.cpp:132 llama_sampler_init_greedy`) prints:

```
Hello,

I'm looking for a way to create a
```

Tokenizing that text recovers the exact generation chain:

```
[2, 9259, 236764, 108, 236777, 236789, 236757, 3182, 573, 496, 1595, 531, 2619, 496]
 ^prompt     ^token 1 (matches our a3r_prefill argmax 236764) ...
```

So the golden for prompt `[2, 9259]` with 12 generated tokens is
`[236764, 108, 236777, 236789, 236757, 3182, 573, 496, 1595, 531, 2619, 496]`.

Caveat: greedy argmax chains are sensitive to near-ties; step 1 is
already verified (236764). If a later step diverges, we record the margin
and, if it is a near-tie inside llama's own noise, shorten the claimed
prefix rather than call it a failure (same pragmatism as A3R-I6).

### 3.2 KV cache sizing / Briev array limit (probed)

`Float[425984]` × 2 (26 layers × 64 positions × 256, K and V) as
top-level arrays builds and runs (probe in `/tmp`). 64 positions cover
the 12-token generation with the 2-token prompt (14 slots used).
`Float[26*512*256]` = 3.4M floats would be 13.6 MB per array — not
needed for this rung.

### 3.3 Module imports work — engine core can be shared

Probed (briev-lang `8f98ff14b`):
- `import "lib.bv"` (same dir) and `import "sub/lib.bv"` both resolve
  **relative to the importing file**.
- module-level `let` state is visible and shared in the importer
  (`g[0]` read from both sides after a module function wrote it).
- `brievc test <dir>` collects **top-level `*.bv` only**
  (`test_runner.rs:360-380`, non-recursive) → a subdirectory such as
  `src/lib/` is not run as a test and needs no golden.

That means the ~450 lines of duplicated helpers across
`a3r_decode/meta/tlookup/ops/fwd1/prefill` can become
`src/lib/engine.bv` (ld1..ld8, gguf walk, classify, fp16, quant dots,
rmsnorm, gelu, rope, attention, g_buf + tensor-table globals), and
`a6_generate.bv` imports it. A refactor of the existing a3r tests to
import it is optional (they must keep byte-identical goldens).

### 3.4 What the decode loop adds on top of a3r_prefill

- KV arrays sized `N_LAYER * MAX_POS * 256` (MAX_POS = 64); index
  `il * (64*256) + pos*256`.
- `attention(il, pos)` already loops `0..(pos+1)` — only the KV offset
  changes.
- After the 2-token prefill: compute logits (lm_head over `HOFF`),
  argmax → `tokens[2]`; then for each step: run the 26-layer single-
  position forward at `pos = 2+step` with `tokens[pos]`, head → argmax →
  `tokens[pos+1]`.
- A one-position forward costs 2.8 s (1.69 s layers + 1.09 s head) →
  12 steps ≈ 34 s + 4 s prefill; 6 steps ≈ 21 s. A `brievc test src`
  run is currently 38 s total, so N_GEN=6 is the comfortable default
  (12 can be a second golden later, or after P1).

## 4. Proposed plan sketch (to confirm)

**A6 — generation: persistent KV + greedy decode (+ shared engine module)**

Work packages:
1. `src/lib/engine.bv` — extract the shared core (no behaviour change);
   `a3r_prefill` refactored to import it (golden must stay byte-identical).
2. `a6_generate.bv` — prompt `[2, 9259]`, prefill, then N_GEN=6 greedy
   steps; print the 6 generated ids (+ the first-token logit).
3. `a6_kv_parity.bv` — the incremental path equals a from-scratch
   prefill of the same 3 tokens (bit-identical argmax + logit delta 0).

Invariants:
- **A6-I1 (KV parity)** — logits from prefill(2)+decode(1) == logits from
  a from-scratch 3-token prefill; pinned by `a6_kv_parity.bv`.
- **A6-I2 (greedy chain)** — the 6 generated ids equal
  llama-simple's greedy chain `[236764, 108, 236777, 236789, 236757, 3182]`;
  pinned by `a6_generate.bv`.
- **A6-I3 (determinism)** — 3-run md5 per golden.
- **A6-I4 (no regression)** — `brievc test src` stays 27/27 + the 2 new
  tests after the refactor (existing goldens byte-identical).

Non-goals: sampling/temperature, tokenizer, SWA > 512, performance,
paging/governor, 12G model.

Open questions for the confirm gate:
1. Is A6 (generation) the right next rung vs P1 (performance) first?
2. N_GEN = 6 (21 s test) or 12 (38 s)?
3. Include the `src/lib/engine.bv` extraction + `a3r_prefill` refactor in
   this rung, or keep it copy-per-file for now?
