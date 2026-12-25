import { describe, expect, it } from "vitest";
import { engineMaxTokens } from "./config.ts";

// Regression (2026-11-17): pi's compaction summary runs on the engine alias and
// writes thousands of tokens. The alias was registered with
// fillModelDefaults' 4096 default, so a 134k-token conversation summarised into
// "generation hit the token cap and the summary is incomplete" — every local
// compaction failed. The engine alias must advertise a real output budget.
//
// 2026-12-25 (plan 1410 W3): the artificial 16,384 cap is removed too; the
// budget follows the context window and pi clamps it to the room left after
// the prompt (`clampMaxTokensToContext`), while the engine itself is unbounded
// (`n_predict = -1`).
describe("engineMaxTokens", () => {
  it("follows the context window", () => {
    expect(engineMaxTokens(262144)).toBe(262144);
    expect(engineMaxTokens(131072)).toBe(131072);
    expect(engineMaxTokens(32768)).toBe(32768);
  });

  it("keeps the historical floor for small contexts", () => {
    expect(engineMaxTokens(4096)).toBe(4096); // tiny context keeps the floor
    expect(engineMaxTokens(2048)).toBe(4096);
    expect(engineMaxTokens(1_000_000)).toBe(1_000_000); // no cap
  });

  it("survives an unknown context window", () => {
    // Alias registration can run before the window probe lands; a summary must
    // still have a usable budget rather than 0 or NaN.
    expect(engineMaxTokens(undefined)).toBe(4096);
    expect(engineMaxTokens(Number.NaN)).toBe(4096);
  });
});
