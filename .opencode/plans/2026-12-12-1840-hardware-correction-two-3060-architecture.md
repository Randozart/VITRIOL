# Hardware correction: two RTX 3060s, and what that actually implies

**Date:** 2026-12-12 18:40
**Mode:** RESEARCH
**Status:** supersedes the hardware reasoning in
[2026-12-12-1810-inference-architecture-sota-research.md](2026-12-12-1810-inference-architecture-sota-research.md) §2–§3.

## 0. The error, and its source

I claimed a GTX 1070 Ti and built a roofline and a "sm_61 fallback" plan on it. **The box has
two RTX 3060 12 GB.** The stale fact came from `VITRIOL/CLAUDE.md:29` ("GTX 1070 Ti, 8 GB
VRAM, CC 6.1, PCIe 3.0 x16"), which I read as current. That line is the drift; the reports
under `.opencode/plans/2026-08-*` that mention the 1070 are correctly historical.

I should have run `nvidia-smi` before deriving anything. Doing that now changes **four**
conclusions, including one that inverts my "20 % overhead headroom" claim.

## 1. Verified inventory (this host, this turn)

| | GPU 0 | GPU 1 |
|---|---|---|
| name | NVIDIA GeForce RTX 3060 | NVIDIA GeForce RTX 3060 |
| VRAM | 12,288 MiB (**10,355 free**) | 12,288 MiB (**985 free**) |
| compute capability | **8.6** (sm_86) | **8.6** |
| PCIe (max / current) | **Gen3 x16 / Gen1 x16** | **Gen3 x16 / Gen3 x16** |
| max mem clock | 7,501 MHz | 7,501 MHz |
| current mem clock | 405 MHz (idle) | 7,301 MHz |
| utilisation | 35 % | **100 %** (Kintsugi resident) |
| power limit | 120 W | 120 W |
| driver | 620.73.04 | 620.73.04 |

Topology: **`PHB`** — both cards sit behind the host bridge. **No NVLink, no shared PCIe
switch.**

Two immediate consequences:

- **Both cards are sm_86.** The sm_61/fp32-pipe fallback I designed for is dead weight.
  Ampere has tensor cores, fast fp16, and `sm_86` is a single target for the whole programme.
  The plan's I5 stays (no mma when capability says so) but is no longer load-bearing.
- **GPU 0 reports Gen 1 while idle** (405 MHz memory clock, 35 % util). `pcie.link.gen.max`
  is 3, so this is very likely PCIe ASPM down-clocking rather than a bad slot. It must be
  **verified under load** before anything is designed around card 0 — a card that stays at
  Gen1 while working is a 4× link penalty. The check is in §6.

## 2. Bandwidth, derived from the machine rather than a spec sheet

The card reports a 7,501 MHz max memory clock. GDDR6 is double-data-rate, and the 3060
12 GB has a 192-bit bus:

```
7,501 MHz × 2 (DDR) × 192 bit / 8 = 360 GB/s per card
```

That is the number the whole analysis rests on, and it comes from this host.

## 3. The roofline result, and why it inverts my earlier claim

The live checkpoint is `Kintsugi-27B-12G.gguf` = **10,546,687,168 B = 9.82 GiB** (probing
`:8279`). A single 3060 at 360 GB/s:

```
9.82 GiB / 360 GB/s = 29.28 ms per weight pass  →  34.15 tok/s ceiling
```

The live engine's own lifetime average from `/metrics`:

```
106,794 tokens / 3,127.41 s = 34.14 tok/s
```

**34.14 against a 34.15 ceiling — 99.97 %.** On one card, the engine is *at* the
memory-bandwidth roofline for its representation. Two caveats, both of which matter:

1. Those counters are cumulative since the engine started and mix depths, models and
   speculative drafts. It is an *average*, not a benchmark.
2. Speculation should let it beat the naive one-pass-per-token bound (more tokens per weight
   pass), so landing exactly on the bound suggests the extra tokens are being paid for in
   extra reads, or that the average is coincidentally aligned.

Either way the design conclusion is the same, and it is the opposite of what I wrote before:
**there is no large "launch-overhead headroom" to recover.** My "20 % headroom" came from
comparing a 25 t/s VITRIOL figure against a wrong-card ceiling. On this hardware the engine
is bandwidth-saturated, so the only levers that remain are:

- **fewer bytes per token** (representation: weights and KV), and
- **more tokens per byte-pass** (speculation depth and draft acceptance),

plus using the **second card** for work that runs *in parallel* rather than splitting one
token stream.

The oracle exists to settle the averaging question: `--repeat 3` against `:8279` gives a
per-fixture hash and timings instead of a lifetime mean.

## 4. Two-GPU reality over `PHB`

| path | bandwidth | vs on-card |
|---|---|---|
| HBM on one 3060 | 360 GB/s | 100 % |
| PCIe Gen3 x16 (both max) | ~16 GB/s theoretical, ~12–14 practical | **≈4 %** |
| PCIe Gen1 x16 (if GPU0 stays down-clocked) | ~4 GB/s | ≈1 % |

Therefore:

- **Tensor parallelism across these two cards is not viable.** An all-reduce per layer would
  cost more than the compute it divides.
- **Pipeline (layer-split) parallelism at batch 1 buys capacity, not speed.** With one
  request in flight, stage 2 cannot start before stage 1 finishes, so the per-token time is
  the *sum* of the stages plus a hop — strictly worse than one card, which is exactly what
  the 2026-11 Kintsugi trial observed (2-GPU layer split deadlocked; single card 14.1 t/s
  no-draft, 37.7 t/s with DFlash2).
- **The correct use of card 0 is a parallel workload**: the draft/speculation model with its
  own weights and KV, an embedding/reranker, vision/voice side-models, or a second session.
  All of those scale with *independent* work; none involves splitting a token stream.

If a future model must exceed 12 GiB, the rule is: **one stage boundary only**, hot stage on
GPU1 (Gen3 confirmed), and accept the hop cost explicitly.

## 5. The product constraint, restated as arithmetic

One card holds 12,288 MiB. Reserve ~0.7 GiB for compute/scratch and ~1.5 GiB for the
desktop on GPU0 (GPU1 has none when it runs the engine). So the usable budget for
weights + KV is about **11.5 GiB on GPU1**.

| scenario | weights | KV @200k filled | total | fits 12 GiB? |
|---|---|---|---|---|
| current (3.1 bpw, q4_0 KV ≈19.1 KiB/tok) | 9.82 GiB | 3.64 GiB | **13.46 GiB** | **no** |
| 3.1 bpw + 2-bit KV (≈9.5 KiB/tok, est.) | 9.82 GiB | 1.81 GiB | 11.63 GiB | barely (0.1 GiB spare) |
| 3.1 bpw + per-layer KV (KIVI-style, avg ≈6 KiB/tok) | 9.82 GiB | 1.15 GiB | 10.97 GiB | yes, 0.5 GiB spare |
| 2.5 bpw + per-layer KV | 7.9 GiB | 1.15 GiB | 9.05 GiB | yes, comfortable |
| 2.0 bpw + per-layer KV | 6.3 GiB | 1.15 GiB | 7.45 GiB | yes, room for a deeper draft |

The KV-per-token figures beyond the measured 19.1 KiB are **estimates** derived from the
KIVI result (per-channel K, per-token V, 2-bit ⇒ roughly half the bytes) and must be
measured, not assumed.

This is why the live engine fits 229,376 *window* in 10.9 GiB while only **2,620 tokens are
filled**: window ≠ depth, and a quantised/paged KV tracks filled tokens, not the declared
window. Any memory claim must state the filled count (house rule, and now load-bearing).

**Corrected G-P7:** *27B class, ≥200,000 filled tokens, ≥30 t/s decode, **≤ 11.5 GiB on a
single 12 GiB card*** — not "≤16 GB across both cards", which silently assumed the cards
could be pooled at full bandwidth. They cannot; `PHB` gives 4 %.

## 6. The one measurement that should happen before any design

Settle GPU 0's link under load:

```bash
# idle (already observed): Gen1 x16
nvidia-smi --query-gpu=index,pcie.link.gen.current,pcie.link.width.current --format=csv
# under load: run a compile or a benchmark that occupies GPU0, then re-query
# expect Gen3 x16; Gen1 under load means a slot/riser/BIOS issue
```

If GPU0 is genuinely Gen1, its best role narrows further: draft models are small and
read-mostly, so even 4 GB/s may be acceptable, but weight streaming to it is not.

## 7. What changes in the architecture note

| earlier claim | corrected |
|---|---|
| GTX 1070 Ti, sm_61, no tensor cores | **2 × RTX 3060, sm_86**, tensor cores available |
| 8 GiB + 12 GiB, asymmetric split 27/21 | **2 × 12 GiB, symmetric, `PHB`**, no NVLink |
| "≈31 t/s ceiling; measured 25 ⇒ 20 % headroom" | **≈34.15 t/s ceiling; measured 34.14 ⇒ at the roofline** |
| "the cheapest win is launch-overhead removal (T1.5/G-P6)" | **not supported here.** Graph capture is still correct engineering, but it is not where the next 20 % lives |
| "sm_86 first, sm_61 honest fallback" | **sm_86 only**; one target, one kernel family — a real simplification |
| "≤16 GB across both cards" | **≤11.5 GiB on one card** |

Promoted in its place: **KV bytes/token** (now the primary lever, because weights are at the
roofline) and **speculation acceptance** (the only way to get more tokens per weight pass).

## 8. What I would measure next, cheaply

1. `oracle.sh --repeat 3` against `:8279` — per-fixture decode t/s at 64/96 tokens, so the
   34.14 lifetime mean is replaced by a controlled number (and the averaging caveat dies).
2. A filled-depth sweep at 4k / 32k / 120k with the drafter on and off, recording
   `prompt_tokens_cached` and bytes/token — this distinguishes "KV is cheap" from "the
   average hid it".
3. `nvidia-smi` link query under load (§6).
4. One Q4_0 matvec through the PTX plan path, measured in bytes/s against the `.cu` kernel
   — the only number that says whether the Briev kernel path is competitive at all.

## 9. Doc drift to fix (owner's call — outside this mode's writable scope)

`VITRIOL/CLAUDE.md:29` still states the 1070 Ti. It is the file an agent reads first, and it
cost this session a wrong analysis. It should say: *two RTX 3060 12 GB, sm_86, driver
620.73.04, `PHB` topology (no NVLink)*. `AGENTS.md`'s dual-GPU guidance (tensor_split 27/21,
external-tenant preconditions) is written for the old pair and is now misleading: with two
identical cards the split is symmetric or absent, and the "Lares must be stopped" rationale
for 27/21 no longer applies.

## 10. Citations

Local, read this turn:
- `nvidia-smi --query-gpu=…` and `nvidia-smi topo -m` — §1 values verbatim.
- `:8279/props` → `Kintsugi-27B-12G.gguf`; `:8279/slots` → `n_ctx 229376, prompt 2620`;
  `:8279/metrics` → `tokens_predicted_total 106794`, `tokens_predicted_seconds_total 3127.41`.
- `VITRIOL/CLAUDE.md:29` — the stale hardware line.
- `.opencode/plans/2026-12-12-1730-…-kintsugi-research.md` — live-engine probing method.
- `.opencode/plans/2026-12-12-1710-…-plan.md` — G-P7 as originally written.
- Kintsugi trial figures (single-card 14.1/37.7 t/s; 2-GPU deadlock) — `MEMORY.md`.

Web: TechPowerUp's 3060 page returned a bot-check interstitial, so the bandwidth in §2 is
**derived from the reported memory clock** rather than quoted from a spec sheet. KIVI
(arXiv 2402.02750) remains the source for the per-channel-K / per-token-V claim used in §5.
