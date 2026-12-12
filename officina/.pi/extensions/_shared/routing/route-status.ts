// Route status — the ONE owner of the `overflow-route` slot (2026-12-12).
//
// Before this module, two extensions wrote the same slot with different
// phrasing: `resilient-default` ("route lapis · local · <profile>") and
// `adaptive-router` ("route <tier> · <model> · <tokens> · <failover>"). The
// registry is last-writer-wins per id, so the route line could alternate
// between two formats without either producer changing its own state — one of
// the "status text flickers between itself and other status text" mechanisms.
//
// The slot now has a single OWNER and a single COMPOSER. Producers pass facts;
// the composer decides the text, so the same facts always render the same line
// and a different producer cannot invent a second format.
//
// Plan: .opencode/plans/2026-12-12-1420-composer-strip-registry-v2-plan.md

import { publishSlot, setBandUi } from "../band.ts";

/** The registry slot id both routers publish (priority 0 inside `primary`). */
export const ROUTE_SLOT = "overflow-route";

/** Lease owner: one identity for every routing producer. */
const ROUTE_OWNER = "routing";

/** Facts a producer knows about the current route. */
export interface RouteFacts {
  /** Primary label: the lane ("lapis", "nimbus") or the tier. */
  lane: string;
  /** Where the turn is going: "local", "cloud", or a model's short id. */
  mode?: string;
  /** Extra segments in scan order; empty/falsy entries are skipped. */
  segments?: (string | null | undefined)[];
}

/**
 * Compose the canonical route line: `route <lane> · <mode> · <segment>...`.
 * One format, so two producers reporting the same route cannot make the row
 * alternate between phrasings.
 */
export function composeRoute(facts: RouteFacts): string {
  // `route <lane>` is one token pair; the separator only joins the rest.
  const parts: string[] = [`route ${facts.lane}`];
  if (facts.mode) parts.push(facts.mode);
  for (const segment of facts.segments ?? []) {
    const trimmed = (segment ?? "").trim().replace(/^·\s*/, "");
    if (trimmed) parts.push(trimmed);
  }
  return parts.join(" · ");
}

interface RouteUi {
  setStatus?: (key: string, text: string | undefined) => void;
}

/**
 * Publish the route row: the footer status (pi's own channel) and the strip
 * slot, both from here. Producers never call `setWidget`/`setStatus` for the
 * route themselves.
 */
export function setRouteStatus(ui: unknown, text: string): void {
  try {
    (ui as RouteUi | undefined)?.setStatus?.("overflow", text);
  } catch {
    // decoration contract
  }
  try {
    setBandUi(ui as never);
  } catch {
    // decoration contract
  }
  publishSlot(
    ROUTE_SLOT,
    { zone: "primary", priority: 0, sticky: true, maxLines: 1, lines: text },
    { owner: ROUTE_OWNER },
  );
}

/** Compose and publish in one step (the common case). */
export function publishRoute(ui: unknown, facts: RouteFacts): string {
  const text = composeRoute(facts);
  setRouteStatus(ui, text);
  return text;
}

/** Clear the route row (routing disabled / session reset). */
export function clearRouteStatus(ui: unknown): void {
  try {
    (ui as RouteUi | undefined)?.setStatus?.("overflow", undefined);
  } catch {
    // decoration contract
  }
  publishSlot(
    ROUTE_SLOT,
    { zone: "primary", lines: null },
    { owner: ROUTE_OWNER },
  );
}
