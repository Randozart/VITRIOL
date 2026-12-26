import { describe, expect, it } from "vitest";
import {
  headersWithPrivacy,
  isLocalOnlyPath,
  localOnlyPatterns,
  privacyHeaderForCwd,
  wrapFetchWithPrivacy,
} from "./privacy-policy.ts";

describe("privacy policy", () => {
  it("test_officina_local_only_path_adds_privacy_header", () => {
    const env = {
      HOME: "/home/randozart",
      OFFICINA_LOCAL_ONLY_PATHS:
        "~/Desktop/Projects/eenmanszaak, /tmp/private-client",
    };
    expect(localOnlyPatterns(env)).toEqual([
      "/home/randozart/Desktop/Projects/eenmanszaak",
      "/tmp/private-client",
    ]);
    expect(
      isLocalOnlyPath("/home/randozart/Desktop/Projects/eenmanszaak/app", env),
    ).toBe(true);
    expect(
      privacyHeaderForCwd(
        "/home/randozart/Desktop/Projects/eenmanszaak/app",
        env,
      ),
    ).toBe("local-only");
    expect(
      headersWithPrivacy(
        { "x-test": "1" },
        "/home/randozart/Desktop/Projects/eenmanszaak/app",
        env,
      ),
    ).toEqual({
      "x-test": "1",
      "X-Caduceus-Privacy": "local-only",
    });
    expect(
      privacyHeaderForCwd("/home/randozart/Desktop/Projects/VITRIOL", env),
    ).toBeNull();
    expect(
      headersWithPrivacy(
        { "x-test": "1" },
        "/home/randozart/Desktop/Projects/VITRIOL",
        env,
      ),
    ).toEqual({ "x-test": "1" });
  });

  it("supports simple globs and ignores sibling prefixes", () => {
    const env = {
      HOME: "/home/randozart",
      OFFICINA_LOCAL_ONLY_PATHS: "~/clients/*/secret, /tmp/private-client",
    };
    expect(
      isLocalOnlyPath("/home/randozart/clients/acme/secret/app", env),
    ).toBe(true);
    expect(isLocalOnlyPath("/home/randozart/clients/acme/public", env)).toBe(
      false,
    );
    expect(isLocalOnlyPath("/tmp/private-client-other", env)).toBe(false);
    expect(isLocalOnlyPath("/tmp/private-client/sub", env)).toBe(true);
    expect(isLocalOnlyPath(undefined, env)).toBe(false);
  });

  it("injects the header only for tagged fetch wrappers", async () => {
    const seen: Array<Record<string, string>> = [];
    const fakeFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push(Object.fromEntries(headers.entries()));
      return Promise.resolve(new Response("ok"));
    }) as typeof fetch;
    const tagged = wrapFetchWithPrivacy(fakeFetch, true);
    await tagged("http://127.0.0.1:8285/v1/chat/completions", {
      headers: { Authorization: "Bearer x" },
    });
    expect(seen[0]["x-caduceus-privacy"]).toBe("local-only");
    expect(seen[0].authorization).toBe("Bearer x");
    const plain = wrapFetchWithPrivacy(fakeFetch, false);
    await plain("http://127.0.0.1:8285/v1/chat/completions", {
      headers: { Authorization: "Bearer x" },
    });
    expect(seen[1]["x-caduceus-privacy"]).toBeUndefined();
  });
});
