import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateGeminiImage } from "./providers/gemini.ts";
import { generateGptImage } from "./providers/gpt.ts";
import { runGeneration } from "./index.ts";

const TINY_PNG = (() => {
  const b = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(64, 16);
  b.writeUInt32BE(32, 20);
  return b;
})();
const B64 = TINY_PNG.toString("base64");

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("GPT image provider", () => {
  it("uses the Images API with OPENAI_API_KEY", async () => {
    const fetchImpl = vi.fn(
      async (url: URL | RequestInfo, init?: RequestInit) => {
        expect(String(url)).toBe(
          "https://api.openai.com/v1/images/generations",
        );
        expect((init?.headers as Record<string, string>).Authorization).toBe(
          "Bearer key-1",
        );
        return json({ data: [{ b64_json: B64 }] });
      },
    ) as unknown as typeof fetch;
    const result = await generateGptImage(
      { prompt: "a mug", size: "1024x1024", quality: "low" },
      { fetchImpl, env: { OPENAI_API_KEY: "key-1" } },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.images[0]!.dataBase64).toBe(B64);
  });

  it("reports missing credentials clearly", async () => {
    const result = await generateGptImage(
      { prompt: "x" },
      { env: {}, agentDir: "/nonexistent" },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("OPENAI_API_KEY");
  });

  it("falls back to a Pi ChatGPT OAuth credential via Responses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "officina-image-auth-"));
    try {
      writeFileSync(
        join(dir, "auth.json"),
        JSON.stringify({ openai: { type: "oauth", access: "tok-1" } }),
      );
      const fetchImpl = vi.fn(async (url: URL | RequestInfo) => {
        expect(String(url)).toBe("https://api.openai.com/v1/responses");
        return json({
          output: [{ type: "image_generation_call", result: B64 }],
        });
      }) as unknown as typeof fetch;
      const result = await generateGptImage(
        { prompt: "a fox" },
        { fetchImpl, env: {}, agentDir: dir },
      );
      expect(result.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces HTTP errors without echoing secrets", async () => {
    const fetchImpl = (async () =>
      json(
        { error: { message: "bad request" } },
        400,
      )) as unknown as typeof fetch;
    const result = await generateGptImage(
      { prompt: "x" },
      { fetchImpl, env: { OPENAI_API_KEY: "secret-key" } },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("HTTP 400");
      expect(result.error).not.toContain("secret-key");
    }
  });
});

describe("Gemini image provider", () => {
  it("calls the Interactions endpoint and parses output_image", async () => {
    let seenUrl = "";
    let seenKey = "";
    const fetchImpl = vi.fn(
      async (url: URL | RequestInfo, init?: RequestInit) => {
        seenUrl = String(url);
        seenKey =
          (init?.headers as Record<string, string>)["x-goog-api-key"] ?? "";
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.model).toBe("gemini-nano-banana-3");
        expect(body.response_format).toMatchObject({
          type: "image",
          aspect_ratio: "16:9",
        });
        return json({ output_image: { data: B64, mime_type: "image/png" } });
      },
    ) as unknown as typeof fetch;
    const result = await generateGeminiImage(
      { prompt: "a fox", aspectRatio: "16:9", imageSize: "2K" },
      { fetchImpl, env: { GEMINI_API_KEY: "gem-key" } },
    );
    expect(result.ok).toBe(true);
    expect(seenUrl).toContain("/v1beta/interactions");
    expect(seenKey).toBe("gem-key");
    if (result.ok) expect(result.model).toBe("gemini-nano-banana-3");
  });

  it("supports multi-image model_output steps and missing key", async () => {
    const fetchImpl = (async () =>
      json({
        steps: [
          { type: "model_output", content: [{ type: "image", data: B64 }] },
          { type: "model_output", content: [{ type: "image", data: B64 }] },
        ],
      })) as unknown as typeof fetch;
    const result = await generateGeminiImage(
      { prompt: "pair" },
      { fetchImpl, env: { GOOGLE_API_KEY: "g" } },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.images).toHaveLength(2);
    const missing = await generateGeminiImage({ prompt: "x" }, { env: {} });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("GEMINI_API_KEY");
  });
});

describe("runGeneration", () => {
  it("saves a provider result and reports its path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "officina-image-run-"));
    try {
      const fetchImpl = (async () =>
        json({ data: [{ b64_json: B64 }] })) as unknown as typeof fetch;
      const result = await runGeneration({ prompt: "a quiet cabin" }, dir, {
        fetchImpl,
        env: { OPENAI_API_KEY: "k" },
        agentDir: join(dir, "missing"),
      });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("output/imagegen/a-quiet-cabin.png");
      expect(result.images?.[0]?.width).toBe(64);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an unknown provider", async () => {
    const result = await runGeneration(
      { prompt: "x", provider: "dall-e" },
      "/tmp",
      {},
    );
    expect(result.ok).toBe(false);
    expect(result.text).toContain("unknown image provider");
  });
});
