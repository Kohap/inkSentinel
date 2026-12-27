// Regression tests for the audit findings. Run: bun test server/src/scoring.test.ts
import { describe, expect, test } from "bun:test";
import {
  EMPTY_HOOKS, HKT_DEPTH_FLAG, bandFor, creatorCounts, creatorOf,
  dedupePools, scorePool, type PoolInput,
} from "./scoring";

const NOW = 1798117200;
const base: PoolInput = {
  contractAddress: "0x" + "a".repeat(40),
  creatorWallet: "0x" + "b".repeat(40),
  marketCap: 20000, liquidity: 10000, launchedAt: NOW - 86400 * 10,
  volume24h: 1200, trades24h: 30, hookTaxBps: 0, quoteAsset: "ETH",
  description: "Synthetic", rail: "master", hooks: { ...EMPTY_HOOKS, antiMev: true },
};
const total = (p: PoolInput, c: number | null = 1) =>
  scorePool(p, c, NOW).factors.reduce((s, f) => s + f.points, 0);

describe("bands", () => {
  test("boundaries move together", () => {
    expect([0, 34, 35, 59, 60, 79, 80, 100].map(bandFor)).toEqual([
      "lower", "lower", "caution", "caution", "high", "high", "extreme", "extreme",
    ]);
  });
});

describe("audit regressions", () => {
  test("missing market cap cannot calm a score (was 60 -> 19)", () => {
    const rich = { ...base, marketCap: 600000 };
    const noCap = { ...rich, marketCap: undefined };
    expect(scorePool(noCap, 1, NOW).score).toBeGreaterThanOrEqual(60);
    expect(scorePool(noCap, 1, NOW).coverage).toBe("insufficient");
    expect(scorePool(noCap, 1, NOW).unknowns).toContain("market cap");
  });

  test("duplicate rows resolve order-independently (was 66 vs 15)", () => {
    const low = { ...base, liquidity: 100 };
    const high = { ...base, liquidity: 200000 };
    for (const pair of [[low, high], [high, low]]) {
      const rows = dedupePools(pair);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.liquidity).toBe(200000);
      expect(creatorCounts(rows).get(base.creatorWallet ?? "")).toBe(1);
    }
  });

  test("invalid social links earn no credit (was 21 -> 14)", () => {
    const plain = scorePool(base, 1, NOW);
    const invalid = scorePool({ ...base, website: "not a URL", twitter: "not a handle!" }, 1, NOW);
    expect(invalid.score).toBe(plain.score);
    expect(invalid.twitter).toBe("");
    expect(invalid.website).toBe("");
    const valid = scorePool({ ...base, website: "https://example.org", twitter: "@example" }, 1, NOW);
    expect(valid.score).toBeLessThan(plain.score);
  });

  test("factor totals always equal the displayed score (clamp explained)", () => {
    const cases: PoolInput[] = [
      {},
      { ...base, marketCap: 600000 },
      {
        ...base, liquidity: 200000, volume24h: 110000, trades24h: 600,
        website: "https://example.org", twitter: "@example", floorValue: 1,
        hooks: { ...EMPTY_HOOKS, antiMev: true, backedFloor: true, antiSnipe: true, maxTx: true, deepenLps: true },
      },
      { ...base, liquidity: 10, volume24h: 0, marketCap: 900000, hookTaxBps: 900 },
    ];
    for (const p of cases) {
      const r = scorePool(p, 1, NOW);
      expect(total(p)).toBe(r.score);
      expect(r.score).toBeGreaterThanOrEqual(2);
      expect(r.score).toBeLessThanOrEqual(98);
    }
  });

  test("missing creator gets no first-launch credit", () => {
    const r = scorePool({}, null, NOW);
    const f = r.factors.find((x) => x.label === "Creator history");
    expect(f?.points).toBe(4);
    expect(r.coverage).toBe("insufficient");
  });

  test("Evolve fee is the effective fee, not zero hook tax", () => {
    const r = scorePool({ ...base, hookTaxBps: 0, evolve: true, evolveFeeBps: 200 }, 1, NOW);
    expect(r.effectiveFeeBps).toBe(200);
    const f = r.factors.find((x) => x.label === "Effective fee");
    expect(f?.points).toBe(2);
    expect(f?.detail).toContain("Evolve fee");
    expect(r.flags.some((x) => x.startsWith("Evolve"))).toBe(true);
  });

  test("unknown fee stays unknown and insufficient", () => {
    const r = scorePool({ ...base, hookTaxBps: null }, 1, NOW);
    expect(r.effectiveFeeBps).toBeNull();
    expect(r.coverage).toBe("insufficient");
  });

  test("complete evidence reports complete coverage", () => {
    const r = scorePool({ ...base, change24h: 5, drawdown6h: 0 }, 1, NOW);
    expect(r.coverage).toBe("complete");
    expect(r.unknowns).toEqual([]);
  });
});

