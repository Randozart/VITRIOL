# Q20: batch-8 prompt prefill + batch-2 trunk decode

2026-12-16 21:30 — plan for the next CPU-path performance work on the Q18 chat shell.

## Motivation

Q19 timing shows the dominant costs in the Q18 chat shell are:

1. **Prompt prefill** (batch-4): 4 chunks for 17 tokens = ~65.6 s total. Batch-8 would halve this to 2 chunks (~32 s).
2. **Trunk decode** (single-token): 8.5–16 s per token. Batch-2 decode would halve this to ~4.25–8 s per token.

Both optimizations reuse the existing Q16 batch infrastructure (`q35bat.bv` lane kernels). Batch-8 requires new `qb8_row` kernels; batch-2 reuses the existing `qb2_row` kernels (already in `q35bat.bv` for the spec path).

## Q20-A: batch-8 prompt prefill

### Changes

1. **`tools/gen_q35_batch.py`**: Add lane count 8 to the `for n in (4, 2, 3)` loop. This generates `qb8_row` kernels (10 quant types + f32 + bf16) and the dispatch function.

2. **`tools/gen_q18_chat.py`**: 
   - Add a `Q18_PBATCH` env knob (default 0 = batch-4, 1 = batch-8).
   - Modify the prompt prefill loop to use 8-token chunks when `Q18_PBATCH=1`.
   - Add batch-8 phases (rph 50..58) mirroring the existing batch-4 phases (rph 20..28) but with 8 lanes.
   - The `g_bact` buffer needs to be sized for 8 lanes: `QBNMAX` stays 4 (the max lane count for the spec path), but the prompt prefill phases use a separate 8-lane buffer `g_bact8`.

### Invariants

- **I1 (golden unchanged)**: With `Q18_PBATCH=0` (default), the prompt prefill is batch-4, and the golden reply is bit-identical to the Q19 baseline (`The capital of France is **Paris**.`).
- **I2 (batch-8 correctness)**: With `Q18_PBATCH=1`, the prompt prefill is batch-8, and the reply is bit-identical to the batch-4 baseline (the matvec accumulation order is preserved per lane).
- **I3 (no silent fallbacks)**: The `Q18_PBATCH` knob is explicit; no hidden defaults change.

### Acceptance criteria

- `Q18_PBATCH=0` (default): golden reply unchanged, timing baseline unchanged.
- `Q18_PBATCH=1`: reply bit-identical to `Q18_PBATCH=0`, prompt prefill time drops from ~65 s to ~32 s.

## Q20-B: batch-2 trunk decode

### Changes

1. **`tools/gen_q18_chat.py`**:
   - Modify the trunk decode path to use 2-token batched decode when `Q18_PBATCH=1` (or a separate `Q18_D2` knob).
   - Reuse the existing `qb2_row` kernels from `q35bat.bv` (already generated for the spec path).
   - The trunk decode currently processes one token per step; batch-2 processes two tokens per step, sharing the weight block decode.

### Invariants

- **I1 (golden unchanged)**: With batch-2 decode disabled, the golden reply is bit-identical to the Q19 baseline.
- **I2 (batch-2 correctness)**: With batch-2 decode enabled, the reply is bit-identical to the single-token baseline (the matvec accumulation order is preserved per lane).
- **I3 (no silent fallbacks)**: The batch-2 decode knob is explicit; no hidden defaults change.

### Acceptance criteria

- Batch-2 decode disabled: golden reply unchanged, timing baseline unchanged.
- Batch-2 decode enabled: reply bit-identical to single-token baseline, trunk decode time drops from ~11 s/token to ~5.5 s/token.

## Execution order

1. Q20-A: Add lane 8 to `gen_q35_batch.py`, regenerate `q35bat.bv`, add batch-8 prompt prefill phases to `gen_q18_chat.py`, build, verify golden + timing.
2. Q20-B: Add batch-2 trunk decode to `gen_q18_chat.py` (reuse `qb2_row`), build, verify golden + timing.
3. Commit `briev-infer` + `VITRIOL` notes; full gate at exec pin.

## Risks

- **`g_bact` sizing**: The batch-8 prompt prefill needs a separate 8-lane buffer. The existing `g_bact` is sized for 4 lanes (QBNMAX=4). Adding an 8-lane buffer `g_bact8` avoids changing the spec path's buffer.
- **Phase table**: The batch-8 phases (rph 50..58) are new; they don't conflict with the existing batch-4 phases (rph 20..28) or the spec phases (rph 40..44).
- **Worker-0 unpin workaround**: The batch-8 phases use the same worker-0 unpin workaround as the batch-4 phases (until #273 lands).

## Follow-ups

- **Q20-C (deeper draft n_draft=5)**: If the MTP head's acceptance rate holds at depth 5, longer draft chains mean fewer verify batches per emitted token. This requires `qb5_row` kernels (generator change) and a deeper self-carry chain in `gen_q17_mtp.py`.

## Results (2026-12-16 23:20 — see verification note)

- **Q20-A SHIPPED** (briev-infer `a1f67bf`): lane-8 `qb8_*` kernels + `g_bact8`, batch-8 prefill phases `50..58`, `Q18_PBATCH` gate. I1/I2/I3 all PASS (bit-identical).
  - **Timing: NEGATIVE on CPU** — batch-8 ~105 s vs batch-4 ~66 s for the 17-token prompt. The 8-accumulator inner loop spills; 8-lane is the GPU-lane target, not a CPU win. The ~32 s target is refuted.
  - **Generator bug fixed**: N=8 kernels initially read source activations from the 4-lane `g_bact`; now read `g_bact8`.
- **Q20-B CLOSED as subsumed by Q19 (operator decision 2026-12-17).** A standalone 2-token trunk decode is semantically undefined — the 2nd trunk position's input embedding does not exist until the 1st token is generated. The only coherent "two positions per step, shared weight decode" is trunk+MTP-draft, which is exactly Q19's spec loop (`Q18_SPEC=1`, the 2-lane trunk `b2_*` phases `30..38` + MTP draft phases `40..44`), already shipped and measured at ~1.5–1.8×. A first `d2_*` attempt (phases 60..68) was written and reverted (semantically broken — lane-1 had no valid input). A separate `Q18_D2` knob would be a no-op alias of `Q18_SPEC`. No new code. If a genuinely different batch-2-decode semantics (e.g. two independent sessions batched in one weight pass) is ever wanted, that is a new, larger feature (two KV states, two embeddings, shared matvecs) and is out of scope for Q20.
