# VITRIOL Operations — the self-healing runtime

> How VITRIOL stays up on a 16 GiB host that is permanently red-lined.
> Implementation: `scripts/lull_slot_persist.py`, `systemd/user/*.service`,
> `scripts/vitriol`.

## Unit topology

**Current production topology (2026-12-25 evening):** two per-card full-model
servers, each with 2 × 184,320 slots and host-tier KV (`vram_cells=196608`):
`vitriol-server.service` on GPU1 (:8281, uncapped, profile
`kintsugi-inkling2-mini`) and `vitriol-server-gpu0.service` on GPU0 (:8280,
SM-capped `0.65`). Each has its own autosave sidecar
(`vitriol-autosave.service` → `/scratch/kvtier-inkling2`; direct port 8281;
`vitriol-autosave-gpu0.service` → `/scratch/kvtier-inkling2-gpu0`, port 8280)
and both own `slot{N}.bin` plus `slot{N}.bin.ckptring` ring sidecars. The
front-door router (`vitriol-router.service`, user unit, :8279) uses two
upstreams: `gpu1` (:8281, priority 0) and `gpu0` (:8280, priority 1), spreading
sessions 2+2. The single split server (`kintsugi-inkling2-split`, `-ts 12,13`,
4 × 184,320 all-VRAM KV, GPU0 cap `0.65,1.0`) is kept as an offline fallback
with its config/router/affinity backups under `/scratch/*.split-*`.

```

vitriol-server.service          vitriol-autosave.service
  Restart=always (5 s)            Restart=always (10 s)
  Wants= ──────────────────────▶ started with server
  ◀────────────────────────────── PartOf= stopped with server
```

- `ExecStartPre` runs `scripts/vitriol stop` (kills stale processes; skipped
  from systemctl path when invoked *by* the unit via `INVOCATION_ID` guard).
- `vitriol stop` outside the unit goes through `systemctl --user stop` —
  sticky, `Restart=always` does not resurrect explicit stops.
- The sidecar (`lull_slot_persist.py`) polls every 5 s and owns everything
  below.

## Failure-mode → response

| # | failure | detection | response | bound |
|---|---|---|---|---|
| 1 | server exits (OOM kill, crash) | PID disappears | systemd restarts; sidecar detects generation change, replays `slot{N}.bin` | ~40 s |
| 2 | server hangs (health-deaf, same PID) | `/health` fails ×12 consecutive polls | sidecar forces `systemctl --user restart` | ~90 s |
| 3 | host memory exhaustion building | `MemAvailable` < `VITRIOL_PROACTIVE_MB` for N polls | **proactive bounce**: pre-bounce checkpoint save + clean restart, then cooldown | ~2 min detect, no data loss |
| 4 | swap-thrash stall in progress | `/slots` listing slow/times out | save tick aborted (`SERVER SLOW`), never pile writes onto a struggling server | immediate |
| 5 | operator wants it down | `vitriol stop` | systemctl-based sticky stop of both units | stays down |

## Checkpoint integrity rules

1. **Churn guard** — skip a tick entirely when
   `llamacpp:{prompt,predicted}_tokens_total` are unchanged since the last
   successful pass. A 48k-token slot checkpoints at ~1 GiB; rewriting it
   while nothing happened was measured as swap-thrash fuel.
2. **Clobber guard** — saves stage through `slot{N}.tmp.bin`; an empty result
   (`n_saved == 0`) never replaces an existing checkpoint > 10 MiB.
   Rationale: `--cache-idle-slots` clears occupied slots into host RAM,
   making them *look* empty. Observed loss: 1.26 GB checkpoint overwritten
   by a 1 KiB stub (2026-08-26 07:00), leaving nothing to restore after the
   next crash.
3. **Never delete on refusal** — an HTTPError from the save endpoint keeps
   any existing file: stale-but-warm beats gone.
4. **Restore replay** — on every new server instance, before serving traffic:
   `POST /slots/{id}?action=restore`. Warm GDN state ≈ 150 MiB base + KV;
   replay of a 63k-token slot takes ~5 s.

## OOM economics (why the shield works backwards)

- systemd `--user` has no `CAP_SYS_RESOURCE`: negative `OOMScoreAdjust` is
  silently clamped. You cannot protect the server directly.
