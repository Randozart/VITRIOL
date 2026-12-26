import { describe, expect, it } from "vitest";
import {
  configFromEnv,
  decideTier,
  localBusy,
  parseModelSpec,
  resolveTargetCloud,
  type DecideInput,
  type LoadSample,
  type OverflowConfig,
  type PeerPeer,
  type RouterState,
} from "./overflow.ts";

const cfg: OverflowConfig = {
  queueWaitMs: 1500,
  gpuLoadCutoff: 0.85,
  minDwell: 3,
  maxSwitches: 2,
  returnIdleMs: 60_000,
  returnTokenBudget: 16_000,
  cloudTokenBudget: 2_000_000,
  sensitiveLocal: true,
  failover: true,
};

const load = (over: Partial<LoadSample> = {}): LoadSample => ({
  processing: 0,
  deferred: 0,
  queueWaitMs: 0,
  stalled: false,
  gpuLoad: 0.1,
  ...over,
});

const state = (over: Partial<RouterState> = {}): RouterState => ({
  tier: "local",
  switches: 0,
  turnsOnTier: 1,
  cloudTokens: 0,
  ...over,
});

const input = (over: Partial<DecideInput> = {}): DecideInput => ({
  state: state(),
  load: load(),
  privacy: "safe",
  cloudFits: true,
  budgetLeft: true,
  localIdleForMs: 0,
  localDown: false,
  failoverActive: false,
  ...over,
});

describe("localBusy", () => {
  it("detects processing, queue, stall, and foreign GPU load", () => {
    expect(localBusy(load(), cfg)).toBe(false);
    expect(localBusy(load({ processing: 1 }), cfg)).toBe(true);
    expect(localBusy(load({ deferred: 1 }), cfg)).toBe(true);
    expect(localBusy(load({ queueWaitMs: 1500 }), cfg)).toBe(true);
    expect(localBusy(load({ stalled: true }), cfg)).toBe(true);
    expect(localBusy(load({ gpuLoad: 0.9 }), cfg)).toBe(true);
  });
});

