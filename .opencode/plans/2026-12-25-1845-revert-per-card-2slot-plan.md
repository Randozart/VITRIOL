# PLAN — Return to per-card servers (2 × 184,320 slots each, GPU0 capped)

Date: 2026-12-25 18:45 CET. Mode: PLAN (Markdown only; no state changed).
Status: **DONE (2026-12-25 18:40 CET)** — report:
`.opencode/plans/2026-12-25-1900-per-card-2slot-cutover-report.md`.
Executed cutover: two per-card servers live (GPU1 uncapped :8281, GPU0 cap
0.65 :8280, 2 × 184,320 each, vram_cells=196608), router two upstreams 2+2,
both autosave sidecars active, gate PASS + live verification recorded.
Related research: `.opencode/plans/2026-12-25-1830-per-card-2slot-topology-research.md`.
This is a deliberate return to the pre-split topology (the user's correction: this
is what ran immediately before the split, now with the engine/router fixes from
2026-12-25: banded decode, multi-seq gate, pure append, telemetry truth,
ring sidecar for slot save/restore).

## Goal

Replace the single split server (`-ts 12,13`, 4 slots on GPU0+GPU1, :8281) with
**one full model server per card, each serving 2 × 184,320 slots**:

- **GPU1**: `vitriol-server.service`, uncapped, profile
  `kintsugi-inkling2-mini`, port **8281**, save dir
  `/scratch/kvtier-inkling2`, `parallel=2`, `slot_context=184320` (pool
  368,640), `vram_cells=196608`.
- **GPU0**: `vitriol-server-gpu0.service`, SM-capped **0.65** (18/28 SMs),
  HOME `/home/randozart/vitriol-gpu0`, port **8280**, save dir
  `/scratch/kvtier-inkling2-gpu0`, `parallel=2`, `slot_context=184320` (pool
  368,640), `vram_cells=196608`.
- **Router** `vitriol-router.service` on :8279 with two upstreams: `gpu1`
  (:8281, priority 0) and `gpu0` (:8280, priority 1), using the already-shipped
  2+2 spread policy (`spill_max_tokens=16384`, affinity TTL 86400, persistent
  affinity state).

Expected result for the current two-session workload: sessions spread one per
card, each at native card speed (GPU1 ~288–332 t/s deep vs ~93–105 on split;
GPU0 ~139–236 t/s), no 5-hop sequential chain, no shared slot pool. Trade-off:
two full model copies (~16.8 GiB weights), host-tier KV tail above 196,608
cells/card (~1.48 GiB host RAM/card; total 39 GiB host RAM available), and the
split profile is kept as a fallback for cases needing all-VRAM 4-slot KV.

**Out of scope:** prompt-cache disk-mirror (`cache-*.bin`) checkpoint-ring
persistence (separate P0 research item; applies to either topology). Existing
slot-save ring sidecars and all Stage 1–6 fixes remain untouched.

## Findings that shape the plan

1. Both old per-card configs are still on disk and consistent:
   - `~/.vitriol/profiles/kintsugi-inkling2-mini/config`: `device=1`,
     `exclude_secondary=true`, `parallel=2`, `slot_context=184320`,
     `port=8281`, `slot_save_path=/scratch/kvtier-inkling2`,
     `vram_cells=196608`, `quant_mode=q4_0/q4_0`, `ubatch_size=256`,
     `ctx_checkpoints=8`, `cache_ram=2048`, `cache_max_gb=16`.
     Note `context=184320` is overridden to pool 368,640 by launcher
     `kv_pool_geometry` when `slot_context` is set (`scripts/vitriol:181-190`).
   - `/home/randozart/vitriol-gpu0/.vitriol/config`: `device=0`,
     `exclude_secondary=true`, `parallel=2`, `slot_context=184320`,
     `port=8280`, `slot_save_path=/scratch/kvtier-inkling2-gpu0`,
     `sm_cap=0.65`, `vram_cells=196608`.
