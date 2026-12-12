// PERPETUAL mode (2026-12-02) — a work-order run that keeps going until the
// operator stops it.
//
// Shape: intake dialogue → work-order file → armed loop → ledger → rollback.
// The policy lives in pure modules (rules/scope/ledger/rollback/workorder); this
// file only wires them to pi and the filesystem.
//
// What is ENFORCED here (not merely described):
//   - scope: every write/edit/bash is gated against the work order;
//   - status: the loop only runs while the file says `running`, and only the
//     operator may move it to done/abandoned;
//   - stop: ESC pauses, `/eternal off` stops, a repeated lap yields;
//   - rollback: proposed by a dialog, executed only on the operator's answer,
//     refused when the paths changed since the snapshot;
//   - resume: the armed run is a facts file, so a new process picks it up.
//
// Kill switch: OFFICINA_NO_PERPETUAL=1.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { agentModeFactsPath } from "../_shared/agent-mode.ts";
import { envFlag, envNumber } from "../_shared/config.ts";
import { publishSlot, setBandUi } from "../_shared/band.ts";
import { injectionResult, makeDedupe } from "../_shared/inject.ts";
import {
  canTransition,
  guardrailDigest,
  newWorkOrder,
  parseWorkOrder,
  serializeWorkOrder,
  type WorkOrder,
} from "./workorder.ts";
import {
  appendEntry,
  inForce,
  mutating,
  nextSeq,
  parseLedger,
  reversalEntry,
  type EntryKind,
  type LedgerEntry,
} from "./ledger.ts";
import {
  looksContradictory,
  matchDecisions,
  parseRollbackRequest,
  decide,
  freshState,
  overBudget,
  type PerpetualState,
} from "./rules.ts";
import { describePlan, planPathRevert } from "./rollback.ts";
import { gateToolCall } from "./scope.ts";

const KILL = "OFFICINA_NO_PERPETUAL";
const DIR = ".officina/work-orders";
const BAND_ID = "perpetual";

interface Runtime {
  order: WorkOrder;
  path: string;
  state: PerpetualState;
  /** Set when the operator paused; cleared by `/eternal <id>`. */
  paused: boolean;
  queued: boolean;
  lastText: string;
  aborted: boolean;
}

interface Ctx {
  cwd?: string;
  ui?: {
    notify?: (text: string, kind?: string) => unknown;
    select?: (q: string, options: string[]) => Promise<string | undefined>;
    input?: (q: string, placeholder?: string) => Promise<string | undefined>;
    setWidget?: (key: string, lines: string[], opts?: unknown) => unknown;
  };
  sendUserMessage?: (text: string) => Promise<void>;
}

// ── facts + files ──────────────────────────────────────────────────────────

/** `~/.vitriol/officina/perpetual.json` — what makes a restart resumable. */
export function armedPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME || homedir(), ".vitriol", "officina", "perpetual.json");
}

interface ArmedFacts {
  version: number;
  id: string;
  path: string;
  startedAt: number;
  rounds: number;
  lastSignature?: string;
  flatRounds: number;
}

export function readArmed(path = armedPath()): ArmedFacts | null {
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as ArmedFacts;
    return doc?.id && doc?.path ? doc : null;
  } catch {
    return null;
  }
}

