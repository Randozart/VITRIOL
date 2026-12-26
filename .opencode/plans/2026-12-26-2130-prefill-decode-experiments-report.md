# REPORT — Prefill/decode contention experiments (adaptive quantum, probes, router counters)

Date: 2026-12-26 21:30 CET. Plan:
`.opencode/plans/2026-12-26-2043-prefill-decode-controller-plan.md`.
Mode: GRIND. Outcome: Stage 0/1 measurements and default-off adaptive
controller implementation are complete and verified; **no live engine/router
behavior or default config changed** (adaptive gate rejected its strict
pre-registered bar on both cards despite a Pareto improvement over fixed 32;
Stage 0 probes produce actionable evidence for MoE/layered-prefill and
Green-Context follow-ups). Production engines + router are active and healthy.

## Commits

- `4540928` — Stage 0 probes (`test-prefill-chunk-efficiency.sh`,
  `test-kv-port-cost.sh`, `test-cuda-sm-partition.sh`) + router additive
  contention counters/tests.
- `4fe3e53` — default-off completion-timed adaptive prefill quantum in
  `vitriol-runtime.h`/manifest/server/launcher/docs + runtime/launcher tests +
  `test-adaptive-quantum.sh`.
- `083f686` — router KV port accepts real engine slot response keys
  (`n_saved`/`n_written`, `n_restored`/`n_read`) plus legacy keys; docs updated.
- Report commit follows.

## Preservation / backups

- `/scratch/vitriol-preserve-20261226-204731-prefill-controls` contains
  pre-change engine binary, GPU1/GPU0 configs, active profile, router.toml,
  server units, SHA256SUMS (mode 700).
- No production config/unit/profile edits were made in this plan. All scratch
  probes used `/scratch` or `/scratch/briev-builds` (never `/tmp`) and removed
  only their own temporary dirs.

## Stage 0 findings

### 1. Prefill chunk efficiency (GPU1, pure prefill, `VITRIOL_PERF_TRACE=1`)

Script: `scripts/test-prefill-chunk-efficiency.sh`; output
`/scratch/test-prefill-chunk-efficiency-result.jsonl`; prompt_n=5770 per run
(`VITRIOL_CHUNK_PROMPT_REPS=192`), device 1, `--ctx 32768`, `--parallel 1`,
`ubatch` varied via `--ubatch-size` (no concurrent decode).

| ubatch | prompt t/s | ubatch graphs | mean graph build us | mean compute us | us/token |
|---:|---:|---:|---:|---:|---:|
| 16 | 193.81 | 364 | 514.5 | 82,907.2 | 5,266.83 |
| 24 | 225.76 | 244 | 752.3 | 104,240.6 | 4,444.07 |
| 32 | 248.63 | 184 | 1,018.5 | 125,537.0 | 4,040.05 |
| 48 | 283.20 | 124 | 1,584.0 | 163,864.8 | 3,560.07 |
| 64 | 305.05 | 94 | 2,042.1 | 200,617.0 | 3,305.93 |
| 128 | 399.91 | 49 | 3,754.9 | 293,585.5 | 2,530.19 |
| 256 | 463.08 | 26 | 6,736.8 | 478,298.7 | 2,190.98 |

Small token chunks are intrinsically expensive on this MoE/hybrid model:
chunk 32 delivers only 54% of chunk-256 prompt throughput (4,040 vs
2,191 us/token); chunk 16 is 194 vs 463 t/s. This supports the MoE Escha
expert-reload/underfill hypothesis and makes **layered prefill** (or
Escha-specific batching/kernel work) a higher-upside branch than shrinking
token chunks. Caveat: single run per ubatch, prompt/context smaller than
production; treat as directional evidence, not a calibrated production model.

### 2. KV slot transfer cost

Script: `scripts/test-kv-port-cost.sh`; output
`/scratch/test-kv-port-cost-result.jsonl`; scratch server GPU1, `--ctx 65536`.

