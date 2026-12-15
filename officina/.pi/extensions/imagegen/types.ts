// Shared contracts for the imagegen extension.

export type ImageProvider = "gpt" | "gemini";

export const IMAGE_PROVIDERS: readonly ImageProvider[] = ["gpt", "gemini"];

export interface ImageRequest {
  prompt: string;
  size?: string;
  aspectRatio?: string;
  imageSize?: string;
  quality?: string;
  background?: string;
  outputFormat?: string;
  referencePaths?: string[];
}

export interface GeneratedImage {
  dataBase64: string;
  mimeType: string;
  revisedPrompt?: string;
}

export type ProviderResult =
  | { ok: true; model: string; images: GeneratedImage[] }
  | { ok: false; error: string };

export interface ProviderDeps {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => Buffer;
  agentDir?: string;
}

export interface SavedImage {
  path: string;
  relativePath: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
}
