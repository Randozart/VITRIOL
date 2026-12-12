// agent-mode (2026-08-31): Plan/Build agent modes, new in Officina.
// Provenance: original work, this repo (First-Party Mandate).

// agent-mode (owner request 2026-09-01): modes are now CONFIGURABLE.
//
//   /mode            show current mode + registered modes
//   /mode <name>     switch to a named mode (TAB cycles)
//
// Mode definitions live in _shared/agent-mode.ts (defaults: build coldBlue /
// plan gold) and can be overridden or extended via
// ~/.vitriol/officina/modes.json (schema documented there). Every surface
// (widget, sidebar badge, session-panel frame edge) renders from the same
// registry.
//
// Directive travels via _shared/inject (cache-safe tail message, Rule 7).
// Per-mode write gates: blockNonMdWrites blocks write/edit on non-.md
// targets. bash is NOT parsed for mutations (unreliable); the directive
// tells the model not to mutate — governance is belt+braces, not theater.
//
// Kill switch: OFFICINA_AGENT_MODE=0. Indicator widget key: "agent-mode".

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  agentModeFactsPath,
  allModes,
  getModeDef,
  loadModesFromConfigFile,
  modeColorSeq,
  modesPath,
  nextMode,
  setAgentMode,
} from "../_shared/agent-mode.ts";
import { resetBand } from "../_shared/band.ts";
import { VITRIOLUM, fgSeq, hexToRgb } from "../_shared/vitriolum.ts";
import { injectionResult, makeDedupe } from "../_shared/inject.ts";
import { nextReturnTo } from "../_shared/mode-return.ts";

const BOLD = "\x1b[1m";
const RESET = "\x1b[0m";

