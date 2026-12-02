// Engine endpoint discovery for NON-provider callers (2026-12-02).
//
// Why this lives in `_shared`: the subagent spawner needs the local engine's
// base URL to discover its model alias, and it must not import
// `llama-cpp-provider` (the extension-boundary gate forbids NEW cross-extension
// imports; extensions may only import `_shared`). The provider keeps the full
// merge logic (`loadProviders`: package defaults → user override → env); this
// module answers the ONE question a non-provider caller has: "where is the
// engine, and what models does it advertise?".
//
// Deliberately small and dependency-free: read the override file, fall back to
// the package file, honour the legacy per-provider env override. No caching —
// callers cache (see subagent/spawn.ts:resolveEngineModel).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ENGINE_PROVIDER_ID,
  LEGACY_ENGINE_PROVIDER_IDS,
  isEngineProvider,
} from "./engine-provider.ts";

/** Per-provider base-URL env overrides (mirrors llama-cpp-provider/config.ts). */
const BASE_URL_ENV: Record<string, string> = {
  vitriol: "LLAMACPP_BASE_URL",
  llamacpp: "LLAMACPP_BASE_URL",
  "llama.cpp": "LLAMACPP_BASE_URL",
  ollama: "OLLAMA_BASE_URL",
  lmstudio: "LMSTUDIO_BASE_URL",
};

/** Resolution order for the user override file (mirrors the provider). */
export function overrideModelsPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (env.LITTLE_CODER_MODELS_FILE) return env.LITTLE_CODER_MODELS_FILE;
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, "little-coder", "models.json");
  const home = env.HOME || env.USERPROFILE || homedir();
  return home
    ? join(home, ".config", "little-coder", "models.json")
    : undefined;
}

interface ProviderDoc {
  providers?: Record<string, { baseUrl?: unknown } | undefined>;
}

function readProviders(path: string | undefined): ProviderDoc["providers"] {
  if (!path || !existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as ProviderDoc;
    return parsed?.providers;
  } catch {
    return undefined; // a broken override must not break dispatch
  }
}

/**
 * Base URL of the local engine, or null.
 *
 * Precedence matches the provider exactly (`applyEnvOverrides` runs last
 * there): env override → user override file → package default. A moved
 * endpoint is the operator's current truth, so it beats the shipped file.
 */
export function engineBaseUrl(
  pkgRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const envOverride =
    env[BASE_URL_ENV[ENGINE_PROVIDER_ID] ?? "LLAMACPP_BASE_URL"];
  const fromEnv = String(envOverride ?? "").trim();

  const user = readProviders(overrideModelsPath(env));
  const pkg = readProviders(join(pkgRoot, "models.json"));

  const pick = (providers: ProviderDoc["providers"]): string | null => {
    if (!providers) return null;
    // Canonical spelling first, then the legacy aliases.
    for (const id of [ENGINE_PROVIDER_ID, ...LEGACY_ENGINE_PROVIDER_IDS]) {
      const url = providers[id]?.baseUrl;
      if (typeof url === "string" && url.trim()) return url.trim();
    }
    return null;
  };

  return (fromEnv || null) ?? pick(user) ?? pick(pkg);
}

/** Is this provider id one of the local engine's spellings? (re-export) */
export { isEngineProvider };

/**
 * OpenAI-compatible model-list URL. A base URL usually already ends in `/v1`
 * (`http://127.0.0.1:8279/v1`), so a naive append produced `/v1/v1/models` — a
 * silent 404 that kept the engine alias out of the registry (2026-11-10).
 * Single implementation: the provider re-exports this one.
 */
export function modelsUrlFor(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (/\/v1\/models$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/models`;
  return `${trimmed}/v1/models`;
}

/** First model id out of an OpenAI-style or llama.cpp `/v1/models` payload. */
export function firstModelId(payload: unknown): string | null {
  const p = payload as {
    models?: Array<{ model?: unknown }>;
    data?: Array<{ id?: unknown }>;
  };
  const llama = p?.models?.[0]?.model;
  if (typeof llama === "string" && llama.trim()) return llama.trim();
  const openai = p?.data?.[0]?.id;
  if (typeof openai === "string" && openai.trim()) return openai.trim();
  return null;
}
