# briev-lang gate state — threaded reactors vs `a051835fd` (2026-12-16 08:20)

**Context:** the Q16/Q17/Q18 verification notes record gates run with `brievc` built from
briev-lang main `1ee56ea13` (reactor semantics: unpinned nodes were exempt from the
cross-worker check; worker-0 nodes were unpinned as the documented workaround for #270).
Later on 2026-12-16 the compiler landed **`a051835fd` "Check races for nodes placed on worker
zero by default"**, which closes exactly that exemption (it fixes the hole reported in #270 —
good), and **`cf4ef7517` "Order prepared CUDA uploads on the launch stream"**, which fixes
**#271**. The relaxation that makes phased reactors legitimate again — "ordered eligibility"
(guards evaluated once at tick start, exclusive-guard body conflicts relaxed) — is *planned*
in `briev-lang/docs/plans/…ordered-threaded-eligibility…` (created 07:31, status `planned`)
but not yet implemented.

## Current gate status (brievc rebuilt from main after 08:00, `a051835fd` HEAD)

| program | compiles? | why |
|---|---|---|
| `brievc test src` (suite) | **41/41 PASS** | non-threaded tests; `a4_parity` passed this run (#271 fixed) |
| `src/heavy/q12_fwd.bv` | **PASS** | sequential |
| `src/heavy/q13_prefill.bv` | **PASS** | sequential |
| `src/heavy/q13_kv_parity.bv`, `q13_chain.bv`, `q13_e2e.bv` | expected PASS (sequential, unchanged; verified on `1ee56ea13`) | — |
| `src/heavy/q14_thread_spike.bv` | **rejected** | thread gate (worker-0 ↔ worker pairs: shared phase/arrays) |
| `src/heavy/q14_reactor_fwd.bv` | **rejected** | same |
| `src/heavy/q15_reactor.bv` | **rejected** | e.g. `'rlm1' (worker 1) and 'rfin' (worker 0) both touch 'lw1'` |
| `src/heavy/q16_reactor.bv` | **rejected** | same class (`ril`, `qt_off`, per-worker arrays, flags) |
| `src/heavy/q17_mtp.bv`, `q17_mtp_parity.bv` | **rejected** | same class |
| `src/heavy/q18_chat.bv` | **rejected** | e.g. `'bdn3' (worker 3) and 'rpostdn' (worker 0) both touch 'ril'` |
| `src/q18_tok.bv` (suite) | **PASS** | no threads |

The reactors' *source and goldens are unchanged*; they compiled, ran and matched their goldens
on `1ee56ea13`, and every rejected pair has **contradictory phase guards** (`[rph == k]` vs
`[rph == k±1]`) whose flips are gated by an `AtomicAdd#` completion count — the exact case the
ordered-eligibility plan will legalise. A comment with the diagnostics and the four programs as
acceptance fixtures was added to **#270**
(<https://github.com/Randozart/briev-lang/issues/270#issuecomment-7762440211>).

## What to re-run when ordered eligibility lands

In `briev-infer` (no source changes expected):

```
brievc build src/heavy/q15_reactor.bv && brievc test src/heavy/q15_reactor.bv
brievc test src/heavy/q14_thread_spike.bv src/heavy/q14_reactor_fwd.bv
brievc test src/heavy/q16_reactor.bv src/heavy/q16_bcheck.bv
brievc test src/heavy/q17_mtp_parity.bv src/heavy/q17_mtp.bv
brievc test src/heavy/q18_chat.bv
brievc test src            # expect 41/41
tools/check_q16.sh /tmp/q16react/q16_reactor
python3 tools/check_q17_mtp.py
```

If the new dispatch changes guard sampling, the goldens are the contract (step lines, chain,
reply text). The `unpinned worker 0` workaround should then be **reverted** in
`gen_q15_reactor.py` / `gen_q16_reactor.py` / `gen_q17_mtp.py` / `gen_q18_chat.py` and the
hand-written `q14_*` files (put `on thread 0` back), so the gate proves the pairs again instead
of relying on the (now closed) unpinned exemption.

## Perf numbers remain valid

The Q16/Q17/Q18 measurements were taken with the reactors running under `1ee56ea13`; their
correctness evidence (bit-identical logits md5, chain parity, chat parity vs `vitriol-server`)
stands regardless of the gate revision. Only the *gate* needs re-running, not the analysis.
