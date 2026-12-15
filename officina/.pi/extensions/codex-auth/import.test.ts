import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codexCredentialFromAuth,
  importCodexAuthFiles,
  mergeAuthDoc,
} from "./import.ts";

function jwt(payload: Record<string, unknown>): string {
  const enc = (value: unknown) =>
    Buffer.from(JSON.stringify(value))
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${enc({ alg: "none" })}.${enc(payload)}.sig`;
}

const access = jwt({
  exp: 2_000_000_000,
  "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" },
});

function codexDoc(extra: Record<string, unknown> = {}) {
  return {
    auth_mode: "chatgpt",
    tokens: {
      access_token: access,
      refresh_token: "refresh-abc",
      ...extra,
    },
  };
}

describe("codex auth import", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "officina-codex-auth-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("converts Codex tokens to a Pi openai-codex credential", () => {
    const result = codexCredentialFromAuth(codexDoc());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.credential).toEqual({
      type: "oauth",
      access,
      refresh: "refresh-abc",
      expires: 2_000_000_000_000,
      accountId: "acct-123",
    });
  });

  it("rejects missing tokens and missing account id", () => {
    expect(codexCredentialFromAuth({}).ok).toBe(false);
    const bad = jwt({ exp: 2_000_000_000 });
    expect(
      codexCredentialFromAuth({
        tokens: { access_token: bad, refresh_token: "r" },
      }).ok,
    ).toBe(false);
  });

  it("refuses to overwrite an existing credential unless forced", () => {
    const existing = {
      openai: { type: "api_key", key: "k" },
      "openai-codex": { type: "oauth" },
    };
    const credential = {
      type: "oauth" as const,
      access,
      refresh: "r",
      expires: 1,
      accountId: "acct-123",
    };
    const refused = mergeAuthDoc(existing, credential);
    expect(refused.ok).toBe(false);
    const merged = mergeAuthDoc(existing, credential, true);
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.next.openai).toEqual(existing.openai);
      expect(merged.next["openai-codex"]).toEqual(credential);
    }
  });

  it("writes the merged Pi auth and keeps other providers", () => {
    const codexPath = join(dir, "codex-auth.json");
    const piPath = join(dir, "pi", "auth.json");
    writeFileSync(codexPath, JSON.stringify(codexDoc()));
    const first = importCodexAuthFiles({ codexPath, piPath, nowMs: 1 });
    expect(first.ok).toBe(true);
    const saved = JSON.parse(readFileSync(piPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(saved["openai-codex"]).toMatchObject({
      type: "oauth",
      access,
      accountId: "acct-123",
    });
    expect(statSync(piPath).mode & 0o777).toBe(0o600);
    const refused = importCodexAuthFiles({ codexPath, piPath, nowMs: 1 });
    expect(refused.ok).toBe(false);
    const forced = importCodexAuthFiles({
      codexPath,
      piPath,
      force: true,
      nowMs: 1,
    });
    expect(forced.ok).toBe(true);
  });

  it("reports a missing Codex auth file", () => {
    const result = importCodexAuthFiles({
      codexPath: join(dir, "missing.json"),
      piPath: join(dir, "pi-auth.json"),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not found");
  });
});
