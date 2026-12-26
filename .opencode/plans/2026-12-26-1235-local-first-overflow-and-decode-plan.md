# PLAN — Local-first Caduceus free overflow + remaining deep-decode closure

Date: 2026-12-26 12:35 CET. Mode: PLAN (Markdown only; no code or live state
changed). Research notes:
`.opencode/plans/2026-12-26-1117-caduceus-free-overflow-research.md`,
`.opencode/plans/2026-12-26-1020-slow-decode-research.md`.
Prior active plan: `.opencode/plans/2026-12-26-1030-slow-decode-plan.md`
(Stage 1 live, Stage 3 knob committed default-off, GPU scratch gates blocked
on an idle window).
Status: **IMPLEMENTED / COMPLETE (2026-12-26 14:58 CET)** — router preview,
overflow proxy, client privacy/adaptive alignment, docs, non-engine rollout,
and Stage 1 slow-decode GPU gates completed in the operator-authorized idle
window (Stage 2 enabled live with `cache_idle_slots=on`, `cache_ram=4096`;
Stage 3 quantum table recorded, default stays off). Report:
`.opencode/plans/2026-12-26-1458-slow-decode-gates-report.md`; prior report:
`.opencode/plans/2026-12-26-1300-local-first-overflow-report.md`.

## 0. Goal / operator direction

1. Finish the local deep-context/slow-decode work already in progress
   (Stage 0 diagnostics, Stage 2 idle-slot VRAM residency, Stage 3 quantum
   measurement/activation decision).
2. Add HTTP-level local-first Caduceus overflow to verified free
   OpenAI-compatible providers under `cloud-free-*` virtual model IDs:
   automatic catalog discovery, quota-aware circuit breaking, and a
   fail-closed `X-Caduceus-Privacy: local-only` guardrail.
3. Keep all local `vitriol-server` slots (GPU1 :8281 + GPU0 :8280 behind
   `vitriol-router` :8279) as the primary zero-latency path; only spill when
   all four local slots are occupied/leased and the request has no local
   affinity/cache.
4. Mention worthwhile but optional items explicitly and defer them with
   rationale: dynamic idle-aware SM unlock, thermal/power-aware routing,
   Cloudflare/NVIDIA free providers, Civilis Responses alias, deeper engine
   R&D, and TUI additions.

## 1. Verified baseline

- Repository HEAD at plan time: `68d2665` (slow-decode report/status docs),
  with Stage 1 router (`296f6a4`), Stage 3 engine knob (`307632a`), Stage 2
  gate script (`8bafa52`) committed. Working tree has only pre-existing
  untracked notes plus the new Caduceus research note.
- Existing local topology: `vitriol-router.service` on :8279 with `gpu1`
  (:8281, priority 0) and `gpu0` (:8280, priority 1), 2 × 184,320 slots each;
  `vitriol-caduceus.service` OmniRoute 3.8.53 on :20128;
  `vitriol-caduceus-router.service` Node proxy on :20129; Civilis Rust gateway
  on :20133 with `CADUCEUS_VITRIOL_URL=http://127.0.0.1:8279`.
- Existing free overflow is Officina-only (`adaptive-router`) and not strict
  local-first: `localBusy` spills when `processing > 0`, and live env has
  `OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE=0.65`.
- Provider research verdict: OpenRouter, Groq and Gemini are phase-1 free
  providers (with exact quota semantics); Cloudflare Workers AI is a daily
  neuron allowance with paid-overage risk; NVIDIA NIM free quota is
  unverified; Mistral Free has no API usage (HTTP 402/2314). No account
  signup automation; extra keys in the same account/project do not add quota.
- Existing preservation assets remain untouched: `/scratch/vitriol-preserve-*`,
  `/scratch/kvtier-inkling2*`, `~/.vitriol/checkpoints-kintsugi*`,
  reference checkpoints, backups. R5 archive date gate ≥ 2026-12-27 15:12 CET.

## 2. Core stages (implement in order, commit per stage)

### Stage 0 — Baseline, preservation and guard checks

- Record current git HEAD, `systemctl --user` states, router configs/backups
  presence, and run existing `scripts/verify-fast.sh --no-engine` read-only
  verification before edits.