- Same-uid processes *can raise* each other's `oom_score_adj` (ptrace-mode
  write). Therefore the shield raises big non-essential consumers
  (browsers, opencode) to +300 so the kernel's oom-killer eats them first.
- Protected names: `llama-server`, `hermes`, `lull_slot_persist`,
  `vitriol-tui`, `systemd`, `python3`; extendable via
  `VITRIOL_OOM_PROTECT_EXTRA="name1,name2"`.

## Knobs (all env, all optional)

| variable | default | meaning |
|---|---|---|
| `VITRIOL_PORT` | 8279 | server port |
| `VITRIOL_AUTOSAVE_SECS` | 300 | autosave interval |
| `VITRIOL_SLOT_SAVE_DIR` | `~/.vitriol/checkpoints` | checkpoint dir |
| `VITRIOL_HANG_STRIKES` | 12 | health-deaf polls before forced restart (0 = off) |
| `VITRIOL_PROACTIVE_MB` | 250 | MemAvailable floor for proactive bounce (0 = off) |
| `VITRIOL_PROACTIVE_TICKS` | 24 | sustained-low polls before bounce (~2 min) |
| `VITRIOL_BOUNCE_COOLDOWN_SECS` | 600 | min seconds between bounces |
| `VITRIOL_OOM_SHIELD_ADJ` | 300 | oom_score_adj applied to shielded consumers (0 = off) |
| `VITRIOL_OOM_SHIELD_MB` | 300 | min RSS MiB to be considered a shield target |
| `VITRIOL_OOM_PROTECT_EXTRA` | — | comma-separated extra protected process names |

Server-side memory knobs that matter here:

- `--cache-ram N` — DRAM prompt-cache cap in MiB. **Default entitlement is
  8192 MiB**, which on a shared 16 GiB host fills zram and wedges the box.
  Production profiles pin `1024`.
- Never pass `--ctx-checkpoints 0` (heap corruption) or `--cache-ram 0`
  (no readiness).

## Daily-driver commands

```bash
trismegistus            # fish function: ontic profile → restart → wait → hermes
vitriol stop            # sticky stop (no auto-restart)
vitriol service start   # start the system-managed engine
journalctl --system -u vitriol-autosave.service -f  # watch the watchdogs
```

## Terminal dashboard

Run `vitriol tui` for a btop-style operational view of the whole local stack.
The Dashboard uses one visual encoding per fact instead of prose cards:

- **Status header / shared context**: engine/slot counts, active prefill/decode
  slots, pooled prefill+decode t/s, router health and warning count; profile,
  model and alias shown once; compact router line with per-upstream status
  pips and reserved sessions; latest route when relevant; factual warnings
  (engine/router down, SM-cap not applied, profile mismatch, free VRAM <1 GiB)
  appear only when present.
- **All gauges are single-row vertical time-series braille rasters**: standard
  8-dot Unicode braille cells (2 time samples wide × 4 vertical dot levels per
  terminal row; every graph is exactly one terminal row). Zero/idle samples
  leave bottom baseline dots (`⣀`) faint instead of vanishing. Filled cells
  use theme `BrailleRamp` gradients continuously by normalized intensity
  (`RasterCell.level`): active graphs use the full ramp, with the Activity
  ramp running vivid green `→` cyan (no near-background dark-teal low stop);
  inactive/muted phases use the same ramp dimmed 20% toward the background,
  preserving hue/intensity instead of falling back to flat gray. No block
  sparklines (`▁▂▃▄▅▆▇█`) or left-to-right gauge fills remain.
- **Separate persistent prefill/decode histories**: phase-mixed series are
  gone; each engine keeps independent `prefill_tps` and `decode_tps`, and each
  slot keeps independent `prefill_tps`, `decode_tps`, `prefill_pct`,
  `context_pct` (120 samples / ~4 min at 2 s polls; idle pushes 0 for rates
  and keeps context while the inactive trace stays dimmed-ramp coloured).
  Slot histories reset when a new task acquires that physical slot
  (a concrete `id_task` change while processing), so old task traces never
  bleed into the new signal; a transient missing `id_task` preserves the last
  known task and never wipes history. Engine histories continue across slot
  tasks. Engine/focus prefill/decode graphs use shared per-engine sticky
  rounded fixed ceilings derived from tracked peaks (`nice_ceiling`, e.g.
  336→400, 545→600, 40→50, 15→20) so they do not rescale when window peaks
  change; peaks reset only on engine PID/identity change. At terminal width
  ≥110 the focus pane appends a muted `scale pre N t/s · dec M t/s` note
  exposing those ceilings.
