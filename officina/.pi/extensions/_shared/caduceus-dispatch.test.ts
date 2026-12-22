import { mkdtempSync, rmSync } from "node:fs";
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

  it("shares per-model admission and releases on cancellation", async () => {
    const controller = new AbortController();
    let pending!: () => void;
    const started = new Promise<void>((resolve) => { pending = resolve; });
    const first = broker((init) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      pending();
    }));
    const secondClient = broker(() => ok(free));
    const request = first.instance.dispatch({ brief, model: free, signal: controller.signal });
    await started;
    expect((await secondClient.instance.status()).routes[0].busy).toBe(true);
    expect((await secondClient.instance.dispatch({ brief, model: free })).state).toBe("no_eligible_route");
    const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    expect((await secondClient.instance.dispatch({ brief, model: free })).state).toBe("completed");
  });
});
