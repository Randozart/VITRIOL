import { describe, expect, it } from "vitest";
import { blockedHost, checkResolved, checkUrl } from "./url.ts";

// SSRF policy (2026-12-02). Every blocked range is here because a research
// sub-coder that can fetch arbitrary URLs can also reach the local engine, the
// router, the LAN, or a metadata endpoint.

describe("checkUrl", () => {
  it("accepts ordinary public http(s) URLs", () => {
    for (const url of [
      "https://example.com/a/b?c=d",
      "http://example.com",
      "https://news.ycombinator.com/item?id=1",
      "https://en.wikipedia.org/wiki/Braille",
    ]) {
      const r = checkUrl(url);
      expect(r.ok, url).toBe(true);
    }
  });

  it("refuses non-http schemes", () => {
    for (const url of [
      "file:///etc/passwd",
      "ftp://example.com/x",
      "javascript:alert(1)",
      "data:text/plain,x",
    ]) {
      const r = checkUrl(url);
      expect(r.ok, url).toBe(false);
    }
  });

  it("refuses credentials in the URL", () => {
    expect(checkUrl("https://user:pass@example.com/").ok).toBe(false);
    expect(checkUrl("https://user@example.com/").ok).toBe(false);
  });

  it("refuses loopback, private, link-local and metadata hosts", () => {
    for (const url of [
      "http://localhost:8279/v1/models",
      "http://127.0.0.1/",
      "http://127.1.2.3/",
      "http://0.0.0.0/",
      "http://10.0.0.5/",
      "http://172.16.4.4/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://[fd00::1]/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://router.local/",
    ]) {
      const r = checkUrl(url);
      expect(r.ok, url).toBe(false);
    }
  });

  it("refuses malformed input", () => {
    expect(checkUrl("").ok).toBe(false);
    expect(checkUrl("example.com").ok).toBe(false);
    expect(checkUrl("http://").ok).toBe(false);
  });
});

describe("blockedHost", () => {
  it("classifies reserved IPv4 blocks", () => {
    expect(blockedHost("10.1.2.3")).toContain("10.0.0.0/8");
    expect(blockedHost("100.64.1.1")).toContain("100.64.0.0/10");
    expect(blockedHost("198.18.0.1")).toContain("198.18.0.0/15");
    expect(blockedHost("8.8.8.8")).toBeNull();
  });

  it("classifies IPv6 forms, including v4-mapped", () => {
    expect(blockedHost("[::1]")).toContain("loopback");
    expect(blockedHost("[fe80::1]")).toContain("link-local");
    expect(blockedHost("[::ffff:192.168.0.1]")).toContain("IPv4-mapped");
    expect(blockedHost("[2606:4700::1111]")).toBeNull();
  });

  it("is not fooled by a trailing dot or case", () => {
    expect(blockedHost("LOCALHOST.")).not.toBeNull();
  });
});

describe("checkResolved", () => {
  const url = new URL("https://looks-public.example/x");

  it("refuses a public name that resolves into the LAN", async () => {
    const r = await checkResolved(url, async () => ["192.168.0.10"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("192.168.0.0/16");
  });

  it("accepts a public answer", async () => {
    const r = await checkResolved(url, async () => [
      "93.184.216.34",
      "2606:2800::1",
    ]);
    expect(r.ok).toBe(true);
  });

  it("does not block on an unresolvable name (the fetch reports that)", async () => {
    const r = await checkResolved(url, async () => {
      throw new Error("ENOTFOUND");
    });
    expect(r.ok).toBe(true);
  });

  it("skips the lookup for literal hosts (already checked)", async () => {
    let called = false;
    await checkResolved(new URL("http://127.0.0.1/"), async () => {
      called = true;
      return [];
    });
    expect(called).toBe(false);
  });
});
