# Engine hardening round — execution report (2026-12-27 00:15 CET)

Plan: `.opencode/plans/2026-12-26-2250-engine-hardening-plan.md` (Stage 0–6).
Mode: scratch-only measurement; no live config change; production engines stopped
for the whole window (restarted at the end, see §Live restoration).

## Stage 0 — backup, baseline, thermal guard, cool-window re-gate

- Backup (mode 700): `/scratch/vitriol-preserve-20261226-2255-engine-hardening`
  (binary, gpu0/gpu1 configs + profile config, CONFIG_REFERENCE, launcher,
  launcher tests, adaptive gate script, router.toml, both systemd units,
  SHA256SUMS).
- Baseline: `scripts/verify-engine-cpu.sh` PASS 13/13
  (`/scratch/verify-engine-cpu-hardening-baseline.txt`);
  `scripts/verify-fast.sh --no-engine` PASS (87 Python, 119 TUI; 0 new
  diagnostics).
- New default-off knob `VITRIOL_ADAPTIVE_THERMAL_GUARD_C` (`0..90`, default 0):
  - pure helper `apply_thermal_guard()` in `engine/include/vitriol-runtime.h`;
    `server-context.cpp` samples the card temperature (10 s cache, device from
    `CUDA_VISIBLE_DEVICES`, unknown → guard inactive), clamps an adaptive chunk
    to the fixed quantum (`prefill_chunk_when_decode`, or `n_ubatch` when 0)
    when `temp >= guard`, logs
    `adaptive thermal guard engaged|released (temp_c=.. guard_c=.. chunk=..)`
    and reseeds the controller.
  - manifest `runtime.adaptive_thermal_guard_c` + `adaptive_thermal_guard_c_env`
    check; launcher config key `adaptive_thermal_guard_c`, env export, `pgt=`
    fingerprint only when nonzero; docs in `docs/CONFIG_REFERENCE.md`.
  - tests: `test-vitriol-runtime` PASS; launcher tests 14/14 PASS (added
    parse/fingerprint/zero/invalid/env-contract cases).
- Amendment recorded (not a silent change): the amended acceptance bar is
  **dominant** — `adaptive:120` decode ≥ 1.20× `fixed:32` decode AND
  `adaptive:120` prefill ≥ `fixed:32` prefill AND parity/repeat exact.
  Implemented as `VITRIOL_ADAPTIVE_ACCEPT_BAR=dominant` in
  `scripts/test-adaptive-quantum.sh`; the strict pre-registered bar remains the
  default (`strict`).
- Cool-window re-gate (GPU temperatures 42–56 °C at start, reps 320,
  production shape, 3 arms):
  - **GPU0** (`smcap 0.65`, `/scratch/test-adaptive-quantum-cool-gpu0.txt`,
    `/scratch/test-adaptive-quantum-result-cool-gpu0.jsonl`):
    fixed:0 3.14 / 276.72, fixed:32 4.91 / 205.66, adaptive:120 **9.16 / 221.09**
    → decode 1.866×, prefill 1.075× → **PASS dominant bar**; every arm/rep parity
    exact or near_tie, deterministic repeats OK, semantic true.
  - **GPU1** (`/scratch/test-adaptive-quantum-cool-gpu1.txt`,
    `/scratch/test-adaptive-quantum-result-cool-gpu1.jsonl`):
    fixed:0 4.11 / 364.68, fixed:32 6.47 / 266.26, adaptive:120 **9.52 / 257.80**
    → decode 1.47×, prefill 0.968× → **FAIL dominant bar** by 3.2% prefill
    (closes to ≥0.95× only). Parity/repeat exact or near_tie, semantic true.
  - Per plan rule: gate not accepted on GPU1 → `prefill_iter_target_ms` stays
    0/off everywhere; nothing activated live. GPU0 accepted is a recorded
    result only (live activation still requires operator confirmation).
