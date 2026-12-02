// Sub-coder model resolution (2026-12-02).
//
// WHY: a child loads ONLY `llama-cpp-provider` + `tool-gating`, so any
// virtual/officina-routed model id (`officina/lapis`, `caduceus/…`) has no
// resolver inside the child. Passing the parent's id through produced a hard
// 401 from the gateway ("Wrong API Key") which pi reports as `stopReason:
// error` while still exiting 0 — so the failure looked like an empty but
// successful report. Captured live 2026-12-02; see the plan's §2/D1.
//
// This module is PURE decision logic: given the parent's model id, the local
// engine's model id, and an optional explicit override, decide which `--model`
// string (if any) the child may receive. The probe that discovers the engine
// model lives in spawn.ts (`resolveEngineModel`), the failure rendering in
// index.ts (`buildContent`).

import {
  ENGINE_PROVIDER_ID,
  isEngineProvider,
} from "../_shared/engine-provider.ts";

/**
 * Providers pi itself registers from configuration/env. A child inherits the
 * same environment, so a parent running on one of these can hand the id down
 * unchanged. Everything else (officina/lapis, caduceus/*, adaptive lanes) is a
 * VIRTUAL provider resolved by an extension the child does not load.
 */
export const BUILTIN_PROVIDER_IDS: readonly string[] = [
  "openai",
  "anthropic",
  "google",
  "google-vertex",
  "openrouter",
  "groq",
  "mistral",
  "deepseek",
  "xai",
  "cerebras",
  "together",
  "fireworks",
  "azure",
  "amazon-bedrock",
  "github-copilot",
  "ollama",
  "lmstudio",
  "zai",
];

export interface SplitModelId {
  provider: string;
  model: string;
}

export type ChildModelChoice =
  | { ok: true; model: string; source: "override" | "parent" | "engine" }
  | { ok: false; error: string };

/**
 * Split "provider/model" into its parts. Model ids may contain slashes
 * (`officina/lapis/2`), so only the FIRST separator counts.
 */
export function splitModelId(
  raw: string | undefined | null,
): SplitModelId | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  const i = t.indexOf("/");
  if (i <= 0 || i === t.length - 1) return null;
  return { provider: t.slice(0, i), model: t.slice(i + 1) };
}

/** Can a sub-coder resolve this provider? Engine spellings, or a pi built-in. */
export function childAcceptsProvider(
  provider: string | undefined | null,
): boolean {
  if (!provider) return false;
  if (isEngineProvider(provider)) return true;
  return BUILTIN_PROVIDER_IDS.includes(provider.toLowerCase());
}

/**
 * Normalise an engine model reference to `vitriol/<id>`-style provider/model.
 * Accepts a bare alias (`Lapis Occultus`) and the legacy engine spellings, so
 * an operator can set OFFICINA_SUBCODER_MODEL to either form.
 */
export function normalizeEngineModel(
  raw: string | undefined | null,
  provider: string = ENGINE_PROVIDER_ID,
): string | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  const split = splitModelId(t);
  if (!split) return `${provider}/${t}`;
  if (isEngineProvider(split.provider)) return `${provider}/${split.model}`;
  return `${split.provider}/${split.model}`;
}

/**
 * Which model may the child run?
 *
 * Order (each step an early return):
 *   1. explicit override (operator escape hatch, any provider);
 *   2. a parent model the child can resolve — reuse it (identical backend);
 *   3. otherwise the local engine model (children are read-only, so running
 *      them on the resident local model is the cheap, safe default);
 *   4. no engine and nothing resolvable — FAIL with an actionable message
 *      rather than spawn a child that is guaranteed to 401.
 */
export function chooseChildModel(input: {
  parent?: string;
  engine?: string | null;
  override?: string;
}): ChildModelChoice {
  const override = normalizeEngineModel(input.override);
  if (override) return { ok: true, model: override, source: "override" };

  const engine = normalizeEngineModel(input.engine);
  const parent = splitModelId(input.parent);

  if (!parent) {
    if (engine) return { ok: true, model: engine, source: "engine" };
    return {
      ok: false,
      error:
        "sub-coder cannot run: no model was passed and no local engine model was resolved. " +
        `Start the engine, or set OFFICINA_SUBCODER_MODEL=${ENGINE_PROVIDER_ID}/<model>.`,
    };
  }

  if (childAcceptsProvider(parent.provider)) {
    return {
      ok: true,
      model: `${parent.provider}/${parent.model}`,
      source: "parent",
    };
  }

  if (engine) return { ok: true, model: engine, source: "engine" };

  return {
    ok: false,
    error:
      `sub-coder cannot run: parent model "${input.parent}" is served by a virtual provider ` +
      `("${parent.provider}") that sub-coders do not load, and no local engine model could be ` +
      `resolved. Start the engine, or set OFFICINA_SUBCODER_MODEL=${ENGINE_PROVIDER_ID}/<model>.`,
  };
}
