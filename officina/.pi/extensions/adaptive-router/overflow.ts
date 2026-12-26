// Cache-aware overflow policy — pure. No I/O, no pi runtime.
//
// Local-first with cloud spillover. The local engine has one slot, so
// "contended" means processing/deferred/queue wait. Switching tiers is
// expensive (local KV prefill + provider prompt cache), so the policy uses
// hysteresis: minimum dwell, max switches, and a bounded cloud-token budget
// before returning to local.

import {
  decidePeerYield,
  type PeerDecision,
  type PeerView,
  type SelfView,
} from "./peer-policy.ts";

export type Tier = "local" | "cloud";
export type Privacy = "safe" | "sensitive" | "confidential";

export interface OverflowConfig {
  queueWaitMs: number;
  gpuLoadCutoff: number;
  minDwell: number;
  maxSwitches: number;
  returnIdleMs: number;
  returnTokenBudget: number;
  cloudTokenBudget: number;
  sensitiveLocal: boolean;
  /** Emergency cloud when the local engine is actually DOWN (not just busy). */
  failover: boolean;
  /**
   * Free-lane auto router (2026-11-11): when an IDLE local tier sees a turn
   * with complexity ≥ this threshold, promote the turn to the best free
   * cloud lane. 0 / undefined = off (single-session decisions stay
   * byte-identical — I1 parity). Env: OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE.
   */
  complexityPromote?: number;
  /**
   * Restrict EVERY cloud lane to verified-free models (zero-priced or
   * costless subscription owners; default true). Env:
   * OFFICINA_OVERFLOW_FREE_ONLY=0 re-allows explicitly configured paid lanes.
   */
  freeOnly?: boolean;
}

export function configFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OverflowConfig {
  const num = (key: string, dflt: number): number => {
    const n = Number(env[key]);
    return Number.isFinite(n) && n >= 0 ? n : dflt;
  };
  return {
    queueWaitMs: num("OFFICINA_OVERFLOW_QUEUE_MS", 1500),
    gpuLoadCutoff: num("OFFICINA_OVERFLOW_GPU_LOAD", 0.85),
    minDwell: Math.max(1, Math.floor(num("OFFICINA_OVERFLOW_MIN_DWELL", 3))),
    maxSwitches: Math.max(
      0,
      Math.floor(num("OFFICINA_OVERFLOW_MAX_SWITCHES", 2)),
    ),
    returnIdleMs: num("OFFICINA_OVERFLOW_RETURN_IDLE_MS", 60_000),
    returnTokenBudget: num("OFFICINA_OVERFLOW_RETURN_TOKENS", 16_000),
    cloudTokenBudget: num("OFFICINA_OVERFLOW_CLOUD_BUDGET", 2_000_000),
    sensitiveLocal: env.OFFICINA_OVERFLOW_SENSITIVE !== "0",
    failover: env.OFFICINA_OVERFLOW_FAILOVER !== "0",
    complexityPromote: num("OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE", 0),
    freeOnly: env.OFFICINA_OVERFLOW_FREE_ONLY !== "0",
  };
}

export interface LoadSample {
  processing: number;
  deferred: number;
  queueWaitMs: number;
  stalled: boolean;
  gpuLoad: number | null;
}

export interface RouterState {
  tier: Tier;
  switches: number;
  turnsOnTier: number;
  cloudTokens: number;
}

export interface DecideInput {
  state: RouterState;
  load: LoadSample;
  privacy: Privacy;
  cloudFits: boolean;
  budgetLeft: boolean;
  /** Milliseconds since the local engine was last seen busy; null if busy now. */
  localIdleForMs: number | null;
  /** Local engine is unreachable (after at least one poll). */
  localDown: boolean;
  /** Cloud tier was entered because the engine was down (not contention). */
  failoverActive: boolean;
  /**
   * Fresh observation that the single local slot is contended (2026-11-20,
   * lapis slot contention). Absent = pre-change behaviour exactly (I1): the
   * decision falls back to the stale `load` snapshot alone.
   */
  localContended?: boolean;
  // ── P3 multi-session slot arbitration (all optional: absent = pre-P3
  //    behaviour exactly, which keeps single-session decisions identical) ──
  /** This session's identity for seniority ranking. */
  self?: PeerSelf;
  /** Peer sessions from the routing registry (expired ones already pruned). */
  peers?: PeerPeer[];
  /** Engine slots not currently processing. */
  freeSlots?: number;
  /**
   * This turn's complexity score (0..1, from auto-route's classifier).
   * Absent = promote arm disabled (I1 parity with pre-promotion builds).
   */
  complexity?: number;
}

export type PeerSelf = import("./peer-policy.ts").SelfView;
export type PeerPeer = import("./peer-policy.ts").PeerView;
export interface Decision {
  tier: Tier;
  reason: string;
  /** True when this decision was a peer-arbitration demotion (the caller
   *  must not charge it against the cache-affinity switch cap). */
  peerDemoted?: boolean;
  /** True when this decision was a slot-contention demotion (arbitration,
   *  not cache-affinity churn — I3). */
  contentionDemoted?: boolean;
}

