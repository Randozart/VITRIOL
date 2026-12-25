# Single VITRIOL server split across both GPUs — execution report

Date: 2026-12-25 15:20 CET. Plan:
`.opencode/plans/2026-12-25-1450-cross-gpu-single-server-plan.md` (R1–R4 executed;
R5 rollback-retention window open).

## Summary

Production now runs **one `vitriol-server` split across GPU0+GPU1** (`-ts 12,13`,
24 physical layers 12/12, 24/24 layer visits, 4 full-attn KV slots per card,
4 × 184,320 slots, all-VRAM KV, GPU0 green-context 0.65 SM cap, GPU1 full).
Old two-lane setup (two full model copies, 2×2 slots, 21 GB VRAM) is stopped and
kept disabled for rollback.

Live: `vitriol-server.service` active (PID 1912244), 4 slots × 184,320,
GPU0 7,904 MiB used / 4,025 free, GPU1 8,364 / 3,568; router 8279 single upstream
`split:8281`; autosave sidecar follows `8281` / `/scratch/kvtier-inkling2`;
civilis catalog unchanged (`civilis-vitriol.max_output_tokens = 184320`).

Fingerprint:
`model=Kintsugi-Inkling-2-Mini-12G.gguf ts=12,13 c=737280 kv=q4_0/q4_0 fa=on ub=256
mode=off engine=native ckpt=8192 ckpts=8 lru=0 sparse=standard score=off pool_reset=0
spec=none:0 par=4 smcap=0.65,1.0 slots=184320 ssp=1 pr=0 cram=2048 cmax=16 cis=0`.

## Commits

- `efbaf7e` `engine: work-weighted looped-arch layer split (n_layer_phys slots + visit->physical device map)`
  — `llama-layer-split.h` (pure helpers), `llama-model.cpp` (`n_phys + 1` slots;
  physical weight table separate from visit table), `tests/test-layer-split.cpp`
  (7 tests/184 assertions: split boundaries, Inkling2 visit map, 24/24 visits,
  12/12 physical layers, 4/4 full-attn visits per card).
- `9c81f50` `cuda+launcher: per-device VITRIOL_GPU_SM_CAP list` — `sm-cap.h` pure parser
  (`"0.65"` legacy all-devices; `"0.65,1.0"` per physical device),
  `ggml-cuda.cu` per-device cap, `scripts/vitriol` regex + docs, `tests/test-sm-cap.cpp`
  (6/26).
- `a776afe` `engine: two-GPU Inkling2 split fixes` + `scripts/test-split-gpu.sh`:
  - `llama-model.cpp`: `dev_layer` (visits, KV/recurrent) and `dev_layer_phys` (weight
    tensors, `tn.bid`) split; physical output slot = `n_phys` (so `-ts 12,13` gives
    3,958.92 MiB CUDA0 / 4,428.81 MiB CUDA1 incl. output head).
  - `ggml-cuda.cu`: allow cross-device CUDA sources **only** for `ESCHA_MOE`,
    `ESCHA_MUL_MAT`, `INKLING_MIX` — those consume tiny shared output-device tables
    (`escha_lut`, `escha_dep_k2/k3`, loop res queries). Before: CUDA0's
    `supports_op` rejected Escha MoE (lut on CUDA1), scheduler moved 384 MoE nodes to
    CPU (4 threads at ~97% CPU, hang, GPU 0%). Now graph splits 23 (was 103).
  - `llama-context.cpp`: scheduler `pipeline_parallel` default **off for looped archs**
    (it inflated compute buffers to 5.6 GiB CUDA0 + 15 GiB host pinned on a layer
    split); `VITRIOL_PIPELINE_PARALLEL=1` opts back in.
  - `scripts/test-split-gpu.sh`: starts a split server (slots 2 or 4), checks both GPUs
    carry weights, golden parity sha256, depth timing, no errors.
- `0df9a9b` / `cb2d18b`: fix `scripts/vitriol stop` `local` outside a function (pre-existing
  bug, broke stop in launcher); whitelist `/scratch/kvtier-inkling2-split` in sidecar
  (profile reuses the existing `/scratch/kvtier-inkling2` dir for warm cache; whitelist
  kept for future split dir use).

## R2/R3 gate results (scratch `scripts/test-split-gpu.sh`, both GPUs free)

| gate | memory (MiB) | parity | 4,950-tok prompt prefill | decode @4.95k |
|---|---|---:|---:|---:|
| R2: 2 slots, pool 131,072, slot 65,536, `vram_cells=0` | GPU0 5,092 / GPU1 5,552 | MATCH sha256 `d70d53cc5f3a…` | 401.5 t/s | 29.78 t/s |
| R3: 4 slots, pool 737,280, slot 184,320, `vram_cells=0` | GPU0 7,902 / GPU1 8,362 | MATCH | 340.2 t/s | 27.79 t/s |

- 4-slot config matches predicted budget: weights 3,958.92/4,428.81 MiB, compute buffers
  303.94/427.49 MiB (CUDA_Host 10.88 MiB), KV all-VRAM 3.40 GB/card full-attn + SWA.
  Compute buffers 203.89/328.33 MiB (2-slot). Graph splits 23 (bs=256 graph 8593 nodes).
- R3 concurrent two 4,723-tok prompts on slots 0/1: wall 34 s, each prompt ≈142 t/s,
  decode 12.77 / 16.06 t/s simultaneously (aggregate ≈28.8 t/s vs 30.8 solo — parity,
  not halved).