| requested depth | prompt_n | state bytes | save ms | local copy ms | restore ms | copy MiB/s |
|---:|---:|---:|---:|---:|---:|---:|
| 1000 | 1213 | 62,232,864 (~59.3 MiB) | 45.0 | 28.3 | 33.5 | 2097.2 |
| 16000 | 19213 | 228,408,864 (~217.8 MiB) | 104.2 | 101.7 | 126.9 | 2141.9 |

Findings:
- State saving/restoring/copying is **sub-second even at 19k prompt tokens**
  (~0.26 s total local save+copy+restore at 228 MB); `/scratch` copy runs
  ~2.1 GiB/s. Cost scales with context/state size and must still be measured
  at 48k/160k before any migration policy.
- While probing, the engine’s real slot response keys were confirmed to be
  `n_saved`/`n_written` (save) and `n_restored`/`n_read` (restore), not
  `n_tokens`/`n_bytes`. `scripts/vitriol-router.py` only read the latter, so
  live `kv_port` would have taken `fallback:size` / missed restored tokens on
  real responses; fixed in `083f686` with both key sets accepted (router tests
  updated to real engine keys; 65 tests PASS; docs updated). Script also updated
  to parse both key sets; the recorded byte counts above came from file sizes
  (`n_written`/`n_read` equivalent).

### 3. CUDA Green Context SM-partition microbenchmark

Script: `scripts/test-cuda-sm-partition.sh`; result
`/scratch/test-cuda-sm-partition-result.json`:
- `NVIDIA GeForce RTX 3060`, `total_sms=28`, split `small_sms=6`, `big_sms=22`.
- Synthetic long compute kernel on big partition + latency-sensitive memory
  kernel on small partition:
  - default context, two nonblocking streams: **178.984 ms** memory-kernel
    latency;
  - two Green Contexts (6/22 SMs): **11.272 ms** (~16× lower latency; 0.063
    ratio).
- Interpretation: Green Contexts work on sm_86 and can remove SM-scheduling
  interference for a latency-critical kernel beside a long compute kernel.
  This is a synthetic kernel-level bound: it does **not** measure real
  llama.cpp graphs/weights/KV/HBM bandwidth contention, and engine integration
  (separate CUDA graph execution contexts, concurrent stream scheduling,
  output ordering, shared allocations, per-seq ubatch structure) remains a
  major research hunk. It justifies a follow-up engine spike, not an immediate
  scheduler rewrite.

### 4. Router contention telemetry / policy decision

- Added pure helper `classify_decode_collocation` + additive RouterState
  counters/status fields/metrics:
  - `decode_collocated_routes`
  - `decode_avoidable_routes`
  - `affinity_decode_collocations`
- Unit tests verify classification and counters, while preserving all existing
  routing/affinity/placement/lease/kv-port tests (65 router tests PASS).
- Historical `~/.vitriol/router.log` (pre-change, 1,374 decisions) has reason
  counts `affinity=1271, free-fast=76, spill=26, queue=1`, but does not record
  per-slot decoding state, so it cannot prove avoidable decode collisions.
  Router was restarted with new additive counters after production restart;
  current baseline counters are all `0` (no traffic since restart).
- Decision: **no admission guard or routing-policy behavior change** added —
  no evidence yet that avoidable collisions warrant added TTFT/queue delay;
  plan requires DATA before policy. Existing `prefer_decode_isolation` remains
  active. Future live traffic will populate counters for a follow-up decision.

## Stage 1 — Adaptive quantum implementation and gate

Implementation (default off, verified):
- `vitriol-runtime.h`: `VITRIOL_PREFILL_ITER_TARGET_MS` / config
  `[server] prefill_iter_target_ms` (0..60000 ms, default 0), pure
  `adaptive_prefill_chunk(...)` (disabled/no-decode => full `n_ubatch`; seed
  32; shrink proportionally when completed iteration exceeds target; grow 25%
  only when ≥10% under target; clamp `[1, max_chunk]`; cap interaction with
  fixed `prefill_chunk_when_decode`).