- Ensure every future live edit (profiles/config/env/systemd units) is
  preceded by a timestamped backup under `/scratch/vitriol-preserve-...`
  with SHA256SUMS; never delete backups/checkpoints/logs.
- Stage 0 gate: baseline green; no live change.

### Stage 1 — Close existing slow-decode GPU gates (idle maintenance window only)

This is the completion of `.opencode/plans/2026-12-26-1030-slow-decode-plan.md`;
do not duplicate its Stage 1 work, which is already live.

1. **Stage 0 diagnostics capture** (idle window / production stopped):
   - Run `scripts/test-decode-contention.sh` (device 1, port 8386,
     `vram_cells=32768`) and record `[decode-diag]` lines
     (`host_in_range`, `cell_start`, `contig`, `n_kv`, `used_max_p1`) and
     contention timings into the report/research notes. Close task 2.
2. **Stage 2 idle-slot residency gate** (idle window):
   - Run `scripts/test-idle-slot-offload.sh` at `cache_ram=2048` and
     `cache_ram=4096`; require:
     - active decode `[decode-diag] host_in_range=0`;
     - pure-append restore (`prompt_cache_pure_append_total` advances,
       `prompt_n` small, no full re-prefill);
     - clobber guard preserves rich `slot0.bin`;
     - fresh-cache golden parity; no `Compute error`/reserve errors;
     - host `MemAvailable` headroom after any cache_ram increase.
   - If PASS: backup `~/.vitriol/profiles/kintsugi-inkling2-mini/config`
     (and any GPU0 copy), enable `cache_idle_slots = on`; set
     `cache_ram = 4096` only if measured host headroom passes (e.g. ≥ 8 GiB
     available with both engines loaded; record exact value). Restart in the
     idle window; verify `/slots` and `/runtime`; preserve old config/backups.
   - If FAIL: do **not** enable; implement targeted
     `VITRIOL_IDLE_KV_OFFLOAD` only as additive opt-in fallback per the
     existing slow-decode plan D2.2, default off, with its own tests/gate.
3. **Stage 3 quantum scratch table** (idle window, new CUDA binary):
   - Measure prefill/decode t/s at `VITRIOL_PREFILL_CHUNK_WHEN_DECODE`
     0/128/64/32 with prefill+decode on one card; verify golden parity and
     no reserve/OOM errors. Keep engine default `0`. Enabling `64` in a
     profile is an operator opt-in after reviewing the table (deferred
     activation, not silent).
4. Update slow-decode report, mark plan DONE only when all gates pass/decisions
   recorded; commit.

Stage 1 gate: production engines only stopped/restarted inside an idle window;
existing Stage 2/3 scripts guard against production engines; all results
recorded with exact commands and numbers.

### Stage 2 — Additive VITRIOL router `POST /route/preview`

Purpose: give the Caduceus overflow proxy an atomic local-first decision
without duplicating the Python router's session-key/prefix-hash, affinity,
lease and slot logic.

- Implement an additive read-only preview endpoint in `scripts/vitriol-router.py`:
  - Accepts the same JSON body/headers as a completion request (or
    `{headers, body}`? Prefer raw body + original request headers to reuse
    `session_key` and `estimate_tokens` exactly; parse JSON same as
    `_completion` but never proxy).
  - Under lock uses `_leased_views_locked()` and existing pure
    `choose_route` to compute:
    `{ "route": "local" | "overflow", "reason": ..., "affinity": bool,
       "free_slots": N, "total_slots": M, "local_down": bool,
       "session_ref": "<opaque sha256 prefix, no prompt>",
       "upstream": ..., "slot": ... }`.
  - Decision rules:
    - obligation: preview must not mutate affinity/placements/leases/counters,
      not write state file, not log the prompt, not touch KV port;
    - `local` when a healthy upstream has a free slot, OR an unexpired local
      affinity exists (even if all slots busy -> queue locally), OR explicit
      client slot is local;
    - `overflow` only when all healthy local slots are processing/leased AND
      the request has no unexpired local affinity;
    - `local_down` true when no upstream healthy (proxy may emergency-failover
      only when privacy permits);
    - include opaque `session_ref` hash for cloud lane stickiness (no raw
      prompt/session id).
  - Reject malformed JSON with 400; bound body reading like existing handler;
    loopback-only service remains unchanged.
