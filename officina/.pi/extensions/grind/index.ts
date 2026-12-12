// GRIND loop (2026-11-14) — makes the GRIND agent mode actually persistent.
//
// A directive alone cannot continue work: pi ends a turn when the model stops
// calling tools. This extension re-prompts on agent_end until the model proves
// completion (`GRIND: DONE`), reports a block (`GRIND: BLOCKED: <reason>`), or
// a guard fires. Same mechanic as fix-loop; deliberately separate so the
// mode registry stays data-only.
//
// Discipline:
//   - strict stop: DONE counts only with an empty task list and green gates
//     (one reminder, then accepted — no fight);
//   - user wins: input while the loop runs stands it down;
//   - abort (Esc) never re-prompts (agent_settled.aborted);
//   - bounded: OFFICINA_GRIND_MAX_TURNS (24, hard 100) and
//     OFFICINA_GRIND_MAX_MINUTES (120);
//   - one continuation per settled turn; skips while queued/compacting/retry;
//   - cache-safe: continuation is a tail user message (sendUserMessage).
// Kill switch: OFFICINA_NO_GRIND=1.

import { readFileSync } from "node:fs";
import { publishSlot } from "../_shared/band.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentModeFactsPath } from "../_shared/agent-mode.ts";
import { compactOnFinish } from "../_shared/compact-on-finish.ts";
import {
  decide,
  freshState,
  grindDisabled,
  activitySignature,
  maxMinutes,
  maxTurns,
  type GrindState,
  type TaskSnapshot,
} from "./rules.ts";
import { PLAN_CONFIRMED_MARKER, gateOpen } from "../_shared/pipeline-rules.ts";
import { getTaskItems, getTaskSummary } from "../task-state/index.ts";
import { detectGates } from "../verify/gates.ts";
import { runVerify } from "../verify/runner.ts";
import type { GateObs, VerifyResult } from "../verify/baseline.ts";

type LoopCtx = {
  ui?: { notify?: (text: string, kind?: string) => unknown };
  cwd?: string;
  sendUserMessage?: (text: string) => Promise<void>;
};

const WIDGET_KEY = "grind";

function readMode(): string | null {
  try {
    const doc = JSON.parse(readFileSync(agentModeFactsPath(), "utf8")) as {
      mode?: unknown;
    };
    return typeof doc.mode === "string" ? doc.mode : null;
  } catch {
    return null;
  }
}

function assistantTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = part as { type?: string; text?: unknown };
      return p?.type === "text" ? String(p.text ?? "") : "";
    })
    .join("");
}

/** Abort often lands as agent_end before agent_settled — the assistant
 *  message carries stopReason "aborted" (I3: never re-prompt after Esc). */
function lastAssistantAborted(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; stopReason?: string };
    if (msg?.role !== "assistant") continue;
    return msg.stopReason === "aborted";
  }
  return false;
}

function taskSnapshot(): TaskSnapshot | null {
  const summary = getTaskSummary();
  if (!summary) return null;
  const open = getTaskItems()
    .filter((t) => t.status === "pending" || t.status === "in_progress")
    .map((t) => t.description);
  return { pending: summary.pending, inProgress: summary.inProgress, open };
}

