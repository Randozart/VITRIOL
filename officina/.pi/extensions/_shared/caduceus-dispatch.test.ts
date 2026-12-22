import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaduceusDispatch } from "./caduceus-dispatch.ts";

const free = "dahl/fast";
const second = "agentrouter/worker";
const go = "opencode-go/flash";
function entry(id: string, cost?: Record<string, unknown>) {
  const [owned_by, root] = id.split("/");
  return { id, owned_by, root, capabilities: { tool_calling: true }, context_length: 4096, ...cost };
}
const zero = { pricing: { prompt: "0", completion: 0 } };

describe("Caduceus dispatch", () => {
  let temp: string;
  let now: number;
  const catalog = [
    entry(free, zero),
    entry(second, zero),
    entry(go),
    entry("dahl/unpriced", { pricing: { cacheRead: 0 } }),
    entry("dahl/paid", { pricing: { prompt: 1, completion: 0 } }),
    { ...entry("dahl/combo", zero), parent: "combo" },
  ];
  const env = {
    OFFICINA_DISPATCH_API_KEY: "fixture",
    OFFICINA_DISPATCH_FREE_MODELS: [free, second, go, "dahl/unpriced", "dahl/paid", "dahl/combo"].join(","),
    OFFICINA_DISPATCH_SUBSCRIPTION_MODELS: go,
  };
  const brief = "Summarize this public example.";
  const ok = (model: string) => Response.json({
    model, choices: [{ finish_reason: "stop", message: { content: "summary" } }],
  });

  function broker(reply: (request: RequestInit) => Response | Promise<Response>) {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("models?prefix=alias")) return Response.json({ data: catalog });
      return reply(init!);
    });
    const instance = new CaduceusDispatch(env, { fetcher, now: () => now, statePath: join(temp, "dispatch.sqlite") });
    return { instance, fetcher };
  }

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "dispatch-test-"));
    now = Date.UTC(2026, 11, 22, 10);
    vi.stubEnv("OFFICINA_CADUCEUS_PREFS_FILE", join(temp, "no-prefs.json"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  });

  it("preserves old leases and replaces quota evidence across clients", async () => {
    const db = new DatabaseSync(join(temp, "dispatch.sqlite"));
    db.exec(`CREATE TABLE routes (scope TEXT, model TEXT, lease_until INTEGER,
      outcome TEXT, observed_at INTEGER, last_served_at INTEGER, provider_retry_at INTEGER,
      cooldown_until INTEGER, PRIMARY KEY(scope, model))`);
    db.prepare("INSERT INTO routes(scope,model,lease_until) VALUES(?,?,?)")
      .run("http://127.0.0.1:20128/v1", free, now + 100);
    db.close();
    const first = broker(() => Response.json({ error: { code: "quota_exceeded" } }, {
      status: 429, headers: {
        "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-remaining-tokens": "500", "retry-after": "5", "x-private": "secret",
      },
    })).instance;
    expect((await first.status()).routes[0].busy).toBe(true);
    now += 101;
    const limits = { requests: { limit: 100, remaining: 0 }, tokens: { limit: null, remaining: 500 } };
    const failed = await first.dispatch({ brief, model: free });
    expect(failed).toMatchObject({ attempts: [{ limits, providerRetryAt: now + 5000 }] });
    expect(JSON.stringify(failed)).not.toContain("secret");
    const next = broker(() => ok(free)).instance;
    const routes = (await next.status()).routes;
    expect(routes[0].observation).toMatchObject({ limits, observedAt: now });
    expect(routes[1].observation).toBeNull();
    now += 5001;
    expect(await next.dispatch({ brief, model: free })).toMatchObject({ state: "completed" });
    expect((await first.status()).routes[0].observation?.limits).toBeNull();
  });

  it.each(["-1", "3.5", "1e2", "1, 2", "9007199254740992", ""])("ignores invalid counters %s", async (bad) => {
    const { instance } = broker(() => {
      const result = ok(free);
      result.headers.set("x-ratelimit-limit-requests", bad);
      result.headers.set("x-ratelimit-remaining-requests", "2");
      result.headers.set("x-ratelimit-limit-tokens", "5");
      result.headers.set("x-ratelimit-remaining-tokens", "6");
      return result;
    });
    expect(await instance.dispatch({ brief, model: free })).toMatchObject({
      state: "completed", attempts: [{ limits: {
        requests: { limit: null, remaining: 2 }, tokens: { limit: null, remaining: null },
      } }],
    });
  });

  it("does not attribute counters from a different model", async () => {
    const { instance } = broker(() => {
      const result = ok(second);
      result.headers.set("x-ratelimit-limit-tokens", "42");
      return result;
    });
    await instance.dispatch({ brief, model: free });
    expect((await instance.status()).routes[0].observation).toMatchObject({ outcome: "route_mismatch", limits: null });
  });

  it("admits only named physical routes with the correct billing evidence", async () => {
    const { instance, fetcher } = broker(() => ok(free));
    const status = await instance.status();
    expect(status.routes.map(({ id, billing }) => [id, billing])).toEqual([
      [free, "free_tier"], [second, "free_tier"], [go, "subscription"],
    ]);
    const result = await instance.dispatch({ brief, model: "dahl/paid" });
    expect(result.state).toBe("no_eligible_route");
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect(() => new CaduceusDispatch({ ...env, OFFICINA_DISPATCH_GATEWAY: "http://example.net/v1" })).toThrow(/loopback/);
  });

  it("keeps a confirmed reset visible to other clients and moves to an approved route", async () => {
    const reset = now + 4 * 3_600_000;
    const { instance, fetcher } = broker((req) => {
      const body = JSON.parse(String(req.body));
      expect(body).toEqual({ model: body.model, messages: [{ role: "user", content: brief }], stream: false, max_tokens: 1024 });
      expect(req.redirect).toBe("error");
      return body.model === free
        ? Response.json({ error: { code: "insufficient_quota", reset_at: new Date(reset).toISOString() } }, { status: 429 })
        : ok(second);
    });
    expect(await instance.dispatch({ brief })).toMatchObject({
      state: "completed", model: second, report: "summary", attempts: [
        { model: free, outcome: "quota_exhausted", providerRetryAt: reset },
        { model: second, outcome: "served" },
      ],
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
    const other = broker(() => ok(free));
    expect((await other.instance.status()).routes[0].observation).toMatchObject({
      outcome: "quota_exhausted", cooldownUntil: reset,
    });
    now += 20 * 60_000;
    expect((await other.instance.dispatch({ brief, model: free })).state).toBe("no_eligible_route");
    now = reset + 1;
    expect((await other.instance.dispatch({ brief, model: free })).state).toBe("completed");
  });

  it.each([
    [429, "semaphore_queue_full", "capacity"],
    [429, "unknown", "rate_limited"],
    [400, "insufficient_quota", "request_rejected"],
  ])("returns %i/%s as %s for pinned routes", async (status, code, outcome) => {
    const { instance, fetcher } = broker(() => Response.json({ error: { code } }, { status }));
    expect(await instance.dispatch({ brief, model: free })).toMatchObject({
      state: "failed", attempts: [{ outcome, providerRetryAt: null }],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    if (status === 400) expect((await instance.status()).routes[0].observation).toBeNull();
  });

  it("stops on an altered model and on transport errors", async () => {
    const changed = broker(() => ok("unapproved/model"));
    expect(await changed.instance.dispatch({ brief })).toMatchObject({
      state: "failed", attempts: [{ outcome: "route_mismatch" }],
    });
    expect(changed.fetcher).toHaveBeenCalledTimes(2);
    const unavailable = broker(() => { throw new Error("transport"); });
    expect(await unavailable.instance.dispatch({ brief })).toMatchObject({
      state: "failed", attempts: [{ outcome: "upstream_error" }],
    });
    expect(unavailable.fetcher).toHaveBeenCalledTimes(2);
  });

  it("reports a truncated answer without returning partial code or switching routes", async () => {
    const { instance, fetcher } = broker(() => Response.json({
      model: free, choices: [{ finish_reason: "length", message: { content: "partial" } }],
    }));
    const result = await instance.dispatch({ brief, maxOutputTokens: 2048 });
    expect(result).toMatchObject({ state: "failed", attempts: [{ outcome: "output_limit" }] });
    expect(result).not.toHaveProperty("report");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("bounds larger reports by the requested, catalog and context limits", async () => {
    const { instance, fetcher } = broker(() => ok(free));
    for (const maxOutputTokens of [0, -1, 0.5, 8193, NaN]) {
      await expect(instance.dispatch({ brief, maxOutputTokens })).rejects.toThrow(/maxOutputTokens/);
    }
    expect(fetcher).not.toHaveBeenCalled();
    const run = async (maxOutputTokens: number) => {
      const result = await instance.dispatch({ brief, model: free, maxOutputTokens });
      expect(result.state).toBe("completed");
      return JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).max_tokens;
    };
    expect(await run(2048)).toBe(2048);
    expect(await run(8192)).toBe(4096 - Buffer.byteLength(brief) - 128);
    const limited = broker(() => ok(go));
    limited.fetcher.mockResolvedValueOnce(Response.json({ data: [entry(go, { max_output_tokens: 512 })] }));
    expect((await limited.instance.dispatch({ brief, model: go, maxOutputTokens: 4096 })).state).toBe("completed");
    expect(JSON.parse(String(limited.fetcher.mock.calls[1][1]?.body)).max_tokens).toBe(512);
  });

  it.each([1024, 2048])("shares admission and releases on cancellation at %i tokens", async (maxOutputTokens) => {
    const controller = new AbortController();
    let pending!: () => void;
    const started = new Promise<void>((resolve) => { pending = resolve; });
    const first = broker((init) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      pending();
    }));
    const secondClient = broker(() => ok(free));
    const request = first.instance.dispatch({ brief, model: free, maxOutputTokens, signal: controller.signal });
    await started;
    if (maxOutputTokens > 1024) now += 60_000;
    expect((await secondClient.instance.status()).routes[0].busy).toBe(true);
    expect((await secondClient.instance.dispatch({ brief, model: free })).state).toBe("no_eligible_route");
    const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    expect((await secondClient.instance.dispatch({ brief, model: free })).state).toBe("completed");
  });
});
