// Decision ledger (2026-12-02): one JSONL line per autonomous choice.
//
// Why it exists: "if your feedback contradicts what it chose, roll back" needs
// a machine-readable record of WHAT was chosen, WHERE it landed, and WHICH
// snapshot holds the pre-state. Git snapshots alone cannot answer that — they
// record trees, not intent. The ledger is simultaneously the audit trail, the
// contradiction-matching corpus, the rollback index, and the resume briefing.
//
// Append-only by contract: nothing here rewrites a line. A correction is a NEW
// line of kind "correction" pointing at the seq it overturns.

export const LEDGER_VERSION = 1;

export type EntryKind =
  "choice" | "assumption" | "write" | "question" | "rollback" | "correction";

export interface LedgerEntry {
  v: number;
  seq: number;
  ts: string;
  lap: number;
  turn: number;
  /** Snapshot ref that holds the pre-decision tree, when one was taken. */
  snapshot?: string;
  kind: EntryKind;
  summary: string;
  paths: string[];
  reversible: boolean;
  /** Why this was chosen — the sentence the operator argues with. */
  because: string;
  /** How the operator answered (or that they did not). */
  operator: "unasked" | "answered" | "timeout-assumed" | "declined";
  /** For rollback/correction lines: the seq being overturned. */
  refsSeq?: number;
}

export type LedgerParse = { entries: LedgerEntry[]; errors: string[] };

const KINDS: readonly EntryKind[] = [
  "choice",
  "assumption",
  "write",
  "question",
  "rollback",
  "correction",
];
const OPERATOR: readonly LedgerEntry["operator"][] = [
  "unasked",
  "answered",
  "timeout-assumed",
  "declined",
];

/** Validate one parsed line; returns the entry or a reason. */
export function validateEntry(
  raw: unknown,
  lineNo: number,
): LedgerEntry | string {
  const e = raw as Partial<LedgerEntry> | null;
  if (!e || typeof e !== "object") return `line ${lineNo}: not an object`;
  if (!Number.isInteger(e.seq) || (e.seq ?? 0) <= 0)
    return `line ${lineNo}: seq must be a positive integer`;
  if (typeof e.summary !== "string" || !e.summary.trim())
    return `line ${lineNo}: summary is required`;
  if (!KINDS.includes(e.kind as EntryKind))
    return `line ${lineNo}: unknown kind "${String(e.kind)}"`;
  if (!OPERATOR.includes(e.operator as LedgerEntry["operator"])) {
    return `line ${lineNo}: operator must be one of ${OPERATOR.join(", ")}`;
  }
  if (!Array.isArray(e.paths) || e.paths.some((p) => typeof p !== "string")) {
    return `line ${lineNo}: paths must be a list of strings`;
  }
  return {
    v: LEDGER_VERSION,
    seq: e.seq as number,
    ts: typeof e.ts === "string" ? e.ts : "",
    lap: Number.isInteger(e.lap) ? (e.lap as number) : 0,
    turn: Number.isInteger(e.turn) ? (e.turn as number) : 0,
    snapshot:
      typeof e.snapshot === "string" && e.snapshot ? e.snapshot : undefined,
    kind: e.kind as EntryKind,
    summary: e.summary.trim(),
    paths: e.paths as string[],
    reversible: e.reversible !== false,
    because: typeof e.because === "string" ? e.because : "",
    operator: e.operator as LedgerEntry["operator"],
    refsSeq: Number.isInteger(e.refsSeq) ? (e.refsSeq as number) : undefined,
  };
}

/** Parse a whole ledger. A bad line is reported, never silently dropped. */
export function parseLedger(text: string): LedgerParse {
  const entries: LedgerEntry[] = [];
  const errors: string[] = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      errors.push(`line ${i + 1}: not JSON`);
      continue;
    }
    const checked = validateEntry(raw, i + 1);
    if (typeof checked === "string") errors.push(checked);
    else entries.push(checked);
  }
  return { entries, errors };
}

/** Next sequence number (monotonic within a work order). */
export function nextSeq(entries: LedgerEntry[]): number {
  return entries.reduce((max, e) => Math.max(max, e.seq), 0) + 1;
}

/** One JSONL line (no trailing newline; the writer appends it). */
export function serializeEntry(entry: LedgerEntry): string {
  return JSON.stringify({ ...entry, v: LEDGER_VERSION });
}

export function appendEntry(text: string, entry: LedgerEntry): string {
  const base = text && !text.endsWith("\n") ? `${text}\n` : text;
  return `${base}${serializeEntry(entry)}\n`;
}

export function bySeq(
  entries: LedgerEntry[],
  seq: number,
): LedgerEntry | undefined {
  return entries.find((e) => e.seq === seq);
}

/** Every entry that changed the worktree — the rollback universe. */
export function mutating(entries: LedgerEntry[]): LedgerEntry[] {
  return entries.filter((e) => e.kind === "write" || e.kind === "choice");
}

/** Entries after (and including) a seq, newest last — the "everything after N" set. */
export function fromSeq(entries: LedgerEntry[], seq: number): LedgerEntry[] {
  return entries.filter((e) => e.seq >= seq).sort((a, b) => a.seq - b.seq);
}

/** A reversal record: what was rolled back, and why. */
export function reversalEntry(input: {
  entries: LedgerEntry[];
  target: number;
  now: Date;
  lap: number;
  turn: number;
  summary: string;
}): LedgerEntry {
  return {
    v: LEDGER_VERSION,
    seq: nextSeq(input.entries),
    ts: input.now.toISOString(),
    lap: input.lap,
    turn: input.turn,
    kind: "rollback",
    summary: input.summary,
    paths: [],
    reversible: false,
    because: "operator contradiction",
    operator: "answered",
    refsSeq: input.target,
  };
}

/** Is this entry still in force (not overturned by a later rollback/correction)? */
export function inForce(entries: LedgerEntry[], seq: number): boolean {
  return !entries.some(
    (e) =>
      (e.kind === "rollback" || e.kind === "correction") && e.refsSeq === seq,
  );
}
