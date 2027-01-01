// Launch-audit slice C: data consistency, liquidity basis, Radar,
// health continuity, alert handoff, Privy chain alignment.
// Pure-logic + source-contract tests; no network, no secrets.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  deriveServices, liquidityRuleText, liquidityStability,
  matchesLaunchSearch, normalizeLaunchSearch, radarViewState,
  type SnapshotPoint,
} from "../shared/monitor";
import { acceptPublicationRevision } from "../src/launchSync";
import { parseAlertIntent, serializeAlertIntent } from "../src/api";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const H = 3600;
const T0 = 1_800_000_000 - (1_800_000_000 % H);

function point(at: number, liquidity: number, over: Partial<SnapshotPoint> = {}): SnapshotPoint {
  return {
    address: "0x00000000000000000000000000000000000000aa",
    hourBucket: Math.floor(at / H), capturedAt: at,
    name: "Fixture", ticker: "FIX", creator: "0x00000000000000000000000000000000000000bb",
    score: 20, band: "lower", marketCap: 1_000_000, liquidity,
    volume24h: 50_000, trades24h: 100, effectiveFeeBps: 100,
    coverage: "complete", hooks: {}, evolve: false, gatedBuy: false,
    velocityFee: false, ...over,
  };
}

describe("health deriveServices continuity", () => {
  const base = {
    nowSec: T0 + 8 * H + 600,
    comparison: { matched: 250, newInLatest: 3, missingFromLatest: 1, feeUnknown: 0 },
    scoringVersion: "2.1.0", prevScoringVersion: "2.1.0", selfCheck: true,
  };
  test("8h-apart fresh-ending buckets are not operational/consecutive", () => {
    const r = deriveServices({
      ...base,
      buckets: [
        { bucket: T0 / H, count: 3000, capturedAt: T0 },
        { bucket: T0 / H + 8, count: 3010, capturedAt: T0 + 8 * H },
      ],
    });
    const byKey = Object.fromEntries(r.services.map((s) => [s.key, s]));
    expect(byKey.feed!.state).toBe("operational"); // feed itself is fresh
    expect(byKey.monitor!.state).not.toBe("operational");
    expect(byKey.alerts!.state).not.toBe("operational");
    expect(r.continuity.consecutive).toBe(false);
    expect(r.continuity.missingBuckets).toBe(7);
    expect(r.continuity.elapsedSec).toBe(8 * H);
    expect(r.overall).not.toBe("operational");
  });
  test("1h baseline with matched comparison is operational", () => {
    const r = deriveServices({
      ...base, nowSec: T0 + H + 600,
      buckets: [
        { bucket: T0 / H, count: 3000, capturedAt: T0 },
        { bucket: T0 / H + 1, count: 3010, capturedAt: T0 + H },
      ],
    });
    for (const s of r.services) expect(s.state).toBe("operational");
    expect(r.continuity.consecutive).toBe(true);
  });
  test("30min elapsed in adjacent buckets: elapsed reported, not called 1h", () => {
    const r = deriveServices({
      ...base, nowSec: T0 + H + 420 + 600,
      buckets: [
        { bucket: T0 / H, count: 3000, capturedAt: T0 + 37 * 60 },
        { bucket: T0 / H + 1, count: 3010, capturedAt: T0 + H + 7 * 60 },
      ],
    });
    expect(r.continuity.elapsedSec).toBe(1800);
    expect(r.continuity.bucketGap).toBe(1);
    expect(r.services.find((s) => s.key === "monitor")!.detail).toContain("30m");
  });
  test("no alert-evaluation evidence never reads operational for alerts", () => {
    const r = deriveServices({
      ...base, nowSec: T0 + H + 600, selfCheck: null,
      buckets: [
        { bucket: T0 / H, count: 3000, capturedAt: T0 },
        { bucket: T0 / H + 1, count: 3010, capturedAt: T0 + H },
      ],
    });
    expect(r.services.find((s) => s.key === "alerts")!.state).not.toBe("operational");
    expect(r.services.find((s) => s.key === "monitor")!.state).toBe("operational");
  });
});

