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
  GPU1, GPU0 for four fresh small sessions. For a large prompt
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
- Affinity spill policy (2026-12-25): sticky affinity normally wins while the
  pinned upstream is healthy and its slot exists. If **all slots on the pinned
  upstream are processing** and another healthy upstream has an idle slot, the
  affinity entry yields and the request is routed/spilled to the idle card
  (reason `spill` or `free-fast`) and the affinity mapping is updated to the
  new slot. If every upstream is busy, the pinned upstream/slot is kept so the
  queue stays on the session's cached card. This prevents an engine-reload
  failover from pinning all sessions to one card while the other sits idle.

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

[[upstream]]
name = "gpu1"
url = "http://127.0.0.1:8281"
priority = 0

[[upstream]]
name = "gpu0"
url = "http://127.0.0.1:8280"
priority = 1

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

- `python3 -m unittest scripts/test_vitriol_router.py -v` — 41 tests: pure
  policy (priority, spill, affinity, merge_slots/metrics, prefix hash, body
  session key) and HTTP integration with fake engines (id_slot injection per
  endpoint, SSE streaming, throttling/stickiness, failover, all-down 502, slot
  action mapping, decision log, slow prefill > connect timeout).
- Officina: `npx vitest run .pi/extensions/_shared/engine-probe.test.ts
  .pi/extensions/resilient-default/index.test.ts`.
