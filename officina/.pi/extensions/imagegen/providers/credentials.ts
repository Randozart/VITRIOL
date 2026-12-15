// Read Pi's stored OAuth credentials for GPT fallbacks. Never logs secrets.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { envString } from "../../_shared/config.ts";
import type { ProviderDeps } from "../types.ts";

export interface OAuthCredential {
  access: string;
  accountId?: string;
}

export function piAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom =
    envString("OFFICINA_CODING_AGENT_DIR", env) ||
    envString("PI_CODING_AGENT_DIR", env);
  return custom || join(homedir(), ".pi", "agent");
}

export function readPiOAuth(
  provider: "openai" | "openai-codex",
  deps: ProviderDeps = {},
): OAuthCredential | undefined {
  const env = deps.env ?? process.env;
  const dir = deps.agentDir ?? piAgentDir(env);
  const path = join(dir, "auth.json");
  if (!existsSync(path)) return undefined;
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    const entry = doc[provider];
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return undefined;
    const row = entry as Record<string, unknown>;
    if (row.type !== "oauth" || typeof row.access !== "string" || !row.access) {
      return undefined;
    }
    return {
      access: row.access,
      accountId: typeof row.accountId === "string" ? row.accountId : undefined,
    };
  } catch {
    return undefined;
  }
}