2. Units exist and are disabled: `vitriol-server-gpu0.service`,
   `vitriol-autosave-gpu0.service` (`/etc/systemd/system/...`); old save dir
   `/scratch/kvtier-inkling2-gpu0` exists; sidecar whitelist already includes
   both dirs (`scripts/lull_slot_persist.py:63,67`).
3. GPU1 autosave drop-in `/etc/systemd/system/vitriol-autosave.service.d/router-port.conf`
   sets `VITRIOL_PORT=8281`; GPU0 unit env sets `VITRIOL_PORT=8280`. Keep both
   sidecars pointed at their engines directly, not at the router.
4. Router 1230 policy is in place (`scripts/vitriol-router.py:398-445`):
   large sessions spill to GPU0 when GPU1 is not completely idle; small sessions
   spread by reserved counts (GPU1, GPU0, GPU1, GPU0 for four fresh sessions).
   Affinity persists atomically. 36 router tests pass.
5. Old affinity backup `/scratch/router-affinity.presplit-20261225` has the two
   Codex sessions pinned across cards (`pck:01a27b3a… → gpu0 slot 0`,
   `pck:01a27366… → gpu1 slot 1`) and is still within the 24 h affinity TTL at
   switch time. Restoring it should return sessions to their prior card/slot
   and disk dirs (best effort; cache identity/restore may miss once).
6. Current split server is active with two sessions decoding (~6 t/s each at
   18:26); stopping it drops those turns. The operator has authorized kills;
   still prefer a quiet moment; next turns will route via restored affinity.
7. Per-card memory: weights ~8,388 MiB/card; `vram_cells=196608` full-attn KV
   1,728 MiB + SWA ~100 MiB; compute/overhead ~300–600 MiB → ~10.5–10.8 GiB
   used, ~1.2–1.8 GiB free; one active deep session (≤196k cells) stays all in
   VRAM. All-VRAM 2 × 184,320 is impossible on one card (would need ~11.7 GiB
   before compute).
8. GPU0 cap is applied by the existing per-device/global SM cap code; single-GPU
   launcher passes `sm_cap=0.65` and the unit HOME config controls it. Pipeline
   parallel only engages for multi-device splits (`n_devices()>1`), so single-GPU
   servers run without the split compute-buffer reserve.

## Stage 1 — Repo/docs/router config updates (no live change yet)

Files:

- `scripts/router.toml.example`: make two upstreams (`gpu1` :8281 priority 0,
  `gpu0` :8280 priority 1) the active example, with the single-upstream split
  mode kept as a documented fallback block; include 1230 fields
  (`spill_max_tokens=16384`, `affinity_ttl_s=86400`, `affinity_state_file`).
- `scripts/systemd/vitriol-router.service`: Description →
  `VITRIOL front-door router (127.0.0.1:8279 -> GPU1 :8281 + GPU0 :8280, 2 slots each)`.
- `systemd/user/vitriol-server.service`: description update from split-aware to
  per-card dual-slot (installed unit description update is optional/operator
  sudo; behavior already from system unit/config).
- `scripts/test_vitriol_router.py`: add an explicit regression test for **two
  large fresh sessions across a two-upstream 2-slot topology** (first → GPU1,
  second while GPU1 busy → GPU0; subsequent sessions → 2+2 distribution and
  queues only when all four local slots busy). Keep all existing tests.
- Docs to match live topology:
  - `AGENTS.md` host hardware consequences: restore the per-card 2-slot server
    description as live (GPU1 uncapped 2 slots + GPU0 capped 0.65 2 slots, each
    full model copy, host-tier KV `vram_cells=196608`), with split mode
    preserved as optional all-VRAM 4-slot fallback; keep the machine-checked
    corrections (24 physical/48 visits/8 full-attn, PHB, host RAM 39 GiB).
  - `docs/OPERATIONS.md` unit topology paragraph: live two engines + two
    autosave sidecars + router two upstreams; split profile/unit offline
    fallback.
  - `docs/vitriol-router.md`: live mode = two upstreams/2+2; keep single-upstream
    split paragraph as fallback.
  - `docs/CONFIG_REFERENCE.md`: update live topology references and clarify
    `vram_cells=196608` per card (pool 368,640) vs split `vram_cells=0`.
