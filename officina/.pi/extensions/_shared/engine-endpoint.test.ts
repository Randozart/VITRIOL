import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  engineBaseUrl,
  firstModelId,
  modelsUrlFor,
  overrideModelsPath,
} from "./engine-endpoint.ts";

// The subagent spawner discovers the engine model through this module instead
// of importing llama-cpp-provider (extension-boundary gate). These cases pin
// the precedence the provider uses, so the two cannot drift silently.

function pkgWith(entry: Record<string, unknown>): {
  root: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), "officina-endpoint-"));
  writeFileSync(
    join(root, "models.json"),
    JSON.stringify({ providers: entry }),
  );
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("modelsUrlFor", () => {
  it("does not double /v1 (the 2026-11-10 404)", () => {
    expect(modelsUrlFor("http://127.0.0.1:8279/v1")).toBe(
      "http://127.0.0.1:8279/v1/models",
    );
    expect(modelsUrlFor("http://127.0.0.1:8279/v1/")).toBe(
      "http://127.0.0.1:8279/v1/models",
    );
  });
  it("appends /v1/models to a bare root", () => {
    expect(modelsUrlFor("http://127.0.0.1:8279")).toBe(
      "http://127.0.0.1:8279/v1/models",
    );
  });
  it("leaves an explicit /v1/models alone", () => {
    expect(modelsUrlFor("http://host/v1/models")).toBe("http://host/v1/models");
  });
});

describe("firstModelId", () => {
  it("reads llama.cpp and OpenAI shapes", () => {
    expect(firstModelId({ models: [{ model: "Lapis Occultus" }] })).toBe(
      "Lapis Occultus",
    );
    expect(firstModelId({ data: [{ id: "m" }] })).toBe("m");
  });
  it("returns null for junk", () => {
    expect(firstModelId(null)).toBeNull();
    expect(firstModelId({})).toBeNull();
    expect(firstModelId({ data: [{ id: "  " }] })).toBeNull();
  });
});

describe("engineBaseUrl", () => {
  it("reads the canonical provider from the package file", () => {
    const { root, cleanup } = pkgWith({
      vitriol: { baseUrl: "http://pkg:1/v1" },
    });
    try {
      expect(
        engineBaseUrl(root, {
          LITTLE_CODER_MODELS_FILE: "/nonexistent",
        } as NodeJS.ProcessEnv),
      ).toBe("http://pkg:1/v1");
    } finally {
      cleanup();
    }
  });

  it("prefers the user override over the package default", () => {
    const { root, cleanup } = pkgWith({
      vitriol: { baseUrl: "http://pkg:1/v1" },
    });
    const userDir = mkdtempSync(join(tmpdir(), "officina-user-"));
    const userFile = join(userDir, "models.json");
    writeFileSync(
      userFile,
      JSON.stringify({
        providers: { vitriol: { baseUrl: "http://user:2/v1" } },
      }),
    );
    try {
      expect(
        engineBaseUrl(root, {
          LITTLE_CODER_MODELS_FILE: userFile,
        } as NodeJS.ProcessEnv),
      ).toBe("http://user:2/v1");
    } finally {
      cleanup();
      rmSync(userDir, { recursive: true, force: true });
    }
  });

  it("honours a legacy spelling entry", () => {
    const { root, cleanup } = pkgWith({
      llamacpp: { baseUrl: "http://legacy:3/v1" },
    });
    try {
      expect(
        engineBaseUrl(root, {
          LITTLE_CODER_MODELS_FILE: "/nonexistent",
        } as NodeJS.ProcessEnv),
      ).toBe("http://legacy:3/v1");
    } finally {
      cleanup();
    }
  });

  it("falls back to the env override, then null", () => {
    const { root, cleanup } = pkgWith({});
    try {
      expect(
        engineBaseUrl(root, {
          LLAMACPP_BASE_URL: "http://env:4/v1",
          LITTLE_CODER_MODELS_FILE: "/nonexistent",
        } as NodeJS.ProcessEnv),
      ).toBe("http://env:4/v1");
      expect(
        engineBaseUrl(root, {
          LITTLE_CODER_MODELS_FILE: "/nonexistent",
        } as NodeJS.ProcessEnv),
      ).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("lets the env override beat a file entry (provider precedence)", () => {
    const { root, cleanup } = pkgWith({
      vitriol: { baseUrl: "http://pkg:1/v1" },
    });
    try {
      expect(
        engineBaseUrl(root, {
          LLAMACPP_BASE_URL: "http://env:4/v1",
          LITTLE_CODER_MODELS_FILE: "/nonexistent",
        } as NodeJS.ProcessEnv),
      ).toBe("http://env:4/v1");
    } finally {
      cleanup();
    }
  });

  it("survives a corrupt override file", () => {
    const { root, cleanup } = pkgWith({
      vitriol: { baseUrl: "http://pkg:1/v1" },
    });
    const bad = mkdtempSync(join(tmpdir(), "officina-bad-"));
    const badFile = join(bad, "models.json");
    writeFileSync(badFile, "{not json");
    try {
      expect(
        engineBaseUrl(root, {
          LITTLE_CODER_MODELS_FILE: badFile,
        } as NodeJS.ProcessEnv),
      ).toBe("http://pkg:1/v1");
    } finally {
      cleanup();
      rmSync(bad, { recursive: true, force: true });
    }
  });
});

describe("overrideModelsPath", () => {
  it("prefers LITTLE_CODER_MODELS_FILE, then XDG, then HOME", () => {
    expect(
      overrideModelsPath({
        LITTLE_CODER_MODELS_FILE: "/explicit.json",
      } as NodeJS.ProcessEnv),
    ).toBe("/explicit.json");
    expect(
      overrideModelsPath({
        XDG_CONFIG_HOME: "/xdg",
        HOME: "/home/x",
      } as NodeJS.ProcessEnv),
    ).toBe("/xdg/little-coder/models.json");
    expect(overrideModelsPath({ HOME: "/home/x" } as NodeJS.ProcessEnv)).toBe(
      "/home/x/.config/little-coder/models.json",
    );
  });
});