describe("decideTier", () => {
  it("fails over to cloud when the local engine is DOWN", () => {
    const d = decideTier(input({ localDown: true }), cfg);
    expect(d.tier).toBe("cloud");
    expect(d.reason).toContain("emergency");
  });

  it("stays local when DOWN and no cloud candidate fits", () => {
    expect(
      decideTier(input({ localDown: true, cloudFits: false }), cfg).tier,
    ).toBe("local");
  });

  it("does not fall back to a dead local engine from cloud", () => {
    expect(
      decideTier(
        input({
          state: state({ tier: "cloud", switches: 1, turnsOnTier: 2 }),
          localDown: true,
          cloudFits: false,
        }),
        cfg,
      ).tier,
    ).toBe("cloud");
  });

  it("privacy is not traded for availability", () => {
    expect(
      decideTier(input({ localDown: true, privacy: "confidential" }), cfg).tier,
    ).toBe("local");
  });

  it("returns to local quickly after a failover recovery", () => {
    const d = decideTier(
      input({
        state: state({
          tier: "cloud",
          switches: 0,
          turnsOnTier: 1,
          cloudTokens: 999_999,
        }),
        failoverActive: true,
        localIdleForMs: 10_000,
        load: load(),
      }),
      cfg,
    );
    expect(d.tier).toBe("local");
    expect(d.reason).toContain("recovered");
  });

  it("keeps an idle local tier", () => {
    expect(decideTier(input(), cfg).tier).toBe("local");
  });

  it("test_adaptive_router_does_not_spill_when_local_slots_free", () => {
    // Any free local slot keeps the turn local even if a sibling is busy and
    // legacy busy signals (GPU load / contention) are present.
    expect(
      decideTier(input({ load: load({ processing: 1 }), freeSlots: 1 }), cfg),
    ).toMatchObject({ tier: "local" });
    expect(
      decideTier(
        input({
          load: load({ processing: 3, gpuLoad: 0.99 }),
          freeSlots: 1,
          localContended: true,
        }),
        cfg,
      ),
    ).toMatchObject({ tier: "local" });
    // All four slots busy -> spill is allowed again.
    expect(
      decideTier(input({ load: load({ processing: 4 }), freeSlots: 0 }), cfg),
    ).toMatchObject({ tier: "cloud" });
    // Stalled engine with stale free-slot count does not pretend to be free.
    expect(
      decideTier(input({ load: load({ stalled: true }), freeSlots: 2 }), cfg),
    ).toMatchObject({ tier: "cloud" });
  });

  it("spills to cloud when local is busy and budget allows", () => {
    const d = decideTier(input({ load: load({ processing: 1 }) }), cfg);
    expect(d.tier).toBe("cloud");
    expect(d.reason).toContain("spill");
  });

  it("stays local when cloud cannot fit or budget is gone", () => {
    expect(
      decideTier(
        input({ load: load({ processing: 1 }), cloudFits: false }),
        cfg,
      ).tier,
    ).toBe("local");
    expect(
      decideTier(
        input({ load: load({ processing: 1 }), budgetLeft: false }),
        cfg,
      ).tier,
    ).toBe("local");
  });

  it("privacy always returns/stays local", () => {
    expect(
      decideTier(
        input({
          state: state({ tier: "cloud", turnsOnTier: 9 }),
          privacy: "confidential",
        }),
        cfg,
      ).tier,
    ).toBe("local");
    expect(
      decideTier(
        input({ load: load({ processing: 1 }), privacy: "sensitive" }),
        cfg,
      ).tier,
    ).toBe("local");
  });

  it("cloud honours minimum dwell", () => {
    const d = decideTier(
      input({
        state: state({ tier: "cloud", switches: 1, turnsOnTier: 1 }),
        localIdleForMs: 120_000,
      }),
      cfg,
    );
    expect(d.tier).toBe("cloud");
    expect(d.reason).toContain("dwell");
  });

  it("returns to local only when idle and cloud delta is small", () => {
    const base = {
      state: state({
        tier: "cloud",
        switches: 1,
        turnsOnTier: 4,
        cloudTokens: 5000,
      }),
      localIdleForMs: 120_000,
    };
    expect(decideTier(input(base), cfg).tier).toBe("local");
    expect(
      decideTier(
        input({
          ...base,
          state: state({
            tier: "cloud",
            switches: 1,
            turnsOnTier: 4,
            cloudTokens: 50_000,
          }),
        }),
        cfg,
      ).tier,
    ).toBe("cloud");
  });

  it("never exceeds the switch cap when returning", () => {
    const d = decideTier(
      input({
        state: state({
          tier: "cloud",
          switches: 2,
          turnsOnTier: 9,
          cloudTokens: 1000,
        }),
        localIdleForMs: 120_000,
      }),
      cfg,
    );
    expect(d.tier).toBe("cloud");
    expect(d.reason).toContain("cap");
  });
});

describe("config + model spec", () => {
  it("parses env overrides with sane defaults", () => {
    const c = configFromEnv({
      OFFICINA_OVERFLOW_QUEUE_MS: "900",
      OFFICINA_OVERFLOW_MAX_SWITCHES: "1",
      OFFICINA_OVERFLOW_MIN_DWELL: "0",
    });
    expect(c.queueWaitMs).toBe(900);
    expect(c.maxSwitches).toBe(1);
    expect(c.minDwell).toBe(1);
    expect(configFromEnv({}).cloudTokenBudget).toBe(2_000_000);
    expect(configFromEnv({}).failover).toBe(true);
    expect(configFromEnv({ OFFICINA_OVERFLOW_FAILOVER: "0" }).failover).toBe(
      false,
    );
  });

  it("free-lane router knobs: promote off by default, free-only on by default", () => {
    expect(configFromEnv({}).complexityPromote).toBe(0);
    expect(configFromEnv({}).freeOnly).toBe(true);
    expect(
      configFromEnv({ OFFICINA_OVERFLOW_COMPLEXITY_PROMOTE: "0.65" })
        .complexityPromote,
    ).toBe(0.65);
    expect(configFromEnv({ OFFICINA_OVERFLOW_FREE_ONLY: "0" }).freeOnly).toBe(
      false,
    );
  });

  it("keeps slashes in the model id", () => {
    expect(parseModelSpec("caduceus/opencode-go/deepseek-v4-flash")).toEqual({
      provider: "caduceus",
      id: "opencode-go/deepseek-v4-flash",
    });
    expect(parseModelSpec("llamacpp/Lapis Occultus")).toEqual({
      provider: "llamacpp",
      id: "Lapis Occultus",
    });
    expect(parseModelSpec("nope")).toBeNull();
  });
});

