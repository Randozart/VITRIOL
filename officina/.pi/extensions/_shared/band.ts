// Below-composer strip registry — v2 "status model" (2026-12-12).
//
// HISTORY. v1 (2026-11-18) made the strip a contract: three tiers, one widget,
// deduped flushes. It fixed the "▸ next under route" bug but left three
// structural holes that the operator reported as *"status text flickering
// between itself and other status text"* (research note:
// .opencode/plans/2026-12-12-1407-composer-strip-rendering-model-research.md):
//
//   1. IDENTITY. Rows were ranked by position (tier, then a hardcoded id list),
//      so a row's slot was a function of how many *other* rows existed. Eight
//      state-tier producers competed for three rows, so any arrival displaced
//      an existing line. The TUI settled the row COUNT, never WHICH row.
//   2. OWNERSHIP. One id could be written by two extensions
//      (`overflow-route`: resilient-default + adaptive-router) with
//      last-writer-wins, so the route line alternated between two phrasings.
//   3. ATOMICITY. Producers published multi-step (clear tier A, then set tier
//      B), and each step is its own RPC message, so an intermediate assembly
//      could be rendered.
//
// v2 makes identity explicit:
//
//   Slot = { id, zone, priority, sticky, maxLines, ttlMs, urgent, lines }
//
//   zone "primary"    what the harness is doing (route, mode, plan, loop).
//   zone "telemetry"  live counters that accompany it (decode, verify, claims).
//   zone "advisory"   advice (the next step). NEVER renders while any
//                     primary/telemetry slot has content — advice is not status.
//   zone "context"    reserved (the ctx row is rendered by the TUI itself).
//
// ZONES ARE INDEPENDENT: a telemetry row appearing never moves a primary row.
// Within a zone the order is priority, then id — never arrival order.
//
// ONE OWNER PER ID: a publish from a different owner inside the lease window is
// rejected (and logged once), so two producers cannot alternate on one line.
//
// ATOMIC PUBLISH: `publishSlots` replaces a producer's whole contribution in
// ONE flush. Never clear-then-set.
//
// The payload carries a metadata first line (`\u0000band:v2:` + JSON) that the
// TUI consumes and strips; it never renders. The visible lines follow in the
// same order, so a TUI that does not know the prefix still renders them.
//
// globalThis-backed (2026-09-06 jiti isolation rule): pi loads every extension
// in its own jiti instance, so a module-level Map would give each producer a
// private registry and nobody would ever see anybody's rows.

export type BandZone = "primary" | "telemetry" | "advisory" | "context";

/** v1 tier names, kept so existing producers work through the shim. */
export type BandTier = "state" | "progress" | "suggestion";

/** Widget key the TUI consumes (layout.rs: `officina-band`). */
export const BAND_WIDGET_KEY = "officina-band";

/** Indicator-row budget (primary + telemetry; context rows are extra). */
export const BAND_MAX_ROWS = 3;

/** Metadata line prefix consumed (and never rendered) by the TUI. */
export const BAND_META_PREFIX = "\u0000band:v2:";

/** A slot published by one owner; empty `lines` clears it. */
export interface BandSlotInput {
  zone: BandZone;
  /** Lower renders first inside the zone. Defaults to 100. */
  priority?: number;
  /** Primary slots are never preempted by telemetry. */
  sticky?: boolean;
  /** Hard cap on lines this slot may occupy. Defaults to 1. */
  maxLines?: number;
  /** Expire when not renewed within this window. */
  ttlMs?: number;
  /** Closed list: engine-down, permission prompt, work-order paused. */
  urgent?: boolean;
  lines: string[] | string | null | undefined;
}

/** One stored slot. Exported so `assemble` can name its return type. */
export interface BandSlot {
  id: string;
  owner: string;
  zone: BandZone;
  priority: number;
  sticky: boolean;
  maxLines: number;
  ttlMs?: number;
  urgent: boolean;
  lines: string[];
  at: number;
}

interface BandUi {
  setWidget?: (
    key: string,
    lines: string[],
    options?: { placement?: string },
  ) => void;
}

interface BandState {
  slots: Map<string, BandSlot>;
  /** Last ui handle seen, so any producer can trigger a flush. */
  ui?: BandUi;
  /** Last flushed payload: identical flushes are skipped. */
  last?: string;
  /** (id, owner) pairs already warned about, so a rejection logs once. */
  rejected: Set<string>;
}

const state: BandState =
  (globalThis as unknown as { __officinaBand?: BandState }).__officinaBand ??
  ((globalThis as unknown as { __officinaBand?: BandState }).__officinaBand = {
    slots: new Map<string, BandSlot>(),
    rejected: new Set<string>(),
  });

const ZONE_ORDER: Record<BandZone, number> = {
  primary: 0,
  telemetry: 1,
  context: 2,
  advisory: 3,
};

const TIER_ZONE: Record<BandTier, BandZone> = {
  state: "primary",
  progress: "telemetry",
  suggestion: "advisory",
};

