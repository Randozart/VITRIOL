# A3-real: from fixture weights to gemma-3-1b (research)

> Status: RESEARCH note. No code changed. Purpose: ground the next engine
> rung ("real weights") in what the code actually does, what the target
> model actually is, and which Briev primitives already exist.
>
> Compiler state at time of writing: `briev-lang` HEAD `8f98ff14b`
> (built, `briev-infer` 19/19 green). #248 (ptx runner) still open; its old
> `Discriminant(13)` error is gone and the new failure is
> `assignment to a non-field target` at `src/backend/spirv/runner.rs:681`
> (host body assigns an array element `b[i] = …`). #240 (PTX Count#) is
> fixed in code (`98032ce7e`) but still open on GitHub.

## 1. Where the engine is, honestly

| Rung | What it proves | What it does NOT do |
|---|---|---|
| A1 | Backend trait, plan dump, RefBackend, 7-op fixture graph | weights are closed-form `w(i)=(i*37+77)%251/251-0.5` |
| A2 | GGUF table walk: 340/340 (1B) + 866/866 (12G) parity | never decodes a quant block |
| A3 | "token-identical" = identical to the **A1 fixture** | never reads a real weight |
| A4 | accel-node → `.ptx` artifact; `A4_BAD=0` via llvm | elementwise Float map, not an inference op; ptx build exits non-zero (#248) |
| A5 | governor counter sim | not wired to the block table / Memory FSM |

So the gap is exactly one rung: **real weights → real forward → parity vs
llama.cpp**. Everything else (PTX ops, paging, multi-token KV) builds on it.

## 2. Target model: `gemma-3-1b-it-Q4_K_M.gguf`

Path: `~/Models/gemma-3-1b-it-Q4_K_M.gguf` (806,058,272 B, n_tensors=340,
n_kv=38, tensor-table start 6,512,968).

### 2.1 Metadata (all keys present, parsed from the file)

| key | value |
|---|---|
| `gemma3.block_count` | 26 |
| `gemma3.embedding_length` | 1152 |
| `gemma3.feed_forward_length` | 6912 |
| `gemma3.attention.head_count` | 4 |
| `gemma3.attention.head_count_kv` | **1** (MQA) |
| `gemma3.attention.key_length` | 256 |
| `gemma3.attention.value_length` | 256 |
| `gemma3.attention.layer_norm_rms_epsilon` | 1e-6 (f32 `9.99999997e-07`) |
| `gemma3.rope.freq_base` | 1,000,000.0 |
| `gemma3.attention.sliding_window` | 512 |
| `gemma3.context_length` | 32768 |

**No** `final_logit_softcapping` key → 0 (no softcap). **No** `output.weight`
tensor → lm_head is the **tied** `token_embd.weight` (see
`engine/src/models/gemma3.cpp:55-57`: `output = create_tensor(TOKEN_EMBD, …,
TENSOR_DUPLICATED)`).

### 2.2 Tensor types in the file (from the GGUF type IDs)

| GGUF type | name | count | examples |
|---|---|---|---|
| 0 | F32 | 157 | all norms (`attn_norm`, `post_attention_norm`, `*_norm`) |
| 6 | Q5_0 | 117 | attn_k/q, ffn_gate, ffn_up |
| 8 | Q8_0 | 14 | token_embd, attn_v |
| 12 | Q4_K | 39 | attn_output |
| 14 | Q6_K | 13 | ffn_down |

Only **four** quant formats are needed for the 1B. (The 12G Qwen model has
10 types incl. IQ2/IQ3/ssm/mtp — explicitly out of scope for this rung.)

Per layer (all confirmed against `/tmp/oracle_1b.txt`):

| tensor | ne (ggml) | bytes | blocks |
|---|---|---|---|
| `blk.N.attn_norm.weight` | (1152) | 4608 | f32 |
| `blk.N.attn_q.weight` | (1152, 1024) | 2,027,520 | 9216×q5_0 |
| `blk.N.attn_k.weight` | (1152, 256) | 202,752 | 9216×q5_0 |
| `blk.N.attn_v.weight` | (1152, 256) | 202,752 | 9216×q8_0 |
| `blk.N.attn_output.weight` | (1024, 1152) | 663,552 | 4608×q4_K |
| `blk.N.attn_q_norm.weight` | (256) | 1024 | f32 |
| `blk.N.attn_k_norm.weight` | (256) | 1024 | f32 |
| `blk.N.attn_post_norm.weight` | (1152) | 4608 | f32 |
| `blk.N.ffn_norm.weight` | (1152) | 4608 | f32 |
| `blk.N.ffn_gate.weight` | (1152, 6912) | 5,474,304 | 248,832×q5_0 |
| `blk.N.ffn_up.weight` | (1152, 6912) | 5,474,304 | 248,832×q5_0 |
| `blk.N.ffn_down.weight` | (6912, 1152) | 6,531,840 | 31,104×q6_K |
| `blk.N.ffn_post_norm.weight` | (1152) | 4608 | f32 |

Block arithmetic checks against the oracle byte sizes exactly:
`1152*256/32*22 = 202,752`; `1024*1152/256*144 = 663,552`;
`6912*1152/256*210 = 6,531,840`.

## 3. Quant block formats (from `engine/ggml/src/ggml-common.h` + `ggml-quants.c`)

`QK_K = 256`, `QK*_0 = 32` (`ggml-common.h:89,194,229,251`).

### 3.1 fp16 scale decode (needed by ALL four)

Every block starts with one or two `ggml_half` (fp16) scales; the
dequantize functions call `GGML_FP16_TO_FP32(d)` (table-based in ggml).
In Briev this is a ~15-op integer bit manipulation (sign/exp/mantissa) or
`(bits as Data) as Float16` then `as Float` if the 16-bit cast lane works
(**probe required**).

### 3.2 Q5_0 — 22 bytes / 32 elements (`ggml-common.h:81-85`)

```
0: ggml_half d            (2 B)
2: uint8_t qh[4]          (4 B)  — 5th bit, little-endian u32
6: uint8_t qs[16]         (16 B)
```
`ggml-quants.c:500-526`:
```
qh = le32(qh[])
for j in 0..15:
  xh0 = ((qh >> (j+0))  << 4) & 0x10
  xh1 = ((qh >> (j+12))     ) & 0x10
  x0 = ((qs[j] & 0xF) | xh0) - 16
  x1 = ((qs[j] >>  4) | xh1) - 16
  y[j]    = x0*d
  y[j+16] = x1*d
```

### 3.3 Q8_0 — 34 bytes / 32 elements (`ggml-common.h:103-106`)

```
0: ggml_half d   (2 B)
2: int8_t qs[32] (32 B)   — SIGNED
```
`ggml-quants.c:553-570`: `y[j] = qs[j] * d`.

### 3.4 Q4_K — 144 bytes / 256 elements (`ggml-common.h:363-377`)

```
0:   ggml_half d        (2 B)   super-block scale for scales
2:   ggml_half dmin     (2 B)   super-block scale for mins
4:   uint8_t scales[12] (12 B)  K_SCALE_SIZE = 12 (6-bit sc + 6-bit m, packed)
16:  uint8_t qs[128]    (128 B) 8 blocks × 32 elements, 4-bit packed
```
`ggml-quants.c:1529-1553` + `get_scale_min_k4` at `:880-887`:
```
for j = 0, 64, 128, 192:        (4 outer loops)
  get_scale_min_k4(is+0, sc, &sc0, &m0);  d1 = d*sc0;  m1 = dmin*m0
  get_scale_min_k4(is+1, sc, &sc1, &m1);  d2 = d*sc1;  m2 = dmin*m1
  for l in 0..31: y[base+l]    = d1*(qs[l] & 0xF) - m1
  for l in 0..31: y[base+32+l] = d2*(qs[l] >>  4) - m2
  qs += 32; is += 2
```
`get_scale_min_k4(j, q, &d, &m)`:
```
j<4: d = q[j] & 63;                m = q[j+4] & 63
else: d = (q[j+4] & 0xF) | ((q[j-4] >> 6) << 4)
      m = (q[j+4] >>  4) | ((q[j-0] >> 6) << 4)
```
(Note the `j-0` = `j`; `scales[8..11]` carry the high bits for both.)

### 3.5 Q6_K — 210 bytes / 256 elements (`ggml-common.h:404-410`)

```
0:   uint8_t ql[128]   (128 B)  lower 4 bits
128: uint8_t qh[64]    (64 B)   upper 2 bits
192: int8_t scales[16] (16 B)   SIGNED
208: ggml_half d       (2 B)
```
`ggml-quants.c:1939-1968` (two 128-element halves, 64-byte/32-byte/8-byte stride):
```
for n = 0, 128:
  for l in 0..31:
    is = l/16
    q1 = ((ql[l+0]  & 0xF) | (((qh[l]>>0)&3)<<4)) - 32
    q2 = ((ql[l+32] & 0xF) | (((qh[l]>>2)&3)<<4)) - 32
    q3 = ((ql[l+0]  >> 4)  | (((qh[l]>>4)&3)<<4)) - 32
    q4 = ((ql[l+32] >> 4)  | (((qh[l]>>6)&3)<<4)) - 32
    y[l+0]  = d*scales[is+0]*q1
    y[l+32] = d*scales[is+2]*q2
    y[l+64] = d*scales[is+4]*q3
    y[l+96] = d*scales[is+6]*q4
  y+=128; ql+=64; qh+=32; scales+=8
```
Element order is always linear within the tensor row (ne0 innermost).

## 4. Gemma-3-1B forward pass (from `engine/src/models/gemma3.cpp`)

`gemma3.cpp:118-225` is the whole graph. Shape convention: ggml weights are
`(in, out)`; a weight `ne = (1152, 1024)` means out=1024, in=1152 → `y =
W @ x` with rows of length 1152.

```
inp = tok_embd[token] * sqrt(n_embd)            # sqrt(1152) = 33.941125
for il in 0..25:
  cur   = RMSNorm(inp, attn_norm, eps=1e-6)        # 1152
  Q     = attn_q   @ cur                           # 1024 = 4 heads * 256
  K     = attn_k   @ cur                           # 256  = 1 kv head
  V     = attn_v   @ cur                           # 256
  Q     = RMSNorm_per_head(Q, attn_q_norm, 256)    # head_dim 256
  Q     = RoPE_NEOX(Q, pos, base)
  K     = RMSNorm_per_head(K, attn_k_norm, 256)
  K     = RoPE_NEOX(K, pos, base)
  Q     = Q * f_attention_scale                    # 1/sqrt(256) = 0.0625
  attn  = softmax(Q K^T / 1.0) V                   # scale already on Q
  cur   = attn_output @ attn                       # 1024 -> 1152
  cur   = RMSNorm(cur, attn_post_norm)             # 1152
  sa    = cur + inp                                # residual
  cur   = RMSNorm(sa, ffn_norm)                    # 1152
  gate  = ffn_gate @ cur                           # 6912
  up    = ffn_up   @ cur                           # 6912
  cur   = ffn_down @ (GELU(gate) * up)             # 6912 -> 1152
  cur   = RMSNorm(cur, ffn_post_norm)              # 1152
  inp   = cur + sa                                 # residual
cur = RMSNorm(inp, output_norm)                    # 1152
logits = token_embd^T @ cur                        # tied lm_head, 262144
```

Unit-confirmed facts from source:

- **embedding scale** `sqrtf(n_embd)` — `gemma3.cpp:109` (only for token
  input, not for raw embedding input).
- **attention scale** `1/sqrt(n_embd_head_k)` for all but 27B —
  `gemma3.cpp:37-40`; applied by scaling Q (`gemma3.cpp:160`), then
  `build_attn(..., scale=1.0f)` (`gemma3.cpp:163`).
- **RoPE type = NEOX** — `llama-model.cpp:3350-3395`
  (`LLM_ARCH_GEMMA3` returns `LLAMA_ROPE_TYPE_NEOX`); NEOX pairs
  `(x[i], x[i + n_rot/2])` with `freq_i = base^(-2i/n_rot)`.
- **RoPE base is per-layer**: layers with `il % 6 == 5` are *global*
  (full attention, base 1e6); the other five use SWA (`sliding_window`
  512, `rope_freq_base_swa` **default 10000.0** — the metadata has no
  `rope_freq_base_swa` key). See
  `llama-hparams.cpp:8-22` (`is_swa = il%period < period-1` for
  `dense_first=false`) and `llama-model.cpp:2725-2727`.
- **GELU = ggml_gelu (tanh approximation)**: `llama-graph.cpp:1968-1979`
  → `ggml_geglu_split(ctx, gate, up)` = `GELU(gate) * up`.
  ggml_gelu: `0.5*x*(1 + tanh(0.7978845608*(x + 0.044715*x^3)))`.
- **Q/K per-head RMSNorm before RoPE** — `gemma3.cpp:129-146`
  (weight length 256 = head_dim, applied per head).
- **post-norms are applied to the sublayer OUTPUT before the residual
  add** (`sa_out = attn_post_norm(attn) + inp`,
  `inp' = ffn_post_norm(ffn) + sa_out`) — `gemma3.cpp:167-203`.
- **no final logit softcap** (key absent) — `gemma3.cpp:20,212-217`.
- **sliding window only matters past 512 positions**; a short prompt
  uses full attention.

### 4.1 What that means for the first parity target

At **position 0** RoPE is the identity (cos=1, sin=0) and attention over
one position is just `V`. So the cheapest nontrivial parity target is a
**single-token forward** (`token id 2` = BOS, or a token from a prompt):
it exercises the four quant decoders, RMSNorm, matvec, per-head q/k norm,
attention-with-one-position, GELU/geglu, residuals and the tied lm_head —
everything except RoPE and multi-position attention. A **3–5 token
prefill** then adds NEOX RoPE + causal attention + MQA broadcast. Both
are needed: a position-0 test can pass with a broken RoPE.

## 5. Briev-specific capability check

Verified against the source / tests (briev-lang HEAD `8f98ff14b`):

| Need | Briev primitive | Evidence |
|---|---|---|
| raw bytes from mmap | `Load#(PtrAdd#(ptr, off), n) -> Int`, `Store#(…, v, n)` | `gguf.bv:11-17`, `intrinsics.rs:2086-2125` |
| loaded value width | narrow loads are **zero-extended** to i64 → `Load#(p,4)` ∈ [0,2^32) | `intrinsics.rs:2094-2107` |
| f32 ← bits | `(bits as Data) as Float` (bitcast lane) | `casting/graph.rs:235-236`, `tests/tier1/float_bit_reinterpret.bv`, `lib/std/constants.bv:74-88` |
| bits ← f32 | `(f as Data) as Int` (symmetric lane) | same graph edges |
| Float width | Briev `Float` lowers to LLVM `float` (f32) | `emit_expr.rs:14158` |
| fp16 decode | integer bit math; possible `Float16` cast route (`as Float16` → `as Float`) | `tests/tier1/float16_roundtrip.bv`; **probe needed for row bitcast** |
| bit ops on Int | `&`, `|`, `<<`, `>>` exist | `lexer.rs:363-396`, `cast_lanes.bv:163-175` |
| float math | `Sqrt#`, `Exp#`, `Tanh#`, `Abs#`, `Max#`, `Min#`, `Pow#`, `Fma#` | `intrinsic_signatures.rs:390-625` |
| softmax | exists: `softmax_rows` / `softmax_fused` in `lib/std/numeric.bv:240-284` | stdlib |
| big static buffers | top-level `let a: Float[N];` becomes a global (BSS) | `a4_parity.bv:18-20` (`Float[4096]`) |
| pointer-indexed writes | `dst[i] = src[i]` on `Ptr<Bit<8>>` | `a1_backend.bv:49-53`, `intrinsic_memmove.bv` |
| strings from mapped bytes | `read_name()` builds a `String` char-by-char; `==` compares content | `gguf.bv:98-105`, sub-coder findings |
| named KV parse | `skip_kv` / `find_table` walk the KV table | `gguf.bv:19-105` |
| thread parallelism (later) | `lib/std/thread.bv` | stdlib (unprobed) |

**Known Briev gotchas to respect**: no `if/else` (`match`/`when`), `struct`
fields end with `;`, no block bodies in `match` arms, `main` must be bare
`defn main` (not `export`), LOCAL fixed-size arrays are broken (keep arrays
top-level), `Slice<T>` has no usable ctor, `println!` variadic form needs a
format/placeholder per value (D3).

**Probes needed before writing the forward pass** (tiny programs, ~30 min):
1. `(Load#(p,4) as Data) as Float` on a real f32 from the mmap — and the
   inverse store; compare printed values.
2. fp16 decode: integer path vs `as Float16 as Float` (check which works
   and which matches a known half, e.g. `0x3C00` = 1.0, `0xBC00` = -1.0,
   `0x0000` = 0, subnormal `0x0001`).
3. bit ops on loads: `Load#(p,1) >> 4 & 0xF`, sign-extend of int8
   (`when b >= 128 { b - 256 }`).
4. a 1,000,000-element top-level Float array + a 1024-iteration dot loop
   (sanity for BSS size + loop speed estimate).

## 6. Oracles (what we compare against, and how)

The engine box already has the llama.cpp fork built at
`engine/build/bin/`:

- **`llama-debug --verbose --tensor-filter <regex>`**
  (`examples/debug/debug.cpp`, `common/debug.cpp:143-200`): runs the whole
  graph and prints every non-quantized intermediate tensor (name, type,
  shape, sum, values). `cb()` names in `gemma3.cpp`: `attn_norm`,
  `Qcur_normed`, `Qcur`, `Kcur_normed`, `Kcur`, `Vcur`, `attn_post_norm`,
  `sa_out`, `ffn_norm`, `ffn_geglu`, `ffn_post_norm`, `l_out`,
  `result_norm`, `result_output`. → **per-stage golden values.**
- **`llama-debug --save-logits --logits-output-dir DIR`**: writes the
  final f32 logits to a text file (`data.cpp:120-127`: `i: value` per
  line) + `-prompt.txt` with the token ids. → **final logits oracle**
  (tolerance comparison; argmax equality).
- **`llama-simple -m model -n 1 "prompt"`**: end-to-end text check.
- **`llama-gguf <model> r n`**: the tensor-table oracle already used by A2
  (`/tmp/oracle_1b.txt`).
- **`llama-tokenize`**: token ids for the prompt.
- Dequant oracle: llama-debug does **not** print quantized tensors
  (`common/debug.cpp:198` skips quantized), so for a direct block-level
  check either (a) compare against the intermediate f32 nodes (above), or
  (b) build a tiny C++ harness from `ggml/src/ggml-quants.c`
  (`dequantize_row_q4_K` at `:1529`, `q6_K` at `:1939`, `q5_0` at `:500`,
  `q8_0` at `:553`) — the .so does not export those symbols.

## 7. What makes sense for Briev (design proposal)

### 7.1 The shape of the next rung

Call it **A3R (real weights)** — "A3" because it closes the A3-I4 gap
(`token-identical … vs a reference implementation`), with `R` marking
real weights:

```
R0  probes (f32 bitcast, fp16 decode, bit ops, big BSS)     — 30 min
R1  qdecode.bv   fp16 + q5_0/q8_0/q4_K/q6_K block decoders   — golden per block
R2  model.bv     read the 10 GGUF metadata scalars            — golden vs known
R3  tlookup.bv   find tensor by name → (off, type, ne0, ne1)  — golden vs oracle
R4  ops.bv       f32 matvec(dq on the fly), rmsnorm, gelu    — golden vs llama-debug stage
R5  fwd1.bv      one token (30 layers) → logits → argmax     — golden: saved logits
R6  fwdN.bv      3–5 token prefill (RoPE + causal attn)      — golden: saved logits
```

Each R-file is a **test program with a golden**, like every existing
`aN_*.bv` — but the goldens come from llama.cpp, not from the A1 fixture.

### 7.2 Invariants (proposed for the PLAN)

- **A3R-I1 (decode parity)** — for each of Q5_0/Q8_0/Q4_K/Q6_K, the
  decoded block equals llama.cpp's `dequantize_row_*` to ≤1 ulp f32;
  pinned by `qdecode.bv` + a fixed synthetic block per type.
- **A3R-I2 (metadata parity)** — every model constant the engine uses
  equals the GGUF KV value it was read from; pinned by `model.bv`.
- **A3R-I3 (first-token argmax parity)** — same token id → same top-1
  token as llama.cpp; |Δlogit| ≤ 2e-3; pinned by `fwd1.bv`.
- **A3R-I4 (prefill parity)** — a short prompt (RoPE + attention active)
  → same top-1; pinned by `fwdN.bv`.
- **A3R-I5 (determinism)** — 3-run md5 identical (the A1/A2 habit).
- **A3R-I6 (no silent fallback)** — unknown quant type / missing tensor
  → `Result` error / hard failure, never a default-to-F32 guess
  (`gguf.bv:62-78` currently has *approximate* `tensor_bytes` — R1
  replaces it with the exact block sizes above).

### 7.3 Briev-idiomatic choices

- **Activations in top-level `Float[N]` arrays** (direct indexing, no
  cast): `x[1152]`, `q[1024]`, `k/v[256]`, `ffn[6912]`, `logits[262144]`.
  Weights stay in the mmap and are decoded on the fly from
  `(base ptr, byte offset, type, ne0, ne1)`.
- **Fused dequant→dot** for matvec (don't materialize a dequantized row):
  accumulate `sum(q_i * x_i)` block-wise, applying `d`, `dmin`, `scales`
  per block. This mirrors ggml's structure and keeps the scratch small.
  Start with a simple `f32_at` helper for readability, then inline once
  R5 matches.
- **Compile-time model dims** as `const` (1152/6912/26/4/1/256/…) so
  arrays have static sizes; the GGUF metadata read in R2 *checks* them
  (a mismatch is a hard error, not a silent clamp).
- **No FFI** for the core path — Briev-native is the point; FFI would
  defeat the compiler-feedback loop.
- **Keep the A1 Backend trait for the shape**, but do not pretend the
  scalar path goes through `launch(op, plan, scratch)` yet — the real
  op set (matvec/rmsnorm/rope/attn/geglu/argmax) needs typed arguments or
  an op-code convention. Defer the trait extension until the scalar path
  is green (A4 can then claim a real op).
- **Later**: PTX for one real op once #248 is fixed (`accel node` needs an
  array-element-host-assignment fix); `std/numeric.bv`'s `$defn matmul!/
  dot!/softmax_rows!` composites are the natural device lane; threads
  (`lib/std/thread.bv`) for matvec parallelism after parity.

### 7.4 Non-goals for A3R

- No performance work, no t/s claims (user directive: architecture first).
- No 12G Qwen model (10 quant types + ssm/mtp layers — different rung).
- No KV cache / paging (A5 stays a simulation; R6 can recompute a short
  prefill without a persistent KV store).
- No tokenizer (feed token IDs; `llama-debug`/`llama-tokenize` give ids).
- No PTX (blocked by #248), no multi-thread.

## 8. Wider-world practice (why this shape)

- **llama.cpp/ggml**: a plain reference `dequantize_row_*` per quant type
  plus separate optimized dot kernels; parity is checked against simple
  reference implementations (the same split proposed here: our first
  path is the reference; quantized-activation dots come later).
- **llm.c / nanoGPT**: build a correct f32 reference path first, compare
  logits with PyTorch (tolerance + argmax), then optimize. The
  "first-token logits parity" smoke is the standard checkpoint.
- **tinygrad / candle**: per-op tests with fixed seeds and tolerance
  comparison, never bit-equality on floats; layer names/shapes are the
  contract.
- **Numerical reality**: f32 summation order differs between
  implementations (llama.cpp's quant dot accumulates integer dot products
  after quantizing x to q8_0 in some kernels; we do f32 dequant + fma).
  Expect small logit deltas. Therefore the invariant is **argmax
  equality + a bounded logit tolerance**, and the first-class debugging
  tool is the per-stage tensor dump (`llama-debug --tensor-filter`), not
  more unit tests.

## 9. Failure modes and their early detectors

| Failure | Symptom | Detector |
|---|---|---|
| missing `sqrt(n_embd)` embedding scale | logits all close / same argmax as garbage | `result_norm` stage dump |
| per-head q/k RMSNorm done over the whole row instead of 256 | Q/K subtly wrong | `Qcur_normed` dump |
| NEOX vs NORM RoPE pairing | **position 0 passes**, pos>0 garbage | R6 (non-negotiable) |
| SWA-layer rope base (10000) vs global (1e6) | pos>0 small drift on 5/6 layers | R6 |
| GELU erf vs tanh | small drift | compare `ffn_geglu` |
| softcap applied (should not) | logits clamped | compare `result_output` |
| tied lm_head forgotten (looking for `output.weight`) | missing tensor | R3 lookup must return the 1B's actual table |
| q4_K `get_scale_min_k4` 6-bit packing wrong | large block errors | R1 synthetic block (known bytes → known floats) |
| q6_K signed scales / `-32` offset | same | R1 |
| q5_0 `qh` bit index (j vs j+12) | subtle | R1 |
| signed int8 from a zero-extending `Load#` | q8_0 garbage for negatives | R1 |
| approximate `tensor_bytes` used for offsets | offsets drift on 12G; 1B's f32 last tensor is fine | replace with exact sizes in R1 |

## 10. Open questions for the owner (confirm gate)

1. **Scope of the rung**: A3R as above (R0–R6) — or a narrower first
   slice (R0–R5, single token) and R6 later? R6 is the one that proves
   RoPE/attention; I recommend keeping it in scope.
2. **Golden oracle for R1**: use a small C++ `dequantize_row_*` harness
   compiled from `ggml-quants.c` (direct block oracle), or rely only on
   intermediate tensor dumps from `llama-debug` (end-to-end path)? I
   recommend the C++ harness — it isolates block-decode bugs from the
   rest.
3. **Where the code lives**: new files `src/qdecode.bv`, `src/model.bv`,
   `src/ops.bv`, `src/fwd1.bv`, `src/fwdN.bv` in `briev-infer/src/`
   (each a `brievc test` program with a `.golden`), matching the existing
   `aN_*.bv` habit.
4. **Logits tolerance**: propose `|Δ| ≤ 2e-3` absolute, plus exact argmax.
   Is that acceptable as the A3R-I3 contract?

## 11. Suggested next action

Switch to **PLAN** to turn §7–§10 into a plan with the invariants and
named tests above, or **PIPELINE** to run research→plan→confirm→grind
end-to-end.
