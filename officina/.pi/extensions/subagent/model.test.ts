import { describe, it, expect } from "vitest";
import {
  BUILTIN_PROVIDER_IDS,
  childAcceptsProvider,
  chooseChildModel,
  normalizeEngineModel,
  splitModelId,
} from "./model.ts";

// D1 (2026-12-02): children load only llama-cpp-provider + tool-gating, so a
// virtual provider id must never be handed down. These cases pin the decision.

describe("splitModelId", () => {
  it("splits on the FIRST slash so routed ids keep their path", () => {
    expect(splitModelId("officina/lapis/2")).toEqual({
      provider: "officina",
      model: "lapis/2",
    });
  });
  it("rejects bare ids, empty strings and trailing slashes", () => {
    expect(splitModelId("lapis")).toBeNull();
    expect(splitModelId("")).toBeNull();
    expect(splitModelId("/model")).toBeNull();
    expect(splitModelId("provider/")).toBeNull();
  });
});

describe("childAcceptsProvider", () => {
  it("accepts every engine spelling", () => {
    expect(childAcceptsProvider("vitriol")).toBe(true);
    expect(childAcceptsProvider("llamacpp")).toBe(true);
  });
  it("accepts pi's built-in providers", () => {
    for (const p of BUILTIN_PROVIDER_IDS)
      expect(childAcceptsProvider(p)).toBe(true);
    expect(childAcceptsProvider("OpenAI")).toBe(true);
  });
  it("rejects virtual providers", () => {
    expect(childAcceptsProvider("officina")).toBe(false);
    expect(childAcceptsProvider("caduceus")).toBe(false);
    expect(childAcceptsProvider(undefined)).toBe(false);
  });
});

describe("normalizeEngineModel", () => {
  it("qualifies a bare alias with the canonical engine provider", () => {
    expect(normalizeEngineModel("Lapis Occultus")).toBe(
      "vitriol/Lapis Occultus",
    );
  });
  it("rewrites legacy engine spellings to the canonical one", () => {
    expect(normalizeEngineModel("llamacpp/Lapis Occultus")).toBe(
      "vitriol/Lapis Occultus",
    );
  });
  it("leaves a foreign provider alone (operator escape hatch)", () => {
    expect(normalizeEngineModel("openai/gpt-4o")).toBe("openai/gpt-4o");
  });
  it("returns null for empty input", () => {
    expect(normalizeEngineModel("")).toBeNull();
    expect(normalizeEngineModel(undefined)).toBeNull();
  });
});

describe("chooseChildModel", () => {
  const engine = "vitriol/Lapis Occultus";

  it("reuses a parent model the child can resolve", () => {
    expect(chooseChildModel({ parent: engine, engine })).toEqual({
      ok: true,
      model: engine,
      source: "parent",
    });
    expect(chooseChildModel({ parent: "openai/gpt-4o", engine }).ok).toBe(true);
  });

  it("downgrades a virtual parent model to the local engine (the 401 fix)", () => {
    expect(chooseChildModel({ parent: "officina/lapis", engine })).toEqual({
      ok: true,
      model: engine,
      source: "engine",
    });
    expect(chooseChildModel({ parent: "caduceus/anything", engine }).ok).toBe(
      true,
    );
  });

  it("fails loudly when neither the parent nor the engine resolves", () => {
    const r = chooseChildModel({ parent: "officina/lapis" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("virtual provider");
      expect(r.error).toContain("OFFICINA_SUBCODER_MODEL");
    }
    const noModel = chooseChildModel({});
    expect(noModel.ok).toBe(false);
  });

  it("prefers an explicit override above everything", () => {
    expect(
      chooseChildModel({ parent: engine, engine, override: "openai/gpt-4o" }),
    ).toEqual({ ok: true, model: "openai/gpt-4o", source: "override" });
    expect(chooseChildModel({ override: "Lapis Occultus", engine }).ok).toBe(
      true,
    );
  });
});