// Free-lane auto router (2026-11-11): complexity promote arm. Default
// builds (threshold 0 / no complexity input) never see it — I1 parity.
describe("complexity promote", () => {
  const promoteCfg = (over: Partial<OverflowConfig> = {}): OverflowConfig => ({
    ...cfg,
    complexityPromote: 0.65,
    ...over,
  });

  it("is OFF by default — hard turn on idle local stays local (I1)", () => {
    const d = decideTier(input({ complexity: 0.95 }), cfg);
    expect(d.tier).toBe("local");
    expect(d.reason).toBe("local idle");
  });

  it("promotes a hard turn on an idle local to the free lane", () => {
    const d = decideTier(input({ complexity: 0.8 }), promoteCfg());
    expect(d.tier).toBe("cloud");
    expect(d.reason).toContain("complexity 0.80");
    expect(d.reason).toContain("free-lane uplift");
    expect(d.peerDemoted).toBeUndefined();
  });

  it("respects the threshold", () => {
    expect(decideTier(input({ complexity: 0.5 }), promoteCfg()).tier).toBe(
      "local",
    );
  });

  it("never fires without a complexity input (pre-classifier parity)", () => {
    expect(decideTier(input({}), promoteCfg()).tier).toBe("local");
  });

  it("busy local uses the contention path, not promote", () => {
    const d = decideTier(
      input({ complexity: 0.9, load: load({ processing: 1 }) }),
      promoteCfg(),
    );
    expect(d.tier).toBe("cloud");
    expect(d.reason).toBe("local busy — spill to cloud");
  });

  it("stays local when no free candidate fits or budget is gone", () => {
    expect(
      decideTier(input({ complexity: 0.9, cloudFits: false }), promoteCfg())
        .tier,
    ).toBe("local");
    expect(
      decideTier(input({ complexity: 0.9, budgetLeft: false }), promoteCfg())
        .tier,
    ).toBe("local");
  });

  it("respects the switch cap (voluntary churn, unlike peer demotions)", () => {
    const d = decideTier(
      input({ complexity: 0.9, state: state({ switches: 2 }) }),
      promoteCfg(),
    );
    expect(d.tier).toBe("local");
    // Cap-exhausted + idle falls through to the plain local-idle answer;
    // the point is that promote does NOT fire past the cap.
    expect(d.reason).toBe("local idle");
  });

  it("privacy beats promote (confidential never leaves local)", () => {
    const d = decideTier(
      input({ complexity: 0.9, privacy: "confidential" }),
      promoteCfg(),
    );
    expect(d.tier).toBe("local");
    expect(d.reason).toContain("confidential");
  });

  it("peer demotion wins the reason when both arms fire", () => {
    const peers: PeerPeer[] = [
      {
        ts: 1,
        tuiPid: 1,
        sessionId: "old",
        tier: "local",
        model: "m",
        ctxTokens: 10,
      },
    ];
    const d = decideTier(
      input({
        complexity: 0.9,
        self: { ts: 2, tuiPid: 2, ctxTokens: 10, role: "main" },
        peers,
        freeSlots: 0,
      }),
      promoteCfg(),
    );
    expect(d.tier).toBe("cloud");
    expect(d.peerDemoted).toBe(true);
    expect(d.reason).not.toContain("free-lane uplift");
  });
});

