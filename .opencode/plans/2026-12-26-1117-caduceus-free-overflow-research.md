# RESEARCH — Caduceus free overflow engines (`cloud-free-*`) with local-first routing

Date: 2026-12-26 11:17 CET. Scope: research only (no code or live-state
changes). Proposed follow-up plan to be written only after owner confirmation.

## Question

Wire Caduceus to treat free OpenAI-compatible inference tiers as overflow
remote engines (`cloud-free-*`) with automatic free-model discovery and
HTTP 429/402 circuit breaking, while keeping local `vitriol-server` slots
(GPU1 :8281 + GPU0 :8280, fronted by `vitriol-router` :8279) as the primary
zero-latency path. Add a privacy guardrail (`X-Caduceus-Privacy: local-only`
or session/project tag). Do not automate account signups.

## Live topology and ownership (observed 2026-12-26 11:10-11:17 CET)

- `vitriol-router.service`: user Python router `scripts/vitriol-router.py` on
  `127.0.0.1:8279`; two upstreams `gpu1` (:8281, priority 0, uncapped) and
  `gpu0` (:8280, priority 1, SM cap 0.65), 2 × 184,320 slots each = 4 local
  slots. It owns session affinity, preferred/overflow placement, leases and
  KV-port transfers. Its `/router/status` exposes upstream slot tables,
  reserved counts, placements/leases counts, counters and recent decisions;
  it does not expose the affinity session map or a route-preview endpoint.
- `vitriol-caduceus.service`: user unit `~/.vitriol/vendor/omniroute`
  (OmniRoute 3.8.53) `serve --headless --port 20128`, loopback only,
  `~/.config/systemd/user/vitriol-caduceus.service`.
- `vitriol-caduceus-router.service`: `officina/scripts/caduceus-router.mjs`
  on `127.0.0.1:20129`, a Node reverse proxy in front of OmniRoute 20128.
  It walks requested model → configured fallbacks, parks failures and never
  retries after streaming bytes start.
- `civilis-gateway.service`: Rust `civilis` (`~/Desktop/Projects/caduceus-standalone`,
  HEAD `4f35275`) on `127.0.0.1:20133` with
  `CADUCEUS_VITRIOL_URL=http://127.0.0.1:8279`,
  `CADUCEUS_VITRIOL_MODEL=Lapis Occultus`. Civilis is a separate Rust
  Responses gateway with routes `ChatGpt`, `Go`, `Vitriol` plus combined
  alias `civilis-vitriol`; it has no Caduceus cloud catalog route.
- `~/.vitriol/officina/env` has overflow armed:
  `OFFICINA_OVERFLOW=1`, `OFFICINA_OVERFLOW_CLOUD=free`,
  `OFFICINA_OVERFLOW_QUEUE_MS=1500`,
  `OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE=0.65`,
  `OFFICINA_OVERFLOW_FREE_ONLY=1`, plus free-provider API keys. Contains
  `OFFICINA_CADUCEUS_API_KEY` and provider keys (never printed).
- `~/.vitriol/officina/caduceus-prefs.json`: `free_only: true`,
  `per_owner: 8`, `max_candidates: 48`, `fallback:
  ["opencode-go/deepseek-v4.1-flash"]`, 66 hidden models.
- `~/.vitriol/officina/accounts.json`: 123 accounts. Entries for
  `openrouter`, `groq`, `gemini`, `mistral`, `nvidia` exist but
  `enabled: false`; `cloudflare-ai` is `enabled: true` with only
  `CLOUDFLARE_AI_API_KEY` env (no account ID, no live models).
- Live OmniRoute `/v1/models?prefix=alias` returned 697 rows. Owners include
  `aihorde` 134, `devin-cli-agentic` 127, `opencode-go` 104,
  `cloudflare-playground` 20, `agnes` 26, `agentrouter` 25, `glm` 21,
  `cohere` 16, `baseten` 16, `api-airforce` 7, `bytez` 3, `freeinference` 2,
  etc. Zero direct `openrouter`, `groq`, `nvidia`, or `cloudflare-ai` rows
  were present; `google`/`mistral` hits were other owners (`cloudflare-playground`,
  `api-airforce`, `duckduckgo-web`).
