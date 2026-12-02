import { describe, expect, it } from "vitest";
import {
  continuationPrompt,
  decide,
  freshState,
  looksContradictory,
  matchDecisions,
  needsQuestion,
  onQuestionTimeout,
  overBudget,
  parseMarker,
  parseRollbackRequest,
  type DecideInput,
} from "./rules.ts";

const base = (over: Partial<DecideInput> = {}): DecideInput => ({
  mode: "perpetual",
  aborted: false,
  userPaused: false,
  queued: false,
  compacting: false,
  assistantText: "did one thing",
  state: freshState(1_000),
  now: 2_000,
  maxMinutes: 0,
  noProgressRounds: 3,
  signature: "a",
  woStatus: "running",
  digest: "objective: x\nI1: no writes outside scope",
  ...over,
});

describe("parseMarker", () => {
  it("reads the three terminal markers on the FINAL line only", () => {
    expect(parseMarker("work\nPERPETUAL: DONE")).toEqual({ kind: "done" });
    expect(parseMarker("work\nPERPETUAL: BLOCKED: needs the key")).toEqual({
      kind: "blocked",
      reason: "needs the key",
    });
    expect(parseMarker("work\nPERPETUAL: YIELD")).toEqual({ kind: "yield" });
  });
  it("ignores an inline mention", () => {
    expect(parseMarker("I might say PERPETUAL: DONE later")).toEqual({
      kind: "none",
    });
  });
  it("rejects the GRIND grammar (separate modes, no cross-contamination)", () => {
    expect(parseMarker("GRIND: DONE")).toEqual({ kind: "none" });
  });
});

describe("decide", () => {
  it("continues on an ordinary lap and counts it", () => {
    const d = decide(base());
    expect(d.action).toBe("continue");
    if (d.action !== "continue") return;
    expect(d.next.rounds).toBe(1);
    expect(d.prompt).toContain("PERPETUAL lap 1");
    expect(d.prompt).toContain("I1: no writes outside scope");
  });

  it("I2: every operator-intent path stops, and each stop names itself", () => {
    const cases: Array<[Partial<DecideInput>, string]> = [
      [{ mode: "build" }, "mode-changed"],
      [{ aborted: true }, "aborted"],
      [{ userPaused: true }, "user-paused"],
      [{ queued: true }, "queued"],
      [{ compacting: true }, "compacting"],
      [{ woStatus: "paused" }, "wo-not-running"],
      [{ assistantText: "PERPETUAL: DONE" }, "done"],
      [{ assistantText: "PERPETUAL: BLOCKED: no access" }, "blocked"],
      [{ assistantText: "PERPETUAL: YIELD" }, "yield"],
    ];
    for (const [over, reason] of cases) {
      const d = decide(base(over));
      expect(d.action, reason).toBe("stop");
      if (d.action === "stop") expect(d.reason).toBe(reason);
    }
  });

  it("I11: DONE never finishes the run by itself (the operator accepts)", () => {
    const d = decide(base({ assistantText: "done\nPERPETUAL: DONE" }));
    if (d.action !== "stop") throw new Error("expected stop");
    expect(d.reason).toBe("done");
    expect(d.note).toMatch(/operator must accept/);
    expect(d.next).toBeNull();
  });

  it("I3: identical activity for N laps yields instead of spinning", () => {
    let state = freshState(1_000);
    // Lap 1 differs from the (absent) previous signature; laps 2-4 are the
    // identical run that trips the guard at NO_PROGRESS_ROUNDS = 3.
    for (let lap = 1; lap <= 3; lap++) {
      const d = decide(base({ state, now: 2_000 + lap, signature: "same" }));
      if (d.action !== "continue")
        throw new Error(`lap ${lap} should continue`);
      state = d.next;
    }
    const d = decide(base({ state, now: 3_000, signature: "same" }));
    expect(d.action).toBe("stop");
    if (d.action === "stop") {
      expect(d.reason).toBe("no-progress");
      expect(d.note).toMatch(/yielded instead of spinning/);
    }
  });

  it("a changed signature resets the flat counter", () => {
    let state = freshState(1_000);
    for (let lap = 0; lap < 5; lap++) {
      const d = decide(base({ state, now: 2_000 + lap, signature: `s${lap}` }));
      if (d.action !== "continue") throw new Error("progress must continue");
      state = d.next;
      expect(state.flatRounds).toBe(0);
    }
  });

  it("honours the budget, with 0 meaning unbounded", () => {
    expect(overBudget(freshState(0), 10 * 60_000, 0)).toBe(false);
    expect(overBudget(freshState(0), 10 * 60_000, 5)).toBe(true);
    const d = decide(
      base({ state: freshState(0), now: 9 * 60_000, maxMinutes: 5 }),
    );
    if (d.action !== "stop") throw new Error("expected budget stop");
    expect(d.reason).toBe("budget-minutes");
  });

  it("keeps the lap prompt bounded (Ralph: one item per loop)", () => {
    const prompt = continuationPrompt({
      round: 7,
      digest: "objective: x",
      openAssumptions: ["a1", "a2", "a3", "a4"],
      lastVerify: { failed: ["g1", "g2", "g3", "g4"] },
    });
    expect(prompt.split("\n").length).toBeLessThanOrEqual(5);
    expect(prompt).toContain("ONE item");
  });
});

describe("uncertainty policy", () => {
  it("always asks about irreversible propositions", () => {
    expect(needsQuestion("irreversible", "proceed-and-record")).toBe(true);
    expect(needsQuestion("irreversible", "ask-and-wait")).toBe(true);
  });
  it("reversible follows the work-order policy", () => {
    expect(needsQuestion("reversible", "proceed-and-record")).toBe(false);
    expect(needsQuestion("reversible", "ask-and-wait")).toBe(true);
  });
  it("I4: a timeout never authorises an irreversible act", () => {
    expect(onQuestionTimeout("irreversible")).toBe("pause");
    expect(onQuestionTimeout("reversible")).toBe("proceed-recorded");
  });
});

describe("contradiction detection", () => {
  it("recognises correction-shaped feedback", () => {
    expect(looksContradictory("no, keep the draft KV at f16")).toBe(true);
    expect(looksContradictory("actually use the other adapter")).toBe(true);
    expect(looksContradictory("next, add the tests")).toBe(false);
  });

  it("reads an explicit ROLLBACK directive (tier 1, zero inference)", () => {
    expect(parseRollbackRequest("ROLLBACK: 7")).toEqual({ seq: 7 });
    expect(parseRollbackRequest("please\nROLLBACK: draft kv")).toEqual({
      topic: "draft kv",
    });
    expect(parseRollbackRequest("nothing here")).toBeNull();
  });

  it("ranks decisions by topical overlap (tier 2)", () => {
    const decisions = [
      {
        seq: 3,
        summary: "draft KV quantised to q4_0",
        paths: ["engine/kv-cache.cpp"],
      },
      { seq: 5, summary: "added retry to the router", paths: ["router.ts"] },
    ];
    expect(matchDecisions("no, keep the draft KV at f16", decisions)).toEqual([
      3,
    ]);
    expect(matchDecisions("revert the router retry", decisions)).toEqual([5]);
    expect(matchDecisions("completely unrelated message", decisions)).toEqual(
      [],
    );
  });

  it("scores a named touched file highly", () => {
    const decisions = [
      { seq: 9, summary: "touched the engine", paths: ["engine/kv-cache.cpp"] },
    ];
    expect(matchDecisions("put kv-cache.cpp back", decisions)).toEqual([9]);
  });
});