- Add gate script `scripts/test-per-card-dual.sh` (or extend test tooling):
  requires both live servers stopped; launches scratch GPU1 server (port 8385,
  device=1, `-ngl 99`, `--parallel 2 --kv-unified-per-slot 184320 -c 368640`,
  `VITRIOL_KV_VRAM_CELLS=196608`, q4_0/q4_0, `-fa on`, ubatch 256, scratch save
  dir) and scratch GPU0 server (port 8386, device=0, same geometry,
  `VITRIOL_GPU_SM_CAP=0.65`, scratch save dir). Checks:
  - both healthy, `/slots` = 2 × 184,320 each;
  - GPU0 log contains `SM cap 0.65 applied (18/28 SMs)` (and GPU1 has no cap);
  - memory after load/fill: ≥1 GiB free each card; host MemAvailable healthy;
  - greedy golden parity (`d70d53cc…`) on both cards, no
    reserve/alloc/Compute errors;
  - one shallow/deep prompt per server returns timings (record only; no hard
    benchmark gate), plus one concurrent pair (one request per card) has both
    progressing concurrently and no cross-talk (outputs independent).
  Cleanup kills scratch servers and removes scratch save dirs.
- Router scratch integration can reuse existing unit tests + a two-server live
  smoke through :8279 after cutover.

Commit per stage: `docs+router: per-card 2-slot topology live notes and 2+2
router test` (plus gate script separately if preferred).

## Stage 2 — Cutover at quiet window

Use single-unit systemctl commands only (polkit allows one unit per invocation;
never combine two units in one command; no sudo needed for service control).

1. **Backups (current split state):**
   - `cp ~/.vitriol/config /scratch/vitriol-config.split-20261225-1845`
   - `cp ~/.vitriol/router.toml /scratch/router.toml.split-20261225-1845`
   - `cp ~/.vitriol/router-affinity.json /scratch/router-affinity.split-20261225-1845`
   - `cp ~/.vitriol/active-profile /scratch/active-profile.split-20261225-1845`
   - Ensure old backups still exist: `/scratch/router.toml.presplit-20261225`,
     `/scratch/router-affinity.presplit-20261225`,
     `/scratch/vitriol-config.presplit-20261225`; GPU0 config/save dir untouched.
2. **Stop split stack** (in order, single units):
   - `systemctl stop vitriol-autosave.service`
   - `systemctl stop vitriol-server.service`
   - confirm `pgrep -fa 'vitriol-serv[e]r'` empty and GPUs free via `nvidia-smi`.
   (GPU0 units are already inactive.)
3. **Load GPU1 profile into `~/.vitriol/config`:**
   - `scripts/vitriol config load kintsugi-inkling2-mini` (or
     `scripts/vitriol kintsugi-inkling2-mini --no-restart`); this copies the
     profile config, updates `~/.vitriol/active-profile` to
     `kintsugi-inkling2-mini`, and prints the diff.
   - Dry-run/check launcher argv shows:
     `-c 368640 --parallel 2 --kv-unified-per-slot 184320`, no `-ts`,
     `VITRIOL_KV_VRAM_CELLS=196608`, `CUDA_VISIBLE_DEVICES=1`,
     `--cache-type-k q4_0 --cache-type-v q4_0 -fa on --ubatch-size 256`,
     `--cache-ram 2048 --checkpoint-min-step 8192 --ctx-checkpoints 8`.
   - Confirm GPU0 config unchanged: `/home/randozart/vitriol-gpu0/.vitriol/config`
     has device=0, port=8280, parallel=2, slot_context=184320, vram_cells=196608,
     sm_cap=0.65.
