# PLAN — Router preferred/overflow placement + opportunistic KV-cache porting

Date: 2026-12-25 23:30 CET. Mode: PLAN (Markdown only; no code changed).
Status: **DONE (2026-12-25 23:45 CET)** — report:
`.opencode/plans/2026-12-25-2345-router-preferred-overflow-kv-port-report.md`.
Commit: `3294de2` + final docs/report commit.
Follow-up to:
`.opencode/plans/2026-12-25-2315-router-affinity-spill-report.md` (busy-card
affinity spill; +41 router tests),
`.opencode/plans/2026-12-25-2300-engine-reload-report.md`.
Engine decode-priority scheduling is explicitly **out of scope** here (recorded
in `.opencode/plans/2026-12-25-2230-engine-hardening-master-plan.md`).

## 0. Goal / operator direction

- “it matches what I want, with the addition that we just port over the KV
  cache. The router should allow for max speed.”
- Fix the observed regression where both active sessions spilled onto GPU0 and
  stayed there (GPU1 idle): the router must preserve a session's **preferred**
  placement, use the other card only as **overflow**, return when preferred has
  capacity, and carry the session's KV state across cards so moves do not cost
  a full re-prefill.
- Preserve existing behavior: single-upstream passthrough, new-session 2+2
  spread, affinity preference, explicit `id_slot`, all-busy queue, streaming
  proxy, existing `/metrics` + `/metrics/per-upstream`, existing affinity state
  compatibility, no deletion of user/reference state.
- No engine code changes required: use existing engine slot APIs
  (`POST /slots/{id}?action=save|restore`, `.ckptring` sidecar) and
  `/runtime` schema-1 identity fields.

## 1. Findings

### 1.1 Why both sessions stuck on GPU0

- `route_completion()` overwrites `self.affinity[key] = (chosen.upstream,
  chosen.slot, now)` for every route. A temporary busy-card spill therefore
  becomes the new permanent affinity.
- When both sessions sent requests at `23:06:50` while GPU1 was busy, both
  spilled to GPU0 slots 0/1. When GPU1 freed, affinity pinned both to GPU0;
  no promotion/return rule exists.
- The same overwrite happened during the sequential engine reload when GPU0
  was briefly down (`free-fast` to GPU1 became permanent affinity).
- `_save_affinity()` has a 1-second debounce and skips the second write when
  two routes occur in the same second; the on-disk `router-affinity.json`
  lagged the in-memory map (`pck:01a27366…` stayed `gpu1:0` while router routed
  it `gpu0:1`). Next request/restart can lose placement truth.
- Router `ThreadingHTTPServer` has no in-flight slot leases. Probe data can be
  stale (`probe_ms=500`), so two concurrent requests can choose the same
  “free” slot; this is also unsafe for a save/restore migration.
- No slot-ownership tracking: a new session can be assigned a slot holding a
  warm session's KV state; migration must verify the source state still belongs
  to the session.

### 1.2 Engine slot save/restore capabilities/constraints

- `POST /slots/{id}?action=save {"filename": "..."}` calls
  `llama_state_seq_save_file()` into `params.slot_save_path + filename` and
  writes `<filepath>.ckptring` sidecar (`save_checkpoint_ring`). Response JSON
  includes `n_tokens`, `n_bytes`, `t_ms`.
- `POST /slots/{id}?action=restore {"filename": "..."}` loads state, validates
  restored tokens, sets `prompt_restored=true`, and loads the `.ckptring`
  sidecar via `load_checkpoint_ring`; response includes restored counts/timing.
  On validation failure, slot prompt is cleared and HTTP error returned.
