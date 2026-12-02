// PIPELINE confirm gate wiring (2026-12-02).
//
// `_shared/pipeline-rules.ts` shipped in 2026-11-19 with no runtime consumer,
// so the PIPELINE directive's "HARD GATE" between research and implementation
// was prose. These cases pin the consumer: research cannot continue until the
// owner's confirmation is on the record as the exact marker line.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (event: any, ctx: any) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  return {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    async fire(event: string, payload: any, ctx: any) {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    },
    count(event: string) {
      return handlers.get(event)?.length ?? 0;
    },
  };
}

function makeCtx(cwd: string) {
  const sent: string[] = [];
  const notices: string[] = [];
  const widgets: Array<string[] | null> = [];
  return {
    ctx: {
      cwd,
      sendUserMessage: async (text: string) => {
        sent.push(text);
      },
      ui: {
        notify: (text: string) => {
          notices.push(text);
        },
        setWidget: (_key: string, lines: string[]) => {
          widgets.push(lines);
        },
      },
    },
    sent,
    notices,
    widgets,
  };
}

/** Fresh HOME so the mode facts file is isolated per case. */
function setMode(mode: string): void {
  const home = mkdtempSync(join(tmpdir(), "pipeline-gate-"));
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
  process.env.TRIS_TASKS_DIR = join(home, "tasks-none");
  process.env.OFFICINA_NO_GRIND = "0";
  delete process.env.OFFICINA_GRIND_MAX_TURNS;
}

async function loadExtension(pi: ReturnType<typeof fakePi>) {
  // A fresh module instance per case: the gate state is module-level.
  vi.resetModules();
  const mod = await import("./index.ts");
  mod.default(pi as unknown as Parameters<typeof mod.default>[0]);
}

async function settle(
  pi: ReturnType<typeof fakePi>,
  ctx: any,
  text: string,
  opts: { aborted?: boolean } = {},
) {
  await pi.fire(
    "message_end",
    { message: { role: "assistant", content: [{ type: "text", text }] } },
    ctx,
  );
  await pi.fire("agent_settled", { aborted: opts.aborted ?? false }, ctx);
}

const MARKER = "PIPELINE: PLAN CONFIRMED";

async function operatorTurn(
  pi: ReturnType<typeof fakePi>,
  ctx: any,
  text: string,
) {
  await pi.fire("input", { source: "interactive", text: "confirmed, go" }, ctx);
  await settle(pi, ctx, text);
}

describe("pipeline confirm gate", () => {
  beforeEach(() => setMode("pipeline"));

  it("refuses to continue past research without the marker", async () => {
    const pi = fakePi();
    await loadExtension(pi);
    const { ctx, sent, notices } = makeCtx(
      mkdtempSync(join(tmpdir(), "gate-cwd-")),
    );

    await settle(pi, ctx, "## Findings\n- one\n- two\n\nProposed plan: do X.");

    expect(sent).toHaveLength(0);
    expect(notices.some((n) => n.includes("awaiting your confirmation"))).toBe(
      true,
    );
  });

  it("an INLINE mention does not open the gate (strict line match)", async () => {
    const pi = fakePi();
    await loadExtension(pi);
    const { ctx, sent } = makeCtx(mkdtempSync(join(tmpdir(), "gate-cwd-")));

    await settle(
      pi,
      ctx,
      `The directive says to state ${MARKER} when I am ready.`,
    );

    expect(sent).toHaveLength(0);
  });

  it("opens on the owner's confirmation turn and continues", async () => {
    const pi = fakePi();
    await loadExtension(pi);
    const { ctx, sent, notices } = makeCtx(
      mkdtempSync(join(tmpdir(), "gate-cwd-")),
    );

    await settle(pi, ctx, "research done");
    expect(sent).toHaveLength(0);

    await operatorTurn(pi, ctx, `Plan written.\n${MARKER}`);

    expect(sent).toHaveLength(1);
    expect(notices.some((n) => n.includes("awaiting your confirmation"))).toBe(
      true,
    );
  });

  it("stays open after confirmation (the grind phase keeps running)", async () => {
    const pi = fakePi();
    await loadExtension(pi);
    const { ctx, sent } = makeCtx(mkdtempSync(join(tmpdir(), "gate-cwd-")));

    await operatorTurn(pi, ctx, MARKER);
    expect(sent).toHaveLength(1);

    // A later lap has no marker on it — the gate must not close again.
    await settle(pi, ctx, "implemented step 2 of 5");
    expect(sent).toHaveLength(2);
  });

  it("stays closed when the turn was aborted", async () => {
    const pi = fakePi();
    await loadExtension(pi);
    const { ctx, sent } = makeCtx(mkdtempSync(join(tmpdir(), "gate-cwd-")));

    await settle(pi, ctx, "partial research", { aborted: true });
    expect(sent).toHaveLength(0);
  });

  it("closes again after leaving the mode", async () => {
    const pi = fakePi();
    await loadExtension(pi);
    const { ctx, sent } = makeCtx(mkdtempSync(join(tmpdir(), "gate-cwd-")));

    await operatorTurn(pi, ctx, MARKER);
    expect(sent).toHaveLength(1);

    setMode("grind");
    await settle(pi, ctx, "worked");
    expect(sent).toHaveLength(2); // grind continues freely

    setMode("pipeline");
    await settle(pi, ctx, "back to research, no marker");
    expect(sent).toHaveLength(2); // gate closed again
  });

  it("does not nag more than twice while parked", async () => {
    const pi = fakePi();
    await loadExtension(pi);
    const { ctx, sent, notices } = makeCtx(
      mkdtempSync(join(tmpdir(), "gate-cwd-")),
    );

    for (let i = 0; i < 4; i++) await settle(pi, ctx, `research lap ${i}`);
    expect(sent).toHaveLength(0);
    expect(
      notices.filter((n) => n.includes("awaiting your confirmation")),
    ).toHaveLength(2);
  });
});