export function localBusy(load: LoadSample, cfg: OverflowConfig): boolean {
  return (
    load.processing > 0 ||
    load.deferred > 0 ||
    load.queueWaitMs >= cfg.queueWaitMs ||
    load.stalled ||
    (load.gpuLoad != null && load.gpuLoad >= cfg.gpuLoadCutoff)
  );
}

/**
 * Peer-arbitration view of the decision inputs, or null when the caller did
 * not supply peer context (single-session / pre-P3 behaviour).
 */
function peerDecision(input: DecideInput): PeerDecision | null {
  if (
    input.self === undefined ||
    input.peers === undefined ||
    input.freeSlots === undefined
  ) {
    return null;
  }
  const self: SelfView = input.self;
  const peers: PeerView[] = input.peers;
  return decidePeerYield({
    self,
    peers,
    freeSlots: input.freeSlots,
    privacy: input.privacy,
  });
}

/**
 * One turn-boundary decision. Pure and total; caller applies the tier.
 * Note: `state.switches` counts prior switches; a switch now is allowed while
 * `switches < maxSwitches`.
 */
export function decideTier(
  input: DecideInput,
  cfg: OverflowConfig = configFromEnv({}),
): Decision {
  const { state, load, privacy } = input;
  // Contention is a FRESH busy signal (2026-11-20): the 700 ms /slots
  // snapshot can say idle while a second session holds the only slot. It is
  // OR-ed into busy so every downstream arm behaves exactly as if the engine
  // were busy — but the demotion it causes is arbitration, not cache churn,
  // so the caller must not charge the switch cap (I3).
  // Multi-slot local-first gate (2026-12-26): when the caller reports at
  // least one free local slot (and the engine is not stalled), a busy sibling
  // must not spill this session to cloud. When freeSlots is absent (legacy
  // single-slot callers) behaviour is unchanged.
  const freeCapacity =
    typeof input.freeSlots === "number" && input.freeSlots > 0 && !load.stalled;
  const contended = freeCapacity ? false : input.localContended === true;
  const busy = freeCapacity ? false : localBusy(load, cfg) || contended;

  // Privacy beats utilization.
  if (cfg.sensitiveLocal && privacy !== "safe") {
    return state.tier === "local"
      ? { tier: "local", reason: `${privacy} — local only` }
      : { tier: "local", reason: `${privacy} — forced back local` };
  }

  // Emergency failover: local DOWN is different from local BUSY. Ignore the
  // switch cap and token budget here — availability wins. Sensitive turns
  // still stay local (privacy is not negotiable).
  if (cfg.failover && input.localDown) {
    if (!input.cloudFits) {
      return state.tier === "cloud"
        ? { tier: "cloud", reason: "local down — keep current cloud lane" }
        : { tier: "local", reason: "local down — no viable cloud candidate" };
    }
    return { tier: "cloud", reason: "local down — emergency cloud" };
  }

  // Engine recovered while in failover: return to local as soon as it is
  // idle, without waiting out the cache-affinity dwell (local is preferred).
  if (state.tier === "cloud" && input.failoverActive && !busy) {
    if (input.localIdleForMs != null && input.localIdleForMs >= 5_000) {
      return { tier: "local", reason: "engine recovered — back to local" };
    }
  }

  // P3 slot arbitration: when every engine slot is committed, the junior
  // session yields so the senior one keeps the stone. Absent inputs (peers
  // not supplied) preserve the pre-P3 behaviour exactly, and a peer
  // demotion never charges the cache-affinity switch cap.
  const peerYield = peerDecision(input);
  if (peerYield?.demote && input.cloudFits && input.budgetLeft) {
    return { tier: "cloud", reason: peerYield.reason, peerDemoted: true };
  }

  // Free-lane auto router: a hard turn on an idle local promotes to the
  // best free cloud lane (quality uplift, not contention relief). Fires
  // only with the threshold configured (> 0) AND a complexity input —
  // default builds never see this arm (I1). It is a voluntary tier change,
  // so unlike peer demotions it DOES charge the switch cap (which now
  // resets on local return / idle decay instead of stranding sessions).
  const promoteAt = cfg.complexityPromote ?? 0;
  if (
    promoteAt > 0 &&
    input.complexity != null &&
    input.complexity >= promoteAt &&
    state.tier === "local" &&
    !busy &&
    input.cloudFits &&
    input.budgetLeft &&
    state.switches < cfg.maxSwitches
  ) {
    return {
      tier: "cloud",
      reason: `complexity ${input.complexity.toFixed(2)} ≥ ${promoteAt.toFixed(2)} — free-lane uplift`,
    };
  }

  const canSwitch = state.switches < cfg.maxSwitches;

  if (state.tier === "local") {
    if (!busy) return { tier: "local", reason: "local idle" };
    if (input.cloudFits && input.budgetLeft && (canSwitch || contended)) {
      // A contention demotion is arbitration — the slot belongs to another
      // live session, so it must not be charged against the cache-affinity
      // cap (I3), exactly like a peer demotion.
      return {
        tier: "cloud",
        reason: contended
          ? "local slot contended — spill to cloud"
          : "local busy — spill to cloud",
        ...(contended ? { contentionDemoted: true } : {}),
      };
    }
    // Same tier as before the 2026-11-11 hardening; the reason now names
    // WHICH gate blocked the spill (the old string blamed the cloud when
    // the cache-affinity cap was the actual blocker).
    const reason = !input.cloudFits
      ? "local busy — stay (no cloud candidate)"
      : !input.budgetLeft
        ? "local busy — stay (cloud budget exhausted)"
        : `local busy — stay (switch cap ${state.switches}/${cfg.maxSwitches})`;
    return { tier: "local", reason };
  }

  // Cloud tier.
  if (!input.cloudFits)
    return { tier: "local", reason: "cloud context too small" };
  if (!input.budgetLeft)
    return { tier: "local", reason: "cloud token budget exhausted" };
  if (!canSwitch)
    return { tier: "cloud", reason: "switch cap reached — stay cloud" };
  if (state.turnsOnTier < cfg.minDwell) {
    return { tier: "cloud", reason: `min dwell ${cfg.minDwell} — stay cloud` };
  }
  if (busy) return { tier: "cloud", reason: "local busy — stay cloud" };
  if (
    input.localIdleForMs != null &&
    input.localIdleForMs >= cfg.returnIdleMs &&
    state.cloudTokens <= cfg.returnTokenBudget
  ) {
    return { tier: "local", reason: "local idle + small cloud delta — return" };
  }
  return { tier: "cloud", reason: "stay cloud (cache affinity)" };
}