// The DeepSeek→Qwen bug (2026-11-16): an explicit /model pick was accepted but
// the next turn rotated to another candidate, because the manual latch only
// paused TIER changes, not lane rotation inside the cloud tier.
describe("resolveTargetCloud", () => {
  const small = { provider: "caduceus", id: "caduceus/small" };
  const big = { provider: "caduceus", id: "caduceus/big" };

  it("pins the operator's lane when the pick is manual", () => {
    expect(
      resolveTargetCloud({
        tier: "cloud",
        manual: true,
        activeCloud: big,
        candidate: small,
      }),
    ).toEqual(big);
  });

  it("follows the router's candidate when routing is automatic", () => {
    expect(
      resolveTargetCloud({
        tier: "cloud",
        manual: false,
        activeCloud: big,
        candidate: small,
      }),
    ).toEqual(small);
  });

  it("never returns a cloud lane for the local tier", () => {
    expect(
      resolveTargetCloud({
        tier: "local",
        manual: true,
        activeCloud: big,
        candidate: small,
      }),
    ).toBeUndefined();
  });

  it("falls back to the candidate when nothing is pinned yet", () => {
    expect(
      resolveTargetCloud({
        tier: "cloud",
        manual: true,
        activeCloud: undefined,
        candidate: small,
      }),
    ).toEqual(small);
  });
});

// ── Slot contention (2026-11-20) ─────────────────────────────────────────
// The single-slot engine: a second session can hold the only slot while the
// 700 ms /slots snapshot still says idle. These pin the contention signal the
// fresh probe feeds into the decision.
describe("slot contention", () => {
  /** I1: absent contention input ⇒ decisions identical to pre-change code. */
  it("contention_parity_matrix", () => {
    const loads = [
      load(),
      load({ processing: 1 }),
      load({ deferred: 2 }),
      load({ queueWaitMs: 2000 }),
      load({ stalled: true }),
      load({ gpuLoad: 0.95 }),
    ];
    const tiers = ["local", "cloud"] as const;
    const cloudFits = [true, false];
    const budget = [true, false];
    for (const l of loads) {
      for (const tier of tiers) {
        for (const fits of cloudFits) {
          for (const budgetLeft of budget) {
            const base = input({
              state: state({ tier, switches: 0 }),
              load: l,
              cloudFits: fits,
              budgetLeft,
            });
            const withUndef = { ...base, localContended: undefined };
            const withoutKey: DecideInput = { ...base };
            expect(decideTier(withUndef, cfg)).toEqual(
              decideTier(withoutKey, cfg),
            );
            // And an explicit false must equal absent.
            expect(decideTier({ ...base, localContended: false }, cfg)).toEqual(
              decideTier(withoutKey, cfg),
            );
          }
        }
      }
    }
  });

  /** I3: a contention demotion is arbitration — it must not charge the cap. */
  it("contention_demotes_without_switch_cap", () => {
    const d = decideTier(
      input({
        state: state({ tier: "local", switches: cfg.maxSwitches }),
        localContended: true,
      }),
      cfg,
    );
    expect(d.tier).toBe("cloud");
    expect(d.contentionDemoted).toBe(true);
    expect(d.reason).toContain("contended");
  });

  /** I4: contention with no cloud capacity still runs locally. */
  it("contention_without_cloud_stays_local", () => {
    const d = decideTier(
      input({ localContended: true, cloudFits: false }),
      cfg,
    );
    expect(d.tier).toBe("local");
    expect(d.contentionDemoted).toBeUndefined();
  });

  it("contention is ignored for a sensitive turn (privacy wins)", () => {
    const d = decideTier(
      input({ localContended: true, privacy: "confidential" }),
      cfg,
    );
    expect(d.tier).toBe("local");
  });

  it("contention on the cloud tier does not force a local return", () => {
    const d = decideTier(
      input({ state: state({ tier: "cloud" }), localContended: true }),
      cfg,
    );
    expect(d.tier).toBe("cloud");
  });
});
