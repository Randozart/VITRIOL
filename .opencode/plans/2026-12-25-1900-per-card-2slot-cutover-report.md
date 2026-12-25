# Per-card dual servers cutover report — 2026-12-25 18:40 CET

Plan: `.opencode/plans/2026-12-25-1845-revert-per-card-2slot-plan.md`.
Result: **DONE** — live topology is now two full-model servers, one per card,
2 × 184,320 slots each (`vram_cells=196608` host-tier KV), GPU1 uncapped and
GPU0 SM-capped 0.65, behind the two-upstream router at :8279.

## Commits

- `bfbd37e` docs: per-card 2-slot topology research + rollback plan (plan 1845)
- `81d3f4a` docs+router: per-card 2-slot live topology notes and 2+2 large-session spread test
- `54ad5e6` test: per-card dual-server bring-up gate (2 x 184320 slots, cap/parity/concurrency)
- `62112f8` test: finalize per-card gate (single-device topology, benign warning filter)

## Gate result (scratch both cards, production stopped)

Command: `timeout 1500 scripts/test-per-card-dual.sh` → **PASS**
(logs `/scratch/builds/dream-engine-logs/test-per-card-gpu1-2265842.log`,
`...gpu0-2265842.log`; output saved `/tmp/per-card-gate.out`).

```
gpu1 :8385 slots=2 x 184320
gpu0 :8386 slots=2 x 184320
memory MiB: gpu0=10732/1197 free, gpu1=10598/1334 free
parity gpu1: MATCH sha256=d70d53cc5f3a… prefill=358.7 t/s decode=39.77 t/s
parity gpu0: MATCH sha256=d70d53cc5f3a… prefill=275.7 t/s decode=34.53 t/s
concurrent gpu1: prompt_n=5183 prefill=412.6 t/s decode=29.21 t/s
concurrent gpu0: prompt_n=5183 prefill=314.4 t/s decode=25.72 t/s
concurrent pair: both completed (content differ; cross-card numerics)
PASS: per-card dual-slot servers
```

Note: fixed-prompt golden parity is exact on both cards. On a long repetitive
5,183-token prompt, greedy continuations differed between the 0.65-capped green
context and the uncapped card (both completed cleanly); see residual note.
Single-device log lines are 24 physical layers / 48 visits / 0 hops, 8,387.7
MiB weights; GPU0 log shows `SM cap 0.65 applied (18/28 SMs)`, GPU1 uncapped.
No alloc/reserve/Compute errors.

## Cutover executed (2026-12-25 18:31–18:37 CET)

Backups made before changes:
- `/scratch/vitriol-config.split-20261225-1845`
- `/scratch/router.toml.split-20261225-1845`
- `/scratch/router-affinity.split-20261225-1845`
- `/scratch/active-profile.split-20261225-1845`
- pre-existing split backups remain (`/scratch/*.presplit-20261225`).

Steps and observed results:

1. Stopped split stack: `systemctl stop vitriol-autosave.service`, then
   `vitriol-server.service`; GPUs freed (used 154 / 20 MiB).
2. Loaded GPU1 profile: `scripts/vitriol config load kintsugi-inkling2-mini`;
   `~/.vitriol/config` matches profile exactly, `~/.vitriol/active-profile` =
   `kintsugi-inkling2-mini`. Launcher geometry: `context=184320` + `slot_context=184320`
   + `parallel=2` → pool 368,640, `vram_cells=196608`, port 8281, device 1.
3. Started GPU1 `vitriol-server.service` (PID **2266919**) and
   `vitriol-autosave.service` (PID **2266923**, direct port 8281, dir
   `/scratch/kvtier-inkling2`). `/slots` = 2 × 184,320; `/props.split` = 24L/48v/
   0 hops/8,387.7 MiB weights, `sm_cap_applied=false`; log
   `/tmp/opencode/vitriol_gen.log`.
4. Enabled and started GPU0 `vitriol-server-gpu0.service` (PID **2267839**) and
   `vitriol-autosave-gpu0.service` (PID **2267842**, direct port 8280, dir
   `/scratch/kvtier-inkling2-gpu0`). `/slots` = 2 × 184,320; `/props.split`
   reports `sm_cap_requested 0.65`, `sm_cap_applied true`, `target_sms 18/28`;
   `/props` weights 8,387.7 MiB, 0 hops; log
   `/home/randozart/vitriol-gpu0/.vitriol/logs/vitriol_gen.log` has
   `SM cap 0.65 applied (18/28 SMs)`.
