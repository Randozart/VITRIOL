# VITRIOL 4-slot front-door router

Date: 2026-12-24. Plan: `.opencode/plans/2026-12-24-1913-vitriol-slot-router-plan.md`.

**Live since 2026-12-25 evening — two per-card servers (2 slots each).** The
router listens on `127.0.0.1:8279` with two upstreams:

```toml
[[upstream]]
name = "gpu1"
url = "http://127.0.0.1:8281"
priority = 0

[[upstream]]
name = "gpu0"
url = "http://127.0.0.1:8280"
priority = 1
```

GPU1 is the uncapped full-model `kintsugi-inkling2-mini` server (2 × 184,320 =
368,640-cell pool, `vram_cells=196608`); GPU0 is the SM-capped `0.65` full-model
server (same geometry, own save dir). Large sessions spread 2+2 once GPU1 is
busy; session affinity/TTL injects `id_slot` for cache reuse. The earlier
single-upstream split mode (`name = "split"`, one `-ts 12,13` server on :8281
with 4 × 184,320 all-VRAM slots) is kept as a tested fallback: with one upstream
`priority`, `spill_max_tokens` and the spread policy are inert.

`scripts/vitriol-router.py` (stdlib Python 3.11+) is a loopback HTTP front for
the VITRIOL engines. It listens on the port clients already use
(`127.0.0.1:8279`) and routes completion requests across the upstream engines'
slots — GPU1 fast engine (`:8281`, priority 0, 2 × 184,320-token slots) and the
GPU0 SM-capped engine (`:8280`, priority 1, 2 × 184,320-token slots).

## Routing policy

- **Session key**: client header (first of `x-vitriol-session`, `x-session-id`,
  `x-codex-session-id`, `x-openai-session-id`, `x-codex-thread-id`,
  `session_id`), else a session id in the body (`prompt_cache_key`, then
  `client_metadata.session_id` / `thread_id` — Codex sets those per thread),
  else a hash of the session head (first system + first user message; Responses
  `instructions` + first input item; native prompt[:2048]).  The hash is stable
  as the conversation grows; prefer headers or `prompt_cache_key` for Codex
  because the leading instructions are identical across its sessions.
- **Affinity**: a session keeps its (upstream, slot) while that upstream is
  healthy and within `affinity_ttl_s` (defaults to `session_ttl_s`; live config
  86400 s = 24 h). The affinity map is persisted to `affinity_state_file` so a
  router restart keeps returning sessions on their original card/slot (where
  their restored slot state lives). Active reservation counting for spreading
  uses the shorter `session_ttl_s` (1800 s) so idle sessions do not count as
  busy. The router sends llama-server's explicit `id_slot` body field
  (`/v1/chat/completions`, `/v1/completions`, `/v1/responses` and their
  `/chat/completions`, `/completions`, `/responses` aliases, and `/completion`).
  A busy pinned slot **queues** the request at the engine (per-slot FIFO) and
  never touches its KV cache.
- **New session**: spread across cards — among healthy priority-eligible
  upstreams with a free slot, prefer the one holding the fewest active sessions
  (unexpired `session_ttl_s` affinity entries), ties broken by `priority`;
  within that upstream pick the free slot with the smallest `n_prompt_tokens`
  (cheapest eviction). With two slots per card this alternates GPU1, GPU0,
  GPU1, GPU0 for four fresh small sessions. Decode-aware placement
  (`prefer_decode_isolation = true`, default): when another eligible card has
  free capacity and no decoding slot, a card with a currently decoding slot
  (`is_processing` plus `next_token[0].n_decoded > 0` or `decode_tps > 0`) is
  ranked after it, so a new prefill is not co-located with active decode when
  avoidable; prefill-only slots (`n_decoded == 0`) do not trigger the penalty,
  and the 2+2 fresh spread is unchanged when neither card is decoding. For a large prompt
  (`est_tokens > spill_max_tokens`), GPU0 is skipped only while a faster
  upstream is completely idle (no processing slots) and can take the prompt
  alone; once the fast card already has an active session or has no free slot,
  GPU0 is eligible and the reserved-count sort typically sends the new large
  session there (2 + 2 spread instead of two sessions contending on GPU1 or
  queueing while GPU0 idles). The estimate is chars/4 of message/input text
  plus the tool schemas the engine actually flattens: flat `function` tools,
  and non-`mcp__codex_apps__` `namespace` entries within the 32 KiB Responses
  namespace budget (`VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES`); Codex app
  namespaces and web_search are ignored. Everything busy → queue on the
  highest-priority healthy upstream's LRU slot. Upstream down/expired →
  reassign.
