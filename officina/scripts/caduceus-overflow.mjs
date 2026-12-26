#!/usr/bin/env node
// Caduceus local-first free-overflow proxy (loopback :8285 by default).
// Additive service: keeps the existing OmniRoute gateway/router/Civilis
// untouched while giving HTTP clients strict local-first routing with a
// cloud-free-* overflow tier, provider-specific discovery, quota-scoped
// circuit breaking and a fail-closed local-only privacy header.

import { createServer } from "node:http";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_PORT,
  DEFAULT_LOCAL_ALIAS,
  SUPPORTED_FREE_PROVIDERS,
  PROVIDER_PRIORITY_DEFAULT,
  candidatesFromCatalog,
  classifyFailure,
  emptyCooldownState,
  isModelInvalid,
  isScopeCooling,
  modelKey,
  normalizeGeminiModels,
  normalizeLocalWaitMs,
  normalizeGroqModels,
  normalizeOpenRouterModels,
  parseModelId,
  parsePrivacyHeader,
  providerAccounts,
  pruneCooldownState,
  recordInvalidModel,
  recordScopeCooldown,
  redactStatus,
  scopeKeyFor,
  stripPrivacyHeader,
  virtualModelId,
} from "./caduceus-overflow-lib.mjs";

const DEFAULT_PROVIDER_ENVS = Object.freeze({
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  gemini: "GEMINI_API_KEY",
});

const DEFAULT_PROVIDER_BASE_URLS = Object.freeze({
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
});

export const DEFAULT_CONFIG = Object.freeze({
  server: { host: "127.0.0.1", port: DEFAULT_PORT },
  local_router_url: "http://127.0.0.1:8279",
  local_alias: DEFAULT_LOCAL_ALIAS,
  catalog_refresh_ms: 6 * 3600_000,
  discovery_timeout_ms: 10_000,
  preview_timeout_ms: 2_000,
  first_byte_timeout_ms: 45_000,
  max_attempts: 6,
  max_cooldown_ms: 26 * 3600_000,
  auth_cooldown_ms: 3_600_000,
  credit_cooldown_ms: 21_600_000,
  sticky_ttl_ms: 15 * 60_000,
  local_wait_ms: 0,
  max_body_bytes: 32 * 1024 * 1024,
  cache_file: join(
    homedir(),
    ".vitriol",
    "officina",
    "caduceus-overflow-models.json",
  ),
  state_file: join(
    homedir(),
    ".vitriol",
    "officina",
    "caduceus-overflow-state.json",
  ),
  log_file: join(homedir(), ".vitriol", "officina", "caduceus-overflow.log"),
  providers: {},
});

function expandHome(value) {
  const text = String(value ?? "");
  if (text === "~") return homedir();
  if (text.startsWith("~/")) return join(homedir(), text.slice(2));
  return text;
}

function mergeProviderConfig(provider, raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const enabled = src.enabled === true;
  let accounts = Array.isArray(src.accounts) ? src.accounts : [];
  if (enabled && accounts.length === 0) {
    accounts = [
      {
        id: `${provider}-default`,
        credential_env: DEFAULT_PROVIDER_ENVS[provider],
        quota_scope: provider === "openrouter" ? "global" : undefined,
      },
    ];
  }
  return {
    enabled,
    base_url: String(
      src.base_url ?? src.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[provider],
    ).replace(/\/+$/, ""),
    accounts,
    free_models: Array.isArray(src.free_models)
      ? src.free_models
      : Array.isArray(src.freeModels)
        ? src.freeModels
        : [],
    include_free_router: src.include_free_router !== false,
    priority: Number.isFinite(Number(src.priority))
      ? Number(src.priority)
      : undefined,
  };
}

export function loadConfig(path, rawOverride = null) {
  let raw = {};
  if (rawOverride) {
    raw = rawOverride;
  } else if (path && existsSync(path)) {
    raw = JSON.parse(readFileSync(path, "utf8"));
  }
  const config = {
    ...DEFAULT_CONFIG,
    ...raw,
    server: { ...DEFAULT_CONFIG.server, ...(raw.server ?? {}) },
    providers: {},
  };
  for (const key of ["cache_file", "state_file", "log_file"]) {
    if (config[key]) config[key] = expandHome(config[key]);
  }
  for (const provider of SUPPORTED_FREE_PROVIDERS) {
    config.providers[provider] = mergeProviderConfig(
      provider,
      raw.providers?.[provider],
    );
  }
  config.local_wait_ms = normalizeLocalWaitMs(config.local_wait_ms);
  if (Array.isArray(raw.provider_priority)) {
    config.provider_priority = raw.provider_priority.filter((p) =>
      SUPPORTED_FREE_PROVIDERS.includes(p),
    );
  } else {
    config.provider_priority = [...PROVIDER_PRIORITY_DEFAULT];
  }
  return config;
}

