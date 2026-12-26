# REPORT — Local-first Caduceus free overflow + Stage 1/3 slow-decode status

Date: 2026-12-26 12:56 CET. Plan:
`.opencode/plans/2026-12-26-1235-local-first-overflow-and-decode-plan.md`.
Status: **core Stages 0, 2, 3, 4, 5 implemented and live (non-engine);
Stage 1 slow-decode GPU gates remain blocked on an idle window** because
both production engines hold the cards.

## Commits

- `63fa55a` router: additive read-only `POST /route/preview` endpoint for
  local-first overflow (returns route/reason/affinity/free_slots/total_slots/
  local_down/session_ref; no affinity/lease/placement/counter/log/state
  mutations); 5 state tests + HTTP test; Python router suite now 60 tests;
  docs updated. Router restarted live; live preview returned
  `{"route":"local","reason":"explicit","affinity":false,"free_slots":3,
  "total_slots":4,"local_down":false,"session_ref":"dc6e4dee0692bb2a",
  "est_tokens":1}`.
- `d24f22a` caduceus: new loopback `officina/scripts/caduceus-overflow.mjs`
  + pure `caduceus-overflow-lib.mjs` + 42 tests (lib 25, proxy 17).
  Implements:
  - `local-first` local proxy to VITRIOL :8279 with spill only when
    `/route/preview` reports all local slots occupied/leased + no affinity;
    preview-unreachable fails safe to local; all-cloud cooling falls back to
    local queue; explicit `cloud-free-*` all-cooling returns 503.
  - `cloud-free-openrouter/<model>`, `cloud-free-groq/<model>`,
    `cloud-free-gemini/<model>`, `cloud-free-auto`; OpenRouter zero-price
    filter + `openrouter/free` meta alias lower priority; Groq/Gemini
    allowlists; provider-specific cache/discovery with stale-if-error;
    deferred/excluded Mistral/Cloudflare/NVIDIA not advertised.
  - quota-scoped persistent cooldowns (OpenRouter UTC day, Gemini midnight
    Pacific, Groq reset headers, 402 credit/auth/404 invalid/400 caller/5xx
    transient classification; same-scope accounts share bucket, distinct
    scopes rotate); retries only before first streamed byte.
  - `X-Caduceus-Privacy: local-only` fail-closed (local queue/503; explicit
    cloud 422; invalid value 400); header stripped before local/cloud
    forwarding; metadata-only logs/status/cache mode 600.
  - `/v1/chat/completions` + alias; `/v1/responses` 501 deferred; health,
    models, status, metrics.
- `aaa1266` officina: local-first privacy/path tag
  (`_shared/privacy-policy.ts`, `OFFICINA_LOCAL_ONLY_PATHS`, provider
  request header injection), adaptive-router all-slot spill gate
  (`decideTier` keeps local whenever `freeSlots > 0` and not stalled;
  legacy absent freeSlots preserved; parity fixture updated), config knob,
  example config `officina/scripts/caduceus-overflow.example.json`,
  user unit template `scripts/systemd/vitriol-caduceus-overflow.service`,
  docs `docs/CADUCEUS_OVERFLOW.md` + `docs/CONFIG_REFERENCE.md`, research
  note committed.
- Follow-up test additions: exact invariant-named tests added in
  `scripts/test_vitriol_router.py` and
  `officina/scripts/caduceus-overflow-lib.test.mjs` / `.test.mjs`.

## Verification

- `scripts/verify-fast.sh --no-engine`: **PASS** — Python 66 tests (router
  60), check-vitriol-static PASS, TUI 119 tests, TUI warnings 0/0, TUI clippy
  0/0, router quality 16 observed/0 new.
- Officina full Vitest suite: **192 passed | 4 skipped (196 files); 2033
  passed | 24 skipped** (including overflow lib/proxy 42 tests, adaptive
  router, privacy, config).
- `officina/node_modules/.bin/tsc --noEmit`: clean.
- Targeted after exact-name test additions: overflow tests 42 passed; router
  preview state tests 9 passed.
- Engine CPU/build: no engine changes in this plan; prior slow-decode Stage 3
  build (`307632a`) remains verified 13/13 CPU tests.

## Live rollout (non-engine)

- Backup: `/scratch/vitriol-preserve-20261226-125414-overflow-rollout`
  (mode 700; env mode 600; SHA256SUMS; router.toml/affinity/log/accounts/
  prefs).
- `~/.vitriol/officina/env`: `OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE`
  changed 0.65 → 0; existing overflow env otherwise preserved.
- `vitriol-router.service` restarted (PID new, active); `/health` ok;
  `/route/preview` live verified.
- Installed `~/.vitriol/officina/caduceus-overflow.json` (mode 600 from
  example) and `~/.config/systemd/user/vitriol-caduceus-overflow.service`
  (symlink enabled), started `vitriol-caduceus-overflow.service` active
  (PID 3593944, node v22.23.2, loopback :8285).
- Live `/health` ok; `/overflow/status` shows providers enabled but
  `credential_present: false` / `error: "missing credential"` for
  OpenRouter/Groq/Gemini (no keys in env); catalog 0; local model
  `local-first` exposed by `/v1/models`. No paid/provider calls made.
- Live privacy smoke: explicit `cloud-free-openrouter/free/free/model:free`
  + `X-Caduceus-Privacy: local-only` → HTTP 422 `local_only_policy`;
  invalid privacy value → HTTP 400 `invalid_privacy_policy`; no upstream
  calls; log/status contain no secrets/prompts.
- Existing services remain active: vitriol-router, vitriol-caduceus-overflow,
  vitriol-caduceus, vitriol-caduceus-router, civilis-gateway.
- Providers remain unconfigured in env (OPENROUTER_API_KEY, GROQ_API_KEY,
  GEMINI_API_KEY missing); supplying pre-provisioned keys + enabling accounts
  in config is the only remaining operator step for cloud overflow. No
  signup automation and no paid overage providers enabled.

## Stage 1 blocked items (idle GPU window)

Production engines still hold both cards (GPU1 PID 2887997 :8281, GPU0 PID
2890057 :8280). Not run:
- Stage 0 `scripts/test-decode-contention.sh` [decode-diag] capture;
- Stage 2 `scripts/test-idle-slot-offload.sh` cache_idle_slots trial +
  profile activation if PASS;
- Stage 3 scratch prefill-quantum table at 0/128/64/32 + optional profile
  enable decision.

No production engine was stopped/restarted; no checkpoints/backups deleted.