- Runtime manifest adds `runtime.prefill_iter_target_ms` and
  `prefill_iter_target_ms_env` check; launcher parses/exports/fingerprint
  `pqa=<ms>` only when nonzero; docs updated; tests:
  `test-vitriol-runtime` PASS, `scripts/test_launcher_config.py` 10 PASS,
  `scripts/verify-engine-cpu.sh` 13/13 PASS, `verify-fast --no-engine` 87
  Python + 119 TUI PASS.
- `server-context.cpp`: measures completed server decode/post iteration time
  around the decode loop when target>0; chooses per-iteration prefill chunk
  before batch fill; resets adaptive state when no slot is decoding; zero
  behavior change when default target=0 (verified by unchanged live gate
  numbers).
- Gate script `scripts/test-adaptive-quantum.sh` (new; production-shape
  context/KV/cache, repeat=2, both cards; prompt ~8k tokens). A preliminary
  shorter-prompt run (`reps=160`) was discarded for acceptance because short
  prefill finishing early biased `fixed:0`; final production-shape runs used
  `reps=320` and targets `120,200 ms` (plus fixed `0,32`).

### Final gate results (pre-registered bar: adaptive decode ≥95% fixed32 AND
prefill ≥110% fixed32, plus repeat/tolerance/semantic; or simultaneous
dominance of both baselines)

**GPU0 (`sm_cap=0.65`)** — `/scratch/test-adaptive-quantum-prod-gpu0.txt`,
`/scratch/test-adaptive-quantum-result-gpu0-prod.jsonl`:

| mode | decode t/s mean | prefill t/s mean | parity/semantic | repeats |
|---|---:|---:|---|---|
| fixed:0 | 3.15 | 277.95 | exact/exact & near_tie | OK |
| fixed:32 | 4.89 | 205.25 | exact/exact & near_tie | OK |
| adaptive:120 | 8.58 | 210.56 | exact/near_tie semantic true | OK |
| adaptive:200 | 5.65 | 205.12 | exact/near_tie semantic true | OK |

Adaptive:120 **dominates fixed:32** (decode +75%, prefill +2.6%) with all
parity/repeat checks passing, but does not meet the +10% prefill bar; gate
reports FAIL / not accepted. Adaptive:200 prefill is flat vs fixed32.

**GPU1 (uncapped)** — `/scratch/test-adaptive-quantum-prod-gpu1.txt`,
`/scratch/test-adaptive-quantum-result-gpu1-prod.jsonl`:

| mode | decode t/s mean | prefill t/s mean | parity/semantic | repeats |
|---|---:|---:|---|---|
| fixed:0 | 4.10 | 364.97 | exact/near_tie | OK |
| fixed:32 | 5.88 | 239.34 | exact/near_tie | OK |
| adaptive:120 | 7.40 | 240.97 | near_tie/near_tie semantic true | OK |
| adaptive:200 | 19.29* | 123.10* | near_tie/near_tie semantic true | OK |

\* adaptive:200 rep1 had anomalous decode 32.57 t/s / prefill 107.5 t/s while
GPU1 reached **86.94 °C**; likely thermal throttling / controller interaction.
Parity still passed, but do not treat adaptive:200 mean as representative; it
also fails the prefill bar. Adaptive:120 decode +25.9% / prefill +0.7% vs
fixed32, all checks pass, but fails the +10% prefill bar. Gate reports FAIL /
not accepted; adaptive knob remains default off, no live activation.

## Stage 3/4 go/no-go findings

- **MoE/layered prefill:** Stage 0 chunk curve strongly supports small-chunk
  prefill inefficiency (chunk 32 = 54% of chunk-256 prompt throughput; chunk 16
  = 42%). Recommend a **follow-up feasibility spike** on layered/layer-group
  prefill or Escha prefill kernel batching; do not start a mainline scheduler
  rewrite without a prototype that keeps tolerance/semantic gates. Note the
  loop layout (48 visits / 24 physical blocks) complicates layer grouping.
