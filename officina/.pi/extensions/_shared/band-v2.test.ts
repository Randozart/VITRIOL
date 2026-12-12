// Band registry v2 tests (2026-12-12).
//
// The rule that matters: a slot has an IDENTITY (id + owner), and the visible
// row set is a function of the slots, never of arrival order. These tests pin
// the properties the plan named I3, I6, I7, I10, I11 plus the zone rules.

import { afterEach, describe, expect, it } from "vitest";
import {
  BAND_META_PREFIX,
  BAND_WIDGET_KEY,
  assemble,
  bandLines,
  bandPayload,
  bandSnapshot,
  bandVisible,
  clearBandRow,
  flushBand,
  publishSlot,
  publishSlots,
  resetBand,
  setBandClock,
  setBandRow,
  setBandUi,
} from "./band.ts";

interface FakeUi {
  calls: { key: string; lines: string[]; placement?: string }[];
  setWidget?: (
    key: string,
    lines: string[],
    options?: { placement?: string },
  ) => void;
}

function fakeUi(): FakeUi {
  const ui: FakeUi = {
    calls: [],
    setWidget(key, lines, options) {
      ui.calls.push({ key, lines, placement: options?.placement });
    },
  };
  return ui;
}

function visibleLines(ui: FakeUi): string[] {
  const last = ui.calls[ui.calls.length - 1];
  return last ? last.lines.slice(1) : [];
}

afterEach(() => {
  resetBand();
  setBandClock(() => Date.now());
});

describe("slot identity", () => {
  it("rejects a second owner for a live slot (I6)", () => {
    const ui = fakeUi();
    setBandUi(ui);
    expect(
      publishSlot(
        "overflow-route",
        { zone: "primary", lines: "route local" },
        {
          owner: "resilient-default",
          now: 1_000,
        },
      ),
    ).toBe(true);
    const rejected = publishSlot(
      "overflow-route",
      { zone: "primary", lines: "route cloud" },
      { owner: "adaptive-router", now: 1_500 },
    );
    expect(rejected).toBe(false);
    expect(bandLines()).toEqual(["route local"]);
    expect(bandSnapshot()[0].owner).toBe("resilient-default");
  });

  it("allows a takeover once the lease has expired", () => {
    const ui = fakeUi();
    setBandUi(ui);
    publishSlot(
      "overflow-route",
      { zone: "primary", lines: "route local" },
      {
        owner: "a",
        now: 1_000,
      },
    );
    const taken = publishSlot(
      "overflow-route",
      { zone: "primary", lines: "route cloud" },
      { owner: "b", now: 1_000 + 10_001 },
    );
    expect(taken).toBe(true);
    expect(bandLines()).toEqual(["route cloud"]);
  });

  it("a lower-priority slot appearing does not move an existing row (I3)", () => {
    const ui = fakeUi();
    setBandUi(ui);
    publishSlot(
      "overflow-route",
      { zone: "primary", priority: 0, lines: "route lapis" },
      { now: 1 },
    );
    const before = bandVisible().map((row) => row.id);
    publishSlot(
      "plan-mode",
      { zone: "primary", priority: 10, lines: "plan 1/3" },
      { now: 2 },
    );
    const after = bandVisible().map((row) => row.id);
    expect(after.slice(0, before.length)).toEqual(before);
  });
});

describe("atomic publish", () => {
  it("publishes a whole contribution in one widget write (I11)", () => {
    const ui = fakeUi();
    setBandUi(ui);
    const before = ui.calls.length;
    publishSlots([
      {
        id: "vitriol-decode",
        slot: { zone: "telemetry", lines: "engine down" },
      },
      { id: "overflow-route", slot: { zone: "primary", lines: "route local" } },
    ]);
    expect(ui.calls.length).toBe(before + 1);
    expect(visibleLines(ui)).toEqual(["route local", "engine down"]);
  });

  it("never renders an intermediate assembly when a tier flips", () => {
    const ui = fakeUi();
    setBandUi(ui);
    publishSlot("vitriol-decode", { zone: "progress" as never, lines: "x" });
    // A tier flip is ONE publish, so no frame can observe the gap.
    const before = ui.calls.length;
    publishSlot("vitriol-decode", { zone: "telemetry", lines: "engine down" });
    expect(ui.calls.length).toBe(before + 1);
    expect(visibleLines(ui)).toEqual(["engine down"]);
  });
});

describe("zones", () => {
  it("telemetry never displaces a primary row (I1/I3)", () => {
    const ui = fakeUi();
    setBandUi(ui);
    publishSlot("overflow-route", {
      zone: "primary",
      priority: 0,
      lines: "route",
    });
    publishSlot("plan-mode", { zone: "primary", priority: 10, lines: "plan" });
    const before = visibleLines(ui);
    publishSlot("vitriol-decode", { zone: "telemetry", lines: "42 tk/s" });
    expect(visibleLines(ui).slice(0, before.length)).toEqual(before);
  });

  it("advisory yields to telemetry (I2)", () => {
    const ui = fakeUi();
    setBandUi(ui);
    setBandRow("composer-next", "suggestion", "▸ next: run the gates");
    expect(bandLines()).toEqual(["▸ next: run the gates"]);
    publishSlot("vitriol-decode", { zone: "telemetry", lines: "42 tk/s" });
    expect(bandLines()).toEqual(["42 tk/s"]);
  });

  it("keeps the indicator budget at three rows (I10)", () => {
    publishSlot("a", { zone: "primary", priority: 1, lines: "a" });
    publishSlot("b", { zone: "primary", priority: 2, lines: "b" });
    publishSlot("c", { zone: "telemetry", priority: 3, lines: "c" });
    publishSlot("d", { zone: "telemetry", priority: 4, lines: "d" });
    expect(bandLines()).toEqual(["a", "b", "c"]);
  });

  it("enforces maxLines per slot", () => {
    publishSlot("route", {
      zone: "primary",
      maxLines: 1,
      lines: ["one", "two"],
    });
    expect(bandLines()).toEqual(["one"]);
  });

  it("orders within a zone by priority then id, never arrival", () => {
    publishSlot("z", { zone: "primary", priority: 5, lines: "z" });
    publishSlot("y", { zone: "primary", priority: 5, lines: "y" });
    publishSlot("x", { zone: "primary", priority: 1, lines: "x" });
    expect(bandLines()).toEqual(["x", "y", "z"]);
  });
});

