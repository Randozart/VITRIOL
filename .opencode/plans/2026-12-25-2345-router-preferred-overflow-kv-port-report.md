# Report — Router preferred/overflow placement + opportunistic KV-cache port

Date: 2026-12-25 23:45 CET.
Plan: `.opencode/plans/2026-12-25-2330-router-preferred-overflow-kv-port-plan.md`
(DONE).
Follow-up to `.opencode/plans/2026-12-25-2315-router-affinity-spill-report.md`.

## Result

- **Preferred affinity no longer overwritten by overflow/failover**: a session
  keeps its preferred `(upstream, slot)`; active overflow placement is tracked
  separately (`placements`) and persisted additively as `"__placements__"` in
  the schema-1 affinity JSON. Sessions return to preferred when it has
  capacity; overflow slots are reused while preferred is unavailable.
- **Slot leases + ownership**: in-flight slots are leased so concurrent
  requests cannot pick or restore the same slot; `slot_owner` tracks which
  session owns a slot holding warm KV; leases always released on proxy finish
  or exception.
- **Persistence fixed**: removed the 1-second affinity-save debounce that lost
  rapid updates; affinity + placements are written atomically on every route.
  Legacy bare mappings and unknown schema handling preserved.
- **Opportunistic KV port**: with `kv_port = true` + per-upstream
  `slot_save_dir`, router live-checks source/target slots idle, verifies
  matching `/runtime` schema-1 identity, calls engine slot `save`, atomically
  copies bounded `router-xfer-<src>-sN-to-<dst>-sM.bin` (+ `.ckptring` sidecar
  when present) between card dirs, calls target slot `restore`, then proxies
  with target `id_slot`. Any failure/timeout/busy/identity/size mismatch falls
  back to normal fresh routing without failing the request.
- **Live rollout**: backed up config/state/script; enabled `kv_port` + card
  `slot_save_dir` in `~/.vitriol/router.toml`; restarted router user unit and
  verified active state, placements, leases, new metrics/decision fields.
- **Decode starvation context**: one decode token per 256-token prefill chunk
  is an engine per-seq/fair-share scheduling issue (documented in plan, engine
  follow-up); router preferred placement keeps sessions on separate cards when
  possible, avoiding same-card prefill/decode contention.

## Commits

- `3294de2` router: preferred/overflow placements, slot leases, opportunistic KV port
- final docs/report/plan commit below

## Implementation details

- `scripts/vitriol-router.py`
  - Config: `UpstreamConfig.slot_save_dir`; `RouterConfig.kv_port` (default
    false), `kv_port_timeout_ms` (5000), `kv_port_max_bytes` (4 GiB).
  - `Decision` additive fields `overflow`, `preferred`, `kv_port`;
    `choose_route` optional `placements` and preferred/overflow/down-failover/
    return/queue logic; existing tests/four-field assertions still pass.
  - `RouterState`: `placements`, `leases`/`SlotLease`, `slot_owner`,
    `kv_ports` counters; `_load_affinity` handles legacy + `__placements__`;
    `_save_affinity` writes every mutation atomically; `_leased_views_locked`
    marks leased slots processing; `route_completion` returns
    `(up, slot, decision, lease_token, source_lease_token, kv_source)`;
    `record_decision` records `overflow`, `preferred`, `kv_port`; `status`
    reports placements/leases/kv_ports; `/metrics` adds
    `vitriol_router_kv_ports_total{result=ok|skip|fallback}` and
    `vitriol_router_placements`.
  - `try_kv_port`: checks runtime identity (`model.file/desc/size_bytes/
    n_params`, `cache_type_k/v`, `flash_attn`, `slot_window`), live slot
    idleness/empty state, bounded transfer filename, save → atomic copy →
    sidecar copy/removal of stale transfer sidecar → restore, short timeouts,
    disk-space/max-bytes guards, guaranteed source-lease release, fallback
    logging/counters; generated transfer files only (no reference/user state
    touched).
  - `_completion` runs KV port for non-explicit routes when `cache_prompt`
    isn't explicitly false, records decision with `kv_port` status, proxies,
    and releases target/source leases in `finally`.
- `scripts/test_vitriol_router.py`: FakeEngine/Handler extended with `/runtime`,
  `/slots/{id}?action=save|restore`, per-engine temp save dirs, ring/save/
  restore failure injection. Added pure preferred/overflow/reuse/return/down
  tests, RouterState overflow/lease/rapid-persist/placement roundtrip tests,
  HTTP successful KV-port (gpu0→gpu1 on return + `.ckptring`), restore-failure
  fallback, identity-mismatch skip tests. Router suite **49 tests**, all
  Python suites **54 tests** pass.
- Docs: `docs/vitriol-router.md`, `docs/CONFIG_REFERENCE.md`,
  `docs/OPERATIONS.md`, `scripts/router.toml.example`.

## Live rollout

- Backup: `/scratch/vitriol-preserve-20261225-232712-kvport`
  (`router.toml`, `router-affinity.json`, `vitriol-router.py`, `router.log`,
  before status, `SHA256SUMS`).
- Updated `~/.vitriol/router.toml`: `kv_port = true`,
  `kv_port_timeout_ms = 5000`, `kv_port_max_bytes = 4294967296`,
  `slot_save_dir = /scratch/kvtier-inkling2` (gpu1),
  `/scratch/kvtier-inkling2-gpu0` (gpu0).
- Restarted `vitriol-router.service` user unit → active; loaded 5
  affinity/placement sessions; new log line confirms startup.
- Verified live:
  - `/router/status`: both upstreams up, sessions 5,
    `placements: 2`, `leases: 2`, `counters.kv_ports` present; recent decision
    includes `overflow`, `preferred`/`kv_port`;
  - `/metrics`: `vitriol_router_kv_ports_total{result="ok|skip|fallback"}` and
    `vitriol_router_placements` present;
  - affinity file now `{"__schema__":1, ..., "__placements__": {pckA:
    ["gpu0",0,...], pckB: ["gpu1",0,...]}}` — one session per card restored
    to preferred placement.
- No engine restart/code change; no reference checkpoints or backups touched.
- Live real KV-port success depends on a natural overflow/return move; the
  save/copy/restore protocol and fallbacks are covered by fake-engine HTTP
  tests. If any issue appears live, set `kv_port = false` in router.toml and
  restart router (backup retained).

## Verification

- `python3 -m unittest` all: **54 tests OK** (router 49 + contract/sidecar/
  split 5).
- `scripts/verify-fast.sh --no-engine`: **PASS** (shell, Python compile/unit,
  static knob check, TUI 119 tests + fmt, TUI 0 warnings).
- Router service active; config valid; no engine changes.

## Notes

- Transfer filenames fixed per `(src upstream/slot, dst upstream/slot)` so
  bounded (at most 8 files) and overwritten per migration; source slot state
  remains intact (save does not destroy source).
- `kv_port` default remains false in example; live explicitly enabled after
  backup and tests.
- Decode ~1 t/s under same-card concurrent prefill remains engine scheduling
  backlog (`2026-12-25-2230-engine-hardening-master-plan.md`); preferred card
  placement reduces exposure.
