# Q15 `sync<group>` + publish-node migration — design (ready for #273)

**Date:** 2026-12-16 15:30 · **Mode:** PLAN-style design only (do not land until native ordered
sync-group dispatch exists — #273/#270 still reject Q15 at pin `89c16d3b0`).
**Source protocol (decided upstream):** `briev-lang/docs/architecture/language-decisions-2026-12-16.md`
§"Reactive joins and phase progression"; `docs/architecture/concurrency-and-modifiers.md`
§`sync<group>`; SPEC §12.1a.

## Current Q15 protocol (gen_q15_reactor.py `emit_phase`)

Each parallel phase is emitted as 4 worker nodes (worker 0 default-pinned; 1..3 `on thread w`):

- `async [on thread w] node rain{w} [rph == P][ad{w} == 1] { when ad{w} == 0 { ...compute...;
  ad{w} = 1; AtomicAdd#(rcntp, 1); }; (w==0) let n = Load#(rcntp,8); when ad0==1 && n==4 { rph = P+1; } term; }`
- The post-node (`ramid`, etc.) fires at `[rph == P+1]`, gathers per-worker arrays, resets
  `ad*`/counter, advances `rph`, runs the serial mid (`attn_mid`/`ssm_mid`).
- 17 phases (rph 0..16), 38 nodes for the default prompt+decode.

Why the gate rejects it at `89c16d3b0`: `'rlm0' (worker 0) and 'rlm1' (worker 1) access 'rph'
concurrently — one worker reads it in a guard while the other can write it`. Upstream's native
ordered eligibility (`9ce34f246`) accepts ordered scalar guard handoffs, but the Q15 shape
needs the native sync-group ordered dispatch (their plan note: Q15 "still needs a way to
publish its next phase after all coactive workers finish"; tracked by #273).

## Target protocol (per language decision)

Use `sync<g>` join: members of the same group that fire in one step commit together; their
writes become visible together; no hand-rolled atomic counter or poll. A regular
**publication node** (explicit `on thread 0`) becomes eligible at the *next* guard sample after
the join and advances the ordinary phase variable.

### Proposed shape for one phase (start with Q15 phase 2 `ain`, the simplest 4-worker phase)

Write-once stage completion flags, fresh per stage (no resets → no cross-worker write of a
shared flag; generator emits `ain_ad0..ain_ad3: Int`):

```briev
sync<ain> on thread 0 node rain0 [rph == 2 && ain_ad0 == 0][...] { compute slice; ain_ad0 = 1; term; };
sync<ain> on thread 1 node rain1 [rph == 2 && ain_ad1 == 0][...] { compute slice; ain_ad1 = 1; term; };
sync<ain> on thread 2 node rain2 [rph == 2 && ain_ad2 == 0][...] { compute slice; ain_ad2 = 1; term; };
sync<ain> on thread 3 node rain3 [rph == 2 && ain_ad3 == 0][...] { compute slice; ain_ad3 = 1; term; };

on thread 0 node rain_pub [rph == 2 && ain_ad0 == 1 && ain_ad1 == 1 && ain_ad2 == 1 && ain_ad3 == 1] {
    gather aq0..aq3 -> g_act[...];   // + prepare next phase state
    rph = 4;                          // publishes/advances past phase 2 (old rph 2->3->4 merged)
    term;
};
```

- Workers never read `rph` for publication and no longer call `AtomicAdd#`/`Load#`; they only
  write their own slice + their own stage flag.
- Guards are sampled once at tick start: in the tick the workers fire, `ain_ad*` are 0, so
  `rain_pub` is not eligible; after the sync-group join, the next tick samples the flags all 1
  → `rain_pub` fires. In that tick the worker guards are excluded by `ain_ad{w} == 0` vs
  publication's `ain_ad{w} == 1` (contradictory sampled comparisons — the #291/#270 ordered
  eligibility proof shape) and `rph == 2` will be false on the following tick after the
  publication writes `rph = 4`.
- Alternative if upstream prefers resettable flags: resets must be confined to the same
  worker or use per-stage flags; write-once is recommended (no cross-worker reset write).
- Publication node is pinned (`on thread 0`) to avoid relying on the default-worker loophole
  (closed by `a051835fd`).

### Acceptance / named tests when #273 lands

1. `Q15-SYNC-1`: regenerate `q15_reactor.bv` with phase 2 migrated (others unchanged / still
   old protocol if the gate allows a mixed program — if not, migrate all phases in the same
   generator change and rely on the golden); compile with the new pinned compiler; run
   `brievc test src/heavy/q15_reactor.bv` → golden step lines unchanged (bit-identical).
2. `Q15-SYNC-2` (negative control): a small fixture with two `sync<g>` members whose guards
   permit co-firing and both write one global → still rejected by the gate.
3. `Q15-SYNC-3`: program with publication node placed on a later tick must see all four
   worker writes (gather parity) and must not fire early when only 1 of 4 has run (a
   one-worker-only variant cannot satisfy the publish guard).
4. `Q15-SYNC-4`: no `AtomicAdd#`, `Load#`, `Store#(rcntp…)`, `ad*` polling remain in the
   migrated phases (grep the generated file); unpinned worker nodes are explicit `on thread w`.
5. Re-run full gate list from `2026-12-16-0820-gate-state-threaded-reactors.md` after all four
   reactors migrate; then delete the worker-0-unpinned workaround and regenerate q16/q17/q18.

## Order of work (when unblocked)

1. Upstream reports native sync-group ordered dispatch landed (watch #273/#270).
2. Migrate one stage (phase 2 `ain`) in `tools/gen_q15_reactor.py`; regenerate; run test 1.
3. If mixed protocol is allowed, qualify all phases one by one; otherwise migrate `emit_phase`
   template for all parallel phases at once and run goldens.
4. Port the same generator change to `gen_q16_reactor.py`, `gen_q17_mtp.py`, `gen_q18_chat.py`
   (their worker phases have the same shape) + hand-written `q14_*`; revert unpinned workaround.
5. Re-run `tools/check_q16.sh`, `tools/check_q17_mtp.py`, q17/q18 goldens.
