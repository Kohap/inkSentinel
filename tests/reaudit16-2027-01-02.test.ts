// Reaudit 16 (2027-01-02): Privy logout abandonment, LKG sort,
// landing fee bypass, note-draft loss, refresh variant scope,
// launch-admin CAS wedge, aggregate per-user limits, export
// completeness, indexer dropped logs, HKT whitespace quoting,
// reorg removed-wins, freshness band alignment, numeric edges.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dedupeEvents, eligibility, OFFICIAL_TOKEN_DEFAULT }
  from "../shared/radar";
import { ageShort } from "../shared/age";
import { feeBreakdown } from "../shared/fee";
import { buildReport, deriveServices } from "../shared/monitor";
import { applyLaunchChange, CURRENT_LAUNCH_RECORD }
  from "../functions/_lib/token-launch-admin";
import { disableSwitch, validateRecord }
  from "../functions/_lib/token-staging";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("reaudit16 frontend wiring", () => {
  test("privy logout is not abandoned on ready timeout", () => {
    const s = read("src/privyBridge.tsx");
    expect(s).not.toContain("if (!done.current) { done.current = true; onDone(); }");
    expect(s).toContain("Promise.race([");
    expect(s).toContain("60_000");
  });
  test("last-known-good board requires default sort", () => {
    const app = read("src/App.tsx");
    expect(app.match(/boardParams\.sort === "volume"/g)?.length).toBe(2);
  });
  test("landing fee uses shared label; note drafts stashed", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("const feeText = feeLabel(launch);");
    expect(app).toContain("noteDrafts.current.set(prevAddress.current, noteDraft)");
    expect(app).toContain('queryKey: ["board", boardParams]');
    expect(app).toContain("launch.affiliated");
  });
  test("modal stack counts every acquisition", () => {
    const s = read("src/modalStack.ts");
    expect(s).toContain("stack.push(id);");
    expect(s).not.toContain("if (!stack.includes(id))");
  });
});

describe("reaudit16 backend wiring", () => {
  test("launch-admin CAS recovers interrupted publish", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("parsePersistedLaunchRecord(stored)");
    expect(h).toContain("current.config.revision === next.config.revision - 1");
  });
  test("aggregates charged per user; export fails closed", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain('checkRateLimit("__aggregateAll", `user:${user.id}`)');
    expect(h).toContain('checkRateLimit("__aggregateHeavy", `user:${user.id}`)');
    expect(h).not.toContain("verifiedWalletLink(ctx, user.id)\n    .catch(() => null)");
    expect(h).toContain("complete: true,");
  });
  test("indexer dropped logs and reorg deletes", () => {
    const s = read("scripts/indexer.ts");
    expect(s).toContain("undecodable logs");
    expect(s).toContain("chain_events reorg delete");
    expect(s).toContain("if (!write) continue;");
  });
  test("patch type confusion rejects as INVALID, not TypeError", () => {
    const ctx = {
      isAuthorizedAdmin: true, actorId: "admin",
      expectedRevision: CURRENT_LAUNCH_RECORD.config.revision,
      reauthenticated: true, now: Date.now(),
    };
    expect(() => applyLaunchChange(CURRENT_LAUNCH_RECORD,
      { delayMessage: 42 } as never, ctx))
      .toThrow("Launch configuration change rejected");
    expect(() => applyLaunchChange(CURRENT_LAUNCH_RECORD,
      { gates: { bogus: true } } as never, ctx))
      .toThrow("Launch configuration change rejected");
  });
});

describe("reaudit16 shared behavior", () => {
  test("removed wins regardless of order", () => {
    const base = {
      id: "e1", blockNumber: 10, logIndex: 0, removed: false,
    } as never;
    const removed = { ...(base as object), removed: true } as never;
    expect(dedupeEvents([removed, base])).toHaveLength(0);
    expect(dedupeEvents([base, removed])).toHaveLength(0);
    expect(dedupeEvents([base])).toHaveLength(1);
  });
  test("HKT quote with whitespace is not quoted bare", () => {
    const report = buildReport({
      address: "0x" + "a".repeat(40), name: "T", ticker: "T",
      creator: "0x" + "b".repeat(40), score: 10, band: "lower",
      coverage: "complete", unknowns: [], marketCap: 1000,
      liquidity: 1000, volume24h: 100, trades24h: 3,
      change24h: 42.5, quoteAsset: " HKT ", flags: [],
      effectiveFeeBps: 0, rail: "master", creatorLaunches: 1,
      scoringVersion: "2.1.0", snapshotAt: 1_800_000_000,
      breakdown: [], timeline: [], events: [],
    } as never);
    expect(report).toContain("Not quoted (HKT quote)");
    expect(report).not.toContain("+42.5%");
  });
  test("deriveServices bands align with 45/90", () => {
    const now = 1_800_000_000;
    const at = (ageMin: number) => deriveServices({
      nowSec: now,
      buckets: [{ bucket: 1, capturedAt: now - ageMin * 60, count: 5 }],
      comparison: {
        matched: 0, newInLatest: 0, missingFromLatest: 0,
        feeUnknown: 0, feeComparable: 0, hookComparable: 0,
      },
      scoringVersion: "2.1.0", prevScoringVersion: null,
      selfCheck: null, heartbeats: {},
    } as never).services.find((s) => s.key === "feed")!.state;
    expect(at(44)).toBe("operational");
    expect(at(50)).toBe("delayed");
    expect(at(100)).toBe("stale");
  });
  test("numeric edges fail to unknown/unavailable", () => {
    expect(ageShort(Infinity, 1_800_000_000)).toBe("-");
    expect(ageShort(1_700_000_000, Infinity)).toBe("-");
    expect(eligibility({
      ...OFFICIAL_TOKEN_DEFAULT, state: "active",
      contract: "0x" + "a".repeat(40), thresholdRaw: "1.5",
    } as never, 10n)).toBe("unavailable");
    const fee = feeBreakdown({
      rail: "master", effectiveFeeBps: 0, antiSnipe: true,
      antiSnipeActive: true, antiSnipeBps: NaN,
    });
    expect(fee.text).not.toContain("NaN");
  });
  test("staging invalid control and truthy-string switch reject", () => {
    expect(() => disableSwitch({ revision: 3 } as never, "bogus" as never, {
      isAuthorizedAdmin: true, actorId: "a", expectedRevision: 3,
    })).toThrow();
    const errors = validateRecord({
      chainId: 57073, revision: 3, version: 1, product: "InkSentinel",
      state: "live", switches: { grantPro: "false" },
    } as never);
    expect(errors.length).toBeGreaterThan(0);
  });
});
