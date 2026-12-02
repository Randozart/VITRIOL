// Injection hygiene (2026-12-02, I9): a mode directive is a TAIL message, and
// tail messages persist — re-sending the same block every turn silently piled
// up ~1.5 KB per turn on long GRIND runs. One injection per distinct block, one
// re-injection after a compaction (which rewrites history and drops it).
//
// Hermetic: HOME and OFFICINA_MODES point into a temp dir, so the run never
// reads or writes the operator's ~/.vitriol/officina state.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import agentModeExtension from "./index.ts";
import { allModes, setAgentMode } from "../_shared/agent-mode.ts";

type Handler = (event: any, ctx: any) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  return {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerShortcut() {},
    commands: new Map<string, any>(),
    registerCommand(name: string, def: any) {
      this.commands.set(name, def);
    },
    async fire(event: string, payload: any = {}, ctx: any = { ui: {} }) {
      const out: unknown[] = [];
      for (const fn of handlers.get(event) ?? [])
        out.push(await fn(payload, ctx));
      return out;
    },
    count(event: string) {
      return handlers.get(event)?.length ?? 0;
    },
  };
}

function injected(results: unknown[]): string[] {
  return results
    .map(
      (r) =>
        (r as { message?: { content?: string } } | undefined)?.message?.content,
    )
    .filter((c): c is string => typeof c === "string");
}

let home: string;
const savedHome = process.env.HOME;
const savedModes = process.env.OFFICINA_MODES;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "officina-mode-inject-"));
  process.env.HOME = home;
  process.env.OFFICINA_MODES = join(home, "modes.json"); // absent → defaults
});

afterAll(() => {
  process.env.HOME = savedHome;
  if (savedModes === undefined) delete process.env.OFFICINA_MODES;
  else process.env.OFFICINA_MODES = savedModes;
  rmSync(home, { recursive: true, force: true });
});

describe("agent-mode injection", () => {
  it("injects a mode directive once, not once per turn", async () => {
    const pi = fakePi();
    agentModeExtension(pi as any);
    setAgentMode("grind");

    const first = injected(await pi.fire("before_agent_start"));
    const second = injected(await pi.fire("before_agent_start"));
    const third = injected(await pi.fire("before_agent_start"));

    expect(first).toHaveLength(1);
    expect(first[0]).toContain("AGENT MODE: GRIND");
    expect(second).toHaveLength(0);
    expect(third).toHaveLength(0);
  });

  it("injects a DIFFERENT mode's directive (mode switch is not suppressed)", async () => {
    const pi = fakePi();
    agentModeExtension(pi as any);
    setAgentMode("grind");
    await pi.fire("before_agent_start");

    setAgentMode("plan");
    const afterSwitch = injected(await pi.fire("before_agent_start"));
    expect(afterSwitch).toHaveLength(1);
    expect(afterSwitch[0]).toContain("AGENT MODE: PLAN");
  });

  it("re-injects exactly once after a compaction", async () => {
    const pi = fakePi();
    agentModeExtension(pi as any);
    setAgentMode("grind");
    await pi.fire("before_agent_start");
    expect(injected(await pi.fire("before_agent_start"))).toHaveLength(0);

    await pi.fire("session_compact", { reason: "threshold" });

    expect(injected(await pi.fire("before_agent_start"))).toHaveLength(1);
    expect(injected(await pi.fire("before_agent_start"))).toHaveLength(0);
  });

  // L1 (2026-12-02, found live): a switch INTO a mode with an enterDirective
  // followed immediately by a switch out left the hint pending, so the next
  // turn announced a mode the operator had already left.
  it("a superseded switch does not leak its enterDirective", async () => {
    const pi = fakePi();
    agentModeExtension(pi as any);
    const ctx = { ui: { notify() {} } };
    await pi.commands.get("agent").handler("perpetual", ctx);
    await pi.commands.get("agent").handler("plan", ctx);

    const first = injected(await pi.fire("before_agent_start"));
    expect(first.join("\n")).not.toContain("PERPETUAL armed");
    expect(first.join("\n")).toContain("AGENT MODE: PLAN");
  });

  it("keeps a mode without a directive silent (build)", async () => {
    const pi = fakePi();
    agentModeExtension(pi as any);
    const build = allModes().find((m) => m.name === "build");
    expect(build?.directive).toBeUndefined();
    setAgentMode("build");
    expect(injected(await pi.fire("before_agent_start"))).toHaveLength(0);
    expect(pi.count("session_compact")).toBe(1);
  });
});
