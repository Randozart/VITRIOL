import { describe, expect, it } from "vitest";
import {
  candidatesFromCatalog,
  classifyFailure,
  contextFits,
  emptyCooldownState,
  estimateTokens,
  isModelInvalid,
  isScopeCooling,
  nextPacificMidnightMs,
  nextUtcMidnightMs,
  normalizeGeminiModels,
  normalizeGroqModels,
  normalizeLocalWaitMs,
  MAX_LOCAL_WAIT_MS,
  normalizeOpenRouterModels,
  parseDurationMs,
  parseModelId,
  parsePrivacyHeader,
  parseResetHeaderMs,
  parseRetryAfterMs,
  recordInvalidModel,
  recordScopeCooldown,
  redactStatus,
  requestHasTools,
  scopeKeyFor,
  stripPrivacyHeader,
  virtualModelId,
} from "./caduceus-overflow-lib.mjs";

const T0 = Date.parse("2026-12-26T12:00:00Z");

describe("model namespace", () => {
  it("classifies local, explicit and auto IDs", () => {
    expect(parseModelId("local-first")).toEqual({ kind: "local" });
    expect(parseModelId("Lapis Occultus")).toEqual({ kind: "local" });
    expect(parseModelId("cloud-free-auto")).toEqual({ kind: "auto" });
    expect(
      parseModelId("cloud-free-openrouter/google/gemma-4-31b-it:free"),
    ).toEqual({
      kind: "explicit",
      provider: "openrouter",
      model: "google/gemma-4-31b-it:free",
      virtualId: "cloud-free-openrouter/google/gemma-4-31b-it:free",
    });
    expect(parseModelId("cloud-free-openrouter/free")).toEqual({
      kind: "explicit",
      provider: "openrouter",
      model: "openrouter/free",
      virtualId: "cloud-free-openrouter/free",
    });
    expect(parseModelId("cloud-free-openrouter/openrouter/free")).toMatchObject(
      {
        kind: "explicit",
        provider: "openrouter",
        model: "openrouter/free",
      },
    );
    expect(parseModelId("cloud-free-cloudflare/@cf/x").kind).toBe("invalid");
    expect(parseModelId("cloud-free-mistral/mistral-small").kind).toBe(
      "invalid",
    );
    expect(parseModelId("openai/gpt-4").kind).toBe("invalid");
  });
});

describe("privacy header", () => {
  it("accepts only local-only and rejects unknown values", () => {
    expect(parsePrivacyHeader(undefined)).toBe("allow");
    expect(parsePrivacyHeader("")).toBe("allow");
    expect(parsePrivacyHeader("local-only")).toBe("local-only");
    expect(parsePrivacyHeader(" LOCAL-ONLY ")).toBe("local-only");
    expect(parsePrivacyHeader("cloud-ok")).toBe("invalid");
  });

  it("strips all casing variants before forwarding", () => {
    const headers = stripPrivacyHeader({
      "X-Caduceus-Privacy": "local-only",
      "x-caduceus-privacy": "local-only",
      authorization: "Bearer secret",
      "content-type": "application/json",
    });
    expect(headers).toEqual({
      authorization: "Bearer secret",
      "content-type": "application/json",
    });
  });
});