- `fs_validate_filename(filename)` requires a basename (no `/` or `\`), max 255
  bytes, rejects control/illegal chars (`:*?"<>|`); use safe
  `[A-Za-z0-9._-]` transfer names.
- Slot actions **defer while the slot is processing** (`queue_tasks.defer`);
  calling save/restore on a busy slot blocks the HTTP request until idle and
  can act on a later state. Migration must pre-check live slot state, lease
  slots, use short timeouts, and fall back without blocking the client.
- Live save dirs differ per card:
  - gpu1: `/scratch/kvtier-inkling2`
  - gpu0: `/scratch/kvtier-inkling2-gpu0`
  Router needs configured `slot_save_dir` per upstream to copy transfer files.
  Both cards run the same model/KV layout (`q4_0/q4_0`, FA on, 24 layers/48
  visits, slot 184320, `/runtime` schema 1) so slot state is portable.
- `/runtime` schema 1 exposes identity fields for compatibility checks:
  `model.file`, `model.desc`, `model.size_bytes`, `runtime.cache_type_k/v`,
  `runtime.flash_attn`, `runtime.slot_window`, `runtime.n_ctx`.
- Save/restore examples measured live earlier: save ~700 MiB/0.53 s, restore
  ~1.2 GiB/0.79 s — far cheaper than re-prefilling 50k+ tokens (~minutes).

### 1.3 Decode 1 t/s under concurrent prefill (context; engine scope)

- `server-context.cpp` fair-share caps each slot's per-iteration prefill to
  `n_ubatch=256`; a decode slot adds 1 token to the same batch.
- Inkling2 requires `per_seq_ubatch` (`per_seq=True` in
  `llama-memory-hybrid*.cpp` / `split_equal`) due banded attention, so the
  decode and prefill are separate ubatches processed serially inside one
  synchronous `llama_decode` call: roughly one decode token per 256-token
  prefill chunk → ~prefill_tps/256 ≈ 1 t/s at 200–330 t/s prefill. GPU0's 0.65
  SM cap worsens the prefill chunk time.
- Router placement mitigates this by keeping sessions on separate cards when
  possible (preferred-return); engine decode-priority scheduling is a separate
  engine follow-up, not part of this router plan.

## 2. Design

### 2.1 Data model: preferred vs active placement

Keep `affinity` as the session's **preferred** `(upstream, slot, last_used)`
(persisted schema 1, unchanged shape). Add:

- `RouterState.placements: dict[str, tuple[str, int, float]]` for the
  **active/overflow** placement used for the most recent request when it differs
  from preferred (or always mirrors preferred for clarity).
- Persist additively inside the schema-1 JSON as
  `"__placements__": {"<session>": ["<upstream>", slot, last_used], ...}`.
  Old router loaders already skip unknown keys whose value is not a 3-list;
  new loader explicitly skips `__schema__`/`__placements__` when parsing
  sessions and reads placements if present. Unknown schema versions still
  rejected; legacy bare mappings still readable.
- `RouterState.leases: dict[tuple[str,int], Lease]` in-memory only
  (`session`, `request_id`, `expires_at`) protecting in-flight slots and
  migration/restore operations; released in `finally` after proxy completion.
- `slot_owner: dict[tuple[str,int], str]` in-memory mapping slot → session key;
  updated on route; expired/evicted sessions release ownership. Used to ensure
  KV source state still belongs to the migrating session; new-session slot
  selection prefers unowned/oldest-owned slots (existing `n_prompt_tokens`
  heuristic retained as tie-break).
- Eviction (`_evict_sessions_locked`) removes affinity + placement + slot_owner
  entries together; TTL cleanup applies to both maps.

### 2.2 Pure routing policy (`choose_route`)

Extend `Decision` with default-valued additive fields so existing tests/callers
keep working:

```python
@dataclass
class Decision:
    upstream: str
    slot: int
    reason: str  # affinity | free-fast | spill | queue | explicit
    affinity: bool
    overflow: bool = False          # temporary overflow/failover, not preferred
    preferred: Optional[tuple[str,int]] = None  # preserved preferred slot
```

`choose_route` optional `placements` parameter (default `None`); behavior:

1. **Explicit `id_slot`**: unchanged.
2. **Preferred affinity**:
   - healthy, within TTL, slot exists, and (not fully busy OR no other upstream
     has a free slot) → return preferred `reason="affinity", overflow=False`.
   - Busy pinned slot with another slot same upstream free keeps existing
     affinity behavior (guard old test `test_busy_slot_keeps_affinity`).
3. **Preferred fully busy + another upstream free**:
   - choose overflow target:
     - reuse `placements[session]` if present, on a healthy upstream with a
       free slot (cache reuse), else use existing eligible spread/spill sorting
       (reserved count, priority, name) and cheapest-eviction slot.
   - return `overflow=True`, `preferred=(name,slot)`, `affinity=False`,
     reason `spill` (when target priority ≥1) or `free-fast` (priority 0).
   - **do not overwrite preferred**; active placement recorded by state.
4. **Preferred down (restart/failover)**:
   - select healthy target using existing eligible rules; return `overflow=True`
     and preserved `preferred=(old_upstream, old_slot)` if it was within TTL;
     reason remains `spill`/`free-fast` (existing `test_down_upstream_reassigns`
     still sees `gpu0` `spill`). State keeps preferred so session returns after
     the preferred card recovers and can KV-port back.
5. **All upstreams busy**: keep preferred pinned queue (`affinity=True`) as
   today; if preferred down, keep existing queue-on-healthy fallback.
6. **New session** (no preferred): existing 2+2 spread by upstream reserved
   count/priority/name; selected slot becomes preferred + placement. Preserves
   `test_new_sessions_spread_across_cards_round_robin` and 2+2 large-session
   tests. ("Max speed": one session per card when two sessions exist; GPU1
   uncapped when free; overflow only when preferred is full.)
7. Return-to-preferred: on a later request when preferred slot/upstream is
   healthy and not fully busy, affinity returns preferred (with `overflow=False`);
   state sees previous `placements[session] != preferred` and attempts KV port
   from previous placement slot to preferred slot before proxying.

### 2.3 RouterState routing, leases, persistence

- `route_completion` under lock:
  - Build views from probe slots, **mark leased slots as `is_processing=True`**
    so concurrent requests cannot pick the same slot.
  - If a session has preferred and an active overflow placement, pass both
    placement map to `choose_route`; compute `kv_source = placements.get(key)`
    when target differs from previous placement.
  - Acquire a lease on chosen `(upstream, slot)` with unique token; update
    `placements[key] = (chosen.upstream, chosen.slot, now)`; update
    `slot_owner`.
  - If chosen is overflow (`Decision.overflow`), do **not** change
    `affinity[key]`'s upstream/slot — refresh only its `last_used` timestamp.
    If chosen is preferred/new (`overflow=False`), set/update preferred entry.
  - Update `slot_assigned`, `routed`, evict sessions TTL/max, persist state.
  - Return `(upstream_cfg, slot, decision, lease_token, kv_source)` (or a small
    `RouteLease` object) so handler can release in `finally`.
- `_completion`:
  - obtains route/lease; runs optional KV migration (2.4); injects `id_slot`;
    proxies; `finally: state.release_lease(token)`.
  - explicit `id_slot` requests also take/release a lease but bypass migration.
- **Persistence fix**: remove the 1s skip that drops rapid updates; persist
  atomically on every affinity/placement mutation (JSON is small; write under
  lock) or mark dirty and flush immediately after each route; test two rapid
  routes both present in file. Preserve all existing state keys.

### 2.4 Opportunistic KV port (`kv_port`)

Config additions (backward compatible defaults; example in
`scripts/router.toml.example`, live config backed up then updated):

```toml
[router]
kv_port = true                 # default false if unset; require explicit enable
kv_port_timeout_ms = 5000      # per save/restore HTTP call
kv_port_max_bytes = 4294967296 # cap transfer file size (4 GiB)

[[upstream]]
name = "gpu1"
url = "http://127.0.0.1:8281"
priority = 0
slot_save_dir = "/scratch/kvtier-inkling2"

[[upstream]]
name = "gpu0"
url = "http://127.0.0.1:8280"
priority = 1
slot_save_dir = "/scratch/kvtier-inkling2-gpu0"
```

Identity validation:
- Fetch `GET /runtime` per upstream at startup / on health recovery / after
  router restart; cache identity. Require schema 1, `ok == true`, matching for
  source/target: `model.file`, `model.desc`, `model.size_bytes`,
  `runtime.cache_type_k`, `runtime.cache_type_v`, `runtime.flash_attn`,
  `runtime.slot_window` (and `n_ctx` compatible). If `/runtime` unavailable
  (old engine) or mismatched or `slot_save_dir` missing/not a directory, skip
  migration with fallback reason; normal routing still works.
- Validate config dirs exist and are writable; never accept paths from request
  bodies (only router config); transfer filename generated by router using safe
  `[A-Za-z0-9._-]` basename <=255 chars.

Migration flow (best-effort, never fails client request):
1. Skip if `kv_port` disabled, no `/runtime` identity match, `kv_source` is
   None/same as target, request body explicitly `cache_prompt: false` (optional
   respect), or size/identity checks fail.
2. Under per-slot/migration lock (plus leases):
   - live-check source and target `/slots` (not just stale probe) that both
     slots are idle/not processing and healthy; check source slot ownership
     matches session (`slot_owner`) and `n_prompt_tokens > 0`; target slot
     idle.
   - if source/target busy → skip migration, keep normal route (target may still
     be chosen; engine queues if needed) with `kv_port="skip:<reason>"`.
3. Transfer filename bounded by slot pair:
   `router-xfer-<srcup>-s<srcslot>-to-<dstup>-s<dstslot>.bin` (max ~4 files,
   overwrite in place; no unbounded files). Copy both file and optional
   `.bin.ckptring` sidecar; if source has no sidecar, remove stale transfer
   sidecar in target dir so restore does not load wrong ring (generated
   transfer file only; never reference/user state).
4. `POST` source `/slots/{srcslot}?action=save` body `{"filename": xfer}` with
   timeout `kv_port_timeout_ms` / short connect timeout; require HTTP 200,
   JSON `n_tokens > 0`, `n_bytes > 0` and within `kv_port_max_bytes`.
5. Copy source dir file (+ optional sidecar) to target dir atomically:
   write `<dst>.tmp.<pid>` then `os.replace`; verify size >0; copy sidecar only
   if present; check free disk space (size + margin) before copy.
6. `POST` target `/slots/{dstslot}?action=restore` same filename with timeout;
   require HTTP 200 / JSON n_tokens >0. On failure target engine clears slot
   prompt; continue normal fresh request to target.
7. Release source lease after copy completes; keep target lease until proxy
   completes. Log decision fields `kv_port` (`ok` with bytes/ms, `skip:...`,
   `fallback:...`), increment router counters:
   `vitriol_router_kv_ports_total{result="ok|skip|fallback"}`; record in
   `/router/status` (counters/totals + recent decision annotations).
8. On any exception/timeout: never hang or fail request; route normally to
   chosen target (fresh KV) and log fallback reason. Source slot save may have
   partially run only if slot was idle; transfer files are bounded generated
   artifacts. Never delete backups/reference checkpoints or normal slot files.

Interaction with restore/autosave sidecar:
- Sidecar autosaves only engine slots to configured slot dirs; router transfer
  names `router-xfer-*` distinct from sidecar `slot*.bin`/`cache-*.bin`; engine
  disk scan counts slot snapshots/transfer files under existing cache cap; no
  router deletion of non-transfer files. Engine `.ckptring` validation handles
  corrupt/mismatched ring safely.

### 2.5 Telemetry/status/config/documentation

- `/router/status`: add `placements` count (or optional map truncated),
  `kv_port` counters (`ok/skip/fallback`), decisions include `preferred`,
  `overflow`, `kv_port` fields (additive).
- `/metrics`: add `vitriol_router_kv_ports_total{result="..."}` (labels
  standard) and maybe `vitriol_router_placements` gauge; existing metrics
  unchanged.
- Decision log records additive fields; existing fields preserved.
- `router.toml` example/docs: `kv_port`, timeouts, `slot_save_dir`, identity
  requirement; docs/OPERATIONS note decode starvation (router placement avoids
  same-card prefill/decode contention; engine decode-priority is separate).
- Update router tests count and docs.

### 2.6 Live rollout (after tests, backup-first)

1. Back up `~/.vitriol/router.toml`, `router-affinity.json`, router script,
   current status/decision log under timestamped `/scratch/vitriol-preserve-*`
   with SHA256SUMS (no deletion).
2. Update live `~/.vitriol/router.toml` (backup first) with `kv_port = true`,
   timeouts, and `slot_save_dir` per upstream; keep priority/spill/session TTLs.
3. Restart `vitriol-router.service` user unit; verify active, legacy schema
   loads sessions + placements absent tolerated, both upstreams up.
4. Verify `/router/status` and `/metrics` show new counters; `/metrics` and
   `/metrics/per-upstream` unchanged shape; affinity file writes schema 1 with
   optional `__placements__`.
5. Observe real traffic or run a controlled router-level migration check when
   safe (idle/lull; do not disrupt active prefills; no engine restart needed).
   If KV port fails or causes issues, set `kv_port = false` in config + restart
   router; backups preserved. No engine code or model state deleted.
6. Note current live placement: both sessions currently on GPU0; after restart
   existing disk affinity has `pck:01a27b3a` preferred gpu0:0 and
   `pck:01a27366` preferred gpu1:0 (stale on-disk)→new code returns pck:01a27366
   to gpu1 on next request when free (placement map absent on first turn, so
   one cold re-prefill may occur unless drained/migrated manually; do not kill
   active prefills; preserve backup before state edits). After rollout observe
   preferred/placement distribution; optional one-time reconciliation during
   lull if operator wants.

## 3. Tests

1. **Pure `choose_route` tests** (existing 41 remain green):
   - preferred kept on normal affinity;
   - overflow when preferred full + other free returns alternate with
     `overflow=True`, preserved preferred; reuse placement slot if free;
   - return to preferred when it frees; busy-slot-same-card keeps affinity;
   - down preferred → overflow/failover with preferred preserved;
   - all upstreams busy → pinned queue preserved;
   - new-session 2+2 spread unchanged.
2. **RouterState/persistence tests**:
   - overflow does not overwrite preferred; placement updated; next request
     returns preferred;
   - lease marking prevents concurrent route selection of same slot; release
     restores availability; explicit route lease behavior;
   - rapid successive routes both persisted (debounce gone); schema1 +
     `__placements__` roundtrip; legacy bare mapping loads; unknown schema
     ignored; placements evicted with TTL/max sessions;
   - slot_owner updates/cleanup.
3. **Fake-engine HTTP integration tests** (extend `FakeEngine`/`FakeHandler`):
   - `POST /slots/{id}?action=save|restore` simulate writing/reading temp files
     in per-upstream temp `slot_save_dir`; expose request log + restored flag.
   - Test successful port: session on gpu1 warms state → gpu1 full / gpu0 free
     → request spills to gpu0; router calls gpu1 save, copies `.bin` (+ optional
     `.ckptring`), calls gpu0 restore, injects gpu0 slot; verification of
     restored flag and file contents; decision status.
   - Test return: gpu1 free next turn → port back gpu0→gpu1 preferred; preferred
     restored.
   - Test fallbacks: source/target busy → no restore, request succeeds; save
     500/timeout/corrupt JSON → fallback; missing `slot_save_dir`/`/runtime`/
     identity mismatch → skip; oversized file → skip; source ring missing
     removes stale transfer sidecar; copy error → fallback; never returns 5xx
     from migration path.
   - Test concurrent requests cannot restore same target slot; leases avoid
     duplicate assignment; streaming response still relays chunks while lease
     held/released.
   - Test `/route/status`, `/metrics` new counters/decision fields; existing
     tests unchanged.
4. **Verification**: `python3 -m unittest` all suites (router/contract/
   sidecar/split), `scripts/verify-fast.sh --no-engine` PASS, shell syntax;
   no engine tests changed; live backup/restart evidence in report.

## 4. Invariants

- **IR1**: preferred affinity is never overwritten by overflow/failover; it
  changes only for new sessions, explicit routes (explicit slot behavior
  unchanged), or upstream identity mismatch required by existing semantics.
- **IR2**: overflow/placement/lease/identity state is additive and in-memory
  safe; existing schema-1 affinity JSON remains readable/writable; unknown
  schema still rejected; old router can ignore `__placements__`; rapid
  mutations persist without lost updates.
- **IR3**: KV port is opportunistic and bounded: short timeouts, size cap,
  live idle checks, leases, identity validation; on any failure request routes
  normally and succeeds; never blocks on busy slot action deferral; transfer
  filenames bounded and safe; no unrelated files/backups/reference checkpoints
  touched.
- **IR4**: Existing behavior preserved: single upstream passthrough, 2+2 new
  session spread, affinity while healthy, explicit `id_slot`, all-busy queue,
  streaming proxy, `/metrics` flattening contract, `/metrics/per-upstream`.
- **IR5**: Concurrency safety: router slots leased while in-flight/migrating;
  no two simultaneous restores/assignments to same slot; lease always released
  on response/exception/disconnect.
- **IR6**: KV source integrity: only migrate when source slot is idle, owned by
  session, has state, `/runtime` model+KV layout matches target, target idle;
  otherwise fallback fresh. Engine restore validation is final authority.
- **IR7**: No engine source/kernel changes in this pass; no service restarts
  other than router user unit with backups; all existing engine tests remain
  untouched; decode-priority scheduling stays in engine backlog.
- **IR8**: “Max speed” placement: sessions prefer their assigned fast/preferred
  card when capacity exists; one session per card for fresh concurrent spread;
  GPU0 acts as overflow when preferred is full and returns when free; moves
  carry KV so return/overflow avoids full re-prefill when possible.

## 5. Tasks / stages

1. **Stage 1 — preferred/overflow model + pure policy**
   - Extend `Decision`, `choose_route` (optional placements), add tests;
     keep all 41 existing router tests green.
2. **Stage 2 — state, persistence, leases, ownership**
   - `placements` + `__placements__`, atomic immediate saves, leases,
     `slot_owner`, route return object/lease release; tests.
3. **Stage 3 — KV port module + config/identity/transfer**
   - config `kv_port*`/`slot_save_dir`, `/runtime` identity cache, bounded
     transfer naming/copy/ckptring handling, save/restore HTTP calls,
     fallback/metrics/decision fields; fake-engine integration tests; docs
     example.
4. **Stage 4 — docs + live rollout + report**
   - Update `docs/vitriol-router.md`, `docs/OPERATIONS.md`,
     `docs/CONFIG_REFERENCE.md`, `scripts/router.toml.example`; backup live
     router config/state, update `router.toml`, restart router user unit,
     verify status/metrics/state; write report with checksums and observed
     placement; keep backups.
5. **Stage 5 — engine follow-up note (not implemented)**
   - Record decode-priority scheduling in engine master plan (already listed)
     and reference in report: one decode token per 256-token prefill chunk is
     engine scheduling, not router; router placement avoids same-card contention
     when cards are available.
