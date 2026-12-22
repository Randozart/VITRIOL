import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { exactModelIds, toolCandidates } from "./caduceus-catalog.ts";
import { applyPrefs, readPrefs } from "./caduceus-prefs.ts";

export const MAX_BRIEF_BYTES = 16_384;
const DEFAULT_OUTPUT = 1024;
export const MAX_OUTPUT = 8192;

function requestMs(tokens: number): number {
  return tokens > DEFAULT_OUTPUT ? 180_000 : 45_000;
}

type Outcome =
  | "served"
  | "quota_exhausted"
  | "rate_limited"
  | "capacity"
  | "authentication"
  | "request_rejected"
  | "output_limit"
  | "upstream_error"
  | "route_mismatch";

type Counter = { limit: number | null; remaining: number | null };
type Limits = { requests: Counter; tokens: Counter };

function counter(limit: unknown, remaining: unknown): Counter {
  const count = (raw: unknown) => {
    if (typeof raw !== "number" && !(typeof raw === "string" && /^\d+$/.test(raw))) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const max = count(limit);
  const left = count(remaining);
  if (max !== null && left !== null && left > max) return { limit: null, remaining: null };
  return { limit: max, remaining: left };
}

function reportedLimits(requests: Counter, tokens: Counter): Limits | null {
  return [requests, tokens].some(({ limit, remaining }) => limit !== null || remaining !== null)
    ? { requests, tokens } : null;
}

function readLimits(headers: Headers): Pick<Attempt, "limits"> {
  const pair = (unit: string) => counter(
    headers.get(`x-ratelimit-limit-${unit}`), headers.get(`x-ratelimit-remaining-${unit}`),
  );
  const limits = reportedLimits(pair("requests"), pair("tokens"));
  return limits ? { limits } : {};
}

interface Observation {
  limits: Limits | null;
  outcome: Outcome;
  observedAt: number;
  lastServedAt: number | null;
  providerRetryAt: number | null;
  cooldownUntil: number | null;
}

interface Route {
  id: string;
  billing: "free_tier" | "subscription";
  contextWindow: number;
  maxOutputTokens: number;
  busy: boolean;
  observation: Observation | null;
}

interface DispatchOptions {
  brief: string;
  model?: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

interface Attempt {
  limits?: Limits;
  model: string;
  outcome: Outcome;
  providerRetryAt: number | null;
}

class DispatchState {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      PRAGMA busy_timeout = 1500;
      CREATE TABLE IF NOT EXISTS routes (
        scope TEXT NOT NULL, model TEXT NOT NULL, lease_until INTEGER NOT NULL,
        outcome TEXT, observed_at INTEGER, last_served_at INTEGER,
        provider_retry_at INTEGER, cooldown_until INTEGER,
        PRIMARY KEY (scope, model)
      );
    `);
    // Older clients share this database. Serialize schema discovery and
    // extension without replacing rows that may hold active leases.
    const fields = ["request_limit", "request_remaining", "token_limit", "token_remaining"];
    const columns = () => new Set(db.prepare("PRAGMA table_info(routes)").all().map(row => row.name));
    const existing = columns();
    if (fields.every(field => existing.has(field))) return;
    try {
      db.exec("BEGIN IMMEDIATE");
      const current = columns();
      for (const field of fields) {
        if (!current.has(field)) db.exec(`ALTER TABLE routes ADD COLUMN ${field} INTEGER`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.close();
      throw error;
    }
  }

  status(scope: string, model: string, now: number): Pick<Route, "busy" | "observation"> {
    const row = this.db.prepare(`
      SELECT lease_until, outcome, observed_at, last_served_at, provider_retry_at, cooldown_until,
        request_limit, request_remaining, token_limit, token_remaining
      FROM routes WHERE scope = ? AND model = ?
    `).get(scope, model);
    return {
      busy: Number(row?.lease_until) > now,
      observation: row?.outcome ? {
        limits: reportedLimits(
          counter(row.request_limit, row.request_remaining),
          counter(row.token_limit, row.token_remaining),
        ),
        outcome: row.outcome as Outcome,
        observedAt: Number(row.observed_at),
        lastServedAt: row.last_served_at as number | null,
        providerRetryAt: row.provider_retry_at as number | null,
        cooldownUntil: row.cooldown_until as number | null,
      } : null,
    };
  }

  claim(scope: string, model: string, now: number, tokens: number): number | undefined {
    const until = now + requestMs(tokens) + 5_000;
    const result = this.db.prepare(`
      INSERT INTO routes (scope, model, lease_until) VALUES (?, ?, ?)
      ON CONFLICT(scope, model) DO UPDATE SET lease_until = excluded.lease_until
      WHERE lease_until <= ? AND (cooldown_until IS NULL OR cooldown_until <= ?)
    `).run(scope, model, until, now, now);
    return result.changes ? until : undefined;
  }

  finish(scope: string, model: string, lease: number, now: number, observation?: Attempt): void {
    if (!observation || observation.outcome === "request_rejected") {
      this.db.prepare("UPDATE routes SET lease_until = 0 WHERE scope = ? AND model = ? AND lease_until = ?")
        .run(scope, model, lease);
      return;
    }
    const { outcome, providerRetryAt, limits } = observation;
    const cooldown = outcome === "quota_exhausted"
      ? providerRetryAt ?? now + 60_000
      : outcome === "capacity" || outcome === "rate_limited"
        ? Math.min(providerRetryAt ?? now + 15_000, now + 900_000)
        : null;
    this.db.prepare(`
      UPDATE routes SET lease_until = 0, outcome = ?, observed_at = ?, provider_retry_at = ?,
        cooldown_until = ?, last_served_at = COALESCE(?, last_served_at),
        request_limit = ?, request_remaining = ?, token_limit = ?, token_remaining = ?
      WHERE scope = ? AND model = ? AND lease_until = ?
    `).run(outcome, now, providerRetryAt, cooldown, outcome === "served" ? now : null,
      limits?.requests.limit ?? null, limits?.requests.remaining ?? null,
      limits?.tokens.limit ?? null, limits?.tokens.remaining ?? null, scope, model, lease);
  }

  close(): void {
    this.db.close();
  }
}

function gatewayUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname)) {
    throw new Error("Dispatch gateway must be an HTTP loopback /v1 URL.");
  }
  return url.href.replace(/\/$/, "");
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing gateway response body.");
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      const part = await reader.read();
      if (part.done) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      size += part.value.byteLength;
      if (size > maxBytes) throw new Error("Gateway response exceeded its limit.");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function providerError(status: number, headers: Headers, document: unknown, now: number): Omit<Attempt, "model"> {
  const error = (document as { error?: Record<string, unknown> } | null)?.error;
  const codes = [error?.code, error?.type].map((code) => String(code ?? "").toLowerCase());
  let outcome: Outcome = "upstream_error";
  if (status === 401 || status === 403) outcome = "authentication";
  else if (status === 402 || status === 429) {
    if (codes.some((code) => ["insufficient_quota", "quota_exceeded", "usage_limit_reached"].includes(code))) {
      outcome = "quota_exhausted";
    } else if (codes.some((code) => ["semaphore_timeout", "semaphore_queue_full"].includes(code))) {
      outcome = "capacity";
    } else {
      outcome = "rate_limited";
    }
  } else if (status >= 400 && status < 500 && status !== 408) outcome = "request_rejected";

  const reset = typeof error?.reset_at === "string" ? Date.parse(error.reset_at) : NaN;
  const retry = error?.reset_seconds ?? error?.retry_after ?? headers.get("retry-after");
  const numeric = typeof retry === "number" || (typeof retry === "string" && /^\d+(\.\d+)?$/.test(retry.trim()));
  const retryAt = numeric ? now + Number(retry) * 1000 : typeof retry === "string" ? Date.parse(retry) : NaN;
  const hintedAt = [reset, Math.ceil(retryAt)].find((time) => Number.isSafeInteger(time) && time > now);
  return { outcome, providerRetryAt: hintedAt ?? null };
}

function explicitZeroPricing(raw: unknown): boolean {
  const row = raw as { pricing?: Record<string, unknown>; cost?: Record<string, unknown> };
  const price = row.pricing ?? row.cost;
  const isZero = (value: unknown) => value === 0 || (typeof value === "string" && /^0(?:\.0+)?$/.test(value.trim()));
  return isZero(price?.input ?? price?.prompt) && isZero(price?.output ?? price?.completion);
}

export class CaduceusDispatch {
  private readonly base: string | null;
  private readonly apiKey: string | undefined;
  private readonly free: Set<string>;
  private readonly subscription: Set<string>;
  private readonly deps: { fetcher: typeof fetch; now: () => number; statePath: string };

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    deps = {
      fetcher: globalThis.fetch,
      now: Date.now,
      statePath: join(homedir(), ".vitriol", "officina", "dispatch.sqlite"),
    },
  ) {
    this.deps = deps;
    this.apiKey = env.OFFICINA_DISPATCH_API_KEY?.trim();
    const clean = (value?: string) => new Set((value ?? "").split(",").map((id) => id.trim()).filter(Boolean));
    this.free = clean(env.OFFICINA_DISPATCH_FREE_MODELS);
    this.subscription = clean(env.OFFICINA_DISPATCH_SUBSCRIPTION_MODELS);
    this.base = this.apiKey && (this.free.size || this.subscription.size)
      ? gatewayUrl(env.OFFICINA_DISPATCH_GATEWAY ?? "http://127.0.0.1:20128/v1") : null;
  }

  private openState(): DispatchState {
    mkdirSync(dirname(this.deps.statePath), { recursive: true, mode: 0o700 });
    closeSync(openSync(this.deps.statePath, "a", 0o600));
    return new DispatchState(new DatabaseSync(this.deps.statePath));
  }

  private request(path: string, timeout: number, signal?: AbortSignal, body?: unknown): Promise<Response> {
    const deadline = AbortSignal.timeout(timeout);
    return this.deps.fetcher(`${this.base}/${path}`, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        "X-OmniRoute-No-Cache": "true",
        "X-OmniRoute-Compression": "off",
        "x-omniroute-no-memory": "true",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async status(signal?: AbortSignal): Promise<{ state: "ready" | "unconfigured" | "gateway_unavailable"; routes: Route[] }> {
    if (!this.base) return { state: "unconfigured", routes: [] };
    let raw: unknown[];
    try {
      const response = await this.request("models?prefix=alias", 4_000, signal);
      if (!response.ok) {
        await response.body?.cancel();
        return { state: "gateway_unavailable", routes: [] };
      }
      const catalog = await readJson(response, 4_000_000) as { data?: unknown } | null;
      if (!Array.isArray(catalog?.data)) return { state: "gateway_unavailable", routes: [] };
      raw = catalog.data;
    } catch {
      signal?.throwIfAborted();
      return { state: "gateway_unavailable", routes: [] };
    }
    const physical = raw.filter((row) => exactModelIds([row]).size > 0);
    const zero = new Set(physical.filter(explicitZeroPricing).map((row) => (row as { id: string }).id));
    const candidates = applyPrefs(toolCandidates(physical, { freeOnly: false }), readPrefs());
    const state = this.openState();
    try {
      const routes: Route[] = [];
      for (const candidate of candidates) {
        const { id, owner, freeTier, free, contextWindow, maxTokens } = candidate;
        const billing = this.free.has(id) && freeTier && zero.has(id) ? "free_tier"
          : this.subscription.has(id) && owner === "opencode-go" && free ? "subscription" : null;
        if (!billing) continue;
        routes.push({
          id, billing, contextWindow, maxOutputTokens: maxTokens,
          ...state.status(this.base, id, this.deps.now()),
        });
      }
      routes.sort((a, b) => Number(a.billing === "subscription") - Number(b.billing === "subscription"));
      return { state: "ready", routes };
    } finally {
      state.close();
    }
  }

  async dispatch({ brief, model, signal, maxOutputTokens = DEFAULT_OUTPUT }: DispatchOptions) {
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MAX_OUTPUT) {
      throw new Error(`maxOutputTokens must be an integer from 1 to ${MAX_OUTPUT}.`);
    }
    if (typeof brief !== "string" || !brief.trim() || Buffer.byteLength(brief) > MAX_BRIEF_BYTES) {
      throw new Error(`Provide a nonempty brief of at most ${MAX_BRIEF_BYTES} UTF-8 bytes.`);
    }
    signal?.throwIfAborted();
    const inventory = await this.status(signal);
    const attempts: Attempt[] = [];
    if (!this.base || inventory.state !== "ready") return { ...inventory, attempts };
    const state = this.openState();
    try {
      for (const route of inventory.routes) {
        signal?.throwIfAborted();
        if (model !== undefined && route.id !== model) continue;
        // Preserve eligibility for ordinary calls. Larger requests can use
        // remaining context without excluding previously eligible routes.
        const available = route.contextWindow - Buffer.byteLength(brief) - 128;
        const requested = Math.min(maxOutputTokens, route.maxOutputTokens);
        if (available < Math.min(requested, DEFAULT_OUTPUT)) continue;
        const maxTokens = Math.floor(Math.min(requested, available));
        if (maxTokens < 1) continue;
        const lease = state.claim(this.base, route.id, this.deps.now(), maxTokens);
        if (lease === undefined) continue;
        let attempt: Attempt | undefined;
        try {
          const result = await this.complete(route.id, brief, maxTokens, signal);
          attempt = { model: route.id, ...result.observation };
          attempts.push(attempt);
          if (result.report) {
            return { state: "completed", model: route.id, billing: route.billing, report: result.report, attempts } as const;
          }
          if (model !== undefined || attempts.length === 2 ||
            !["quota_exhausted", "capacity", "rate_limited"].includes(attempt.outcome)) break;
        } finally {
          state.finish(this.base, route.id, lease, this.deps.now(), attempt);
        }
      }
      const base = this.base;
      const routes = inventory.routes.map((route) => ({
        ...route, ...state.status(base, route.id, this.deps.now()),
      }));
      return { state: attempts.length ? "failed" : "no_eligible_route", attempts, routes };
    } finally {
      state.close();
    }
  }

  private async complete(model: string, brief: string, maxTokens: number, signal?: AbortSignal): Promise<{
    observation: Omit<Attempt, "model">;
    report?: string;
  }> {
    const outcome = (outcome: Outcome) => ({ observation: { outcome, providerRetryAt: null } });
    try {
      const response = await this.request("chat/completions", requestMs(maxTokens), signal, {
        model, messages: [{ role: "user", content: brief }], stream: false, max_tokens: maxTokens,
      });
      const servedModel = response.headers.get("x-omniroute-model");
      if (response.headers.has("x-omniroute-emergency-fallback")
        || response.headers.has("x-caduceus-router")
        || (servedModel && servedModel !== model && servedModel !== model.slice(model.indexOf("/") + 1))
        || (response.headers.has("x-omniroute-provider")
          && response.headers.get("x-omniroute-provider") !== model.split("/")[0])) {
        await response.body?.cancel();
        return outcome("route_mismatch");
      }
      const body = await readJson(response, maxTokens > DEFAULT_OUTPUT ? 256_000 : 64_000).catch(() => null);
      signal?.throwIfAborted();
      const limits = readLimits(response.headers);
      if (!response.ok) {
        return { observation: { ...providerError(response.status, response.headers, body, this.deps.now()), ...limits } };
      }
      const doc = body as { model?: unknown; choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }> } | null;
      if (typeof doc?.model !== "string" || !Array.isArray(doc.choices)) return outcome("upstream_error");
      if (doc.model !== model && doc.model !== model.slice(model.indexOf("/") + 1)) return outcome("route_mismatch");
      const choice = doc.choices?.[0];
      const observed = (result: Outcome) => ({ observation: { ...outcome(result).observation, ...limits } });
      if (choice?.finish_reason === "length") return observed("output_limit");
      const report = choice?.message?.content;
      if (choice?.finish_reason !== "stop" || typeof report !== "string" || !report.trim()) return outcome("upstream_error");
      return { ...observed("served"), report };
    } catch {
      signal?.throwIfAborted();
      return outcome("upstream_error");
    }
  }
}
