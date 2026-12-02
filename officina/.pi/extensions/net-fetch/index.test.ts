import { describe, expect, it } from "vitest";
import { HARD_MAX_BYTES, MAX_REDIRECTS, runWebfetch } from "./index.ts";

// Transport behaviour, hermetic: `fetch` is injected, DNS is injected, no
// network. The SSRF policy is pinned in url.test.ts; this file pins what the
// tool DOES with a response — including refusing a redirect into the LAN.

const publicDns = async () => ["93.184.216.34"];

function html(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

const call = (
  url: string,
  fetchImpl: typeof fetch,
  opts: { maxBytes?: number; resolve?: (h: string) => Promise<string[]> } = {},
) =>
  runWebfetch(
    url,
    { maxBytes: opts.maxBytes },
    { fetchImpl, resolve: opts.resolve ?? publicDns },
  );

describe("runWebfetch", () => {
  it("returns readable text for an HTML page", async () => {
    const fetchImpl = (async () =>
      html(
        "<html><body><h1>Title</h1><script>x()</script><p>Body</p></body></html>",
      )) as typeof fetch;
    const r = await call("https://example.com/a", fetchImpl);
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
    expect(r.url).toBe("https://example.com/a");
    expect(r.text).toContain("Title\nBody");
    expect(r.text).not.toContain("<h1>");
    expect(r.text).not.toContain("x()");
  });

  it("leaves plain text alone", async () => {
    const fetchImpl = (async () =>
      new Response("line one\nline two", {
        headers: { "content-type": "text/plain" },
      })) as typeof fetch;
    const r = await call("https://example.com/raw", fetchImpl);
    expect(r.text).toContain("line one\nline two");
  });

  it("refuses a private host before any request is made", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return html("nope");
    }) as typeof fetch;
    const r = await call("http://127.0.0.1:8279/v1/models", fetchImpl);
    expect(r.ok).toBe(false);
    expect(called).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not reachable/);
  });

  it("refuses a public host that resolves into the LAN", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return html("nope");
    }) as typeof fetch;
    const r = await call("https://rebind.example/x", fetchImpl, {
      resolve: async () => ["10.0.0.7"],
    });
    expect(r.ok).toBe(false);
    expect(called).toBe(false);
  });

  it("follows a redirect to another public URL", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: URL | RequestInfo) => {
      seen.push(String(url));
      return seen.length === 1
        ? new Response(null, {
            status: 302,
            headers: { location: "https://example.com/final" },
          })
        : html("<p>arrived</p>");
    }) as typeof fetch;
    const r = await call("https://example.com/start", fetchImpl);
    expect(r.ok).toBe(true);
    expect(r.redirects).toBe(1);
    expect(r.url).toBe("https://example.com/final");
    expect(seen).toHaveLength(2);
  });

  it("REFUSES a redirect into the LAN (the classic SSRF bypass)", async () => {
    const fetchImpl = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      })) as typeof fetch;
    const r = await call("https://example.com/start", fetchImpl);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("redirect refused");
  });

  it("gives up after MAX_REDIRECTS hops", async () => {
    const fetchImpl = (async (_url: URL | RequestInfo, init?: RequestInit) => {
      void init;
      return new Response(null, {
        status: 302,
        headers: { location: "https://example.com/again" },
      });
    }) as typeof fetch;
    const r = await call("https://example.com/loop", fetchImpl);
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.error).toContain(`too many redirects (>${MAX_REDIRECTS})`);
  });

  it("caps the body and says so", async () => {
    const big = `<p>${"x".repeat(5000)}</p>`;
    const fetchImpl = (async () => html(big)) as typeof fetch;
    const r = await call("https://example.com/big", fetchImpl, {
      maxBytes: 512,
    });
    expect(r.ok).toBe(true);
    expect(r.bytes).toBeLessThanOrEqual(512);
    expect(r.truncated).toBe(true);
    expect(r.text).toContain("truncated at 512 bytes");
  });

  it("clamps an absurd max_bytes to the hard cap", async () => {
    const fetchImpl = (async () => html("<p>ok</p>")) as typeof fetch;
    const r = await call("https://example.com/x", fetchImpl, {
      maxBytes: 10 * HARD_MAX_BYTES,
    });
    expect(r.ok).toBe(true);
    expect(r.bytes).toBeLessThanOrEqual(HARD_MAX_BYTES);
  });

  it("reports an HTTP error honestly", async () => {
    const fetchImpl = (async () =>
      new Response("nope", { status: 404 })) as typeof fetch;
    const r = await call("https://example.com/missing", fetchImpl);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("HTTP 404");
  });

  it("reports a transport failure without throwing", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    const r = await call("https://example.com/down", fetchImpl);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("fetch failed: ECONNREFUSED");
  });
});