4. **Start GPU1 server + sidecar:**
   - `systemctl start vitriol-server.service`; wait `/health` on :8281 `ok`.
   - Verify `/props` / `/slots` shows 2 slots × 184,320, model alias
     `Lapis Occultus`; check startup log for model weights ~single card
     (~8.4 GiB), no split topology lines, no errors; `nvidia-smi` GPU1 ~10–11
     GiB used, ≥1 GiB free.
   - `systemctl start vitriol-autosave.service`; journal shows
     `server healthy at http://127.0.0.1:8281` and save dir
     `/scratch/kvtier-inkling2`, baseline PID = new GPU1 PID
     (router-port drop-in still `VITRIOL_PORT=8281`).
5. **Enable/start GPU0 server + sidecar** (single-unit commands each):
   - `systemctl enable vitriol-server-gpu0.service`
   - `systemctl enable vitriol-autosave-gpu0.service`
   - `systemctl start vitriol-server-gpu0.service`; wait `:8280/health` ok.
   - Verify `/slots` 2 × 184,320; startup log has
     `SM cap 0.65 applied (18/28 SMs)` and GPU0 model loaded; `nvidia-smi` GPU0
     ~10–11 GiB used, ≥1 GiB free, display/kwin alive.
   - Ensure `vitriol-autosave-gpu0.service` active (unit has
     `Wants=vitriol-autosave-gpu0.service`); journal shows port 8280 and save
     dir `/scratch/kvtier-inkling2-gpu0`; baseline GPU0 PID.
   - If GPU0 VRAM free <1 GiB, stop and reduce only GPU0 `vram_cells` to
     131072 (document; do not change GPU1 or split profile).
6. **Switch router to two upstreams:**
   - Write `~/.vitriol/router.toml` with both upstreams (`gpu1`
     `http://127.0.0.1:8281` priority 0; `gpu0` `http://127.0.0.1:8280`
     priority 1), keep `spill_max_tokens=16384`, `session_ttl_s=1800`,
     `affinity_ttl_s=86400`, `affinity_state_file`, `max_sessions=256`,
     probe 500 ms, log path. Simplest: restore `/scratch/router.toml.presplit-20261225`
     (verify fields above) then confirm current 1230 fields are present.
   - Restore old affinity mapping:
     `cp /scratch/router-affinity.presplit-20261225 ~/.vitriol/router-affinity.json`
     so the two Codex sessions return to their old gpu0/gpu1 slots (entries are
     still within 24 h TTL; router drops unknown session names automatically).
   - `systemctl --user restart vitriol-router.service`; verify user unit active
     and `/router/status` lists `gpu1` and `gpu0` up, 2 slots each, ttl fields
     correct.
7. **Restart/verify civilis/router clients:** civilis gateway remains on 8279;
   check `/v1/models` and a small chat completion through :8279 works; TUI
   restart if an old running TUI is still showing the split card (it reads
   router `/props`/`/slots`; after restart vector shows no split topology).

## Stage 3 — Verification and report

- `systemctl is-active` (single commands): `vitriol-server.service`,
  `vitriol-autosave.service`, `vitriol-server-gpu0.service`,
  `vitriol-autosave-gpu0.service`; user `vitriol-router.service`,
  `civilis-gateway.service` active.
- `/health` both engines; `/slots` direct each 2 × 184,320; `/slots` via 8279
  merged 4 slots with `upstream`/`upstream_slot`; `/props` router; `/metrics`
  aggregate reachable.
- Route placement: verify `~/.vitriol/router.log` shows the two Codex sessions
  mapped one to gpu1 and one to gpu0 (restored affinity or spread after TTL /
  new session); if both active sessions land on GPU1 due stale affinity/cache
  miss, force one session's affinity entry to gpu0 or let the spill policy
  move the next new large session; record actual placement.
- Confirm Stage 1–6 fixes still active on per-card servers: `/metrics` live
  fields and `requests_processing`; log `pure append` on same-card continued
  session; banded decode/no dense fallback; GPU0 cap log; `slot*.bin.ckptring`
  sidecar created on next slot save.