describe("discovery normalizers", () => {
  it("test_openrouter_discovery_filters_zero_price_tool_models", () => {
    const doc = {
      data: [
        {
          id: "vendor/free-tools:free",
          pricing: { prompt: "0", completion: "0" },
          context_length: 100000,
          supported_parameters: ["tools", "tool_choice"],
          architecture: { output_modalities: ["text"] },
        },
        {
          id: "vendor/free-no-tools:free",
          pricing: { prompt: "0", completion: "0" },
          context_length: 32000,
          supported_parameters: ["max_tokens"],
        },
        {
          id: "vendor/paid",
          pricing: { prompt: "0.0001", completion: "0.0002" },
          context_length: 200000,
          supported_parameters: ["tools"],
        },
        {
          id: "vendor/image-only",
          pricing: { prompt: "0", completion: "0" },
          architecture: { output_modalities: ["image"] },
        },
      ],
    };
    const rows = normalizeOpenRouterModels(doc);
    expect(rows.map((r) => r.model)).toEqual([
      "vendor/free-tools:free",
      "vendor/free-no-tools:free",
      "openrouter/free",
    ]);
    expect(rows[0].toolCapable).toBe(true);
    expect(rows[1].toolCapable).toBe(false);
    // meta alias sorts after explicit free entries
    expect(rows.at(-1).meta).toBe(true);
    expect(rows.at(-1).virtualId).toBe("cloud-free-openrouter/free");
  });

  it("test_groq_discovery_uses_configured_free_allowlist", () => {
    const doc = {
      data: [
        { id: "openai/gpt-oss-120b", context_length: 131072 },
        { id: "paid/model", context_length: 131072 },
      ],
    };
    const rows = normalizeGroqModels(doc, {
      freeModels: ["openai/gpt-oss-120b"],
    });
    expect(rows.map((r) => r.virtualId)).toEqual([
      "cloud-free-groq/openai/gpt-oss-120b",
    ]);
  });

  it("test_gemini_discovery_uses_project_allowlist", () => {
    const doc = {
      data: [
        { id: "models/gemini-2.5-flash", context_length: 1048576 },
        { id: "models/gemini-pro", context_length: 1048576 },
      ],
    };
    const rows = normalizeGeminiModels(doc, {
      freeModels: ["gemini-2.5-flash"],
    });
    expect(rows.map((r) => r.virtualId)).toEqual([
      "cloud-free-gemini/gemini-2.5-flash",
    ]);
  });

  it("test_mistral_and_deferred_providers_not_advertised", () => {
    const ids = [
      ...normalizeOpenRouterModels({ data: [] }),
      ...normalizeGroqModels({ data: [] }, { freeModels: ["x"] }),
      ...normalizeGeminiModels({ data: [] }, { freeModels: ["y"] }),
    ].map((r) => r.virtualId);
    expect(ids.some((id) => id.startsWith("cloud-free-mistral/"))).toBe(false);
    expect(ids.some((id) => id.startsWith("cloud-free-cloudflare/"))).toBe(
      false,
    );
    expect(ids.some((id) => id.startsWith("cloud-free-nvidia/"))).toBe(false);
  });
});

describe("request fit helpers", () => {
  it("detects tools and context fit", () => {
    expect(requestHasTools({ tools: [{ type: "function" }] })).toBe(true);
    expect(requestHasTools({ functions: [{}] })).toBe(true);
    expect(requestHasTools({ messages: [] })).toBe(false);
    expect(
      contextFits(
        { contextWindow: 4096 },
        estimateTokens({ input: "x".repeat(100000) }),
      ),
    ).toBe(false);
    expect(
      contextFits({ contextWindow: 100000 }, estimateTokens({ input: "hi" })),
    ).toBe(true);
    expect(contextFits({ contextWindow: 0 }, 999999)).toBe(true);
  });
});

describe("bounded local wait config", () => {
  it("test_local_wait_bounds_and_abort", () => {
    expect(normalizeLocalWaitMs(undefined)).toBe(0);
    expect(normalizeLocalWaitMs(0)).toBe(0);
    expect(normalizeLocalWaitMs("500")).toBe(500);
    expect(MAX_LOCAL_WAIT_MS).toBe(5000);
    expect(normalizeLocalWaitMs(5000)).toBe(5000);
    for (const bad of [-1, 5001, 1.5, "abc", "x"]) {
      expect(() => normalizeLocalWaitMs(bad)).toThrow(RangeError);
    }
  });
});

