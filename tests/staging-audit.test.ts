// Staging audit 2026-12-27: scoring/data-staging regressions found
// against the live Hookit feed (3,667 pools) and live board.
// Weights v2.1.0 unchanged; these pin evidence handling only.

import { describe, expect, test } from "bun:test";
import {
  EMPTY_HOOKS, HKT_DEPTH_FLAG, normalizeTwitter, reportedFee,
  safeStoredUrl, scorePool, type PoolInput,
} from "../shared/scoring";
import {
  DEFAULT_PREFS, classifyTimelinePoints, liquidityStability,
  seriesEvents, type SnapshotPoint,
} from "../shared/monitor";
import {
  buildPublishPayload, historyQuery, validateFeed,
} from "../scripts/refresh-lib";

const NOW = 1798370000;
const base: PoolInput = {
  name: "X", ticker: "X", description: "d",
  twitter: "@x", website: "https://x.example",
  marketCap: 5000, liquidity: 5000, volume24h: 1000, trades24h: 50,
  launchedAt: NOW - 200 * 3600, rail: "master", quoteAsset: "ETH",
  hookTaxBps: 100, change24h: 0, drawdown6h: 0,
  hooks: {
    ...EMPTY_HOOKS, antiSnipe: true, antiMev: true, maxTx: true,
  },
};

function point(
  bucket: number, liquidity: number, score = 13,
  coverage: SnapshotPoint["coverage"] = "complete",
  marketCap = 9_000_000,
): SnapshotPoint {
  return {
    address: "0x" + "a".repeat(40), hourBucket: bucket,
    capturedAt: bucket * 3600, name: "HKT", ticker: "HKT", creator: "",
    score, band: "lower", marketCap, liquidity,
    volume24h: 1_000_000, trades24h: 5000, effectiveFeeBps: 0,
    coverage, hooks: {}, evolve: false, gatedBuy: false,
    velocityFee: false,
  };
}

describe("liquidity guard: insufficient-coverage bridge", () => {
  test("one insufficient print cannot launder an inflated rise", () => {
    const points = [
      point(100, 300_000), point(101, 300_000),
      point(102, 2_000_000, 60, "insufficient"),
      point(103, 2_000_000, 2), point(104, 2_000_000, 2),
    ];
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.effectiveLiquidity).toBe(300_000);
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "verified", "unverified", "unverified", "unverified"]);
    const events = seriesEvents(points, DEFAULT_PREFS);
    expect(events.some((e) => e.kind === "unverified")).toBe(true);
    expect(events.some((e) => e.kind === "liquidity")).toBe(false);
  });

  test("a drop across the bridge is held, not silently verified", () => {
    const points = [
      point(100, 300_000),
      point(101, 100_000, 60, "insufficient"),
      point(102, 100_000, 25),
    ];
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.effectiveLiquidity).toBe(100_000);
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "unverified", "unverified"]);
  });

  test("missing liquidity on the bridge invents no move", () => {
    const points = [
      point(100, 300_000),
      point(101, 0, 60, "insufficient"),
      point(102, 310_000),
    ];
    expect(liquidityStability(points).unstable).toBe(false);
    expect(liquidityStability(points).effectiveLiquidity).toBe(310_000);
  });
});

describe("liquidity guard: decayed inflated exit leg", () => {
  test("2.02M unverified -> 1.32M fires no false collapse alert", () => {
    // Live HKT 2026-12-27 shape.
    const points = [
      point(100, 251_443, 13), point(101, 2_023_219, 2),
      point(106, 1_322_797, 7),
    ];
    const events = seriesEvents(points, {
      ...DEFAULT_PREFS, liquidityDropPct: 25,
    });
    expect(events.some((e) => e.kind === "liquidity")).toBe(false);
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "unverified", "unverified"]);
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.effectiveLiquidity).toBe(251_443);
  });

  test("a fall through the prior level still alerts as collapse", () => {
    const points = [
      point(100, 251_443, 13), point(101, 2_023_219, 2),
      point(102, 50_000, 70, "complete", 2_000_000),
    ];
    const events = seriesEvents(points, {
      ...DEFAULT_PREFS, liquidityDropPct: 25,
    });
    expect(events.some((e) => e.kind === "liquidity")).toBe(true);
  });
});

