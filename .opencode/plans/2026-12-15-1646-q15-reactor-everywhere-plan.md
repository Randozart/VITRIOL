# Q15 plan — reactor everywhere: multi-token parallel forward (all matvecs on 4 workers)

**Date:** 2026-12-15 16:46
**Predecessor:** [2026-12-15-1542-q14-verification.md](2026-12-15-1542-q14-verification.md) (Q14-C: reactor forward 14.76 s/token wall, bit-identical logits)
**Repos:** `briev-infer` (local master @ `967c710`), `VITRIOL` (docs), `briev-lang` read-only (main)

## Goal

Make the parallel reactor the *real* forward path and parallelize the remaining
big matvecs. Two halves:

1. **(a) multi-token reactor forward** — a `q15_reactor.bv` driver that runs the
   5-token prompt "The capital of France is" + 3 greedy generations
   (`[11751, 13, 198]`) through the phase machine with `pos`/state across tokens,
   verified against the `q13_chain` golden values.
2. **(b) attn/ssm matvecs on the 4 `on thread` workers** — split the sequential
   `attn_layer` / `ssm_layer` (the remaining ~8 s of the 14.8 s) into phases and
   put attn q/k/v/out and ssm qkv/gate/alpha/beta/out on workers like the Q14-C
   FFN/lm_head phases.

Target: **wall ≤ 10 s/token** (from 14.8), measured with `tools/bench_q12.sh`,
with step parity to `q13_chain.golden` and unchanged sequential goldens.

## Research findings (what the code says)

### Current structure (`briev-infer`)

- `src/heavy/q35lib.bv` (1294 lines) holds all model code. Time split of the 12G
  forward after Q14-A: FFN gate/up/down + lm_head were fused (`acc_*` +
  `g_f16tab`, `q_row_dot`, `q35_lm_head`, `q35_top5_from`); `attn_layer`
  (line 957) and `ssm_layer` (1026) still do sequential `q_matvec` calls.
- `q14_reactor_fwd.bv` (405 lines) is a pure reactor program (no `main`): 9
  phases (`rph` 0..8), 19 nodes. Phases 2/4/7 are 4-worker parallel (FFN gate/up
  4352 rows each, ffn_down 1280 rows each, lm_head 62080 rows each); each
  worker writes its own top-level `Float[]` (`gw/uu/dn/lw`), sets a done flag,
  `AtomicAdd#(rcntp, 1)`; worker 0 polls `Load#(rcntp, 8)` and flips the phase.
- MAC profile / timing: attn 2.0 s + ssm 6.7 s (Q13-E, pre-Q14-A) of which the
  matvecs are 27 % of 26.9 GMAC (attn q/k/v 1.68 G, attn_out 0.5 G,
  ssm qkv/gate 4.0 G, ssm_out 1.5 G, alpha/beta tiny). Parallelizing them is
  the ~5–6 s win; the SSM conv + delta-net + norms remain serial (~1–2 s).
- `attn_layer(m, ds, il, pos)` (rows/cols per matvec):
  q `12288×NEMB` (HO→QO, `qt_off[b+1]`), k `1024×NEMB` (HO→KO, b+2),
  v `1024×NEMB` (HO→VO, b+3); then per-head q norm + rope (`qt_off[b+4]`),
  k norm + rope (b+5), KV cache write at `pos` (`g_kv`), causal GQA attention
  over 4 kv heads (6 q heads each), sigmoid gate from the 2nd 256 of each
  512-head slice → AO; then attn_output `5120×6144` (AO→OUTO, b+6).
- `ssm_layer(m, ds, il, pos)`: qkv `10240×NEMB` (HO→QO, b+11),
  gate `6144×NEMB` (HO→GO, b+12), alpha `48×NEMB` (HO→QB, b+13),
  beta `48×NEMB` (HO→KB, b+14); then conv1d (kernel 4, 3 taps in `g_conv`,
  `qt_off[b+15]`), L2 norms of q/k (overwrite QB/KB[0..2048]), gates
  (`gv_alpha/beta/g` from `gv_alpha[b] = g_act[QB[b]]`, `gv_beta[b] = g_act[KB[b]]`
  before the norms overwrite), gated delta net (48 heads × 128×128 on `g_delta`),
  gated RMSNorm (b+18) × silu(z) → AO; then ssm_out `5120×6144`
  (AO→OUTO, b+19).
