import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import imagegen from "./index.ts";

interface Captured {
  tools: Map<string, { execute: Function }>;
  commands: Map<string, { handler: Function }>;
  events: string[];
}

function fixture(): { pi: unknown; captured: Captured } {
  const captured: Captured = {
    tools: new Map(),
    commands: new Map(),
    events: [],
  };
  const pi = {
    on: (event: string, _handler: Function) => captured.events.push(event),
    registerTool: (tool: { name: string }) =>
      captured.tools.set(tool.name, tool as never),
    registerCommand: (name: string, spec: { handler: Function }) =>
      captured.commands.set(name, spec),
  };
  imagegen(pi as never);
  return { pi, captured };
}

describe("imagegen extension surface", () => {
  let dir: string;
  const oldDir = process.env.OFFICINA_DIR;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "officina-imagegen-ext-"));
    process.env.OFFICINA_DIR = dir;
  });
  afterEach(() => {
    if (oldDir === undefined) delete process.env.OFFICINA_DIR;
    else process.env.OFFICINA_DIR = oldDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("registers the tool, commands, and skill discovery", () => {
    const { captured } = fixture();
    expect([...captured.tools.keys()]).toEqual(["image_generate"]);
    expect([...captured.commands.keys()].sort()).toEqual([
      "image",
      "image-provider",
    ]);
    expect(captured.events).toContain("resources_discover");
  });

  it("/image-provider persists the selected provider", async () => {
    const { captured } = fixture();
    const notify = vi.fn();
    const ui = { notify, select: vi.fn() };
    await captured.commands.get("image-provider")!.handler("gemini", { ui });
    expect(readFileSync(join(dir, "image-provider"), "utf8")).toBe("gemini\n");
    expect(notify).toHaveBeenCalledWith("image provider → gemini", "info");
  });

  it("/image-provider rejects unknown and -bare- selects", async () => {
    const { captured } = fixture();
    const notify = vi.fn();
    const ui = {
      notify,
      select: vi.fn().mockResolvedValue("gpt — OpenAI GPT Image"),
    };
    await captured.commands.get("image-provider")!.handler("", { ui });
    expect(readFileSync(join(dir, "image-provider"), "utf8")).toBe("gpt\n");
    await captured.commands.get("image-provider")!.handler("bogus", { ui });
    expect(notify).toHaveBeenLastCalledWith(
      "usage: /image-provider [gpt|gemini]",
      "warning",
    );
  });
});
