# #280 prepared-session GEMV reuse measurement + compiler pin (2026-12-16 15:20)

**Status:** DONE — probe committed in `briev-infer` (`tools/a4p_reuse.abv`, `tools/a4p_reuse.bv`),
evidence posted to GitHub issue
[#280](https://github.com/Randozart/briev-lang/issues/280) ([comment](https://github.com/Randozart/briev-lang/issues/280#issuecomment-7773955896))
and docs gaps to
[#284](https://github.com/Randozart/briev-lang/issues/284) ([comment](https://github.com/Randozart/briev-lang/issues/284#issuecomment-7773955776)).
**Context:** work-while-blocked round (plan: `2026-12-16-1345-while-blocked-plan.md`).

## WP0 — pinned compiler + baseline gate

The concurrent briev-lang agent's tree was dirty (54 files, incl. `src/backend/llvm/*`) and
`briev-lang/target/release/brievc` was a mid-edit build; **do not use it**. Pinned clean
snapshot without touching the briev-lang repo:

- revision `89c16d3b0` ("Add explicit script entry and preserve formatted print argument order",
  2026-12-16 14:15:25 +0100; `origin/main` at 14:24) snapshotted via `git archive` to
  `/home/randozart/briev-builds/briev-infer-pin/src` (92 MB).
- built with `CARGO_TARGET_DIR=/home/randozart/briev-builds/briev-infer-pin/target cargo build --release --bin brievc`
  (9m42s) → `/home/randozart/briev-builds/briev-infer-pin/target/release/brievc`
  sha256 `56fb8e1d7fc8a5c2c84b0a0ade3a4201a3f8361362cfdb80b29dbbb64c8ccaad`.
  (Note: `/scratch` was 100% full — 3.8 GB free — so the snapshot+target went to the root fs
  under `/home/randozart/briev-builds/`, never `/tmp`. 28 GB free there; not tmpfs.)
- Run with `BRIEV_HOME=/home/randozart/briev-builds/briev-infer-pin/src` when invoking that binary
  outside the briev-lang tree (the compiler refuses to typecheck without its resource tree).

Baseline at pin (from `briev-infer`):

| gate | result |
|---|---|
| `brievc test src` | **41/41 PASS** |
| sequential heavies: `q12_fwd`, `q13_prefill`, `q13_chain`, `q13_kv_parity`, `q13_e2e`, `q16_bcheck`, `q17_mtp_parity` | **7/7 PASS** |
| threaded reactor `q15_reactor` | still rejected (expected): `'rlm0' (worker 0) and 'rlm1..3' access 'rph' concurrently — one worker reads it in a guard while the other can write it` (#273 gate state unchanged) |

## WP1 — #280 probe: prepared CUDA GEMV reuse

### Finding that changes the A4+ conclusion

`docs/guides/running-abv.md` §"Prepare once from native Briev" documents the reuse path: the
first execution uploads the initial device projection; later executions restart the host
scheduler with initial scalars and **retain device arrays (weights and prior outputs)**, and
repeated executions reuse the recorded device batch (CUDA graph replay). A4+ §R2 measured only
the **first** `execute` (which includes that initial upload) and concluded there was no
resident-weight execute loop. That was wrong for executions 2..N.

### Probe (`tools/a4p_reuse.abv` + `tools/a4p_reuse.bv`)

- Kernel: warp-coalesced f32 GEMV, `M=16384`, `K=1024`, `L=32` lane partials per row
  (`524,288` work items, 16.7M MAC/launch, 64 MiB weights). Work item `i` = (row, lane);
  `part[i]` write linear in `i`; `row = i / 32`, `lane = i - row * 32` (see lane note below).
- Host: upload `a` (64 MiB) and `x` (4 KiB) once; time first `execute` (initial projection
  upload); verify 8 repeated rounds (first + 7, full-row parity vs host f32 reference,
  tolerance 5e-4); warm-up 16 untimed executes (GPU clock ramp); time `Q280_ROUNDS` (default
  100) resident executes (no uploads); sort and report min/median/mean/max; read/verify the
  final result; named-input control: update host `x` to a new pattern, `upload_x` only,
  `execute`, re-verify all rows; close. Explicit non-zero exit on any failing step.
- Env: `Q280_ROUNDS` (100), `Q280_VERIFY` (7 extra verified), `Q280_WARMUP` (16).

#### Derived-CUDA lane note

On `89c16d3b0` the original `(i >> 5)` / `(i & 31)` index form makes the build print
`PTX images unavailable ... (ptx general: index arithmetic Shr outside the supported surface
(Add/Sub/Mul/Div)); CUDA lane skipped` and `kp0_len = 0` — the probe then runs on the **Vulkan
lane** (`abv_cuda = briev_accel_cuda_lane()` false). Rewriting the decomposition with
division/subtraction (`row = i / 32`, `lane = i - row * 32`) compiles the cubin
(`kp0_len = 5032b`) and runs the **CUDA** prepared path (no G002 coalescing warnings either).
The same limitation hits the old `tools/a4p_gemv.abv` (it also has `kp0_len = 0` at this pin —
its earlier "compiled on 'cuda'" claim should not be relied on at this revision).

### Measured results (clean runs; RTX 3060 GPU0, driver 620.73.04)

Warm-up build, clean runs (host load varies — outliers noted):

| quantity | value |
|---|---|
| verified rounds | 8, `Q280_PARITY_BAD=0`, `Q280_LOOP_END_PARITY_BAD=0`, `Q280_XUPDATE_BAD=0` |
| first `execute` (initial 64 MiB projection upload + dispatch + sync) | **~29.9–37.6 ms** host wall; nsys CUPTI HtoD for the projection 5.75–22.5 ms |
| `prepare` + one-time uploads (`gpu.prepare`+`upload_a`+`upload_x`) | ~214–410 ms (dominated by `cuCtxCreate` ~247 ms; `gpu.close` `cuCtxDestroy` ~89 ms) |
| resident per-launch host wall, **median** | **~213.3–214.1 µs** (min ~212.7 µs, mean ~214–217 µs, max 216–366 µs) |
| 100-launch total | ~21.4–21.7 ms |
| `Q280_GMAC_PER_S_MEDIAN` | **~78.4–78.7 GMAC/s** (157 GFLOP/s) |
| `Q280_GMAC_PER_S_TOTAL` | ~77.2–78.5 GMAC/s |
| effective weight bandwidth | ~324 GB/s (69.2 MB moved / 213 µs) ≈ **90% of the 360 GB/s card ceiling** |
| CUPTI kernel duration (`--cuda-graph-trace=node`) | min 207.8 µs, median 208.4 µs in the first capture (matches host wall when clocks are up) |

`nsys profile --trace=cuda --cuda-graph-trace=node` counts over a default run (100 timed +
16 warm-up + 7 extra verify + first + x-update = 125 executes):

- **125 kernel invocations** (`main`) = exactly one per execute, one GPU kernel instance per
  launch;
- **124 `cuGraphLaunch` + 2 `cuLaunchKernel`** (batch recording/replay active after first
  repeated batch);
- **127 HtoD memcpys**: 1 large projection upload (22.5 ms in the loaded capture; 5.75 ms in the
  first capture) + 126 tiny copies (≈ 1 scalar command per execute, 352–2,097 ns each);
- **10 DtoH memcpys** = the 10 explicit readbacks (first verify 1 + 7 extra + loop-end 1 +
  x-update 1), each ~2 MiB.

Outliers: one clean-sequence run under host load had median 2.44 ms / total 177 ms (all rounds
slowed; min still 214 µs), and the nsys-traced run under concurrent load had median 1.16 ms
while kernel min stayed 207.8 µs. So the resident path is stable at ~0.21 ms/launch when the
GPU is not contended; report medians from quiet runs and note load.

### Why the numbers matter for A4+ (#280)

- Resident-weight prepared sessions + re-armable counted work **do exist and work**: the work
  counter comes from the device index and each execution restarts the host scheduler; the
  100 timed launches and the x-update control both prove the kernel actually runs every time
  (x-update would fail if rearm did not happen) with weights staying device-resident.
- The steady-state launch is memory-bound at ~90% of the card's rated bandwidth (~78 GMAC/s
  f32 GEMV). Per launch is ~213 µs; **first execution** is ~30 ms because it primes the 64 MiB
  projection. A model layer matvec sequence would pay the upload once per weight array and
  then run one dispatch + one tiny scalar copy per execute — i.e. the #280 missing
  "resident arrays + rearm" API is largely already the documented prepared-session surface;
  what remains is kernel eligibility/scale and byte ports (#272/#281), plus API ergonomics.
- The x-update control confirms named-input replacement while weights stay resident.

## Reproduce

```bash
export BRIEV_HOME=/home/randozart/briev-builds/briev-infer-pin/src
PIN=/home/randozart/briev-builds/briev-infer-pin/target/release/brievc
cd /home/randozart/Desktop/Projects/briev-infer
"$PIN" build tools/a4p_reuse.bv --out /tmp/q280
/tmp/q280/a4p_reuse                      # env: Q280_ROUNDS Q280_VERIFY Q280_WARMUP
nsys profile --trace=cuda --cuda-graph-trace=node -o /tmp/q280_nodes2 /tmp/q280/a4p_reuse
nsys stats /tmp/q280_nodes2.nsys-rep     # CUDA API / kernel / memcpy summaries
```

## Notes / next

- Probe is CUDA-dependent; it is not in `src` suite (matches a4_gemv/a4p_gemv convention).
- `tools/a4p_gemv.*` left unchanged as the one-shot baseline (but note its pin-PTX lane note).
- #272 (derived locals in write index), #281 (byte ports) still open; this probe's write
  index is `part[i]` so it does not depend on #272.
- WP2 design (Q15 `sync<group>` migration) is `2026-12-16-1530-q15-sync-migration-design.md`.