describe("scoring evidence handling (weights unchanged)", () => {
  test("bare handles and bare domains are links, not absent socials", () => {
    expect(normalizeTwitter("somehandle")).toBe("@somehandle");
    expect(normalizeTwitter("x.com/somehandle")).toBe("https://x.com/somehandle");
    expect(safeStoredUrl("example.com")).toBe("https://example.com/");
    expect(safeStoredUrl("t.me/foo")).toBe("https://t.me/foo");
    expect(safeStoredUrl("not a URL")).toBe("");
    expect(safeStoredUrl("singlelabel")).toBe("");
    const bare = scorePool(
      { ...base, twitter: "somehandle", website: "example.com" }, 1, NOW);
    const linked = scorePool(base, 1, NOW);
    expect(bare.score).toBe(linked.score);
    expect(bare.flags).not.toContain("No socials linked");
  });

  test("fees above the assumed 9% cap score as heavy, not unknown", () => {
    expect(reportedFee(990)).toBe(990);
    expect(reportedFee(150.5)).toBe(151);
    expect(reportedFee(10_001)).toBeNull();
    const heavy = scorePool({ ...base, hookTaxBps: 1500 }, 1, NOW);
    expect(heavy.coverage).toBe("complete");
    expect(heavy.effectiveFeeBps).toBe(1500);
    expect(heavy.flags).toContain("Heavy fee 15%");
  });

  test("floor-value credit requires the backed-floor module", () => {
    const stray = scorePool({ ...base, floorValue: 100_000 }, 1, NOW);
    expect(stray.score).toBe(scorePool(base, 1, NOW).score);
    const backed = scorePool({
      ...base, floorValue: 100_000,
      hooks: { ...base.hooks, backedFloor: true },
    }, 1, NOW);
    const backedNoValue = scorePool({
      ...base, hooks: { ...base.hooks, backedFloor: true },
    }, 1, NOW);
    expect(backed.score).toBe(backedNoValue.score - 2);
  });

  test("quote/rail casing cannot reclassify a pool", () => {
    const hkt = scorePool({ ...base, quoteAsset: "hkt" }, 1, NOW);
    expect(hkt.flags).toContain(HKT_DEPTH_FLAG);
    expect(hkt.factors.find((f) => f.label === "Quote asset")?.points).toBe(3);
    const classic = scorePool({
      ...base, rail: "Classic",
      hooks: { antiSnipe: true, antiMev: true, backedFloor: false, customHook: false },
    }, 1, NOW);
    expect(classic.unknowns).not.toContain("hook settings");
    expect(classic.flags).toContain("Legacy Classic launch");
  });

  test("future or millisecond launch time is unknown age", () => {
    for (const launchedAt of [NOW + 30 * 86400, NOW * 1000]) {
      const scored = scorePool({ ...base, launchedAt }, 1, NOW);
      expect(scored.unknowns).toContain("launch time");
      expect(scored.flags).not.toContain("Brand new launch");
    }
  });

  test("dynamic-fee range and multi-market scope are named in detail", () => {
    const dyn = scorePool({
      ...base, hookTaxBps: 900,
      hooks: { ...base.hooks, dynamicFees: true },
      modules: { dynamicFeeMinBps: 990, dynamicFeeMaxBps: 1000 },
    }, 1, NOW);
    expect(dyn.factors.find((f) => f.label === "Effective fee")?.detail)
      .toContain("9.90% to 10.00%");
    const multi = scorePool({ ...base, marketCount: 5 }, 1, NOW);
    expect(multi.factors.find((f) => f.label === "Liquidity depth")?.detail)
      .toContain("one market's slice or the aggregate");
  });
});

describe("feed validation staging", () => {
  const rawPool = {
    ...base, contractAddress: "0x" + "b".repeat(40),
    creatorWallet: "0x" + "c".repeat(40),
  };

  test("launchedByAgent survives validation into the payload flags", () => {
    const feed = validateFeed({
      pools: [{ ...rawPool, launchedByAgent: true }], ethUsd: 1600,
    });
    expect(feed.pools[0]?.launchedByAgent).toBe(true);
    const payload = buildPublishPayload(feed, new Map(), NOW);
    expect(payload.launches[0]?.flags).toContain("Launched by an AI agent");
  });

  test("absurd magnitudes and impossible percents become unknown", () => {
    const feed = validateFeed({
      pools: [{
        ...rawPool, liquidity: 1e15, change24h: -500, drawdown6h: 40,
        bondingPhase: { evil: 1 },
      }],
      ethUsd: -5,
    });
    expect(feed.pools[0]?.liquidity).toBeNull();
    expect(feed.pools[0]?.change24h).toBeNull();
    expect(feed.pools[0]?.drawdown6h).toBeNull();
    expect(feed.pools[0]?.bondingPhase).toBeUndefined();
    expect(feed.ethUsd).toBeUndefined();
  });

  test("over-long creator strings truncate instead of dropping the launch", () => {
    const feed = validateFeed({
      pools: [{ ...rawPool, description: "x".repeat(50_000) }],
      ethUsd: 1600,
    });
    expect(feed.pools).toHaveLength(1);
    expect(feed.dropped).toBe(0);
  });

  test("history query keeps sparse anchors to the retention edge", () => {
    const query = historyQuery(500_000);
    expect(query).toContain("hour_bucket.gte.499952");
    expect(query).toContain("hour_bucket.lt.500000");
    expect(query).toContain("499946"); // first anchor, bucket - 54
    expect(query).toContain("499670"); // last anchor, bucket - 330
    expect(query).not.toContain("select=*");
  });

  test("sparse inflated level held by an anchor outside 48h", () => {
    // Prior stable level 60 buckets back, sparse inflated prints
    // since: the anchor history must keep the cap in the payload.
    const address = "0x" + "b".repeat(40);
    const history = new Map([[address, [
      { ...point(499_940, 300_000), address },
      { ...point(499_970, 1_500_000, 5), address },
      { ...point(499_990, 1_500_000, 5), address },
    ]]]);
    const feed = validateFeed({
      pools: [{
        ...rawPool, liquidity: 1_500_000, marketCap: 9_000_000,
        volume24h: 1_000_000, trades24h: 5000,
      }],
      ethUsd: 1600,
    });
    const payload = buildPublishPayload(feed, history, 500_000 * 3600);
    expect(payload.launches[0]?.liquidity_unstable).toBe(true);
    expect(payload.launches[0]?.liquidity).toBe(300_000);
    expect(payload.launches[0]?.reported_liquidity).toBe(1_500_000);
  });
});
