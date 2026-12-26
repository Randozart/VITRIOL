// Pure policy helpers for the Caduceus local-first free overflow proxy.
// No sockets, files, timers or environment mutation here: the executable
// wrapper in caduceus-overflow.mjs owns those, so every rule below is unit
// testable with fake clocks and documents.

export const DEFAULT_PORT = 8285;
export const DEFAULT_LOCAL_ALIAS = "Lapis Occultus";
export const SUPPORTED_FREE_PROVIDERS = Object.freeze([
  "openrouter",
  "groq",
  "gemini",
]);
export const PROVIDER_PRIORITY_DEFAULT = Object.freeze([
  "openrouter",
  "groq",
  "gemini",
]);
export const CONTEXT_RESERVE_TOKENS = 8192;
export const DEFAULT_MAX_COOLDOWN_MS = 26 * 3600_000;
export const MAX_LOCAL_WAIT_MS = 5000;

/** Validate optional local_wait_ms (integer 0..MAX_LOCAL_WAIT_MS; default 0). */
export function normalizeLocalWaitMs(value) {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_LOCAL_WAIT_MS) {
    throw new RangeError(
      `local_wait_ms must be an integer 0..${MAX_LOCAL_WAIT_MS}`,
    );
  }
  return n;
}

// ── model namespace ──────────────────────────────────────────────────────

/**
 * Classify a requested model id.
 * - local-first / local alias => { kind: "local" }
 * - cloud-free-<provider>/<model> => { kind: "explicit", provider, model }
 * - cloud-free-auto => { kind: "auto" }
 */
export function parseModelId(model, localAlias = DEFAULT_LOCAL_ALIAS) {
  const raw = typeof model === "string" ? model.trim() : "";
  if (!raw) return { kind: "invalid", reason: "missing model" };
  if (raw === "local-first" || raw === localAlias) return { kind: "local" };
  if (raw === "cloud-free-auto") return { kind: "auto" };
  if (!raw.startsWith("cloud-free-")) {
    return { kind: "invalid", reason: `unsupported model ${raw}` };
  }
  const rest = raw.slice("cloud-free-".length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) {
    return { kind: "invalid", reason: `malformed cloud-free model ${raw}` };
  }
  const provider = rest.slice(0, slash).toLowerCase();
  let modelId = rest.slice(slash + 1);
  if (!SUPPORTED_FREE_PROVIDERS.includes(provider)) {
    return {
      kind: "invalid",
      reason: `provider ${provider} is not a phase-1 free provider`,
    };
  }
  if (
    provider === "openrouter" &&
    (modelId === "free" || modelId === "openrouter/free")
  ) {
    modelId = "openrouter/free";
  }
  return { kind: "explicit", provider, model: modelId, virtualId: raw };
}

export function virtualModelId(provider, model) {
  return `cloud-free-${provider}/${model}`;
}

// ── privacy header ───────────────────────────────────────────────────────

/**
 * Parse X-Caduceus-Privacy. Missing/empty = allow; exact local-only (any case)
 * = local-only; any other non-empty value is invalid (400, never cloud).
 */
export function parsePrivacyHeader(value) {
  if (value == null) return "allow";
  const text = Array.isArray(value) ? value.join(",") : String(value);
  const trimmed = text.trim().toLowerCase();
  if (!trimmed) return "allow";
  if (trimmed === "local-only") return "local-only";
  return "invalid";
}

/** Return headers without any X-Caduceus-Privacy spelling. */
export function stripPrivacyHeader(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === "x-caduceus-privacy") continue;
    out[k] = v;
  }
  return out;
}

// ── request helpers ──────────────────────────────────────────────────────

export function requestHasTools(body) {
  if (!body || typeof body !== "object") return false;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const fns = Array.isArray(body.functions) ? body.functions : [];
  return tools.length > 0 || fns.length > 0;
}

/** Coarse token estimate for context-fit filtering (not billing). */
export function estimateTokens(body) {
  let text;
  try {
    text = JSON.stringify(body ?? {});
  } catch {
    text = "";
  }
  return Math.max(1, Math.ceil(text.length / 4));
}

export function contextFits(candidate, estTokens) {
  const ctx = Number(
    candidate?.contextWindow ?? candidate?.context_length ?? 0,
  );
  if (!Number.isFinite(ctx) || ctx <= 0) return true;
  return estTokens + CONTEXT_RESERVE_TOKENS <= ctx;
}

// ── discovery normalizers ────────────────────────────────────────────────

