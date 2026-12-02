// PERPETUAL wiring (2026-12-02). The pure policy is pinned in rules/scope/
// ledger/rollback tests; these cases pin the WIRING: what the harness does with
// a work order, an armed run, and an operator contradiction.
//
// Hermetic: HOME and cwd are temp dirs, so no run touches the operator's state.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseWorkOrder,
  serializeWorkOrder,
  newWorkOrder,
} from "./workorder.ts";

type Handler = (event: any, ctx: any) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  return {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerShortcut() {},
    async fire(event: string, payload: any, ctx: any) {
      const out: unknown[] = [];
      for (const fn of handlers.get(event) ?? [])
        out.push(await fn(payload, ctx));
      return out;
    },
    tool(name: string) {
      return tools.get(name);
    },
    command(name: string) {
      return commands.get(name);
    },
    count(event: string) {
      return handlers.get(event)?.length ?? 0;
    },
  };
}

/** A ctx whose dialogs answer from a script (in order). */
function makeCtx(cwd: string, answers: string[] = []) {
  const sent: string[] = [];
  const notices: string[] = [];
  const queue = [...answers];
  return {
    ctx: {
      cwd,
      sendUserMessage: async (text: string) => {
        sent.push(text);
      },
      ui: {
        notify: (text: string) => notices.push(text),
        select: async () => queue.shift(),
        input: async () => queue.shift(),
        setWidget: () => {},
      },
    },
    sent,
    notices,
  };
}

function setMode(mode: string): void {
  const home = mkdtempSync(join(tmpdir(), "perpetual-home-"));
  mkdirSync(join(home, ".vitriol", "officina"), { recursive: true });
  writeFileSync(
    join(home, ".vitriol", "officina", "agent-mode.json"),
    JSON.stringify({
      version: 1,
      ts: Date.now(),
      mode,
      label: mode.toUpperCase(),
    }),
  );
  process.env.HOME = home;
  delete process.env.OFFICINA_NO_PERPETUAL;
}

async function load(pi: ReturnType<typeof fakePi>) {
  vi.resetModules();
  const mod = await import("./index.ts");
  mod.default(pi as never);
}

/** Write a work order into a temp workspace and return its path + dir. */
function workspace(status: "draft" | "confirmed" | "running" = "running") {
  const cwd = mkdtempSync(join(tmpdir(), "perpetual-ws-"));
  const dir = join(cwd, ".officina", "work-orders");
  mkdirSync(dir, { recursive: true });
  const order = {
    ...newWorkOrder({
      objective: "add the perpetual mode",
      now: new Date("2026-12-02T09:00:00.000Z"),
      writePaths: ["officina/**"],
      forbidden: ["git push"],
      doneCriteria: ["tests green"],
    }),
    status,
  };
  const path = join(dir, `${order.id}.md`);
  writeFileSync(path, serializeWorkOrder(order));
  return { cwd, path, id: order.id };
}

const settle = (pi: ReturnType<typeof fakePi>, ctx: any, text: string) => {
  return (async () => {
    await pi.fire(
      "message_end",
      { message: { role: "assistant", content: [{ type: "text", text }] } },
      ctx,
    );
    await pi.fire("agent_settled", { aborted: false }, ctx);
  })();
};

