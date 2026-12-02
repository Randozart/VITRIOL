import { describe, expect, it } from "vitest";
import {
  canTransition,
  guardrailDigest,
  isRepoRelative,
  newWorkOrder,
  parseWorkOrder,
  serializeWorkOrder,
  workOrderId,
  type WorkOrder,
} from "./workorder.ts";

// A hand-written work order, exactly as an operator would produce it after the
// intake dialogue. If this stops parsing, the feature's contract format broke.
const FIXTURE = `---
wo: 1
id: wo-2026-12-02-perpetual-mode
objective: "Add a perpetual mode with work orders and rollback"
status: draft
created: 2026-12-02T08:40:00.000Z
scope:
  write_paths: ["officina/.pi/extensions/perpetual/**", "officina/tui/src/**"]
  read_paths: ["officina/**", ".opencode/plans/**"]
  forbidden: ["git push", "git commit --no-verify", "sudo", "rm -rf"]
done_criteria:
  - "cargo test green"
  - "operator reads the final diff"
guardrails:
  - id: I1
    statement: "mode != perpetual means zero extra sends"
    pinned_by: "perpetual/index.test.ts::parity"
  - id: I5
    statement: "no write outside scope.write_paths"
    pinned_by: "perpetual/scope.test.ts::gate"
budget:
  max_minutes: 0
  max_cloud_eur: 0
uncertainty:
  policy: proceed-and-record
  timeout_ms: 600000
  irreversible: fail-closed
rollback:
  policy: propose-and-confirm
  granularity: paths
---

## Intent
Prove the loop never stops by itself.

## Edge cases considered
Compaction, engine restarts, operator away for hours.
`;

describe("parseWorkOrder", () => {
  it("parses the hand-written fixture", () => {
    const r = parseWorkOrder(FIXTURE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.order.id).toBe("wo-2026-12-02-perpetual-mode");
    expect(r.order.status).toBe("draft");
    expect(r.order.scope.writePaths).toHaveLength(2);
    expect(r.order.scope.forbidden).toContain("git push");
    expect(r.order.guardrails.map((g) => g.id)).toEqual(["I1", "I5"]);
    expect(r.order.doneCriteria).toHaveLength(2);
    expect(r.order.uncertainty.irreversible).toBe("fail-closed");
    expect(r.order.body).toContain("## Intent");
    expect(r.warnings).toEqual([]);
  });

  it("round-trips through serialize", () => {
    const first = parseWorkOrder(FIXTURE);
    if (!first.ok) throw new Error("fixture must parse");
    const again = parseWorkOrder(serializeWorkOrder(first.order));
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.order).toEqual(first.order);
  });

  it("reports every problem at once, not the first", () => {
    const bad = FIXTURE.replace("status: draft", "status: running")
      .replace(
        'objective: "Add a perpetual mode with work orders and rollback"',
        'objective: ""',
      )
      .replace(
        '  write_paths: ["officina/.pi/extensions/perpetual/**", "officina/tui/src/**"]',
        "  write_paths: []",
      );
    const r = parseWorkOrder(bad);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" | ")).toMatch(/objective is required/);
    expect(r.errors.join(" | ")).toMatch(/write_paths/);
  });

  it("rejects an id that does not look like a work order id", () => {
    const r = parseWorkOrder(
      FIXTURE.replace("id: wo-2026-12-02-perpetual-mode", "id: nope"),
    );
    expect(r.ok).toBe(false);
  });

  it("rejects absolute or escaping scope paths", () => {
    for (const bad of ["/etc/passwd", "../outside", "C:\\\\win"]) {
      expect(isRepoRelative(bad)).toBe(false);
      const r = parseWorkOrder(
        FIXTURE.replace('"officina/tui/src/**"', JSON.stringify(bad)),
      );
      expect(r.ok).toBe(false);
    }
  });

  it("requires a named test for every guardrail", () => {
    const r = parseWorkOrder(
      FIXTURE.replace('    pinned_by: "perpetual/scope.test.ts::gate"\n', ""),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/pinned_by/);
  });

  it("warns (does not fail) when there are no guardrails", () => {
    const r = parseWorkOrder(
      FIXTURE.replace(/guardrails:\n(?: {2}[^\n]*\n)+/, "guardrails: []\n"),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warnings.join(" ")).toMatch(/no guardrails/);
  });

  it("rejects an unknown uncertainty policy", () => {
    const r = parseWorkOrder(
      FIXTURE.replace("policy: proceed-and-record", "policy: yolo"),
    );
    expect(r.ok).toBe(false);
  });

  it("never accepts irreversible anything but fail-closed", () => {
    const r = parseWorkOrder(
      FIXTURE.replace("irreversible: fail-closed", "irreversible: proceed"),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The field is not operator-configurable: the contract is fixed.
    expect(r.order.uncertainty.irreversible).toBe("fail-closed");
  });
});

