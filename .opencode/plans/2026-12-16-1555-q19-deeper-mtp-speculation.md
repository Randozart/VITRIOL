# Q19 — Deeper MTP drafting + speculation in the Q18 chat shell (plan, ready for GRIND)

**Date:** 2026-12-16 ~15:55 · **Mode:** PLAN (research done, no code changes yet).
**Pin:** `89c16d3b0` (snapshot at `/home/randozart/briev-builds/briev-infer-pin/`), gate green:
`brievc test src` 41/41 + 7 sequential heavies.

## Goal

Two independent, ordered work packages:

1. **Q19-A — n_draft = 3** in the Q17 MTP spec loop (currently n_draft = 1 → b2 verify).
   Extend to b3 (drafts d1,d2,d3) with a 3-lane target verify batch (qb3_row) and
   accept-prefix logic. The b2 machinery (phases 30..44) already proves the
   verify-batch + reject-retry design; this generalizes it.

2. **Q19-B — speculation into the Q18 chat shell**: port the spec loop into
   `gen_q18_chat.py` so multi-turn replies decode with MTP acceptance. Q18 currently
   generates token-by-token via `rph = 1` (single-token Q15 phases).

Both are CPU-only, on the current pin, and blocked on nothing (the Q17/Q18 reactors are
rejected by the gate at this pin because of the Q15-phase-2 `rph` worker-0 guard race —
**but the Q17/Q18 files were already built and run under `1ee56ea13`/`a051835fd` before
the ordered-eligibility regression; they are the known-good reference.** The Q17/Q18
goldens remain the parity contract. The spec loop is an addition to those files, so it
must be gated behind an env knob (`Q17_SPEC_DEPTH`, `Q18_SPEC`) so the default run
still matches the golden.)

## Q19-A — n_draft = 3

### Current state (Q17, `tools/gen_q17_mtp.py` → `src/heavy/q17_mtp.bv`)

- Draft: `mt_draft` (rph 40) calls `q35_mtp_step(m, rds, rtok_next, q=rpos+1, GO)` with
  `h_prev = g_hsave[rpos*NEMB]` (the trunk hidden at rpos, saved by `rpostdn`/`b2postdn`).
- Draft logits via `mh0..3` (rph 41, 4 workers, `lw` rows) → `mt_dfin` (rph 42):
  d = argmax; snapshot `g_conv`/`g_delta`; seed b2 lanes `[rtok_next, d]`; rpos++; → 30.
- b2 verify (rph 30..38): target trunk runs the 2-token batch `[rtok_next, d]` with
  `qb2_row`; `b2postdn` saves `g_hsave[rpos+t]` and head-normed lanes `HO*2` → 43.
- `bh0..3` (rph 43): lm_head for both lanes (qb2_row) → `mt_bfin` (rph 44):
  s1 = argmax(lb), s2 = argmax(lb2); accept if s1 == rdv → emit s1, s2; else restore
  snap, retry with `[rtok_next, s1]` → emit s2.

### n_draft = 3 design