function numericZero(value) {
  if (value === undefined || value === null || value === "") return false;
  const n = Number(value);
  return Number.isFinite(n) && n === 0;
}

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function rowsFrom(doc) {
  if (Array.isArray(doc)) return doc;
  for (const key of ["data", "models"]) {
    if (Array.isArray(doc?.[key])) return doc[key];
  }
  return [];
}

function toolCapableFromOpenRouter(record) {
  const params = Array.isArray(record.supported_parameters)
    ? record.supported_parameters
    : [];
  if (params.includes("tools") || params.includes("tool_choice")) return true;
  const caps = record.capabilities;
  return caps?.tool_calling === true || caps?.tools?.enabled === true;
}

export function normalizeOpenRouterModels(
  doc,
  { includeFreeRouter = true } = {},
) {
  const out = [];
  for (const record of rowsFrom(doc)) {
    if (!record || typeof record !== "object") continue;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id) continue;
    const pricing = record.pricing ?? record.cost ?? {};
    if (!numericZero(pricing.prompt) || !numericZero(pricing.completion))
      continue;
    const outputs = record.architecture?.output_modalities;
    if (
      Array.isArray(outputs) &&
      outputs.length > 0 &&
      !outputs.includes("text")
    )
      continue;
    out.push({
      provider: "openrouter",
      model: id,
      virtualId: virtualModelId("openrouter", id),
      contextWindow: asNumber(record.context_length ?? record.contextWindow),
      toolCapable: toolCapableFromOpenRouter(record),
      free: true,
      meta: false,
    });
  }
  if (includeFreeRouter) {
    out.push({
      provider: "openrouter",
      model: "openrouter/free",
      virtualId: virtualModelId("openrouter", "free"),
      contextWindow: 0,
      toolCapable: true,
      free: true,
      meta: true,
    });
  }
  out.sort((a, b) => {
    if (a.meta !== b.meta) return a.meta ? 1 : -1;
    if (a.contextWindow !== b.contextWindow)
      return b.contextWindow - a.contextWindow;
    return a.model.localeCompare(b.model);
  });
  return out;
}

export function normalizeGroqModels(doc, { freeModels = [] } = {}) {
  const allow = new Set(
    freeModels.map((m) => String(m).trim()).filter(Boolean),
  );
  const out = [];
  for (const record of rowsFrom(doc)) {
    const id =
      typeof record === "string"
        ? record.trim()
        : typeof record?.id === "string"
          ? record.id.trim()
          : "";
    if (!id || !allow.has(id)) continue;
    out.push({
      provider: "groq",
      model: id,
      virtualId: virtualModelId("groq", id),
      contextWindow: asNumber(record?.context_length ?? record?.contextWindow),
      // Groq's free allowlist is curated for agent/tool overflow; explicit
      // capability metadata wins when present.
      toolCapable:
        record?.capabilities?.tool_calling === false
          ? false
          : record?.capabilities?.tools?.enabled === false
            ? false
            : true,
      free: true,
      meta: false,
    });
  }
  out.sort((a, b) => a.model.localeCompare(b.model));
  return out;
}

export function normalizeGeminiModels(doc, { freeModels = [] } = {}) {
  const allow = new Set(
    freeModels
      .map((m) =>
        String(m)
          .replace(/^models\//, "")
          .trim(),
      )
      .filter(Boolean),
  );
  const out = [];
  for (const record of rowsFrom(doc)) {
    const raw =
      typeof record === "string"
        ? record
        : typeof record?.id === "string"
          ? record.id
          : typeof record?.name === "string"
            ? record.name
            : "";
    const id = raw.replace(/^models\//, "").trim();
    if (!id || !allow.has(id)) continue;
    out.push({
      provider: "gemini",
      model: id,
      virtualId: virtualModelId("gemini", id),
      contextWindow: asNumber(
        record?.context_length ??
          record?.inputTokenLimit ??
          record?.contextWindow,
      ),
      toolCapable: true,
      free: true,
      meta: false,
    });
  }
  out.sort((a, b) => a.model.localeCompare(b.model));
  return out;
}

// ── reset / cooldown arithmetic ──────────────────────────────────────────

function getHeader(headers, name) {
  if (!headers) return null;
  const lower = name.toLowerCase();
  if (typeof headers.get === "function")
    return headers.get(name) ?? headers.get(lower);
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
  }
  return null;
}

export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value == null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.max(0, seconds * 1000);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
}