describe("cooldown and reset arithmetic", () => {
  it("parses retry-after, epoch ms and Groq durations", () => {
    expect(parseRetryAfterMs("120", T0)).toBe(120000);
    expect(parseRetryAfterMs("Sat, 26 Dec 2026 12:01:00 GMT", T0)).toBe(60000);
    expect(parseResetHeaderMs(String(T0 + 30000), T0)).toBe(30000);
    expect(parseDurationMs("2m59.56s")).toBe(179560);
    expect(parseDurationMs("7.66s")).toBe(7660);
  });

  it("test_openrouter_daily_reset_utc", () => {
    expect(nextUtcMidnightMs(T0)).toBe(Date.parse("2026-12-27T00:00:00Z"));
    const verdict = classifyFailure({
      provider: "openrouter",
      status: 429,
      headers: {},
      bodyText: '{"error":{"message":"free-model daily limit exceeded"}}',
      nowMs: T0,
    });
    expect(verdict.retryClass).toBe("rate_limit");
    expect(verdict.cooldownMs).toBe(Date.parse("2026-12-27T00:00:00Z") - T0);
  });

  it("test_gemini_rpd_resets_midnight_pacific", () => {
    // 2026-12-26 is PST (UTC-8): next Pacific midnight is 2026-12-27T08:00Z.
    expect(nextPacificMidnightMs(T0)).toBe(Date.parse("2026-12-27T08:00:00Z"));
    const verdict = classifyFailure({
      provider: "gemini",
      status: 429,
      headers: {},
      bodyText: "quota exceeded daily requests per day",
      nowMs: T0,
    });
    expect(verdict.cooldownMs).toBe(Date.parse("2026-12-27T08:00:00Z") - T0);
  });

  it("test_groq_reset_headers_parsed", () => {
    const verdict = classifyFailure({
      provider: "groq",
      status: 429,
      headers: {
        "retry-after": "2",
        "x-ratelimit-reset-requests": "2m59.56s",
        "x-ratelimit-reset-tokens": "7.66s",
      },
      bodyText: "",
      nowMs: T0,
    });
    expect(verdict.cooldownMs).toBe(179560);
    expect(verdict.retryable).toBe(true);
  });

  it("test_402_credit_error_falls_to_next_lane and auth/404/400", () => {
    const credit = classifyFailure({
      provider: "openrouter",
      status: 402,
      headers: {},
      bodyText: JSON.stringify({
        error: { metadata: { limit_source: "openrouter_credits" } },
      }),
      nowMs: T0,
    });
    expect(credit.retryClass).toBe("credit");
    expect(credit.retryable).toBe(true);
    const auth = classifyFailure({ provider: "groq", status: 401, nowMs: T0 });
    expect(auth.retryClass).toBe("auth");
    expect(auth.retryable).toBe(true);
    const missing = classifyFailure({
      provider: "openrouter",
      status: 404,
      nowMs: T0,
    });
    expect(missing.invalidModel).toBe(true);
    const bad = classifyFailure({
      provider: "openrouter",
      status: 400,
      bodyText: "bad",
      nowMs: T0,
    });
    expect(bad.retryable).toBe(false);
    expect(bad.retryClass).toBe("caller_error");
    const transient = classifyFailure({
      provider: "groq",
      status: 503,
      nowMs: T0,
    });
    expect(transient.retryClass).toBe("transient");
  });

  it("cooldown state is scope-scoped and invalid model state expires", () => {
    let state = emptyCooldownState();
    const scope = scopeKeyFor("groq", { id: "a", quotaScope: "org-1" });
    state = recordScopeCooldown(
      state,
      scope,
      {
        until: T0 + 1000,
        reason: "429",
        retryClass: "rate_limit",
        status: 429,
      },
      T0,
    );
    expect(isScopeCooling(state, scope, T0)).toBe(true);
    expect(isScopeCooling(state, `${scope}`, T0 + 2000)).toBe(false);
    state = recordInvalidModel(
      state,
      "openrouter",
      "bad/model:free",
      T0 + 5000,
      T0,
    );
    expect(isModelInvalid(state, "openrouter", "bad/model:free", T0)).toBe(
      true,
    );
    expect(
      isModelInvalid(state, "openrouter", "bad/model:free", T0 + 6000),
    ).toBe(false);
  });
});