- Extend `scripts/test_vitriol_router.py` with preview tests; update
  `docs/vitriol-router.md`, `docs/CONFIG_REFERENCE.md`.
- Stage 2 gate: Python router suite green and `scripts/check-router-quality.py`
  reports no new diagnostics; existing 54 tests unchanged.

### Stage 3 — Caduceus local-first free overflow proxy (core)

Add `officina/scripts/caduceus-overflow.mjs` + pure
`officina/scripts/caduceus-overflow-lib.mjs` (Node, stdlib/no new deps),
loopback service on **127.0.0.1:8285**; do not alter existing 20128/20129/
Civilis services. Reuse `caduceus-router-lib.mjs` retry/parking semantics where
possible.

#### Defaults / resolved choices

- **Virtual model IDs**:
  - `local-first` — auto local tier + overflow when all 4 busy/non-cached and
    privacy allows; forwarded local body model rewritten to configured local
    alias (`Lapis Occultus`, preserving alias rule in Officina TUI).
  - `cloud-free-<provider>/<model>` — explicit free lane (e.g.
    `cloud-free-openrouter/google/gemma-4-31b-it:free`,
    `cloud-free-groq/openai/gpt-oss-120b`,
    `cloud-free-gemini/gemini-2.5-flash`); bypasses local-first selection but
    still enforces privacy.
  - `cloud-free-auto` — aggregate free overflow selector when explicitly
    requested; used internally as the overflow candidate pool.
  - Phase-1 providers: **OpenRouter, Groq, Google Gemini** only. Provider
    disabled unless credential env/config present. Mistral excluded;
    Cloudflare/NVIDIA deferred (see §3).
- **Config**: `~/.vitriol/officina/caduceus-overflow.json` (schema 1, mode
  600; example in repo `officina/scripts/caduceus-overflow.example.json`),
  credentials via env names (`OPENROUTER_API_KEY`, `GROQ_API_KEY`,
  `GEMINI_API_KEY`; existing `~/.vitriol/officina/env` can be loaded by the
  user unit). No literal secrets in repo/config/logs.
  - `server`: host 127.0.0.1, port 8285; `local_router_url`
    `http://127.0.0.1:8279`; `local_alias` `Lapis Occultus`; `state_file`,
    `cache_file`, `log_file`.
  - `providers.<name>`: `enabled`, `accounts` array
    `[{id, credential_env, quota_scope, project_id?}]`, `base_url`,
    `free_models` allowlist for providers without pricing in `/models`,
    `priority`, `timeout_ms`.
  - `discovery`: refresh interval default 6 h, request timeout 10 s,
    stale-if-error limit (e.g. 24 h) and metadata age.
  - `retry`: first-byte timeout, attempts, total cloud retry budget; cooldown
    caps (`rpm_cooldown_ms` e.g. 60 s, `daily_cooldown_max_ms` 26 h,
    `auth_cooldown_ms`, jitter).
  - `privacy`: default allow overflow for `local-first`; `local_only_paths`
    policy pattern used by Officina/client integration.
- **Provider discovery** (provider-specific; never `pricing==0` blindly):
  - **OpenRouter**: GET public `https://openrouter.ai/api/v1/models`; admit
    entries whose numeric `pricing.prompt` and `pricing.completion` are both
    0 (accept string/number), chat text output, and record `tool_capable` from
    `supported_parameters` containing `tools`/`tool_choice`; carry
    `context_length`. Also expose explicit `cloud-free-openrouter/free`
    mapping to `openrouter/free` (meta router) but rank it after discovered
    explicit `:free` models and never use as a silent paid fallback.
  - **Groq**: GET `https://api.groq.com/openai/v1/models` with bearer; admit
    only model IDs present in configured `free_models` allowlist (initial
    documented examples `openai/gpt-oss-120b`, `openai/gpt-oss-20b`,
    `qwen/qwen3.8-27b`); no pricing field assumed. Org-level scope.
  - **Google Gemini**: GET OpenAI-compatible model list
    (`https://generativelanguage.googleapis.com/v1beta/openai/models`, with
    fallback native list using `x-goog-api-key` never URL/log); admit only
    configured `free_models` allowlist; scope per configured `project_id`
    (fallback credential hash with warning); RPD reset midnight Pacific
    (`America/Los_Angeles`).
  - Cache `cloud-free` normalized rows in cache file atomically (mode 600):
    provider, model, full virtual ID, context length, tool capability,
    free-allowance metadata, fetchedAt; no keys/prompts. Discovery failures
    retain stale cache; expose age/stale in status; never run inference probes.
  - Advertise only configured/procredentialed providers with at least one
    admitted model; `GET /v1/models` returns local + `cloud-free-*` entries
    with capabilities/context metadata.
