import { describe, it, expect } from "vitest";
import { buildContent, failureText } from "./index.ts";
import { childFailed, type SubCoderResult } from "./spawn.ts";

// D2 (2026-12-02): pi's headless mode exits 0 on a model error, so success
// cannot be inferred from the exit code. A failed child must read as failed,
// with the provider's message — never as a cheerful "(no report)".

function result(over: Partial<SubCoderResult> = {}): SubCoderResult {
  return {
    id: "1",
    label: "x",
    task: "t",
    exitCode: 0,
    report: "a finding",
    messages: [],
    stderr: "",
    usage: { input: 0, output: 0, cost: 0, turns: 0, contextTokens: 0 },
    ...over,
  };
}

describe("childFailed", () => {
  it("accepts a normal report", () => {
    expect(childFailed(result())).toBe(false);
  });
  it("rejects a non-zero exit", () => {
    expect(childFailed(result({ exitCode: 143 }))).toBe(true);
  });
  it("rejects a model error even though pi exits 0", () => {
    expect(childFailed(result({ report: "", stopReason: "error" }))).toBe(true);
  });
  it("rejects an empty report", () => {
    expect(childFailed(result({ report: "   " }))).toBe(true);
  });
});

describe("buildContent", () => {
  it("passes a single successful report through", () => {
    expect(buildContent([result()])).toBe("a finding");
  });

  it("surfaces the provider error for a swallowed model failure", () => {
    const out = buildContent([
      result({
        exitCode: 0,
        report: "",
        stopReason: "error",
        errorMessage: '401: {"message":"Wrong API Key"}',
      }),
    ]);
    expect(out).toContain("failed");
    expect(out).toContain("401");
    expect(out).not.toContain("(no report)");
  });

  it("counts failures honestly in parallel mode, naming each one", () => {
    const out = buildContent([
      result({ id: "1", label: "ok-child" }),
      result({
        id: "2",
        label: "dead-child",
        report: "",
        stopReason: "error",
        errorMessage: "boom",
      }),
    ]);
    expect(out).toContain("1/2 sub-coders succeeded — 1 FAILED");
    expect(out).toContain("### ok-child");
    expect(out).toContain("### dead-child [failed]");
    expect(out).toContain("boom");
  });

  it("says 2/2 only when both really delivered", () => {
    const out = buildContent([
      result({ id: "1", label: "a" }),
      result({ id: "2", label: "b", report: "second" }),
    ]);
    expect(out).toContain("2/2 sub-coders succeeded.");
  });
});

describe("failureText", () => {
  it("falls back to the stderr-free honest wording", () => {
    expect(failureText(result({ exitCode: 1 }))).toContain("failed");
    expect(failureText(result({ exitCode: 1 }))).toContain("a finding");
  });
});