- Explicit client `id_slot` is interpreted in the merged global id space
  (0..3: GPU1 slots 0,1; GPU0 slots 2,3).

## Endpoints

- Proxied (streaming/SSE-safe, disconnect cancels upstream; unknown fields
  untouched): completion paths above, `/tokenize`, `/detokenize`, `/health`…
  Upstream connect timeout is 3 s; once connected the stream may idle up to
  600 s (long prompt prefills are normal).
- Aggregated locally:
  - `GET /health` — 200 `{"status":"ok"}` if any upstream is healthy, else 503
  - `GET /slots` — merged list, global `id` ordered by priority; every
    upstream slot field kept + `upstream`, `upstream_slot`
  - `GET /slots/{gid}`, `POST /slots/{gid}?action=save|restore|erase` — mapped
    to the upstream's local slot
  - `GET /metrics` — counters (`*_total`, `*_sum`, `*_count`, TYPE counter) and
    `requests_*` summed; throughput gauges `llamacpp:prompt_tokens_seconds` /
    `predicted_tokens_seconds` (and their `vitriol:` mirror) recomputed from
    the summed counters; other gauges max; plus `vitriol_router_*` counters
    (existing flattened output unchanged)
  - `GET /metrics/per-upstream` — additive per-engine view: each healthy
    upstream's metric samples keep their own values and gain an injected
    `upstream="<name>"` label (`llamacpp:prompt_tokens_total{upstream="gpu1"}`,
    existing labels preserved, one TYPE/HELP per family), plus the same
    `vitriol_router_*` metrics. Use this endpoint for per-card dashboards or
    Prometheus relabeling; `/metrics` remains the aggregate contract.
  - `GET /props`, `GET /runtime`, `GET /v1/models` — first healthy upstream
  - `POST /route/preview` — additive read-only local-capacity preview used by
  the Caduceus overflow proxy: accepts the same JSON completion body/headers
  as a routed completion (`session_key` + `estimate_tokens` logic), and returns
  `{route: "local"|"overflow", reason, affinity, free_slots, total_slots,
  local_down, session_ref, est_tokens}` without mutating affinity, leases,
  placements, counters, state files, logs, or forwarding upstream.
  `session_ref` is an opaque 16-hex hash (never the raw session id/prompt).
- `GET /router/status` — upstream health, slot tables, per-upstream
    `reserved` (unexpired `session_ttl_s` affinity sessions assigned to that
    upstream, matching the spread reservation accounting), session count,
    counters, last 50 decisions, last 20 proxied non-completion requests.
    `vitriol-tui` uses this endpoint for multi-engine discovery and router
    state, then polls each upstream's `/slots` + `/metrics` directly (the
    flattened `/metrics` above is not used for per-card token values).
- Decision log: JSON lines at `[log] file` (default
  `/home/randozart/.vitriol/router.log`).
- Affinity state file (`affinity_state_file`) is written atomically as
  `{"__schema__":1, "<session>":["upstream",slot,last_used], ...}`; the loader
  also accepts legacy bare mappings and ignores unknown schema versions.
- Preferred/overflow placement (2026-12-25): `affinity` is the session's
  **preferred** `(upstream, slot)`. Normal affinity wins while the preferred
  upstream is healthy and its slot exists. If **all slots on the preferred
  upstream are processing** and another healthy upstream has an idle slot (or
  the preferred upstream is down), the request overflows to the other card
  (`reason` `spill`/`free-fast`, decision `overflow: true`, `preferred`
  preserved) without overwriting preferred affinity. Active placement is kept
  separately (`__placements__` in the affinity JSON; old loaders ignore the
  extra map) so overflow turns reuse the same slot and return to preferred as
  soon as it has capacity. If every upstream is busy, the preferred
  upstream/slot owns the queue. In-flight slots are leased (`leases` count in
  `/router/status`) so concurrent requests cannot choose or restore the same
  slot; affinity/placement writes are persisted atomically on every route.
- Sole-session promotion (`promote_sole_to_fast = true`, default; no-op when
  `kv_port` is off or identities/dirs do not match): when a session is
  preferred on a capped upstream (`priority > 0`), no slot anywhere is
  processing, the faster upstream has zero reserved sessions and all slots
  idle, and both `/runtime` identities plus `slot_save_dir` directories match,
  the router promotes the request to the idle uncapped card, ports KV through
  the same save/copy/restore path, and updates preferred to the new card
  (`decision.promoted = true`, `reason = "free-fast"`). A KV-port failure rolls
  the route back to the original capped slot (`kv_port` ends in
  `;rolled_back`) and the client still succeeds. Hysteresis:
  `promote_cooldown_s` (default 3600 s) plus updating preferred to the fast
  card prevents ping-pong; a failed promotion also respects the cooldown.
