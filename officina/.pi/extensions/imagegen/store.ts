// Image artifact validation and non-destructive storage.

import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { GeneratedImage, SavedImage } from "./types.ts";

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

export function detectMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

function jpegSize(bytes: Buffer): { width: number; height: number } {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1]!;
    const len = bytes.readUInt16BE(i + 2);
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof) {
      return {
        height: bytes.readUInt16BE(i + 5),
        width: bytes.readUInt16BE(i + 7),
      };
    }
    if (len < 2) break;
    i += 2 + len;
  }
  return { width: 0, height: 0 };
}

function webpSize(bytes: Buffer): { width: number; height: number } {
  const chunk = bytes.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X" && bytes.length >= 30) {
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return { width, height };
  }
  if (chunk === "VP8L" && bytes.length >= 25) {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8 " && bytes.length >= 30) {
    return {
      width: bytes.readUInt16LE(26) & 0x3fff,
      height: bytes.readUInt16LE(28) & 0x3fff,
    };
  }
  return { width: 0, height: 0 };
}

export function imageDimensions(
  bytes: Buffer,
  mime: string,
): { width: number; height: number } {
  if (mime === "image/png" && bytes.length >= 24) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (mime === "image/jpeg") return jpegSize(bytes);
  if (mime === "image/webp") return webpSize(bytes);
  return { width: 0, height: 0 };
}

export function slugifyPrompt(prompt: string): string {
  const slug = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "image";
}

export function extensionFor(mime: string, requested?: string): string {
  const fmt = requested?.trim().toLowerCase();
  if (fmt === "jpg" || fmt === "jpeg") return "jpg";
  if (fmt === "webp") return "webp";
  if (fmt === "png") return "png";
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  return "png";
}

function uniquePath(dir: string, base: string, ext: string): string {
  const first = join(dir, `${base}.${ext}`);
  if (!existsSync(first)) return first;
  for (let n = 2; n < 10_000; n += 1) {
    const candidate = join(dir, `${base}-v${n}.${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(dir, `${base}-${Date.now()}.${ext}`);
}

export interface SaveOptions {
  cwd: string;
  outPath?: string;
  saveDir?: string;
  prompt: string;
}

export function saveGeneratedImage(
  image: GeneratedImage,
  options: SaveOptions,
): SavedImage {
  const bytes = Buffer.from(image.dataBase64, "base64");
  if (bytes.length === 0) throw new Error("image response was empty");
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(
      `image exceeds ${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))} MiB cap`,
    );
  }
  const mime = detectMime(bytes);
  if (!mime) throw new Error("image response is not PNG, JPEG or WebP");
  const dims = imageDimensions(bytes, mime);
  const dir = options.saveDir
    ? join(options.cwd, options.saveDir)
    : join(options.cwd, "output", "imagegen");
  const target = options.outPath
    ? join(options.cwd, options.outPath)
    : uniquePath(dir, slugifyPrompt(options.prompt), extensionFor(mime));
  const parent = target.slice(0, target.lastIndexOf("/")) || "/";
  mkdirSync(parent, { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, bytes, { mode: 0o644 });
  renameSync(tmp, target);
  return {
    path: target,
    relativePath: relative(options.cwd, target),
    mime,
    width: dims.width,
    height: dims.height,
    bytes: bytes.length,
  };
}
