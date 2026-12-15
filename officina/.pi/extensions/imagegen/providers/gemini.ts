// Gemini image provider: Nano Banana through the Interactions API.

import { envString } from "../../_shared/config.ts";
import { detectMime } from "../store.ts";
import type {
  GeneratedImage,
  ImageRequest,
  ProviderDeps,
  ProviderResult,
} from "../types.ts";

const ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/interactions";
const API_REVISION = "2026-05-20";
const TIMEOUT_MS = 300_000;

export function geminiImageModel(env: NodeJS.ProcessEnv = process.env): string {
  return (
    envString("OFFICINA_GEMINI_IMAGE_MODEL", env) || "gemini-nano-banana-3"
  );
}

function responseFormat(
  req: ImageRequest,
): Record<string, unknown> | undefined {
  const format: Record<string, unknown> = { type: "image" };
  if (req.aspectRatio) format.aspect_ratio = req.aspectRatio;
  if (req.imageSize) format.image_size = req.imageSize;
  if (req.background) format.background = req.background;
  const fmt = req.outputFormat?.toLowerCase();
  if (fmt === "png" || fmt === "jpg" || fmt === "jpeg" || fmt === "webp") {
    format.mime_type = fmt === "jpg" ? "image/jpeg" : `image/${fmt}`;
  }
  return Object.keys(format).length > 1 ? format : undefined;
}

function inputBlocks(
  req: ImageRequest,
  deps: ProviderDeps,
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [
    { type: "text", text: req.prompt },
  ];
  for (const path of req.referencePaths ?? []) {
    if (!deps.readFile) break;
    const bytes = deps.readFile(path);
    input.push({
      type: "image",
      mime_type: detectMime(bytes) ?? "image/png",
      data: bytes.toString("base64"),
    });
  }
  return input;
}

function imageFromBlock(block: unknown): GeneratedImage | undefined {
  if (!block || typeof block !== "object" || Array.isArray(block))
    return undefined;
  const row = block as Record<string, unknown>;
  if (typeof row.data !== "string" || !row.data) return undefined;
  const mime =
    typeof row.mime_type === "string"
      ? row.mime_type
      : typeof row.mimeType === "string"
        ? row.mimeType
        : "image/png";
  return { dataBase64: row.data, mimeType: mime };
}

function parseInteractions(body: Record<string, unknown>): GeneratedImage[] {
  const images: GeneratedImage[] = [];
  const direct = imageFromBlock(body.output_image);
  if (direct) images.push(direct);
  const steps = body.steps;
  if (Array.isArray(steps)) {
    for (const step of steps) {
      if (!step || typeof step !== "object") continue;
      const row = step as Record<string, unknown>;
      if (row.type !== "model_output" || !Array.isArray(row.content)) continue;
      for (const block of row.content) {
        const img = imageFromBlock(block);
        if (img) images.push(img);
      }
    }
  }
  const candidates = body.candidates;
  if (images.length === 0 && Array.isArray(candidates)) {
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      const content = (candidate as Record<string, unknown>).content;
      if (!content || typeof content !== "object") continue;
      const parts = (content as Record<string, unknown>).parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        const inline = (part as Record<string, unknown>).inlineData;
        if (!inline || typeof inline !== "object") continue;
        const row = inline as Record<string, unknown>;
        if (typeof row.data === "string") {
          images.push({
            dataBase64: row.data,
            mimeType:
              typeof row.mimeType === "string" ? row.mimeType : "image/png",
          });
        }
      }
    }
  }
  return images;
}

export async function generateGeminiImage(
  req: ImageRequest,
  deps: ProviderDeps = {},
): Promise<ProviderResult> {
  const env = deps.env ?? process.env;
  const key = (env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? "").trim();
  if (!key) {
    return {
      ok: false,
      error:
        "Gemini image provider has no credentials — set GEMINI_API_KEY (or GOOGLE_API_KEY)",
    };
  }
  const prompt = req.prompt.trim();
  if (!prompt) return { ok: false, error: "prompt is required" };
  const model = geminiImageModel(env);
  const body: Record<string, unknown> = {
    model,
    input: inputBlocks({ ...req, prompt }, deps),
  };
  const format = responseFormat(req);
  if (format) body.response_format = format;
  const fetchImpl = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: {
        "x-goog-api-key": key,
        "Content-Type": "application/json",
        "Api-Revision": API_REVISION,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      error: `Gemini image request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!response.ok) {
    const text = (await response.text().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim();
    return {
      ok: false,
      error: `Gemini image request failed (HTTP ${response.status})${text ? `: ${text.slice(0, 300)}` : ""}`,
    };
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    const raw: unknown = await response.json();
    parsed =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : undefined;
  } catch {
    parsed = undefined;
  }
  const images = parsed ? parseInteractions(parsed) : [];
  if (!images.length) {
    return { ok: false, error: "Gemini image response contained no image" };
  }
  return { ok: true, model, images };
}