- Guard live-wiring proof (hot GPU1, `adaptive:120`, guard 85, reps 160):
  log `/scratch/builds/dream-engine-logs/test-adaptive-quantum-adaptive-120-1687372.log`
  shows `adaptive thermal guard engaged (temp_c=91 guard_c=85 chunk=256)` twice;
  parity/repeat passed; the dominant bar failed as expected once clamped.

## Stage 1 — chunk-boundary sweep (attention boundary at n_tokens=32)

New script `scripts/test-prefill-chunk-boundary.sh` (shapes
16/32/40/48/64/128/256, 192 reps → prompt_n 5770, `VITRIOL_PERF_TRACE=1`,
per-shape cool-down to ≤72 °C). GPU1 cool sweep
(`/scratch/test-prefill-chunk-boundary-result.jsonl`,
`/scratch/test-prefill-chunk-boundary.txt`):

| ubatch | prompt_tps | us/token | vs 32 | over-32 graphs | peak °C |
|-------:|-----------:|---------:|------:|---------------:|--------:|
| 16  | 179.64 | 5717.30 | 0.746× | 0 | 89.2 |
| 32  | 240.78 | 4242.92 | 1.000× | 0 | 86.4 |
| 40  | 256.10 | 4059.34 | 1.064× | 144/148 | 85.6 |
| 48  | 282.41 | 3565.00 | 1.173× | 120/124 | 86.8 |
| 64  | 308.83 | 3267.50 | 1.283× | 90/94 | 85.8 |
| 128 | 417.94 | 2420.40 | 1.736× | 45/49 | 84.1 |
| 256 | 489.17 | 2076.53 | 2.032× | 23/26 | 83.9 |

No cliff at the 32→40/48 boundary: us/token falls monotonically across the
banded-attention activation (`n_tokens > 32`). Pure prefill would favour 48/64.

Concurrent-decode probe (production shape, reps 320, GPU1;
`/scratch/test-adaptive-quantum-result-chunk48-probe-gpu1.jsonl`,
`/scratch/test-adaptive-quantum-chunk48-probe-gpu1.txt`):

| arm | decode (rep0/rep1) | prefill (rep0/rep1) |
|-----|--------------------|---------------------|
| fixed:32 | 6.58 / 5.72 (6.15) | 265.43 / 237.83 (251.63) |
| fixed:48 | 4.70 / 4.18 (4.44) | 234.88 / 222.07 (228.48) |
| fixed:64 | 3.91 / 3.58 (3.75) | 233.93 / 224.20 (229.07) |

Decision: under the live operating shape 48/64 lose on **both** decode and
prefill versus 32 → `prefill_chunk_when_decode = 32` remains the operating
point; layered-prefill prototype deferred (its precondition — a >10% prompt win
at 48/64 — is not met under concurrency).

## Stage 2 — Green Context real-graph proof

New script `scripts/test-green-context-real-graph.sh` (standalone CUDA probe
under `/scratch/briev-builds` + scratch-engine reference arm). GPU0 result
`/scratch/test-green-context-real-graph-result.json` (RTX 3060, 28 SMs,
small 6 / big 22):

| arrangement | mem kernel | compute kernel |
|-------------|-----------:|---------------:|
| default context, plain streams | 32.280 ms | 95.117 ms |
| default context, compute in CUDA graph | 31.957 ms | 36.239 ms |
| GC split, plain launches | 6.139 ms | 45.828 ms |
| GC split, compute in CUDA graph | 6.146 ms | 45.824 ms |

- Graph capture on the big Green Context stream succeeded; node enumeration:
  1 kernel node in both captured graphs; output checksums matched
  (`default_output_ok=true`, `gc_output_ok=true`).
- Latency-sensitive memory kernel beside graph-launched compute:
  `gc_graph_improvement = 0.192` (5.2× lower latency than default graph),
  `gc_plain_improvement = 0.190`;
  compute itself is ~26% slower on 22 vs 28 SMs as expected.