export function writeArmed(facts: ArmedFacts | null, path = armedPath()): void {
  try {
    if (!facts) {
      writeFileSync(path, "");
      return;
    }
    mkdirSync(join(path, ".."), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ ...facts, version: 1 }, null, 2)}\n`,
    );
    renameSync(tmp, path);
  } catch {
    // facts are advisory for resume; never break the loop for them
  }
}

export function ledgerPath(woPath: string): string {
  return woPath.replace(/\.md$/, ".decisions.jsonl");
}

export function readOrder(
  woPath: string,
): { order: WorkOrder; raw: string } | null {
  try {
    const raw = readFileSync(woPath, "utf8");
    const parsed = parseWorkOrder(raw);
    return parsed.ok ? { order: parsed.order, raw } : null;
  } catch {
    return null;
  }
}

/** Persist a status change with the authority rules applied. */
export function setStatus(
  woPath: string,
  to: WorkOrder["status"],
  actor: "operator" | "loop",
): WorkOrder | null {
  const current = readOrder(woPath);
  if (!current) return null;
  if (!canTransition(current.order.status, to, actor)) return null;
  const next = { ...current.order, status: to };
  writeFileSync(woPath, serializeWorkOrder(next));
  return next;
}

/** List work orders in the workspace, newest first. */
export function listOrders(
  cwd: string,
): Array<{ path: string; order: WorkOrder }> {
  const dir = resolve(cwd, DIR);
  if (!existsSync(dir)) return [];
  const out: Array<{ path: string; order: WorkOrder }> = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".md")) continue;
    const path = join(dir, name);
    const read = readOrder(path);
    if (read) out.push({ path, order: read.order });
  }
  return out.sort((a, b) => b.order.created.localeCompare(a.order.created));
}

// ── git helpers (ledger + rollback) ────────────────────────────────────────

function git(cwd: string, argv: string[]): string {
  // stderr silenced: in a non-repo workspace `git status`/`for-each-ref` fail by
  // design (the loop still runs, it just cannot snapshot), and the stderr leak
  // showed up as a "fatal: not a git repository" line on every real lap
  // (observed 2026-12-02 in the first end-to-end run).
  return execFileSync("git", argv, {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  }).toString();
}

/** Files the worktree changed (porcelain, ignoring deleted markers). */
export function changedPaths(cwd: string): string[] {
  try {
    return git(cwd, ["status", "--porcelain"])
      .split("\n")
      .map((l) => l.slice(3).trim())
      .filter(Boolean)
      .flatMap((p) => (p.includes(" -> ") ? [p.split(" -> ")[1]] : [p]));
  } catch {
    return [];
  }
}

/** The snapshot ref for this session/turn, if snapshots are armed. */
function snapshotRefFor(cwd: string, turn: number): string | undefined {
  try {
    const out = git(cwd, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/trismegistus/turns",
    ]);
    const refs = out.split("\n").filter((r) => r.endsWith(`/${turn}`));
    return refs[refs.length - 1];
  } catch {
    return undefined;
  }
}

// ── the loop ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  if (envFlag(KILL)) return;

  let rt: Runtime | null = null;
  let cwd = process.cwd();
  // Fallback dedupe for pi builds without systemPromptOptions.
  let shouldInject = makeDedupe();
  const MAX_MINUTES = () => envNumber("OFFICINA_PERPETUAL_MAX_MINUTES", 0);
  const NO_PROGRESS = () =>
    envNumber("OFFICINA_PERPETUAL_NO_PROGRESS_ROUNDS", 3);
  const QUESTION_BUDGET = () =>
    envNumber("OFFICINA_PERPETUAL_QUESTION_BUDGET", 5);

  const notify = (
    ctx: Ctx,
    text: string,
    kind: "info" | "warning" = "info",
  ): void => {
    try {
      void ctx.ui?.notify?.(text, kind);
    } catch {
      /* decoration */
    }
  };

  const paint = (ctx: Ctx): void => {
    const line = rt
      ? `⟳ ${rt.order.id} · lap ${rt.state.rounds} · ${rt.paused ? "paused" : rt.order.status}`
      : null;
    // ONE channel (2026-12-12): the registry. Publishing the same status as a
    // raw belowEditor widget as well let the two halves clear independently, so
    // the line could appear twice or move rows on a flap. A paused work order is
    // one of the closed urgent cases, so it never waits for the settle window.
    publishSlot(BAND_ID, {
      zone: "primary",
      priority: 30,
      maxLines: 1,
      urgent: rt?.paused ?? false,
      lines: line,
    });
  };

  /** Arm a run: the work order must be confirmed, then it becomes running. */
  const arm = (ordPath: string, ctx: Ctx): boolean => {
    const read = readOrder(ordPath);
    if (!read) {
      notify(ctx, `perpetual: ${ordPath} is not a valid work order`, "warning");
      return false;
    }
    const running =
      read.order.status === "running"
        ? read.order
        : setStatus(
            ordPath,
            "running",
            read.order.status === "confirmed" ? "loop" : "operator",
          );
    if (!running) {
      notify(
        ctx,
        `perpetual: work order is "${read.order.status}" — confirm it first (/eternal new, or edit status)`,
        "warning",
      );
      return false;
    }
    rt = {
      order: running,
      path: ordPath,
      state: freshState(Date.now()),
      paused: false,
      queued: false,
      lastText: "",
      aborted: false,
    };
    writeArmed({
      version: 1,
      id: running.id,
      path: ordPath,
      startedAt: rt.state.startedAt,
      rounds: 0,
      flatRounds: 0,
    });
    notify(
      ctx,
      `perpetual: armed ${running.id} (${running.scope.writePaths.join(", ")})`,
    );
    paint(ctx);
    return true;
  };

  const disarm = (
    ctx: Ctx,
    reason: string,
    status?: WorkOrder["status"],
  ): void => {
    if (rt && status) setStatus(rt.path, status, "operator");
    rt = null;
    writeArmed(null);
    notify(ctx, `perpetual: ${reason}`);
    paint(ctx);
  };

  // ── intake ───────────────────────────────────────────────────────────────

  /** One bounded round of questions, then the draft. Never starts work. */
  const intake = async (
    objective: string,
    ctx: Ctx,
  ): Promise<string | null> => {
    const answers: string[] = [];
    const ask = async (
      q: string,
      options: string[],
    ): Promise<string | null> => {
      if (answers.length >= QUESTION_BUDGET()) return null;
      try {
        const a = await ctx.ui?.select?.(q, options);
        if (a) answers.push(`${q} → ${a}`);
        return a ?? null;
      } catch {
        return null;
      }
    };
    const scopeAnswer = await ask("Perpetual run — which paths may I write?", [
      "Only the paths I name next",
      "The whole repo",
      "Ask me on every file",
    ]);
    await ask("What proves this is done?", [
      "Tests and gates green",
      "A diff I read and accept",
      "A spec's acceptance criteria",
    ]);
    await ask("Which of these must I never do?", [
      "push / rewrite history",
      "touch config or system units",
      "delete files outside scope",
    ]);

    const order = newWorkOrder({
      objective,
      slug: objective,
      now: new Date(),
      writePaths:
        scopeAnswer === "The whole repo" ? ["."] : [".officina", "officina"],
      forbidden: ["git push", "git commit --no-verify", "sudo", "rm -rf"],
      body: [
        "## Intent",
        "",
        objective,
        "",
        "## Edge cases considered",
        "",
        ...(answers.length
          ? answers.map((a) => `- ${a}`)
          : ["- (none recorded)"]),
        "",
        "## Assumptions",
        "",
        "## Out of scope",
        "",
      ].join("\n"),
    });
    const dir = resolve(cwd, DIR);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${order.id}.md`);
    writeFileSync(path, serializeWorkOrder(order));
    return path;
  };

  /** The confirm gate: nothing runs until the operator says start. */
  const confirmDraft = async (ordPath: string, ctx: Ctx): Promise<boolean> => {
    let choice: string | undefined;
    try {
      choice = await ctx.ui?.select?.(
        `Work order written to ${ordPath}. Start the perpetual run?`,
        ["Start now", "Leave it as a draft (I will edit it)", "Discard"],
      );
    } catch {
      return false;
    }
    if (choice === "Discard") {
      disarm(ctx, "draft discarded");
      return false;
    }
    if (choice !== "Start now") {
      notify(
        ctx,
        `perpetual: draft kept at ${ordPath} — /eternal ${ordPath} to run it later`,
      );
      return false;
    }
    const confirmed = setStatus(ordPath, "confirmed", "operator");
    if (!confirmed) {
      notify(ctx, "perpetual: could not confirm the work order", "warning");
      return false;
    }
    return arm(ordPath, ctx);
  };

  // ── contradiction + rollback ─────────────────────────────────────────────

  const readEntries = (): LedgerEntry[] => {
    if (!rt) return [];
    try {
      return parseLedger(readFileSync(ledgerPath(rt.path), "utf8")).entries;
    } catch {
      return [];
    }
  };

  const appendLedger = (entry: LedgerEntry): void => {
    if (!rt) return;
    const path = ledgerPath(rt.path);
    const prev = existsSync(path) ? readFileSync(path, "utf8") : "";
    writeFileSync(path, appendEntry(prev, entry));
  };

  /** Propose (never auto-execute) a revert for one decision. */
  const proposeRollback = async (seq: number, ctx: Ctx): Promise<void> => {
    if (!rt) return;
    const entries = readEntries();
    const plan = planPathRevert({
      entries,
      seq,
      dirtyPaths: changedPaths(cwd),
    });
    if (!plan.ok) {
      notify(
        ctx,
        `perpetual: cannot roll back #${seq} — ${plan.reason}`,
        "warning",
      );
      return;
    }
    let answer: string | undefined;
    try {
      answer = await ctx.ui?.select?.(describePlan(plan.plan), [
        "Revert these paths",
        "Keep the code, record the correction",
        "Stop the run",
      ]);
    } catch {
      return;
    }
    if (answer === "Stop the run") {
      disarm(ctx, "stopped from the rollback dialog", "paused");
      return;
    }
    if (answer !== "Revert these paths") {
      appendLedger({
        ...reversalEntry({
          entries,
          target: seq,
          now: new Date(),
          lap: rt.state.rounds,
          turn: 0,
          summary: "correction recorded (code kept)",
        }),
        kind: "correction",
      });
      notify(ctx, `perpetual: correction recorded against #${seq} (code kept)`);
      return;
    }
    try {
      git(cwd, plan.plan.argv);
    } catch (error) {
      notify(
        ctx,
        `perpetual: revert failed — ${(error as Error).message}`,
        "warning",
      );
      return;
    }
    appendLedger(
      reversalEntry({
        entries,
        target: seq,
        now: new Date(),
        lap: rt.state.rounds + 1,
        turn: 0,
        summary: `reverted #${seq} paths: ${plan.plan.paths.join(", ")}`,
      }),
    );
    notify(
      ctx,
      `perpetual: reverted #${seq} (${plan.plan.paths.length} path(s)) — re-run the gates`,
    );
  };

  const handleOperatorInput = async (text: string, ctx: Ctx): Promise<void> => {
    if (!rt) return;
    const explicit = parseRollbackRequest(text);
    if (explicit?.seq !== undefined) {
      await proposeRollback(explicit.seq, ctx);
      return;
    }
    if (!looksContradictory(text)) return;
    const entries = mutating(readEntries()).filter((e) =>
      inForce(readEntries(), e.seq),
    );
    const topic = explicit?.topic ?? text;
    const candidates = matchDecisions(
      topic,
      entries.map((e) => ({ seq: e.seq, summary: e.summary, paths: e.paths })),
    );
    if (candidates.length === 0) return;
    const yes = await ctx.ui
      ?.select?.(
        `Your message may contradict decision #${candidates[0]}. Roll it back?`,
        [`Revert #${candidates[0]}`, "Keep it"],
      )
      .catch(() => undefined);
    if (yes?.startsWith("Revert")) await proposeRollback(candidates[0], ctx);
  };

  // ── lifecycle wiring ─────────────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    const live = ctx as unknown as Ctx;
    cwd = String(live.cwd ?? process.cwd());
    setBandUi(live.ui as never);
    const facts = readArmed();
    if (!facts) return;
    const read = readOrder(facts.path);
    if (!read || read.order.status !== "running") {
      writeArmed(null);
      return;
    }
    rt = {
      order: read.order,
      path: facts.path,
      state: {
        rounds: facts.rounds ?? 0,
        startedAt: facts.startedAt ?? Date.now(),
        lastSignature: facts.lastSignature,
        flatRounds: facts.flatRounds ?? 0,
        assumptions: 0,
      },
      paused: false,
      queued: false,
      lastText: "",
      aborted: false,
    };
    notify(
      live,
      `perpetual: resumed ${read.order.id} at lap ${rt.state.rounds}`,
    );
    paint(live);
  });

  pi.on("input", (event, ctx) => {
    const source = String((event as { source?: string }).source ?? "");
    if (source === "extension") return;
    const text = String((event as { text?: string }).text ?? "");
    if (!rt) return;
    const live = ctx as unknown as Ctx;
    void handleOperatorInput(text, live);
    if ((event as { streamingBehavior?: string }).streamingBehavior) {
      rt.queued = true;
      return;
    }
    // The operator has the turn: the loop stands down for THIS round only.
    rt.paused = false;
  });

  pi.on("message_end", (event) => {
    const msg = (
      event as {
        message?: { role?: string; content?: unknown; stopReason?: string };
      }
    ).message;
    if (!rt || msg?.role !== "assistant") return;
    const parts = Array.isArray(msg.content) ? msg.content : [];
    rt.lastText = parts
      .map((p) =>
        (p as { type?: string; text?: string }).type === "text"
          ? String((p as { text?: string }).text ?? "")
          : "",
      )
      .join("");
    rt.aborted = msg.stopReason === "aborted";
  });

  pi.on("agent_settled", async (event, ctx) => {
    const live = ctx as unknown as Ctx;
    if (!rt) return;
    const mode = readMode();
    const decision = decide({
      mode,
      aborted: Boolean((event as { aborted?: boolean }).aborted) || rt.aborted,
      userPaused: rt.paused,
      queued: rt.queued,
      compacting: false,
      assistantText: rt.lastText,
      state: rt.state,
      now: Date.now(),
      maxMinutes: MAX_MINUTES(),
      noProgressRounds: NO_PROGRESS(),
      signature: changedPaths(cwd).sort().join("|"),
      woStatus: rt.order.status,
      digest: guardrailDigest(rt.order),
    });
    rt.queued = false;
    rt.aborted = false;

    if (decision.action === "stop") {
      if (decision.reason === "done") {
        notify(
          live,
          `${decision.note} — accept with /eternal off, or keep going with a message`,
          "warning",
        );
      } else if (decision.reason === "user-paused") {
        notify(live, decision.note, "info");
      } else {
        notify(
          live,
          `perpetual: ${decision.note}`,
          decision.reason === "no-progress" ? "warning" : "info",
        );
      }
      if (
        decision.reason === "no-progress" ||
        decision.reason === "budget-minutes"
      ) {
        rt.paused = true;
        setStatus(rt.path, "paused", "loop");
        writeArmed(null);
      }
      paint(live);
      return;
    }

    rt.state = decision.next;
    rt.lastText = "";
    writeArmed({
      version: 1,
      id: rt.order.id,
      path: rt.path,
      startedAt: rt.state.startedAt,
      rounds: rt.state.rounds,
      lastSignature: rt.state.lastSignature,
      flatRounds: rt.state.flatRounds,
    });
    // I7: a lap that changed the worktree leaves a ledger line even if the
    // model never logged one — the audit trail cannot depend on its diligence.
    const changed = changedPaths(cwd);
    if (changed.length > 0) {
      appendLedger({
        v: 1,
        seq: nextSeq(readEntries()),
        ts: new Date().toISOString(),
        lap: rt.state.rounds + 1,
        turn: rt.state.rounds + 1,
        snapshot: snapshotRefFor(cwd, rt.state.rounds),
        kind: "write",
        summary: `lap ${rt.state.rounds}: ${changed.slice(0, 3).join(", ")}`,
        paths: changed,
        reversible: true,
        because: "auto-recorded from the worktree diff",
        operator: "unasked",
      });
    }
    paint(live);
    try {
      await live.sendUserMessage?.(decision.prompt);
    } catch (error) {
      notify(
        live,
        `perpetual: could not continue (${(error as Error).message})`,
        "warning",
      );
      rt.paused = true;
    }
  });

  // Scope gate: the enforced half of the guardrails.
  pi.on("tool_call", (event) => {
    if (!rt) return;
    const e = event as { toolName?: string; input?: Record<string, unknown> };
    const verdict = gateToolCall({
      toolName: String(e.toolName ?? ""),
      path: String(e.input?.file_path ?? e.input?.path ?? ""),
      command: String(e.input?.command ?? ""),
      scope: {
        writePaths: rt.order.scope.writePaths,
        forbidden: rt.order.scope.forbidden,
      },
    });
    if (!verdict.block) return;
    return { block: true, reason: verdict.reason } as never;
  });

  // Contract surface (the answer to "should it be in the system prompt"): a
  // STABLE appended block, byte-identical for the whole armed run, so pi's
  // section diff produces one patch on arm and none afterwards.
  pi.on("before_agent_start", (event) => {
    if (!rt) return;
    const block = [
      "",
      "## PERPETUAL RUN (armed)",
      `Work order: ${rt.path} — re-read it before you plan anything; it is the contract.`,
      guardrailDigest(rt.order),
      "One item per lap. Reversible in-scope work: decide and record it (perpetual_log). Irreversible work (push, config/system changes, deletions, spending): ASK. End a lap with PERPETUAL: DONE, PERPETUAL: BLOCKED: <why>, or PERPETUAL: YIELD.",
      "The operator may contradict a recorded decision at any time; if they do, the harness offers a rollback — do not argue with it.",
    ].join("\n");

    // Deliver it as an APPENDED SYSTEM PROMPT, not a tail message: the text is
    // byte-identical for the whole run, so pi's section diff appends one patch
    // when the run arms and nothing afterwards (cache-safe). The tail-message
    // form would repeat it every turn (see _shared/inject.ts and the plan §5.7).
    const options = (
      event as { systemPromptOptions?: { appendSystemPrompt?: string } }
    ).systemPromptOptions;
    if (options && typeof options.appendSystemPrompt === "string") {
      options.appendSystemPrompt += block;
      return;
    }
    // Older pi without systemPromptOptions: fall back to the deduped tail.
    return shouldInject(block)
      ? injectionResult("perpetual-contract", block)
      : undefined;
  });

  // Decision recording: the ledger's primary writer.
  pi.registerTool({
    name: "perpetual_log",
    label: "Record a perpetual decision",
    description:
      "Record an autonomous decision in the run's append-only ledger (audit trail + rollback index). Call once per decision that changes the worktree.",
    parameters: Type.Object({
      kind: Type.Optional(
        Type.Union(
          ["choice", "assumption", "write", "question"].map((k) =>
            Type.Literal(k),
          ),
        ),
      ),
      summary: Type.String({ description: "One line: what was chosen" }),
      because: Type.String({
        description: "Why — the sentence the operator may argue with",
      }),
      paths: Type.Array(Type.String(), {
        description: "Files this decision touched",
      }),
      reversible: Type.Optional(Type.Boolean()),
      snapshot: Type.Optional(
        Type.String({ description: "Snapshot ref holding the pre-state" }),
      ),
    }),
    async execute(
      _id,
      params,
    ): Promise<{
      content: Array<{ type: "text"; text: string }>;
      details: { seq?: number };
    }> {
      if (!rt) {
        return {
          content: [
            { type: "text" as const, text: "no perpetual run is armed" },
          ],
          details: {},
        };
      }
      const entries = readEntries();
      const entry: LedgerEntry = {
        v: 1,
        seq: nextSeq(entries),
        ts: new Date().toISOString(),
        lap: rt.state.rounds + 1,
        turn: 0,
        snapshot: params.snapshot,
        kind: (params.kind ?? "choice") as EntryKind,
        summary: params.summary,
        paths: params.paths,
        reversible: params.reversible !== false,
        because: params.because,
        operator: "unasked",
      };
      appendLedger(entry);
      return {
        content: [
          { type: "text" as const, text: `recorded decision #${entry.seq}` },
        ],
        details: { seq: entry.seq },
      };
    },
  });

  // ── operator commands ────────────────────────────────────────────────────

  pi.registerCommand("eternal", {
    description:
      "Perpetual run: /eternal new <objective> · /eternal <work-order path|id> · /eternal off · /eternal status",
    handler: async (args, ctx) => {
      const live = ctx as unknown as Ctx;
      const a = String(args ?? "").trim();
      if (!a || a === "status") {
        if (!rt) {
          const facts = readArmed();
          notify(
            live,
            facts
              ? `perpetual: ${facts.id} is armed (resume with /eternal ${facts.path})`
              : "perpetual: no run armed",
          );
          return;
        }
        const left = overBudget(rt.state, Date.now(), MAX_MINUTES());
        notify(
          live,
          `perpetual: ${rt.order.id} · lap ${rt.state.rounds} · ${rt.order.status}${rt.paused ? " · paused" : ""}${left ? " · budget exhausted" : ""} · ledger ${readEntries().length} entries`,
        );
        return;
      }
      if (a === "off" || a === "stop") {
        disarm(live, "stopped", "paused");
        return;
      }
      if (a.startsWith("new ")) {
        const objective = a.slice(4).trim();
        if (!objective) {
          notify(live, "perpetual: /eternal new <objective>", "warning");
          return;
        }
        const path = await intake(objective, live);
        if (!path) {
          notify(
            live,
            "perpetual: intake did not produce a work order",
            "warning",
          );
          return;
        }
        await confirmDraft(path, live);
        return;
      }
      // Resume by path or by id.
      const direct = existsSync(a) ? a : null;
      const byId = direct
        ? null
        : listOrders(cwd).find(
            (o) => o.order.id === a || o.path.endsWith(`${a}.md`),
          );
      const target = direct ?? byId?.path;
      if (!target) {
        notify(
          live,
          `perpetual: no work order "${a}" (try /eternal status)`,
          "warning",
        );
        return;
      }
      // A DRAFT reached by path/id must go through the SAME confirm dialog as
      // /eternal new. Without this the only way to arm an edited draft was to
      // hand-edit `status:` in the file — found while handing the first run over
      // (2026-12-02). Confirming is an operator act; the dialog is the act.
      const targetRead = readOrder(target);
      if (targetRead?.order.status === "draft") {
        await confirmDraft(target, live);
        return;
      }
      arm(target, live);
    },
  });

  pi.registerCommand("wo", {
    description: "List work orders in this workspace",
    handler: async (_args, ctx) => {
      const live = ctx as unknown as Ctx;
      const orders = listOrders(cwd);
      if (orders.length === 0) {
        notify(live, `perpetual: no work orders in ${DIR}`);
        return;
      }
      notify(
        live,
        orders
          .map((o) => `${o.order.status.padEnd(9)} ${o.order.id}`)
          .join("\n"),
      );
    },
  });
}

/** Read the active agent mode from the facts file (jiti isolation). */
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
