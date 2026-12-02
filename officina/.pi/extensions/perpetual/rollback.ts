// Rollback planning (2026-12-02) — decide, never execute.
//
// The destructive half of the contradiction protocol lives in the extension
// (it runs git and writes the ledger). This module answers only: given the
// ledger and the worktree's current state, WHICH revert is safe, and what
// exactly would it touch? Everything returns a plan or a refusal — a refusal
// with a reason is a better answer than a restore that eats the operator's
// own edits.
//
// Two granularities, in increasing blast radius:
//   paths — `git checkout <ref> -- <paths>` for the decision's own files;
//   turn  — restore the whole worktree from one ref.
// Both are refused when the paths have changed since the snapshot: that change
// may be the operator's correction, and silently discarding it is the exact
// failure this feature must not ship.

import { fromSeq, inForce, type LedgerEntry } from "./ledger.ts";

export interface RevertPlan {
  ref: string;
  paths: string[];
  argv: string[];
  /** Decisions being reverted, ascending. */
  seqs: number[];
}

export type RevertDecision =
  { ok: true; plan: RevertPlan } | { ok: false; reason: string };

/** Paths a set of decisions touched, deduplicated and sorted for stable argv. */
export function touchedPaths(entries: LedgerEntry[]): string[] {
  const set = new Set<string>();
  for (const e of entries) for (const p of e.paths) set.add(p);
  return [...set].sort();
}

/**
 * The snapshot to restore FROM: the EARLIEST snapshot in the set, because that
 * tree predates the first decision being undone. A decision without a snapshot
 * cannot be path-reverted (snapshots are opt-in via TRIS_SNAPSHOT).
 */
export function baseSnapshot(entries: LedgerEntry[]): string | null {
  for (const e of entries) if (e.snapshot) return e.snapshot;
  return null;
}

/**
 * Plan a path-scoped revert of one decision (or every decision from `fromSeq`).
 *
 * `dirtyPaths` is the caller's `git diff --name-only <ref>`: a path that
 * differs between the snapshot and now has been touched since, and reverting
 * it would discard that work.
 */
/** The decisions a revert would undo, or a reason there are none. */
function selectTargets(
  entries: LedgerEntry[],
  seq: number | undefined,
  fromSeqValue: number | undefined,
): LedgerEntry[] | string {
  const targets =
    seq !== undefined
      ? entries.filter((e) => e.seq === seq)
      : fromSeq(entries, fromSeqValue ?? 1);
  if (targets.length === 0) {
    return `no ledger entry matches ${seq !== undefined ? `#${seq}` : `#${fromSeqValue}+`}`;
  }
  const live = targets.filter((e) => inForce(entries, e.seq));
  if (live.length === 0) return "already reverted (a later rollback covers it)";
  return live;
}

export function planPathRevert(input: {
  entries: LedgerEntry[];
  seq?: number;
  fromSeq?: number;
  dirtyPaths: string[];
}): RevertDecision {
  const selected = selectTargets(input.entries, input.seq, input.fromSeq);
  if (typeof selected === "string") return { ok: false, reason: selected };

  const ref = baseSnapshot(selected);
  if (!ref) {
    return {
      ok: false,
      reason:
        "no snapshot recorded for these decisions — snapshots are opt-in (TRIS_SNAPSHOT=1); review the diff and revert by hand",
    };
  }
  const paths = touchedPaths(selected);
  if (paths.length === 0) {
    return { ok: false, reason: "the decision recorded no paths — nothing to restore" };
  }
  const dirty = paths.filter((p) => input.dirtyPaths.includes(p));
  if (dirty.length > 0) {
    return {
      ok: false,
      reason: `changed since the snapshot: ${dirty.join(", ")} — revert by hand, or confirm with the operator first`,
    };
  }
  return {
    ok: true,
    plan: {
      ref,
      paths,
      argv: ["checkout", ref, "--", ...paths],
      seqs: selected.map((e) => e.seq).sort((a, b) => a - b),
    },
  };
}

/** Plan a whole-turn restore (only when the operator explicitly asked for it). */
export function planTurnRevert(input: {
  entries: LedgerEntry[];
  fromSeq: number;
}): RevertDecision {
  const targets = fromSeq(input.entries, input.fromSeq);
  if (targets.length === 0)
    return { ok: false, reason: `no decisions at or after #${input.fromSeq}` };
  const ref = baseSnapshot(targets);
  if (!ref) return { ok: false, reason: "no snapshot for that range" };
  return {
    ok: true,
    plan: {
      ref,
      paths: ["."],
      argv: ["checkout", ref, "--", "."],
      seqs: targets.map((e) => e.seq).sort((a, b) => a - b),
    },
  };
}

/** The dialog body for a proposed revert (bounded: the operator reads it fast). */
export function describePlan(plan: RevertPlan, maxPaths = 5): string {
  const shown = plan.paths.slice(0, maxPaths).join(", ");
  const more =
    plan.paths.length > maxPaths
      ? ` (+${plan.paths.length - maxPaths} more)`
      : "";
  return [
    `Revert decision${plan.seqs.length > 1 ? "s" : ""} #${plan.seqs.join(", #")}`,
    `  snapshot: ${plan.ref}`,
    `  paths:    ${shown}${more}`,
    "  this discards the files' current contents and restores them from the snapshot.",
  ].join("\n");
}