- Debug prints in `attn_layer` (`il == 3`: q_full, q_norm/gate, attn_gated,
  attn_output) and `ssm_layer` (`il == 0`: qkv, z, conv_silu, q_norm, ssm_out,
  linear_attn_out) are part of the q12/q13 goldens; `q35_forward` adds
  attn_norm / attn_residual / l_out-<k> prints. The Q14-C reactor golden
  contains only the prints of the called helpers.
- Heavy goldens are line-exact text: `q13_chain.golden` publishes
  `step0 argmax=11751 best=17.5141449 top2=264:14.935214`,
  `step1 argmax=13 best=19.3997726 top2=11:18.1419163`,
  `step2 argmax=198 best=14.5718651 top2=271:13.9150486`,
  `chain=11751 13 198`, `CHAIN_OK=true`. `q13_e2e.golden` adds `text=[ Paris.\n]`.

### Compiler/reactor model (`briev-lang` main)

- Imported files are spliced into the top-level item list (`import_resolver.rs`
  `resolve_imports_inner`), so an imported module *can* carry nodes — but the
  Q15 design does not rely on that: one self-contained reactor driver file
  (like `q14_reactor_fwd.bv`).
- Pinned thread programs (`lib/runtime/briev_rt.c` `briev_workers_start`):
  4 OS workers (worker 0 = main thread) execute one **tick** per iteration
  (release barrier → per-worker tick fn → done barrier); no sleep in the tick
  loop. A phase flip by worker 0 is therefore observed by the other workers
  on the next tick (µs: barrier round-trip + cheap node-pre checks). The
  poll-across-ticks pattern from Q14-C is the supported way to synchronize.
- Race gate: node pairs with different single-comparison phase guards
  `[rph == k1]` vs `[rph == k2]` are provably disjoint; same-phase siblings
  need disjoint writes → per-worker arrays (issues #261/#262). Only thread-0
  nodes print (worker bodies call pure `q_row_dot`).
- Liveness: cycles need a completion declaration — worker nodes use
  `[dW == 1]` postconditions (as the Q14-C lm_head workers do) and the setup
  node uses `[rph == 1]`. Thread-0 nodes keep `[true]`.
- #263 (AtomicAdd# result rejected by the IR verifier) still applies: discard
  the return value, poll with `Load#`.
- #259 warning (`when` guard ending in bare term/endprogram is a convergence
  checkpoint) appeared in the Q14-C build for `rsetup` and is benign.

## Design

### Part 1 — `q35lib.bv` refactor (pure, sequential goldens must not move)

Split the two layers into reusable mid-parts so the reactor reuses the exact
sequential math instead of duplicating it:

- `defn attn_mid(m, ds, il, pos) -> Int` — everything after q/k/v matvecs up to
  (excluding) attn_output: head q norm + rope, k norm + rope, KV write,
  causal GQA attention, gate → AO. Expects QO/KO/VO filled in `g_act`.
  Keeps the `il == 3` prints `L3 q_full` (moved here from attn_layer, value =
  `sum_act(QO, 12288)`) and `L3 q_norm/gate`, `L3 attn_gated` in that order.
- `attn_layer` = 3 `q_matvec` (q, k, v, same order) + `attn_mid` + attn_output
  `q_matvec` + the `L3 attn_output` print. Print sequence unchanged.
- `defn ssm_mid(m, ds, il, pos) -> Int` — conv1d + silu, q/k L2 norms, gates,
  gated delta net, gated RMSNorm. Expects QO/GO filled and the 48 raw alpha /
  beta values at `QB[0..48]` / `KB[0..48]` (the function starts with the
  `gv_alpha[h]/gv_beta[h]` copies exactly as today). Prints `L0 qkv` then
  `L0 z` first (values = sum_act of QO/GO, unchanged), then `L0 conv_silu`,
  `L0 q_norm`, `L0 ssm_out`.
