import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentsSignature,
  applyAgentsMode,
  buildDigest,
  compactFile,
  digestSummary,
  findAgentsFiles,
  loadAgentsFiles,
  normalizeAgentsMode,
  type AgentsFile,
} from "./discovery.ts";

const file = (path: string, text: string, mtime = 1): AgentsFile => ({
  path,
  text,
  mtime,
});

describe("findAgentsFiles", () => {
  it("collects ancestors nearest-last (later overrides)", () => {
    const fs = new Set(["/a/AGENTS.md", "/a/b/AGENTS.md"]);
    expect(findAgentsFiles("/a/b/c", { exists: (p) => fs.has(p) })).toEqual([
      "/a/AGENTS.md",
      "/a/b/AGENTS.md",
    ]);
  });
});

describe("buildDigest", () => {
  const agents = file(
    "/repo/AGENTS.md",
    [
      "# VITRIOL",
      "Prose that should not be copied wholesale into the digest.",
      "",
      "## Rules",
      "- Never commit secrets",
      "- Run cargo test",
      "1. Keep invariants in plans",
      "plain prose line",
    ].join("\n"),
  );

  it("keeps headings and bullets, drops prose, counts rules", () => {
    const out = buildDigest([agents], { cwd: "/repo" });
    expect(out.text).toContain("### AGENTS.md");
    expect(out.text).toContain("## Rules");
    expect(out.text).toContain("- Run cargo test");
    expect(out.text).not.toContain("Prose that should not");
    expect(out.rules).toBe(3);
    expect(out.truncated).toBe(false);
  });

  it("caps the digest and says so", () => {
    const big = file(
      "/repo/AGENTS.md",
      Array.from(
        { length: 200 },
        (_, i) => `- rule ${i} ${"x".repeat(80)}`,
      ).join("\n"),
    );
    const out = buildDigest([big], { cwd: "/repo", maxChars: 800 });
    expect(out.text.length).toBeLessThanOrEqual(900);
    expect(out.truncated).toBe(true);
    expect(out.text).toContain("truncated");
  });

  it("empty set → no digest and a clear summary", () => {
    const out = buildDigest([]);
    expect(out.text).toBe("");
    expect(digestSummary([], 0, 0)).toContain("none found");
  });
});

describe("reactivity signature", () => {
  it("changes when a mtime changes", () => {
    const a = [file("/x/AGENTS.md", "x", 100)];
    const b = [file("/x/AGENTS.md", "x", 200)];
    expect(agentsSignature(a)).not.toBe(agentsSignature(b));
    expect(agentsSignature(a)).toBe(
      agentsSignature([file("/x/AGENTS.md", "y", 100)]),
    );
  });
});

describe("loadAgentsFiles", () => {
  it("honours OFFICINA_AGENTS_FILES and skips missing paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "agents-md-"));
    const a = join(dir, "A.md");
    writeFileSync(a, "# A\n- rule\n");
    const files = loadAgentsFiles(dir, {
      OFFICINA_AGENTS_FILES: `${a}:/nope`,
    } as NodeJS.ProcessEnv);
    expect(files).toHaveLength(1);
    expect(files[0].text).toContain("- rule");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("AGENTS.md system-prompt modes", () => {
  const big = (path = "/repo/AGENTS.md") => ({
    path,
    content: [
      "# Repo rules",
      "long prose that should not be copied into the compact digest".repeat(40),
      "## Gates",
      "- never skip tests",
      "- keep contracts strict",
      "more long prose".repeat(60),
    ].join("\n"),
  });

  it("normalizes modes with compact as the fallback", () => {
    expect(normalizeAgentsMode("full")).toBe("full");
    expect(normalizeAgentsMode("off")).toBe("off");
    expect(normalizeAgentsMode("compact")).toBe("compact");
    expect(normalizeAgentsMode(undefined)).toBe("compact");
    expect(normalizeAgentsMode("nonsense")).toBe("compact");
  });

  it("compacts a long file deterministically and points at the full path", () => {
    const f = big();
    const out1 = compactFile(f.content, f.path, 400);
    const out2 = compactFile(f.content, f.path, 400);
    expect(out1).toBe(out2);
    expect(out1.length).toBeLessThanOrEqual(400 + 200);
    expect(out1).toContain("# Repo rules");
    expect(out1).toContain("- never skip tests");
    expect(out1).not.toContain("long prose that should not");
    expect(out1).toContain(f.path);
    expect(out1).toContain("compacted");
    expect(out1).not.toBe(f.content);
  });

  it("leaves small files byte-identical", () => {
    const small = { path: "/repo/AGENTS.md", content: "# Short\n- rule\n" };
    const files = applyAgentsMode([small], "compact", 6000);
    expect(files).toEqual([small]);
  });

  it("full returns identical copies; off returns nothing", () => {
    const files = [big("/a/AGENTS.md"), big("/b/AGENTS.md")];
    const full = applyAgentsMode(files, "full", 400);
    expect(full).toEqual(files);
    expect(full).not.toBe(files);
    expect(applyAgentsMode(files, "off", 400)).toEqual([]);
  });

  it("compact rewrites long files and preserves order and paths", () => {
    const files = [
      big("/a/AGENTS.md"),
      { path: "/b/AGENTS.md", content: "- tiny\n" },
    ];
    const out = applyAgentsMode(files, "compact", 400);
    expect(out.map((f) => f.path)).toEqual(["/a/AGENTS.md", "/b/AGENTS.md"]);
    expect(out[0].content).toContain("/a/AGENTS.md");
    expect(out[1].content).toBe("- tiny\n");
  });
});
