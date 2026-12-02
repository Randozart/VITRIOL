// PERPETUAL loop policy (2026-12-02) — PURE decisions, no I/O.
//
// Mirrors grind/rules.ts but with a different SHAPE of bound: a perpetual run
// has no turn ceiling (that is its point), so the bounds are no-progress,
// budget, operator intent, and honest failure. Every stop names itself, so the
// operator can tell "finished" from "stuck" from "paused".
//
// Invariants pinned by rules.test.ts:
//   I2 stop only on operator intent (or an explicit failure mode);
//   I3 identical activity for N laps => YIELD, never a silent spin;
//   I11 the loop can never declare the work done.

export type Marker =
  | { kind: "done" }
  | { kind: "blocked"; reason: string }
  | { kind: "yield" }
  | { kind: "none" };

export type LoopMode = "perpetual";

export interface PerpetualState {
  rounds: number;
  startedAt: number;
  lastSignature?: string;
  flatRounds: number;
  assumptions: number;
}

export function freshState(now: number): PerpetualState {
  return { rounds: 0, startedAt: now, flatRounds: 0, assumptions: 0 };
}

/** The markers are the FINAL non-empty line — a deliberate terminal statement. */
export function parseMarker(text: string): Marker {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1] ?? "";
  const blocked = /^PERPETUAL:\s*BLOCKED\b[: ]*(.*)$/i.exec(last);
  if (blocked)
    return {
      kind: "blocked",
      reason: (blocked[1] ?? "").trim() || "no reason given",
    };
  if (/^PERPETUAL:\s*DONE\b/i.test(last)) return { kind: "done" };
  if (/^PERPETUAL:\s*YIELD\b/i.test(last)) return { kind: "yield" };
  return { kind: "none" };
}

export type StopReason =
  | "mode-changed"
  | "aborted"
  | "user-paused"
  | "queued"
  | "compacting"
  | "wo-not-running"
  | "done"
  | "blocked"
  | "yield"
  | "no-progress"
  | "budget-minutes";

export interface ContinueDecision {
  action: "continue";
  round: number;
  prompt: string;
  next: PerpetualState;
}

export interface StopDecision {
  action: "stop";
  reason: StopReason;
  note: string;
  next: PerpetualState | null;
}

export type Decision = ContinueDecision | StopDecision;

export interface DecideInput {
  mode: string | null;
  aborted: boolean;
  /** Operator pressed pause / ran /eternal off. */
  userPaused: boolean;
  queued: boolean;
  compacting: boolean;
  assistantText: string;
  state: PerpetualState;
  now: number;
  maxMinutes: number;
  noProgressRounds: number;
  signature: string;
  /** Work-order status as read from disk (the file is the truth). */
  woStatus: string;
  /** Stable ≤6-line contract digest (workorder.guardrailDigest). */
  digest: string;
  lastVerify?: { failed: string[] };
  openAssumptions?: string[];
}

/** Budget check: 0 means unbounded, by contract. */
export function overBudget(
  state: PerpetualState,
  now: number,
  maxMinutes: number,
): boolean {
  if (maxMinutes <= 0) return false;
  return now - state.startedAt > maxMinutes * 60_000;
}

/**
 * The lap prompt: bounded on purpose (Ralph's "one item per loop"). Everything
 * that is state — objective, scope, guardrails — is already re-read from the
 * work order, so repeating it here would only burn context.
 */
export function continuationPrompt(input: {
  round: number;
  digest: string;
  lastVerify?: { failed: string[] };
  openAssumptions?: string[];
}): string {
  const lines = [
    `PERPETUAL lap ${input.round}. Work order contract (re-read the file if this is stale):`,
    input.digest,
  ];
  if (input.openAssumptions?.length) {
    lines.push(
      `Open assumptions to confirm or correct: ${input.openAssumptions.slice(0, 3).join("; ")}`,
    );
  }
  if (input.lastVerify?.failed.length) {
    lines.push(
      `Gates failing: ${input.lastVerify.failed.slice(0, 3).join("; ")}`,
    );
  }
  lines.push(
    "Do ONE item: the highest-value next step. Then verify it. End with PERPETUAL: DONE (only if the work order's done_criteria are met), PERPETUAL: BLOCKED: <why>, or PERPETUAL: YIELD (stuck, needs the operator).",
  );
  return lines.join("\n");
}

/** The stop conditions that need no arithmetic: intent, failure, contract. */
function guardStop(input: DecideInput): StopDecision | null {
  const stop = (reason: StopReason, note: string): StopDecision => ({
    action: "stop",
    reason,
    note,
    next: null,
  });

  if (input.mode !== "perpetual")
    return stop("mode-changed", "mode is not perpetual");
  if (input.aborted) return stop("aborted", "turn aborted (Esc) — run paused");
  if (input.userPaused) return stop("user-paused", "operator stopped the run");
  if (input.queued) {
    return stop(
      "queued",
      "a follow-up message is queued — the operator has the turn",
    );
  }
  if (input.compacting) return stop("compacting", "compaction in flight");
  if (input.woStatus !== "running") {
    return stop(
      "wo-not-running",
      `work order is "${input.woStatus}" — the loop only runs while it is running`,
    );
  }

  const marker = parseMarker(input.assistantText);
  if (marker.kind === "blocked")
    return stop("blocked", `blocked: ${marker.reason}`);
  if (marker.kind === "yield") return stop("yield", "the model reported YIELD");
  if (marker.kind === "done") {
    return stop(
      "done",
      "PERPETUAL: DONE claimed — the operator must accept it (status stays running)",
    );
  }
  if (overBudget(input.state, input.now, input.maxMinutes)) {
    return stop("budget-minutes", `budget exhausted (${input.maxMinutes} min)`);
  }
  return null;
}