- Check no errors across both engine logs (`failed to reserve`, `failed to
  allocate CUDA`, `Compute error`, `cudaMalloc failed`, dense OOM).
- Memory sanity: `nvidia-smi` ≥1 GiB free per card after first real deep turn;
  `MemAvailable` >12 GiB (host has 39 GiB).
- Commit docs/report: `.opencode/plans/2026-12-25-1900-per-card-2slot-cutover-report.md`
  with exact argv/fingerprint, memory, router placement, smoke results, and
  rollback confirmation. Mark this plan DONE.

## Rollback (to split server)

Keep split profile, `~/.vitriol/config` split backup, router split backup,
affinity split backup and unit disabled state. While per-card servers stopped:
1. `systemctl stop vitriol-autosave-gpu0.service`; `stop vitriol-server-gpu0.service`
2. `systemctl stop vitriol-autosave.service`; `stop vitriol-server.service`
3. `cp /scratch/vitriol-config.split-20261225-1845 ~/.vitriol/config`;
   write `~/.vitriol/active-profile` = `kintsugi-inkling2-split`
4. `cp /scratch/router.toml.split-20261225-1845 ~/.vitriol/router.toml`;
   restore split affinity backup if desired
5. `systemctl start vitriol-server.service`; wait :8281; `systemctl start
   vitriol-autosave.service`; `systemctl --user restart vitriol-router.service`
6. `systemctl disable vitriol-server-gpu0.service`; `disable
   vitriol-autosave-gpu0.service` (optional; leave stopped if testing).

## Invariants

- **I1 (GPU0 cap, GPU1 full speed):** GPU0 green context logs
  `SM cap 0.65 applied (18/28 SMs)`; GPU1 uncapped; desktop/kwin unaffected.
- **I2 (capacity):** each server `--parallel 2`, `--kv-unified-per-slot
  184320`, pool 368,640; four total logical slots;
  `vram_cells=196608` on both; no `-ts` layer split.
- **I3 (correctness):** greedy seed-777 `d70d53cc…` output parity on both
  single-card servers; no reserve/alloc/Compute errors; no dense fallback or
  multi-seq banded OOM.
- **I4 (memory):** ≥1 GiB free per card after load and after first deep fill;
  host `MemAvailable` >12 GiB; no cross-writes between save dirs.
- **I5 (router spread):** two upstreams active; two fresh large sessions land
  one per card when GPU1 is busy; 2+2 for four; affinity persists; single-
  upstream split remains a tested supported mode.
- **I6 (sidecar identity):** GPU1 autosave follows :8281 → `/scratch/kvtier-inkling2`;
  GPU0 autosave follows :8280 → `/scratch/kvtier-inkling2-gpu0`; each baseline
  PID equals its engine PID; slot ring sidecars remain enabled.
- **I7 (no regression of fixes):** Stage 1–6 engine/telemetry behavior retained;
  split server profile/config/code preserved for rollback; docs match live.
- **I8 (rollback):** backups + unit state allow return to split mode in an idle
  window with one unit per command (polkit-safe).

## Risks / notes

- Stopping the active split server will drop current in-flight turns; next
  turns route through restored affinity and may cold-prefill once on a card.
  Split-era cache entries in `/scratch/kvtier-inkling2` may have different
  identity/geometry; GPU0 old cache dir is intact but ringless. The independent
  prompt-cache ring persistence fix is still open.
- `vitriol-autosave.service` drop-in `router-port.conf` is `/etc/systemd` state,
  not tracked in git; keep it (don't run a drop-in reinstall that could reset
  it) and verify GPU1 sidecar targets 8281 after start.
- GPU0 unit has `After=vitriol-server.service` and `Wants` its sidecar; starting
  GPU0 with GPU1 running is fine, but if polkit denies combined commands, use
  single-unit `systemctl start` and let dependencies start the sidecar.
- Do not edit prompt-cache disk wrapper in this lap; keep scope to topology.