const DEFAULT_PRIORITY = 100;

/**
 * v1 scan order, preserved as *priority* for the shim so legacy producers keep
 * their relative placement (route first, then the mode indicators). New
 * producers declare `priority` and never appear in this table.
 */
const LEGACY_ORDER = [
  "overflow-route",
  "vitriol-decode",
  "plan-mode",
  "deep-research-mode",
  "phase-model",
];

/** Lease window: a different owner may take a slot only after this long. */
const OWNER_LEASE_MS = 10_000;

let clock: () => number = () => Date.now();

/** Test hook: replace the wall clock (deterministic TTL / lease tests). */
export function setBandClock(fn: () => number): void {
  clock = fn;
}

function nowMs(): number {
  return clock();
}

function priorityOf(id: string): number {
  const at = LEGACY_ORDER.indexOf(id);
  return at === -1 ? DEFAULT_PRIORITY : at;
}

function normalize(lines: string[] | string | null | undefined): string[] {
  if (lines === null || lines === undefined) return [];
  const list = Array.isArray(lines) ? lines : [lines];
  return list.map((l) => (l ?? "").trimEnd()).filter((l) => l.trim() !== "");
}

function expired(slot: BandSlot, at: number): boolean {
  return slot.ttlMs !== undefined && at - slot.at > slot.ttlMs;
}

