# Caduceus local-first free overflow (`cloud-free-*`)

Date: 2026-12-26. Plan:
`.opencode/plans/2026-12-26-1235-local-first-overflow-and-decode-plan.md`.
Research: `.opencode/plans/2026-12-26-1117-caduceus-free-overflow-research.md`.

## What it is

`officina/scripts/caduceus-overflow.mjs` is an additive loopback
OpenAI-compatible proxy (default `127.0.0.1:8285`). Existing services are
untouched:

- local front door: `vitriol-router` `127.0.0.1:8279` (GPU1 :8281 + GPU0 :8280)
- OmniRoute gateway `127.0.0.1:20128`
- Caduceus reroute router `127.0.0.1:20129`
- Civilis Responses gateway `127.0.0.1:20133`

It provides:

- local-first routing for model `local-first` (or the local alias) through
  `vitriol-router`'s additive read-only `POST /route/preview`;
- overflow only when all four local slots are processing/leased AND the
  request has no local affinity/cache;
- a free-only remote tier under virtual model IDs:
  - `cloud-free-openrouter/<model>` (including `cloud-free-openrouter/free` →
    OpenRouter's `openrouter/free` meta-router)
  - `cloud-free-groq/<model>`
  - `cloud-free-gemini/<model>`
  - `cloud-free-auto` (aggregate pool)
- provider-specific model discovery, quota-scoped circuit breaking, sticky
  lane preference, and fail-closed privacy.

## Routing

`POST /v1/chat/completions` (and `/chat/completions`) accepts OpenAI chat
payloads. `local-first` calls `POST /route/preview` on the VITRIOL router:

- free local slot → forward local (rewrites body model to `local_alias`);
- unexpired local affinity while all slots busy → forward local (queue);
- all four slots processing/leased + no affinity → try free cloud lanes;
- local-only privacy → always local; never cloud;
- all cloud lanes cooling/failing before first byte on an overflow request →
  fall back to local queue; explicit `cloud-free-*` returns HTTP 503.

Bounded local wait (opt-in): `local_wait_ms` (integer `0..5000`, default `0`)
lets a `local-first` request whose preview says `all_slots_busy` poll
`/route/preview` for up to that many milliseconds before taking the cloud
overflow path. If a local slot/affinity appears inside the deadline it is
forwarded locally; otherwise the existing overflow behavior runs. `0`
preserves immediate spill. `X-Caduceus-Privacy: local-only` never waits for or
uses cloud (it always stays on the local path). Preview remains read-only and
now also reports additive `busy_slots` alongside `free_slots`/`total_slots`.

Retries happen only before the first response byte reaches the client.
`/v1/responses` is phase-2 (currently returns 501).

## Providers (phase 1)

- **OpenRouter** (`OPENROUTER_API_KEY`): discovery reads public
  `https://openrouter.ai/api/v1/models` and admits only entries with numeric
  zero prompt+completion pricing and text output. `toolCapable` comes from
  `supported_parameters` (`tools`/`tool_choice`). Free limits: 20 RPM, 50 RPD
  below $10 lifetime credits or 1000 RPD at ≥$10; fallback lists containing a
  paid model would bill paid, so this proxy never sends a paid fallback.
- **Groq** (`GROQ_API_KEY`): `/models` has no pricing; only model IDs in the
  configured `free_models` allowlist are admitted. Limits are organization
  scoped; reset headers (`retry-after`, `x-ratelimit-reset-requests/-tokens`)
  drive cooldowns.
- **Gemini** (`GEMINI_API_KEY`): OpenAI-compatible base
  `https://generativelanguage.googleapis.com/v1beta/openai`; only configured
  `free_models` allowlist entries are admitted. Limits are per project, not per
  key; RPD resets at midnight Pacific.
- **Deferred/excluded**: Cloudflare Workers AI (10k Neurons/day, Workers Paid
  overage), NVIDIA NIM (free quota not independently verified), Mistral (Free
  mode has no API usage; 402/2314). Account signup automation is not supported.

## Quota circuit breaker

State is persisted atomically at `state_file` (schema 1, mode 600). Scope keys
are `provider:quota_scope` (OpenRouter defaults to one `global` scope; Groq org;
Gemini project). Accounts sharing a `quota_scope` share cooldown state —
rotating keys in one account/project does not multiply quota. Multiple
distinct configured scopes can rotate.

- 429: honors `Retry-After`, `X-RateLimit-Reset`,
  `x-ratelimit-reset-requests/-tokens`, and body reset hints; provider daily
  fallback uses UTC midnight (OpenRouter) or Pacific midnight (Gemini). Daily
  caps are bounded by `max_cooldown_ms`.
- 402: classified as credit/budget; never retried as free on the same scope;
  next healthy provider lane is tried.
- 401/403: auth/budget cooldown (configurable); 404 marks the model invalid and
  tries the next candidate; 400/422 returns caller error immediately; 5xx and
  network timeouts use short backoff.

## Privacy

Send `X-Caduceus-Privacy: local-only` on a request to forbid cloud routing for
that request. The header is stripped before forwarding to local or cloud
upstreams. Any other non-empty value is rejected with 400. A `local-first`
request with `local-only` queues locally even when all slots are busy; a local
unavailable result returns HTTP 503. Explicit `cloud-free-*` with `local-only`
returns HTTP 422 without any cloud call.

Officina sessions can tag project paths via `OFFICINA_LOCAL_ONLY_PATHS`
(comma/colon separated prefixes or simple `*`/`**` globs, `~` expands to HOME),
for example:

```bash
OFFICINA_LOCAL_ONLY_PATHS="~/Desktop/Projects/eenmanszaak,/tmp/private-client"
```

The Caduceus provider extension injects the privacy header per request for
matching session cwd.

## Run / verify

```bash
mkdir -p ~/.vitriol/officina
cp officina/scripts/caduceus-overflow.example.json \
   ~/.vitriol/officina/caduceus-overflow.json
chmod 600 ~/.vitriol/officina/caduceus-overflow.json

# fake providers / offline tests:
cd officina
./node_modules/.bin/vitest run \
  scripts/caduceus-overflow-lib.test.mjs \
  scripts/caduceus-overflow.test.mjs

# live user unit (after backing up config/env):
# systemctl --user enable --now vitriol-caduceus-overflow.service
```

Provider credentials are read from env names declared in each account's
`credential_env`; `~/.vitriol/officina/env` can be loaded by the user unit.
Missing credentials leave that provider disabled in `/overflow/status` while
local-first still works. Never commit keys to config or logs.

Status/observability: `GET /health`, `GET /v1/models`, `GET /overflow/status`
(redacted), `GET /metrics`, metadata log `~/.vitriol/officina/caduceus-overflow.log`.
Cache/state/log files are written mode 600; no prompt text, completions or keys
are logged.