- **HTTP surface** (phase 1):
  - `GET /health`, `GET /v1/models`, `GET /overflow/status` (redacted:
    providers, cache ages, cooldowns/scopes, counters, last errors status
    only), optional `/metrics` (Prometheus counters); `POST
    /v1/chat/completions` plus `/chat/completions` alias; all loopback only.
  - `/v1/responses` not implemented in phase 1; return explicit 501 with
    message; Civilis/Codex Responses alias deferred (§3).
  - Stream request/response (`stream:true` SSE) with backpressure and client
    abort forwarding; never buffer full completion when streaming.
- **Request decision**:
  - Parse model + privacy header (`X-Caduceus-Privacy: local-only`
    case-insensitive; unknown value -> 400 invalid privacy policy; strip
    header before any upstream forward).
  - Explicit `cloud-free-*`: if header local-only -> 422 local-only policy
    error, no upstream call; else choose cloud lane directly.
  - `local-first` (or configured local alias): call local router
    `POST /route/preview`.
    - local -> rewrite model if needed, proxy to local router :8279, stream.
    - overflow -> run cloud candidate walk; if all cloud lanes fail/cooling
      before first byte, fall back to local router queue (log
      `fallback_local`).
    - preview unreachable/fails -> fail safe local proxy; if local connection
      fails before first byte and privacy safe, allow cloud overflow once
      (configurable) and log; local-only never.
    - local-only header -> always route local (even if all 4 busy -> queue);
      if local router unavailable return 503 local_policy_unavailable, never
      cloud.
- **Cloud candidate selection / retries**:
  - Candidate order: configured provider priority (default OpenRouter, Groq,
    Gemini), then explicit free model preference/config order, context fit
    (estimated tokens + reserve < context window), tool capability required
    when request includes `tools`/`functions`, healthy cooldown state, healthy
    account scope; skip models marked invalid.
  - Sticky lane per `session_ref` (from preview; fallback header/body key if
    explicit cloud) within TTL (e.g. 15 min), preferring the last successful
    lane while healthy; no stickiness that bypasses cooldown/invalid.
  - Retry before first byte only on retryable statuses (429, 402, 401, 403,
    408, 500/502/503/504/529/timeouts); **no retry after first streamed byte**;
    propagate caller errors 400/422 immediately; 404 model marks invalid and
    tries next; stream abort cancels upstream.
  - Never attempt paid model fallback: only admitted free models/`openrouter/free`.
- **Quota-aware circuit breaker** (state file schema 1, atomic, mode 600):
  - Scope keys: provider + account/quota scope (+ model where model-specific,
    e.g. Groq per-model; OpenRouter daily is global/account scope; Gemini per
    project; Google RPD reset Midnight Pacific, OpenRouter UTC midnight,
    Groq headers). Multiple accounts with the same `quota_scope` share one
    bucket (do not assume key rotation multiplies quota); distinct scopes
    rotate only when configured and healthy.
  - Classify responses:
    - 429: parse `Retry-After`, `X-RateLimit-Reset`, Groq
      `x-ratelimit-reset-requests`/`-tokens`, body `retry_after`/
      `reset_at`/`reset_seconds` (reuse existing parser); fallback daily reset
      by provider; RPM/token short cooldown vs RPD/daily long cooldown; jitter;
      clamp config; record `{status, scope, until, reasonSource, retryClass}`.
    - 402: OpenRouter `error.metadata.limit_source` (`in_flight_budget` vs
      credits/key limit) and Mistral 402/2314 classification; never retry as
      free on credit failure; cool scope or mark needs-operator; try next
      provider lane.
    - 401/403: auth/budget cooldown (long, configurable); no tight retry loop;
      log redacted.
    - 404: invalidate model; 400: caller error no retry; 5xx/timeouts:
      short exponential cooldown with cap.
  - Concurrent failures merge single-flight per scope; persistent state lets a
    restart avoid re-hitting exhausted quotas; status/endpoint exposes reason
    and earliest recovery but no keys/prompts.
  - When all cloud candidates cooling/fail before first byte:
    - `local-first` request -> fallback to local proxy/queue;
    - explicit `cloud-free-*` -> 503 JSON with cooling summary (no local
      model substitution).
