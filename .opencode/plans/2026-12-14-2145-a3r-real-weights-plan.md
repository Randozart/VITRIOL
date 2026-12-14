# A3R — real weights: gemma-3-1b token parity

**Date:** 2026-12-14 21:45
**Parent:** [2026-12-14-2115-a3-real-weights-research.md](2026-12-14-2115-a3-real-weights-research.md)
**Status:** PLAN — GRIND executed; one tolerance renegotiation pending owner sign-off (see [verification report §3](2026-12-14-2224-a3r-verification.md))
**Repo:** `~/Desktop/Projects/briev-infer` (branch `master`, HEAD `aff38e8`)
**Compiler:** `briev-lang` HEAD `8f98ff14b`, `brievc test src` = 19/19 green

---

## 1. Goal

Close the A3-I4 gap: run a **real** gemma-3-1b forward pass in Briev
(dequantized GGUF weights, no fixture) and get the **same next-token
argmax** as llama.cpp on a real prompt.

One sentence: *given token ids [2, 9259] ("Hello"), our Briev forward
produces logits that agree with `llama-debug --save-logits` within
tolerance and pick the same argmax.*

Non-goal for this plan: speed, PTX (blocked by #248), the 12G Qwen model,
KV cache/paging, tokenizer.

## 2. What the plan builds (files in `briev-infer/src/`)

All tests are `brievc test` programs (`defn main() [true][term >= 0] -> Int`
or async-node form) with sibling `<name>.golden`, like `a1_*`/`a3_*`.
`brievc test src` goes 19 → 26 tests.

| WP | file | what it proves |
|---|---|---|
| R0a | `a3r_probe_f32.bv` | f32 read via `(Load#(p,4) as Data) as Float` + store round-trip |
| R0b | `a3r_probe_fp16.bv` | fp16→f32 bit decode golden table + bit ops on loads |
| R1 | `a3r_decode.bv` | dequant of one real block of each quant type (F32/Q5_0/Q8_0/Q4_K/Q6_K) |
| R2 | `a3r_meta.bv` | GGUF metadata scalars read by key + hard-checked vs compile-time consts |
| R3 | `a3r_tlookup.bv` | one-pass tensor-table classification → per-layer offset/type arrays |
| R4 | `a3r_ops.bv` | rmsnorm / gelu / matvec primitives on a small deterministic vector |
| R5 | `a3r_fwd1.bv` | 26-layer forward for token 2 at pos 0 → `result_norm` digest + logits top-5 |
| R6 | `a3r_prefill.bv` | prompt "Hello" = tokens [2, 9259] (RoPE + causal attention) → logits top-5 + argmax |

Plus one non-test helper (GRIND-time only, not part of `brievc test`):
`briev-infer/tools/verify_logits.py` — reads llama.cpp's saved logits
`.bin`, compares against a small text dump our test emits (top-5 ids +
their logits + sum + a few sampled indices) and prints `MAX_ABS_DIFF`.

## 3. Invariants

> Property-based; each tied to the test that pins it.
> I5/I6 are the parity invariants; I1–I4 and I7 are the scaffolding.

- **A3R-I1 — metadata fidelity.** Every model dimension the engine
  compiles against (blocks, embd, ff, heads, kv heads, head dim, eps,
  rope base, swa window, vocab) equals the value read from the GGUF KV
  table. A mismatch is a hard error (non-zero exit, `META_MISMATCH`),
  never a clamp. *Pinned by `a3r_meta.bv`.*
- **A3R-I2 — dequant fidelity.** For each quant type present in the 1B
  model (F32, Q5_0, Q8_0, Q4_K, Q6_K) the decoder reproduces the
  reference dequantization (`ggml` `dequantize_row_*`) of a real block
  to ≤ 1 ulp f32. *Pinned by `a3r_decode.bv` (frozen golden) + the
  reference-oracle comparison reported in §8.*
- **A3R-I3 — tensor addressing.** The one-pass tensor-table
  classification maps every one of the 340 tensors to the same
  `(offset, type, ne0, ne1)` as `llama-gguf <model> r n`, and a lookup
  for a nonexistent name returns an error, not offset 0. *Pinned by
  `a3r_tlookup.bv` (checksum over all entries + sampled exact values).*
- **A3R-I4 — no silent fallback.** An unknown quant type id, a missing
  tensor name, or a metadata mismatch produce an explicit failure
  (exit ≠ 0 / `Err`), never a default-to-F32 or a zero-clamp. *Pinned
  by the negative checks inside `a3r_meta.bv` / `a3r_tlookup.bv`.*
- **A3R-I5 — first-token parity (pos 0).** For token id 2 at position 0
  the engine's final hidden state (`result_norm`) agrees with
  llama.cpp's `result_norm` column 0 (first-3/last-3 values + sum), and
  the logits argmax equals the reference. *Pinned by `a3r_fwd1.bv`.*
- **A3R-I6 — prefill parity (RoPE + attention).** For token ids
  [2, 9259], the last-position logits agree with
  `llama-debug --save-logits` with max |Δ| ≤ 1e-2 and the same argmax
  and top-5 ids. *Pinned by `a3r_prefill.bv` + `verify_logits.py`.*
- **A3R-I7 — determinism.** Each golden program is run 3× and produces
  byte-identical stdout (md5). *Pinned by the standard 3-run md5 check.*

Reference-only below the threshold: if the measured max |Δ| comes in
larger than 1e-2, the tolerance is **renegotiated with the owner** after
recording the measurement — not silently widened.

## 4. Model facts the code hard-codes (compile-time consts)

From the GGUF KV (`gemma3.*`) and tensor table, verified in the research
note §2:

| const | value | where it comes from |
|---|---|---|
| `N_LAYER` | 26 | `gemma3.block_count` |
| `N_EMBD` | 1152 | `gemma3.embedding_length` |
| `N_FF` | 6912 | `gemma3.feed_forward_length` |
| `N_HEAD` | 4 | `gemma3.attention.head_count` |
| `N_HEAD_KV` | 1 | `gemma3.attention.head_count_kv` |
| `HEAD_DIM` | 256 | `gemma3.attention.key_length` |
| `N_VOCAB` | 262144 | `token_embd.weight` ne1 |
| `EPS` | 1e-6 | `gemma3.attention.layer_norm_rms_epsilon` |
| `ROPE_BASE` | 1e6 | `gemma3.rope.freq_base` |
| `ROPE_BASE_SWA` | 1e4 | llama default (key absent) — `llama-hparams.h:164` |
| `SWA_WINDOW` | 512 | `gemma3.attention.sliding_window` |
| `ATTN_SCALE` | 0.0625 | `1/sqrt(HEAD_DIM)` — `gemma3.cpp:37-40` |
| `EMBD_SCALE` | 33.9411255 | `sqrt(N_EMBD)` — `gemma3.cpp:109` |
| `N_GFG` | 6912 | = N_FF (gate/up width) |

Layer type: `is_swa(il) = (il % 6) != 5` (period 6, dense first=false —
`llama-hparams.cpp:8-22`). Only matters in R6 (RoPE base per layer).

Quant block sizes (`ggml-common.h:81-106,363-410`):
`F32=4 B/elt`, `Q5_0=22 B/32`, `Q8_0=34 B/32`, `Q4_K=144 B/256`,
`Q6_K=210 B/256`. Row byte length = `ne0/block_elems*block_bytes`.
All 1B `ne0` are multiples of the block (checked: 1152, 1024, 256, 6912).

## 5. Design (Briev-specific)

### 5.1 Memory model

- **Weights never copied.** `map_ro(model)` → `Mapping { ptr: Ptr<Bit<8>>; len }`
  stays the only weight storage; access `Load#(PtrAdd#(m.ptr, off), n)`.
- **Activations are top-level `Float[N]` globals** (BSS, zero-init; local
  fixed-size arrays are still a known Briev defect — only top-level).
  ```briev
  let g_x:   Float[1152];   // running hidden state
  let g_h:   Float[1152];   // rmsnorm output / scratch
  let g_sa:  Float[1152];   // residual stream
  let g_q:   Float[1024];   // 4 heads × 256
  let g_k:   Float[256];
  let g_v:   Float[256];
  let g_ao:  Float[1152];   // attn output (Wo @ attn)
  let g_ffn: Float[6912];   // gate / up scratch
  let g_ffn2:Float[6912];
  let g_logits: Float[262144];
  ```
  `defn` helpers read/write these globals (proven pattern:
  `tests/tier1/global_array_foreach_write.bv`). No array parameters
  (not evidenced anywhere in the tier1 suite) — **probe R0a** confirms.
- **Scalar helpers:**
  ```briev
  defn f32_at(m: Mapping, off: Int) -> Float {
      term (Load#(PtrAdd#(m.ptr, off), 4) as Data) as Float;
  };
  // fp16 (block scales) — integer bit math, ~15 ops, see §5.2
  defn fp16_at(m: Mapping, off: Int) -> Float { ... };
  ```
  `Load#` zero-extends narrow loads (`intrinsics.rs:2094-2107`), so
  `Load#(p, 4)` is already in [0, 2^32) — no mask needed before the
  Data→Float bitcast. Signed int8 (Q8_0 `qs`, Q6_K `scales`) needs a
  manual sign-extend: `when b >= 128 { b = b - 256; }`.

### 5.2 fp16 → f32 (bit math; R0b pins it)

```briev
defn fp16_to_f32(h: Int) -> Float {
    let sign: Int = (h >> 15) & 1;
    let e: Int    = (h >> 10) & 31;
    let man: Int  = h & 1023;
    // e == 0, man == 0 -> ±0
    when e == 0 && man == 0 { term ((sign << 31) as Data) as Float; };
    // subnormal: normalise man to bit 10, exponent = 127 - 15 + 1 - shifts... (k+103 where k=leading bit)
    when e == 0 { ... };
    // e == 31 -> inf/nan  (sign<<31 | 255<<23 | man<<13)
    // normal  -> sign<<31 | (e+112)<<23 | man<<13
};
```
Golden table (R0b): `0x0000→0.0`, `0x8000→-0.0`, `0x3C00→1.0`,
`0xC000→-2.0`, `0x4000→2.0`, `0x3555→0.333251953125`,
`0x0001→5.960464477539063e-08`, `0x7BFF→65504.0`, `0x7C00→+inf`,
`0xFC00→-inf`, `0x0200→3.0517578125e-05`, `0x4900→10.0`.

If `Float16` casting (`(bits as Data) as Float16` → `as Float`) works,
that is an alternative — the probe records which route is used.

### 5.3 Quant decoders (R1) — exact ggml math

Functions take the byte offset of the block in the mapping and write
`block_elems` floats into a scratch (or return a scalar-accumulated
dot — see §5.6). Field offsets are relative to the block start `b`.

- **Q5_0** (22 B, 32 elts; `ggml-quants.c:500-526`): `d` at +0 (fp16),
  `qh` u32 at +2, `qs[16]` at +6. For `j` 0..15:
  `xh0 = ((qh>>j)<<4)&0x10`; `xh1 = (qh>>(j+12))&0x10`;
  `x0 = ((qs[j]&0xF)|xh0)-16`; `x1 = ((qs[j]>>4)|xh1)-16`;
  `y[j]=x0*d`, `y[j+16]=x1*d`.
- **Q8_0** (34 B, 32 elts; `:553-570`): `d` +0, `qs[32]` int8 +2;
  `y[j] = sign_extend(qs[j]) * d`.
- **Q4_K** (144 B, 256 elts; `:1529-1553`, `get_scale_min_k4` `:880-887`):
  `d` +0, `dmin` +2, `scales[12]` +4, `qs[128]` +16. 4 outer groups
  (64 elts each, `is = 0,2,4,6`, `q` advances 32 B):
  `get_scale_min_k4(is, sc)` → `(sc0,m0)`; `(is+1)` → `(sc1,m1)`;
  `y[base+l] = d*sc0*(qs[l]&0xF) - dmin*m0` (l 0..31);
  `y[base+32+l] = d*sc1*(qs[l]>>4) - dmin*m1`.
- **Q6_K** (210 B, 256 elts; `:1939-1968`): `ql[128]` +0, `qh[64]` +128,
  `scales[16]` int8 +192, `d` +208 (fp16). Two 128-elt halves
  (`n = 0,128`); for `l` 0..31 (`is = l/16`):
  `q1 = ((ql[l]&0xF)|((qh[l]>>0&3)<<4))-32`, `q2` uses `ql[l+32]`/`qh>>2`,
  `q3` uses `ql[l]>>4`/`qh>>4`, `q4` uses `ql[l+32]>>4`/`qh>>6`;
  `y[l] = d*sc[is]*q1`, `y[l+32]=d*sc[is+2]*q2`, `y[l+64]=…*q3`,
  `y[l+96]=…*q4`.
- **F32** (type 0): `f32_at(m, off)`.

### 5.4 Metadata read (R2)

Reuse the KV walker from `gguf.bv` (`find_table` + `skip_kv`), but
return the **value offset** for a named key instead of skipping:
```briev
defn find_kv(m: Mapping, n_kv: Int, key: String) -> Int;  // value offset (type at -4) or -1
```
Match the key by building its `String` with `read_name(m, off+8, klen)`
and `==` (string equality works, proven in tier1 `const_string_global`).
Read u32 (`read_u32`), f32 (`f32_at`), bool (1 byte). The test prints
all ten values and fails non-zero if any differs from the const.

### 5.5 Tensor table (R3): one pass, no 338 lookups

`find_table(m, n_kv)` gives the table start (already proven: 6512968).
Then one `foreach i in 0..n_tensors`: read the entry, build the name
(once), and classify:
- `"token_embd.weight"` → `T_EMBD`
- `"output_norm.weight"` → `T_OUTNORM`
- `starts_with(name, "blk.")` → parse the layer index from the chars
  between the first and second `.` (`byte_at(name, k)` is in
  `lib/std/byte_at.bv`), then match the suffix against the 13 layer
  kinds (`.attn_norm.weight`, `.attn_q.weight`, … `.ffn_post_norm.weight`).

Store into flat arrays: `let t_off: Int[26*13]; let t_type: Int[26*13]; let t_ne0: Int[26*13]; let t_ne1: Int[26*13];`
(kind id = a const block: K_AN=0, K_AQ=1, K_AK=2, K_AV=3, K_AO=4,
K_AQN=5, K_AKN=6, K_APN=7, K_FN=8, K_FG=9, K_FU=10, K_FD=11, K_FPN=12).
Missing entries keep offset −1 → lookup of a missing tensor is an
**error** (A3R-I4), never 0.

`a3r_tlookup.bv` prints a checksum over the classified table (sum of
offsets/types) + a few exact samples (e.g. layer 0 each kind, layer 25
each kind) that are hand-verified vs `/tmp/oracle_1b.txt`.

### 5.6 Forward pass (R5/R6)

One helper per op; all operate on the globals of §5.1:

```briev
defn rmsnorm(w_off: Int, n: Int) -> Int;    // g_h = rmsnorm(g_x) * weight[n]
defn matvec(w_off: Int, ttype: Int, rows: Int, cols: Int) -> Int; // g_y = W @ g_x_row
defn gelu_mul(g_off, u_off, n) -> Int;      // g_ffn[i] = gelu(g_ffn[i]) * g_ffn2[i]
```
`matvec` loops rows, and for each row loops blocks: decode block into
the small `g_blk[256]` scratch (via the §5.3 decoder) and accumulate
`acc += g_blk[i]*x[base+i]`. This is a literal 3-loop scalar.
(First version favours clarity; a fused accum is a later step.)

Per-layer order (R5, pos 0):
1. `rmsnorm(attn_norm)` → `g_h`
2. `matvec(q5_0, 1024×1152)` → `g_q`; `matvec(q5_0, 256×1152)` → `g_k`;
   `matvec(q8_0, 256×1152)` → `g_v`
3. per-head RMSNorm: 4 heads over 256 with `attn_q_norm` (f32 w),
   1 KV head over 256 with `attn_k_norm`
4. pos 0 → RoPE is identity (skip); scale `g_q` by 0.0625
5. attention over 1 position → `attn[h*256+i] = v[i]`
6. `matvec(q4_K, 1152×1024)` → `g_ao`
7. `rmsnorm(attn_post_norm, 1152)` on `g_ao`; `g_sa = g_x + g_ao`
8. `rmsnorm(ffn_norm, 1152)` on `g_sa` → `g_h`
9. `matvec(q5_0, 6912×1152)` → `g_ffn` (gate); `matvec(q5_0, 6912×1152)` → `g_ffn2` (up)
10. `g_ffn[i] = gelu(g_ffn[i]) * g_ffn2[i]`
11. `matvec(q6_K, 1152×6912)` on `g_ffn` → `g_ao`
12. `rmsnorm(ffn_post_norm, 1152)` on `g_ao`; `g_x = g_sa + g_ao`
13. after 26 layers: `rmsnorm(output_norm, 1152)` on `g_x` → `g_h` (= `result_norm`)
14. logits: for each `v in 0..N_VOCAB`: `g_logits[v] = dot(tok_embd row v, g_h)`
    (q8_0 rows, 36 blocks each; `tok_embd` is the tied lm_head)
15. argmax + top-5 over `g_logits` (single pass keeping 5 best)

R6 adds, for a second position (and in general for a small T):
- RoPE NEOX on `g_q` (4 heads) and `g_k` (1 head) at position p:
  `theta_scale = base^(-2/256) = base^(-1/128)`; `theta_i = p * theta_scale^i`,
  i = 0..127; pair `(x[i], x[i+128])`;
  `x'[i] = x[i]*cos(theta_i) - x[i+128]*sin(theta_i)`;
  `x'[i+128] = x[i]*sin(theta_i) + x[i+128]*cos(theta_i)`.
  base per layer: 1e6 if `il%6 == 5` else 1e4.
  `Cos#`/`Sin#` intrinsics exist (`intrinsic_signatures.rs:390-625`).
- KV: `g_kc[2][256]`, `g_vc[2][256]` (max 2 positions for R6; store
  the R6 pins only; a real KV is out of scope).
- causal attention: score[h][j] = dot(q[h], kc[j]) (q already ×0.0625),
  softmax over j ≤ p, out[h] = Σ_j softmax_j * vc[j].

### 5.7 Constants / tokens

- Single-token probe: **token id 2** (`<bos>`), position 0.
- Prefill probe: prompt `"Hello"` → **tokens `[2, 9259]`**
  (`llama-tokenize -m ~/Models/gemma-3-1b-it-Q4_K_M.gguf -p "Hello"`).
- Reference logits: `llama-debug -m <model> -p "Hello" --save-logits --logits-output-dir /tmp/llama_ref`
  → `/tmp/llama_ref/llamacpp-gemma-3-1b-it-Q4_K_M.bin` (262144 f32).
- Reference stage dumps: `llama-debug -m <model> -p "Hello" --verbose --tensor-filter "result_norm|attn_norm|ffn_geglu"`
  → prints first-3/last-3 values (`%12.4f`) + `sum = %f` for each
  matched tensor. Use for R5 (column 0) and debugging.
- The oracle binary lives at `VITRIOL/engine/build/bin/llama-debug`.

## 6. What the tests print (golden shape)

- `a3r_probe_f32`: `f32[0..3]=6.15625,21,3.78125,21 rt=OK` (exact — the
  values are binary-exact in the file).
- `a3r_probe_fp16`: a table `h=0x… v=…` for the 12 golden patterns of §5.2.
- `a3r_decode`: for one real block of each of the 4 quant types:
  a few decoded values + the block sum. Validated against the C oracle
  (§8), then frozen.
- `a3r_meta`: the 10 metadata values, `META_OK`.
- `a3r_tlookup`: `n=340 classified=340`, a checksum, and ~6 sampled
  entries printed exactly; `lookup_missing=-1`.
- `a3r_ops`: rmsnorm/gelu/matvec on a small closed-form vector.
- `a3r_fwd1`: `result_norm` sum + samples (col 0), logits sum, top-5
  `(id:logit)`, `argmax=…`.
- `a3r_prefill`: same for the last position of [2, 9259].

Float printing uses the language's standard `{}` formatting; goldens
are frozen from a verified run (the determinism pin, A3R-I7).

## 7. Risks & rollbacks

| Risk | Mitigation |
|---|---|
| array/`defn` global access doesn't behave as expected | R0a is the probe; fall back to `Ptr<Bit<8>>` + `f32_at` for everything (slower, same semantics) |
| 262144-float static array too big for codegen | R0a allocates a `Float[262144]` and touches both ends; if it fails use `Alloc#` + pointer indexing |
| forward pass too slow (> a few minutes) | R0 measures a 10M-MAC matvec; if slow, optimise the inner loop (8-byte loads, fewer bounds) before R5; the *result* is identical |
| logits delta > 1e-2 | record the max |Δ|, then renegotiate §3 I6 with the owner (never widen silently). The likely cause is llama.cpp's q8-quantised activation dots vs our exact f32 dequant-dot |
| fp16 subnormal / inf corners | R0b's golden table includes both |
| per-head q/k norm shape mistakes | `Qcur_normed` dump from llama-debug (`--tensor-filter Qcur_normed`) |
| RoPE wrong pairing (pos 0 passes) | R6 is mandatory; NEOX pairs (i, i+128), never (2i, 2i+1) |
| giant-array `foreach` miscompile (Briev) | existing `a2`/loop tests; fall back to block loops with fewer iterations per node if needed |

Rollback: each WP is a separate commit; a failing higher rung never
reverts a lower one (R1–R3 stand alone as unit pins).

## 8. Reference oracle for R1 (dequant)

`llama-debug` does not print quantized tensors, and libggml does not
export `dequantize_row_*` symbols. The plan's oracle is therefore a **small
C harness compiled from the tree's `ggml/src/ggml-quants.c`**
(`dequantize_row_q5_0:500`, `q8_0:553`, `q4_K:1529`, `q6_K:1939`)
that reads a tensor's bytes from the GGUF and prints the decoded floats.
Exact build command is a GRIND detail; if that proves awkward the
fallback is the intermediate-tensor dump (`attn_norm`, `result_norm`,
`ffn_geglu`) — coarser but sufficient to localise a decode bug.

Evidence goes into a short report: `.opencode/plans/2026-12-14-a3r-verification.md`
(values + max |Δ|).

## 9. Commit plan

1. `R0a/R0b` probe + goldens — commit `a3r: f32/fp16 probe`
2. `R1` decode + golden — commit `a3r: quant block decode`
3. `R2` metadata + golden — commit `a3r: gguf metadata read`
4. `R3` tensor table + golden — commit `a3r: tensor table classification`
5. `R4` ops + golden — commit `a3r: rmsnorm/gelu/matvec`
6. `R5` forward + golden — commit `a3r: single-token forward parity`
7. `R6` prefill + golden — commit `a3r: prefill parity (rope+attention)`
8. verification report — commit `a3r: verification evidence`

Each commit: `brievc test src` green (count grows 19→25), 3-run md5 on
the new golden.

## 10. Non-goals (again, explicit)

- no performance claim; no t/s; no threading
- no PTX / no A4 (blocked by #248: `assignment to a non-field target`
  at `runner.rs:681`)
- no KV cache / no paging (R6 recomputes 2 positions)
- no tokenizer; test inputs are token ids
- no 12G Qwen model (10 quant types, ssm/mtp)
- no change to the A1 fixture tests or the A1 Backend trait (the trait
  gets a real op only after the scalar path is green)

## 11. Confirm gate — what to approve

1. **Scope**: R0–R6 as written (recommended — R6 is what proves RoPE
   and attention; a position-0-only run can pass with broken RoPE).
2. **Test layout**: new files `a3r_*.bv` + `.golden` in
   `briev-infer/src/` (7 tests), plus `briev-infer/tools/verify_logits.py`.
3. **Parity threshold**: max |Δlogit| ≤ 1e-2 + identical argmax + same
   top-5 for prompt "Hello" ([2, 9259]).
4. **Oracle for R1**: small C harness from `ggml-quants.c` (fallback:
   intermediate tensor dumps).