export function parseResetHeaderMs(value, nowMs = Date.now()) {
  if (value == null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  const num = Number(text);
  if (Number.isFinite(num)) {
    // Epoch milliseconds vs seconds vs relative seconds; OpenRouter emits ms.
    if (num > 10_000_000_000) return Math.max(0, num - nowMs);
    if (num > 1_000_000_000) return Math.max(0, num * 1000 - nowMs);
    return Math.max(0, num * 1000);
  }
  const duration = parseDurationMs(text);
  return duration;
}

/** Parse Groq-style reset durations ("2m59.56s", "7.66s", "1h2m"). */
export function parseDurationMs(text) {
  if (typeof text !== "string" || !text.trim()) return undefined;
  const value = text.trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi;
  let total = 0;
  let matched = false;
  let m;
  while ((m = re.exec(value))) {
    matched = true;
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    total +=
      n * (u === "ms" ? 1 : u === "s" ? 1000 : u === "m" ? 60_000 : 3_600_000);
  }
  return matched ? total : undefined;
}

function tzParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return parts;
}

function tzOffsetMs(ms, timeZone) {
  const p = tzParts(ms, timeZone);
  const asUtc = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

export function nextUtcMidnightMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
}

export function nextPacificMidnightMs(nowMs = Date.now()) {
  const timeZone = "America/Los_Angeles";
  const p = tzParts(nowMs, timeZone);
  // Local midnight of the next day, converted using the offset at that target.
  let guess = Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0);
  const off1 = tzOffsetMs(guess, timeZone);
  guess = Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0) - off1;
  const off2 = tzOffsetMs(guess, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0) - off2;
}

export function nextDailyResetMs(provider, nowMs = Date.now()) {
  if (provider === "gemini") return nextPacificMidnightMs(nowMs);
  return nextUtcMidnightMs(nowMs);
}

function clampCooldown(ms, maxMs = DEFAULT_MAX_COOLDOWN_MS) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 1_000;
  return Math.min(Math.max(1_000, Math.round(n)), maxMs);
}

function parseHintFromBody(text, nowMs) {
  if (typeof text !== "string" || !text) return undefined;
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = null;
  }
  const meta = doc?.error?.metadata ?? doc?.metadata ?? {};
  const candidates = [
    doc?.retry_after,
    doc?.error?.retry_after,
    meta.retry_after,
    doc?.reset_seconds,
    doc?.error?.reset_seconds,
    doc?.reset_at,
    doc?.error?.reset_at,
    meta.reset_at,
  ];
  for (const value of candidates) {
    if (typeof value === "number" || typeof value === "string") {
      if (typeof value === "string" && /^\d{4}-/.test(value)) {
        const at = Date.parse(value);
        if (Number.isFinite(at)) return Math.max(0, at - nowMs);
      } else {
        const n = Number(value);
        if (Number.isFinite(n) && n >= 0) return n * 1000;
      }
    }
  }
  return undefined;
}

/**
 * Classify a non-2xx provider response into retry policy + cooldown.
 * Returns { retryable, retryClass, cooldownMs, reason, invalidModel }.
 */
