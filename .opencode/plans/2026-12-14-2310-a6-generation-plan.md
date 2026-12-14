# A6 — generation: persistent KV cache + greedy decode (+ shared engine module)

**Date:** 2026-12-14 23:10
**Parent research:** [2026-12-14-2256-a6-generation-research.md](2026-12-14-2256-a6-generation-research.md)
**Status:** DONE — see [2026-12-14-2317-a6-verification.md](2026-12-14-2317-a6-verification.md) (greedy prompt switched to "The capital of France is" — "Hello" hits a near-tie at step 2, documented there §3)
**Repo:** `briev-infer` (HEAD `3b7261e`), compiler `briev-lang 8f98ff14b`

---

## 1. Goal

Turn the one-shot 2-token forward of A3R into a **generator**: a persistent
KV cache over 64 positions and a greedy decode loop that produces the same
token chain as llama.cpp for prompt "Hello" (`[2, 9259]`).

## 2. Work packages

### WP1 — `src/lib/engine.bv` (shared core) + `a3r_prefill` refactor
Extract the helper block that `a3r_prefill.bv` (and `a3r_fwd1`) carry into a
module imported by relative path:

- memory: `ld1/ld2/ld4/ld8`, `f32_at`
- gguf: `elem_size`, `skip_str_arr`, `skip_array`, `skip_kv`, `find_table`,
  `data_start`, `read_name`, `suffix_is`, `kind_of`, `starts_with_blk`,
  `classify` (fills the module's tensor-table arrays)
- quant: `fp16_to_f32`, `sx8`, `gsm_d`, `gsm_m`, `dot_f32`, `dot_q8_0`,
  `dot_q5_0`, `dot_q4_K`, `dot_q6_K`, `matvec`, `dec_row_q8_0`
- nn: `rmsnorm`, `rmsnorm_heads`, `gelu`, `rope_head`, `attention`
- head: `head_fill` (fills `g_logits`, returns the sum), `head_argmax`
- buffers/state: `g_buf` + offsets, `g_logits`, `g_kc`/`g_vc` sized
  **MAX_POS = 64** (= `Float[425984]`, stride `il*16384 + pos*256`),
  `g_scores`, `top_id`/`top_v`, tensor-table arrays, `t_cnt`/`t_embd_*`/`t_outn_off`
- `forward_pos(m, ds, pos, tk, row_bytes, esc)` — the embedding + 26-layer
  loop for ONE position (uses `attention(il, pos)`)

`a3r_prefill.bv` imports the module (only its `main` + diagnostics remain).
**Its stdout must stay byte-identical** (golden unchanged).

Module mechanics were probed: `import "lib/engine.bv"` resolves relative to
the file; module-level `let` state is visible to the importer; `brievc test
<dir>` only collects top-level `*.bv` (so `src/lib/` is not a test).

### WP2 — `a6_generate.bv`
- prompt `tokens[0]=2`, `tokens[1]=9259`; `N_GEN = 6`.
- flat position loop `pos in 0..(1 + N_GEN)` (= 0..6): `forward_pos(...)`,
  then `head_argmax` → `tokens[pos + 1]`.
- prints the 6 generated ids (`tokens[2..7]`), the first-token top-1 logit,
  and a summary line.
- golden = the module's own stdout; parity target = llama-simple greedy
  chain `[236764, 108, 236777, 236789, 236757, 3182]`.

### WP3 — `a6_kv_parity.bv`
- path A: prefill `pos 0..1`, `head_argmax` → `tokens[2]`, then
  `forward_pos(pos=2, tokens[2])`, `head_fill` → sum + argmax.
- path B: from-scratch 3-token prefill `pos 0..2` (same `tokens`), then
  `head_fill` → sum + argmax.
- prints both and `KV_PARITY=OK` only when they are equal.

## 3. Invariants

- **A6-I1 — KV parity.** The logits after prefill(2)+decode(1) equal the
  logits after a from-scratch 3-token prefill: identical `head_fill` sum and
  identical argmax. *Pinned by `a6_kv_parity.bv` (`KV_PARITY=OK`).*
- **A6-I2 — greedy chain.** For prompt `[2, 9259]` the first 6 greedy tokens
  are `[236764, 108, 236777, 236789, 236757, 3182]` = llama-simple's chain
  (tokenized). *Pinned by `a6_generate.bv` (golden).*
- **A6-I3 — determinism.** 3-run md5 for `a6_generate` and `a6_kv_parity`.
- **A6-I4 — no regression / refactor purity.** `brievc test src` is green
  before and after; `a3r_prefill.golden` is byte-identical after the WP1
  refactor (same md5); all 27 existing tests still pass; +2 new = 29 tests.

## 4. Non-goals

- sampling (temperature/top-k), tokenizer / text output, SWA beyond 512,
  performance work, paging/governor, the 12G Qwen model.

## 5. Risks / rollbacks

| risk | mitigation |
|---|---|
| refactor changes `a3r_prefill` output | check golden md5 before/after WP1; revert WP1 if any byte differs |
| greedy chain diverges from llama at a near-tie step | record the margin; if it is within llama's own backend noise, shorten the claimed prefix and report (same pragmatism as A3R-I6) |
| `Float[425984]` globals in a module cause codegen trouble | probed OK in /tmp; fall back to `MAX_POS=16` (still covers 2+7) if needed |
| test runtime | N_GEN=6 → `a6_generate` ≈ 18 s, `a6_kv_parity` ≈ 12 s; total suite ~70 s |

## 6. Commits

1. `a6: WP1 shared engine module (src/lib/engine.bv) + a3r_prefill refactor`
2. `a6: WP2 greedy generation (6 tokens == llama-simple chain)`
3. `a6: WP3 KV parity (incremental == full prefill)`
