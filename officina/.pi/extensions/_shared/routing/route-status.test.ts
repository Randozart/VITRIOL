// Route-status tests (2026-12-12).
//
// The rule that matters: `overflow-route` has ONE owner and ONE composer, so
// two routing extensions reporting the same turn cannot alternate the row
// between two phrasings (one of the reported flicker mechanisms).

import { afterEach, describe, expect, it } from "vitest";
import {
  bandLines,
  bandSnapshot,
  bandVisible,
  resetBand,
  setBandUi,
} from "../band.ts";
import {
  clearRouteStatus,
  composeRoute,
  publishRoute,
  ROUTE_SLOT,
  setRouteStatus,
} from "./route-status.ts";

interface FakeUi {
  statuses: (string | undefined)[];
  widgets: number;
  setStatus?: (key: string, text: string | undefined) => void;
  setWidget?: (key: string, lines: string[]) => void;
}

function fakeUi(): FakeUi {
  const ui: FakeUi = {
    statuses: [],
    widgets: 0,
    setStatus(_key, text) {
      ui.statuses.push(text);
    },
    setWidget() {
      ui.widgets += 1;
    },
  };
  return ui;
}

afterEach(() => resetBand());

describe("composeRoute", () => {
  it("joins lane, mode and segments with the canonical separator", () => {
    expect(composeRoute({ lane: "lapis", mode: "local" })).toBe(
      "route lapis · local",
    );
    expect(
      composeRoute({
        lane: "cloud",
        mode: "deepseek",
        segments: ["q 1.2s", "", "12k tok", undefined, "failover"],
      }),
    ).toBe("route cloud · deepseek · q 1.2s · 12k tok · failover");
  });

  it("strips a leading separator so callers may pass either shape", () => {
    expect(composeRoute({ lane: "cloud", segments: [" · 3k tok"] })).toBe(
      "route cloud · 3k tok",
    );
  });

  it("omits an absent mode", () => {
    expect(composeRoute({ lane: "manual" })).toBe("route manual");
  });
});

describe("single owner", () => {
  it("two producers leave exactly ONE route row (I6)", () => {
    const ui = fakeUi();
    setBandUi(ui);
    // resilient-default's shape
    publishRoute(ui, { lane: "lapis", mode: "local", segments: ["profile-a"] });
    // adaptive-router's shape, same turn
    publishRoute(ui, {
      lane: "cloud",
      mode: "deepseek",
      segments: ["12k tok"],
    });
    const rows = bandVisible().filter((row) => row.id === ROUTE_SLOT);
    expect(rows).toHaveLength(1);
    expect(bandLines()).toEqual(["route cloud · deepseek · 12k tok"]);
    expect(bandSnapshot()[0].owner).toBe("routing");
  });

  it("publishes the footer status from the same place", () => {
    const ui = fakeUi();
    setRouteStatus(ui, "route manual — overflow paused");
    expect(ui.statuses).toEqual(["route manual — overflow paused"]);
    expect(bandLines()).toEqual(["route manual — overflow paused"]);
  });

  it("clears the slot and the footer status together", () => {
    const ui = fakeUi();
    setRouteStatus(ui, "route local");
    clearRouteStatus(ui);
    expect(bandLines()).toEqual([]);
    expect(ui.statuses[ui.statuses.length - 1]).toBeUndefined();
  });

  it("is one widget write per publish, never a clear-then-set", () => {
    const ui = fakeUi();
    setBandUi(ui);
    setRouteStatus(ui, "route local");
    const after = ui.widgets;
    setRouteStatus(ui, "route cloud");
    expect(ui.widgets).toBe(after + 1);
  });
});
