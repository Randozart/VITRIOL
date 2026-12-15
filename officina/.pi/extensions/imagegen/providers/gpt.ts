// GPT Image provider: OpenAI Images API with OPENAI_API_KEY, or ChatGPT
// subscription OAuth through the Responses image_generation tool.

import { envString } from "../../_shared/config.ts";
import { detectMime } from "../store.ts";
import type {
  GeneratedImage,
  ImageRequest,
  ProviderDeps,
  ProviderResult,
} from "../types.ts";
import { readPiOAuth } from "./credentials.ts";

const IMAGES_URL = "https://api.openai.com/v1/images/generations";
const EDITS_URL = "https://api.openai.com/v1/images/edits";
const RESPONSES_URL = "https://api.openai.com/v1/responses";
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const TIMEOUT_MS = 180_000;

export function gptImageModel(env: NodeJS.ProcessEnv = process.env): string {
  return envString("OFFICINA_GPT_IMAGE_MODEL", env) || "gpt-image-2";
}

function responseModel(env: NodeJS.ProcessEnv): string {
  return envString("OFFICINA_GPT_RESPONSE_MODEL", env) || "gpt-6.3-astra";
}

function failure(status: number, body: string): ProviderResult {
  const detail = body.replace(/\s+/g, " ").trim().slice(0, 300);
  return {
    ok: false,
    error: `GPT image request failed (HTTP ${status})${detail ? `: ${detail}` : ""}`,
  };
}

async function readJson(
  response: Response,
): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = await response.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function imageListFromOpenAi(body: Record<string, unknown>): GeneratedImage[] {
  const data = body.data;
  if (!Array.isArray(data)) return [];
  return data.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (typeof row.b64_json !== "string" || !row.b64_json) return [];
    return [
      {
        dataBase64: row.b64_json,
        mimeType: "image/png",
        revisedPrompt:
          typeof row.revised_prompt === "string"
            ? row.revised_prompt
            : undefined,
      },
    ];
  });
}

function imagesFromResponses(body: Record<string, unknown>): GeneratedImage[] {
  const output = body.output;
  if (!Array.isArray(output)) return [];
  return output.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (
      row.type !== "image_generation_call" ||
      typeof row.result !== "string"
    ) {
      return [];
    }
    return [
      {
        dataBase64: row.result,
        mimeType: "image/png",
        revisedPrompt:
          typeof row.revised_prompt === "string"
            ? row.revised_prompt
            : undefined,
      },
    ];
  });
}

function generationPayload(
  req: ImageRequest,
  model: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model,
    prompt: req.prompt,
    n: 1,
  };
  if (req.size) payload.size = req.size;
  if (req.quality) payload.quality = req.quality;
  if (req.background) payload.background = req.background;
  if (req.outputFormat) payload.output_format = req.outputFormat;
  return payload;
}

function responseTool(
  req: ImageRequest,
  model: string,
): Record<string, unknown> {
  const tool: Record<string, unknown> = { type: "image_generation", model };
  if (req.size) tool.size = req.size;
  if (req.quality) tool.quality = req.quality;
  if (req.background) tool.background = req.background;
  if (req.outputFormat) tool.output_format = req.outputFormat;
  return tool;
}

async function callImagesApi(
  req: ImageRequest,
  key: string,
  model: string,
  deps: ProviderDeps,
): Promise<ProviderResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const refs = req.referencePaths ?? [];
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  if (refs.length > 0) {
    const readFile = deps.readFile;
    if (!readFile) return { ok: false, error: "reference images unavailable" };
    const form = new FormData();
    form.set("model", model);
    form.set("prompt", req.prompt);
    if (req.size) form.set("size", req.size);
    if (req.quality) form.set("quality", req.quality);
    if (req.background) form.set("background", req.background);
    if (req.outputFormat) form.set("output_format", req.outputFormat);
    for (const path of refs) {
      const bytes = readFile(path);
      const mime = detectMime(bytes) ?? "image/png";
      form.append(
        "image[]",
        new Blob([Uint8Array.from(bytes)], { type: mime }),
        path.split("/").pop() ?? "image.png",
      );
    }
    response = await fetchImpl(EDITS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal,
    });
  } else {
    response = await fetchImpl(IMAGES_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(generationPayload(req, model)),
      signal,
    });
  }
  if (!response.ok) return failure(response.status, await response.text());
  const body = await readJson(response);
  const images = body ? imageListFromOpenAi(body) : [];
  if (!images.length)
    return { ok: false, error: "GPT image response contained no image" };
  return { ok: true, model, images };
}

async function callResponsesApi(
  req: ImageRequest,
  access: string,
  model: string,
  deps: ProviderDeps,
  codex: boolean,
  accountId?: string,
): Promise<ProviderResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const readFile = deps.readFile;
  const content: Array<Record<string, unknown>> = [
    { type: "input_text", text: req.prompt },
  ];
  for (const path of req.referencePaths ?? []) {
    if (!readFile) break;
    const bytes = readFile(path);
    const mime = detectMime(bytes) ?? "image/png";
    content.push({
      type: "input_image",
      image_url: `data:${mime};base64,${bytes.toString("base64")}`,
    });
  }
  const body: Record<string, unknown> = {
    model: codex ? responseModel(env) || "gpt-6.1-sol" : responseModel(env),
    input: [{ role: "user", content }],
    tools: [responseTool(req, gptImageModel(env))],
  };
  if (codex) body.stream = false;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${access}`,
    "Content-Type": "application/json",
  };
  if (codex && accountId) headers["chatgpt-account-id"] = accountId;
  const response = await fetchImpl(
    codex ? CODEX_RESPONSES_URL : RESPONSES_URL,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!response.ok) return failure(response.status, await response.text());
  const parsed = await readJson(response);
  const images = parsed ? imagesFromResponses(parsed) : [];
  if (!images.length) {
    return {
      ok: false,
      error: "GPT Responses call returned no image_generation_call result",
    };
  }
  return { ok: true, model: gptImageModel(env), images };
}

export async function generateGptImage(
  req: ImageRequest,
  deps: ProviderDeps = {},
): Promise<ProviderResult> {
  const env = deps.env ?? process.env;
  const prompt = req.prompt.trim();
  if (!prompt) return { ok: false, error: "prompt is required" };
  const model = gptImageModel(env);
  const key = env.OPENAI_API_KEY?.trim();
  if (key) return callImagesApi({ ...req, prompt }, key, model, deps);

  const chatgpt = readPiOAuth("openai", deps);
  if (chatgpt) {
    return callResponsesApi(
      { ...req, prompt },
      chatgpt.access,
      model,
      deps,
      false,
    );
  }
  const codex = readPiOAuth("openai-codex", deps);
  if (codex) {
    return callResponsesApi(
      { ...req, prompt },
      codex.access,
      model,
      deps,
      true,
      codex.accountId,
    );
  }
  return {
    ok: false,
    error:
      "GPT image provider has no credentials — set OPENAI_API_KEY, or import/sign in ChatGPT OAuth (/codex-import-auth or pi /login openai)",
  };
}