export function classifyFailure({
  provider,
  status,
  headers,
  bodyText = "",
  nowMs = Date.now(),
  attempt = 1,
  maxCooldownMs = DEFAULT_MAX_COOLDOWN_MS,
  authCooldownMs = 3_600_000,
  creditCooldownMs = 21_600_000,
} = {}) {
  const retryAfter = parseRetryAfterMs(
    getHeader(headers, "retry-after"),
    nowMs,
  );
  const resetHeader = parseResetHeaderMs(
    getHeader(headers, "x-ratelimit-reset"),
    nowMs,
  );
  const resetReq = parseDurationMs(
    getHeader(headers, "x-ratelimit-reset-requests"),
  );
  const resetTok = parseDurationMs(
    getHeader(headers, "x-ratelimit-reset-tokens"),
  );
  const headerHints = [retryAfter, resetHeader, resetReq, resetTok].filter(
    (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
  );
  const bodyHint = parseHintFromBody(bodyText, nowMs);
  if (typeof bodyHint === "number") headerHints.push(bodyHint);
  const bestHint = headerHints.length ? Math.max(...headerHints) : undefined;

  if (status === 429) {
    let cooldownMs = bestHint;
    if (cooldownMs === undefined) {
      const dailyHint = /daily|per day|requests per day|free[- ]model/i.test(
        bodyText,
      );
      cooldownMs = dailyHint
        ? Math.max(1_000, nextDailyResetMs(provider, nowMs) - nowMs)
        : 60_000;
    }
    return {
      retryable: true,
      retryClass: "rate_limit",
      cooldownMs: clampCooldown(cooldownMs, maxCooldownMs),
      reason: "HTTP 429 rate limit",
      invalidModel: false,
    };
  }
  if (status === 402) {
    const transient = /in_flight_budget|rate.?limit|try again|retry/i.test(
      bodyText,
    );
    const cooldownMs =
      transient && bestHint !== undefined
        ? bestHint
        : /in_flight_budget/i.test(bodyText)
          ? 60_000
          : creditCooldownMs;
    return {
      retryable: true,
      retryClass: "credit",
      cooldownMs: clampCooldown(cooldownMs, maxCooldownMs),
      reason: "HTTP 402 credit/budget exhausted",
      invalidModel: false,
    };
  }
  if (status === 401 || status === 403) {
    return {
      retryable: true,
      retryClass: "auth",
      cooldownMs: clampCooldown(authCooldownMs, maxCooldownMs),
      reason: `HTTP ${status} auth/budget failure`,
      invalidModel: false,
    };
  }
  if (status === 404) {
    return {
      retryable: true,
      retryClass: "model_invalid",
      cooldownMs: 6 * 3_600_000,
      reason: "HTTP 404 model not offered",
      invalidModel: true,
    };
  }
  if (status === 400 || status === 422) {
    return {
      retryable: false,
      retryClass: "caller_error",
      cooldownMs: 0,
      reason: `HTTP ${status} caller error`,
      invalidModel: false,
    };
  }
  if (status === 408 || (status >= 500 && status < 600)) {
    const backoff = Math.min(
      300_000,
      15_000 * Math.max(1, 2 ** Math.min(attempt - 1, 4)),
    );
    return {
      retryable: true,
      retryClass: "transient",
      cooldownMs: clampCooldown(
        backoff + Math.floor(Math.random() * 500),
        maxCooldownMs,
      ),
      reason: `HTTP ${status} transient upstream`,
      invalidModel: false,
    };
  }
  return {
    retryable: false,
    retryClass: "other",
    cooldownMs: 0,
    reason: `HTTP ${status}`,
    invalidModel: false,
  };
}

// ── persistent cooldown / invalid state ──────────────────────────────────

export function emptyCooldownState() {
  return { schema: 1, scopes: {}, invalidModels: {}, updatedAt: 0 };
}

export function pruneCooldownState(state, nowMs = Date.now()) {
  const next = emptyCooldownState();
  next.updatedAt = nowMs;
  for (const [key, rec] of Object.entries(state?.scopes ?? {})) {
    if (rec && Number(rec.until) > nowMs) next.scopes[key] = rec;
  }
  for (const [key, until] of Object.entries(state?.invalidModels ?? {})) {
    if (Number(until) > nowMs) next.invalidModels[key] = Number(until);
  }
  return next;
}

export function scopeKeyFor(provider, account) {
  const scope =
    String(
      account?.quotaScope ??
        account?.quota_scope ??
        account?.projectId ??
        account?.project_id ??
        account?.scope ??
        "default",
    ).trim() || "default";
  return `${provider}:${scope}`;
}

export function modelKey(provider, model) {
  return `${provider}/${model}`;
}

export function isScopeCooling(state, key, nowMs = Date.now()) {
  const rec = state?.scopes?.[key];
  return !!(rec && Number(rec.until) > nowMs);
}

export function isModelInvalid(state, provider, model, nowMs = Date.now()) {
  const until = state?.invalidModels?.[modelKey(provider, model)];
  return typeof until === "number" && until > nowMs;
}

export function recordScopeCooldown(
  state,
  key,
  { until, reason, retryClass, status },
  nowMs = Date.now(),
) {
  const next = pruneCooldownState(state, nowMs);
  const prev = state?.scopes?.[key];
  const mergedUntil = prev
    ? Math.max(Number(prev.until) || 0, Number(until) || 0)
    : Number(until) || 0;
  next.scopes[key] = {
    until: mergedUntil,
    reason: reason ?? "",
    retryClass: retryClass ?? "",
    status: status ?? 0,
    updatedAt: nowMs,
  };
  return next;
}

export function recordInvalidModel(
  state,
  provider,
  model,
  until,
  nowMs = Date.now(),
) {
  const next = pruneCooldownState(state, nowMs);
  next.invalidModels[modelKey(provider, model)] = Math.max(
    Number(next.invalidModels[modelKey(provider, model)] ?? 0),
    Number(until) || 0,
  );
  return next;
}

// ── account expansion / candidate selection ──────────────────────────────

export function providerAccounts(provider, providerConfig) {
  const raw = Array.isArray(providerConfig?.accounts)
    ? providerConfig.accounts
    : [];
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (!a || typeof a !== "object") continue;
    const id = String(a.id ?? `acct-${i + 1}`).trim() || `acct-${i + 1}`;
    const quotaScope =
      provider === "openrouter"
        ? String(a.quota_scope ?? a.quotaScope ?? "global").trim() || "global"
        : String(
            a.quota_scope ?? a.quotaScope ?? a.project_id ?? a.projectId ?? id,
          ).trim() || id;
    out.push({
      id,
      credentialEnv: String(a.credential_env ?? a.credentialEnv ?? "").trim(),
      quotaScope,
      projectId: a.project_id ?? a.projectId ?? undefined,
      baseUrl:
        a.base_url ?? providerConfig?.base_url ?? providerConfig?.baseUrl,
      enabled: a.enabled !== false,
    });
  }
  return out;
}

