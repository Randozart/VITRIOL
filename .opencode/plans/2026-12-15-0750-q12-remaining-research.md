# Q12 completion — research (remaining IQ decoders + qwen35 hybrid forward)

**Date:** 2026-12-15 07:50
**Context:** `briev-infer` 36/36 green (after P1/A7/A8/A5R + Q12-B + Q12-A partial).
Q12-A remaining: 6 decoders. Q12-C: the qwen35 hybrid forward.
**Reference:** `engine/ggml/src/ggml-quants.c`, `ggml-common.h`,
`engine/src/models/qwen35.cpp`, `delta-net-base.cpp`, `ggml-cpu/ops.cpp`.

---

## 1. Remaining IQ decoders (Q12-A2)

All block sizes for QK_K=256; grids from `ggml-common.h` (all little-endian
byte arrays via `(const uint8_t *)(grid + idx)`):

| type | block B | layout (offsets) | dequant (ggml-quants.c) |
|---|---|---|---|
| IQ2_XXS (16) | 66 | d fp16 @0, qs u16[32] @2 | `:3151`: per ib32 (8): aux32=qs[4ib32..4ib32+3]; `db=d*(0.5+(aux32[1]>>28))*0.25`; 4 grids `aux8[l]` (bytes of aux32[0]); signs `ksigns_iq2xs[(aux32[1]>>7l)&127]`; 8 out each: `db*grid[j]*(sign bit j ? -1:1)` |
| IQ2_XS (17) | 74 | d @0, qs u16[32] @2, scales u8[8] @66 | `:3179`: `db0=d*(0.5+(sc&15))*0.25`, `db1=d*(0.5+(sc>>4))*0.25`; per l 0..3: grid `iq2xs_grid[qs[4ib32+l]&511]`, signs `ksigns_iq2xs[qs>>9]`; 8 out, `db[l/2]` |
| IQ2_S (22) | 82 | d @0, qs u8[64] @2, qh u8[8] @66, scales u8[8] @74 | `:3206`: signs = `x.signs` (part of qs: `qs + QK_K/8`); per l: grid idx `qs[l] \| (qh[ib32] << (8-2l) & 0x300)`, `dl=db[l/2]`, signs `signs[l]` |
| IQ3_XXS (18) | 98 | d @0, qs u8[96] @2 (= 3·QK_K/8) | `:3238`: `scales_and_signs = qs + QK_K/4` (offset 64 within qs); aux32 = that u32; `db=d*(0.5+(aux32>>28))*0.5`; per l: two grids from `qs[2l], qs[2l+1]` (u32 grid, 4 bytes each); signs `(aux32>>7l)&127`; 4+4 out |
| IQ3_S (21) | 110 | d @0, qs u8[64] @2, qh u8[8] @66, signs u8[32] @74, scales u8[4] @106 | `:3270`: ib32 step 2: `db1=d*(1+2*(sc&15))`, `db2=d*(1+2*(sc>>4))`; grid idx `qs[2l] \| (qh[0]<<(8-2l)&256)` / `(qh[0]<<(7-2l)&256)`; u32 grid (4 bytes); signs `signs[l]` (kmask j) and `signs[l]` again for j+4 |
| IQ1_M (29) | 56 | qs u8[32] @0, qh u8[16] @32, scales u8[8] @48 | `:3338`: scale.u16 assembled from 4 u16 of `scales`: `(sc[0]>>12)\|((sc[1]>>8)&0xf0)\|((sc[2]>>4)&0xf00)\|(sc[3]&0xf000)` → fp16 d; `dl1=d*(2*((sc[ib/2]>>(6*(ib%2)))&7)+1)`, `dl2=d*(2*((sc[ib/2]>>(6*(ib%2)+3))&7)+1)`; idx = `qs[k] \| ((qh[..]<<(8 or 4)) & 0x700)`; delta ±0.125 (`IQ1S_DELTA`); grid `iq1s_grid[idx]` (8 signed bytes: `sign_extend(byte) + delta`) |

Tables (sizes; store as top-level `Int[...]` arrays ≤ 16 KB each, ~33 KB total
— fits well under the 8 MB state limit):

| table | size | elements |
|---|---|---|
| `kmask_iq2xs` | 8 | 1,2,4,…,128 |
| `ksigns_iq2xs` | 128 | sign bit masks |
| `iq2xxs_grid` | 256 | u64 (8 bytes = 8 grid values) |
| `iq2xs_grid` | 512 | u64 |
| `iq2s_grid` | 1024 | u64 |
| `iq3xxs_grid` | 256 | u32 (4 bytes = 4 grid values) |
| `iq3s_grid` | 512 | u32 |
| `iq1s_grid` | 2048 | u64 (8 signed bytes) |

`IQ1S_DELTA = 0.125` (ggml-common.h:1173).

Real test blocks (first tensor per type in the 12G file, absolute offsets):
IQ2_XXS `blk.0.ffn_up` @1560102976 · IQ2_XS `blk.0.ffn_gate` @1534339136 ·
IQ3_XXS `blk.1.attn_gate` @1600961472 · IQ3_S `blk.1.attn_qkv` @1613024192 ·
IQ2_S `token_embd` @1053960256 · IQ1_M `blk.13.ffn_gate` @3425231680.
Oracle: extend `tools/oracle12.c` with `dequantize_row_iq*`.

## 2. qwen35 forward (Q12-C)

