import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProvider, writeProvider } from "./config.ts";
import {
  detectMime,
  imageDimensions,
  saveGeneratedImage,
  slugifyPrompt,
} from "./store.ts";

const TINY_PNG = (() => {
  const b = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(64, 16);
  b.writeUInt32BE(32, 20);
  return b;
})();

describe("image provider config", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "officina-image-cfg-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("defaults to gpt when nothing is configured", () => {
    expect(readProvider({}, join(dir, "none"))).toEqual({
      provider: "gpt",
      source: "default",
    });
  });

  it("lets the env override the persisted choice", () => {
    const path = join(dir, "image-provider");
    writeProvider("gemini", path);
    expect(readFileSync(path, "utf8")).toBe("gemini\n");
    expect(readProvider({}, path)).toEqual({
      provider: "gemini",
      source: "file",
    });
    expect(readProvider({ OFFICINA_IMAGE_PROVIDER: "GPT" }, path)).toEqual({
      provider: "gpt",
      source: "env",
    });
  });

  it("warns and falls back on a corrupt provider file", () => {
    const path = join(dir, "image-provider");
    writeFileSync(path, "dall-e\n");
    const state = readProvider({}, path);
    expect(state.provider).toBe("gpt");
    expect(state.source).toBe("default");
    expect(state.warning).toMatch(/invalid image-provider/);
  });
});

describe("image store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "officina-image-store-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("validates PNG and reads dimensions", () => {
    expect(detectMime(TINY_PNG)).toBe("image/png");
    expect(imageDimensions(TINY_PNG, "image/png")).toEqual({
      width: 64,
      height: 32,
    });
    expect(slugifyPrompt("A cozy alpine cabin at dawn!")).toBe(
      "a-cozy-alpine-cabin-at-dawn",
    );
  });

  it("saves non-destructively into output/imagegen", () => {
    const image = {
      dataBase64: TINY_PNG.toString("base64"),
      mimeType: "image/png",
    };
    const one = saveGeneratedImage(image, { cwd: dir, prompt: "hero" });
    expect(one.relativePath).toMatch(/^output\/imagegen\/hero\.png$/);
    expect(one.width).toBe(64);
    const two = saveGeneratedImage(image, { cwd: dir, prompt: "hero" });
    expect(two.relativePath).toMatch(/hero-v2\.png$/);
  });

  it("rejects non-image payloads and honours explicit out_path", () => {
    expect(() =>
      saveGeneratedImage(
        {
          dataBase64: Buffer.from("not an image").toString("base64"),
          mimeType: "image/png",
        },
        { cwd: dir, prompt: "bad" },
      ),
    ).toThrow(/not PNG/);
    const saved = saveGeneratedImage(
      { dataBase64: TINY_PNG.toString("base64"), mimeType: "image/png" },
      { cwd: dir, prompt: "explicit", outPath: "assets/pic.png" },
    );
    expect(saved.relativePath).toBe("assets/pic.png");
  });
});
