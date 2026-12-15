// Persisted GPT/Gemini image-provider choice.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { envString } from "../_shared/config.ts";
import { IMAGE_PROVIDERS, type ImageProvider } from "./types.ts";

export const DEFAULT_IMAGE_PROVIDER: ImageProvider = "gpt";

export function normalizeProvider(raw: unknown): ImageProvider | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  return IMAGE_PROVIDERS.includes(value as ImageProvider)
    ? (value as ImageProvider)
    : undefined;
}

export function imageProviderPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const home = env.OFFICINA_DIR?.trim();
  const dir =
    home && home.length > 0 ? home : join(homedir(), ".vitriol", "officina");
  return join(dir, "image-provider");
}

export interface ProviderState {
  provider: ImageProvider;
  source: "env" | "file" | "default";
  warning?: string;
}

export function readProvider(
  env: NodeJS.ProcessEnv = process.env,
  path = imageProviderPath(env),
): ProviderState {
  const fromEnv = normalizeProvider(envString("OFFICINA_IMAGE_PROVIDER", env));
  if (fromEnv) return { provider: fromEnv, source: "env" };
  if (!existsSync(path))
    return { provider: DEFAULT_IMAGE_PROVIDER, source: "default" };
  try {
    const raw = readFileSync(path, "utf8").trim();
    const parsed = normalizeProvider(raw);
    if (parsed) return { provider: parsed, source: "file" };
    return {
      provider: DEFAULT_IMAGE_PROVIDER,
      source: "default",
      warning: `invalid image-provider file (${raw.slice(0, 20)}) — using ${DEFAULT_IMAGE_PROVIDER}`,
    };
  } catch (error) {
    return {
      provider: DEFAULT_IMAGE_PROVIDER,
      source: "default",
      warning: `unreadable image-provider file: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function writeProvider(
  provider: ImageProvider,
  path = imageProviderPath(),
): void {
  if (!normalizeProvider(provider)) {
    throw new Error(`unknown image provider: ${String(provider)}`);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${provider}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