- **Green Context stream overlap:** synthetic microbenchmark gives a large
  latency bound (179 ms → 11 ms for a memory kernel beside compute), so a
  separate engine research spike is justified; however this plan deliberately
  does not modify engine streams/graphs. Risks: separate CUDA graph execution
  contexts, allocation sharing, HBM bandwidth contention, output join/ordering.
- **Static PD disaggregation:** remains low priority; measured transfer cost
  is small at these depths (~0.1–0.25 s) but prefix-cache/affinity and twice
  the card capacity matter; vLLM/TaiChi prior art say disaggregation is not a
  throughput win and depends on SLO regime. Use Stage 0 transfer data for any
  future deflection/migration decision; no live P/D split proposed.

## Final verification / live state

- `scripts/verify-engine-cpu.sh`: **13/13 PASS**.
- `scripts/verify-fast.sh --no-engine`: **PASS** (87 Python tests, static PASS,
  TUI 119, 0 new warnings/clippy/router diagnostics; router tests included,
  plus launcher 10 tests).
- Production restarted after scratch idle window: `vitriol-server.service`,
  `vitriol-server-gpu0.service`, autosave units active; `vitriol-router.service`
  restarted with additive counters; `vitriol-caduceus-overflow.service` active.
- Live `/runtime` both cards: `ok:true`, `pq:32`, new
  `prefill_iter_target_ms:0`, `cache_ram_mib:4096`, `perf_trace:false`, no failed
  checks. Fingerprints unchanged except `pq=32` and GPU0 `spec=ngram-simple:0
  smcap=0.65`; no `pqa=` token. Router `/router/status`: both upstreams up,
  2 slots each, new contention counters all 0 baseline. Overflow ok,
  `local_wait_ms:0`. Host memory ~20 GiB available; GPU temps ~41/61 °C at
  final check (after cooling from GPU1 86.94 °C run).
- Rollback: no live config/default changed; engine binary backup is in
  `/scratch/vitriol-preserve-20261226-204731-prefill-controls/vitriol-server`
  if reverting this build is desired; router code is committed in main with
  compatible key parsing.

## Invariants status (plan I1–I7)

- I1 default-off/no-regression: satisfied (manifest/launcher/runtime tests,
  fixed 0/32 live gate values unchanged; live pqa=0).
- I2 isolated prefill unaffected: satisfied (helper tests + Stage 0 pure
  prefill runs; no adaptive active when no decode).
- I3 correctness gate preserved: satisfied (all adaptive/fixed rows exact or
  near_tie + semantic; thresholds untouched; no missing traces).
- I4 router counter neutrality: satisfied (65 router tests; routing state
  behavior untouched; live restart counters additive).
- I5 scratch isolation: satisfied (scripts guard production; CUDA built under
  `/scratch/briev-builds`, all temp dirs cleaned; no reference state touched).
- I6 evidence over policy: satisfied (adaptive gate failed strict bar and was
  not activated; router admission guard not added without data).
- I7 preservation: satisfied (backup created; reports/logs/result JSONs
  preserved; no deletions of protected assets).

## Open follow-ups

1. If desired, review adaptive:120 as a **new Pareto point over fixed:32**
   (GPU0 +75% decode/+2.6% prefill; GPU1 +25.9%/+0.7%, all parity passed) and
   decide whether to relax/change the prefill acceptance bar or keep fixed32;
   current gate stays fail-closed at +10% and knob default 0.
2. Add thermal guard / test at cool temperature for adaptive:200; current
   GPU1 anomaly at 86.94 °C shows the controller can interact badly with
   throttling.
3. Follow-up research plan for MoE layered/layer-group prefill or Escha kernel
   batching (highest measured upside).
4. Separate engine research plan for two-Green-Context stream overlap if
   synthetic 16× latency bound translates to real graphs.
5. Measure KV transfer at 48k/160k in a cool window before any router migration
   policy; accumulate new router contention counters under real traffic.