export default function (pi: ExtensionAPI) {
  if (process.env.OFFICINA_AGENT_MODE === "0") return; // Rule 15

  let ui: any = null;
  // INQUIRE answer capture (2026-11-13): the last user question + the
  // assistant's answer land in a facts file the TUI's /answers panel reads.
  let lastQuestion = "";
  const ANSWERS_FILE = join(
    homedir(),
    ".vitriol",
    "officina",
    "inquire-answer.json",
  );

  const writeAnswer = (question: string, answer: string): void => {
    try {
      mkdirSync(join(homedir(), ".vitriol", "officina"), { recursive: true });
      const doc = {
        version: 1,
        ts: Date.now(),
        question: question.slice(0, 2000),
        answer: answer.slice(0, 20000),
      };
      const tmp = `${ANSWERS_FILE}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
      renameSync(tmp, ANSWERS_FILE);
    } catch {
      // decoration contract
    }
  };

  // Owner-configurable modes: same-name overrides, new names append.
  loadModesFromConfigFile(modesPath());
  setAgentMode(allModes()[0]?.name ?? "build");

  /** Widget line for a quiet mode: BOLD glyph+label, hint in muted. */
  const badgeLine = (def: ReturnType<typeof getModeDef>): string => {
    const base = `${BOLD}${modeColorSeq(def)}${def.glyph} ${def.label}${RESET}`;
    const hint = `${fgSeq("gray")} · ${def.hint} · TAB / /agent ${nextMode(def.name).name}${RESET}`;
    return base + hint;
  };

  // Mode FACTS (2026-11-14): other extensions (grind) cannot read our
  // module state across jiti instances, so publish the current mode to a
  // facts file on every switch and at session start.
  const writeModeFacts = (): void => {
    try {
      const def = getModeDef();
      const path = agentModeFactsPath();
      mkdirSync(join(homedir(), ".vitriol", "officina"), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(
        tmp,
        `${JSON.stringify({ version: 1, ts: Date.now(), mode: def.name, label: def.label, modes: allModes().map((m) => ({ name: m.name, label: m.label, glyph: m.glyph, color: m.color, hint: m.hint })) }, null, 2)}\n`,
      );
      renameSync(tmp, path);
    } catch {
      // decoration contract
    }
  };

  // Mode indicator lives BELOW the editor — canonical spot (owner decision
  // 2026-09-01): bold glyph+label in the mode color, recoloring on every
  // mode switch, next to the composer where the eye is. Sidebar carries
  // data rows only; the brief sidebar-section experiment was reverted.
  const renderIndicator = () => {
    if (!ui) return;
    const def = getModeDef();
    const defNext = nextMode(def.name);
    // Loud (directive) modes paint the whole hint line in the mode color.
    const line = def.directive
      ? `${BOLD}${modeColorSeq(def)}${def.glyph} ${def.label} AGENT — ${def.hint} · TAB / /agent ${defNext.name}${RESET}`
      : badgeLine(def);
    ui.setWidget?.("agent-mode", [line], { placement: "belowEditor" });
  };

  // One-shot: after switching INTO a mode with an enterDirective, hint the
  // model ONCE on the user's NEXT turn (beforeAgentStart) — never via
  // sendUserMessage, which would start a turn on its own (the "switch fires
  // inference" bug).
  let enterDirectivePending: string | null = null;

  /** Origin work mode to bounce back to after steer/inquire (2026-11-21). */
  let returnTo: string | null = null;
  /** The mode we were in before the current switch (for nextReturnTo). */
  let prevModeName: string | undefined;
  const getPreviousModeName = (): string | undefined => prevModeName;
  const isInterruptLike = (name: string): boolean =>
    name === "steer" || name === "inquire";

  const setMode = (name: string, ctx?: { ui?: any }) => {
    const def = getModeDef(name);
    const previousName = getModeDef().name;
    if (def.name === previousName) {
      ctx?.ui?.notify?.(`agent: already ${def.name}`, "info");
      return;
    }
    prevModeName = previousName;
    if (!setAgentMode(name)) {
      ctx?.ui?.notify?.(`agent: unknown agent "${name}"`, "warning");
      return;
    }
    // Return-stack bookkeeping (2026-11-21): entering steer/inquire from a
    // work mode records the origin; picking a work mode clears it (I1/I2).
    returnTo = nextReturnTo(name, getPreviousModeName(), returnTo);
    // Always REPLACE (not only when the new mode has one). A switch INTO a mode
    // with an enterDirective, followed immediately by a switch out, used to
    // leave the old hint pending — so the next turn announced a mode the
    // operator had already left (found live 2026-12-02: "PERPETUAL armed"
    // arrived while the facts file said `plan`).
    enterDirectivePending = def.enterDirective ?? null;
    writeModeFacts();
    // No notify here (owner request 2026-09-02): the mode chip above the
    // prompt box + border tint already announce the switch; the footer
    // notice duplicated it as noise.
    applyModeTheme();
    renderIndicator();
  };

  // Ride-along delivery: an enterDirective rides exactly once (consumed), then
  // the mode's directive rides subsequent turns — but only ONCE per distinct
  // block. Tail messages persist in the conversation, so re-sending the same
  // directive every turn piled up a hidden ~1.5 KB per turn (measured 2026-12-02
  // on GRIND); `makeDedupe` is the shared answer (see _shared/inject.ts).
  // A compaction rewrites the history and drops the block, so the dedupe is
  // reset there and the next turn re-injects it once.
  let shouldInject = makeDedupe();

  pi.on("before_agent_start", () => {
    const def = getModeDef();
    const block = enterDirectivePending ?? def.directive;
    if (!block) return;
    if (enterDirectivePending) enterDirectivePending = null;
    if (!shouldInject(block)) return;
    return injectionResult("agent-mode", block);
  });

  // History was rewritten: the directive block is gone from context.
  pi.on("session_compact", () => {
    shouldInject = makeDedupe();
  });

  // Mode-tinted chrome (owner request 2026-09-01): the chat box border
  // follows the active mode's color. Done by swapping in a clone of the
  // officina theme with the "border" role recolored — pi already rebuilds
  // the editor border on theme change (updateEditorBorderColor), so this
  // rides the supported path. Cosmetic: every failure is swallowed.
  const applyModeTheme = () => {
    // Publish the border tint for the patched TUI (updateEditorBorderColor
    // reads it after the thinking-level border logic).
    try {
      const def2 = getModeDef();
      const seq = modeColorSeq(def2);
      // pi editors call borderColor(text) — publish a styled function, not
      // a raw sequence (2026-09-01: string tint crashed CustomEditor.render).
      (globalThis as any).__officinaModeBorder = seq
        ? (text: string) => `${seq}${text}${RESET}`
        : null;
    } catch {
      /* cosmetic */
    }
    try {
      const def = getModeDef();
      const hex = def.color.startsWith("#")
        ? def.color
        : (VITRIOLUM as Record<string, string>)[def.color];
      if (!hex) return;
      const base = ui.getTheme?.("officina") ?? ui.theme;
      if (!base?.fgColors) return;
      const { r, g, b } = hexToRgb(hex);
      const clone = Object.create(Object.getPrototypeOf(base));
      Object.assign(clone, base);
      clone.fgColors = new Map(base.fgColors);
      clone.fgColors.set("border", `[38;2;${r};${g};${b}m`);
      clone.name = `officina-${def.name}`;
      ui.setTheme?.(clone);
    } catch (err) {
      console.error(
        "[officina] applyModeTheme failed:",
        err instanceof Error ? err.message : err,
      );
    }
  };

  pi.on("message_end", (event) => {
    const message = (
      event as { message?: { role?: string; content?: unknown } }
    ).message;
    if (!message) return;
    const textOf = (content: unknown): string => {
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        let t = "";
        for (const b of content as Array<{ type?: string; text?: unknown }>) {
          if (b?.type === "text" && typeof b.text === "string") t += b.text;
        }
        return t;
      }
      return "";
    };
    const text = textOf(message.content).trim();
    if (!text) return;
    if (message.role === "user") {
      lastQuestion = text;
      return;
    }
    if (message.role === "assistant" && getModeDef().name === "inquire") {
      writeAnswer(lastQuestion, text);
    }
  });

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.ui;
    // A new session inherits no strip slot (2026-12-12): the registry lives in
    // globalThis, so a stale claims/sleep/perpetual row could survive a session
    // switch. Rust clears its own widget map; this clears the other half.
    resetBand();
    applyModeTheme();
    renderIndicator();
    writeModeFacts();
  });

  // Bounce-back (2026-11-21): after a steer/inquire turn settles, jump back
  // to the recorded work mode. Never fires without a live returnTo (I1 —
  // ESC/manual picks clear it in setMode).
  pi.on("agent_settled", () => {
    const def = getModeDef();
    if (!isInterruptLike(def.name)) return;
    const target = returnTo;
    if (!target) return;
    setMode(target);
    returnTo = null;
  });

  // TAB cycles through the registered modes in definition order.
  pi.registerShortcut("tab", {
    description: "Cycle agents (Plan / Build / custom)",
    handler: async (ctx: { ui?: any }) => {
      setMode(nextMode().name, ctx);
    },
  });

  const agentCommand = {
    description: "Agent: TAB or /agent <name> — /agent alone lists agents",
    handler: async (args: string, ctx: { ui: any }) => {
      const a = args.trim().toLowerCase();
      if (!a) {
        const list = allModes()
          .map((m) => m.name)
          .join(", ");
        await ctx.ui.notify?.(
          `agent: ${getModeDef().name} (agents: ${list})`,
          "info",
        );
        return;
      }
      setMode(a, ctx);
    },
  };
  pi.registerCommand("agent", agentCommand);
  // No /mode alias (2026-11-12, codex-qol stage 1): it shadowed typing
  // /model — the command palette autocompleted to /mode first. The legacy
  // "/mode plan" WIDGET format still parses (parse_agent_mode tests).

  // Enforcement: per-mode write gate (plan blocks non-.md writes).
  pi.on("tool_call", (event) => {
    const def = getModeDef();
    if (!def.blockNonMdWrites) return;
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const input = (event as { input?: Record<string, unknown> }).input ?? {};
    const path = String(input.file_path ?? input.path ?? "");
    if (/\.md$/i.test(path)) return; // markdown writes are the point of plan mode
    return {
      block: true,
      reason: `${def.label} AGENT is active: only *.md files may be written. Finish your research/plan, or run /agent ${allModes()[0]?.name ?? "build"} to unlock writes.`,
    } as never;
  });

  renderIndicator();
}
