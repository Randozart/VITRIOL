// codex-auth import: copy Codex CLI's ChatGPT OAuth credential into Pi's
// auth store as the openai-codex provider. Pure conversion/merge helpers live
// here so tests never touch the operator's real auth files.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export interface PiOAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  accountId: string;
}

export type ImportResult =
  { ok: true; credential: PiOAuthCredential } | { ok: false; error: string };

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

export function decodeJwtClaims(token: string): JsonRecord | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
    const parsed: unknown = JSON.parse(
      Buffer.from(padded, "base64").toString("utf8"),
    );
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function accountIdFromToken(access: string): string | undefined {
  const claims = decodeJwtClaims(access);
  const auth = asRecord(claims?.["https://api.openai.com/auth"]);
  const id = auth.chatgpt_account_id;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

function expiresFromToken(access: string): number | undefined {
  const claims = decodeJwtClaims(access);
  const exp = claims?.exp;
  if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) {
    return Math.trunc(exp * 1000);
  }
  return undefined;
}

/** Convert Codex auth.json content into a Pi openai-codex OAuth credential. */
export function codexCredentialFromAuth(
  authDoc: unknown,
  nowMs = Date.now(),
): ImportResult {
  const doc = asRecord(authDoc);
  const tokens = asRecord(doc.tokens);
  const access = tokens.access_token;
  const refresh = tokens.refresh_token;
  if (typeof access !== "string" || !access.trim()) {
    return { ok: false, error: "codex auth has no ChatGPT access_token" };
  }
  if (typeof refresh !== "string" || !refresh.trim()) {
    return { ok: false, error: "codex auth has no refresh_token" };
  }
  const accountId =
    accountIdFromToken(access) ??
    (typeof tokens.account_id === "string" && tokens.account_id.trim()
      ? tokens.account_id.trim()
      : undefined);
  if (!accountId) {
    return { ok: false, error: "codex access token has no ChatGPT account id" };
  }
  const expires =
    expiresFromToken(access) ??
    (typeof tokens.expires === "number" ? tokens.expires : nowMs + 3_600_000);
  return {
    ok: true,
    credential: { type: "oauth", access, refresh, expires, accountId },
  };
}

export function mergeAuthDoc(
  existing: unknown,
  credential: PiOAuthCredential,
  force = false,
): { ok: true; next: JsonRecord } | { ok: false; error: string } {
  const doc = asRecord(existing);
  if (!force && doc["openai-codex"] !== undefined) {
    return {
      ok: false,
      error:
        "openai-codex credential already exists in Pi auth — pass --force to overwrite it",
    };
  }
  return { ok: true, next: { ...doc, "openai-codex": credential } };
}

export function codexAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  return join(home, "auth.json");
}

export function piAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  const custom =
    env.OFFICINA_CODING_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim();
  const dir = custom || join(homedir(), ".pi", "agent");
  return join(dir, "auth.json");
}

function writeAtomicPrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export interface ImportFilesOptions {
  codexPath?: string;
  piPath?: string;
  force?: boolean;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Read the two auth files, convert and atomically merge the credential. */
export function importCodexAuthFiles(
  options: ImportFilesOptions = {},
): ImportResult {
  const env = options.env ?? process.env;
  const codexPath = options.codexPath ?? codexAuthPath(env);
  const target = options.piPath ?? piAuthPath(env);
  if (!existsSync(codexPath)) {
    return { ok: false, error: `Codex auth file not found: ${codexPath}` };
  }
  let codexDoc: unknown;
  try {
    codexDoc = JSON.parse(readFileSync(codexPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      error: `Cannot parse Codex auth: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const converted = codexCredentialFromAuth(codexDoc, options.nowMs);
  if (!converted.ok) return converted;
  let existing: unknown = {};
  if (existsSync(target)) {
    try {
      existing = JSON.parse(readFileSync(target, "utf8"));
    } catch (error) {
      return {
        ok: false,
        error: `Cannot parse Pi auth: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const merged = mergeAuthDoc(existing, converted.credential, options.force);
  if (!merged.ok) return merged;
  try {
    if (existsSync(target)) {
      const backup = `${target}.bak-codex-${Date.now()}`;
      writeAtomicPrivate(backup, JSON.stringify(existing, null, 2) + "\n");
    }
    writeAtomicPrivate(target, JSON.stringify(merged.next, null, 2) + "\n");
  } catch (error) {
    return {
      ok: false,
      error: `Cannot write Pi auth: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return converted;
}