/** Parse `provider/model/id` into its registry pair. Provider is the first
 *  segment; the remainder is the exact model id (ids may contain slashes). */
export function parseModelSpec(
  spec: string,
): { provider: string; id: string } | null {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return null;
  return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

/** Minimal shape a lane needs for the pin rule (kept structural). */
export interface LaneRef {
  provider: string;
  id: string;
}

/** Generic so callers keep their full model type through the helper. */
type LaneOf<T extends LaneRef> = T;

/**
 * Which cloud lane a turn runs on (2026-11-16).
 *
 * A manual pick pins the LANE, not only the tier: the tier-collapse guard left
 * cloud->cloud rotation armed, so an explicit /model choice was swapped for
 * another candidate on the next turn ("I select DeepSeek and it routes to
 * something like Qwen").
 */
export function resolveTargetCloud<T extends LaneRef>(input: {
  tier: string;
  manual: boolean;
  activeCloud: LaneOf<T> | undefined;
  candidate: LaneOf<T> | undefined;
}): LaneOf<T> | undefined {
  if (input.tier !== "cloud") return undefined;
  if (input.manual && input.activeCloud) return input.activeCloud;
  return input.candidate;
}

/**
 * Should the router adopt the currently selected model as a pinned cloud lane?
 *
 * `session_start` resets the router to `tier: "local", manual: false`, but pi
 * restores the operator's model. Without adoption the first contention,
 * failover or peer-demotion event switches a resumed cloud session to local —
 * the "it randomly switches to local" report (2026-11-18).
 *
 * Yes when: the selected model is one of the known cloud candidates, the router
 * is not already latched on a cloud lane, and it is not already tracking one.
 */
export function shouldAdoptSelectedLane(input: {
  tier: "local" | "cloud";
  activeCloud?: { provider: string; id: string } | undefined;
  model?: { provider: string; id: string } | undefined;
  candidates: readonly { provider: string; id: string }[];
  /**
   * "This model is the local engine." Required (2026-11-18) so the caller owns
   * the definition of local — the router has one (`isLocalModel`), and the
   * helper must not guess with a hardcoded provider list.
   */
  localLike: (model: { provider: string; id: string }) => boolean;
}): boolean {
  if (input.tier === "cloud" || input.activeCloud) return false;
  const model = input.model;
  if (!model) return false;
  if (
    input.candidates.some(
      (c) => c.provider === model.provider && c.id === model.id,
    )
  ) {
    return true;
  }
  // 2026-11-18: a resumed lane we do not ship as a candidate is STILL the
  // operator's choice. Candidate membership only ever described our own pool;
  // gating adoption on it left every non-pool cloud model unpinned, so the
  // first contention event demoted the session to local while the header still
  // showed the cloud model. Only the local engine and the virtual lanes
  // (officina/lapis, officina/nimbus — which route per request) are excluded.
  if (model.provider === "officina") return false;
  return !input.localLike(model);
}