- `ssm_layer` = 4 `q_matvec` (qkv, gate, alpha, beta) + `ssm_mid` + ssm_output
  `q_matvec` + `L0 linear_attn_out` print. Print sequence unchanged.

Note: in the reactor only the mid-parts' prints appear (the `*_layer` wrappers
are not called), so the `L0 linear_attn_out` / `L3 attn_output` lines stay
sequential-only — same as Q14-C today.

### Part 2 — `src/heavy/q15_reactor.bv`: multi-token reactor driver

Self-contained pure reactor program (imports `std/os/mem.bv`, `std/char.bv`,
`std/byte_at.bv`, `std/env.bv`, `../lib/engine.bv`, `../lib/iqgrid.bv`,
`q35lib.bv`). Generated by a small helper `tools/gen_q15_reactor.py` (kept in
the repo so the 28 worker nodes and split sizes stay consistent and the
worker count is a parameter); the generated `.bv` is committed.

Script: `rtoks[0..5] = 760, 6511, 314, 9338, 369` (NPP = 5), generate
NGEN = 3 greedy tokens; 7 forwards (pos 0..6) and 3 lm_heads.

State globals: `rph`, `ril`, `rpos`, `rng` (generated count), `rds`,
`rmap_ptr`, `rmap_len`, `rcntp` (heap 8-byte completion counter),
`rtoks: Int[16]`, `rgen: Int[4]`, `t_start`, `t_last`,
and per-phase per-worker done flags `ad{aod,sd,sod,gd,dd,ld}0..3` (28 Ints).
Per-worker float arrays (top-level, static storage):

| phase | per-worker arrays (per worker) | rows × cols | src → dst |
|---|---|---|---|
| attn_in | `aq[3072]`, `ak[256]`, `av[256]` | 12288/1024/1024 × 5120 | HO → QO/KO/VO |
| attn_out | `ao[1280]` | 5120 × 6144 | AO → OUTO |
| ssm_in | `sq[2560]`, `sz[1536]`, `sa[12]`, `sb[12]` | 10240/6144/48/48 × 5120 | HO → QO/GO/QB/KB |
| ssm_out | `so[1280]` | 5120 × 6144 | AO → OUTO |
| gate/up | `gw[4352]`, `uu[4352]` | 17408 × 5120 | HO → W1O/W2O |
| down | `dn[1280]` | 5120 × 17408 | W1O → OUTO |
| lm_head | `lw[62080]` | 248320 × 5120 | HO → lb |

Phase table (17 values, single-comparison guards only):

| rph | node(s) | thread | work |
|---|---|---|---|
| 0 | `rsetup` | 0 | map, ds, classify, `q35_reset()`, alloc + zero `rcntp`, seed `rtoks`, embed `rtoks[0]`, `t_start` → 1 |
| 1 | `rpnorm` | 0 | `rmnorm2(XO→HO, qt_off[ril*NKIND+0])`; `ril % 4 == 3` → 2 else → 6 |
| 2 | `rain0..3` | 0..3 | q/k/v row slice per worker → 3 |
| 3 | `ramid` | 0 | gather QO/KO/VO; reset flags/counter; `attn_mid(m, rds, ril, rpos)` → 4 |
| 4 | `raout0..3` | 0..3 | attn_output row slice → 5 |
| 5 | `rapost` | 0 | gather OUTO; XO += OUTO; post-attn norm (`qt_off[ril*NKIND+7]` → HO) → 10 |
| 6 | `rsin0..3` | 0..3 | qkv/gate/alpha/beta row slices → 7 |
| 7 | `rsmid` | 0 | gather QO/GO/QB/KB; reset; `ssm_mid(m, rds, ril, rpos)` → 8 |
| 8 | `rsout0..3` | 0..3 | ssm_out row slice → 9 |
| 9 | `rspost` | 0 | gather OUTO; XO += OUTO; post-attn norm → 10 |
| 10 | `rgu0..3` | 0..3 | ffn gate/up row stages → 11 |
| 11 | `rpostgu` | 0 | gather W1O/W2O; `silu(gate)*up` → 12 |
| 12 | `rdn0..3` | 0..3 | ffn_down row stages → 13 |
| 13 | `rpostdn` | 0 | gather OUTO; XO += OUTO; `ril++`; then: `ril < NLAY` → 1; else if `rpos < NPP-1` → advance (`rpos++`, embed `rtoks[rpos]`, `ril = 0`) → 1; else → 14 |
| 14 | `rnorm` | 0 | `rmnorm2(XO→HO, on_off)` → 15 |
| 15 | `rlm0..3` | 0..3 | lm_head row stages → 16 |
| 16 | `rfin` | 0 | gather lb (ascending chunks, `sum` accumulated in VOCAB order), `q35_top5_from`, print step line, record `rgen[rng]`, `rng++`; if `rng < NGEN`: `rpos++`, embed token, `ril = 0` → 1; else print chain/dump/close, `unmap`, `endprogram` |