- **Draft loop**: `mt_draft` stays a single call but the draft depth becomes 3: after
  drafting d1 (pos rpos+1), we need d2 (pos rpos+2) and d3 (pos rpos+3) from the MTP
  block. The MTP block's own KV (`g_kvmtp`) already stores K/V at slot `pos` per step,
  so successive calls with `pos+1`, `pos+2` reuse it. We need:
  - a **draft-state snapshot** before the loop (g_conv/g_delta/g_kvmtp rows 0..rpos+1);
  - a **3-draft chain**: for i in 0..2: d_i = argmax(lm_head(q35_mtp_step(tok_i, pos_i, h_i)))
    where tok_0 = rtok_next, h_0 = g_hsave[rpos*NEMB]; tok_i+1 = d_i, h_i+1 = g_hsave[rpos+1+i*NEMB]
    (the trunk hidden at the position the draft token occupies — but wait: the trunk has
    NOT run for those positions yet; the MTP block uses its own h_prev which is the
    trunk output at pos-1, which for pos rpos+1 is g_hsave[rpos*NEMB], and for
    pos rpos+2 the h_prev should be the trunk hidden at rpos+1 which the MTP step
    at pos rpos+1 produced as its h_mtp (not the trunk). Re-reading
    `q35_mtp_step`: it takes `hprev_off` = the trunk hidden at pos-1. For pos rpos+1,
    pos-1 = rpos → h_prev = g_hsave[rpos*NEMB]. For pos rpos+2, pos-1 = rpos+1 → but the
    trunk hidden at rpos+1 is NOT computed yet (the trunk runs during verify). So the
    MTP draft chain at pos rpos+2 uses the MTP block's OWN h_mtp output from pos rpos+1
    as its h_prev? No — the reference MTP graph uses the **trunk** hidden at pos-1.
    The draft at pos rpos+2 needs the trunk hidden at rpos+1, which doesn't exist until
    the trunk runs. So n_draft > 1 requires the MTP block to chain off its own output.
    
    **This is the key architectural question.** In llama.cpp's MTP, the draft model is a
    separate decoder that chains off the trunk's hidden states. For n_draft = 2, llama.cpp
    runs the MTP block once at pos rpos+1 with h_prev = trunk hidden at rpos, gets h_mtp
    at pos rpos+1, then runs it AGAIN at pos rpos+2 with h_prev = **the MTP block's own
    h_mtp at pos rpos+1** (not the trunk). The MTP block's own output IS the h_prev for
    the next draft step. This is what `q35_mtp_step` already does implicitly: it leaves
    h_mtp in `g_act[XO..]` and head-normed in `g_act[HO..]`. So for n_draft = 3:
    - step 1: tok = rtok_next, pos = rpos+1, h_prev = g_hsave[rpos*NEMB] → h_mtp_1
    - step 2: tok = d1, pos = rpos+2, h_prev = h_mtp_1 (from step 1's XO) → h_mtp_2
    - step 3: tok = d2, pos = rpos+3, h_prev = h_mtp_2 (from step 2's XO) → h_mtp_3
    - d3 = argmax(lm_head(h_mtp_3))
    
    The MTP block's KV (`g_kvmtp`) stores K/V at each pos, so causal attention works
    across the chain.

- **Verify batch**: generalize b2 (2 lanes) to b3 (3 lanes) — `qb3_row` in `q35bat.bv`
  (same pattern as `qb2_row` but stride 3). The target runs the 3-token batch
  `[rtok_next, d1, d2]` (d3 is the draft's prediction for the 4th token, verified by
  the trunk's lm_head at the end). Wait — the verify batch has the target run the trunk
  over the draft tokens. For n_draft = 3, the trunk processes [rtok_next, d1, d2] and
  its lm_head produces logits for each position. Accept if s1 == d1 AND s2 == d2 →
  emit all 3 draft tokens + s3 (the trunk's prediction at pos rpos+3). If s1 != d1,
  restore snap and retry with [rtok_next, s1] (b2 fallback). If s1 == d1 but s2 != d2,
  emit s1, s2 and stop (partial accept).
  
  Actually the standard speculative decoding accept rule: accept the longest prefix where
  the target's greedy argmax matches the draft. For n_draft = 3:
  - trunk processes [rtok_next, d1, d2] → logits at pos rpos+1, rpos+2, rpos+3
  - s1 = argmax(logits at rpos+1), s2 = argmax(logits at rpos+2), s3 = argmax(logits at rpos+3)
  - if s1 == d1: accept d1; if s2 == d2: accept d2; emit s3 (the bonus token)
  - if s1 != d1: reject; retry with [rtok_next, s1] (b2 path)
  
  This is a 3-lane batch (qb3_row) for the trunk forward, then 3 lm_head lanes.

- **Phase table** (rph 50..58 for n_draft=3, keeping 30..44 for n_draft=1):
  - 50 mt_draft3 (t0): 3-step draft chain (3× q35_mtp_step), 3× lm_head (mh phases)
  - 51..54 mh3_0..3 (4 workers, lm_head for 3 drafts → 3 logits buffers)
  - 55 mt_dfin3 (t0): d1,d2,d3 from argmax; snapshot; seed b3 lanes [rtok_next, d1, d2]; rpos++ → 50b
  - 50b b3_pnorm (t0)
  - 51b b3in (t0..3): qb3_row slices
  - 52b b3mid (t0): gather + attn_mid/ssm_mid per lane (pos rpos+t, t=0..2)
  - 53b b3out (t0..3): qb3_row (attn_output/ssm_out)
  - 54b b3post (t0): gather OUTO; XO += OUTO; post norm
  - 55b b3gu (t0..3): qb3_row (ffn gate/up)
  - 56b b3postgu (t0): gather W1O/W2O; silu*up
  - 57b b3dn (t0..3): qb3_row (ffn_down)
  - 58b b3postdn (t0): gather OUTO; XO += OUTO; save h rows; head norm → 59
  - 59 bh3_0..3 (t0..3): lm_head for 3 lanes (qb3_row)
  - 60 mt_bfin3 (t0): s1,s2,s3; accept prefix; emit; rpos += accepted+1; rtok_next = last accepted
  - env: `Q17_SPEC_DEPTH=3` (default 1)

- **`qb3_row`** in `q35bat.bv`: same as `qb2_row` but `n_lanes = 3`, stride 3.

- **Snapshot**: extend `snap_conv`/`snap_delta` to also snapshot `g_kvmtp` rows 0..rpos+1
  (the MTP KV cache). On reject, restore all three.

- **Accept logic** in `mt_bfin3`:
  ```
  s1 = argmax(lb0), s2 = argmax(lb1), s3 = argmax(lb2)
  accept1 = (s1 == d1)
  accept2 = accept1 && (s2 == d2)
  n_emit = 1 + (accept1 ? 1 : 0) + (accept2 ? 1 : 0)
  // emit s1 (always), s2 if accept1, s3 if accept2
  // rtok_next = s_n_emit (the bonus token)
  // rpos += n_emit
  ```

### Parity / goldens

- `Q17-SPEC3-1`: with `Q17_SPEC_DEPTH=3`, the default prompt "The capital of France is"
  must produce the same chain `11751 13 198` as n_draft=1 (the acceptance rule guarantees
  the same greedy output; only the token count per step changes).
- `Q17-SPEC3-2`: `Q17_FORCE_REJECT=1` + `Q17_SPEC_DEPTH=3` → the retry path works
  (rejects d1, falls back to b2 with [rtok_next, s1]).
- `Q17-SPEC3-3`: timing — n_draft=3 should be faster per token than n_draft=1 (the
  verify batch cost is near-flat at 3 lanes vs 2 lanes, and 3 accepted tokens per step
  vs 1).

## Q19-B — Speculation in Q18 chat shell

### Current state (Q18, `tools/gen_q18_chat.py` → `src/heavy/q18_chat.bv`)

- `rfin` (rph 16): greedy argmax from `rlm` lm_head; if not stop_turn, embeds the token
  and loops via `rph = 1` (single-token Q15 phases). No MTP.
- Multi-turn: stdin REPL appends tokens to `rtoks[]`, reuses `g_kv`/`g_conv`/`g_delta`
  state (no re-prefill).

### Design

- **Port the Q17 spec loop** into `gen_q18_chat.py`:
  - Add `q35mtp.bv` import; add MTP reset in `rsetup`.
  - Replace the `rph = 1` single-token loop in `rfin` with the spec loop
    (`rph = 40` → mt_draft → mh → dfin → b2 → bh → bfin → back to rfin or next turn).
  - The spec loop emits 1-2 tokens per step (n_draft=1) or 1-4 tokens (n_draft=3, if Q19-A
    is done).
  - **Stop conditions**: `t == r_im_end` (end-of-turn token) or `rng >= rngt` (max tokens).
    In the spec loop, the accept-prefix logic must check for `r_im_end` in the emitted
    tokens (if any emitted token is `r_im_end`, stop the turn immediately).
  - **Temperature**: Q18 supports `Q18_TEMP_PCT` sampling via `sm_pick`. The spec loop's
    verify uses greedy argmax (the acceptance rule requires greedy). If `Q18_TEMP_PCT > 0`,
    the spec loop should fall back to single-token generation (or use sampled tokens as
    drafts, which is more complex). For Q19-B, default to greedy (temp=0); document that
    temp>0 is out of scope for spec.
  - **Multi-turn**: after a turn ends (`r_im_end`), the REPL appends the next user turn's
    tokens to `rtoks[]`. The spec loop must work with the existing multi-turn state
    (KV/conv/delta reuse). The MTP KV (`g_kvmtp`) is per-sequence; it needs to be reset
    at the start of each turn? No — the MTP block's KV is for the draft chain within a
    turn, not across turns. It should be reset at the start of each draft step (or the
    MTP KV is cleared at turn start). Actually, the MTP KV stores the draft's own K/V for
    the causal attention within the draft chain. For a new turn, the draft chain starts
    fresh, so `g_kvmtp` rows 0..rpos should be re-stored as the trunk runs. But the trunk
    doesn't store MTP KV — only the MTP block does. So for a new turn, the MTP KV must be
    rebuilt from scratch (the MTP block re-stores K/V at each pos as it drafts). Since
    the draft chain is short (n_draft=1 or 3), the MTP KV is small and cheap to rebuild.
    
    **Key insight**: the MTP block's KV (`g_kvmtp`) is NOT the trunk's KV. It's the MTP
    block's own KV for its internal causal attention. For a new turn, the MTP block
    re-stores K/V at positions rpos..rpos+n_draft-1 during the draft steps. The trunk's
    KV (`g_kv`) is the multi-turn state that persists. So the spec loop in Q18 is
    compatible with multi-turn: the trunk runs via the Q15/Q16 phases (which use `g_kv`),
    and the MTP block drafts via `g_kvmtp` (fresh per turn).

- **Phase table**: reuse the Q17 phases (40..44) by importing the same node emission
  from `gen_q17_mtp.py` (or duplicating the b2 phases into `gen_q18_chat.py`). Since
  `gen_q18_chat.py` is a standalone generator, the cleanest approach is to **import the
  spec loop as a shared generator module** (or copy the b2 phase emission). For simplicity,
  copy the b2 phases (30..44) into `gen_q18_chat.py` with the Q18-specific rfin integration.

- **Env knobs**: `Q18_SPEC=1` (enable spec, default 0 = single-token, matches golden).

### Parity / goldens

- `Q18-SPEC-1`: with `Q18_SPEC=1`, the default prompt produces the same reply as the
  golden (the acceptance rule guarantees the same greedy output). The reply text and
  token count should match.
- `Q18-SPEC-2`: multi-turn: turn 1 with spec, turn 2 with spec → the second turn reuses
  state and produces the correct reply.
- `Q18-SPEC-3`: `Q18_SPEC=0` (default) → golden unchanged (single-token path).

## Invariants

- **I1 (parity)**: With `Q17_SPEC_DEPTH=1` (default) or `Q18_SPEC=0`, all goldens are
  bit-identical to the current Q17/Q18 output (no behavior change).
- **I2 (acceptance)**: The speculative decode acceptance rule (greedy argmax match)
  guarantees the same output as non-speculative greedy. The chain `11751 13 198` must
  hold for the default prompt at any spec depth.
- **I3 (state reuse)**: Multi-turn state (g_kv/g_conv/g_delta) is unchanged by the spec
  loop; the MTP KV (g_kvmtp) is per-draft-chain and does not interfere with trunk state.
- **I4 (gate)**: The Q17/Q18 reactors remain rejected by the compiler gate at this pin
  (the `rph` worker-0 guard race); the spec loop is an addition that does not change the
  gate status. The goldens are the parity contract.
- **I5 (env-gated)**: All new behavior is behind env knobs; the default run matches the
  golden. No new env knobs appear in the golden.

## Named tests

- `Q17-SPEC3-1`: `Q17_SPEC_DEPTH=3` → chain `11751 13 198` (same as n_draft=1).
- `Q17-SPEC3-2`: `Q17_SPEC_DEPTH=3` + `Q17_FORCE_REJECT=1` → retry path works.
- `Q17-SPEC3-3`: timing comparison (n_draft=3 vs n_draft=1) with `Q16_TIMING=1`.
- `Q18-SPEC-1`: `Q18_SPEC=1` → same reply as golden.
- `Q18-SPEC-2`: multi-turn with spec (2 turns) → correct replies.
- `Q18-SPEC-3`: `Q18_SPEC=0` → golden unchanged.

## Order of work (GRIND)

1. **Q19-A**: Add `qb3_row` to `q35bat.bv`; extend `gen_q17_mtp.py` with the n_draft=3
   phase table (rph 50..60); regenerate `q17_mtp.bv`; run `Q17-SPEC3-1`/`Q17-SPEC3-2`.
2. **Q19-B**: Port the b2 spec loop into `gen_q18_chat.py` (with `Q18_SPEC` knob);
   regenerate `q18_chat.bv`; run `Q18-SPEC-1`/`Q18-SPEC-2`.
3. **Timing**: Run `Q16_TIMING=1` for n_draft=1 vs n_draft=3 and Q18 spec vs non-spec;
   record the speedup in a verification note.
4. **Note + commit**: `VITRIOL/.opencode/plans/2026-12-16-XXXX-q19-verification.md`;
   commit `briev-infer` + `VITRIOL`.

## Risks

- **MTP KV snapshot**: `g_kvmtp` is 524288 floats (2 MiB). Snapshotting it adds to the
  reject-retry cost. Mitigation: only snapshot rows 0..rpos+1 (the positions the draft
  chain writes), not the full cache.
- **qb3_row coalescing**: the 3-lane batch has stride 3, which is less coalesced than
  stride 2 (b2). The per-row cost is slightly higher, but the 3-token acceptance
  compensates.
- **Q18 multi-turn + MTP**: the MTP block's KV must be correct after a turn boundary.
  The draft chain starts fresh each turn; the MTP KV rows for the new turn's positions
  are stored during the draft steps. This is correct by construction (the MTP block
  re-stores K/V at each pos).

## Reference

- Q17 spec loop: `tools/gen_q17_mtp.py`, `src/heavy/q17_mtp.bv`, `src/heavy/q35mtp.bv`.
- Q18 chat shell: `tools/gen_q18_chat.py`, `src/heavy/q18_chat.bv`.
- Batch kernels: `src/heavy/q35bat.bv` (`qb2_row`, `qb4_row`; add `qb3_row`).
- Q17 verification note: `VITRIOL/.opencode/plans/2026-12-16-0711-q17-verification.md`.
- Q18 verification note: `VITRIOL/.opencode/plans/2026-12-16-0756-q18-verification.md`.