describe("liquidity basis is authoritative and consistent", () => {
  test("rise basis: 12 captures AND 24h, observed/elapsed/pending explicit", () => {
    const pts = [point(T0, 355_000), point(T0 + H, 536_800), point(T0 + 2 * H, 544_600)];
    const s = liquidityStability(pts);
    expect(s.unstable).toBe(true);
    expect(s.basis.direction).toBe("rise");
    expect(s.basis.requiredCount).toBe(12);
    expect(s.basis.requiredDurationSec).toBe(24 * H);
    expect(s.basis.observedCount).toBe(2);
    expect(s.basis.elapsedSec).toBe(H);
    expect(s.basis.pending).toContain("count");
    expect(s.basis.pending).toContain("duration");
    expect(s.basis.effectiveLiquidity).toBe(355_000);
    expect(s.basis.reportedLiquidity).toBe(544_600);
    expect(s.basis.ruleText).toContain("12");
    expect(s.basis.ruleText).toContain("24h");
    expect(s.basis.ruleVersion.length).toBeGreaterThan(0);
    expect(s.basis.sourceCapturedAt).toBe(T0 + 2 * H);
  });
  test("drop basis: 3 captures, dense 90m or sparse 6h paths named", () => {
    const pts = [point(T0, 500_000), point(T0 + H, 200_000)];
    const s = liquidityStability(pts);
    expect(s.basis.direction).toBe("drop");
    expect(s.basis.requiredCount).toBe(3);
    expect(s.basis.ruleText).toContain("3");
    expect(s.basis.ruleText).not.toContain("12");
  });
  test("rule text helper agrees for rise/drop/unknown", () => {
    expect(liquidityRuleText("rise")).toContain("12");
    expect(liquidityRuleText("rise")).toContain("24h");
    expect(liquidityRuleText("drop")).toContain("3");
    expect(liquidityRuleText(null)).toContain("12");
    expect(liquidityRuleText(null)).toContain("3");
  });
  test("no surface hardcodes the 3-capture rule for every direction", () => {
    for (const f of ["src/App.tsx", "src/monitor.tsx"]) {
      const src = read(f);
      expect(src).not.toContain("confirmed by 3 in-tolerance");
      expect(src).not.toContain("(3 in-tolerance snapshots at");
      expect(src).toContain("liquidityBasis");
    }
    expect(read("functions/_lib/handlers.ts")).toContain("liquidityBasis");
  });
});

describe("publication revision guard", () => {
  test("newer accepted, older/equal out-of-order ignored", () => {
    const a = { revision: "pub-100", capturedAt: 100 };
    const b = { revision: "pub-200", capturedAt: 200 };
    expect(acceptPublicationRevision(null, a)).toBe(true);
    expect(acceptPublicationRevision(a, b)).toBe(true);
    expect(acceptPublicationRevision(b, a)).toBe(false);
    expect(acceptPublicationRevision(b, { ...b })).toBe(false);
    expect(acceptPublicationRevision(b, { revision: "pub-200b", capturedAt: 200 })).toBe(true);
  });
  test("client syncs silently on focus/route/visible poll, no status UI added", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("usePublicationSync");
    expect(read("src/launchSync.ts")).toContain("getPublicationRevision");
    expect(read("functions/_lib/handlers.ts")).toContain("getPublicationRevision");
    // john removed internal status frontend: do not re-add it.
    expect(app).not.toContain("System status");
    expect(read("src/monitor.tsx")).toContain("ageSec <= 45 * 60"); // stale-only label, no always-on status UI
  });
});