/** FNV-1a over the slot's identity-bearing content; the settle key. */
function hashOf(slot: BandSlot): string {
  const text = `${slot.zone}\u0000${slot.priority}\u0000${slot.lines.join("\n")}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function cmpSlots(a: BandSlot, b: BandSlot): number {
  const zone = ZONE_ORDER[a.zone] - ZONE_ORDER[b.zone];
  if (zone !== 0) return zone;
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Pure assembly (the rule that matters, exported for tests): primary and
 * telemetry share the indicator budget; advisory renders only when neither has
 * content; context rows are appended outside the budget.
 */
export function assemble(
  at: number = nowMs(),
  limit: number = BAND_MAX_ROWS,
): { visible: BandSlot[]; lines: string[] } {
  const live = [...state.slots.values()]
    .filter((slot) => !expired(slot, at))
    .sort(cmpSlots);
  const status = live.filter(
    (slot) => slot.zone === "primary" || slot.zone === "telemetry",
  );
  const chosen =
    status.length > 0
      ? status
      : live.filter((slot) => slot.zone === "advisory");
  const visible: BandSlot[] = [];
  let used = 0;
  for (const slot of chosen) {
    if (used >= limit) break;
    const take = slot.lines.slice(0, Math.min(slot.maxLines, limit - used));
    if (take.length === 0) continue;
    visible.push({ ...slot, lines: take });
    used += take.length;
  }
  for (const slot of live) {
    if (slot.zone !== "context") continue;
    const take = slot.lines.slice(0, slot.maxLines);
    if (take.length === 0) continue;
    visible.push({ ...slot, lines: take });
  }
  return { visible, lines: visible.flatMap((slot) => slot.lines) };
}

/** Metadata line + visible lines: the ONE payload a flush writes. */
function payloadOf(visible: BandSlot[]): string[] {
  // ONE metadata entry per visible LINE (not per slot): the TUI indexes the
  // metadata by line number, so a slot with maxLines > 1 repeats its entry.
  const meta: {
    s: string;
    z: BandZone;
    p: number;
    h: string;
    u: boolean;
  }[] = [];
  for (const slot of visible) {
    const entry = {
      s: slot.id,
      z: slot.zone,
      p: slot.priority,
      h: hashOf(slot),
      u: slot.urgent,
    };
    for (let i = 0; i < slot.lines.length; i += 1) meta.push(entry);
  }
  return [
    `${BAND_META_PREFIX}${JSON.stringify(meta)}`,
    ...visible.flatMap((slot) => slot.lines),
  ];
}

/** Apply one slot without flushing (the atomic path's building block). */
function apply(
  id: string,
  input: BandSlotInput,
  owner: string,
  at: number,
): boolean {
  const lines = normalize(input.lines);
  if (lines.length === 0) {
    state.slots.delete(id);
    return true;
  }
  const existing = state.slots.get(id);
  const foreign =
    existing !== undefined &&
    existing.owner !== owner &&
    !expired(existing, at) &&
    at - existing.at < OWNER_LEASE_MS;
  if (foreign) {
    const key = `${id}\u0000${owner}`;
    if (!state.rejected.has(key)) {
      state.rejected.add(key);
      console.error(
        `[band] slot "${id}" is owned by "${existing.owner}" — rejected publish from "${owner}"`,
      );
    }
    return false;
  }
  state.slots.set(id, {
    id,
    owner,
    zone: input.zone,
    priority: input.priority ?? priorityOf(id),
    sticky: input.sticky ?? false,
    maxLines: Math.max(1, input.maxLines ?? 1),
    ttlMs: input.ttlMs,
    urgent: input.urgent ?? false,
    lines,
    at,
  });
  return true;
}

/**
 * Publish (or replace) ONE slot. Returns false when another owner holds the id.
 * `lines` empty/null clears the slot.
 */
export function publishSlot(
  id: string,
  input: BandSlotInput,
  opts: { owner?: string; now?: number } = {},
): boolean {
  const at = opts.now ?? nowMs();
  const ok = apply(id, input, opts.owner ?? id, at);
  flushBand(at);
  return ok;
}

/**
 * Publish a producer's whole contribution in ONE flush (never clear-then-set).
 * Entries are applied in order; a rejected entry leaves the existing slot.
 */
export function publishSlots(
  entries: { id: string; slot: BandSlotInput; owner?: string }[],
  opts: { now?: number } = {},
): void {
  const at = opts.now ?? nowMs();
  for (const entry of entries) {
    apply(entry.id, entry.slot, entry.owner ?? entry.id, at);
  }
  flushBand(at);
}

/**
 * v1-compatible publish. Maps the tier to a zone and keeps the legacy scan
 * order as priority. Producers migrate to `publishSlot(s)`; this shim stays so
 * a revert of a migration does not need a registry change.
 *
 * Slots are keyed by PRODUCER ID: `setBandRow(id, tierA, null)` removes the slot
 * whatever tier it was last published as (clear-then-publish, never
 * publish-then-clear — 2026-11-19).
 */
export function setBandRow(
  id: string,
  tier: BandTier,
  lines: string[] | string | null | undefined,
): void {
  publishSlot(id, { zone: TIER_ZONE[tier], maxLines: 3, lines });
}

/** Remove a slot (the producing extension went quiet or was disabled). */
export function clearBandRow(id: string): void {
  if (!state.slots.delete(id)) return;
  flushBand();
}

/** Remember the ui handle so later producers can trigger a flush themselves. */
export function setBandUi(ui: BandUi | undefined): void {
  if (!ui) return;
  state.ui = ui;
}

/**
 * Request a flush (after a transient state change that does not alter slots).
 * Safe to call from any extension instance.
 */
export function requestBandUpdate(): void {
  flushBand();
}

/** The visible text lines (no metadata). Exported for tests and old callers. */
export function bandLines(limit: number = BAND_MAX_ROWS): string[] {
  return assemble(nowMs(), limit).lines;
}

/** The full payload a flush writes (metadata first). */
export function bandPayload(limit: number = BAND_MAX_ROWS): string[] {
  return payloadOf(assemble(nowMs(), limit).visible);
}

/** Write the assembled strip. No-op when the payload is unchanged. */
export function flushBand(at: number = nowMs()): void {
  for (const [id, slot] of state.slots) {
    if (expired(slot, at)) state.slots.delete(id);
  }
  const ui = state.ui;
  if (!ui?.setWidget) return;
  const { visible } = assemble(at);
  const payload = payloadOf(visible);
  const key = JSON.stringify(payload);
  if (key === state.last) return;
  state.last = key;
  // OFFICINA_BAND_DEBUG=1: print the strip and the slot→row map on every change
  // so a flicker report comes with evidence instead of "something else is in
  // that row" (2026-11-19). The strip is otherwise invisible: it lives only in
  // the TUI buffer.
  if (process.env.OFFICINA_BAND_DEBUG === "1") {
    const rows = visible
      .map((slot, i) => `r${i}=${slot.id}[${slot.zone}:${slot.priority}]`)
      .join(" ");
    console.error(`[band] ${key}  ${rows}`);
  }
  try {
    ui.setWidget(BAND_WIDGET_KEY, payload, { placement: "belowEditor" });
  } catch {
    // decoration contract: never break the workshop
  }
}

/**
 * Session reset: a new session inherits no slot, no lease and no cached
 * payload. Called from an always-loaded extension's `session_start` (2026-12-12
 * — v1 exported this but only tests called it, so a stale claims/sleep/perpetual
 * row could survive a session switch).
 */
export function resetBand(): void {
  state.slots.clear();
  state.rejected.clear();
  state.last = undefined;
}

/** Everything a test needs to inspect the registry. */
export function bandSnapshot(): {
  id: string;
  tier: BandTier;
  zone: BandZone;
  owner: string;
  priority: number;
  lines: string[];
}[] {
  return [...state.slots.values()].map((slot) => ({
    id: slot.id,
    tier: (Object.keys(TIER_ZONE) as BandTier[]).find(
      (tier) => TIER_ZONE[tier] === slot.zone,
    ) as BandTier,
    zone: slot.zone,
    owner: slot.owner,
    priority: slot.priority,
    lines: slot.lines,
  }));
}

/** Visible rows with their identity — the row-identity assertion surface. */
export function bandVisible(): {
  id: string;
  zone: BandZone;
  lines: string[];
}[] {
  return assemble(nowMs()).visible.map((slot) => ({
    id: slot.id,
    zone: slot.zone,
    lines: slot.lines,
  }));
}