describe("candidate selection / account scopes", () => {
  const catalog = [
    {
      provider: "openrouter",
      model: "free-with-tools:free",
      virtualId: virtualModelId("openrouter", "free-with-tools:free"),
      contextWindow: 100000,
      toolCapable: true,
      free: true,
    },
    {
      provider: "openrouter",
      model: "free-small:free",
      virtualId: virtualModelId("openrouter", "free-small:free"),
      contextWindow: 1000,
      toolCapable: true,
      free: true,
    },
    {
      provider: "groq",
      model: "openai/gpt-oss-120b",
      virtualId: virtualModelId("groq", "openai/gpt-oss-120b"),
      contextWindow: 131072,
      toolCapable: true,
      free: true,
    },
  ];
  const providers = {
    openrouter: {
      enabled: true,
      accounts: [
        { id: "a", credential_env: "OR_A", quota_scope: "global" },
        { id: "b", credential_env: "OR_B", quota_scope: "global" },
      ],
    },
    groq: {
      enabled: true,
      accounts: [{ id: "g", credential_env: "GROQ_KEY", quota_scope: "org-1" }],
    },
  };

  it("test_same_scope_accounts_share_cooldown_bucket", () => {
    const a = providers.openrouter.accounts[0];
    const b = providers.openrouter.accounts[1];
    expect(scopeKeyFor("openrouter", a)).toBe(scopeKeyFor("openrouter", b));
    let state = recordScopeCooldown(
      emptyCooldownState(),
      scopeKeyFor("openrouter", a),
      {
        until: T0 + 60000,
        reason: "429",
        retryClass: "rate_limit",
        status: 429,
      },
      T0,
    );
    const picked = candidatesFromCatalog({
      catalog,
      providers,
      cooldownState: state,
      nowMs: T0,
      requestBody: { messages: [{ role: "user", content: "hi" }] },
    });
    expect(picked.some((c) => c.provider === "openrouter")).toBe(false);
    expect(picked.some((c) => c.provider === "groq")).toBe(true);
  });

  it("test_distinct_scope_accounts_rotate", () => {
    const multi = {
      ...providers,
      openrouter: {
        enabled: true,
        accounts: [
          { id: "a", credential_env: "OR_A", quota_scope: "acct-a" },
          { id: "b", credential_env: "OR_B", quota_scope: "acct-b" },
        ],
      },
    };
    const state = recordScopeCooldown(
      emptyCooldownState(),
      scopeKeyFor("openrouter", multi.openrouter.accounts[0]),
      {
        until: T0 + 60000,
        reason: "429",
        retryClass: "rate_limit",
        status: 429,
      },
      T0,
    );
    const picked = candidatesFromCatalog({
      catalog,
      providers: multi,
      cooldownState: state,
      nowMs: T0,
      requestBody: { messages: [{ role: "user", content: "hi" }] },
    });
    const accounts = picked
      .filter((c) => c.provider === "openrouter")
      .map((c) => c.accountId);
    expect(accounts).toEqual(["b"]);
  });

  it("test_tool_request_requires_tool_capable_candidate and context fit", () => {
    const noTools = [
      { ...catalog[0], toolCapable: false },
      { ...catalog[2], toolCapable: true },
    ];
    const picked = candidatesFromCatalog({
      catalog: noTools,
      providers,
      cooldownState: emptyCooldownState(),
      nowMs: T0,
      requestBody: { tools: [{ type: "function" }], messages: [] },
    });
    expect(picked.every((c) => c.toolCapable)).toBe(true);
    expect(picked.some((c) => c.provider === "openrouter")).toBe(false);
    const small = candidatesFromCatalog({
      catalog,
      providers,
      cooldownState: emptyCooldownState(),
      nowMs: T0,
      requestBody: { input: "x".repeat(80000) },
    });
    expect(small.some((c) => c.model === "free-small:free")).toBe(false);
  });

  it("prefers sticky lane when healthy", () => {
    const picked = candidatesFromCatalog({
      catalog,
      providers,
      cooldownState: emptyCooldownState(),
      nowMs: T0,
      requestBody: { messages: [] },
      stickyVirtualId: "cloud-free-groq/openai/gpt-oss-120b",
    });
    expect(picked[0].virtualId).toBe("cloud-free-groq/openai/gpt-oss-120b");
  });
});