export default function (pi: ExtensionAPI) {
  if (grindDisabled()) return;

  let state: GrindState | null = null;
  let disarmed = false;
  let compacting = false;
  let queued = false;
  let verifying = false;

  const paint = (ctx: LoopCtx, text: string | null): void => {
    // Registry slot (2026-12-12): a raw belowEditor widget bypassed the strip's
    // zone/identity model and sorted at the legacy priority behind everything.
    publishSlot(WIDGET_KEY, {
      zone: "primary",
      priority: 20,
      maxLines: 1,
      lines: text,
    });
  };

  const notify = (
    ctx: LoopCtx,
    text: string,
    kind: "info" | "warning" = "info",
  ): void => {
    try {
      void ctx.ui?.notify?.(text, kind);
    } catch {
      // decoration contract
    }
  };

  const verifyOnce = async (
    cwd: string,
  ): Promise<{ ran: boolean; failed: string[] }> => {
    const { gates, config } = detectGates(cwd);
    const usable = gates.filter((g) => !config.disable.includes(g.id));
    if (usable.length === 0) return { ran: false, failed: [] };
    const result: VerifyResult = await runVerify(usable, {
      tier: "full",
      strict: false,
      baseline: new Map<string, GateObs>(),
      touched: new Set<string>(),
      budgetMs: undefined,
    });
    const failed = [...result.regressions, ...result.inProgress].map(
      (c) => `${c.gateId}: ${String(c.diag?.message ?? "").slice(0, 120)}`,
    );
    return { ran: true, failed };
  };

  let lastText = "";
  let abortedSeen = false;
  let erroredSeen = false;
  // PIPELINE confirm gate (2026-12-02). `_shared/pipeline-rules.ts` was dead
  // code (only its own test imported it), so the directive's "HARD GATE" had
  // no runtime consumer. This is that consumer: once opened it stays open for
  // the rest of the run, and leaving the mode closes it again.
  let pipelineConfirmed = false;
  let pipelineReminders = 0;

  pi.on("input", (event) => {
    if (event.source === "extension") return;
    if (event.streamingBehavior) queued = true;
    if (state) {
      // The user interjected while the loop was running: stand down for
      // this round (they own the next turn).
      state = null;
      disarmed = true;
    } else {
      // A fresh user instruction re-arms the loop for its settle.
      disarmed = false;
    }
  });

  pi.on("message_end", (event) => {
    const msg = event.message as {
      role?: string;
      content?: unknown;
      stopReason?: string;
    };
    if (msg?.role !== "assistant") return;
    lastText = assistantTextOf(msg.content);
    abortedSeen = msg.stopReason === "aborted";
    // A model-call error is not "work remains": re-prompting would hammer
    // the router with the same failure (2026-11-14, live incident: GRIND
    // looped into 'no physical model available' every ~14 s).
    erroredSeen = msg.stopReason === "error";
  });

  // agent_settled is the documented "no automatic retry, compaction, or
  // queued continuation will run" point — the right place to decide.
  pi.on("agent_settled", async (event, ctx) => {
    const loopCtx = ctx as unknown as LoopCtx;
    const mode = readMode();
    // Suspend/resume (2026-11-21): steer/inquire interlopers no longer stand
    // the loop down — state (round count, turns, signature) is preserved so
    // returning to grind resumes the SAME loop. Pipeline is a first-class
    // loop mode (it drives this very loop in its grind phase).
    const suspended = mode === "steer" || mode === "inquire";
    if (suspended) {
      paint(loopCtx, "↻ grind suspended (steer/inquire)");
      lastText = "";
      abortedSeen = false;
      return;
    }
    if (mode !== "grind" && mode !== "pipeline") {
      state = null;
      disarmed = false;
      pipelineConfirmed = false;
      pipelineReminders = 0;
      paint(loopCtx, null);
      lastText = "";
      abortedSeen = false;
      queued = false;
      return;
    }
    // A grind turn closes any earlier pipeline run's gate: the confirmation
    // belongs to ONE research→implementation run, not to the session.
    if (mode === "grind") {
      pipelineConfirmed = false;
      pipelineReminders = 0;
    }
    if (disarmed) {
      // PIPELINE: the owner's confirmation turn carries the marker, and that
      // marker IS the re-arm (otherwise the loop could never observe it: user
      // input always stands the loop down). Ordinary input still wins (I2).
      const confirmedNow =
        mode === "pipeline" && !pipelineConfirmed && gateOpen(lastText);
      if (!confirmedNow) return;
      pipelineConfirmed = true;
      disarmed = false;
      queued = false;
    }
    if (verifying) return;

    const text = lastText;
    lastText = "";
    const aborted = event.aborted || abortedSeen;
    abortedSeen = false;
    const errored = erroredSeen;
    erroredSeen = false;
    const wasQueued = queued;
    queued = false;

    const tasks = taskSnapshot();
    const now = Date.now();
    const current = state ?? freshState(now);
    const round = current.rounds + 1;

    if (aborted || errored) {
      state = null;
      paint(loopCtx, null);
      if (errored) {
        notify(
          loopCtx,
          "grind: model call failed — loop paused (fix the model/route, then send a message to re-arm)",
          "warning",
        );
      }
      return;
    }

    // Gate closed: research must not slide into implementation. Fail-closed —
    // an absent, garbled or inline-only marker keeps the loop parked (the
    // module's own contract, now actually enforced). The marker may arrive on
    // an ordinary turn (no preceding user input), so it opens here as well.
    if (mode === "pipeline" && !pipelineConfirmed) {
      if (gateOpen(text)) {
        pipelineConfirmed = true;
      } else {
        pipelineReminders += 1;
        if (pipelineReminders <= 2) {
          notify(
            loopCtx,
            `pipeline: awaiting your confirmation — the plan phase resumes when the model states "${PLAN_CONFIRMED_MARKER}"`,
            "warning",
          );
        }
        paint(loopCtx, "↻ pipeline: gate closed (awaiting confirmation)");
        return;
      }
    }

    // Verify on a DONE claim or every third continuation (operator choice).
    const terminalClaim = /\bGRIND:\s*DONE\b/i.test(text);
    let verify: { ran: boolean; failed: string[] } | null = null;
    if (terminalClaim || round % 3 === 0) {
      verifying = true;
      try {
        verify = await verifyOnce(String(loopCtx.cwd ?? process.cwd()));
      } catch {
        verify = null;
      } finally {
        verifying = false;
      }
    }

    const decision = decide({
      mode,
      aborted,
      userDisarmed: disarmed,
      queued: wasQueued,
      compacting: false,
      willRetry: false, // settled implies no automatic retry is pending
      assistantText: text,
      tasks,
      verify,
      state: current,
      now,
      maxTurns: maxTurns(),
      maxMinutes: maxMinutes(),
      signature: activitySignature(tasks),
    });

    if (decision.action === "continue") {
      state = decision.next;
      paint(loopCtx, `↻ grind ${decision.round}/${maxTurns()}`);
      try {
        await loopCtx.sendUserMessage?.(decision.prompt);
      } catch (error) {
        state = null;
        notify(
          loopCtx,
          `grind: could not send the continuation (${error instanceof Error ? error.message : String(error)}) — loop stopped`,
          "warning",
        );
        paint(loopCtx, null);
      }
      return;
    }

    state = null;
    paint(loopCtx, null);
    if (decision.reason === "mode-changed" || decision.reason === "user-input")
      return;
    const kind = decision.reason === "done" ? "info" : "warning";
    notify(loopCtx, `grind: ${decision.note}`, kind as "info" | "warning");
    // The loop is over and nothing is in flight: the one moment where a
    // compaction is free of partial tool output and the context is fattest
    // (2026-11-18). Guarded by fill, cooldown and a one-shot stamp.
    const compact = compactOnFinish(
      loopCtx as never,
      `${mode === "pipeline" ? "pipeline" : "grind"} ${decision.reason}`,
    );
    if (compact.requested) {
      notify(loopCtx, "grind: compacting the finished run", "info");
      // Sleep lane trigger (2026-11-21): the post-run idle moment is the
      // paper's natural "sleep" phase — dual-slot makes it free (slot 1).
      // Fire-and-forget: the sleep gate re-checks everything (idle, interval).
      try {
        const mod = await import("../sleep-lane/index.ts");
        await mod.triggerSleep("post-run compact");
      } catch {
        /* the sleep lane is optional; a missing module must not break grind */
      }
    }
  });

  pi.on("session_start", (_event, ctx) => {
    state = null;
    disarmed = false;
    paint(ctx as unknown as LoopCtx, null);
  });
}
