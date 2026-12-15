// imagegen — GPT/Gemini image generation with an explicit persisted provider
// toggle. Ported from the Codex `imagegen` skill (Apache-2.0 attribution in
// THIRD_PARTY_NOTICES.md).

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { normalizeProvider, readProvider, writeProvider } from "./config.ts";
import { generateGeminiImage } from "./providers/gemini.ts";
import { generateGptImage } from "./providers/gpt.ts";
import { saveGeneratedImage } from "./store.ts";
import type {
  ImageProvider,
  ImageRequest,
  ProviderDeps,
  ProviderResult,
  SavedImage,
} from "./types.ts";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "skills");

function defaultReadFile(path: string): Buffer {
  return readFileSync(path);
}

function providerLabel(provider: ImageProvider): string {
  return provider === "gpt" ? "GPT" : "Gemini";
}

function chooseProvider(
  requested: ImageProvider | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { provider: ImageProvider; warning?: string } {
  if (requested) return { provider: requested };
  const state = readProvider(env);
  return { provider: state.provider, warning: state.warning };
}

async function runProvider(
  provider: ImageProvider,
  req: ImageRequest,
  deps: ProviderDeps,
): Promise<ProviderResult> {
  if (provider === "gemini") return generateGeminiImage(req, deps);
  return generateGptImage(req, deps);
}

export interface GenerationInput {
  prompt: string;
  provider?: string;
  size?: string;
  aspect_ratio?: string;
  image_size?: string;
  quality?: string;
  background?: string;
  output_format?: string;
  reference_paths?: string[];
  out_path?: string;
  save_dir?: string;
}

export interface GenerationOutcome {
  ok: boolean;
  text: string;
  provider?: ImageProvider;
  model?: string;
  images?: SavedImage[];
}

export async function runGeneration(
  input: GenerationInput,
  cwd: string,
  deps: ProviderDeps = {},
): Promise<GenerationOutcome> {
  const env = deps.env ?? process.env;
  const explicit = input.provider
    ? normalizeProvider(input.provider)
    : undefined;
  if (input.provider && !explicit) {
    return { ok: false, text: `unknown image provider: ${input.provider}` };
  }
  const { provider, warning } = chooseProvider(explicit, env);
  const prompt = input.prompt?.trim() ?? "";
  if (!prompt) return { ok: false, text: "prompt is required" };
  const readFile = deps.readFile ?? defaultReadFile;
  const refs = (input.reference_paths ?? []).map((p) => resolve(cwd, p));
  const req: ImageRequest = {
    prompt,
    size: input.size,
    aspectRatio: input.aspect_ratio,
    imageSize: input.image_size,
    quality: input.quality,
    background: input.background,
    outputFormat: input.output_format,
    referencePaths: refs.length ? refs : undefined,
  };
  const result = await runProvider(provider, req, { ...deps, readFile });
  if (!result.ok) return { ok: false, text: result.error, provider };
  const saved: SavedImage[] = [];
  try {
    for (const image of result.images) {
      saved.push(
        saveGeneratedImage(image, {
          cwd,
          prompt,
          outPath: result.images.length === 1 ? input.out_path : undefined,
          saveDir: input.save_dir,
        }),
      );
    }
  } catch (error) {
    return {
      ok: false,
      text: error instanceof Error ? error.message : String(error),
      provider,
      model: result.model,
    };
  }
  const lines = saved.map(
    (img) =>
      `image (${img.mime}, ${img.width}x${img.height}, ${Math.round(img.bytes / 1024)} KiB): ${img.relativePath}`,
  );
  const prefix = warning ? `${warning}\n` : "";
  const text = `${prefix}${providerLabel(provider)} · ${result.model}\n${lines.join("\n")}\n\nprompt: ${prompt}`;
  return { ok: true, text, provider, model: result.model, images: saved };
}

function toolContent(outcome: GenerationOutcome): {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
} {
  if (!outcome.ok) {
    return {
      content: [
        { type: "text", text: `image generation failed: ${outcome.text}` },
      ],
      details: { error: outcome.text, provider: outcome.provider },
      isError: true,
    };
  }
  const first = outcome.images?.[0];
  return {
    content: [{ type: "text", text: outcome.text }],
    details: {
      provider: outcome.provider,
      model: outcome.model,
      images: outcome.images ?? [],
      ...(first
        ? {
            image: {
              path: first.path,
              mime: first.mime,
              width: first.width,
              height: first.height,
              provider: outcome.provider,
              model: outcome.model,
            },
          }
        : {}),
    },
  };
}

async function providerCommand(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const raw = args.trim().toLowerCase();
  let provider = normalizeProvider(raw);
  if (!raw) {
    const choice = await ctx.ui.select("Image provider", [
      "gpt — OpenAI GPT Image",
      "gemini — Gemini Nano Banana",
    ]);
    if (!choice) return;
    provider = normalizeProvider(choice.split(/\s+/)[0]);
  }
  if (!provider) {
    ctx.ui.notify("usage: /image-provider [gpt|gemini]", "warning");
    return;
  }
  writeProvider(provider);
  ctx.ui.notify(`image provider → ${provider}`, "info");
}

export default function imagegen(pi: ExtensionAPI) {
  pi.on("resources_discover", () => ({ skillPaths: [SKILL_DIR] }));

  pi.registerTool({
    name: "image_generate",
    label: "Generate image",
    description: [
      "Generate or edit raster images with the configured GPT or Gemini image provider.",
      "Saves a validated PNG/JPEG/WebP under output/imagegen/ unless out_path or save_dir is given,",
      "never overwrites silently, and returns the saved path plus dimensions/provider/model.",
      "Use /image-provider to toggle providers or pass provider explicitly.",
    ].join(" "),
    parameters: Type.Object({
      prompt: Type.String({ description: "Structured image prompt" }),
      provider: Type.Optional(
        Type.Union([Type.Literal("gpt"), Type.Literal("gemini")]),
      ),
      reference_paths: Type.Optional(
        Type.Array(Type.String(), {
          description: "Local images for reference or editing",
        }),
      ),
      size: Type.Optional(
        Type.String({ description: "GPT size, e.g. 1024x1024" }),
      ),
      aspect_ratio: Type.Optional(
        Type.String({ description: "Gemini aspect ratio, e.g. 16:9" }),
      ),
      image_size: Type.Optional(
        Type.String({ description: "Gemini image size, e.g. 2K" }),
      ),
      quality: Type.Optional(
        Type.String({ description: "low | medium | high | auto" }),
      ),
      background: Type.Optional(
        Type.String({ description: "auto | opaque | transparent" }),
      ),
      output_format: Type.Optional(
        Type.String({ description: "png | jpeg | webp" }),
      ),
      out_path: Type.Optional(
        Type.String({ description: "Explicit output path (single image)" }),
      ),
      save_dir: Type.Optional(
        Type.String({
          description: "Output directory (default output/imagegen)",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const outcome = await runGeneration(params, ctx.cwd);
      return toolContent(outcome);
    },
  });

  pi.registerCommand("image-provider", {
    description: "Pick the image provider (gpt | gemini) or show it",
    handler: async (args, ctx) => {
      if (!args.trim()) {
        const state = readProvider();
        if (state.source === "file") {
          ctx.ui.notify(
            `image provider: ${state.provider} (use /image-provider gpt|gemini to change)`,
            "info",
          );
          return;
        }
      }
      await providerCommand(args, ctx);
    },
  });

  pi.registerCommand("image", {
    description: "Generate an image from a prompt with the selected provider",
    handler: async (args, ctx) => {
      const prompt = args.trim();
      if (!prompt) {
        ctx.ui.notify("usage: /image <prompt>", "warning");
        return;
      }
      const outcome = await runGeneration({ prompt }, ctx.cwd);
      ctx.ui.notify(
        outcome.ok
          ? outcome.text.split("\n").slice(0, 2).join(" · ")
          : `image generation failed: ${outcome.text}`,
        outcome.ok ? "info" : "warning",
      );
    },
  });
}