5. Router: restored `/scratch/router.toml.presplit-20261225` (two upstreams
   `gpu1` :8281 priority 0, `gpu0` :8280 priority 1, `spill_max_tokens=16384`,
   `affinity_ttl_s=86400`, persistent state file), restored old
   `/scratch/router-affinity.presplit-20261225` (two session mappings on
   gpu0/gpu1), restarted `vitriol-router.service` (user unit active/enabled).
   `/router/status`: both upstreams up, 2 slots each, 2 affinity entries.
6. Autosave restored existing state files: GPU1 slot0 3,001 tokens (78.7 MB) +
   slot1 19 tokens; GPU0 slot0 108,257 tokens (1.05 GB, from the preserved
   GPU0 dir) + slot1 1,912 tokens; baselines match the new PIDs; both sidecars
   active and writing correct dirs/ports.
7. Live checks:
   - all four system units active (`vitriol-server`, `vitriol-autosave`,
     `vitriol-server-gpu0`, `vitriol-autosave-gpu0`); user `vitriol-router`
     and `civilis-gateway` active.
   - `/health` OK on :8281, :8280, :8279; `/v1/models` through router returns
     `Lapis Occultus` (llamacpp); smoke completion through router 200 OK (8 tokens).
   - `/slots` via router = global slots 0/1 `gpu1`, 2/3 `gpu0`, all n_ctx 184,320.
   - Two fresh concurrent sessions through router: `per-card-spread-a` →
     `gpu1 slot 1` (`free-fast`), `per-card-spread-b` → `gpu0 slot 0` (`spill`),
     both 200 OK; router counters `gpu1:0`, `gpu1:1`, `gpu0:0` routed, `spills=1`.
   - `/metrics` aggregate includes the new live gauges; `requests_processing=0`
     idle, counters `n_decode_total 22`, `prompt_tokens_total 50` after smoke.
   - Memory: GPU0 10,760 MiB used / **1,169 MiB free**; GPU1 10,626 MiB /
     **1,306 MiB free**; host MemAvailable 24 GiB.
   - No `failed to reserve` / `failed to allocate CUDA` / `Compute error` /
     `GGML_ASSERT` / `GGML_ABORT` in either engine log.

## Current live state

```
GPU1: vitriol-server.service PID 2266919 :8281, profile kintsugi-inkling2-mini
      2 x 184,320, vram_cells=196608, uncapped, save /scratch/kvtier-inkling2
      autosave PID 2266923 (port 8281)
GPU0: vitriol-server-gpu0.service PID 2267839 :8280, old HOME config
      2 x 184,320, vram_cells=196608, sm_cap=0.65 applied (18/28 SMs),
      save /scratch/kvtier-inkling2-gpu0, autosave PID 2267842 (port 8280)
Router: vitriol-router.service user unit :8279
      gpu1 :8281 priority 0 + gpu0 :8280 priority 1, 2+2 spread
Civilis gateway active; active-profile kintsugi-inkling2-mini
```

Rollback to split remains available via the backups listed above and split
profile/config/router/affinity; split units were not deleted. `vitriol-autosave`
is enabled via `WantedBy=vitriol-server.service` (active with GPU1); GPU0 units
are enabled.

## Residual / follow-ups

- Prompt-cache disk mirror (`cache-*.bin`) still has no checkpoint-ring
  persistence; slot save/restore and `.ckptring` sidecars work. First resumed
  turns may cold-prefill where cache identity/rings are missing.
- Long chaotic-prompt greedy output differed between GPU0's 18-SM green context
  and GPU1's uncapped context in the concurrent gate; fixed golden parity is
  exact on both. Monitor whether this matters for same-session cross-card
  failover; keep affinity sticky (as configured) to avoid mid-session card
  migration.
- GPU0 free VRAM is 1.17 GiB (above the 1 GiB gate but narrow); if a large deep
  prompt drops it below 1 GiB, reduce GPU0 `vram_cells` to 131,072 (host tail
  grows; don't change GPU1/split profile).
- Installed unit Descriptions (system scope) may still say split/old; tracked
  repo descriptions updated; refresh with sudo/install-dream-units if desired.
- Any running `vitriol-tui` should be restarted to reflect the two-server
  topology (it polls router endpoints).