export function candidatesFromCatalog({
  catalog,
  providers,
  cooldownState,
  nowMs = Date.now(),
  explicit = null,
  requestBody = null,
  stickyVirtualId = null,
  priority = PROVIDER_PRIORITY_DEFAULT,
} = {}) {
  const useTools = requestHasTools(requestBody);
  const est = requestBody ? estimateTokens(requestBody) : 0;
  const accountsByProvider = new Map();
  for (const provider of SUPPORTED_FREE_PROVIDERS) {
    const cfg = providers?.[provider];
    if (!cfg || cfg.enabled === false) continue;
    const accounts = providerAccounts(provider, cfg);
    if (accounts.length === 0) continue;
    accountsByProvider.set(provider, accounts);
  }
  const rows = Array.isArray(catalog) ? catalog : [];
  const out = [];
  for (const row of rows) {
    if (!row || row.provider === undefined || row.model === undefined) continue;
    if (!SUPPORTED_FREE_PROVIDERS.includes(row.provider)) continue;
    if (
      explicit &&
      (row.provider !== explicit.provider || row.model !== explicit.model)
    ) {
      continue;
    }
    if (useTools && !row.toolCapable) continue;
    if (!contextFits(row, est)) continue;
    if (isModelInvalid(cooldownState, row.provider, row.model, nowMs)) continue;
    const accounts = accountsByProvider.get(row.provider) ?? [];
    for (const account of accounts) {
      const scopeKey = scopeKeyFor(row.provider, account);
      if (isScopeCooling(cooldownState, scopeKey, nowMs)) continue;
      out.push({
        ...row,
        accountId: account.id,
        quotaScope: account.quotaScope,
        scopeKey,
        credentialEnv: account.credentialEnv,
        baseUrl: account.baseUrl,
      });
    }
  }
  const providerRank = new Map(priority.map((p, i) => [p, i]));
  out.sort((a, b) => {
    const pa = providerRank.has(a.provider) ? providerRank.get(a.provider) : 99;
    const pb = providerRank.has(b.provider) ? providerRank.get(b.provider) : 99;
    if (pa !== pb) return pa - pb;
    if (!!a.meta !== !!b.meta) return a.meta ? 1 : -1;
    if ((a.contextWindow ?? 0) !== (b.contextWindow ?? 0)) {
      return (b.contextWindow ?? 0) - (a.contextWindow ?? 0);
    }
    if (a.model !== b.model) return a.model.localeCompare(b.model);
    return a.accountId.localeCompare(b.accountId);
  });
  if (stickyVirtualId) {
    const idx = out.findIndex((c) => c.virtualId === stickyVirtualId);
    if (idx > 0) {
      const [pick] = out.splice(idx, 1);
      out.unshift(pick);
    }
  }
  return out;
}

export function maskSecret(value) {
  const text = String(value ?? "");
  return text.length <= 4 ? "***" : `...${text.slice(-4)}`;
}

export function redactStatus(status) {
  // Status objects are built metadata-only by the proxy; this helper exists as
  // a final guard and removes any accidental credential/prompt-shaped keys.
  const forbidden = /key|token|secret|authorization|prompt|completion|body/i;
  const walk = (value, depth = 0) => {
    if (depth > 6) return "[depth]";
    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (
          forbidden.test(k) &&
          typeof v === "string" &&
          k !== "tokenCount" &&
          k !== "tokens"
        ) {
          continue;
        }
        out[k] = walk(v, depth + 1);
      }
      return out;
    }
    return value;
  };
  return walk(status);
}