- **Privacy / logging / status**:
  - `X-Caduceus-Privacy` is always stripped before forwarding to local or
    cloud upstream; never sent to providers.
  - Logs/status/cache/state contain only metadata (provider/model/status/
    scope/timings/token counts/cooldown reason); never keys, prompt text,
    completions, or raw session IDs (use opaque `session_ref`).
  - Local-only policy applies regardless of provider or account config.
- **Tests** (fake fetch/clock + real loopback fake provider servers):
  - pure lib tests (`caduceus-overflow-lib.test.mjs`) for model namespace,
    privacy parsing/strip, discovery filters, token/context fit,
    tool-capability selection, cooldown header/body/timezone parsers, scope
    keys, account rotation, sticky selection, status redaction;
  - proxy tests (`caduceus-overflow.test.mjs` / e2e) with fake VITRIOL router
    and fake provider servers for local-first 4/4 gate, affinity queue,
    preview fail-safe, local-only never-cloud/strip/reject/local-down, 429
    RPM and daily reset paths, 402/auth classification, retry before bytes,
    no retry after bytes, all-cloud fallback local, explicit-cloud 503,
    discovery refresh/stale/no-secret cache, multiple accounts/same-scope
    shared bucket.
  - no live provider calls in tests; no real keys required.

Stage 3 gate: existing router tests and all new Node tests green; no API keys
required for fake tests; `scripts/verify-fast.sh` remains green.

### Stage 4 — Client alignment, rollout unit, docs, privacy tag

- **Officina privacy tag** (`officina/.pi/extensions/`):
  - Add a pure policy helper for `OFFICINA_LOCAL_ONLY_PATHS` (path
    prefixes/globs, e.g. operator's `eenmanszaak` projects; no hardcoded
    secrets) that marks a session local-only at session start from cwd.
  - Attach `X-Caduceus-Privacy: local-only` on Caduceus/provider requests for
    tagged sessions (via provider stream/fetch path; keep existing
    `PASSTHROUGH_HEADERS`), and preserve the existing adaptive-router privacy
    classifier as an additional guard.
  - Fix adaptive-router spill criterion for multi-slot local engine: do not
    spill while any local slot is free (`freeSlots > 0`); keep legacy
    single-slot behavior when slot count unknown; add tests and ensure
    existing overflow tests stay green. Set live env
    `OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE=0` only via backed-up config change
    when moving to local-first proxy (do not silently edit env).
- **Docs/config example/unit**:
  - Add `officina/scripts/caduceus-overflow.example.json`; document new
    service, env keys, `cloud-free-*` names, local-first rule, privacy header/
    path policy, provider caveats (OpenRouter paid fallback warning; Groq
    org limits; Gemini per-project/pacific reset), and preservation/rollback.
  - Add optional user unit template
    `scripts/systemd/vitriol-caduceus-overflow.service` running Node on
    loopback with `EnvironmentFile=-%h/.vitriol/officina/env`, config path,
    restart policy; install/start only after backups and operator check.
- Stage 4 gate: `verify-fast --no-engine` green; relevant Officina Vitest suites
  green; docs/example parse checks; no production engine changes.

### Stage 5 — Live rollout & verification (non-engine)

- Back up `~/.vitriol/officina/{env,accounts.json,caduceus-prefs.json}` and
  any touched systemd unit to `/scratch/vitriol-preserve-...` with SHA256SUMS.
- Configure only providers whose credentials exist; never print or copy
  secret values. If no provider key is present, start service with providers
  disabled: local-first passthrough and `/health`/`/v1/models` still work;
  status reports missing credentials.
- Start/verify loopback service; exercise a fake-provider smoke (or existing
  fake server) plus local proxy path; do not issue paid provider calls.
- If provider keys are provided by operator, run one small opt-in free smoke
  per enabled provider only with explicit operator approval; otherwise defer
  live provider smoke.
