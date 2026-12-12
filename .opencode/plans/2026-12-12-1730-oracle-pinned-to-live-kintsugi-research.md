# The oracle's referent is not what the plan assumed

**Date:** 2026-12-12 17:30
**Mode:** RESEARCH (read-only probes; no repo writes outside this note)
**Trigger:** owner — *"Kintsugi is currently live on GPU1 under VITRIOL."* This unblocks
G-P0, and inspecting the live engine changed five things about how the oracle must work.

---

## 1. What is actually listening

Read-only probes against the box:

| probe | result |
|---|---|
| `GET http://127.0.0.1:8279/props` | `{"model_path":"/home/randozart/kintsugi/models/Kintsugi-27B-12G.gguf"}`; `file_type`, `n_ctx_train`, `n_embd`, `n_layer` all **null** |
| `GET :8279/slots` | `[{"id":0,"busy":false,"n_ctx":229376,"prompt":2620}]` |
| `ls -la` on the model | `10,546,687,168` bytes (9.82 GiB), dated 2026-11-25 |
| `GET :8279/metrics` (selected) | `prompt_tokens_total 694674`, `prompt_tokens_cached_total 8.93962e+06`, `tokens_predicted_total 106794`, `tokens_predicted_seconds_total 3127.41`, `n_decode_total 23879` |
| port scan | `:8080` open but no `/props`; the engine answers on **:8279**; `8421-8430` are the Codebender relay family |

Arithmetic worth keeping: **106,794 / 3,127.41 s = 34.14 t/s** lifetime decode average on this
engine, and **8.94M cached vs 0.69M fresh** prompt tokens (≈13× cache dominance). Both are
model-mixed historical counters — anchors for sanity, never gates.

---

## 2. Five corrections to the oracle, visible only from the live engine

### 2.1 `/props` cannot describe the run
`file_type`, `n_ctx_train`, `n_embd` and `n_layer` are null. The window is only obtainable from
`/slots[].n_ctx` (**229,376**), and the quant/arch only from the **GGUF header**. That is a direct
argument for P1a: the oracle cannot be self-describing without a header reader, so the "reader"
is on the critical path for the measurement, not just for parity.

### 2.2 The slot was warm, so the first fixture would be a lie
`prompt: 2620` tokens sat resident on an idle slot. An oracle run that does not control this
measures a prefix-cache hit. Correction: every parity fixture pins `cache_prompt: false`, and a
**separate** `warm-*` fixture exists for latency-with-cache. The harness already has the flag —
what it lacks is the labelling rule (and the run.json field recording the pre-run slot depth).

### 2.3 Cached tokens dominate, so tok/s alone is not a measurement
13× more cached than fresh prompt tokens on this box. Any row that omits
`prompt_tokens_cached`/`prompt_tokens` cannot distinguish "engine faster" from "cache warmer".
Invariant I9 needs that field, not just the fingerprint.

### 2.4 The operating point to beat is ~34 t/s, not ~25
Memory carries 16.5–25 t/s for the VITRIOL/BuffedMod point and 37.7/50.6 t/s for Kintsugi+DFlash2
at 4k/60k. The live engine's lifetime average (34.1) is consistent with the Kintsugi figure. So the
plan's "parity" target is engine-dependent and must be stated per engine, at stated depth, with the
drafter configuration — otherwise G-P4 compares against the wrong number.

### 2.5 **The referent changed**: this is `kintsugi-engine`, not our in-tree build
The plan's P0 says "drive `vitriol-server`". What is live is the **reference Kintsugi build** with
`Kintsugi-27B-12G.gguf` (9.82 GiB, in `~/kintsugi/models/`). Our in-tree `engine/` builds
`vitriol-server` and the plan's P1 pinned profiles were the **BuffedMod IQ3_S_XL** file
(`~/Models/…mtp-Q6K.gguf`, 12.45 GB). Those are different models *and* different engines.

Consequence — this needs an owner decision before P1 continues:

- **A. pin to what Officina actually uses** (Kintsugi, live now): oracle is runnable today, P1's
  profiles become Kintsugi's tensors, and "parity" means parity with the reference fork.
- **B. pin to our in-tree engine** (BuffedMod IQ3_S): requires starting `vitriol-server` on the
  BuffedMod profile (GPU contention with the live Kintsugi slot), and parity means parity with our
  fork — the one we intend to *replace*, which is arguably the right referent for a migration.
- **C. pin to both**, one oracle directory per engine, and treat the Briev engine as "must match
  the engine it replaces, and not regress against the other". More work, but the honest one if the
  intent is to eventually serve Kintsugi-class throughput.

My read: **C**, because the migration seam is Officina's client, and Officina is pointed at
Kintsugi today. But A is the cheapest way to get G-P0 green this evening.

---

## 3. What I did not do, and why

The oracle writes `briev-infer/oracle/<ts>/*.json`, which is a repo write, and RESEARCH mode
permits Markdown only. So the harness was **not** run against the live engine. It is runnable now:

```bash
cd ~/Desktop/Projects/briev-infer
VITRIOL_URL=http://127.0.0.1:8279 scripts/oracle.sh --repeat 3   # G-P0
```

Before that run, two small harness edits are needed, both from §2: label cold vs warm fixtures
explicitly, and record the pre-run slot depth + cached-token counts in `run.json`. Neither is
speculative; both are consequences of what the live slot showed.

---

## 4. Risk this introduces

Running the oracle on a live engine **fills the slot's KV** (8 fixtures × 48–96 tokens, plus the
prompts). That displaces the operator's warm prefix and costs GPU time on the card the session is
using. It is cheap (minutes, <1% of a 229k window) but it is not free, and the oracle must say so:
a `--confirm-live` flag, or a documented "run when idle" rule, so nobody fires it mid-turn.

---

## 5. Citations

Local (paths as probed at 17:30):
- `127.0.0.1:8279` `/props`, `/slots`, `/metrics` — values quoted in §1.
- `/home/randozart/kintsugi/models/Kintsugi-27B-12G.gguf` — 10,546,687,168 bytes.
- Plan: `.opencode/plans/2026-12-12-1710-briev-inference-engine-tranche-1-plan.md` (§P0, §P1, I2, I9).
- Research: `.opencode/plans/2026-12-12-1640-briev-inference-engine-gpu-backend-research.md` (§3 numbers).
- `briev-infer/scripts/oracle.sh` — harness as committed (`242a92f`).
- `AGENTS.md` — window ≠ depth: a 229,376 window says nothing about usable depth; the oracle
  records `prompt` (2620 here) for exactly this reason.

Web: none used this turn — every claim above is a live probe on this host.

---

## 6. Open question for the plan

Which referent (§2.5 A/B/C), and does G-P0's "hash stable 3×" apply per engine or per engine+model
pair? The latter is the correct form if the Briev engine is ever to serve more than one model.