/**
 * Decide whether the loop continues after a settled turn.
 *
 * Two phases: guard stops (intent/contract, above), then progress — a run that
 * repeats the same activity is YIELDED rather than spun, because an endless
 * loop on one bug costs GPU hours and produces nothing.
 */
export function decide(input: DecideInput): Decision {
  const guarded = guardStop(input);
  if (guarded) return guarded;

  const flat = input.signature === input.state.lastSignature;
  const flatRounds = flat ? input.state.flatRounds + 1 : 0;
  if (flatRounds >= input.noProgressRounds) {
    return {
      action: "stop",
      reason: "no-progress",
      note: `${flatRounds} laps with no change — yielded instead of spinning (send a message to resume)`,
      next: null,
    };
  }

  const next: PerpetualState = {
    ...input.state,
    rounds: input.state.rounds + 1,
    lastSignature: input.signature,
    flatRounds,
  };
  return {
    action: "continue",
    round: next.rounds,
    prompt: continuationPrompt({
      round: next.rounds,
      digest: input.digest,
      lastVerify: input.lastVerify,
      openAssumptions: input.openAssumptions,
    }),
    next,
  };
}

// ── uncertainty ────────────────────────────────────────────────────────────

export type UncertaintyKind = "reversible" | "irreversible";
export type UncertaintyPolicy = "proceed-and-record" | "ask-and-wait";

/**
 * Ask, or decide? Reversible propositions may be decided under
 * `proceed-and-record` (that is "it keeps going"); EVERYTHING irreversible is
 * asked about regardless of policy — the work-order contract fixes
 * `irreversible: fail-closed` and the parser refuses any other value.
 */
export function needsQuestion(
  kind: UncertaintyKind,
  policy: UncertaintyPolicy,
): boolean {
  if (kind === "irreversible") return true;
  return policy === "ask-and-wait";
}

/**
 * What to do when the modal timed out (operator away). Reversible: proceed on
 * the recorded assumption. Irreversible: pause — a guess here is not
 * recoverable by rollback, which is the whole reason the class exists.
 */
export function onQuestionTimeout(
  kind: UncertaintyKind,
): "proceed-recorded" | "pause" {
  return kind === "irreversible" ? "pause" : "proceed-recorded";
}

// ── contradiction detection ────────────────────────────────────────────────

export interface DecisionRef {
  seq: number;
  summary: string;
  paths: string[];
}

const NEGATION =
  /\b(no|nope|don'?t|do not|not|never|instead|actually|revert|undo|wrong|stop|rather|keep)\b/i;

/** Is the operator's message plausibly a correction rather than a new task? */
export function looksContradictory(feedback: string): boolean {
  return NEGATION.test(String(feedback ?? ""));
}

/** `ROLLBACK: 7` or `ROLLBACK: draft kv` — the explicit, zero-inference form. */
export function parseRollbackRequest(
  text: string,
): { seq?: number; topic?: string } | null {
  const m = /^ROLLBACK:\s*(.*)$/im.exec(String(text ?? ""));
  if (!m) return null;
  const arg = (m[1] ?? "").trim();
  if (!arg) return {};
  const n = Number(arg);
  if (Number.isInteger(n) && n > 0) return { seq: n };
  return { topic: arg };
}

/** Words worth matching on (drops the noise words a summary is full of). */
const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "when",
  "then",
  "than",
  "use",
  "using",
  "used",
  "add",
  "adds",
  "added",
  "make",
  "made",
  "set",
  "keep",
  "kept",
  "instead",
  "actually",
  "not",
  "don",
  "does",
  "did",
  "was",
  "are",
  "our",
  "its",
  "it's",
  "change",
  "changed",
  "still",
  "just",
]);

function tokens(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9_.:/-]+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

/**
 * Rank decisions by topical overlap with the feedback. Deterministic: token
 * overlap over the summary plus a bonus when a touched path's basename is
 * named, best first.
 *
 * A single shared word is enough to NOMINATE a decision, because the caller
 * (tier 2) also requires contradiction-shaped feedback and only ever shows a
 * dialog — it never acts on the match. `minScore` exists for stricter callers.
 */
export function matchDecisions(
  feedback: string,
  decisions: DecisionRef[],
  minScore = 1,
): number[] {
  const words = new Set(tokens(feedback));
  if (words.size === 0) return [];
  const scored = decisions.map((d) => {
    let score = 0;
    for (const t of new Set(tokens(d.summary))) if (words.has(t)) score += 1;
    for (const p of d.paths) {
      const base = p.split("/").pop() ?? "";
      if (base && feedback.toLowerCase().includes(base.toLowerCase()))
        score += 2;
    }
    return { seq: d.seq, score };
  });
  return scored
    .filter((s) => s.score >= minScore)
    .sort((a, b) => b.score - a.score || b.seq - a.seq)
    .map((s) => s.seq);
}