- Verify existing 20128/20129/20133 services unaffected; router health; no
  secrets in logs/status; backups retained.
- Update docs/report, commit per stage, mark plan DONE when core gates pass;
  leave GPU gates in slow-decode plan noted if idle window unavailable.

## 3. Explicitly deferred / optional (mention, do not build now)

1. **Dynamic idle-aware SM unlock (GPU0 `0.65 ↔ 1.00`)**: SM cap is a CUDA
   green context created at backend init (`ggml_cuda_get_green_context`,
   `engine/ggml/src/ggml-cuda/ggml-cuda.cu:249+`); changing it live is not
   possible without recreating the CUDA context/restarting the GPU0 engine
   (~model reload + KV restore). Not the “millisecond” hook originally
   imagined. Defer until an idle policy can tolerate a GPU0 restart and
   autosave/restore is verified; no desktop-safety risk introduced now.
2. **Thermal/power-aware router placement** (GPU1 ~88 °C vs GPU0 ~64 °C in
   earlier observation): worthwhile after core routing; defer until a stable
   NVML/`nvidia-smi` telemetry source, thresholds, hysteresis and
   measurement gate exist; avoid flapping and extra subprocess load on the
   router hot path.
3. **Cloudflare Workers AI provider**: free allowance is 10,000
   Neurons/day (00:00 UTC reset), Workers Paid can bill overage, account ID +
   token required, Responses limited to non-stream GPT-OSS; defer until
   explicit no-overage policy + neuron accounting + provider config
   verification. Do not enable silently.
4. **NVIDIA NIM provider**: official model API list verified, free quota/rate
   limits not independently verified from inspected reference; defer until
   account quota evidence and privacy terms are recorded.
5. **Mistral provider**: excluded by default (Free mode has no API usage;
   API calls fail 402/2314); revisit only if operator has paid credits/plan
   and explicitly opts in.
6. **Civilis/Codex `cloud-free-*` Responses alias**: separate Rust repo
   (`caduceus-standalone`), Responses SSE/tool-loop/replay scope must be
   qualified per provider; defer phase 2 after chat/completions proxy is
   stable. Keep existing Civilis local VITRIOL route untouched.
7. **Slow-decode longer-term engine R&D**: multi-seq banded decode and
   attention/kernel profiling/cell-placement tuning (slow-decode Stages 4–5)
   remain deferred until core measurements show headroom is needed.
8. **Targeted `VITRIOL_IDLE_KV_OFFLOAD` engine knob**: only if Stage 2
   `--cache-idle-slots` gate fails; default off additive fallback per existing
   slow-decode plan; do not build both by default.
9. **Stage 3 `64` quantum profile activation**: code already default off;
   only enable in a profile after scratch quantum table and explicit operator
   choice.
10. **TUI overflow/cooldown gauges/panels**: optional after service stabilizes;
    no TUI changes in core to avoid breaking the current 119-test/zero-warning
    baseline.
11. **OmniRoute `auto/best-free` / `auto/coding:free` as executor**: optional
    alternative if direct provider adapters prove insufficient; vendor
    metadata has stale quota claims; would need separate qualification.
12. **Account signup/credential automation**: never (CAPTCHAs/ToS); support
    only pre-provisioned operator credentials and quota-scope-aware rotation.
13. **New Optane/KV tier work**: existing disk mirror/cache tiering already
    exists; Stage 2 uses it; no new storage tier needed.
14. **Multi-agent/free model quality ranking/dream eval**: defer; not needed
    for safe local-first overflow.

## 4. Invariants (each tied to named tests)

- **CD1 — Local-first 4/4 gate (no shallow spill)**:
  A `local-first` request stays local when any local slot is free OR an
  unexpired local affinity exists; overflow occurs only when all healthy
  local slots are processing/leased AND no local affinity/cache; preview is
  side-effect-free. Pinned by:
  `test_route_preview_reports_local_free_slot_without_mutation`,
  `test_route_preview_keeps_affinity_when_all_busy`,
  `test_route_preview_reports_overflow_when_all_four_busy_new_session`,
  `test_route_preview_respects_leases`,
  `test_route_preview_no_state_write`,
  `test_local_first_routes_local_when_any_slot_free`,
  `test_local_first_overflows_when_all_slots_busy_new_session`,
  `test_local_first_routes_local_when_affinity_present`.
