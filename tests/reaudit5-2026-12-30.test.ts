// Fifth reaudit pass 2026-12-30 evening: env hard blocks on
// burns/fallback/contract swap, fresh-session gate on export,
// delete and wallet link/unlink, Privy JWT iat mandatory, bucket
// range cap, Privy orphan cleanup, zero FDV unknown, coverage
// improvement no longer suppressing alerts, indexer poison logs,
// modal stack, Privy logout hoist, reload-flash gating, chart
// loading state, cookie notice below sheets, listing URL check.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EMPTY_HOOKS, scorePool, type PoolInput } from "../shared/scoring";
import { DEFAULT_PREFS, diffSnapshots, type SnapshotPoint } from "../shared/monitor";
import { FACTORIES, TOPIC, decodeLog, type RawLog } from "../shared/radar";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const NOW = 1798117200;
const base: PoolInput = {
  contractAddress: "0x" + "a".repeat(40),
  creatorWallet: "0x" + "b".repeat(40),
  marketCap: 20000, liquidity: 10000, launchedAt: NOW - 86400 * 10,
  volume24h: 1200, trades24h: 30, hookTaxBps: 0, quoteAsset: "ETH",
  description: "Synthetic", rail: "master",
  hooks: { ...EMPTY_HOOKS, antiMev: true },
};

describe("reaudit5 scoring and alerts honesty", () => {
  test("zero FDV beside liquidity is unknown, never credit", () => {
    const zero = scorePool({ ...base, marketCap: 0 }, 1, NOW);
    const missing = scorePool({ ...base, marketCap: undefined }, 1, NOW);
    expect(zero.unknowns).toContain("market cap");
    expect(zero.score).toBe(missing.score);
    expect(zero.coverage).not.toBe("complete");
  });

  test("coverage improvement does not suppress a genuine move", () => {
    const point = (over: Partial<SnapshotPoint> = {}): SnapshotPoint => ({
      address: "0x" + "a".repeat(40), hourBucket: 100, capturedAt: 360_000,
      name: "Test", ticker: "TST", creator: "0x" + "b".repeat(40),
      score: 40, band: "caution", marketCap: 100_000, liquidity: 20_000,
      volume24h: 5_000, effectiveFeeBps: 200, coverage: "partial",
      hooks: { antiSnipe: true, maxTx: false }, evolve: false,
      gatedBuy: false, velocityFee: false, ...over,
    });
    const ev = diffSnapshots(point(), point({
      hourBucket: 101, coverage: "complete", score: 65, band: "high",
      liquidity: 8_000,
    }), DEFAULT_PREFS);
    expect(ev.length).toBeGreaterThan(0);
    // Insufficient coverage still mutes.
    const muted = diffSnapshots(point(), point({
      hourBucket: 101, coverage: "insufficient", score: 65, band: "high",
      liquidity: 8_000,
    }), DEFAULT_PREFS);
    expect(muted.some((e) => e.kind === "band")).toBe(false);
  });
});

describe("reaudit5 indexer poison logs", () => {
  const factory = FACTORIES.find((f) => f.generation === "v3")!;
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const good: RawLog = {
    address: factory.address,
    topics: [TOPIC.v3Launch, "0x" + word(7n),
      "0x" + "0".repeat(24) + "c".repeat(40),
      "0x" + "0".repeat(24) + "d".repeat(40)],
    data: "0x" + word(1n) + word(2n) + word(3n) + word(4n),
    blockNumber: "0x10", blockHash: "0x" + "e".repeat(64),
    transactionHash: "0x" + "f".repeat(64), logIndex: "0x0",
  };
  test("malformed logs decode to null instead of throwing", () => {
    expect(decodeLog(good)?.marketCount).toBe(4);
    expect(decodeLog({ ...good, data: undefined as never })).toBeNull();
    expect(decodeLog({ ...good, address: undefined as never })).toBeNull();
    expect(decodeLog({ ...good, topics: ["0xzz"] })).toBeNull();
    expect(decodeLog(null as never)).toBeNull();
  });
  test("huge marketCount clamps to null, not an int overflow", () => {
    const huge = { ...good,
      data: "0x" + word(1n) + word(2n) + word(3n) + "f".repeat(64) };
    expect(decodeLog(huge)?.marketCount).toBeNull();
  });
});

describe("reaudit5 backend guards (source)", () => {
  const handlers = read("functions/_lib/handlers.ts");
  test("burns, fallback and contract swap need env approval", () => {
    expect(handlers).toContain("INKSENTINEL_BURNS_APPROVED");
    expect(handlers).toContain("INKSENTINEL_FALLBACK_APPROVED");
    expect(handlers).toContain("INKSENTINEL_CONTRACT_CHANGE_APPROVED");
    expect(read("functions/_lib/supabase.ts"))
      .toContain("INKSENTINEL_BURNS_APPROVED?: string");
  });
  test("fresh-session gate on export, delete, link, unlink", () => {
    expect(handlers.match(/requireFreshSession\(ctx\);/g)?.length)
      .toBeGreaterThanOrEqual(4);
    expect(handlers).toContain("age < -60_000 ? Infinity");
  });
  test("Privy JWT iat mandatory and exp bounded from now", () => {
    expect(handlers).toContain('typeof payload!.iat !== "number"');
    expect(handlers).toContain("payload!.exp - nowSec > 24 * 3600");
  });
  test("bucket range capped, orphan auth user deleted", () => {
    expect(handlers).toContain("Math.min(24 * 31");
    expect(handlers).toContain("deleteUser(createdUserId)");
  });
});

describe("reaudit5 frontend guards (source)", () => {
  test("modal stack owns keys and scroll lock", () => {
    expect(read("src/modalStack.ts")).toContain("isTopModal");
    expect(read("src/App.tsx")).toContain('acquireModal("launch-detail")');
    expect(read("src/monitor.tsx"))
      .toContain('acquireModal("creator-passport")');
  });
  test("privy logout hoisted, delete ends Privy session", () => {
    const account = read("src/account.tsx");
    expect(account).toContain("const logoutNode");
    expect(account.match(/\{logoutNode\}/g)?.length)
      .toBeGreaterThanOrEqual(3);
    expect(read("src/privyBridge.tsx")).toContain("10_000");
  });
  test("reload flash, chart zeros, cookie layer, listing URL", () => {
    expect(read("src/tokenStatus.tsx")).toContain("safeListingUrl");
    expect(read("src/tokenPage.tsx")).toContain("safeListingUrl");
    expect(read("src/chart.tsx")).toContain("!stats?.fetchedAt");
    expect(read("src/App.tsx")).not.toContain("z-[55] mx-auto");
  });
});