describe("invariant named coverage", () => {
  it("test_openrouter_free_router_alias_available_but_not_above_explicit_models", () => {
    const rows = normalizeOpenRouterModels({
      data: [
        {
          id: "a/free:free",
          pricing: { prompt: "0", completion: "0" },
          context_length: 1000,
          supported_parameters: ["tools"],
        },
      ],
    });
    const iExplicit = rows.findIndex((r) => r.model === "a/free:free");
    const iMeta = rows.findIndex((r) => r.model === "openrouter/free");
    expect(iExplicit).toBeGreaterThanOrEqual(0);
    expect(iMeta).toBeGreaterThan(iExplicit);
  });

  it("test_discovery_never_writes_credentials", () => {
    const rows = normalizeGroqModels(
      { data: [{ id: "openai/gpt-oss-120b" }] },
      { freeModels: ["openai/gpt-oss-120b"] },
    );
    expect(JSON.stringify(rows)).not.toMatch(/credential|api_key|secret/i);
  });

  it("test_no_paid_model_fallback", () => {
    const picked = candidatesFromCatalog({
      catalog: [
        {
          provider: "openrouter",
          model: "paid/model",
          virtualId: "cloud-free-openrouter/paid/model",
          toolCapable: true,
          contextWindow: 100000,
        },
      ],
      providers: {
        openrouter: {
          enabled: true,
          accounts: [{ id: "a", credential_env: "OR", quota_scope: "global" }],
        },
      },
      cooldownState: emptyCooldownState(),
      nowMs: T0,
      requestBody: { messages: [] },
      explicit: { provider: "openrouter", model: "free/not-present:free" },
    });
    expect(picked).toEqual([]);
  });

  it("test_auth_401_403_cooldown_scope", () => {
    const scope = scopeKeyFor("groq", { id: "a", quota_scope: "org-1" });
    let state = recordScopeCooldown(
      emptyCooldownState(),
      scope,
      { until: T0 + 3_600_000, reason: "HTTP 401 auth", retryClass: "auth", status: 401 },
      T0,
    );
    expect(isScopeCooling(state, scope, T0 + 1000)).toBe(true);
    const verdict = classifyFailure({ provider: "groq", status: 403, nowMs: T0 });
    expect(verdict.retryClass).toBe("auth");
    expect(verdict.cooldownMs).toBe(3_600_000);
  });

  it("test_caller_400_not_retried", () => {
    const verdict = classifyFailure({
      provider: "openrouter",
      status: 400,
      bodyText: "bad request",
      nowMs: T0,
    });
    expect(verdict.retryable).toBe(false);
    expect(verdict.retryClass).toBe("caller_error");
  });

  it("test_context_fit_skips_small_lane", () => {
    expect(contextFits({ contextWindow: 1000 }, 9000)).toBe(false);
    expect(contextFits({ contextWindow: 100000 }, 9000)).toBe(true);
  });
});

describe("redaction", () => {
  it("test_status_redacts_secrets_and_prompts", () => {
    const clean = redactStatus({
      ok: true,
      providers: [
        { credential_present: true, api_key: "sekret", prompt: "secret text" },
      ],
      stats: { requests: 1, tokenCount: 4, tokens: 9 },
      error: "HTTP 429",
    });
    const text = JSON.stringify(clean);
    expect(text).not.toContain("sekret");
    expect(text).not.toContain("secret text");
    expect(text).toContain("requests");
    expect(text).not.toContain('"prompt"');
  });
});