describe("age display (predeploy review)", () => {
  test("93d 23h breakdown reads 93d, matching scanner rows", () => {
    const r = scorePool({ ...base, launchedAt: NOW - (93 * 86400 + 23 * 3600) }, 1, NOW);
    expect(r.factors.find((f) => f.label === "Age")?.detail).toBe("Launched 93d ago.");
  });
});

describe("FDV labelling (2026-12-27 audit)", () => {
  test("mismatch factor and flag say FDV, unknowns key stays stable", () => {
    const scored = scorePool({ ...base, marketCap: 600_000, liquidity: 10_000 }, 1, NOW);
    expect(scored.factors.map((f) => f.label)).toContain("FDV / liquidity");
    expect(scored.factors.find((f) => f.label === "FDV / liquidity")?.detail)
      .toContain("FDV is 60.0x");
    expect(scored.flags).toContain("FDV far exceeds liquidity");
    const noCap = scorePool({ ...base, marketCap: undefined }, 1, NOW);
    expect(noCap.unknowns).toContain("market cap");
    expect(noCap.flags).toContain("FDV not reported");
  });
});

describe("HKT-quoted depth scope (2026-12-27 audit, weights unchanged)", () => {
  // SIPHON-shaped pool: deep converted depth, heavy volume.
  const deep: PoolInput = {
    ...base, marketCap: 1_156_203, liquidity: 219_256,
    volume24h: 939_903, trades24h: 4160, hookTaxBps: 200,
    change24h: 500, drawdown6h: -28,
  };
  test("attack case: HKT pool is flagged and scoped, charged exactly +3", () => {
    const eth = scorePool(deep, 1, NOW); // legitimate control
    const hkt = scorePool({ ...deep, quoteAsset: "HKT" }, 1, NOW);
    // Published v2.1.0 weights: the quote factor is the only delta.
    expect(hkt.score - eth.score).toBe(3);
    expect(hkt.factors.find((f) => f.label === "Liquidity depth")?.points)
      .toBe(eth.factors.find((f) => f.label === "Liquidity depth")?.points);
    expect(hkt.flags).toContain(HKT_DEPTH_FLAG);
    expect(hkt.flags).not.toContain("Exotic pair (HKT)");
    expect(hkt.factors.find((f) => f.label === "Liquidity depth")?.detail)
      .toContain("HKT-denominated");
    expect(hkt.factors.find((f) => f.label === "Liquidity depth")?.detail)
      .toContain("Not ETH/USD exit depth");
    expect(hkt.factors.find((f) => f.label === "Quote asset")?.detail)
      .toContain("rests on HKT-denominated depth");
    expect(total({ ...deep, quoteAsset: "HKT" })).toBe(hkt.score);
  });
  test("control: ETH and other exotic quotes keep prior labels", () => {
    const eth = scorePool(deep, 1, NOW);
    expect(eth.flags).not.toContain(HKT_DEPTH_FLAG);
    expect(eth.factors.find((f) => f.label === "Liquidity depth")?.detail)
      .toBe("$219.3k of pool liquidity.");
    const stock = scorePool({ ...deep, quoteAsset: "wNVDAx" }, 1, NOW);
    expect(stock.flags).toContain("Exotic pair (wNVDAx)");
    expect(stock.factors.find((f) => f.label === "Quote asset")?.points).toBe(4);
  });
});

describe("creator identity (2026-12-27 audit, 39 live mismatches)", () => {
  const signer = "0x" + "c".repeat(40);
  test("repeat launching wallet groups fresh creator params", () => {
    // Live pattern: creator = TokenLaunched creator topic (fresh
    // singleton), creatorWallet = launch tx sender (repeats).
    const rows: PoolInput[] = ["1", "2", "3", "4"].map((d) => ({
      contractAddress: "0x" + d.repeat(40),
      creatorWallet: signer, creator: "0x" + d.repeat(40),
    }));
    expect(creatorOf(rows[0]!)).toBe(signer);
    expect(creatorCounts(rows).get(signer)).toBe(4);
    expect(creatorCounts(rows).size).toBe(1);
  });
  test("control: matched fields and fallback when wallet unusable", () => {
    expect(creatorOf({ creatorWallet: signer, creator: signer })).toBe(signer);
    expect(creatorOf({ creatorWallet: "", creator: signer })).toBe(signer);
    expect(creatorOf({ creatorWallet: "junk", creator: signer })).toBe(signer);
    expect(creatorOf({ creator: signer })).toBe(signer);
    expect(creatorOf({ creatorWallet: "junk", creator: "" })).toBe("");
    expect(creatorCounts([{ creatorWallet: "junk" }]).size).toBe(0);
  });
});