describe("newWorkOrder / workOrderId", () => {
  it("mints a dated id and always starts as a draft", () => {
    const now = new Date("2026-12-02T09:00:00.000Z");
    const wo = newWorkOrder({ objective: "Add a  perpetual   mode!", now });
    expect(wo.id).toBe("wo-2026-12-02-add-a-perpetual-mode");
    expect(wo.status).toBe("draft");
    expect(wo.created).toBe(now.toISOString());
    expect(workOrderId(now, "!!!")).toBe("wo-2026-12-02-task");
  });

  it("defaults to unbounded budget and proceed-and-record", () => {
    const wo = newWorkOrder({
      objective: "x",
      now: new Date("2026-12-02T09:00:00.000Z"),
    });
    expect(wo.budget).toEqual({ maxMinutes: 0, maxCloudEur: 0 });
    expect(wo.uncertainty.policy).toBe("proceed-and-record");
  });
});

describe("canTransition (status authority)", () => {
  const wo = (status: WorkOrder["status"]): WorkOrder => ({
    ...newWorkOrder({ objective: "x" }),
    status,
  });

  it("only the operator may confirm a draft", () => {
    expect(canTransition("draft", "confirmed", "operator")).toBe(true);
    expect(canTransition("draft", "confirmed", "loop")).toBe(false);
    expect(wo("draft").status).toBe("draft");
  });

  it("the loop may start and pause, never finish", () => {
    expect(canTransition("confirmed", "running", "loop")).toBe(true);
    expect(canTransition("running", "paused", "loop")).toBe(true);
    expect(canTransition("paused", "running", "loop")).toBe(true);
    expect(canTransition("running", "done", "loop")).toBe(false);
    expect(canTransition("running", "abandoned", "loop")).toBe(false);
  });

  it("the operator may finish or abandon at any point after the draft", () => {
    for (const from of ["confirmed", "running", "paused"] as const) {
      expect(canTransition(from, "done", "operator")).toBe(true);
      expect(canTransition(from, "abandoned", "operator")).toBe(true);
    }
  });

  it("no path returns to draft, and self-transitions are rejected", () => {
    expect(canTransition("running", "draft", "operator")).toBe(false);
    expect(canTransition("running", "running", "operator")).toBe(false);
  });
});

describe("guardrailDigest", () => {
  it("stays within the prompt budget and names what it dropped", () => {
    const r = parseWorkOrder(FIXTURE);
    if (!r.ok) throw new Error("fixture must parse");
    const digest = guardrailDigest(r.order, 2);
    expect(digest.split("\n").length).toBeLessThanOrEqual(3);
    expect(digest).toContain("(+");
  });

  it("includes every guardrail when it fits", () => {
    const r = parseWorkOrder(FIXTURE);
    if (!r.ok) throw new Error("fixture must parse");
    const digest = guardrailDigest(r.order, 20);
    expect(digest).toContain("I1:");
    expect(digest).toContain("I5:");
    expect(digest).not.toContain("(+");
  });
});
