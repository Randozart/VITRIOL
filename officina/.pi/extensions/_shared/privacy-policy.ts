// Local-only privacy policy for Officina sessions (2026-12-26).
// Pure path matching + a fetch wrapper that adds X-Caduceus-Privacy:
// local-only for tagged projects (for example eenmanszaak repos) so the
// Caduceus overflow proxy fails closed to the local engine.

import { homedir } from "node:os";
import { resolve } from "node:path";

function expandHome(value: string, home: string): string {
  const text = value.trim();
  if (text === "~") return home;
  if (text.startsWith("~/")) return resolve(home, text.slice(2));
  return text;
}

export function localOnlyPatterns(
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || homedir(),
): string[] {
  const raw = String(env.OFFICINA_LOCAL_ONLY_PATHS ?? "").trim();
  if (!raw) return [];
  return raw
    .split(/[,:]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => expandHome(s, home));
}

function patternMatches(cwd: string, pattern: string): boolean {
  if (!pattern.includes("*")) {
    const p = pattern.replace(/\/+$/, "");
    return cwd === p || cwd.startsWith(`${p}/`);
  }
  const escaped = pattern
    .replace(/\/+$/, "")
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}(?:/.*)?$`).test(cwd);
}

export function isLocalOnlyPath(
  cwd: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || homedir(),
): boolean {
  if (!cwd) return false;
  const abs = resolve(String(cwd));
  return localOnlyPatterns(env, home).some((pattern) =>
    patternMatches(abs, pattern),
  );
}

/** Header value to attach to provider requests for this session cwd. */
export function privacyHeaderForCwd(
  cwd: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || homedir(),
): "local-only" | null {
  return isLocalOnlyPath(cwd, env, home) ? "local-only" : null;
}

/** Attach the local-only header without mutating the input headers object. */
export function headersWithPrivacy(
  headers: Record<string, string> | undefined,
  cwd: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out = { ...(headers ?? {}) };
  if (privacyHeaderForCwd(cwd, env)) {
    out["X-Caduceus-Privacy"] = "local-only";
  }
  return out;
}

/**
 * Wrap a fetch implementation so tagged sessions send X-Caduceus-Privacy:
 * local-only on every request. Untagged sessions get the same fetch untouched.
 */
export function wrapFetchWithPrivacy(
  fetcher: typeof fetch,
  localOnly: boolean,
): typeof fetch {
  if (!localOnly) return fetcher;
  return (input, init) => {
    const baseHeaders =
      init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const headers = new Headers(baseHeaders);
    headers.set("X-Caduceus-Privacy", "local-only");
    if (input instanceof Request && init == null) {
      return fetcher(new Request(input, { headers }));
    }
    return fetcher(input, { ...(init ?? {}), headers });
  };
}
