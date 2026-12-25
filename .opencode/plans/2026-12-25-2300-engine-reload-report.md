# Report — Engine reload with hardening activation (2026-12-25 23:00 CET)

Request: “Please reload the engine(s)” (BUILD mode). Activated the already
committed engine hardening in the live per-card engines without code changes.

## Build

- Source: `main` @ `6ecd570` (engine hardening commits `fec4d89`, `7edb487`,
  `247b633`, `99347db` already in tree).
- Build tree: `/home/randozart/Desktop/Projects/VITRIOL/engine/build` (CUDA 13.5,
  Release, `GGML_CUDA=ON`, `LLAMA_BUILD_UI=OFF`, `LLAMA_USE_PREBUILT_UI=OFF`,
  `LLAMA_UI_GZIP=OFF`).
- Command: `cmake --build engine/build --target llama-server -j 8` → **100%
  Built target llama-server** (output binary `engine/build/bin/vitriol-server`,
  shared libs relinked).
- Backup before build/restart:
  `/scratch/vitriol-preserve-20261225-225642-engine` (old `vitriol-server` +
  `libllama*.so*` + `libggml*.so*`, with `SHA256SUMS`, 73 MiB).

## Engine restarts

- GPU1 `vitriol-server.service`: restarted; healthy after 17 s; new PID
  **2887997** on `:8281` (argv unchanged: `Kintsugi-Inkling-2-Mini-12G.gguf`,
  `-c 368640`, `--parallel 2`, `--kv-unified-per-slot 184320`, `kvc=196608`,
  uncapped).
- GPU0 `vitriol-server-gpu0.service`: restarted; healthy after 16 s; new PID
  **2890057** on `:8280` (same profile, `smcap=0.65`, 18/28 SMs).
- Router `vitriol-router.service` and both autosave sidecars remained active
  from the earlier non-engine pass; engine services reloaded sequentially.
- No data/checkpoints deleted; reference checkpoints untouched.

## Verification

- `GET /runtime` on both engines:
  - `schema: 1`;
  - `pipeline: {"enabled": false, "reason": "single_device"}`;
  - GPU1 checks all true: `pool_cells`, `slot_window`, `vram_cells`,
    `namespace_budget`, `ckpt_ring`, `kv_cache_max_gb_env`,
    `kv_disk_trim_x_env`, `sm_cap`;
  - GPU0 additionally reports `sm_cap` applied:
    `requested/effective 0.65`, `applied: true`, `target_sms: 18`,
    `total_sms: 28`;
  - runtime values: `n_ctx=368640`, `n_parallel=2`, `slot_window=184320`,
    `kv_cache_max_gb=16.0`, `ckpt_ring_persist=true`.
- New `/metrics` counters present on both engines:
  `llamacpp:prompt_cache_pure_append_total`,
  `llamacpp:prompt_cache_full_reset_total`,
  `llamacpp:pinned_busy_defer_total` (with mirrored `vitriol:` families).
- Startup fingerprint logs show GPU1 `kvc=196608 slots=184320 par=2` and GPU0
  `kvc=196608 smcap=0.65 slots=184320 par=2`; both engines report healthy via
  `/health`; router `/router/status` shows `gpu1 up`, `gpu0 up`, sessions 5.
- Live slot activity resumed immediately: `/slots` on 8281 showed two active
  prefills (tasks 43/172); GPU0 idle at check time. TUI `--dump` after reload:
  `2/2 engines up · 2/4 slots active · pool prefill 316 t/s · router 2/2 ·
  0 warnings`; GPU1 also showed `KV I/O restore s1 · 1217.8 MiB · 0.79s`.
- Short smoke request was attempted against busy GPU1 and timed out at 120 s
  (slots occupied by live 40k/27k prefills); no error logged, engine continued
  prefilling normally. No production request was killed.
- Only benign pre-existing warning observed in logs:
  `common_fit_params: failed to fit params to free device memory: n_gpu_layers
  already set by user to 99, abort`.

## Notes

- Old engine binaries/libs remain preserved at
  `/scratch/vitriol-preserve-20261225-225642-engine` for rollback (copy back and
  restart units if ever needed).
- Pipeline-reason log line (`pipeline parallelism disabled (single_device)`) was
  not found by grep in the redirected log at check time; `/runtime.pipeline`
  confirms the same reason/state.
- Running TUI process still needs restart (`vitriol tui`) to load the rebuilt
  TUI binary from the prior pass.