- **CD2 — Privacy is fail-closed and header never leaks**:
  `X-Caduceus-Privacy: local-only` requests never contact a cloud provider;
  the header is stripped before any upstream; explicit `cloud-free-*` +
  local-only is rejected without cloud call; local-only with local down
  returns unavailable rather than cloud. Pinned by:
  `test_local_only_header_never_calls_cloud`,
  `test_local_only_header_stripped_before_forward`,
  `test_local_only_explicit_cloud_rejected`,
  `test_local_only_local_down_returns_unavailable`,
  `test_unknown_privacy_header_value_rejected`.
- **CD3 — Free-only, provider-specific discovery**:
  Only admitted zero-price/free-allowance models are advertised; OpenRouter
  filters zero pricing + tool metadata; Groq/Gemini intersect configured free
  allowlists; `openrouter/free` meta alias is available but not above explicit
  free models; stale cache retained on discovery failure; no secrets in cache,
  `/v1/models`, logs or status; Mistral/Cloudflare/NVIDIA absent in phase 1.
  Pinned by:
  `test_openrouter_discovery_filters_zero_price_tool_models`,
  `test_openrouter_free_router_alias_available_but_not_above_explicit_models`,
  `test_groq_discovery_uses_configured_free_allowlist`,
  `test_gemini_discovery_uses_project_allowlist`,
  `test_discovery_stale_cache_retained`,
  `test_discovery_never_writes_credentials`,
  `test_mistral_and_deferred_providers_not_advertised`.
- **CD4 — Quota-scoped circuit breaker and retry boundary**:
  429/402/401/403/5xx/timeout classification respects provider quota scope
  and reset rules (OpenRouter UTC day, Gemini midnight Pacific, Groq headers);
  retries happen only before first stream byte; mid-stream failure is never
  replayed; all-cloud cooling falls back to local queue for overflow; explicit
  cloud model returns 503 with cooldown metadata; paid models never silently
  used. Pinned by:
  `test_429_short_cooldown_then_next_lane`,
  `test_openrouter_daily_reset_utc`,
  `test_gemini_rpd_resets_midnight_pacific`,
  `test_groq_reset_headers_parsed`,
  `test_402_credit_error_falls_to_next_lane`,
  `test_auth_401_403_cooldown_scope`,
  `test_no_retry_after_first_stream_byte`,
  `test_all_cloud_cooling_falls_back_to_local_queue`,
  `test_explicit_cloud_all_cooling_returns_503`,
  `test_no_paid_model_fallback`.
- **CD5 — Account rotation respects quota scopes, no signup automation**:
  Accounts sharing a `quota_scope` share cooldown state (key rotation is not
  treated as additional quota); distinct healthy scopes rotate; no credential
  creation/signup code exists. Pinned by:
  `test_same_scope_accounts_share_cooldown_bucket`,
  `test_distinct_scope_accounts_rotate`,
  `test_no_credential_creation_path`.
- **CD6 — Tool/context/caller-error safety**:
  Tool-bearing requests only select tool-capable free models; context fit
  skips too-small lanes; caller 400 is returned without retry; model 404
  invalidates the lane and tries next. Pinned by:
  `test_tool_request_requires_tool_capable_candidate`,
  `test_context_fit_skips_small_lane`,
  `test_caller_400_not_retried`,
  `test_model_404_marks_invalid_and_tries_next`.
- **CD7 — Officina alignment**:
  A session whose cwd matches `OFFICINA_LOCAL_ONLY_PATHS` attaches the
  local-only header; adaptive-router stops spilling while any local slot is
  free; live complexity-promote is disabled in local-first mode via config
  change. Pinned by:
  `test_officina_local_only_path_adds_privacy_header`,
  `test_adaptive_router_does_not_spill_when_local_slots_free`,
  existing `overflow.test.ts`/`property-tests.test.ts`/`peer-policy.test.ts`
  remain green.
- **CD8 — Preservation, redaction and safe rollout**:
  Backups exist before live edits; logs/status/cache/state contain no keys/
  prompt text/completions; no production engine restart outside idle window;
  no existing service/config deleted. Pinned by:
  `test_status_redacts_secrets_and_prompts`,
  `test_logs_contain_metadata_only`,
  backup manifest check in report (`SHA256SUMS` verified), existing
  preservation/runbook checks.