- Live engines: GPU1 PID 2887997 :8281, GPU0 PID 2890057 :8280; router active
  on :8279; all loopback.

## Existing capabilities (repo evidence)

### Caduceus proxy (`officina/scripts/caduceus-router.mjs`, `caduceus-router-lib.mjs`)

Already present:
- Ordered candidate walk (`candidateOrder`), requested model first, then
  `fallbacks`; `candidateOrder` drops parked lanes.
- Retryable statuses: `401, 403, 404, 408, 410, 429, 500, 502, 503, 504, 529`.
- Quota hint parser (`parseQuotaHint`) for `retry_after`, `reset_at`,
  `reset_seconds`; park cap `CADUCEUS_ROUTER_MAX_PARK_S` default 900 s
  (`DEFAULT_MAX_PARK_S`), persisted atomically in
  `~/.vitriol/officina/caduceus-router-state.json`.
- Pre-first-byte retry only; mid-stream reset emits SSE terminal error; no
  retry after bytes forwarded.
- `/health`, `/park` management, `x-caduceus-router` response header.
- Optional decision-model lane choice (metadata only; Gemini or local small
  model), disabled live (`decision.enabled=false`).

Gaps relative to this request:
- It is **only** a gateway proxy: no local VITRIOL tier, no local slot
  capacity/affinity check, no `cloud-free-*` model namespace or provider
  discovery.
- Cooldown key is only the model id, not provider/account/quota scope or
  reset cause. All HTTP errors ≥400 park a lane; a daily RPD 429 can be
  capped to 900 s (too short to respect next-day reset), while 400/403 can
  be treated as lane park rather than caller/auth error.
- No per-provider reset semantics (RPM vs RPD vs RPH, per-project or
  per-account scope, provider-specific reset timezone), no 402 credit-limit
  classification, no request-level circuit breaker across parallel clients.

### Officina adaptive router (`officina/.pi/extensions/adaptive-router/`)

Already present:
- Turn-boundary tier decision (`overflow.ts:decideTier`), free-only overflow
  (`free_only` / `OFFICINA_OVERFLOW_CLOUD=free`), cloud budget, hysteresis
  (`minDwell`, `maxSwitches`, return idle/token budget), failover on local
  down, peer slot arbitration, privacy classifier (`classifyTurn` detects
  secrets/PII in the latest prompt; sensitive/confidential never leave local).
- Free catalog discovery from cached `~/.vitriol/officina/caduceus-models.json`
  using `toolCandidates`; probe-weighted ordering from `gateway-health`;
  background cloud probes (single leader lease, 6/min, 2000/day) publish
  cooling/invalid/context-limit marks; local provider health cooldowns.

Gaps relative to this request:
- It is an **Officina/Pi extension**, not a Caduceus HTTP gateway. Direct
  Codex/Civilis/HTTP clients do not get this policy.
- **Local-first is not "all 4 slots saturated"**: `localBusy` in
  `adaptive-router/overflow.ts` treats `processing > 0`, `deferred > 0`,
  `queueWaitMs >= 1500`, `stalled`, or `gpuLoad >= 0.85` as busy. With the
  merged 4-slot VITRIOL router, one active slot can spill to cloud while
  free local slots exist.
- Live `OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE=0.65` deliberately promotes
  "hard" turns to free cloud even when local is idle — contrary to a strict
  local-primary policy (must be set to 0 or scoped off for this behavior).
- No `X-Caduceus-Privacy: local-only` header or project/session tag input;
  privacy is heuristic on the last prompt only.
- Cloud candidate pool is limited by `_shared/caduceus-catalog.ts`
  `FREE_OWNER_RANK` (15 owners only). Missing direct owners:
  `openrouter`, `groq`, `gemini`, `nvidia`, `cloudflare-ai`, `mistral`.
  `COSTLESS_OWNERS` includes `cloudflare-playground` but not
  `cloudflare-ai`. `toolCandidates` requires explicit zero pricing or a
  known-costless owner, and requires `capabilities.tool_calling === true`
  (or `capabilities.tools.enabled === true`); OpenRouter's public catalog
  uses `supported_parameters: ["tools", ...]`, not necessarily the same
  shape unless normalized by OmniRoute.