- Engine reference (same card, ubatch 256): prefill 5771 tok @ 502.0 t/s,
  decode 64 tok @ 40.512 t/s, 91 ubatch graphs.
- Decision: the real (captured) graph shows >>10% decode latency gain under
  GC isolation → **recommend a separate Green Context engine integration plan**;
  no engine integration in this round.

## Stage 3 — router counters + KV port at 48k/160k

Router live counters snapshot (`/scratch/router-status-hardening-stage3.json`):

```
routed {gpu1:0:20, gpu1:1:22, gpu0:0:82, gpu0:1:2}  (gpu1 42, gpu0 84 routes)
affinity_hits 119, spills 3, failovers 0, promotions 1
decode_collocated_routes 47, decode_avoidable_routes 47,
affinity_decode_collocations 47, kv_ports {ok:1, skip:0, fallback:0}
```

Both cards have ≥10 decisions (threshold met). All 47 collocated routes are
affinity-stickiness placements (by design: affinity is never overwritten);
`kv_ports ok=1`. Decision: **no router policy change** in this round; the
admission-guard idea stays an operator decision (evidence now available).

KV-port transfer cost (`/scratch/test-kv-port-cost-result.jsonl`; round-3 rows
copied to `/scratch/test-kv-port-cost-result-round3.jsonl`):

| prompt_n | state bytes | save | copy | restore | copy MiB/s |
|---------:|------------:|-----:|-----:|--------:|-----------:|
| 1213 | 62,232,864 | 45.0 ms | 28.3 ms | 33.5 ms | 2097 |
| 19213 | 228,408,864 | 104.2 ms | 101.7 ms | 126.9 ms | 2142 |
| 48013 | 494,290,464 | 193.9 ms | 217.8 ms | 281.5 ms | 2164 |
| 160003 | 1,528,182,144 | 518.3 ms | 548.2 ms | 929.9 ms | 2659 |

(One intermediate row `depth_requested=48000, prompt_n=57613` exists from before
the reps/30 prompt-length fix; superseded by the 48013 row.) 160k state fits and
restores (`restore_tokens=160003`). Script gained env knobs
`VITRIOL_KV_COST_CONTEXT/SLOT/VRAM_CELLS/OUT_JSONL/APPEND`.

## Stage 4 — GPU1 speculative parity investigation

- Cold GPU1 completeness gate `scripts/test-speculative-logprobs.sh`: PASS
  (pre 48 / post 48 steps, `pre_sha == post_sha == a464b33c9f77c3ff` — identical
  to GPU0), exact same-path repeats, no missing-probability logs.
- Cold GPU1 spike: baseline 29.98 t/s, `ngram_simple` 32.20 t/s (+7.4%),
  `ngram_mod` 27.97 t/s (−6.7%). `ngram_simple` REJECT
  `logprob_delta_too_high`, first_diff 49, max_logprob_delta **0.773613**;
  `ngram_mod` repeat mismatch.
- Root cause from saved traces (`/scratch/spec-parity-gpu1-analysis.json`):
  at step 49 both cards sit in the same 5-way near-tie
  `{149935, 152651, 156063, 198262, 150893}` with tiny top margins
  (GPU0 base/cand margins 0.0010/0.0238; GPU1 0.0254/0.0029). GPU0’s max shared
  delta is 0.5047 (candidate 198262); GPU1’s is **0.7736 on rank-4 candidate
  156063**, while its top-3 shared deltas are ≤0.145. So the GPU1 rejection is
  the same numeric-path near-tie flip as GPU0, inflated by the low-ranked
  candidate’s logprob shift (batch-verify vs decode). Not a defect in the
  emitted speculative probabilities (completeness gate passes).
- Decision: keep GPU1 `spec=none:0`. A metric refinement (delta over
  chosen/top-2, or margin-scaled delta) would change calibrated tolerances →
  requires operator approval and re-calibration; not done in this round.

## Stage 5 — long-context + thermal verification

