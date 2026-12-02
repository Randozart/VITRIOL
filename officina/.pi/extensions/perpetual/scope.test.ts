import { describe, expect, it } from "vitest";
import {
  commandSegments,
  commandWriteTargets,
  gateToolCall,
  inScope,
  matchesForbidden,
  normalizePath,
  segmentProgram,
} from "./scope.ts";

const scope = {
  writePaths: ["officina/.pi/extensions/perpetual/**", "officina/tui/src/**"],
  forbidden: ["git push", "sudo", "rm -rf", "vitriol config load"],
};

describe("inScope", () => {
  it("matches a subtree and the subtree root itself", () => {
    expect(
      inScope("officina/.pi/extensions/perpetual/index.ts", scope.writePaths),
    ).toBe(true);
    expect(inScope("officina/.pi/extensions/perpetual", scope.writePaths)).toBe(
      true,
    );
    expect(inScope("officina/tui/src/tui/mod.rs", scope.writePaths)).toBe(true);
  });
  it("does not match a sibling or a prefix-sharing sibling", () => {
    expect(inScope("officina/tui/src-tauri/x.rs", scope.writePaths)).toBe(
      false,
    );
    expect(
      inScope("officina/.pi/extensions/grind/index.ts", scope.writePaths),
    ).toBe(false);
    expect(inScope("README.md", scope.writePaths)).toBe(false);
  });
  it("treats '.' as the whole repo and normalises ./ and //", () => {
    expect(inScope("./a/b.ts", ["."])).toBe(true);
    expect(normalizePath("./a//b.ts")).toBe("a/b.ts");
    expect(inScope("a\\b.ts", ["a/**"])).toBe(true);
  });
});

describe("forbidden matching", () => {
  it("catches a forbidden phrase in any command segment", () => {
    expect(
      matchesForbidden("cargo test && git push origin main", scope.forbidden),
    ).toBe("git push");
    expect(matchesForbidden("git   push", scope.forbidden)).toBe("git push");
  });
  it("catches a single-word pattern as a program, not as a substring", () => {
    expect(matchesForbidden("sudo systemctl restart x", scope.forbidden)).toBe(
      "sudo",
    );
    expect(matchesForbidden("rm -rf build", scope.forbidden)).toBe("rm -rf");
    expect(matchesForbidden("echo sudoers", scope.forbidden)).toBeNull();
  });
  it("splits segments and skips env-var prefixes", () => {
    expect(commandSegments("a && b || c; d | e")).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
    expect(segmentProgram("FOO=1 BAR=2 npm test")).toBe("npm");
  });
});

describe("commandWriteTargets", () => {
  it("finds redirection, tee, cp/mv, install and dd targets", () => {
    expect(commandWriteTargets("echo hi > out.txt")).toEqual(["out.txt"]);
    expect(commandWriteTargets("echo hi >> logs/x.log")).toEqual([
      "logs/x.log",
    ]);
    expect(commandWriteTargets("printf x | tee -a notes.md")).toEqual([
      "notes.md",
    ]);
    expect(commandWriteTargets("cp a.txt b.txt")).toEqual(["b.txt"]);
    expect(commandWriteTargets("mv a b/c")).toEqual(["b/c"]);
    expect(commandWriteTargets("dd if=x of=disk.img bs=1M")).toEqual([
      "disk.img",
    ]);
  });
  it("finds nothing in a pure read", () => {
    expect(commandWriteTargets("grep -rn foo . | head")).toEqual([]);
  });
});

describe("gateToolCall", () => {
  it("allows an in-scope write and blocks one outside scope", () => {
    expect(
      gateToolCall({ toolName: "write", path: "officina/tui/src/a.rs", scope }),
    ).toEqual({ block: false });
    const blocked = gateToolCall({
      toolName: "edit",
      path: "engine/src/main.cpp",
      scope,
    });
    expect(blocked.block).toBe(true);
    if (blocked.block)
      expect(blocked.reason).toMatch(/outside the work order's write_paths/);
  });

  it("treats multi_edit/apply_patch like write", () => {
    expect(
      gateToolCall({ toolName: "multi_edit", path: "README.md", scope }).block,
    ).toBe(true);
  });

  it("blocks a forbidden command", () => {
    const v = gateToolCall({
      toolName: "bash",
      command: "git push origin main",
      scope,
    });
    expect(v.block).toBe(true);
    if (v.block) expect(v.reason).toMatch(/forbidden/);
  });

  it("blocks a shell command that writes outside scope", () => {
    const v = gateToolCall({
      toolName: "bash",
      command: "echo hacked > /home/user/.bashrc",
      scope,
    });
    expect(v.block).toBe(true);
  });

  it("allows a shell write inside scope and ignores /tmp & /dev", () => {
    expect(
      gateToolCall({
        toolName: "bash",
        command: "echo ok > officina/tui/src/generated.rs",
        scope,
      }).block,
    ).toBe(false);
    expect(
      gateToolCall({
        toolName: "bash",
        command: "echo x > /tmp/scratch",
        scope,
      }).block,
    ).toBe(false);
    expect(
      gateToolCall({ toolName: "bash", command: "echo x > /dev/null", scope })
        .block,
    ).toBe(false);
  });

  it("allows reads and unknown tools (the gate is a net, not a sandbox)", () => {
    expect(
      gateToolCall({ toolName: "bash", command: "cargo test", scope }).block,
    ).toBe(false);
    expect(
      gateToolCall({ toolName: "read", path: "/etc/passwd", scope }).block,
    ).toBe(false);
    expect(gateToolCall({ toolName: "update_tasks", scope }).block).toBe(false);
  });
});