- Optional opportunistic KV port (`kv_port = true` in `[router]`, per-upstream
  `slot_save_dir`): on return/overflow moves the router live-checks source and
  target slots idle, verifies matching `/runtime` schema-1 identity (`model`
  file/desc/size/params, KV cache types, flash-attn, slot window), calls
  `POST /slots/{src}?action=save`, copies the bounded
  `router-xfer-<src>-s<slot>-to-<dst>-s<slot>.bin` (plus `.ckptring` sidecar)
  atomically into the destination `slot_save_dir`, and calls
  `POST /slots/{dst}?action=restore` before proxying with the target `id_slot`.
  Any failure/timeout/busy slot/size budget/identity mismatch falls back to
  normal fresh routing without failing the client; no reference checkpoints or
  backups are touched. Counters: `vitriol_router_kv_ports_total{result}`,
  `vitriol_router_promotions_total`, `vitriol_router_decode_collocated_routes_total`,
  `vitriol_router_decode_avoidable_routes_total`,
  `vitriol_router_affinity_decode_collocations_total`; status `counters.kv_ports`,
  `counters.promotions`, `counters.decode_collocated_routes`,
  `counters.decode_avoidable_routes`, `counters.affinity_decode_collocations`;
  decisions include `overflow`, `preferred`, `kv_port`, `promoted`. Contention
  counters are additive read-only telemetry (no routing behavior change). The
  KV port accepts both real engine slot responses (`n_saved`/`n_written` and
  `n_restored`/`n_read`) and legacy test keys (`n_tokens`/`n_bytes`). Latest
  router tests: **65**.

## Configuration (`~/.vitriol/router.toml`)

See `scripts/router.toml.example`:

```toml
[router]
host = "127.0.0.1"
port = 8279
probe_ms = 500
session_ttl_s = 1800
affinity_ttl_s = 86400
affinity_state_file = "/home/randozart/.vitriol/router-affinity.json"
max_sessions = 256
spill_max_tokens = 16384
kv_port = true
kv_port_timeout_ms = 5000
kv_port_max_bytes = 4294967296
prefer_decode_isolation = true
promote_sole_to_fast = true
promote_cooldown_s = 3600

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

[log]
file = "/home/randozart/.vitriol/router.log"
```

## Deployment (live 2026-12-25 evening, per-card)

- GPU1 engine `[server] port = 8281` (`~/.vitriol/config` + profile); GPU0
  engine keeps `8280`.
- Router user unit `~/.config/systemd/user/vitriol-router.service`
  (`scripts/systemd/vitriol-router.service`):
  `systemctl --user enable --now vitriol-router.service`.
- Main autosave sidecar targets the engine directly: drop-in
  `scripts/systemd/vitriol-autosave.service.d/router-port.conf`
  (`Environment=VITRIOL_PORT=8281`), installed by
  `scripts/install-dream-units.sh` (sudo) — **operator step**.
- Civilis (Codex gateway, port 20133): user unit env
  `CADUCEUS_VITRIOL_URL=http://127.0.0.1:8279` and
  `CADUCEUS_VITRIOL_MODEL=Lapis Occultus` (quote the value: systemd splits
  unquoted values on whitespace). Codex sees the model `civilis-vitriol`
  ("VITRIOL · Lapis Occultus").
- Officina: `_shared/engine.ts::probeAdmission` returns `busyCount`;
  resilient-default treats the pool as contended only when all reported slots
  are busy.
- Background reviewer lane stays directly on `http://127.0.0.1:8280` (does not
  consume fast slots).

## Rollback

```bash
systemctl --user stop vitriol-router.service
# ~/.vitriol/config + profile: [server] port = 8279
systemctl restart vitriol-server.service
```

## Tests

- `python3 -m unittest scripts/test_vitriol_router.py -v` — 49 tests: pure
  policy (priority, spill, affinity, merge_slots/metrics, prefix hash, body
  session key) and HTTP integration with fake engines (id_slot injection per
  endpoint, SSE streaming, throttling/stickiness, failover, all-down 502, slot
  action mapping, decision log, slow prefill > connect timeout).
- Officina: `npx vitest run .pi/extensions/_shared/engine-probe.test.ts
  .pi/extensions/resilient-default/index.test.ts`.