New script `scripts/test-long-context-thermal.sh` (production flags, 368640
context, 2×184320 slots, `cache_ram=4096`, `vram_cells=196608`, `cache_idle_slots`).
GPU1, `/scratch/test-long-context-thermal-result.jsonl`:

| depth | prompt_n | prompt_tps | decode_tps | cold wall | warm repeat | repeat exact | semantic | peak °C |
|------:|---------:|-----------:|-----------:|----------:|-------------|--------------|----------|--------:|
| 64k | 64003 | 318.22 | 17.71 | 201.7 s | prompt_n 4611 @ 281.06 (16.9 s) | yes | yes | 92.12 |
| 80k | 80023 | 288.03 | 18.10 | 278.8 s | prompt_n 3735 @ 274.00 (14.3 s) | yes | yes | 92.22 |
| 120k | 120013 | 276.52 | 13.94 | 435.5 s | prompt_n 1485 @ 262.56 (6.4 s) | yes | yes | 92.16 |
| 160k | 160003 | 268.61 | 13.45 | 596.7 s | prompt_n 7683 @ 233.26 (34.0 s) | yes | yes | 92.25 |

GPU memory steady at 10,634 MiB; host MemAvailable 28–30 GB after each depth;
no CUDA allocation/graph errors. Warm repeats are checkpoint-cached tails, so
exact-repeat verification is cheap at every depth. Thermal: sustained prefill
clamps at the ~92 °C throttle ceiling on GPU1 once warm — the thermal guard is
a chunk-control clamp (verified engaged at 91 °C in Stage 0), not a cooler;
production stays with uncapped GPU1 + capped GPU0 as before.

## Live restoration (2026-12-27 00:16 CET)

- Units restarted single-unit (autosave stopped first so it could not auto-start
  engines while they were down for the gates): `vitriol-server.service`,
  `vitriol-server-gpu0.service`, then `vitriol-autosave.service`,
  `vitriol-autosave-gpu0.service` — all four `active`.
- Engine processes: PID 1691643 (GPU1, :8281), PID 1691778 (GPU0, :8280),
  both `{"status":"ok"}` on `/health`.
- Fingerprints (2026-12-27T00:15:54 / 00:15:57): GPU1
  `spec=none:0 par=2 kvc=196608 slots=184320 ssp=1 pr=0 cram=4096 cmax=16 pq=32`
  (no `pqa=`, no `pgt=`); GPU0
  `spec=ngram-simple:0 par=2 kvc=196608 smcap=0.65 slots=184320 ssp=1 pr=0
  cram=4096 cmax=16 pq=32`.
- `/runtime` both cards: `prefill_chunk_when_decode=32`,
  `prefill_iter_target_ms=0`, `adaptive_thermal_guard_c=0`,
  `cache_ram_mib=4096`, `perf_trace=false`, no failed checks.
- Router `/router/status`: gpu1 and gpu0 both `up=true` with 2 slots each;
  counters carried over from before the stop (affinity_hits 119, spills 3,
  collocated 47, kv_ports ok 1). Router smoke through :8279 returned
  `content=' Paris.\n\nThe'` (prompt_n 5, predicted_n 4; routed gpu1:0: 20→21).
- Overflow `http://127.0.0.1:8285/health`: `{"ok":true,"service":"caduceus-overflow"}`.
- Post-start temps: GPU0 45.8 °C, GPU1 62.2 °C (GPU mem 10,734 / 10,600 MiB).
- Live behaviour unchanged: engine defaults and guard stay off; no live config
  edits were made in this round.

## Commits

- `c092086` engine: default-off adaptive thermal guard + amended accept bar in
  adaptive gate
- `b002457` scratch: prefill chunk-boundary sweep script
- `b3bd4a7` scratch: green-context real-graph proof script
- `5edfb99` scratch: kv-port cost script env knobs for deep 48k/160k measurement
- `716ec92` scratch: long-context/thermal verification script