describe("search normalization (MIND case)", () => {
  test("$ / case / whitespace normalized; address preserved lowercased", () => {
    expect(normalizeLaunchSearch("  $MIND ")).toBe("mind");
    expect(normalizeLaunchSearch("Mind")).toBe("mind");
    expect(normalizeLaunchSearch("0x6FF001D91537AE1CCB9A66750FFEA2CADBF76058"))
      .toBe("0x6ff001d91537ae1ccb9a66750ffea2cadbf76058");
  });
  test("radar match: symbol, $symbol, name, address; duplicates stay separate", () => {
    const a = { name: "Mind Games", ticker: "MIND", address: "0xaaa" };
    const b = { name: "Other", ticker: "MIND", address: "0xbbb" };
    expect(matchesLaunchSearch(a, "$mind")).toBe(true);
    expect(matchesLaunchSearch(a, "games")).toBe(true);
    expect(matchesLaunchSearch(a, "0xAAA")).toBe(true);
    expect([a, b].filter((s) => matchesLaunchSearch(s, "mind"))).toHaveLength(2);
  });
  test("board handler normalizes search before querying", () => {
    expect(read("functions/_lib/handlers.ts")).toContain("normalizeLaunchSearch");
  });
});

describe("radar view states", () => {
  test("loading is not zero/empty; filtered-empty differs from confirmed empty", () => {
    expect(radarViewState({ isPending: true, hasData: false, error: false, total: 0, filtered: 0, filtering: false, indexerStale: false })).toBe("loading");
    expect(radarViewState({ isPending: false, hasData: true, error: false, total: 0, filtered: 0, filtering: false, indexerStale: false })).toBe("empty");
    expect(radarViewState({ isPending: false, hasData: true, error: false, total: 100, filtered: 0, filtering: true, indexerStale: false })).toBe("filtered-empty");
    expect(radarViewState({ isPending: false, hasData: true, error: true, total: 100, filtered: 100, filtering: false, indexerStale: false })).toBe("stale");
    expect(radarViewState({ isPending: false, hasData: false, error: true, total: 0, filtered: 0, filtering: false, indexerStale: false })).toBe("error");
    expect(radarViewState({ isPending: false, hasData: true, error: false, total: 100, filtered: 5, filtering: true, indexerStale: true })).toBe("stale");
  });
  test("radar UI: limit label, awaiting-indexing handoff, alert intent saved", () => {
    const mon = read("src/monitor.tsx");
    expect(mon).toContain("radarViewState");
    expect(mon).toContain("most recent");
    expect(mon).toContain("signalLimit");
    expect(mon).toContain("saveAlertIntent");
    const app = read("src/App.tsx");
    expect(app).toContain("Seen on Ink · awaiting Hookit indexing");
    expect(read("functions/_lib/handlers.ts")).toContain("awaiting-hookit-indexing");
  });
});

describe("alert intent handoff", () => {
  const intent = {
    chainId: 57073,
    contract: "0x6ff001d91537ae1ccb9a66750ffea2cadbf76058",
    eventId: "3564", ticker: "MIND", name: "Mind", createdAt: T0,
  };
  test("round-trips through session storage serialization, expires, validates", () => {
    const raw = serializeAlertIntent(intent);
    expect(parseAlertIntent(raw, T0 + 60)).toEqual(intent);
    expect(parseAlertIntent(raw, T0 + 25 * H)).toBeNull();
    expect(parseAlertIntent('{"contract":"nope"}', T0)).toBeNull();
    expect(parseAlertIntent(null, T0)).toBeNull();
    // No private fields survive serialization.
    const dirty = serializeAlertIntent({ ...intent, note: "secret", sessionToken: "x" } as never);
    expect(dirty).not.toContain("secret");
    expect(dirty).not.toContain("sessionToken");
  });
  test("alerts page shows intended launch and requires explicit setup", () => {
    const mon = read("src/monitor.tsx");
    expect(mon).toContain("readAlertIntent");
    expect(mon).toContain("Set up alert");
  });
});

describe("privy chain alignment", () => {
  test("ethereum-only wallet options, solana embedded off", () => {
    const src = read("src/privyBridge.tsx");
    expect(src).toContain('walletChainType: "ethereum-only"');
    expect(src).toContain("solana: { createOnLogin: \"off\"");
  });
});