- **CD9 — Slow-decode closure gates**:
  Existing SD1–SD9 invariants remain binding; Stage 2 `cache_idle_slots`
  only enabled after scratch gate passes; Stage 3 `VITRIOL_PREFILL_CHUNK_WHEN_DECODE`
  remains default `0`; Stage 1 router invariants unchanged. Pinned by:
  `test_idle_slot_offload_keeps_active_all_vram`,
  `test_idle_slot_offload_restore_pure_append`,
  `test_idle_slot_clobber_guard_preserves_sidecar`,
  `test_decode_priority_chunk_default_off`,
  `test-vitriol-runtime`, existing slow-decode suite and golden parity.
- **CD10 — Quality gates**:
  New Python router code has zero new Ruff diagnostics vs
  `scripts/router-quality-baseline.json` (16 baseline); new JS tests included
  in Officina Vitest suite; `scripts/verify-fast.sh --no-engine` remains green;
  TUI warnings/clippy baselines remain 0/0; no style+behavior mixed commits.

## 5. Verification / commands matrix

| Area | Gate |
|---|---|
| Slow-decode GPU gates | `scripts/test-decode-contention.sh`, `scripts/test-idle-slot-offload.sh`, Stage 3 scratch quantum probe in idle window; golden parity; `test_idle_slot_clobber_guard_preserves_sidecar` |
| Router preview | Python `scripts/test_vitriol_router.py` (existing 54 + preview tests); `scripts/check-router-quality.py`; `verify-fast --no-engine` |
| Overflow lib/proxy | `cd officina && ./node_modules/.bin/vitest run scripts/caduceus-overflow-lib.test.mjs scripts/caduceus-overflow.test.mjs`; fake provider/router e2e; no real keys |
| Officina privacy/adaptive alignment | Vitest `adaptive-router` + `caduceus` suites; new privacy/header tests; existing overflow tests |
| Live rollout (non-engine) | backups + SHA256SUMS; `/health`, `/v1/models`, `/overflow/status`; fake-provider smoke; existing 20128/20129/20133 and router health unchanged; no secrets in logs/status |
| Whole repo | `scripts/verify-fast.sh --no-engine`; engine CPU tests if engine touched only (Stage 2 fallback code path); no engine build needed for proxy |
| Correctness/preservation | Golden sha `d70d53cc…` for slow-decode gates; backup manifests; no deletion of reference/checkpoints/backups |

## 6. Rollback and risks

- Every live config/unit/profile change: copy to
  `/scratch/vitriol-preserve-<timestamp>-<stage>/` with SHA256SUMS before edit;
  preserve old files; restart only in idle window.
- New overflow service is additive user unit; kill switch `OFFICINA_OVERFLOW`
  or stop `vitriol-caduceus-overflow.service`; remove config/env additions
  only after backup if rolling back; existing OmniRoute/Caduceus router/Civilis
  paths remain unchanged during Phase 1.
- Risks: provider terms/data retention (documented; local-only fail-closed);
  free quotas changing (discovery config + startup status; allowlists for
  providers without pricing); latency/availability on cloud lanes (fallback to
  local queue; retry budget); Node service resource use (loopback, bounded
  cache/body/stream); duplicate session key logic avoided via router preview;
  stale vendor metadata not trusted.

## 7. Open confirm-gate items (resolved defaults above; owner may override)

1. Architecture: dedicated `:8285` overflow proxy (recommended) vs extend
   existing `:20129` router vs OmniRoute auto-free wrapper.
2. Phase-1 providers: OpenRouter + Groq + Gemini; Cloudflare/NVIDIA deferred;
   Mistral excluded.
3. Phase-1 protocol: `/v1/chat/completions` first; `/v1/responses`/Civilis
   deferred.
4. Privacy: `X-Caduceus-Privacy: local-only` + Officina path tag; untagged
   `local-first` requests cloud-eligible only when all local slots busy.
5. Account handling: support pre-provisioned accounts keyed by `quota_scope`;
   no signup automation; no key-rotation quota assumptions.
6. Stage 2/Stage 3 activations remain gated on scratch measurements; cache_ram
   increase only after host headroom check.

Awaiting owner confirmation (PIPELINE CONFIRM GATE) before implementation.
