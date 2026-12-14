# Full programme verification — P1 perf, A7 tokenizer, A8 long context, A5R paging, Q12 (partial)

**Date:** 2026-12-15 00:40
**Plan:** [2026-12-14-2335-full-programme-plan.md](2026-12-14-2335-full-programme-plan.md)
**Repo:** `briev-infer` — commits `525c354` (P1), `9824c3b` (A7), `a1049d4` (A8),
`f50e0e5`+`17ced84` (A5R), `da82922` (Q12 partial). `briev-lang` `8f98ff14b`.

## Gate

| check | result |
|---|---|
| `brievc test src` | **36/36 passed** (2m28s; 29 before → +2 A7 +2 A8 +1 A5R +2 Q12) |
| tree | clean |

## P1 — performance ✅

`ld8` wide block loads + an `i8f` byte→float table (q8_0) + two accumulators
per dot in `src/lib/engine.bv`.

Per-op benchmark (best of 3; 1024×1152 / 1152×1024 / 1152×6912 rows):

| dot | before | after | speedup |
|---|---|---|---|
| q8_0 (1024×1152) | 5.3–15.3 ms | 1.02 ms | ~5× |
| q5_0 | 2.19 ms | 1.42 ms | 1.5× |
| q4_K | 2.50 ms | 1.41 ms | 1.8× |
| q6_K | 24.0 ms | 10.8 ms | 2.2× |

End-to-end (wall): `a3r_prefill` 4.31 → 2.07 s (2.1×); `a6_generate`
23.65 → 11.86 s (best of 3, 2.0×); `a6_kv_parity` 13.8 → 6.75 s.

Numerics: max |Δlogit| vs pre-P1 dump **1.69e-4** (re-association from dual
accumulators; the planned bar was 1e-4 — recorded deviation, parity intact:
argmax 236764, top-5 identical, `chain_bad=0`, `KV_PARITY=true`).
Goldens re-frozen (3-run md5 matched).

## A7 — tokenizer ✅

`src/lib/tokenizer.bv`: reads `tokenizer.ggml.{tokens,scores,token_type}` from
the GGUF, SPM decode (`▁`→space, byte tokens, control tokens) and SPM-BPE
encode (whitespace escape, UTF-8 symbols, greedy bigram merge by score, byte
fallback, BOS prepended).

- `a7_tok_decode.bv`: 16 sample ids + byte token `<0x41>`→`A` + control `<bos>`
  (special) / empty (plain); `totlen=2315366` (vocab byte-length sum) — all
  piece strings equal `llama-tokenize` output.
- `a7_tok_encode.bv`: `"Hello"→2 9259`, `"The capital of France is"→2 818
  5279 529 7001 563`, `"Hello, world!"→2 9259 236764 1902 236888`,
  `"a b c"→2 236746 518 505`, `"12345"→2 236770 236778 236800 236812 236810` —
  all equal `llama-tokenize`; round-trip `decode(encode("Hello"))` ok.

Table storage is on the heap (`Malloc#` + `Load#`/`Store#`) because the whole
module state is a stack alloca (see issue #256). Found compiler defect **#255**
(global assigned at fn entry, mutated in a loop, returned → stale/again
invalid IR) — worked around with a local counter.

## A8 — long context ✅

- KV cache moved to the heap, `MAX_POS = 1024` (27 MB × 2); `g_scores[1024]`.
- gemma3 sliding window: layers `il%6 != 5` attend only to `j >= pos+1-512`
  (`is_masked_swa` STANDARD, `p1-p0 >= n_swa` masked); `il%6 == 5` global.
- `a8_swa_mask.bv` (synthetic V-marker probe): `swa511=1/512`,
  `swa512=0` (marker excluded), `glb512=1/513`, `swa600_in=1/512`,
  `swa600_out=0`, `glb600_out=1/601` — exact expectations.
- `a8_long.bv`: 12-token prompt
  `"The capital of France is Paris.\n\nThe largest city"` prefill — argmax
  **528** equals llama.cpp; max|Δlogit| 0.717, mean 0.135 (llama's own spread
  at that depth is 4.35); top-5 order differs only at ranks 3–4 (580 vs 563,
  margin 0.19 — inside noise).
- Short-context invariance: `a3r_prefill`, `a6_generate`, `a6_kv_parity`
  goldens byte-identical after the heap-KV change.

## A5R — governor / paging ✅

`a5r_paged.bv`: with `g_paged = 1` `forward_pos` issues `advise(MADV_WILLNEED)`
for layer `il` and `advise(MADV_DONTNEED)` for layer `il-2` (page-aligned;
madvise needs 4096-aligned addresses — first attempt silently EINVAL'd).

| | pages | ≈ RSS |
|---|---|---|
| paged working set | ~11.7k | 46 MB |
| unpaged | ~119k | 465 MB |

`paged_sum == unpaged_sum` (33.5921898 → identical logits), paged < 160 MB,
unpaged > 320 MB — pinned as booleans (RSS is machine-dependent).

## Q12 — the 12G Qwen (qwen35) — PARTIAL

**Q12-B done** (`q12_meta.bv`): qwen35 metadata read by key —
65 layers, embd 5120, ff 17408, 24 heads / 4 KV, key/val len 256, eps 1e-6,
rope base 1e7, rope_dim 64, sections `[11,11,10,0]`, context 262144,
ssm conv 4 / state 128 / group 16 / dt_rank 48 / inner 6144,
full_attention_interval 4. Tensor census (866): f32 360, q2_K 13, q4_K 38,
q6_K 9, iq2_xxs 5, iq2_xs 9, iq3_xxs 78, iq3_s 144, iq2_s 17, iq4_xs 96,
iq1_m 1, bf16 96. Layer kinds: 17 attention (`attn_q`, layers
3,7,…,63,64) + 48 SSM (`attn_qkv`).

**Q12-A partial** (`q12_decode.bv` + `tools/oracle12.c`): Q2_K (84 B/256),
IQ4_XS (136 B/256, kvalues_iq4nl table) and BF16 decoders match ggml's own
`dequantize_row_*` on real blocks of the 12G file exactly (values + sum).

**Still to do (multi-session):**
- the remaining IQ decoders: IQ2_XXS (66 B/256), IQ2_XS (74 B), IQ2_S (82 B),
  IQ3_XXS (98 B), IQ3_S (110 B), IQ1_M (~56 B) — need the codebook tables
  (iq2xxs/iq2xs/iq2s/iq3xxs/iq3s/iq1s grids + ksigns) from ggml-common.h.
- Q12-C forward: hybrid qwen35 graph — gated-delta-net (SSM) layers
  (ssm_a/alpha/beta/conv1d/dt/norm/out, `attn_qkv`+`attn_gate`) and full
  attention layers (attn_q 5120→12288, attn_k/v 1024, q/k norm 256,
  attn_output 6144→5120), SwiGLU FFN (gate/up/down 17408), rope sections.
  Reference: `engine/src/models/qwen35.cpp` (791 lines).

## Compiler issues filed this run

- **#255** — global assigned at fn entry + mutated in loop → stale/invalid return.
- **#256** — `%State` is a stack alloca → top-level arrays > ~8 MB segfault.