describe("lifecycle", () => {
  it("expires a slot that stops renewing (I7)", () => {
    let now = 1_000;
    setBandClock(() => now);
    publishSlot("sleep", {
      zone: "telemetry",
      ttlMs: 1_000,
      lines: "consolidating",
    });
    expect(bandLines()).toEqual(["consolidating"]);
    now = 2_500;
    expect(bandLines()).toEqual([]);
  });

  it("resetBand clears slots, leases and the cached payload (I7)", () => {
    const ui = fakeUi();
    setBandUi(ui);
    publishSlot(
      "claims",
      { zone: "telemetry", lines: "claims x" },
      { owner: "a" },
    );
    resetBand();
    expect(bandSnapshot()).toEqual([]);
    expect(bandLines()).toEqual([]);
    // The lease went with the reset: a new owner may publish immediately.
    expect(
      publishSlot(
        "claims",
        { zone: "telemetry", lines: "claims y" },
        { owner: "b" },
      ),
    ).toBe(true);
  });
});

describe("payload", () => {
  it("carries metadata first and strips it from the visible rows", () => {
    const payload = bandPayload();
    expect(payload[0].startsWith(BAND_META_PREFIX)).toBe(true);
    publishSlot("overflow-route", {
      zone: "primary",
      priority: 0,
      lines: "route",
    });
    const withRow = bandPayload();
    expect(withRow[0].startsWith(BAND_META_PREFIX)).toBe(true);
    expect(withRow.slice(1)).toEqual(["route"]);
    const meta = JSON.parse(withRow[0].slice(BAND_META_PREFIX.length));
    expect(meta).toHaveLength(1);
    expect(meta[0].s).toBe("overflow-route");
    expect(meta[0].z).toBe("primary");
    expect(meta[0].h).toMatch(/^[0-9a-f]{8}$/);
  });

  it("hashes content so the TUI can settle on identity", () => {
    publishSlot("overflow-route", { zone: "primary", lines: "route a" });
    const a = bandPayload()[0];
    publishSlot("overflow-route", { zone: "primary", lines: "route b" });
    const b = bandPayload()[0];
    expect(a).not.toBe(b);
  });

  it("emits one metadata entry per visible LINE", () => {
    publishSlot("vitriol-decode", {
      zone: "telemetry",
      maxLines: 2,
      lines: ["line one", "line two"],
    });
    const payload = bandPayload();
    const meta = JSON.parse(payload[0].slice(BAND_META_PREFIX.length));
    expect(meta).toHaveLength(2);
    expect(meta.map((m: { s: string }) => m.s)).toEqual([
      "vitriol-decode",
      "vitriol-decode",
    ]);
    expect(payload.slice(1)).toEqual(["line one", "line two"]);
  });

  it("does not churn the widget when nothing changed", () => {
    const ui = fakeUi();
    setBandUi(ui);
    publishSlot("vitriol-decode", { zone: "telemetry", lines: "42 tk/s" });
    const after = ui.calls.length;
    flushBand();
    flushBand();
    expect(ui.calls.length).toBe(after);
  });
});

describe("v1 shim", () => {
  it("maps tiers to zones and keeps the legacy scan order", () => {
    setBandRow("plan-mode", "state", "plan 2/5");
    setBandRow("overflow-route", "state", "route local");
    setBandRow("vitriol-decode", "progress", "42 tk/s");
    expect(bandLines()).toEqual(["route local", "plan 2/5", "42 tk/s"]);
    expect(bandSnapshot().map((row) => row.zone)).toEqual([
      "primary",
      "primary",
      "telemetry",
    ]);
  });

  it("clears a slot whatever tier it was published as", () => {
    setBandRow("vitriol-decode", "progress", "42 tk/s");
    setBandRow("vitriol-decode", "state", null);
    expect(bandSnapshot()).toEqual([]);
  });

  it("writes ONE below-editor widget, never the producers' keys", () => {
    const ui = fakeUi();
    setBandUi(ui);
    setBandRow("overflow-route", "state", "route local");
    setBandRow("vitriol-decode", "progress", "42 tk/s");
    expect(ui.calls.every((call) => call.key === BAND_WIDGET_KEY)).toBe(true);
    expect(ui.calls[ui.calls.length - 1].placement).toBe("belowEditor");
  });

  it("clearBandRow removes the slot", () => {
    setBandRow("overflow-route", "state", "route local");
    clearBandRow("overflow-route");
    expect(bandLines()).toEqual([]);
  });

  it("survives a ui that throws", () => {
    setBandUi({
      setWidget: () => {
        throw new Error("widget exploded");
      },
    });
    expect(() => setBandRow("overflow-route", "state", "route")).not.toThrow();
  });

  it("assembles deterministically for the same inputs", () => {
    setBandRow("overflow-route", "state", "route");
    setBandRow("vitriol-decode", "progress", "42 tk/s");
    const first = assemble().lines;
    const second = assemble().lines;
    expect(first).toEqual(second);
  });
});
