# Report — Smart TUI situation console (per-engine tokens, router, warnings)

Date: 2026-12-25 19:12 CET.
Plan: `.opencode/plans/2026-12-25-1900-smart-tui-situation-plan.md` (DONE).
Research: `.opencode/plans/2026-12-25-1850-per-engine-token-visibility-research.md`.

## Result

`vitriol-tui` is now a router-aware, multi-engine situation console. The
Dashboard shows a Situation summary, factual warnings, VITRIOL router
health/reserved-session strip and latest route, one card per engine (GPU
identity, model/profile, topology/cap, every slot with live prefill/decode
tokens and rates, `Now` live counts, `Done` completed-since-start counters,
and per-engine TTFT/cache/restore/KV details), per-GPU hardware bars with
free VRAM, and host `MemAvailable`. Engine logs are attributed per engine
via `/proc/<pid>/fd/1`, slot keys are composite (`gpu1:0`, `gpu0:0`), and
`vitriol-tui --dump` renders the same situation as plain text for scripting.

## Commits

- `2567579` tui: router-aware multi-engine telemetry foundation + router reserved counts
- `ddae63c` tui: smart multi-engine situation dashboard + dump mode
- `63f22a4` tui: per-engine log attribution and composite slot/log display
- `68b3346` tui: parallel engine polling + decimal GPU temperature parsing
- final docs/report/plan commit below

## What changed

### Router (`scripts/vitriol-router.py`)
- `/router/status` upstream entries now include `reserved` — unexpired
  `session_ttl_s` affinity sessions assigned to each upstream (same accounting
  as active spread). Routing, affinity persistence and `/metrics` aggregation
  semantics are unchanged.
- Router test suite 37 tests pass; live router restarted 19:10 CET to load the
  additive field. Affinity state persisted (5 sessions); `/router/status`
  reported `gpu1` and `gpu0` ready with `reserved = 1` each. Process-lifetime
  routed/spills/failovers counters reset on restart as expected.

### TUI data layer (`vitriol-tui/src/{config.rs,router.rs,model.rs,poller.rs}`)
- New `router.rs`: pure `/router/status` parser (upstreams, URLs, priority,
  up/last-ok, reserved, sessions, routed counters, latest decision; tolerates
  older partial payloads). Tests cover two upstreams, partial payload, non-router
  payload rejection.
- `Snapshot` now owns `engines: Vec<EngineSnapshot>`, `router:
  Option<RouterSnapshot>`, `host: HostSnapshot`; the single `gen` compatibility
  field was removed in Stage 2.
- Endpoint precedence: explicit `VITRIOL_GEN_PORT` forces direct single-engine
  mode; otherwise `VITRIOL_ROUTER_URL` (default `http://127.0.0.1:8279`)
  `/router/status` discovers upstreams and the TUI polls each upstream's
  `/health`, `/v1/models`, `/props`, `/slots`, `/metrics` directly. Router
  down/404 falls back to the active profile's `server.port` as `direct` with a
  warning. One-upstream split topology yields one engine with four slots.