- Worker node pattern (one node per worker per parallel phase, post `[dW == 1]`):
  `when d{w} == 0 { let m = r_map(); ...row loops q_row_dot into own arrays...;
  d{w} = 1; AtomicAdd#(rcntp, 1); };` and on worker 0 only:
  `let n: Int = Load#(rcntp, 8); when d0 == 1 && n == 4 { rph = <next>; }; term;`.
  Post nodes reset `d0..d3 = 0` and `Store#(rcntp, 0, 8)` *before* setting the
  next `rph`.
- `rfin` output lines (golden): `step{rng} argmax={t} best={top_v[0]}
  top2={top_id[1]}:{top_v[1]} sum={sum}` for each generated token,
  `chain={11751} {13} {198}`, `Q15_OK=true/false`
  (bool of chain == 11751,13,198), `logits_dump={wr}` after writing
  `/tmp/q15_reactor_logits.bin` (the last step's logits; overwrite per step).
- Env-gated timing (not in golden): `Q15_TIMING=1` prints
  `step{rng} tok_ms={delta}` per forward using `ClockMonotonicNs#` (t_last
  updated in `rfin`) and `total_ms=` at the end.
- `Q15_OK` check inside `rfin`: `rgen[0] == 11751 && rgen[1] == 13 &&
  rgen[2] == 198` computed from the recorded tokens.

### Part 3 — sequential-vs-reactor bit comparison (env-gated, goldens untouched)

Add to `q13_chain.bv` (import `std/env.bv`, guarded by `get_env_int("Q15_DUMP") == 1`):
write the step-2 logits `lb` to `/tmp/q15_seq_logits.bin` and print
`seq_logits_dump=<bytes>`. With env unset the program prints exactly today's
lines → `q13_chain.golden` stays byte-identical. Verification then compares
`md5sum` of `/tmp/q15_seq_logits.bin` (sequential) and
`/tmp/q15_reactor_logits.bin` (reactor step 2) — bit-exact check of a
multi-token, K0-accumulated (7-forward) chain.

## Work packages & commits

- **Q15-A** (`q35lib.bv` refactor): split `attn_mid` / `ssm_mid`; build; run
  all 7 heavy tests → goldens byte-identical; `brievc test src` 40/40; commit.
- **Q15-B** (`tools/gen_q15_reactor.py` + `src/heavy/q15_reactor.bv` +
  `.golden`): build, run; check the three step lines equal
  `q13_chain.golden`'s (`best=` floats exact); 3 runs identical → freeze
  golden; `brievc test src/heavy/q15_reactor.bv` PASS; commit.
- **Q15-C** (bench + bit compare): `tools/bench_q12.sh /tmp/.../q15_reactor 3`
  (user/wall min+median + load), `Q15_TIMING=1 ./q15_reactor` per-forward ms;
  `Q15_DUMP=1` on `q13_chain` + md5 of both logits dumps; optional tweaks if
  a phase dominates unexpectedly (e.g. split sizes) re-verified against
  goldens; commit.
- **Q15-D** (verification note + memory + final gate): write
  `VITRIOL/.opencode/plans/2026-12-15-HHMM-q15-verification.md` (numbers,
  tables, invariants→evidence, new issue URLs if any), update memory,
  run final `brievc test src` (40/40) + heavy suite; `GRIND: DONE`.

Commands:
- build: `../briev-lang/target/release/brievc build src/heavy/q15_reactor.bv --out /tmp/q15react`
- heavy: `for t in q12_fwd q13_prefill q13_kv_parity q13_chain q13_e2e q14_thread_spike q14_reactor_fwd q15_reactor; do brievc test src/heavy/$t.bv; done` (background, ~15 min for the sequential ones)
- suite: `brievc test src` (~2m15s, 40/40)
- bench: `tools/bench_q12.sh /tmp/q15react/q15_reactor 3`

## Invariants

- **Q15-I1 (sequential path unchanged)**: the refactor of `attn_layer`/`ssm_layer`
  into `*_mid` parts changes no computation and no print order — pinned by the
  7 heavy goldens (`q12_fwd`, `q13_prefill`, `q13_kv_parity`, `q13_chain`,
  `q13_e2e`, `q14_thread_spike`, `q14_reactor_fwd`) staying byte-identical and
  `brievc test src` staying 40/40.
- **Q15-I2 (parallel forward bit-identical to sequential)**: the multi-token
  reactor's generated tokens and per-step top scores equal the sequential
  chain — pinned by `q15_reactor.golden`'s step lines being equal to
  `q13_chain.golden`'s (`argmax/best/top2` at steps 0–2) and, bit-exact, by
  `md5(/tmp/q15_reactor_logits.bin) == md5(/tmp/q15_seq_logits.bin)` in the
  Q15-C check. (Same accumulation order: `q_row_dot` rows == `q_matvec` rows;
  gathers preserve index order; `sum` accumulated in VOCAB order.)
- **Q15-I3 (reactor covers prefill + chain)**: `q15_reactor.bv` runs the
  multi-token pos 0..6 forward with persistent KV/conv/delta state and the
  greedy feedback loop — pinned by `Q15_OK=true` + `chain=11751 13 198` in
  `q15_reactor.golden` and `brievc test src/heavy/q15_reactor.bv` PASS.
- **Q15-I4 (no gate evasion)**: only single-comparison phase guards, per-worker
  float arrays, discard AtomicAdd# result + Load# poll, completion
  postconditions on worker nodes; no inline `praetor:ignore`, no compiler edits.
- **Q15-I5 (determinism)**: repeated runs of `q15_reactor` produce identical
  output/golden (3-run check in Q15-B); bootstrap/thread ordering cannot change
  numerics because each phase's writes are joined before the next phase's reads
  (barrier + counter).
- **Q15-I6 (measured speedup)**: wall time per forward measured with
  `bench_q12.sh` (load recorded) and Q15_TIMING per-step ms; acceptance target
  wall ≤ 10 s/token (≈1.5× over Q14-C's 14.8 s), with the remaining time
  attributed (serial mid-parts vs parallel vs setup) in the verification note.

## Risks & contingencies

1. **Liveness/race gate rejections on new nodes** — planned postconditions
   `[dW == 1]` on all 28 worker nodes; if a cycle still lacks a completion,
   extend the postcondition pattern (as Q14-C's `[ldW == 1]` fix). If the gate
   rejects a pair we believe disjoint, record it and file a briev-lang issue
   with the minimal repro; work around with per-worker arrays/extra phase flag.
2. **Gains smaller than expected** (serial mid-parts or phase-tick overhead
   dominate) — the `Q15_TIMING` data decides; follow-up (not in scope):
   parallelize the SSM delta-net/gated norm across heads with per-worker AO
   slices, or the conv over channels.
3. **Compiler analysis/build time blowup** on a 38-node reactor — monitor
   `brievc build` time; if a node-count threshold misbehaves, split per-phase
   drivers or file an issue.
4. **q13_chain edit for Q15-D**: env-gated dump must leave the default golden
   identical (re-run the golden test after the edit; it's part of the run).
