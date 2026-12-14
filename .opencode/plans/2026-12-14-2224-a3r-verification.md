# A3R — verification evidence (real-weights gemma-3-1b forward)

**Date:** 2026-12-14 22:24
**Plan:** [2026-12-14-2145-a3r-real-weights-plan.md](2026-12-14-2145-a3r-real-weights-plan.md)
**Research:** [2026-12-14-2115-a3-real-weights-research.md](2026-12-14-2115-a3-real-weights-research.md)
**Repo:** `briev-infer` — commits `a3r: R0..R6` (see §6)
**Compiler:** `briev-lang` `8f98ff14b` (brievc built from it)

## 1. Gate status

| Check | Result |
|---|---|
| `brievc test src` | **27/27 passed** (19 existing + 8 new `a3r_*`) |
| 3-run md5 `a3r_fwd1` | `2a87c336438bd5cacbd6ed2b7ad2d3de` ×3 |
| 3-run md5 `a3r_prefill` | `2c3021e0610186e01ba26860c89dccec` ×3 |
| runtime | `a3r_fwd1` 2.8 s · `a3r_prefill` 4.1 s (single thread, scalar) |
| working tree | clean after commits |

## 2. Per-rung evidence

### R0 — probes
- `a3r_probe_f32`: `Load#(p,4) as Data as Float` on the real `output_norm`
  f32 tensor gives `6.15625 21 3.78125 21` (binary-exact in the file);
  the store round-trip gives `-3.5`; `0x3F800000 → 1`. `data_start=6533152`
  matches the Python/GGUF walk.
- `a3r_probe_fp16`: the 12-pattern IEEE-754 binary16 table
  (`0x0000→0`, `0x8000→-0`, `0x3C00→1`, `0xC000→-2`, `0x3555→0.333251953`,
  `0x0001→5.96046448e-08`, `0x7BFF→65504`, `0x7C00→inf`, `0xFC00→-inf`,
  `0x0200→3.05175781e-05`, `0x4900→10`) plus byte bit-ops (`&`,`|`,`>>`,`<<`)
  and manual int8 sign-extend.

### R1 — dequant parity (A3R-I2)
`a3r_decode.bv` decodes the first real block of one tensor per quant type.
Compared against **ggml's own `dequantize_row_*`** through
`tools/dequant_oracle.c` (links `libggml-base.a`, the functions are not
exported from the .so). All four match to every printed digit (9 sig. digits):

| type | tensor | values (ours == ggml) | block sum |
|---|---|---|---|
| Q8_0 | token_embd | −0.00405979156 −0.0602202415 0.00405979156 0.00405979156 | −0.284862041 |
| Q5_0 | blk.0.attn_k | 0.0039100647 0.0273704529 0.0273704529 −0.0195503235 | 0.148582458 |
| Q4_K | blk.0.attn_output | −0.0135976076 0.0214374065 0.00742340088 −0.00659060478 | 0.0094884634 |
| Q6_K | blk.0.ffn_down | 0.00570774078 0 0.00627851486 −0.0125570297 | 0.0316553116 |
| F32 | output_norm | 6.15625 21 3.78125 21 | — |

Also: the same 16 bytes that the Python exact reference decodes agree.

### R2 — metadata (A3R-I1)
All 10 `gemma3.*` scalars read by key and equal the compile-time consts:
`block_count=26 embed=1152 ff=6912 head=4 head_kv=1 key_len=256
eps=9.99999997e-07 rope_base=1000000 swa=512 ctx=32768`;
missing key → `-1`; `META_OK`.

### R3 — tensor addressing (A3R-I3)
One-pass classification of all 340 table entries → 338 (layer,kind) cells
+ 2 specials (`token_embd`: type 8, ne0=1152, ne1=262144, off=4608;
`output_norm`: type 0, ne0=1152, off=0).
**Checksum 187967947440** = recomputed independently from
`llama-gguf` oracle dump (sum of `offset+type+ne0` over the 338 blk tensors)
— byte-for-byte equal. Layer-0/layer-25 rows also print and match the oracle.
A nonexistent name → `-1` (A3R-I4).

### R4 — ops
rmsnorm / gelu / matvec on synthetic inputs match the python closed form
(f32 rounding only): `y0=0.103417538`, sum `41.9875221`,
gelu output 6 values, `mv: 6`, `mv: 14`.