- Per-engine polling runs in parallel scoped threads (one hung engine does not
  delay the other's card); each request keeps the existing 3 s timeout.
- Per-engine `EngineRuntime` keeps independent log tail, decode-beat offset and
  identity state. The log path is discovered from `/proc/<pid>/fd/1` (no
  hard-coded GPU0 path); completed requests, decode parsing and perf lines are
  attributed to that engine only. `/logs`/slot history use composite keys and
  `[upstream]` prefixes.
- Host memory parsed from `/proc/meminfo` (MemAvailable / MemTotal).

### Situation model + Dashboard (`vitriol-tui/src/{situation.rs,ui.rs,app.rs,main.rs}`)
- Pure `situation` module:
  - `EngineNow`/`EngineDone`/`PoolNow` — `Now` from live `/slots` + live gauges,
    `Done` from per-engine `/metrics`; pool rates/totals sum per-engine values
    (never the router's flattened max).
  - quality/format helpers for slot lines, Now/Done/Detail lines, engine
    cards, router strip/last route, compact summary.
  - factual warnings only: router off/direct, upstream down, engine
    unreachable, requested SM-cap not applied, profile/model mismatch,
    engine process not visible on GPU, GPU free VRAM < 1024 MiB.
  - `dump_text` shared with `--dump`.
- UI:
  - Header + Caduceus line preserved; Situation line (compact below 110 cols),
    up to 2–3 warnings, router strip, latest route, host/free-VRAM line.
  - One engine card per upstream (side-by-side at >=96 cols, stacked below);
    title includes alias when distinct; content: profile + model, URL/health/
    physical GPU placement/cap, all slots with live tokens/rates, Now, Done,
    detail line on wide layout.
  - GPU hardware cards keep VRAM/util/temp/power/clocks/PCIe/processes, now
    with free VRAM appended and decimal `nvidia-smi` temperature/util parsing
    (`66.84` → `67C`; previously parsed as 0).
  - Multi-engine decode histories and slot transition state keyed by upstream.
- `vitriol-tui --dump`: one poll cycle, plain-text Situation + warnings +
  engine cards + router/last route + host/GPU lines, no ratatui init, exit 0
  even with degraded services.
- Tests: 91 passed (baseline 80; +11 new for router parser, host meminfo, URL
  ports, situation pool/warnings/cap, live dump, multi-engine cards/split
  fallback/warnings, per-engine log attribution/composite keys).

### Docs
- `docs/OPERATIONS.md` terminal dashboard section rewritten for the situation
  console, endpoint discovery/fallbacks, Now vs Done, `--dump`, per-engine logs
  and composite slot keys.
- `docs/vitriol-router.md` documents `/router/status` `reserved` and how the
  TUI uses status + direct per-engine polls.
- `docs/CONFIG_REFERENCE.md` live telemetry section documents the smart TUI,
  `VITRIOL_ROUTER_URL` / `VITRIOL_GEN_PORT`, per-engine token attribution and
  unchanged flattened router `/metrics`.

## Live verification (2026-12-25 19:08–19:12 CET)

Build: `cd vitriol-tui && cargo fmt && cargo build --release` →
`target/release/vitriol-tui` rebuilt; symlink
`~/.local/bin/vitriol-tui -> …/vitriol-tui/target/release/vitriol-tui` updated.

`./target/release/vitriol-tui --dump` against live per-card stack (representative
sample while both cards decoded; values cross-checked against direct
`/slots`/`/metrics`):

```
Situation  2/2 engines up · 2/4 slots active (0 prefill, 2 decode) · pool prefill 0 t/s · decode 31.5 t/s · router 2/2 up · 0 warnings
Engine gpu1 · http://127.0.0.1:8281 · ready · GPU1 · 10.36 GiB · uncapped
  Profile kintsugi-inkling2-mini · Model Kintsugi-Inkling-2-Mini-12G.gguf
  slot1 task 24402 · decode 835 gen · 17.8 t/s · 83% ctx
  Now    decode 835 gen · 17.8 t/s
  Done   137718 new + 3205320 cached prompt · 18741 generated · cache hit 96%
  Detail TTFT mean 14.68s · Restore slot 1 · 19 tok · 0.01s · KV I/O save s1 · 1360.8 MiB · 0.59s · Last task s1 · 23234 · 76 new · — cached
Engine gpu0 · http://127.0.0.1:8280 · ready · GPU0 · 10.38 GiB · cap 0.65 (18/28 SM)
  slot0 task 19540 · decode 201 gen · 13.7 t/s · 70% ctx
  Done   93703 new + 4324080 cached prompt · 17658 generated · cache hit 98%
  Detail TTFT mean 6.42s · Last task s0 · 18797 · 357 new · — cached
Router http://127.0.0.1:8279 · gpu1 ready 0.2s (0 reserved) · gpu0 ready 0.2s (0 reserved) · sessions 5 · spills 1 · failovers 0
```

(Reserved showed `0` before router restart because the live Python process was
still pre-change; after restart it showed `reserved = 1` on both upstreams.)

Cross-check immediately after: direct GPU1 `/slots` reported task 24402 decode
840 gen / 17.775 t/s and `/metrics` `prompt_tokens_total 137718`,
`cached 3,205,320`, `generated 18741`; GPU0 reported task 19540 decode 206 /
13.711 t/s and `93703` / `4,324,080` / `17658`. Pool decode = 17.775 + 13.711
= 31.486 ≈ `31.5 t/s` displayed. Router `/metrics` was not used for these
values.

Fallback checks:
- `VITRIOL_GEN_PORT=8281 ./target/release/vitriol-tui --dump` → 1/1 engines,
  `Engine direct`, warning `router mode off/unavailable · direct
  http://127.0.0.1:8281 only`.
- `VITRIOL_ROUTER_URL=http://127.0.0.1:9 ./target/release/vitriol-tui --dump`
  → same explicit direct fallback warning; no hang.
- After final GPU parser fix, dump GPU lines report live temps `67C` / `91C`
  and util 94–96%, free VRAM 1500/1652 MiB, host 24572 MiB available.

Per-engine log attribution: GPU0 card showed its own `Detail TTFT mean 6.42s ·
Last task s0 · 18797 · 357 new` from the GPU0 log path found via `/proc/.../fd/1`,
while GPU1 showed its own restore/KV I/O/last task; no cross-card copy.

Router restart: `systemctl --user restart vitriol-router.service` at 19:10;
user unit active; `/router/status` both upstreams up, sessions 5, `reserved=1`
each; engine services unaffected and healthy. Active in-flight router streams
(if any at that instant) were dropped by the process restart and will retry
from clients; affinity persisted.

## Residual / follow-ups

- **Running TUI process is still the pre-change binary**: pid 2280931 started
  18:41 on `/dev/pts/4`; the on-disk binary/symlink is rebuilt. Restart
  `vitriol tui` to see the new dashboard (the GRIND run did not close the
  operator's terminal process). `--dump` already verifies the rebuilt binary.
- Router `/metrics` remains flattened/unlabeled by design; per-upstream
  Prometheus labels are a separate follow-up. TUI does not depend on it for
  per-card values.
- Per-engine autosave sidecar journals / KV I/O: logs/journals remain
  attributed through the primary autosave unit; GPU0 shows its own log-derived
  last task/TTFT and leaves restore/KV I/O unavailable rather than copying
  GPU1's data. A follow-up can discover per-engine autosave units.
- Per-engine systemd unit status names are not separately displayed; upstream
  health/process placement covers readiness. GPUs currently show `temp 0C` only
  when the parser sees 0; live temps now display correctly.
- Several pre-existing dead-code warnings remain in TUI model fields (unused
  router counters/older parse fields); no build errors.
