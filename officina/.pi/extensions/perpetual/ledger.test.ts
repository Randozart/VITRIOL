import { describe, expect, it } from "vitest";
import {
  appendEntry,
  bySeq,
  fromSeq,
  inForce,
  mutating,
  nextSeq,
  parseLedger,
  reversalEntry,
  serializeEntry,
  validateEntry,
  type LedgerEntry,
} from "./ledger.ts";

function entry(over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    v: 1,
    seq: 1,
    ts: "2026-12-02T09:00:00.000Z",
    lap: 1,
    turn: 2,
    kind: "choice",
    summary: "draft KV quantised to q4_0",
    paths: ["engine/kv-cache.cpp"],
    reversible: true,
    because: "window fit dominated",
    operator: "unasked",
    ...over,
  };
}

describe("ledger", () => {
  it("round-trips an entry through JSONL (I7: the audit line survives)", () => {
    const text = appendEntry("", entry());
    const { entries, errors } = parseLedger(text);
    expect(errors).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual(entry());
  });

  it("appends without losing the previous lines or the final newline", () => {
    let text = "";
    for (let seq = 1; seq <= 3; seq++) text = appendEntry(text, entry({ seq }));
    const { entries } = parseLedger(text);
    expect(entries.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n").filter(Boolean)).toHaveLength(3);
  });

  it("reports bad lines instead of dropping them", () => {
    const { entries, errors } = parseLedger(
      [
        '{"seq":1',
        JSON.stringify(entry({ seq: 2 })),
        JSON.stringify({ seq: 3 }),
      ].join("\n"),
    );
    expect(entries).toHaveLength(1);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/not JSON/);
    expect(errors[1]).toMatch(/summary/);
  });

  it("validates the fields that carry meaning", () => {
    expect(validateEntry({ ...entry(), kind: "nope" }, 1)).toMatch(
      /unknown kind/,
    );
    expect(validateEntry({ ...entry(), operator: "maybe" }, 1)).toMatch(
      /operator/,
    );
    expect(validateEntry({ ...entry(), paths: "x" }, 1)).toMatch(/paths/);
    expect(validateEntry({ ...entry(), seq: 0 }, 1)).toMatch(/seq/);
  });

  it("numbers sequentially and never reuses a number after a bad line", () => {
    expect(nextSeq([])).toBe(1);
    expect(nextSeq([entry({ seq: 4 }), entry({ seq: 9 })])).toBe(10);
  });

  it("selects the mutating universe and ranges", () => {
    const entries = [
      entry({ seq: 1, kind: "assumption", paths: [] }),
      entry({ seq: 2, kind: "write" }),
      entry({ seq: 3, kind: "choice" }),
      entry({ seq: 4, kind: "question", paths: [] }),
    ];
    expect(mutating(entries).map((e) => e.seq)).toEqual([2, 3]);
    expect(fromSeq(entries, 3).map((e) => e.seq)).toEqual([3, 4]);
    expect(bySeq(entries, 2)?.kind).toBe("write");
  });

  it("a reversal overturns exactly one entry, and only once", () => {
    const entries = [entry({ seq: 1 }), entry({ seq: 2 })];
    const rev = reversalEntry({
      entries,
      target: 1,
      now: new Date("2026-12-02T10:00:00.000Z"),
      lap: 9,
      turn: 40,
      summary: "reverted the KV quantisation",
    });
    expect(rev.seq).toBe(3);
    expect(rev.kind).toBe("rollback");
    expect(rev.refsSeq).toBe(1);

    const after = [...entries, rev];
    expect(inForce(after, 1)).toBe(false);
    expect(inForce(after, 2)).toBe(true);
  });

  it("serialises with the version stamped even if the entry lacks it", () => {
    const raw = JSON.parse(serializeEntry({ ...entry(), v: 0 }));
    expect(raw.v).toBe(1);
  });
});