function atomicWriteJson(path, value) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best effort */
  }
}

function loadCooldownFile(path) {
  try {
    if (!path || !existsSync(path)) return emptyCooldownState();
    const doc = JSON.parse(readFileSync(path, "utf8"));
    if (!doc || doc.schema !== 1) return emptyCooldownState();
    return pruneCooldownState(doc, Date.now());
  } catch {
    return emptyCooldownState();
  }
}

function loadCacheFile(path) {
  try {
    if (!path || !existsSync(path)) return null;
    const doc = JSON.parse(readFileSync(path, "utf8"));
    if (!doc || doc.schema !== 1 || !doc.providers) return null;
    return doc;
  } catch {
    return null;
  }
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(
          Object.assign(new Error("request body too large"), {
            statusCode: 413,
          }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(body.length),
    connection: "close",
    ...extraHeaders,
  });
  res.end(body);
}

function errorJson(message, type, code) {
  return { error: { message, type, code } };
}

function sanitizeLogValue(value) {
  if (value == null) return "";
  const text = String(value);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function clientForwardHeaders(clientHeaders, extra = {}) {
  const hop = new Set([
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "proxy-authorization",
    "proxy-authenticate",
    "te",
    "trailer",
    "accept-encoding",
    "x-caduceus-privacy",
  ]);
  const out = {};
  for (const [k, v] of Object.entries(clientHeaders ?? {})) {
    if (hop.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  out["content-type"] = "application/json";
  return { ...out, ...extra };
}

function buildUpstreamHeaders(clientHeaders, credential, provider, extra = {}) {
  const hop = new Set([
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "proxy-authorization",
    "proxy-authenticate",
    "te",
    "trailer",
    "authorization",
    "api-key",
    "x-api-key",
    "x-goog-api-key",
    "cookie",
    "x-caduceus-privacy",
  ]);
  const out = {};
  for (const [k, v] of Object.entries(clientHeaders ?? {})) {
    if (hop.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  out["content-type"] = "application/json";
  if (credential) out.authorization = `Bearer ${credential}`;
  if (provider === "gemini" && credential) out["x-goog-api-key"] = credential;
  return { ...out, ...extra };
}

function contentStreamForClient(res, response, headersOut) {
  const status = response.status;
  res.writeHead(status, headersOut);
  if (!response.body) {
    res.end();
    return Promise.resolve();
  }
  return (async () => {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } catch {
      // Mid-stream death: never retry after bytes are on the wire.
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    res.end();
  })();
}

export function createOverflowProxy({
  config,
  configPath = null,
  env = process.env,
  fetchImpl = globalThis.fetch.bind(globalThis),
  now = () => Date.now(),
  appendLog = null,
} = {}) {
  const cfg = loadConfig(configPath, config ?? null);
  const state = {
    cooldown: loadCooldownFile(cfg.state_file),
    catalog: [],
    cache: { schema: 1, updatedAt: 0, providers: {} },
    providerStatus: {},
    sticky: new Map(),
    stats: {
      requests: 0,
      local_routed: 0,
      overflow_requests: 0,
      cloud_served: 0,
      cloud_attempts: 0,
      cloud_failures: 0,
      local_fallbacks: 0,
      privacy_rejections: 0,
    },
  };
  for (const provider of SUPPORTED_FREE_PROVIDERS) {
    state.providerStatus[provider] = {
      enabled: cfg.providers[provider]?.enabled === true,
      credential_present: false,
      models: 0,
      fetched_at: null,
      stale: false,
      error: null,
    };
  }

  function log(event) {
    const entry = { service: "caduceus-overflow", ...event };
    if (!cfg.log_file) return;
    try {
      mkdirSync(dirname(cfg.log_file), { recursive: true, mode: 0o700 });
      if (appendLog) {
        appendLog(cfg.log_file, `${JSON.stringify(entry)}\n`);
      } else {
        appendFileSync(cfg.log_file, `${JSON.stringify(entry)}\n`, {
          mode: 0o600,
        });
      }
    } catch {
      /* decoration */
    }
  }

  function saveCooldown() {
    try {
      atomicWriteJson(cfg.state_file, state.cooldown);
    } catch {
      /* decoration */
    }
  }

  function saveCache() {
    try {
      state.cache.updatedAt = now();
      atomicWriteJson(cfg.cache_file, state.cache);
    } catch {
      /* decoration */
    }
  }

  function credentialFor(account) {
    if (!account?.credentialEnv) return "";
    return String(env[account.credentialEnv] ?? "").trim();
  }

  function providerHasCredential(provider) {
    const p = cfg.providers[provider];
    if (!p || p.enabled === false) return false;
    const accounts = providerAccounts(provider, p);
    return accounts.some((a) => credentialFor(a).length > 0);
  }

  function accountBaseUrl(candidate) {
    if (candidate.baseUrl) return String(candidate.baseUrl).replace(/\/+$/, "");
    const p = cfg.providers[candidate.provider];
    return String(
      p?.base_url ?? DEFAULT_PROVIDER_BASE_URLS[candidate.provider],
    ).replace(/\/+$/, "");
  }

  function rebuildCatalog() {
    const rows = [];
    for (const provider of SUPPORTED_FREE_PROVIDERS) {
      const entry = state.cache.providers?.[provider];
      if (!entry || !Array.isArray(entry.rows)) continue;
      rows.push(...entry.rows);
    }
    state.catalog = rows;
  }

  function loadCacheIntoState() {
    const doc = loadCacheFile(cfg.cache_file);
    if (!doc) return;
    const staleAfter = Math.max(cfg.catalog_refresh_ms || 0, 60_000);
    for (const provider of SUPPORTED_FREE_PROVIDERS) {
      const entry = doc.providers?.[provider];
      if (!entry || !Array.isArray(entry.rows)) continue;
      state.cache.providers[provider] = entry;
      const fetchedAt = Number(entry.fetchedAt ?? 0);
      const stale = staleAfter > 0 && now() - fetchedAt > staleAfter;
      state.providerStatus[provider] = {
        enabled: cfg.providers[provider]?.enabled === true,
        credential_present: providerHasCredential(provider),
        models: entry.rows.length,
        fetched_at: fetchedAt || null,
        stale,
        error: null,
      };
    }
    state.cache.updatedAt =
      Number(state.cache.updatedAt || doc.updatedAt || 1) || 1;
    rebuildCatalog();
  }

  async function fetchDiscovery(provider, pcfg, account, key) {
    const urls = [];
    if (
      provider === "gemini" &&
      pcfg.base_url.startsWith(
        "https://generativelanguage.googleapis.com/v1beta/openai",
      )
    ) {
      urls.push(`${pcfg.base_url}/models`);
      urls.push("https://generativelanguage.googleapis.com/v1beta/models");
    } else {
      urls.push(`${pcfg.base_url}/models`);
    }
    let lastErr = null;
    for (const url of urls) {
      const headers = {
        accept: "application/json",
        ...(provider === "gemini" && !url.includes("/openai/")
          ? { "x-goog-api-key": key }
          : { authorization: `Bearer ${key}` }),
      };
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        cfg.discovery_timeout_ms,
      );
      try {
        const res = await fetchImpl(url, {
          headers,
          signal: controller.signal,
        });
        if (!res.ok) {
          lastErr = { error: `HTTP ${res.status}`, status: res.status };
          continue;
        }
        return { doc: await res.json(), error: null };
      } catch (error) {
        lastErr = {
          error:
            error?.name === "AbortError"
              ? "timeout"
              : sanitizeLogValue(error?.message ?? "fetch_error"),
          status: 0,
        };
      } finally {
        clearTimeout(timer);
      }
    }
    return {
      doc: null,
      error: lastErr?.error ?? "fetch_error",
      status: lastErr?.status ?? 0,
    };
  }

  async function refreshProvider(provider) {
    const pcfg = cfg.providers[provider];
    const status = state.providerStatus[provider];
    if (!pcfg || pcfg.enabled === false) {
      status.enabled = false;
      status.credential_present = false;
      return;
    }
    const accounts = providerAccounts(provider, pcfg);
    const account = accounts.find((a) => credentialFor(a).length > 0);
    if (!account) {
      status.enabled = true;
      status.credential_present = false;
      status.error = "missing credential";
      return;
    }
    const key = credentialFor(account);
    const fetched = await fetchDiscovery(provider, pcfg, account, key);
    if (!fetched.doc) {
      status.enabled = true;
      status.credential_present = true;
      status.error = fetched.error;
      const prev = state.cache.providers[provider];
      if (prev) status.stale = true;
      log({
        event: "discovery_failed",
        provider,
        error: fetched.error,
        status: fetched.status,
      });
      return;
    }
    let rows;
    if (provider === "openrouter") {
      rows = normalizeOpenRouterModels(fetched.doc, {
        includeFreeRouter: pcfg.include_free_router !== false,
      });
    } else if (provider === "groq") {
      rows = normalizeGroqModels(fetched.doc, { freeModels: pcfg.free_models });
    } else {
      rows = normalizeGeminiModels(fetched.doc, {
        freeModels: pcfg.free_models,
      });
    }
    const fetchedAt = now();
    state.cache.providers[provider] = { fetchedAt, rows };
    status.enabled = true;
    status.credential_present = true;
    status.models = rows.length;
    status.fetched_at = fetchedAt;
    status.stale = false;
    status.error = null;
    rebuildCatalog();
    log({ event: "discovery_ok", provider, models: rows.length });
  }

  async function refreshAll() {
    await Promise.all(SUPPORTED_FREE_PROVIDERS.map((p) => refreshProvider(p)));
    saveCache();
  }

  function ensureCacheLoaded() {
    if (!state.cache.updatedAt) loadCacheIntoState();
  }

  function stickyKeyFor(sessionRef, modelInfo) {
    if (sessionRef) return sessionRef;
    if (modelInfo?.virtualId) return `model:${modelInfo.virtualId}`;
    return "default";
  }

  function getSticky(key) {
    const entry = state.sticky.get(key);
    if (!entry) return null;
    if (entry.until <= now()) {
      state.sticky.delete(key);
      return null;
    }
    return entry.virtualId;
  }

  function setSticky(key, virtualId) {
    state.sticky.set(key, { virtualId, until: now() + cfg.sticky_ttl_ms });
  }

  function candidatesFor({ modelInfo, body, sessionRef }) {
    const priority = cfg.provider_priority ?? PROVIDER_PRIORITY_DEFAULT;
    const explicit =
      modelInfo.kind === "explicit"
        ? { provider: modelInfo.provider, model: modelInfo.model }
        : null;
    const sticky = getSticky(stickyKeyFor(sessionRef, modelInfo));
    return candidatesFromCatalog({
      catalog: state.catalog,
      providers: cfg.providers,
      cooldownState: state.cooldown,
      nowMs: now(),
      explicit,
      requestBody: body,
      stickyVirtualId: sticky,
      priority,
    });
  }

  async function previewLocal(body, headers, timeoutMs = cfg.preview_timeout_ms) {
    const url = `${cfg.local_router_url.replace(/\/+$/, "")}/route/preview`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: clientForwardHeaders(headers),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const doc = await res.json();
      if (!doc || !["local", "overflow"].includes(doc.route)) return null;
      return doc;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitForLocalSlot(req, res, body, headers, initialPreview) {
    const deadline = now() + cfg.local_wait_ms;
    let last = initialPreview;
    while (now() < deadline) {
      if (res.destroyed || res.writableEnded) return last;
      const remaining = deadline - now();
      const step = Math.max(1, Math.min(50, remaining));
      await new Promise((resolve) => setTimeout(resolve, step));
      if (res.destroyed || res.writableEnded) return last;
      const timeout = Math.min(
        cfg.preview_timeout_ms,
        Math.max(1, deadline - now()),
      );
      const next = await previewLocal(body, headers, timeout);
      if (!next) return last;
      last = next;
      if (next.route === "local" && next.local_down !== true) return next;
      if (next.route === "overflow" && next.reason === "all_slots_busy") {
        continue;
      }
      return next;
    }
    return last;
  }

  async function fetchWithFirstByteTimeout(url, { body, headers }) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      cfg.first_byte_timeout_ms,
    );
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
      clearTimeout(timer);
      return { response, controller };
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  }

  async function forwardLocal(req, res, bodyObj, headers) {
    const localBody = { ...bodyObj, model: cfg.local_alias };
    const url = `${cfg.local_router_url.replace(/\/+$/, "")}${req.url}`;
    let attempt;
    try {
      attempt = await fetchWithFirstByteTimeout(url, {
        body: JSON.stringify(localBody),
        headers: clientForwardHeaders(headers),
      });
    } catch (error) {
      return {
        sent: false,
        error:
          error?.name === "AbortError" ? "local_timeout" : "local_unreachable",
      };
    }
    const { response, controller } = attempt;
    req.once?.("close", () => controller.abort());
    const headersOut = {
      "content-type":
        response.headers.get("content-type") ?? "application/json",
      "x-caduceus-overflow": "local",
    };
    await contentStreamForClient(res, response, headersOut);
    return { sent: true, status: response.status };
  }

  async function attemptCloud(candidate, bodyObj, headers, path) {
    const key = credentialFor(candidate);
    if (!key) return { error: "missing_credential" };
    const url = `${accountBaseUrl(candidate)}/chat/completions`;
    const upstreamBody = { ...bodyObj, model: candidate.model };
    const upstreamHeaders = buildUpstreamHeaders(
      headers,
      key,
      candidate.provider,
    );
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      cfg.first_byte_timeout_ms,
    );
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify(upstreamBody),
        signal: controller.signal,
      });
      clearTimeout(timer);
      return { response, controller, keyPresent: true };
    } catch (error) {
      clearTimeout(timer);
      return {
        error:
          error?.name === "AbortError" ? "first_byte_timeout" : "network_error",
        throwable: error,
      };
    }
  }

  async function serveCloud({
    req,
    res,
    bodyObj,
    headers,
    path,
    candidates,
    origin,
    sessionRef,
  }) {
    let lastFailure = null;
    let attempts = 0;
    for (const candidate of candidates) {
      if (attempts >= cfg.max_attempts) break;
      const nowMs = now();
      if (isScopeCooling(state.cooldown, candidate.scopeKey, nowMs)) continue;
      if (
        isModelInvalid(
          state.cooldown,
          candidate.provider,
          candidate.model,
          nowMs,
        )
      )
        continue;
      const key = credentialFor(candidate);
      if (!key) continue;
      attempts += 1;
      state.stats.cloud_attempts += 1;
      log({
        event: "cloud_attempt",
        provider: candidate.provider,
        model: candidate.model,
        account: candidate.accountId,
        origin,
      });
      const result = await attemptCloud(candidate, bodyObj, headers, path);
      if (result.error) {
        const nowMs = now();
        const verdict = {
          retryable: result.error !== "missing_credential",
          retryClass: "transient",
          cooldownMs: 15_000,
          reason: result.error,
          invalidModel: false,
        };
        state.cooldown = recordScopeCooldown(
          state.cooldown,
          candidate.scopeKey,
          {
            until: nowMs + verdict.cooldownMs,
            reason: verdict.reason,
            retryClass: verdict.retryClass,
            status: 0,
          },
          nowMs,
        );
        saveCooldown();
        state.stats.cloud_failures += 1;
        lastFailure = {
          status: 0,
          body: JSON.stringify(
            errorJson(verdict.reason, "overflow_upstream", 502),
          ),
        };
        log({
          event: "cloud_failure",
          provider: candidate.provider,
          model: candidate.model,
          account: candidate.accountId,
          reason: verdict.reason,
        });
        continue;
      }
      const { response, controller } = result;
      if (response.status >= 400) {
        const text = await response.text().catch(() => "");
        const nowMs = now();
        const verdict = classifyFailure({
          provider: candidate.provider,
          status: response.status,
          headers: response.headers,
          bodyText: text,
          nowMs,
          attempt: attempts,
          maxCooldownMs: cfg.max_cooldown_ms,
          authCooldownMs: cfg.auth_cooldown_ms,
          creditCooldownMs: cfg.credit_cooldown_ms,
        });
        if (verdict.invalidModel) {
          state.cooldown = recordInvalidModel(
            state.cooldown,
            candidate.provider,
            candidate.model,
            nowMs + verdict.cooldownMs,
            nowMs,
          );
        } else if (verdict.retryable) {
          state.cooldown = recordScopeCooldown(
            state.cooldown,
            candidate.scopeKey,
            {
              until: nowMs + verdict.cooldownMs,
              reason: verdict.reason,
              retryClass: verdict.retryClass,
              status: response.status,
            },
            nowMs,
          );
        }
        saveCooldown();
        log({
          event: "cloud_failure",
          provider: candidate.provider,
          model: candidate.model,
          account: candidate.accountId,
          status: response.status,
          retryClass: verdict.retryClass,
          retryable: verdict.retryable,
          cooldownMs: verdict.cooldownMs,
        });
        lastFailure = {
          status: response.status,
          body:
            text ||
            JSON.stringify(
              errorJson(verdict.reason, "overflow_upstream", response.status),
            ),
          verdict,
        };
        if (!verdict.retryable) {
          res.writeHead(response.status, {
            "content-type":
              response.headers.get("content-type") ?? "application/json",
            "x-caduceus-overflow": `error:${candidate.virtualId}`,
          });
          res.end(
            text ||
              JSON.stringify(
                errorJson(verdict.reason, "overflow_upstream", response.status),
              ),
          );
          return { sent: true, status: response.status };
        }
        state.stats.cloud_failures += 1;
        continue;
      }
      // Success: stream response; never retry after bytes.
      state.stats.cloud_served += 1;
      setSticky(
        stickyKeyFor(
          sessionRef,
          parseModelId(candidate.virtualId, cfg.local_alias),
        ),
        candidate.virtualId,
      );
      req.once?.("close", () => controller.abort());
      const headersOut = {
        "content-type":
          response.headers.get("content-type") ?? "application/json",
        "x-caduceus-overflow": `${candidate.virtualId};account=${candidate.accountId}`,
      };
      if (
        (response.headers.get("content-type") ?? "").includes(
          "text/event-stream",
        )
      ) {
        headersOut["cache-control"] = "no-cache";
      }
      await contentStreamForClient(res, response, headersOut);
      log({
        event: "cloud_served",
        provider: candidate.provider,
        model: candidate.model,
        account: candidate.accountId,
        origin,
      });
      return { sent: true, status: response.status };
    }
    return { sent: false, lastFailure, attempts };
  }

  function cloudUnavailable(res, lastFailure) {
    const upstreamStatus = lastFailure?.status ?? 0;
    let upstreamMessage = "";
    try {
      const parsed = lastFailure?.body ? JSON.parse(lastFailure.body) : null;
      upstreamMessage = String(parsed?.error?.message ?? "").slice(0, 240);
    } catch {
      upstreamMessage = "";
    }
    sendJson(res, 503, {
      error: {
        message:
          "all free overflow candidates are cooling down or unavailable" +
          (upstreamMessage ? ` — last upstream: ${upstreamMessage}` : ""),
        type: "overflow_unavailable",
        code: 503,
        upstream_status: upstreamStatus || undefined,
      },
    });
  }

  async function handleCompletion(req, res, bodyBuf) {
    ensureCacheLoaded();
    let bodyObj;
    try {
      bodyObj = bodyBuf.length ? JSON.parse(bodyBuf.toString("utf8")) : {};
    } catch {
      sendJson(
        res,
        400,
        errorJson("invalid JSON body", "invalid_request_error", 400),
      );
      return;
    }
    if (!bodyObj || typeof bodyObj !== "object" || Array.isArray(bodyObj)) {
      sendJson(
        res,
        400,
        errorJson("JSON body must be an object", "invalid_request_error", 400),
      );
      return;
    }
    const privacy = parsePrivacyHeader(req.headers["x-caduceus-privacy"]);
    if (privacy === "invalid") {
      sendJson(
        res,
        400,
        errorJson(
          "X-Caduceus-Privacy must be local-only when set",
          "invalid_privacy_policy",
          400,
        ),
      );
      return;
    }
    const headers = stripPrivacyHeader(req.headers);
    const modelInfo = parseModelId(bodyObj.model, cfg.local_alias);
    if (modelInfo.kind === "invalid") {
      sendJson(res, 400, errorJson(modelInfo.reason, "invalid_model", 400));
      return;
    }
    state.stats.requests += 1;
    if (privacy === "local-only" && modelInfo.kind !== "local") {
      state.stats.privacy_rejections += 1;
      log({
        event: "privacy_reject",
        model: modelInfo.virtualId ?? bodyObj.model,
      });
      sendJson(
        res,
        422,
        errorJson(
          "X-Caduceus-Privacy: local-only forbids cloud-free models",
          "local_only_policy",
          422,
        ),
      );
      return;
    }

    if (modelInfo.kind === "local") {
      state.stats.local_routed += 1;
      let preview = await previewLocal(bodyObj, req.headers);
      if (!preview) {
        // Preview unavailable: fail safe to local, never surprise-spill.
        const local = await forwardLocal(req, res, bodyObj, headers);
        if (local.sent) return;
        if (privacy === "local-only") {
          sendJson(
            res,
            503,
            errorJson(
              "local engine unavailable under local-only policy",
              "local_policy_unavailable",
              503,
            ),
          );
          return;
        }
        // Local unreachable before bytes: allow one cloud overflow attempt.
        const candidates = candidatesFor({
          modelInfo: { kind: "auto" },
          body: bodyObj,
          sessionRef: null,
        });
        const cloud = await serveCloud({
          req,
          res,
          bodyObj,
          headers,
          path: req.url,
          candidates,
          origin: "local-first",
          sessionRef: null,
        });
        if (cloud.sent) return;
        sendJson(
          res,
          502,
          errorJson(
            local.error ?? "local engine unreachable",
            "local_unavailable",
            502,
          ),
        );
        return;
      }
      if (
        preview.route === "overflow" &&
        preview.reason === "all_slots_busy" &&
        privacy !== "local-only" &&
        cfg.local_wait_ms > 0
      ) {
        const waited = await waitForLocalSlot(
          req,
          res,
          bodyObj,
          req.headers,
          preview,
        );
        if (res.destroyed || res.writableEnded) return;
        if (waited) preview = waited;
      }
      if (preview.route === "local" && preview.local_down !== true) {
        const local = await forwardLocal(req, res, bodyObj, headers);
        if (local.sent) return;
        if (privacy === "local-only") {
          sendJson(
            res,
            503,
            errorJson(
              "local engine unavailable under local-only policy",
              "local_policy_unavailable",
              503,
            ),
          );
          return;
        }
        const candidates = candidatesFor({
          modelInfo: { kind: "auto" },
          body: bodyObj,
          sessionRef: preview.session_ref,
        });
        const cloud = await serveCloud({
          req,
          res,
          bodyObj,
          headers,
          path: req.url,
          candidates,
          origin: "local-first",
          sessionRef: preview.session_ref,
        });
        if (cloud.sent) return;
        sendJson(
          res,
          502,
          errorJson(
            local.error ?? "local engine unreachable",
            "local_unavailable",
            502,
          ),
        );
        return;
      }
      if (privacy === "local-only") {
        // Local-only: always local, even when all slots are busy/down.
        const local = await forwardLocal(req, res, bodyObj, headers);
        if (!local.sent) {
          sendJson(
            res,
            503,
            errorJson(
              "local engine unavailable under local-only policy",
              "local_policy_unavailable",
              503,
            ),
          );
        }
        return;
      }
      // Overflow path, with local queue fallback if no cloud lane works.
      state.stats.overflow_requests += 1;
      const candidates = candidatesFor({
        modelInfo: { kind: "auto" },
        body: bodyObj,
        sessionRef: preview.session_ref,
      });
      if (candidates.length > 0) {
        const cloud = await serveCloud({
          req,
          res,
          bodyObj,
          headers,
          path: req.url,
          candidates,
          origin: "local-first",
          sessionRef: preview.session_ref,
        });
        if (cloud.sent) return;
      }
      state.stats.local_fallbacks += 1;
      log({ event: "fallback_local", origin: "local-first" });
      const local = await forwardLocal(req, res, bodyObj, headers);
      if (!local.sent) {
        sendJson(
          res,
          503,
          errorJson(
            "no free overflow lane available and local queue unreachable",
            "overflow_unavailable",
            503,
          ),
        );
      }
      return;
    }

    // Explicit cloud-free-* or cloud-free-auto request: remote only.
    state.stats.overflow_requests += 1;
    const preview = await previewLocal(bodyObj, req.headers).catch(() => null);
    const sessionRef = preview?.session_ref ?? null;
    const candidates = candidatesFor({ modelInfo, body: bodyObj, sessionRef });
    if (candidates.length === 0) {
      sendJson(
        res,
        503,
        errorJson(
          "no configured healthy free candidate for requested model",
          "overflow_unavailable",
          503,
        ),
      );
      return;
    }
    const cloud = await serveCloud({
      req,
      res,
      bodyObj,
      headers,
      path: req.url,
      candidates,
      origin: modelInfo.kind,
      sessionRef,
    });
    if (cloud.sent) return;
    cloudUnavailable(res, cloud.lastFailure);
  }

  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      if (req.method === "GET" && path === "/health") {
        sendJson(res, 200, {
          ok: true,
          service: "caduceus-overflow",
          local_router_url: cfg.local_router_url,
        });
        return;
      }
      if (req.method === "GET" && path === "/v1/models") {
        ensureCacheLoaded();
        const data = [
          {
            id: "local-first",
            object: "model",
            owned_by: "caduceus-overflow",
            context_length: 184320,
            capabilities: { tool_calling: true },
          },
        ];
        const seen = new Set();
        for (const row of state.catalog) {
          if (seen.has(row.virtualId)) continue;
          seen.add(row.virtualId);
          data.push({
            id: row.virtualId,
            object: "model",
            owned_by: "caduceus-overflow",
            provider: row.provider,
            upstream_model: row.model,
            context_length: row.contextWindow || undefined,
            capabilities: { tool_calling: row.toolCapable !== false },
          });
        }
        sendJson(res, 200, { object: "list", data });
        return;
      }
      if (req.method === "GET" && path === "/overflow/status") {
        ensureCacheLoaded();
        const nowMs = now();
        const cooldown = pruneCooldownState(state.cooldown, nowMs);
        const status = {
          ok: true,
          service: "caduceus-overflow",
          local_router_url: cfg.local_router_url,
          local_alias: cfg.local_alias,
          local_wait_ms: cfg.local_wait_ms,
          providers: Object.fromEntries(
            SUPPORTED_FREE_PROVIDERS.map((p) => [
              p,
              {
                enabled: cfg.providers[p]?.enabled === true,
                credential_present: providerHasCredential(p),
                models: state.providerStatus[p]?.models ?? 0,
                fetched_at: state.providerStatus[p]?.fetched_at ?? null,
                stale: state.providerStatus[p]?.stale === true,
                error: state.providerStatus[p]?.error ?? null,
                accounts: providerAccounts(p, cfg.providers[p]).map((a) => ({
                  id: a.id,
                  quota_scope: a.quotaScope,
                  credential_present: credentialFor(a).length > 0,
                })),
              },
            ]),
          ),
          catalog: {
            total: state.catalog.length,
            updated_at: state.cache.updatedAt || null,
          },
          cooldowns: Object.entries(cooldown.scopes).map(([key, rec]) => ({
            scope: key,
            until: rec.until,
            retry_class: rec.retryClass,
            status: rec.status,
            reason: rec.reason,
          })),
          invalid_models: Object.keys(cooldown.invalidModels),
          stats: { ...state.stats },
        };
        sendJson(res, 200, redactStatus(status));
        return;
      }
      if (req.method === "GET" && path === "/metrics") {
        const lines = [];
        for (const [k, v] of Object.entries(state.stats)) {
          lines.push(`caduceus_overflow_${k} ${v}`);
        }
        res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
        res.end(`${lines.join("\n")}\n`);
        return;
      }
      if (path === "/v1/responses" || path === "/responses") {
        sendJson(
          res,
          501,
          errorJson(
            "Responses API overflow is deferred; use /v1/chat/completions",
            "not_implemented",
            501,
          ),
        );
        return;
      }
      if (
        req.method === "POST" &&
        (path === "/v1/chat/completions" || path === "/chat/completions")
      ) {
        const bodyBuf = await readRequestBody(req, cfg.max_body_bytes);
        await handleCompletion(req, res, bodyBuf);
        return;
      }
      sendJson(res, 404, errorJson("not found", "not_found", 404));
    } catch (error) {
      if (error?.statusCode === 413) {
        sendJson(
          res,
          413,
          errorJson("request body too large", "request_too_large", 413),
        );
        return;
      }
      try {
        sendJson(
          res,
          500,
          errorJson("internal overflow error", "internal_error", 500),
        );
      } catch {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
    }
  });

  let timer = null;
  function startDiscovery() {
    if (timer || !cfg.catalog_refresh_ms || cfg.catalog_refresh_ms <= 0) return;
    timer = setInterval(() => {
      void refreshAll();
    }, cfg.catalog_refresh_ms);
    timer.unref?.();
  }

  function stopDiscovery() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    server,
    config: cfg,
    state,
    loadCacheIntoState,
    refreshAll,
    refreshProvider,
    startDiscovery,
    stopDiscovery,
    close: () => {
      stopDiscovery();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function startFromCli(
  argv = process.argv.slice(2),
  env = process.env,
) {
  const argOf = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined;
  };
  const configPath =
    argOf("--config") ||
    env.CADUCEUS_OVERFLOW_CONFIG ||
    join(homedir(), ".vitriol", "officina", "caduceus-overflow.json");
  const proxy = createOverflowProxy({ configPath, env });
  proxy.loadCacheIntoState();
  proxy.startDiscovery();
  await new Promise((resolve, reject) => {
    proxy.server.once("error", reject);
    proxy.server.listen(
      proxy.config.server.port,
      proxy.config.server.host,
      () => resolve(),
    );
  });
  if (proxy.config.auto_discover !== false) void proxy.refreshAll();
  const address = proxy.server.address();
  console.log(
    `caduceus-overflow listening on http://${address.address}:${address.port} -> local ${proxy.config.local_router_url}`,
  );
  const shutdown = () => {
    void proxy.close().then(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return proxy;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startFromCli().catch((error) => {
    console.error(`caduceus-overflow: ${error?.message ?? error}`);
    process.exit(1);
  });
}
