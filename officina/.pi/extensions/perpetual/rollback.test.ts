import { describe, expect, it } from "vitest";
import type { LedgerEntry } from "./ledger.ts";
import {
  baseSnapshot,
  describePlan,
  planPathRevert,
  planTurnRevert,
  touchedPaths,
} from "./rollback.ts";

function entry(over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    v: 1,
    seq: 1,
    ts: "2026-12-02T09:00:00.000Z",
    lap: 1,
    turn: 2,
    snapshot: "refs/trismegistus/turns/s/2",
    kind: "write",
    summary: "edited the kv cache",
    paths: ["engine/kv-cache.cpp"],
    reversible: true,
    because: "needed for the window",
    operator: "unasked",
    ...over,
  };
}

describe("touchedPaths / baseSnapshot", () => {
  it("deduplicates and sorts paths", () => {
    const entries = [
      entry({ seq: 1, paths: ["b.ts", "a.ts"] }),
      entry({ seq: 2, paths: ["a.ts"] }),
    ];
    expect(touchedPaths(entries)).toEqual(["a.ts", "b.ts"]);
  });

  it("uses the EARLIEST snapshot in the set (pre-first-decision state)", () => {
    const entries = [
      entry({ seq: 1, snapshot: "refs/early" }),
      entry({ seq: 2, snapshot: "refs/later" }),
    ];
    expect(baseSnapshot(entries)).toBe("refs/early");
    expect(baseSnapshot([entry({ snapshot: undefined })])).toBeNull();
  });
});

describe("planPathRevert", () => {
  const entries = [
    entry({ seq: 1, paths: ["a.ts"] }),
    entry({ seq: 2, paths: ["b.ts"] }),
    entry({ seq: 3, paths: ["c.ts"] }),
  ];

  it("plans a single-decision revert with a git argv", () => {
    const r = planPathRevert({ entries, seq: 2, dirtyPaths: [] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.paths).toEqual(["b.ts"]);
    expect(r.plan.argv).toEqual([
      "checkout",
      "refs/trismegistus/turns/s/2",
      "--",
      "b.ts",
    ]);
    expect(r.plan.seqs).toEqual([2]);
  });

  it("plans 'everything from N' as one set", () => {
    const r = planPathRevert({ entries, fromSeq: 2, dirtyPaths: [] });
    if (!r.ok) throw new Error(r.reason);
    expect(r.plan.paths).toEqual(["b.ts", "c.ts"]);
    expect(r.plan.seqs).toEqual([2, 3]);
  });

  it("I6: refuses when a path changed since the snapshot", () => {
    const r = planPathRevert({ entries, seq: 2, dirtyPaths: ["b.ts"] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/changed since the snapshot: b\.ts/);
  });

  it("refuses an unknown seq, a reverted decision, and a snapshot-less decision", () => {
    const unknown = planPathRevert({ entries, seq: 99, dirtyPaths: [] });
    expect(unknown.ok).toBe(false);

    const reverted = [
      ...entries,
      entry({ seq: 4, kind: "rollback", paths: [], refsSeq: 2 }),
    ];
    const already = planPathRevert({
      entries: reverted,
      seq: 2,
      dirtyPaths: [],
    });
    expect(already.ok).toBe(false);
    if (already.ok) return;
    expect(already.reason).toMatch(/already reverted/);

    const noSnap = planPathRevert({
      entries: [entry({ seq: 1, snapshot: undefined })],
      seq: 1,
      dirtyPaths: [],
    });
    expect(noSnap.ok).toBe(false);
    if (noSnap.ok) return;
    expect(noSnap.reason).toMatch(/TRIS_SNAPSHOT/);
  });

  it("refuses a decision that recorded no paths", () => {
    const r = planPathRevert({
      entries: [entry({ paths: [] })],
      seq: 1,
      dirtyPaths: [],
    });
    expect(r.ok).toBe(false);
  });
});

describe("planTurnRevert", () => {
  it("restores the whole worktree from the earliest snapshot in range", () => {
    const entries = [
      entry({ seq: 1, snapshot: "refs/a" }),
      entry({ seq: 5, snapshot: "refs/b" }),
    ];
    const r = planTurnRevert({ entries, fromSeq: 1 });
    if (!r.ok) throw new Error(r.reason);
    expect(r.plan.ref).toBe("refs/a");
    expect(r.plan.argv).toEqual(["checkout", "refs/a", "--", "."]);
  });

  it("refuses an empty range", () => {
    expect(
      planTurnRevert({ entries: [entry({ seq: 1 })], fromSeq: 9 }).ok,
    ).toBe(false);
  });
});

describe("describePlan", () => {
  it("bounds the dialog body and counts what it hides", () => {
    const text = describePlan({
      ref: "refs/x",
      paths: ["a", "b", "c", "d", "e", "f", "g"],
      argv: [],
      seqs: [1, 2],
    });
    expect(text).toContain("decisions #1, #2");
    expect(text).toContain("(+2 more)");
    expect(text.split("\n").length).toBeLessThanOrEqual(5);
  });
});