**Model:** 64 main layers (`qwen35.block_count` = 65 incl. the MTP block
`blk.64.*` — not executed in the main pass), embd 5120, ff 17408, vocab 248320,
head 24 / kv 4, head_dim 256, eps 1e-6, rope base 1e7, rope_dim 64,
sections [11,11,10,0], IMROPE (llama-model.cpp:2915ff) — at pos 0 RoPE is
identity.

**Layer pattern:** `is_recr(i) = (i+1) % 4 != 0` → layers 3,7,…,63 are full
attention (16), the other 48 are gated-delta-net (SSM). Every layer:
`cur = rmsnorm(x, attn_norm)` → attention/linear → `cur += x` →
`post = rmsnorm(cur, attn_post_norm)` → `ffn(post)` → `cur += ffn_out`.
FFN (all layers): SwiGLU — `silu(ffn_gate @ x) * (ffn_up @ x)` → `ffn_down`
(5120→17408→17408→5120).
Output: `rmsnorm(output_norm)` → `output.weight` (5120×248320, Q6_K; NOT
tied to token_embd).

### 2.1 Attention layer (`qwen35.cpp:338-424`)

- `attn_q` 5120→12288 = 24 heads × 512 **[q(256) | gate(256)] interleaved per
  head**; `attn_k` 5120→1024 (4 kv heads × 256); `attn_v` 5120→1024.
- per-head RMSNorm of q (attn_q_norm, 256) and k (attn_k_norm, 256);
  RoPE on q and k (n_rot 64, sections, IMROPE).
- GQA 24 q / 4 kv (6:1), causal, softmax scale `1/sqrt(256) = 0.0625`
  (`f_attention_scale` default 0 → 1/sqrt(head_dim)).
- output (6144) multiplied by `sigmoid(gate)` (gate = the second 256 of each
  head's 512 slice) → `attn_output` 6144→5120.

### 2.2 Gated-delta-net layer (`qwen35.cpp:426-593` + `delta-net-base.cpp:534`)

- `attn_qkv` 5120→10240 = q(16×128) + k(16×128) + v(48×128) (d_inner 6144 = 48×128;
  d_state 128; n_group 16; ssm_dt_rank 48).
- causal depthwise conv1d, kernel 4, over the 10240 channels, then SiLU:
  `conv_input = [prev 3 inputs (zero at pos 0); x_t]` →
  `y[c] = sum_{k=0..3} conv[k,c] * s[k,c]` (ops.cpp:9703 — `s[i0] * c[i0]`).
- split q(2048), k(2048), v(6144); q,k get **L2 norm**:
  `rms_norm(x, eps/n) * 1/sqrt(n)` (models.h:14) → i.e. x/√(Σx²+eps).
- repeat k (and q) heads 16→48 (`head i uses i%16`).
- `beta = sigmoid(attn_beta @ x)` (48); `alpha = attn_alpha @ x` (48);
  `g = softplus(alpha + ssm_dt_bias) * ssm_a` (48; per-head scalar decay).
- gated delta net per head (ops.cpp:11049, state S transposed [128][128],
  zero-initialised at pos 0; g scalar since g_d is per head):
  ```
  S *= exp(g[h])
  for j in 0..128: delta[j] = (v[j] - dot(row_j(S), k)) * beta[h]
  for j in 0..128: row_j(S) += delta[j] * k
  out[j] = dot(row_j(S), q) * (1/sqrt(128))
  ```
- gated norm: `rmsnorm(out per head, ssm_norm(128)) * silu(z)` where
  `z = attn_gate @ x` (6144) — `qwen35.cpp:327` build_norm_gated.
- `ssm_out` 6144→5120.

### 2.3 Cost for a 1-token parity test

≈ 16×372M + 48×382M + 1.27G ≈ **25.5 G MAC/token** → at the post-P1 scalar
rate (~1 GMAC/s) **several minutes** per token (plus the heavier IQ decode
inner loops). Plan: the 12G forward test lives in `src/heavy/` (not picked by
`brievc test src`, which only walks top-level `*.bv`) and is run explicitly.

## 3. Proposed plan sketch (confirm gate)

**Q12-A2 — the six decoders** (`src/lib/iqgrid.bv` generated tables +
`q12_decode2.bv` + `tools/oracle12.c` extension)
- invariants: each decoder == ggml `dequantize_row_*` on a real block (values
  + sum), deterministic golden.

**Q12-C — the qwen35 forward** (`src/heavy/q12_fwd.bv`)
- WP: metadata/classification (already proven in q12_meta) → SSM layer math →
  attention layer math → full 64-layer single-token forward → argmax/top-k vs
  `llama-debug --save-logits` (same renegotiated tolerance rule as A3R-I6).
- invariants: first-token argmax identical to llama; top-k agreement; logits
  within llama's own backend spread; determinism; decode parity (A2) stays green.
- risk: the delta-net + conv details (state indexing, conv ordering), and
  runtime (minutes per forward).

## 4. Open questions

1. Q12-A2 + Q12-C in one GRIND, or Q12-A2 only then re-assess?
2. The heavy 12G test in `src/heavy/` (explicit `brievc test src/heavy/...`),
   not in the default 36-test suite — OK?
3. Tolerance for Q12-C: reuse the A3R-I6 pragmatic rule (argmax identical +
   top-k + |Δ| ≤ llama's own spread)?