describe("perpetual wiring", () => {
  beforeEach(() => setMode("perpetual"));

  it("I1: inert when no run is armed (no sends, no gate, no contract)", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("draft");
    const { ctx, sent } = makeCtx(ws.cwd);

    await settle(pi, ctx, "ordinary turn");
    expect(sent).toHaveLength(0);

    const blocked = await pi.fire(
      "tool_call",
      { toolName: "write", input: { path: "outside/scope.ts", content: "x" } },
      ctx,
    );
    expect(blocked.filter(Boolean)).toHaveLength(0);

    const event = { systemPromptOptions: { appendSystemPrompt: "" } } as any;
    await pi.fire("before_agent_start", event, ctx);
    expect(event.systemPromptOptions.appendSystemPrompt).toBe("");
  });

  it("a draft reached by path gets the confirm dialog (Start now arms it)", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("draft");
    const { ctx, notices } = makeCtx(ws.cwd, ["Start now"]);

    await pi.command("eternal").handler(ws.path, ctx);

    expect(notices.join(" ")).toMatch(/armed/);
    const reread = parseWorkOrder(readFileSync(ws.path, "utf8"));
    if (!reread.ok) throw new Error("must parse");
    expect(reread.order.status).toBe("running");
  });

  it("a draft reached by path can be left alone (no silent arm)", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("draft");
    const { ctx, notices, sent } = makeCtx(ws.cwd, ["Leave it as a draft (I will edit it)"]);

    await pi.command("eternal").handler(ws.path, ctx);
    await settle(pi, ctx, "ordinary turn");

    expect(sent).toHaveLength(0);
    expect(notices.join(" ")).toMatch(/draft kept/);
    const reread = parseWorkOrder(readFileSync(ws.path, "utf8"));
    if (!reread.ok) throw new Error("must parse");
    expect(reread.order.status).toBe("draft");
  });

  it("refuses to run a draft: the confirm gate is real", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("draft");
    const { ctx, notices, sent } = makeCtx(ws.cwd);

    // No dialog answer (the operator dismissed it): nothing arms, nothing runs.
    await pi.command("eternal").handler(ws.path, ctx);
    expect(notices.join(" ")).not.toMatch(/armed/);
    await settle(pi, ctx, "worked");
    expect(sent).toHaveLength(0);

    const reread = parseWorkOrder(readFileSync(ws.path, "utf8"));
    if (!reread.ok) throw new Error("work order must still parse");
    expect(reread.order.status).toBe("draft");
  });

  it("arms a confirmed order, continues one lap, and appends the contract once", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("confirmed");
    const { ctx, sent, notices } = makeCtx(ws.cwd);

    await pi.command("eternal").handler(ws.path, ctx);
    expect(notices.join(" ")).toMatch(/armed/);

    const event = { systemPromptOptions: { appendSystemPrompt: "" } } as any;
    await pi.fire("before_agent_start", event, ctx);
    const first = event.systemPromptOptions.appendSystemPrompt;
    expect(first).toContain("PERPETUAL RUN (armed)");
    expect(first).toContain(
      "tests green".length > 0 ? "objective: add the perpetual mode" : "",
    );

    await settle(pi, ctx, "did one thing");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("PERPETUAL lap 1");

    // Byte-identical on the next turn (the cache-safe property).
    const again = { systemPromptOptions: { appendSystemPrompt: "" } } as any;
    await pi.fire("before_agent_start", again, ctx);
    expect(again.systemPromptOptions.appendSystemPrompt).toBe(first);
  });

  it("I5: the scope gate blocks writes and commands outside the work order", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("confirmed");
    const { ctx } = makeCtx(ws.cwd);
    await pi.command("eternal").handler(ws.path, ctx);

    const outside = await pi.fire(
      "tool_call",
      {
        toolName: "write",
        input: { path: "engine/src/main.cpp", content: "x" },
      },
      ctx,
    );
    expect(outside.filter(Boolean)).toHaveLength(1);

    const inside = await pi.fire(
      "tool_call",
      { toolName: "write", input: { path: "officina/x.ts", content: "x" } },
      ctx,
    );
    expect(inside.filter(Boolean)).toHaveLength(0);

    const push = await pi.fire(
      "tool_call",
      { toolName: "bash", input: { command: "git push origin main" } },
      ctx,
    );
    expect(push.filter(Boolean)).toHaveLength(1);
  });

  it("I11: a DONE claim does not finish the run by itself", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("running");
    const { ctx, notices } = makeCtx(ws.cwd);
    await pi.command("eternal").handler(ws.path, ctx);

    await settle(pi, ctx, "all green\nPERPETUAL: DONE");

    expect(notices.join(" ")).toMatch(/operator must accept/);
    const reread = parseWorkOrder(readFileSync(ws.path, "utf8"));
    if (!reread.ok) throw new Error("must parse");
    expect(reread.order.status).toBe("running");
  });

  it("stops on /eternal off and pauses the work order", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("running");
    const { ctx, notices } = makeCtx(ws.cwd);
    await pi.command("eternal").handler(ws.path, ctx);

    await pi.command("eternal").handler("off", ctx);
    expect(notices.join(" ")).toMatch(/stopped/);
    const reread = parseWorkOrder(readFileSync(ws.path, "utf8"));
    if (!reread.ok) throw new Error("must parse");
    expect(reread.order.status).toBe("paused");
  });

  it("resumes the armed run from the facts file (I10)", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("running");
    const { ctx } = makeCtx(ws.cwd);
    await pi.command("eternal").handler(ws.path, ctx);

    // A new process: fresh module, same HOME.
    const pi2 = fakePi();
    await load(pi2);
    const { ctx: ctx2, sent, notices } = makeCtx(ws.cwd);
    await pi2.fire("session_start", {}, ctx2);

    expect(notices.join(" ")).toMatch(/resumed/);
    await settle(pi2, ctx2, "continuing after restart");
    expect(sent).toHaveLength(1);
  });

  it("records decisions through the perpetual_log tool", async () => {
    const pi = fakePi();
    await load(pi);
    const ws = workspace("running");
    const { ctx } = makeCtx(ws.cwd);
    await pi.command("eternal").handler(ws.path, ctx);

    const tool = pi.tool("perpetual_log");
    expect(tool).toBeTruthy();
    const res = await tool.execute("call-1", {
      summary: "quantised the draft KV",
      because: "window fit",
      paths: ["officina/kv.cpp"],
    });
    expect(res.content[0].text).toContain("#1");

    const ledger = readFileSync(
      ws.path.replace(/\.md$/, ".decisions.jsonl"),
      "utf8",
    );
    expect(ledger).toContain("quantised the draft KV");
  });
});