- 4-slot slot parity request on slot 3: MATCH, 35.78 t/s.
- Engine unit tests: `test-layer-split` 7/184, `test-sm-cap` 6/26, `test-slot-log` 13/28.
- Launcher validation (temp HOME, port 8385): emitted cmdline with `-ts 12,13`,
  `--parallel 4`, `-c 737280`, `--kv-unified-per-slot 184320`; env
  `CUDA_VISIBLE_DEVICES=0,1`, `VITRIOL_GPU_SM_CAP=0.65,1.0`; 4 slots; request ok.

## R4 cutover (2026-12-25 15:12 CET)

1. New profile `~/.vitriol/profiles/kintsugi-inkling2-split/config`: `device=0`,
   `exclude_secondary=false`, `tensor_split=12,13`, `context=737280`, `parallel=4`,
   `slot_context=184320`, `slot_save_path=/scratch/kvtier-inkling2` (warm cache reuse),
   `sm_cap=0.65,1.0`, `vram_cells=0`, `port=8281`. Meta file added.
2. Backups: `/scratch/vitriol-config.presplit-20261225`,
   `/scratch/router.toml.presplit-20261225`, `/scratch/router-affinity.presplit-20261225`.
3. `~/.vitriol/config` replaced by split profile; router.toml → single `[[upstream]]
   name="split" url="http://127.0.0.1:8281" priority=0`; old affinity file removed
   (sessions re-affinitise across slots 0–3).
4. `vitriol-server-gpu0.service` and `vitriol-autosave-gpu0.service` disabled
   (`systemctl disable`, single-unit commands) and stopped; old main config/profile kept.
5. `vitriol-server.service` started: health ok in 9 s, 4 slots × 184,320, disk load
   restored 16 prompt states from `/scratch/kvtier-inkling2/`. Fingerprint above.
6. Router user unit restarted: `/router/status` shows `split` up, 4 slots,
   `affinity_ttl_s=86400`, `affinity_state_file` set.
7. Autosave service restarted: `slot directory changed to /scratch/kvtier-inkling2`,
   `server healthy at http://127.0.0.1:8281; save dir=… interval=300s`, baseline PID 1912244.
8. Smoke via router 8279 `/v1/chat/completions`: 200 OK, prompt 19 tokens, decode
   24.88 t/s, `Lapis Occultus` alias preserved (model restored 5 MiB disk cache state).
9. Civilis user unit already on new binary; `/civilis/v1/models` still exposes
   `civilis-vitriol {context_window 184320, max_context_window 184320,
   max_output_tokens 184320}`.

## Invariants status

- **I1 non-looped identity**: `llama_layer_split.h` unit tests; non-looped slot math is
  `n_phys+1 == n_layer_all+1`, visit==physical; `pipeline_parallel` change gated on
  `hparams.loop_n_pass > 1` only.
- **I2 exact split**: debug log model buffers CUDA0 3,958.92 MiB / CUDA1 4,428.81 MiB
  (12 physical layers + output head); `-ts 12,13` boundary verified; output slot = 24.
- **I3 correctness**: greedy seed-777 output sha256 `d70d53cc…` matches single-GPU golden
  on 2-slot, 4-slot and live smoke; loop/attention paths use same kernels.
- **I4 KV residency**: `vram_cells=0` disables tiering; 4-slot pool 737,280 cells KV
  visible in memory accounting (3.4 GB/card full-attn).
- **I5 memory/display**: 4-slot gate GPU0 7,904 MiB/GPU1 8,364 MiB (≥3.5 GiB free each);
  GPU0 green context capped 0.65 (env `0.65,1.0`, parser unit-tested); `MemAvailable`
  healthy; live `host` compute buffer 10.88 MiB only.
- **I6 latency/throughput**: single-stream parity 35 t/s shallow, 27.8–29.8 t/s at 4.95k
  depth; two concurrent 4.7k streams aggregate ≈28.8 t/s; no regression to baseline
  single-card figures (34–39 shallow).
- **I7 crossing cost**: graph splits 23 (vs 103 when shared tables pulled GPU0 MoE to
  CPU); only tiny shared-table copies cross per split; no per-layer device bounce.
- **I8 rollback**: see below; old profile/config/router backups + units retained.
- **I9 no duplicated core weights**: 24 physical layer tensors loaded once (793 tensors);
  model buffers match exact GGUF layer bytes; no replicas.

## Rollback (idle window, one unit per command)

```
systemctl stop vitriol-server.service
cp /scratch/vitriol-config.presplit-20261225 ~/.vitriol/config
cp /scratch/router.toml.presplit-20261225 ~/.vitriol/router.toml
cp /scratch/router-affinity.presplit-20261225 ~/.vitriol/router-affinity.json
systemctl enable vitriol-server-gpu0.service
systemctl enable vitriol-autosave-gpu0.service
systemctl start vitriol-server-gpu0.service
systemctl start vitriol-server.service
systemctl --user restart vitriol-router.service
systemctl restart vitriol-autosave.service
```
Old profile `kintsugi-inkling2-mini` and GPU0 config untouched.

## R5 / follow-up

- Old GPU0 lane units stay disabled; keep configs/profiles/save dirs ≥48 h before pruning.
- A running `vitriol-tui` process should be restarted to load the rebuilt binary
  (one-row-per-slot logs + `/slots` engine card already on disk).
- `scripts/test-split-gpu.sh` committed for future regressions (2-slot and 4-slot modes).
- Residual: `VITRIOL_PIPELINE_PARALLEL=1` can be trialed later for stage overlap
  (currently off by default for looped archs; buffers 5.6 GiB/15 GiB host were the
  reason). Per-slot decode at deep depth is still bounded by per-card attention scan
  cost; the host-tail issue is gone because all KV is in VRAM for the 4-slot pool.