- **Engine/slot table**: one header per router upstream with port, health,
  physical GPU, cap, compact `Done` totals (`new/cache/gen`, cache hit, TTFT),
  followed by one persistent single-row engine graph line (`▲ pre` and `▼ dec`
  braille rasters side by side). Slot rows are sorted ascending by `slot.id`
  and use a fixed column layout across idle/prefill/decode, so the braille
  raster never shifts sideways: slot marker/id, fixed phase+rate block
  (`○ idle —` when idle), a **single context-fill history raster** at fixed
  0..1 using the `Capacity` ramp, fixed `ctx NN%` label, count column
  (idle `filled/window`, prefill `processed/total`, decode `n gen`), and task
  column. Prefill progress stays visible in the count and focus pane. Freed
  graph height goes to focus detail lines and the GPU section; there is no
  blank continuation row.
- **Focus pane**: single-row persistent per-slot `▲ pre`, `▼ dec` and `ctx`
  braille rasters (inactive phases dimmed ramp; rate graphs share the
  engine's sticky ceilings, `ctx` fixed 0..1) plus exact raw facts —
  phase/rate/task, full prompt count (processed new + cached), completed
  prompt/generated totals, cache hit, TTFT, draft acceptance when reported,
  PID/physical GPU/VRAM placement, cap, restore and KV I/O, last completed
  request. On wide layouts (≥110 cols) an engine header also shows a compact
  `KV save|restore sN Nms` badge when a checkpoint operation was observed.
  Per-engine sidecar units are discovered from `/proc/<engine_pid>/cgroup`
  (`vitriol-server-gpu0.service` → `vitriol-autosave-gpu0.service`, fallback
  `vitriol-autosave.service`), so each engine's checkpoint I/O/restore lines
  come from its own autosave journal while the Logs tab aggregate and
  `vitriol-tui --dump` remain unchanged.
- **GPU/host strip**: every GPU metric (VRAM/Util/Temp/Power/Clocks) is a
  1-row vertical braille time-series raster with exact value, plus host
  MemAvailable raster, PCIe/split/process lines. On short terminals the GPU
  section collapses to compact lines that still carry braille rasters for all
  gauges (one/two lines per GPU) so engine rows, active tokens, warnings and
  focus remain visible.
- **Section rules**: one-row dim `─` rules with gold-muted titles separate
  `ENGINES`, `FOCUS <upstream> · s<slot>`, and `GPU / HOST`; the FOCUS title
  replaces the old inline prefix so exact details use the full width.
- **Navigation**: `↑`/`↓` (or `k`/`j`) select the focused engine/slot row;
  `l` toggles the log sidebar (its Up/Down scroll is unchanged); `c` opens
  Caduceus; `a` actions/profiles; `Tab` switches to Logs; `r` refresh; `T`
  cycles theme. Layouts are exercised at 132, 100 and 80 columns; long model
  names or IDs clip/compact rather than pushing critical values off-screen.

**Data semantics unchanged**: `Now` values come live from each engine's
`/slots` and live `/metrics` gauges; `Done` totals come from that engine's
cumulative `/metrics` counters (flushed at prompt/task boundaries). Pool
prefill/decode t/s is summed across per-engine values, never read from the
router's flattened `/metrics`. `vitriol-tui --dump` remains the exhaustive
plain-text one-poll view (all raw counts, details, warnings and fallbacks) for
logs/scripts; the visual Dashboard intentionally abbreviates counts (`137.7k`,
`3.21M`) and keeps exact raw numbers in Focus/`--dump`.

**Endpoint discovery**: unless `VITRIOL_GEN_PORT` is set, the TUI reads
`VITRIOL_ROUTER_URL` (default `http://127.0.0.1:8279`) `/router/status` and
polls each upstream directly in parallel. A missing/404 router falls back to
the active profile's `server.port` and labels the engine `direct` with a
warning. The single-upstream split fallback renders one engine with all four
slot rows.

**Logs**: engine output is per-engine (`[gpu1] …`, `[gpu0] …`), discovered from
`/proc/<pid>/fd/1` rather than a hard-coded path. Slots and Events use
composite keys (`gpu1:0`, `gpu0:0`) so local slot 0 on each card never collides.

Press `a` on Dashboard to switch profiles or manage the system service.
Switching profiles saves the selection. Use Restart to apply it to a running
engine. Service actions use the same permissions as `vitriol service`.

Press `l` on Dashboard to toggle its log sidebar. It docks to the right on
wide terminals and overlays the right side on narrow ones. The full Logs tab
shares its selection, filter, and pause state.

Press `c` or click **Caduceus** on Dashboard to see the router’s latest
requested model, fallback routes, active cooldowns, and the full cached
Caduceus catalog. Use `/` to search model IDs and `r` in the pane to refresh
the catalog from the gateway. **Eligible** marks routes the router can
try for the latest request. **Catalog** marks other advertised models.
Select a route with Up or Down, then press `l` for its router events or
`u` to clear its active cooldown. The router is checked separately from
the engine on loopback port 20129, or the port set in `CADUCEUS_ROUTER_PORT`.

Use `1` for Engine, `2` for Service, `3` for Autosave, `4` for slot-tagged
engine output, `5` for slot transitions observed by the TUI, and `6` for
Caduceus router events. In Slots or
Events, use `[` and `]` to cycle between all slots and a particular slot.
Lines without an engine slot ID are available in Engine. Use Space to pause,
`/` to filter, and `v` to toggle detail. The saved theme can be cycled with
`T`. To preview Aether, run `VITRIOL_TUI_THEME=aether vitriol tui`.

Use [the configuration reference](CONFIG_REFERENCE.md) for profile editing.
Placement sweeps remain available through [the sweep CLI](../libvitriol/sweep_controller.py).

## Verification and hardening gates

- **Fast local verifier:** `scripts/verify-fast.sh` runs shell syntax, Python
  compile/unit tests (`test_vitriol_router.py`, `test_split_plan.py`,
  `test_router_contract.py`, `test_sidecar_state.py`), the static runtime-knob
  check, `vitriol-tui` fmt/tests + warning-baseline check
  (`scripts/check-tui-warnings.py` vs `scripts/tui-warning-baseline.json`), and
  the CPU-only engine build + selected ctest subset
  (`scripts/verify-engine-cpu.sh`). Safe while production is serving.
- **Router preferred/overflow + KV port:** router keeps each session's
  preferred `(upstream, slot)` across busy-card/down overflow via additive
  `__placements__` state, leases in-flight slots, and (with `kv_port = true`
  plus per-upstream `slot_save_dir`) opportunistically saves/copies/restores
  slot KV + `.ckptring` across matching `/runtime` schema-1 cards before
  proxying; failures fall back to normal fresh routing. Decisions expose
  `overflow`, `preferred`, `kv_port`; status/metrics include placements, leases
  and `vitriol_router_kv_ports_total`.
- **Preservation runbook:** `.opencode/plans/2026-12-25-2240-preservation-archive-runbook.md`
  documents read-only inventory, timestamped pre-restart backups with SHA256
  manifests, and date-gated (R5 after 2026-12-27 15:12 CET) copy-only archival;
  nothing is deleted and originals remain in place.
- **CI:** `.github/workflows/ci.yml` now includes `engine-cpu` (same CPU build
  and selected tests), `engine-sanitize` (ASAN+UBSAN subset), Python router/
  split/contract/state unittests, and the static knob consistency check. GPU
  tests stay local because GitHub runners have no CUDA.
- **GPU scratch gate:** `scripts/verify-gpu.sh [--quick]` runs the existing
  scratch gates serially (`test-per-card-dual.sh`, `test-pure-append.sh`,
  `test-banded-multiseq.sh`, `test-split-restore.sh`, `test-kvtier-smoke.sh`)
  with scratch ports/dirs only. It refuses to run while production engines hold
  the cards; run in an idle window. Results/logs land in
  `/scratch/vitriol-gates/<timestamp>.json|.log` (or `VITRIOL_GATE_RESULT_DIR`).
  `test-pure-append.sh` now also asserts `prompt_cache_pure_append_total >= 2`
  and `prompt_cache_full_reset_total == 0`.
- **Restart/upgrade drill (idle window):** after engine/router restart verify
  router affinity persisted (same `(upstream, slot)` per reserved session),
  sidecar restored slots, no `forcing full prompt re-processing` on a continued
  session, and fallback counters unchanged (`prompt_cache_full_reset_total`
  does not increase). `/runtime` schema 1 exposes the effective runtime knobs,
  model basename/topology, SM-cap checks, validation checks, and pipeline
  decision/reason for post-restart inspection.
- **Runtime contract:** `GET /runtime` is additive; existing `/props`, `/slots`,
  `/metrics` fields are unchanged. Critical runtime knobs are parsed in
  `engine/include/vitriol-runtime.h`; router affinity files carry
  `"__schema__": 1` and sidecar identity files `"schema": 1` with legacy
  plain-map/bare-object readers retained.

### Local Caduceus decision model

`scripts/serve-caduceus-decision.sh` starts a small local chat endpoint on
GPU0 at `127.0.0.1:18435`. It defaults to the Qwen2.5-0.5B GGUF in
`~/Models`. The launcher accepts `VITRIOL_DECISION_GGUF`,
`VITRIOL_DECISION_GPU`, `VITRIOL_DECISION_PORT`, and
`VITRIOL_DECISION_MODEL` overrides.

An isolated Caduceus router can opt in with
`CADUCEUS_ROUTER_DECISION=1` and `CADUCEUS_ROUTER_DECISION_BACKEND=local`.
The local port and model alias can be set with
`CADUCEUS_ROUTER_DECISION_LOCAL_PORT` and `CADUCEUS_ROUTER_DECISION_MODEL`.
A local decision sees only the request size estimate and fallback metadata.
It can reorder two or more fallback candidates. The requested lane retains
its priority. An invalid or unavailable decision leaves the order intact.

`vitriol caduceus router --status` and the router's `/health` report the
running backend and the latest completed decision. Caduceus logs show the
proposal, whether it changed the fallback order, and the lane that served
the request. Local choices carry no probability score. Use the
deterministic order for the two small models tested on this workstation.

## Pymander semantic recall stack (2026-08-26)

Cross-domain semantic lookup over the curated doctrine, built as
augmentation — every layer degrades to silence, never to caller errors.

```
docs/pymander/*.md (canonical)  ──pymander_sync.py──▶  mongod :27018
        ▲                                               │ vectors
        │ markdown stays source of truth                ▼
copula.ts ◀──/search (local cosine, bge-small) ── vitriol_rag.py :8282
```

| unit | standing RAM | caps |
|---|---|---|
| `mongod-vitriol.service` | ~200 MiB | cache 0.25G, `MemoryMax=300M`, port **27018** + private socket dir |
| `vitriol-rag.service` | ~195 MiB | fastembed bge-small int8 lazy-loaded, `MemoryMax=400M` |

Degradation ladder (all verified live):
- mongo down, warm cache → serves stale, retries in 30 s
- mongo down, cold cache → empty results; ascensus proceeds without context
- rag service down → copula.ts primary path unchanged (Hermetis domain search)

Ops notes:
- A *system* mongod (`mongodb:mongodb`, port 27017) exists on this host,
  enabled+failed — it died unnoticed 2026-08-25 night. Recommended cleanup:
  `sudo systemctl disable --now mongod`. Our instance deliberately uses
  27018 so the two never contend.
- Sync: `~/.vitriol/venvs/rag/bin/python scripts/pymander_sync.py`
  (`--dry-run`, `--full`). Hash-gated: only changed nodes re-embed.
  Or `POST /sync` on :8282.

## Known anomaly (watch-list)

One episode (2026-08-26 ~07:43) of the server task queue jamming:
`/metrics` and `/health` instant, `/slots` and admin tasks timing out;
resolved by server restart, not yet reproduced. If it recurs: capture
llama-server logs *before* restarting.