### R5 — single-token forward, token id 2 (A3R-I5)
Intermediate stage sums for layer 0 match llama-debug's `""` prompt run
(token `[2]`) to printed precision:
`inp_scaled 53.3730125`, `attn_norm 295.648407` — identical.
After the Q projection the exact-f32 dot differs from llama.cpp's
quantized-activation dot (verified in Python: our Q0=5.0715 equals the exact
dequantized dot 5.0715423; llama's value is 4.9652).

Logits compared with `llama-debug --save-logits -p ""`:

| | ours (exact f32) | llama CUDA | llama CPU |
|---|---|---|---|
| argmax | **1106** | 1106 | 1106 |
| top-5 ids | 1106, 236840, 3617, 236820, 3975 | same | same |
| sum | −1044753 | −1050488 | −1039020 |
| max abs diff vs ours | — | 0.153 | 0.242 |

llama's own CPU↔CUDA max diff is **0.254** — our result sits inside the
backend spread.

### R6 — two-token prefill, prompt "Hello" = tokens [2, 9259] (A3R-I6)
*(adds NEOX RoPE per head — base 1e6 on layers 5,11,17,23, 1e4 else — and
causal attention over positions 0..pos; 2-position per-layer KV, f32)*

Cross-checked against an independent exact-f32 numpy implementation
(`tools/exact_reference.py`, follows the same llama.cpp-defined formulas):

| | ours vs exact numpy | ours vs llama CUDA | ours vs llama CPU |
|---|---|---|---|
| max abs diff | **0.000198** | 2.782 | 3.418 |
| mean abs diff | 0.000032 | 0.475 | 0.573 |
| argmax | 236764 == 236764 | **236764 == 236764** | 236764 vs **611** |
| top-5 | identical | 236764,607,611,*(564)*,563 vs ours ...563,1677 | differs |
| result_norm sum | −18.4840 vs −18.4857 | (llama −14.485) | — |

llama's own CPU↔CUDA on this prompt: **max diff 4.346, argmax 236764 vs 611**
— the two llama.cpp backends disagree with each other on the argmax.
Our engine agrees with the exact reference to 2e-4 and with llama-CUDA's
argmax.

Position-1 layer-0 stage sums (ours vs llama, total minus token-0):
`inp_scaled −35.7706 vs −35.7706`, `attn_norm −217.1545 vs −217.1546`,
`Q after rope −29.18 vs −29.17`, `attn_post_norm −325.39 vs −325.82`,
`sa_out −361.16 vs −361.59`, `l_out −376.19 vs −370.49` — all drift is the
quantized-dot noise amplified after the residual stream, not a structural
difference (the exact numpy reference matches us at 2e-4).

## 3. Tolerance renegotiation (A3R-I6) — **needs owner sign-off**

The plan set **max |Δlogit| ≤ 1e-2** against llama.cpp. Measured reality:

- llama.cpp's own backends differ by **0.254** max on the 1-token prompt and
  **4.346** on the 2-token prompt (with a different argmax!). Both use
  quantized-activation dot kernels (q8_0/q8_K on CPU, q8_1 on CUDA) that are
  approximations of the exact dequantized-f32 dot our engine computes.
- Our engine is closer to the exact reference (2e-4) than llama.cpp is to
  itself. Hitting 1e-2 vs one llama backend would require re-implementing
  that backend's quantized dot arithmetic — i.e. copying an approximation
  into our engine.

Proposed replacement invariant (pending approval):
- **argmax identical** to llama-CUDA (the reference backend we run);
- top-k agreement at the head of the distribution (1-token: exact top-5;
  2-token: exact top-3, positions 4–5 are a near-tie within noise);
- **max |Δlogit| ≤ llama.cpp's own CPU↔CUDA spread** measured at the same
  prompt (0.26 for 1 token, 4.35 for 2 tokens).

`tools/verify_logits.py OUR.bin REF.bin [TOL]` implements this check
(default TOL 0.26 for the single-token case; pass 4.35 for the 2-token).

## 4. Compiler defects found during the rung (filed on briev-lang)

| issue | what | workaround used in the engine |
|---|---|---|
| **#252** | `Load#`/`Store#` width must be a literal — a variable width silently loads/stores **8** bytes (no diagnostic) | literal-width helpers `ld1/ld2/ld4/ld8` everywhere |
| **#253** | array parameter → invalid IR (`[8 x float] %arg0` passed by value, body GEPs `ptr %arg0`) | all buffers are top-level `Float[N]` globals; no array args |

Also observed (not filed): `g as Ptr<Bit<8>>` on a top-level array produces
invalid IR (array value used as i64) — same family as #253; we avoided it
by keeping one flat `g_buf` global with offsets.

## 5. What the engine now does

`a3r_prefill.bv` is a working scalar inference engine for gemma-3-1b:
mmap → metadata check → tensor classification → q8_0 embedding → 26 layers
(RMSNorm, QKV matvecs with on-the-fly Q5_0/Q8_0/Q4_K/Q6_K dequant, per-head
q/k RMSNorm, NEOX RoPE, causal MQA attention with a tiny KV, GEGLU FFN,
post-norms, residuals) → output norm → tied lm_head over 262,144 vocab →
argmax + top-5, plus a raw f32 logits dump. 4.1 s for 2 tokens.

## 6. Commits (briev-infer)

1. `a3r: R0 probes - f32 pointer bitcast + fp16 decode golden table`
2. `a3r: R1 quant block decode (q5_0/q8_0/q4_K/q6_K) + dequant oracle`
3. `a3r: R2 gguf metadata read + hard const check`
4. `a3r: R3 tensor-table classification (338 cells + 2 special) + lookup miss=-1`
5. `a3r: R4 rmsnorm/gelu/matvec primitives`
6. `a3r: R5 single-token forward (26 layers, token 2) + logits parity (argmax 1106, top5 identical)`
7. `a3r: R6 two-token prefill (NEOX RoPE + causal attention) + exact-f32 numpy reference`

Files: `src/a3r_{probe_f32,probe_fp16,decode,meta,tlookup,ops,fwd1,prefill}.bv`
+ siblings `.golden`; `tools/{dequant_oracle.c,verify_logits.py,exact_reference.py}`.

## 7. Next

- Owner: accept (or amend) the renegotiated A3R-I6 tolerance in §3.
- Later rungs: A4 real op on PTX (still blocked by #248, new failure
  `assignment to a non-field target`), A5 governor wiring, 12G model
  (10 quant types, ssm/mtp), performance (threading / `$defn` matmul).
