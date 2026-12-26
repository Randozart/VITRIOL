# REPORT — Slow decode: Stage 1 live, Stage 3 knob landed, GPU scratch gates blocked

Date: 2026-12-26 11:06 CET. Plan: `.opencode/plans/2026-12-26-1030-slow-decode-plan.md`.
Status: **Stage 1 committed + live; Stage 3 committed (default off); Stage 0
diagnostic capture, Stage 2 idle-slot trial, and Stage 3 scratch quantum table
blocked on an idle GPU maintenance window** (production engines active).

## Commits

- `296f6a4` router: decode-aware placement + sole-session KV-port promotion
  - config defaults `prefer_decode_isolation = true`,
    `promote_sole_to_fast = true`, `promote_cooldown_s = 3600`
  - pure decode-phase classification from `/slots`: `is_processing` plus
    `next_token[0].n_decoded > 0` / `decode_tps > 0` ranks a decoding card
    after an idle eligible card; prefill-only slots (`n_decoded == 0`) do not
    trigger the penalty; fresh 2+2 spread unchanged when neither card decodes
  - sole promotion when pinned on priority>0 card: no processing slot
    anywhere, faster card zero reserved sessions and all slots idle, matching
    `/runtime` schema-1 identities and `slot_save_dir` dirs, `kv_port`
    enabled; uses existing save/copy/restore, updates preferred, records
    `promoted=true` + `reason=free-fast`, counter
    `vitriol_router_promotions_total`; KV-port failure rolls back to the
    capped slot (`;rolled_back`) and the client still succeeds; cooldown
    hysteresis covers both failure and success
  - tests: router suite **54** (new `test_decode_aware_placement_avoids_decoding_card`,
    `test_affinity_parity_fresh_2plus2_spread_unchanged`,
    `test_promote_sole_capped_session_to_fast_via_kv_port`,
    `test_promote_skipped_when_fast_busy_or_kv_port_fails`,
    `test_promote_skipped_when_kv_port_disabled`); total Python **60** with
    clobber-guard test; `scripts/check-router-quality.py` 16/0 new
  - docs updated: `docs/vitriol-router.md`, `docs/CONFIG_REFERENCE.md`,
    `scripts/router.toml.example`
  - live rollout: backup
    `/scratch/vitriol-preserve-20261226-105617-stage1-router` (router.toml,
    router-affinity.json, router.log, SHA256SUMS); added the three keys to
    `~/.vitriol/router.toml`; restarted
    `vitriol-router.service` at 2026-12-26 10:56:25 CET (PID 3294107), active;
    `/router/status` shows `counters.promotions` and `/metrics` includes
    `vitriol_router_promotions_total`; 5 sessions / 2 placements loaded
- `307632a` engine: opt-in `VITRIOL_PREFILL_CHUNK_WHEN_DECODE` prefill
  quantum (default off)
  - `engine/include/vitriol-runtime.h`: knob default 0, env parse 0..65536,
    invalid tracked; pure helper `prefill_quantum(n_ubatch,
    has_decoding_slot, knob)`; exposes in `/runtime` as
    `runtime.prefill_chunk_when_decode` + `prefill_chunk_when_decode_env`
    check
  - `server-context.cpp`: detects any `SLOT_STATE_GENERATING` slot and caps
    only the prefilling slot's per-iteration chunk; `n_batch`/`n_ubatch`
    buffers and checkpoint offsets unchanged; default 0 = prior behavior
  - `scripts/check-vitriol-static.py` (CRITICAL env list), docs
    `docs/CONFIG_REFERENCE.md`, `engine/tests/test-vitriol-runtime.cpp`
  - `scripts/verify-engine-cpu.sh`: **13/13 tests passed**; CUDA
    `llama-server` target compiled cleanly (existing warnings only); no
    production restart (knob default off; running engines unchanged)
- `8bafa52` tools: idle-slot KV offload scratch gate + clobber-guard unit test
  - `scripts/test-idle-slot-offload.sh`: scratch-only guard exits 2 while
    production engines run (verified `guard_rc=2`); exercises
    `--cache-idle-slots` (default cache_ram 4096, vram_cells 32768):
    active deep decode `[decode-diag] host_in_range=0`, pure-append restore,
    clobber guard, fresh-reference golden parity; wired into full
    `scripts/verify-gpu.sh`
  - `scripts/test_sidecar_state.py::test_idle_slot_clobber_guard_preserves_sidecar`
    passes (CPU) and pins the empty-cleared-slot save guard
  - host headroom observed 2026-12-26 ~11:00 CET: `Mem: 39Gi total, 15Gi
    used, 23Gi available`; 2048→4096 MiB per engine adds at most ~4 GiB of
    cache budget across two engines (roughly 19 GiB expected headroom), to
    recheck during the gate
  - profiles unchanged: `cache_idle_slots = off` remains until the scratch
    gate passes

## Verification

- `scripts/verify-fast.sh --no-engine`: **PASS** — Python 60 tests,
  check-vitriol-static PASS, Rust TUI 119 tests, TUI warnings 0/0, TUI clippy
  0/0, router quality 16 observed/0 new.
- `scripts/verify-engine-cpu.sh`: **PASS** — 13/13 CPU tests.
- `cmake --build engine/build --target llama-server -j 8`: built
  `vitriol-server` successfully (not installed/restarted).
- Live router after restart: active; GPU1 and GPU0 both up; counters
  `promotions=0`, `kv_ports={ok:0,skip:0,fallback:0}`, sessions count 5,
  placements 2; 26 affinity routes on gpu0:0 while observed.
- Live engines unchanged: GPU1 PID 2887997 (:8281), GPU0 PID 2890057 (:8280);
  logs show no `[decode-diag]`, `Compute error`, or reserve failures (the
  running binaries were built before Stage 3 and have `VITRIOL_DECODE_LOG`
  unset).

## Blocked gates (require idle window / production engines stopped)

All three scratch gates refuse while `vitriol-server` production processes
hold the cards; each card had ~1.5–1.6 GiB free VRAM, insufficient for a
scratch Kintsugi load. No production engine was stopped.

1. **Stage 0 live capture** — run `scripts/test-decode-contention.sh`
   (device 1, port 8386, `vram_cells=32768`) with production stopped to record
   `[decode-diag]` geometry + contention table.
2. **Stage 2 idle-slot trial** — run `scripts/test-idle-slot-offload.sh`
   (cache_ram 4096; optionally 2048) in an idle window; only after PASS enable
   `cache_idle_slots = on` (and `cache_ram = 4096` if headroom) in
   `~/.vitriol/profiles/kintsugi-inkling2-mini/config` (and any gpu0 copy)
   with backup + restart in that window. Do not build
   `VITRIOL_IDLE_KV_OFFLOAD` unless this gate fails.
3. **Stage 3 quantum scratch table** — with the new CUDA binary built above,
   run the prefill+decode contention probe at `VITRIOL_PREFILL_CHUNK_WHEN_DECODE`
   0/128/64/32 in the idle window; record prefill/decode t/s and golden parity;
   keep default off unless operator opts in (start 64).

## Next runbook (idle window)

```bash
# 1. stop production (operator-run)
# 2. scripts/test-decode-contention.sh        # Stage 0 capture
# 3. scripts/test-idle-slot-offload.sh        # Stage 2 gate
# 4. re-run contention probe with VITRIOL_PREFILL_CHUNK_WHEN_DECODE 0/128/64/32
# 5. restart production from the Stage 3 build after operator approval
```