- `caduceus-prefs.json` only has one fallback lane and hidden models; no
  free provider accounts enabled for OpenRouter/Groq/Gemini/NVIDIA/Mistral.
- `cloud-probe` loads lanes from `caduceus-state.json` and probes 1 token
  through :20128; it only knows lanes already in the catalog and uses its
  own cooldown ceiling (doesn't distinguish RPD reset).

### OmniRoute vendor (installed 3.8.53, `~/.vitriol/vendor/omniroute`)

Already present (could be reused or wrapped):
- Built-in provider definitions and executors for `openrouter`, `groq`,
  `gemini`, `nvidia`, `mistral`, `cloudflare-ai` (OpenAI-compatible
  requests, model listings, validation; `cloudflare-ai` requires
  `providerSpecificData.accountId`; `openrouter` uses
  `https://openrouter.ai/api/v1/chat/completions`, `groq` registry exists).
- Free-model catalog data (`open-sse/config/freeModelCatalog.data.ts`),
  strict zero-cost filter (`open-sse/services/autoCombo/strictZeroCostFilter.ts`),
  free-tier catalog, provider error rules, quota/resilience/lockout
  machinery, OpenRouter free-window local tracker
  (`open-sse/services/openrouterFreeWindow.ts`: 20 RPM, 50/day vs 1000/day
  at ≥$10 purchased, in-memory per-account bucket, corrected from headers),
  `auto/best-free` and `auto/coding:free` combo models exposed live.
- Vendor metadata has stale/optimistic claims (e.g. OpenRouter free note
  says 200 RPD; Mistral free note says Experiment tier; actual official
  pages may differ) — do not treat vendor freeNote as authoritative.
- Vendor `/v1/models` rows do not uniformly include pricing (110 of 425
  cached rows had pricing, none `cost`); free models are often identified by
  provider/account metadata rather than `pricing.prompt == "0"`.

### Civilis (`~/Desktop/Projects/caduceus-standalone`, HEAD `4f35275`)

- Rust Axum Responses gateway, routes `ChatGpt`, `Go`, `Vitriol`; local alias
  `civilis-vitriol` maps to `CADUCEUS_VITRIOL_URL` (:8279). It scopes
  provider replay per route and states quota/upstream errors stay with the
  selected model. No cloud-free route; adding one requires preserving
  replay/tool-call/response continuity across providers (existing plan
  `.opencode/plans/2026-12-22-094413-caduceus-dispatch-civilis.md` warns
  against unqualified fallback across Responses/tool loops).

## Provider facts (verified official docs, accessed 2026-12-26)

| Provider | OpenAI surface | Free/quota facts | Automation implications |
|---|---|---|---|
| OpenRouter | `https://openrouter.ai/api/v1`; public model catalog `GET /api/v1/models` includes `pricing`, `supported_parameters`, `context_length`; `:free` variants and `openrouter/free` meta-router (selects available free model, filters tool/vision/structured capability, returns `model` used) | Free variants: **20 RPM**; **50 requests/day** if <$10 all-time credits, **1000/day** at ≥$10 (docs note 9-credit rounding); 429 carries `X-RateLimit-*` / `Retry-After` sometimes; `GET /api/v1/key` reports `free_model_daily_requests` and budgets; `402` credit, `403` budget; rate limits are global capacity/account limits, extra accounts/keys do not bypass | Free fallback arrays with paid models **bill paid models**; only list `:free` or use `openrouter/free` alone. Mid-stream rate limit arrives as SSE `finish_reason:"error"` not HTTP 429. Public API returned 491 models / 18 zero-prompt+completion rows on 2026-12-26 (including `:free` variants). |
| Groq | `https://api.groq.com/openai/v1` (OpenAI compatibility) | Official rate-limit docs: RPM/RPD/TPM/TPD, plus ITPM/OTPM; limits apply at **organization** level, not key; `429`; headers `retry-after`, `x-ratelimit-limit-requests` (RPD), `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests`, `x-ratelimit-limit-tokens` (TPM), etc.; Free Plan table lists per-model caps (e.g. `openai/gpt-oss-120b` 10 RPM / 100 RPD / 8K TPM / 200K TPD; `qwen/qwen3.8-27b` 10 / 100 / 8K / 200K); cached tokens do not count toward token limits | `/v1/models` generally has no pricing field; classify via verified free-plan model list/quota config, not `pricing==0`. Do not assume key rotation multiplies quota (org-level). Honor `retry-after`/reset headers. |
| Google AI Studio / Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/` (OpenAI compatibility, docs) | Free tier; rate limits are **RPM / TPM / RPD**, applied **per project, not per API key**, limits vary by model; RPD quotas reset at **midnight Pacific time**; check live limits in AI Studio dashboard | `/models` has no price field; classify as free-tier provider with per-project quota and Pacific-midnight reset, not UTC. Key rotation within one project does not help. Verify current free-tier model list/limits live. |
| Cloudflare Workers AI | OpenAI chat completions at `https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1`; account ID + API token required; Responses only for GPT-OSS 120B/20B and non-streaming; `options.rejectIfBusy` top-level field | **10,000 Neurons/day free**, resets **00:00 UTC**; Workers Free stops when exceeded; Workers Paid bills overage at $0.011/1,000 neurons; some models require Workers Paid plan (listed on official pricing page); text-generation rate limit 300 RPM standard, paid models 20 RPM standard billing / 50 RPM prepaid AI Gateway credits | Not a "zero-price model" — it is a daily free allowance, and Workers Paid can bill overage. Must not auto-enable paid overage without explicit opt-in; account is metered per account/model. Cloudflare Docs last updated 2026-12-24. |
| Mistral | OpenAI-compatible API exists for paid plans | Official usage-limits page (2026-12): Free mode includes monthly Vibe/Studio allowance but **no API usage**; API keys fail with **HTTP 402 code 2314** until pay-as-you-go prepaid credits or Pro/Max/Team plan | Exclude Mistral from autonomous free pool by default; treat as paid/credits provider; vendor freeNote is stale. |
| NVIDIA NIM | OpenAI-compatible model APIs at `docs.api.nvidia.com/nim/reference/models-1` (75+ chat models listed) | Official docs list models/API but inspected reference page did not state per-account free quota; OmniRoute catalog claims "free dev access ~40 RPM, 70+ models" and requires API key | Provider credentials only for now; verify free quota/rate limits and data policy from NVIDIA account before admitting automatically. Do not claim guaranteed free quota from second-hand metadata. |

Important general finding: **standard OpenAI `/v1/models` does not define a
pricing schema.** Only OpenRouter's public `/api/v1/models` exposes
`pricing.prompt/completion` and `supported_parameters`. A generic
"`pricing.prompt == 0`" filter would discover nothing for Groq/Gemini/
Cloudflare/NVIDIA/Mistral and would mis-classify Cloudflare's neuron
allowance. Discovery must be provider-specific: provider metadata + fetched
model IDs + capability fields + quota policy.

## Key design constraints / risks

1. **Quota rotation does not bypass shared pools**: OpenRouter limits are
   global/account capacity, Groq org-level, Google project-level, Cloudflare
   account-level; extra keys in the same account/project do not add quota.
   Do not build "rotation" that assumes otherwise; support multiple
   pre-provisioned credentials/accounts only where provider scopes are
   genuinely independent and permitted. Never automate signups/CAPTCHAs.
2. **JSON/SSE streaming**: only retry before the first byte reaches the
   client; mid-stream 429 arrives as SSE error (OpenRouter); preserve
   `abort`/cancellation and never duplicate generation. Tool-call loops need
   sticky lane affinity; switching providers mid-turn can lose provider-side
   reasoning/replay state.
3. **Local-first policy**: current adaptive-router spills when one local
   slot is processing and complexity promote can spill idle local. New
   policy should spill only when local has **no free slot (4/4
   processing/leased)** AND the request has **no local cache affinity**
   (or explicit overflow model requested), and never when privacy says
   local-only. Cached/affine local requests queue locally.
4. **Privacy**: free tiers often retain/train prompts (OpenRouter free
   models can be logged/trained; Cloudflare/Google have their own terms).
   Enforce `X-Caduceus-Privacy: local-only` (and project/session policy) at
   the router before tier selection; strip the header and any internal
   policy headers before forwarding; fail closed to local queue/error if
   local-only and local unavailable; logs/status metadata only.
5. **412/402/429 classification**: distinguish temporary RPM/TPM (short
   cooldown), daily/period quota (reset time from provider: OpenRouter UTC
   day, Groq RPD headers, Google midnight Pacific, Cloudflare 00:00 UTC),
   auth/credit exhaustion (402 OpenRouter/Mistral; 401/403 auth) and caller
   400. Persist cooldown state with scope + reason + until + source;
   coalesce concurrent requests to an exhausted lane; cap/recheck stale
   state, never hammer.
6. **Provider compatibility for Responses**: `/v1/chat/completions` is the
   common OpenAI surface; `/v1/responses` support differs (Cloudflare only
   GPT-OSS non-stream; OpenRouter has Responses; Groq has Responses API docs
   but compatibility needs qualification). Civilis/Codex speaks Responses;
   phase Responses support after exact-lane qualification or keep
   `cloud-free-*` chat-only first.

## Existing reusable machinery vs custom code

- Reuse existing `caduceus-router-lib.mjs` pure candidate/quota/retry
  helpers and proxy retry semantics where possible; add provider-aware
  cooldown scope and local tier.
- Reuse OmniRoute provider execution/catalog/quota machinery if useful
  (`auto/best-free`, provider definitions, OpenRouter free window tracker,
  strict zero-cost filter), but vendor metadata is stale for Mistral and
  OpenRouter daily caps and lacks local-slot-aware first tier/privacy
  header; do not rely on vendor alone.
- Reuse `adaptive-router` privacy classifier, `gateway-health` facts,
  `cloud-probe` scheduling, and VITRIOL router `/slots`/`/router/status`
  (may need one additive read-only route-preview/capacity helper if exact
  affinity check is required).

## Proposed plan options for confirmation

### Option 1 (recommended): dedicated local-first overflow proxy, `caduceus-overflow` on loopback :8285

- Add `officina/scripts/caduceus-overflow.mjs` + pure lib/tests in this
  repo, loopback :8285 (matches earlier `free-llm-proxy-router` placement
  idea), independent of existing 20128/20129/Civilis services.
- Model space: `cloud-free-openrouter/<model>` (including
  `openrouter/free`), `cloud-free-groq/<model>`,
  `cloud-free-gemini/<model>`, `cloud-free-cloudflare/<model>` (quota
  guard), plus aggregate `cloud-free/auto` and local alias `local-first`
  model. Provider credentials via env/secret store (existing env names:
  `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`,
  `CLOUDFLARE_AI_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` / OmniRoute account
  config for Cloudflare); no literal keys in repo; no signup automation.
- Local tier: proxy to VITRIOL router `http://127.0.0.1:8279`; query local
  capacity/affinity atomically (extend VITRIOL router with a read-only
  preview/capacity endpoint if needed, additive), spill only when 4/4
  occupied + non-cached + privacy safe; otherwise queue local. Alternatively
  initial vertical slice uses `/router/status` `/slots` + leases and known
  session prefix key heuristics; plan will pin exact API.
- Discovery: provider-specific catalog adapters running on timer + cached
  atomically (e.g. 6 h); OpenRouter public models filter zero prompt+completion
  and tool capability (`supported_parameters` includes tools/tool_choice) +
  optional `openrouter/free`; Groq/Gemini/Cloudflare model lists + verified
  free policy config; no inference calls from discovery; fail-soft stale
  cache with age; `GET /v1/models` exposes `cloud-free-*`.
- Circuit breaker: scope-keyed persistent state, 429/402 handling with
  provider-specific reset parsing and jitter; retry next healthy free lane
  before first byte; skip exhausted lanes; fallback to local queue when
  all cloud lanes cooling; metrics/status/log metadata; remote provider
  retry time budget.
- Privacy: `X-Caduceus-Privacy: local-only` + config/file project tag;
  always strip from forwarded headers; local-first fail-closed; test no
  cloud call.
- Tests: pure discovery/quota/cooldown/privacy/placement; fake provider
  HTTP servers for 429/402/header reset, streaming no-retry-after-first-byte,
  discovery refresh/stale, aggregate rotation, local-first 4/4 gate,
  header strip; integration with fake VITRIOL router; docs + example config;
  rollout behind opt-in unit, no changes to production engines; backup
  before enabling keys/config; maybe hook Officina adaptive-router later.

### Option 2: extend existing `caduceus-router.mjs` (20129)

Add local tier and cloud-free adapters inside the existing proxy. Fewer
services and existing test harness, but higher risk to the active gateway
path and its `caduceus/*` fallback semantics; model naming/namespace and
per-request local routing would intermingle with OmniRoute pass-through.
Could still be done in a staged additive mode behind config.

### Option 3: thin wrapper around OmniRoute `auto/best-free` / `auto/coding:free`

Configure `openrouter`, `groq`, `gemini`, `cloudflare-ai` in OmniRoute
(accounts enabled, account ID for Cloudflare), test OmniRoute auto free
routing, and add only a small local-first proxy fronting 8279 and
OmniRoute `auto/best-free`; rely on OmniRoute provider failover/quota
machinery plus our circuit breaker layer. Least custom provider code, but
vendor free metadata has stale claims (Mistral/OpenRouter limits),
Cloudflare overage risk requires config, and we must verify vendor
zero-cost filter / quota behavior live via scratch tests before trusting.
Could be combined with Option 1 (proxy uses OmniRoute as executor for
cloud lanes).

### Option 4: Civilis Rust alias only

Add `cloud-free-*` aliases to Civilis gateway; useful for Codex directly
but separate repo, Responses/tool-loop replay risks, and does not serve
generic Caduceus clients/Officina. Defer unless Codex is the only target.

## Decisions needed from owner at confirm gate

1. Which architecture: Option 1 dedicated :8285 overflow proxy
   (recommended), Option 2 extend :20129 router, Option 3 wrapper over
   OmniRoute auto free combo, or Option 1 proxy + OmniRoute executor?
2. Vertical slice: `/v1/chat/completions` first, or also
   `/v1/responses`/Civilis/Codex in phase 1? Proposed default: chat/completions
   + local-first + discovery/circuit breaker/privacy first; Responses after
   per-provider qualification.
3. Provider scope phase 1: OpenRouter + Groq + Google Gemini + Cloudflare
   (with free-plan/no-overage policy); NVIDIA hold until verified; Mistral
   excluded (no free API usage). Approve Cloudflare only if Workers Free
   (no billed overage) or explicitly allow Paid overage?
4. Virtual model naming and aggregate alias: `cloud-free-<provider>/<model>`
   plus `cloud-free/auto` (and local `local-first`)? Any preferred exact
   names?
5. Local spill rule: confirm strict rule — spill only when all 4 local
   slots are occupied/leased and request has no local affinity; cached /
   local-only requests always stay local (queue). Should explicitly
   requested `cloud-free-*` models bypass local-first (yes, presumably)?
6. Privacy mechanism: confirm `X-Caduceus-Privacy: local-only` header +
   project tag/config for agents (e.g. officina env/cwd policy); require
   header stripped and fail-closed. Should default for untagged requests be
   cloud-eligible or local-only? Proposed default: cloud-eligible only for
   explicit overflow/auto model, local-first always; sensitive classifier
   remains additional guard.
7. Credential handling: use existing env keys in
   `~/.vitriol/officina/env`/secret store, enable provider accounts only
   after confirmation; no automated signups, no key-rotation quota
   assumptions. Any providers with multiple pre-provisioned accounts that
   are allowed to be rotated?

No implementation has started; awaiting CONFIRM GATE.
