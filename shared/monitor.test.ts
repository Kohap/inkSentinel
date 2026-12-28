import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PREFS, RULE_PRESETS, activityCollapse, buildReport,
  classifyTimelinePoints, comparisonCounts, configAt, diffSnapshots,
  evaluateRule, groupEvents, hookChanges, hourBucket, inGlobalInterval,
  inPause, liquidityDiscontinuity, liquidityStability, reportTimelinePoints,
  seriesEvents,
  seriesEventsResolved, summarizeRule, type SnapshotPoint,
} from "./monitor";

function point(over: Partial<SnapshotPoint> = {}): SnapshotPoint {
  return {
    address: "0x" + "a".repeat(40), hourBucket: 100, capturedAt: 360_000,
    name: "Test", ticker: "TST", creator: "0x" + "b".repeat(40),
    score: 40, band: "caution", marketCap: 100_000, liquidity: 20_000,
    volume24h: 5_000, effectiveFeeBps: 200, coverage: "complete",
    hooks: { antiSnipe: true, maxTx: false }, evolve: false,
    gatedBuy: false, velocityFee: false, ...over,
  };
}

describe("hourBucket", () => {
  test("floors to the UTC hour", () => {
    expect(hourBucket(3600 * 10 + 3599)).toBe(10);
    expect(hourBucket(3600 * 10)).toBe(10);
  });
});

describe("diffSnapshots", () => {
  test("quiet hour produces no events", () => {
    expect(diffSnapshots(point(), point({ hourBucket: 101 }), DEFAULT_PREFS)).toEqual([]);
  });
  test("band and score both fire so grouping keeps every reason", () => {
    const ev = diffSnapshots(point(), point({ score: 65, band: "high" }), DEFAULT_PREFS);
    expect(ev.map((e) => e.kind)).toEqual(["band", "score"]);
    expect(ev[0]?.severity).toBe("alert");
    const grouped = groupEvents(ev);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.priority).toBe("critical");
    expect(grouped[0]?.reasons).toHaveLength(2);
  });
  test("score move at threshold fires, below does not", () => {
    expect(diffSnapshots(point(), point({ score: 50 }), DEFAULT_PREFS)[0]?.kind).toBe("score");
    expect(diffSnapshots(point(), point({ score: 49 }), DEFAULT_PREFS)).toEqual([]);
  });
  test("liquidity drop respects percent threshold", () => {
    const ev = diffSnapshots(point(), point({ liquidity: 10_000, marketCap: 40_000 }), DEFAULT_PREFS);
    expect(ev[0]?.kind).toBe("liquidity");
    expect(ev[0]?.title).toContain("50%");
    expect(diffSnapshots(point(), point({ liquidity: 18_000 }), DEFAULT_PREFS)).toEqual([]);
    expect(diffSnapshots(point({ liquidity: 0 }), point({ liquidity: 0 }), DEFAULT_PREFS)).toEqual([]);
  });
  test("fee and hook changes fire and can be muted by prefs", () => {
    const curr = point({ effectiveFeeBps: 900, hooks: { antiSnipe: false, maxTx: true } });
    const kinds = diffSnapshots(point(), curr, DEFAULT_PREFS).map((e) => e.kind);
    expect(kinds).toEqual(["fee", "hooks"]);
    const muted = diffSnapshots(point(), curr, { ...DEFAULT_PREFS, feeChange: false, hookChange: false });
    expect(muted).toEqual([]);
  });
  test("coverage collapse warns", () => {
    const ev = diffSnapshots(point(), point({ coverage: "insufficient" }), DEFAULT_PREFS);
    expect(ev[0]?.kind).toBe("coverage");
  });
});

describe("hookChanges", () => {
  test("names toggles including evolve/gated/velocity", () => {
    const changes = hookChanges(point(), point({
      hooks: { antiSnipe: false, maxTx: true }, evolve: true, gatedBuy: true,
    }));
    expect(changes).toContain("Anti-snipe switched off");
    expect(changes).toContain("Max tx switched on");
    expect(changes).toContain("Evolve switched on");
    expect(changes).toContain("Gated buys switched on");
  });
});

describe("buildReport", () => {
  test("contains score, breakdown, unknowns and disclaimer; escapes pipes", () => {
    const md = buildReport({
      name: "A|B", ticker: "AB", address: "0x" + "a".repeat(40),
      creator: "0x" + "b".repeat(40), score: 42, band: "caution",
      coverage: "partial", unknowns: ["24h trades"], flags: ["Thin liquidity"],
      marketCap: 100_000, liquidity: 20_000, volume24h: 5_000, trades24h: 12,
      change24h: -3.2, effectiveFeeBps: 200, creatorLaunches: 3,
      scoringVersion: "2.1.0", snapshotAt: 1_767_225_600,
      breakdown: [{ label: "Liquidity", points: 18, detail: "Thin | shallow" }],
      timeline: [
        { at: 1_767_222_000, score: 40, liquidity: 22_000 },
        { at: 1_767_225_600, score: 42, liquidity: 20_000 },
      ],
      events: [{ at: 1_767_225_600, title: "Risk index 40 → 42", detail: "Up 2 points." }],
    });
    expect(md).toContain("42/100: Caution");
    expect(md).toContain("A\\|B");
    expect(md).toContain("Thin \\| shallow");
    expect(md).toContain("not reported: 24h trades");
    expect(md).toContain("2 verified hourly snapshots");
    expect(md).toContain("Index 40 → 42");
    expect(md).toContain("Liquidity $22.0k → $20.0k");
    expect(md).toContain("not financial advice");
    expect(md).toContain("https://www.hookit.fun/token/0x");
  });
});

describe("activityCollapse", () => {
  test("board-wide zeroing against a busy snapshot is a collapse", () => {
    expect(activityCollapse(
      { volume24h: 3_500_000, trades24h: 37_000 },
      { volume24h: 0, trades24h: 0 },
    )).toBe(true);
  });
  test("ordinary hourly movement is not a collapse", () => {
    expect(activityCollapse(
      { volume24h: 3_500_000, trades24h: 37_000 },
      { volume24h: 2_900_000, trades24h: 31_000 },
    )).toBe(false);
  });
  test("a quiet board staying quiet is not a collapse", () => {
    expect(activityCollapse(
      { volume24h: 400, trades24h: 12 },
      { volume24h: 0, trades24h: 0 },
    )).toBe(false);
  });
  test("recovery from a zeroed snapshot is not a collapse", () => {
    expect(activityCollapse(
      { volume24h: 0, trades24h: 0 },
      { volume24h: 3_500_000, trades24h: 37_000 },
    )).toBe(false);
  });
});

describe("diffSnapshots honesty fixes", () => {
  test("multi-hour gaps are named, not called hourly", () => {
    const ev = diffSnapshots(point(), point({ hourBucket: 105, liquidity: 10_000, marketCap: 40_000 }), DEFAULT_PREFS);
    expect(ev[0]?.detail).toContain("5 hours apart");
  });
  test("fee becoming known is info; going unknown warns", () => {
    const known = diffSnapshots(
      point({ effectiveFeeBps: null }), point({ effectiveFeeBps: 900 }), DEFAULT_PREFS);
    expect(known[0]?.kind).toBe("fee");
    expect(known[0]?.severity).toBe("info");
    const unknown = diffSnapshots(
      point({ effectiveFeeBps: 200 }), point({ effectiveFeeBps: null }), DEFAULT_PREFS);
    expect(unknown[0]?.severity).toBe("warn");
  });
  test("report escapes markdown link injection in creator text", () => {
    const md = buildReport({
      name: "[free money](https://example.com)", ticker: "AB",
      address: "0x" + "a".repeat(40), creator: "", score: 42, band: "caution",
      coverage: "complete", unknowns: [], flags: ["![x](https://example.com/a.png)"],
      marketCap: 1, liquidity: 1, volume24h: 1, trades24h: 1, change24h: 0,
      effectiveFeeBps: 200, creatorLaunches: 0, scoringVersion: "2.1.0",
      snapshotAt: 1_767_225_600, breakdown: [], timeline: [], events: [],
    });
    expect(md).toContain("\\[free money\\]");
    expect(md).not.toContain("[free money](");
  });
});

describe("comparisonCounts", () => {
  test("matched/new/missing/fee-unknown are counted separately", () => {
    const a = point({ address: "0x" + "1".repeat(40) });
    const b = point({ address: "0x" + "2".repeat(40) });
    const c = point({ address: "0x" + "3".repeat(40), effectiveFeeBps: null });
    const d = point({ address: "0x" + "4".repeat(40) });
    // prev: a, b, c · curr: a, c (fee unknown), d (new) · b missing
    expect(comparisonCounts([a, b, c], [a, c, d])).toEqual({
      matched: 2, newInLatest: 1, missingFromLatest: 1, feeUnknown: 1, feeComparable: 1, hookComparable: 2,
    });
  });
  test("empty buckets compare nothing", () => {
    expect(comparisonCounts([], [])).toEqual({
      matched: 0, newInLatest: 0, missingFromLatest: 0, feeUnknown: 0, feeComparable: 0, hookComparable: 0,
    });
  });
});

describe("liquidity discontinuity guard", () => {
  // HOOKIT/HKT, 2026-12-24: $1,705,920 then $296,115 and stable after,
  // market broadly stable, inflated aggregation, false 83% alert,
  // index 4 → 16. External sources corroborated ~$273k.
  const hkt = (over: Partial<SnapshotPoint> = {}): SnapshotPoint => point({
    name: "HOOKIT", ticker: "HKT", score: 4, band: "lower",
    marketCap: 2_000_000, liquidity: 1_705_920, volume24h: 820_000,
    trades24h: 3_700, ...over,
  });
  const hktNext = hkt({
    hourBucket: 101, capturedAt: 363_600, score: 16,
    marketCap: 1_950_000, liquidity: 296_115, volume24h: 790_000, trades24h: 3_600,
  });

  test("HOOKIT move is a discontinuity; collapse alert and index jump held", () => {
    expect(liquidityDiscontinuity(hkt(), hktNext)?.direction).toBe("drop");
    const ev = diffSnapshots(hkt(), hktNext, DEFAULT_PREFS);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.kind).toBe("unverified");
    expect(ev[0]?.severity).toBe("info");
    expect(ev[0]?.title).toContain("unverified");
    expect(ev[0]?.detail).toContain("no collapse alert");
    expect(ev[0]?.detail).toContain("4 → 16");
  });

  test("dense triple holding the new level with a stable market resolves as correction", () => {
    const confirm = hkt({
      hourBucket: 102, capturedAt: 367_200, score: 17,
      marketCap: 1_920_000, liquidity: 283_000, volume24h: 760_000, trades24h: 3_550,
    });
    const confirm2 = hkt({
      hourBucket: 103, capturedAt: 370_800, score: 17,
      marketCap: 1_910_000, liquidity: 290_000, volume24h: 750_000, trades24h: 3_520,
    });
    // Two dense candidate prints are not acceptance any more.
    expect(classifyTimelinePoints([hkt(), hktNext, confirm])
      .map((c) => c.verification))
      .toEqual(["verified", "unverified", "unverified"]);
    const ev = seriesEvents([hkt(), hktNext, confirm, confirm2], DEFAULT_PREFS);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.kind).toBe("unverified");
    expect(ev[0]?.title).toContain("data correction");
    expect(ev.some((e) => e.kind === "liquidity" || e.kind === "score" || e.kind === "band")).toBe(false);
  });

  test("next snapshot confirming a real collapse fires the held alert", () => {
    const confirm = hkt({
      hourBucket: 102, capturedAt: 367_200, score: 48, band: "caution",
      marketCap: 800_000, liquidity: 280_000, volume24h: 300_000, trades24h: 1_400,
    });
    const ev = seriesEvents([hkt(), hktNext, confirm], DEFAULT_PREFS);
    const liq = ev.find((e) => e.kind === "liquidity");
    expect(liq?.title).toContain("83%");
    expect(liq?.severity).toBe("alert");
    expect(liq?.detail).toContain("confirmed");
    expect(ev.some((e) => e.kind === "unverified")).toBe(false);
  });

  test("rebound next snapshot resolves as glitch and the rebound leg stays quiet", () => {
    const rebound = hkt({
      hourBucket: 102, capturedAt: 367_200, score: 5,
      marketCap: 2_010_000, liquidity: 1_680_000, volume24h: 810_000, trades24h: 3_680,
    });
    const ev = seriesEvents([hkt(), hktNext, rebound], DEFAULT_PREFS);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.kind).toBe("unverified");
    expect(ev[0]?.title).toContain("glitch");
  });

  test("liquidity halving with a market-cap crash is a collapse, not a discontinuity", () => {
    const crashed = point({ liquidity: 10_000, marketCap: 40_000, score: 55 });
    expect(liquidityDiscontinuity(point(), crashed)).toBeNull();
    const ev = diffSnapshots(point(), crashed, DEFAULT_PREFS);
    expect(ev.some((e) => e.kind === "liquidity")).toBe(true);
  });

  test("activity collapsing with liquidity is not held", () => {
    const dead = point({ liquidity: 10_000, volume24h: 100, trades24h: 2 });
    expect(liquidityDiscontinuity(point({ trades24h: 400 }), dead)).toBeNull();
  });

  test("small pools and drains to near-zero are not held", () => {
    expect(liquidityDiscontinuity(
      point({ liquidity: 4_000 }), point({ liquidity: 1_500 }))).toBeNull();
    expect(liquidityDiscontinuity(
      point({ liquidity: 50_000 }), point({ liquidity: 100 }))).toBeNull();
    const ev = diffSnapshots(point({ liquidity: 4_000 }), point({ liquidity: 1_500 }), DEFAULT_PREFS);
    expect(ev.some((e) => e.kind === "liquidity")).toBe(true);
  });

  test("upward discontinuity is held the same way", () => {
    const ev = diffSnapshots(
      point({ liquidity: 20_000, score: 40 }),
      point({ liquidity: 90_000, score: 24 }),
      DEFAULT_PREFS);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.kind).toBe("unverified");
  });

  test("muted prefs (hook monitor) get no unverified label", () => {
    const prefs = {
      scoreMove: 10_000, liquidityDropPct: 101, bandChange: false,
      feeChange: true, hookChange: true, newCreatorLaunch: false,
    };
    expect(diffSnapshots(hkt(), hktNext, prefs)).toEqual([]);
  });
});

describe("alerts kit: grouping, presets, revisions", () => {
  test("simultaneous band, index and liquidity changes group into one event", () => {
    const ev = diffSnapshots(
      point({ liquidity: 100_000, score: 48, band: "caution", marketCap: 200_000 }),
      point({ liquidity: 60_000, score: 65, band: "high", marketCap: 90_000, hourBucket: 101, capturedAt: 363_600 }),
      DEFAULT_PREFS,
    );
    const grouped = groupEvents(ev);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.reasons.map((r) => r.kind).sort())
      .toEqual(["band", "liquidity", "score"]);
    expect(grouped[0]?.key).toBe(`${"0x" + "a".repeat(40)}|101`);
    // Evidence carries before/after for the panel.
    const liq = grouped[0]?.reasons.find((r) => r.kind === "liquidity");
    expect(liq?.evidence?.[0]).toEqual({ label: "Liquidity", before: "$100.0k", after: "$60.0k" });
  });

  test("same ticker, different contract never groups together", () => {
    const a = diffSnapshots(point(), point({ score: 65, band: "high", hourBucket: 101 }), DEFAULT_PREFS);
    const b = diffSnapshots(
      point({ address: "0x" + "c".repeat(40) }),
      point({ address: "0x" + "c".repeat(40), score: 65, band: "high", hourBucket: 101 }),
      DEFAULT_PREFS,
    );
    expect(groupEvents([...a, ...b])).toHaveLength(2);
  });

  test("liquidity threshold is inclusive: 1000 -> 700 fires at 30%, 701 does not", () => {
    const base = point({ liquidity: 1_000, marketCap: 5_000 });
    const fires = diffSnapshots(base, point({ liquidity: 700, marketCap: 3_000 }), DEFAULT_PREFS);
    expect(fires.some((e) => e.kind === "liquidity")).toBe(true);
    const quiet = diffSnapshots(base, point({ liquidity: 701, marketCap: 3_000 }), DEFAULT_PREFS);
    expect(quiet.some((e) => e.kind === "liquidity")).toBe(false);
    // Zero or missing starting liquidity invents no percentage.
    expect(diffSnapshots(point({ liquidity: 0 }), point({ liquidity: 0 }), DEFAULT_PREFS)
      .some((e) => e.kind === "liquidity")).toBe(false);
  });

  test("presets match the kit and summarize in words", () => {
    expect(RULE_PRESETS.essential.config.scoreMove).toBe(10);
    expect(RULE_PRESETS.essential.config.liquidityDropPct).toBe(30);
    expect(RULE_PRESETS.strict.config.scoreMove).toBe(5);
    expect(summarizeRule(RULE_PRESETS["hook-watch"].config))
      .toEqual(["Effective fee rises", "Hook setting changes"]);
    expect(summarizeRule(RULE_PRESETS["creator-watch"].config))
      .toEqual(["New launch from creator"]);
  });

  test("directional rules ignore improvements and fee falls", () => {
    const essential = RULE_PRESETS.essential.config;
    const improved = diffSnapshots(
      point({ score: 65, band: "high", effectiveFeeBps: 900 }),
      point({ score: 40, band: "caution", effectiveFeeBps: 200, hourBucket: 101 }),
      essential,
    );
    expect(improved).toEqual([]);
    const worsened = diffSnapshots(
      point({ effectiveFeeBps: 100 }),
      point({ effectiveFeeBps: 300, hourBucket: 101 }),
      essential,
    );
    expect(worsened.map((e) => e.kind)).toEqual(["fee"]);
    // Fee going unknown is not a rise.
    expect(diffSnapshots(point(), point({ effectiveFeeBps: null, hourBucket: 101 }), essential))
      .toEqual([]);
  });

  test("zero thresholds disable index and liquidity conditions", () => {
    const hookWatch = RULE_PRESETS["hook-watch"].config;
    const ev = diffSnapshots(
      point({ liquidity: 50_000 }),
      point({ liquidity: 5_000, score: 90, band: "extreme", marketCap: 10_000, hourBucket: 101 }),
      hookWatch,
    );
    expect(ev).toEqual([]);
  });

  test("configAt: no retroactive rule, edits apply from their instant", () => {
    const revisions = [
      { from: 1_000, config: RULE_PRESETS.essential.config },
      { from: 2_000, config: RULE_PRESETS.strict.config },
    ];
    expect(configAt(revisions, 999)).toBeNull();
    expect(configAt(revisions, 1_500)?.scoreMove).toBe(10);
    expect(configAt(revisions, 2_500)?.scoreMove).toBe(5);
  });

  test("pause intervals suppress only their window; global gaps differ", () => {
    const pauses = [
      { from: 100, to: 200 },
      { from: 300, to: 400, mode: "global" as const },
      { from: 500, to: null },
    ];
    expect(inPause(pauses, 150)).toBe(true);
    expect(inPause(pauses, 200)).toBe(false);
    expect(inPause(pauses, 350)).toBe(false);
    expect(inGlobalInterval(pauses, 350)).toBe(true);
    expect(inPause(pauses, 999_999)).toBe(true);
  });

  test("seriesEventsResolved honours per-transition prefs and suppression", () => {
    const points = [
      point({ hourBucket: 100, capturedAt: 360_000, score: 40 }),
      point({ hourBucket: 101, capturedAt: 363_600, score: 55, band: "caution" }),
      point({ hourBucket: 102, capturedAt: 367_200, score: 75, band: "high" }),
    ];
    // Paused for the second transition only.
    const ev = seriesEventsResolved(points, (at) =>
      at === 367_200 ? null : DEFAULT_PREFS);
    expect(ev.map((e) => e.kind)).toEqual(["score"]);
    expect(ev[0]?.at).toBe(363_600);
  });

  test("dry run evaluates without events for quiet pairs and flags held moves", () => {
    const quiet = evaluateRule(point(), point({ hourBucket: 101 }), RULE_PRESETS.strict.config);
    expect(quiet.matched).toEqual([]);
    expect(quiet.held).toBe(false);
    const held = evaluateRule(
      point({ liquidity: 1_705_920, marketCap: 2_000_000, volume24h: 820_000, trades24h: 3_700, score: 4, band: "lower" }),
      point({ liquidity: 296_115, marketCap: 1_950_000, volume24h: 790_000, trades24h: 3_600, score: 16, band: "lower", hourBucket: 101 }),
      RULE_PRESETS.essential.config,
    );
    expect(held.held).toBe(true);
    expect(held.matched).toEqual([]);
  });

  test("unknown hook setting stays unknown in evidence", () => {
    const ev = diffSnapshots(
      point({ hooks: { antiSnipe: true } }),
      point({ hooks: {}, hourBucket: 101 }),
      DEFAULT_PREFS,
    );
    const hooks = ev.find((e) => e.kind === "hooks");
    expect(hooks?.evidence).toContainEqual(
      { label: "Anti-snipe", before: "On", after: "Unknown" });
  });
});

describe("timeline verification: unverified points excluded, evidence kept", () => {
  // HOOKIT/HKT market context shared by both observed glitches.
  const hkt = (over: Partial<SnapshotPoint> = {}): SnapshotPoint => point({
    name: "HOOKIT", ticker: "HKT", band: "lower",
    marketCap: 2_000_000, volume24h: 820_000, trades24h: 3_700, ...over,
  });
  const reportFor = (points: SnapshotPoint[]): string => {
    const last = points[points.length - 1]!;
    return buildReport({
      name: "HOOKIT", ticker: "HKT", address: last.address,
      creator: last.creator, score: last.score, band: last.band,
      coverage: last.coverage, unknowns: [], flags: [],
      marketCap: last.marketCap, liquidity: last.liquidity,
      volume24h: last.volume24h, trades24h: last.trades24h ?? 0,
      change24h: 0, effectiveFeeBps: last.effectiveFeeBps,
      creatorLaunches: 1, scoringVersion: "2.1.0",
      snapshotAt: last.capturedAt, breakdown: [],
      timeline: reportTimelinePoints(points),
      events: seriesEvents(points, DEFAULT_PREFS)
        .map((e) => ({ at: e.at, title: e.title, detail: e.detail })),
    });
  };

  test("HOOKIT reversed glitch: $1.54M / index-2 spike excluded from timeline and report range", () => {
    // 2026-12-25: $294.5k → $1.54M (+422%, index 2) → back to ~$298k.
    const points = [
      hkt({ hourBucket: 100, capturedAt: 360_000, score: 13, liquidity: 294_500 }),
      hkt({ hourBucket: 101, capturedAt: 363_600, score: 2, liquidity: 1_540_000 }),
      hkt({ hourBucket: 102, capturedAt: 367_200, score: 13, liquidity: 298_000 }),
      hkt({ hourBucket: 103, capturedAt: 370_800, score: 13, liquidity: 295_000 }),
    ];
    const classified = classifyTimelinePoints(points);
    expect(classified.map((c) => c.verification))
      .toEqual(["verified", "unverified", "verified", "verified"]);
    expect(classified[1]?.unverifiedReason).toBe("reversed-glitch");
    // Raw point is kept as evidence, not deleted.
    expect(classified[1]?.point.liquidity).toBe(1_540_000);
    // Honest info event stays; no collapse/index alert.
    const ev = seriesEvents(points, DEFAULT_PREFS);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.kind).toBe("unverified");
    expect(ev[0]?.title).toContain("glitch");
    const md = reportFor(points);
    expect(md).toContain("3 verified hourly snapshots");
    expect(md).toContain("Index 13 (complete coverage) → 13 (complete coverage)");
    expect(md).toContain("Liquidity $294.5k → $295.0k");
    expect(md).not.toContain("Index 13 (complete coverage) → 2");
    // Evidence remains visible with coverage beside the score.
    expect(md).toContain("1 unverified discontinuity snapshot excluded");
    expect(md).toContain("reported liquidity $1.54M, index 2 (complete coverage), marked unverified");
    expect(md).toContain("data glitch");
  });

  test("confirmed level shift (correction): superseded $1.71M / index-4 point excluded, held level charted", () => {
    // 2026-12-24: $1,705,920 (index 4) → $296,115 → $283,000 →
    // $290,000 held at dense cadence, market stable, the earlier
    // figure was inflated aggregation.
    const points = [
      hkt({ hourBucket: 100, capturedAt: 360_000, score: 4, liquidity: 1_705_920 }),
      hkt({ hourBucket: 101, capturedAt: 363_600, score: 16, liquidity: 296_115, marketCap: 1_950_000 }),
      hkt({ hourBucket: 102, capturedAt: 367_200, score: 17, liquidity: 283_000, marketCap: 1_920_000 }),
      hkt({ hourBucket: 103, capturedAt: 370_800, score: 17, liquidity: 290_000, marketCap: 1_910_000 }),
    ];
    const classified = classifyTimelinePoints(points);
    expect(classified.map((c) => c.verification))
      .toEqual(["unverified", "verified", "verified", "verified"]);
    expect(classified[0]?.unverifiedReason).toBe("superseded-by-correction");
    const md = reportFor(points);
    expect(md).toContain("3 verified hourly snapshots");
    expect(md).toContain("Index 16 (complete coverage) → 17 (complete coverage)");
    expect(md).toContain("Liquidity $296.1k → $290.0k");
    expect(md).not.toContain("Index 4 (complete coverage) →");
    expect(md).toContain("reported liquidity $1.71M, index 4 (complete coverage), marked unverified");
    expect(md).toContain("data correction");
  });

  test("correction excludes the whole contiguous superseded level, not just one point", () => {
    const points = [
      hkt({ hourBucket: 99, capturedAt: 356_400, score: 4, liquidity: 1_690_000 }),
      hkt({ hourBucket: 100, capturedAt: 360_000, score: 4, liquidity: 1_705_920 }),
      hkt({ hourBucket: 101, capturedAt: 363_600, score: 16, liquidity: 296_115, marketCap: 1_950_000 }),
      hkt({ hourBucket: 102, capturedAt: 367_200, score: 17, liquidity: 283_000, marketCap: 1_920_000 }),
      hkt({ hourBucket: 103, capturedAt: 370_800, score: 17, liquidity: 290_000, marketCap: 1_910_000 }),
    ];
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["unverified", "unverified", "verified", "verified", "verified"]);
    expect(reportFor(points)).toContain("2 unverified discontinuity snapshots excluded");
  });

  test("confirmed collapse: level held and market fell, so every point stays verified and charted", () => {
    const points = [
      hkt({ hourBucket: 100, capturedAt: 360_000, score: 4, liquidity: 1_705_920 }),
      hkt({ hourBucket: 101, capturedAt: 363_600, score: 16, liquidity: 296_115, marketCap: 1_950_000 }),
      hkt({
        hourBucket: 102, capturedAt: 367_200, score: 48, band: "caution",
        liquidity: 280_000, marketCap: 800_000, volume24h: 300_000, trades24h: 1_400,
      }),
    ];
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "verified", "verified"]);
    const md = reportFor(points);
    expect(md).toContain("3 verified hourly snapshots");
    expect(md).toContain("Index 4 (complete coverage) → 48 (complete coverage)");
    expect(md).toContain("Liquidity $1.71M → $280.0k");
    expect(md).not.toContain("marked unverified");
    expect(seriesEvents(points, DEFAULT_PREFS)
      .some((e) => e.kind === "liquidity" && e.severity === "alert")).toBe(true);
  });

  test("pending discontinuity at the latest capture is held unverified until confirmed", () => {
    const points = [
      hkt({ hourBucket: 100, capturedAt: 360_000, score: 13, liquidity: 294_500 }),
      hkt({ hourBucket: 101, capturedAt: 363_600, score: 13, liquidity: 296_000 }),
      hkt({ hourBucket: 102, capturedAt: 367_200, score: 2, liquidity: 1_540_000 }),
    ];
    const classified = classifyTimelinePoints(points);
    expect(classified.map((c) => c.verification))
      .toEqual(["verified", "verified", "unverified"]);
    expect(classified[2]?.unverifiedReason).toBe("awaiting-confirmation");
    const md = reportFor(points);
    expect(md).toContain("Index 13 (complete coverage) → 13 (complete coverage)");
    expect(md).toContain("Liquidity $294.5k → $296.0k");
    expect(md).toContain("not yet confirmed");
  });

  test("combined HOOKIT series: both glitch points excluded, range uses verified points only", () => {
    const points = [
      hkt({ hourBucket: 100, capturedAt: 360_000, score: 4, liquidity: 1_705_920 }),
      hkt({ hourBucket: 101, capturedAt: 363_600, score: 16, liquidity: 296_115, marketCap: 1_950_000 }),
      hkt({ hourBucket: 102, capturedAt: 367_200, score: 13, liquidity: 294_500, marketCap: 1_940_000 }),
      hkt({ hourBucket: 103, capturedAt: 370_800, score: 13, liquidity: 297_000, marketCap: 1_942_000 }),
      hkt({ hourBucket: 104, capturedAt: 374_400, score: 2, liquidity: 1_540_000, marketCap: 1_945_000 }),
      hkt({ hourBucket: 105, capturedAt: 378_000, score: 13, liquidity: 298_000, marketCap: 1_950_000 }),
    ];
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["unverified", "verified", "verified", "verified", "unverified", "verified"]);
    const md = reportFor(points);
    expect(md).toContain("Index 16 (complete coverage) → 13 (complete coverage)");
    expect(md).not.toContain("Index 4 → 13");
    expect(md).toContain("2 unverified discontinuity snapshots excluded");
  });
});

describe("liquidity oscillation guard (HOOKIT 2026-12-25 cycle 3)", () => {
  // Exact live sequence: $300.9k, $732.8k (reversed glitch), $290.5k,
  // $296.9k, $303.0k, then $1.25M, then $958.7k. The old guard
  // accepted the two inflated points, marked the three stable points
  // superseded, improved the index 13 → 7, and the report claimed
  // liquidity up to $958.7k. External sources put real HKT liquidity
  // near $226–286k.
  const hkt = (over: Partial<SnapshotPoint> = {}): SnapshotPoint => point({
    name: "HOOKIT", ticker: "HKT", band: "lower",
    marketCap: 1_950_000, volume24h: 800_000, trades24h: 3_650, ...over,
  });
  const seq = (rows: [number, number][]): SnapshotPoint[] =>
    rows.map(([liquidity, score], idx) => hkt({
      hourBucket: 100 + idx, capturedAt: 360_000 + idx * 3600,
      liquidity, score,
    }));
  const HOOKIT: [number, number][] = [
    [300_900, 13], [732_800, 9], [290_500, 13], [296_900, 13],
    [303_000, 13], [1_250_000, 5], [958_700, 7],
  ];
  const TIMELINE_PREFS = {
    scoreMove: 8, liquidityDropPct: 25, bandChange: true,
    feeChange: true, hookChange: true, newCreatorLaunch: false,
  };

  test("exact HOOKIT sequence: stable run stays verified, two inflated prints unverified", () => {
    const points = seq(HOOKIT);
    const classified = classifyTimelinePoints(points);
    expect(classified.map((c) => c.verification)).toEqual([
      "verified", "unverified", "verified", "verified", "verified",
      "unverified", "unverified",
    ]);
    expect(classified[1]?.unverifiedReason).toBe("reversed-glitch");
    expect(classified[5]?.unverifiedReason).toBe("oscillation-unverified");
    expect(classified[6]?.unverifiedReason).toBe("oscillation-unverified");
    // Raw inflated points kept as evidence, never deleted.
    expect(classified[6]?.point.liquidity).toBe(958_700);
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.reportedLiquidity).toBe(958_700);
    expect(stability.effectiveLiquidity).toBe(303_000);
    expect(stability.lastStableLiquidity).toBe(303_000);
    expect(stability.candidateRun).toBe(2);
    expect(stability.required).toBe(12);
  });

  test("exact HOOKIT sequence: info event per episode incl. recent shifts, no false collapse", () => {
    const ev = seriesEvents(seq(HOOKIT), TIMELINE_PREFS);
    const unverified = ev.filter((e) => e.kind === "unverified");
    // Both the $732.8k glitch and the $1.25M oscillation shift list.
    expect(unverified).toHaveLength(2);
    expect(unverified[0]?.title).toContain("glitch");
    expect(unverified[0]?.detail).toContain("$732.8k");
    expect(unverified[1]?.title).toContain("oscillating");
    expect(unverified[1]?.detail).toContain("$1.25M");
    expect(unverified[1]?.detail).toContain("2 candidate snapshots");
    expect(unverified[1]?.detail).toContain("dense cadence");
    expect(unverified.every((e) => e.severity === "info")).toBe(true);
    // No collapse/index/band alert from either episode, including the
    // internal $1.25M → $958.7k step.
    expect(ev.some((e) => e.kind === "liquidity"
      || e.kind === "score" || e.kind === "band")).toBe(false);
  });

  test("exact HOOKIT sequence: report range uses verified points, inflated kept as evidence", () => {
    const points = seq(HOOKIT);
    const stability = liquidityStability(points);
    const md = buildReport({
      name: "HOOKIT", ticker: "HKT", address: points[0]!.address,
      creator: points[0]!.creator, score: 13, band: "lower",
      coverage: "complete", unknowns: [], flags: ["Liquidity unstable (unverified)"],
      marketCap: 1_950_000, liquidity: stability.effectiveLiquidity,
      reportedLiquidity: stability.reportedLiquidity,
      liquidityUnstable: true,
      volume24h: 800_000, trades24h: 3_650, change24h: 0,
      effectiveFeeBps: 200, creatorLaunches: 1, scoringVersion: "2.1.0",
      snapshotAt: points[points.length - 1]!.capturedAt,
      breakdown: [{
        label: "Liquidity depth", points: -8,
        detail: "$303.0k of pool liquidity. Reported liquidity $958.7k is unstable/unverified; scored on $303.0k.",
      }],
      timeline: reportTimelinePoints(points),
      events: seriesEvents(points, TIMELINE_PREFS)
        .sort((a, b) => b.at - a.at)
        .map((e) => ({ at: e.at, title: e.title, detail: e.detail })),
    });
    expect(md).toContain("Liquidity is unstable/unverified");
    expect(md).toContain("most recently reported $958.7k");
    expect(md).toContain("Index 13 (complete coverage) → 13 (complete coverage)");
    expect(md).toContain("Liquidity $300.9k → $303.0k");
    expect(md).not.toContain("→ $958.7k");
    expect(md).not.toContain("Index 13 (complete coverage) → 7");
    // Evidence retained with reasons.
    expect(md).toContain("3 unverified discontinuity snapshots excluded");
    expect(md).toContain("reported liquidity $732.8k");
    expect(md).toContain("reported liquidity $1.25M");
    expect(md).toContain("reported liquidity $958.7k, index 7");
    expect(md).toContain("oscillating between levels");
    expect(md).toContain("Liquidity oscillating, new level unverified");
  });

  test("dense inflated prints do not confirm each other (2026-12-27 reconciliation)", () => {
    const points = seq([...HOOKIT, [1_020_000, 7], [1_410_000, 7], [1_380_000, 7]]);
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.effectiveLiquidity).toBe(303_000);
    expect(classifyTimelinePoints(points).at(-1)?.verification).toBe("unverified");
  });

  test("24h sustained dense coverage at the new level accepts a rise", () => {
    const rows: [number, number][] = [[300_000, 13], [295_000, 13], [303_000, 13]];
    for (let k = 0; k < 25; k++) rows.push([1_250_000 + (k % 3) * 10_000, 5]);
    const points = seq(rows);
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(false);
    expect(stability.effectiveLiquidity).toBeGreaterThan(1_200_000);
  });

  test("sustained rise with a coverage gap over 2.5h does not accept", () => {
    const rows: [number, number][] = [[300_000, 13], [303_000, 13]];
    for (let k = 0; k < 13; k++) rows.push([1_250_000, 5]);
    const points = seq(rows).map((pt, idx) => idx >= 10
      ? { ...pt, hourBucket: pt.hourBucket + 12, capturedAt: pt.capturedAt + 12 * 3600 }
      : pt);
    expect(liquidityStability(points).unstable).toBe(true);
    expect(liquidityStability(points).effectiveLiquidity).toBe(303_000);
  });

  test("two inflated prints then a return: both glitch, rebound leg fires no collapse", () => {
    const points = seq([
      [300_000, 13], [295_000, 13], [303_000, 13],
      [1_250_000, 5], [958_700, 7], [298_000, 13], [295_000, 13],
    ]);
    const classified = classifyTimelinePoints(points);
    expect(classified.map((c) => c.verification)).toEqual([
      "verified", "verified", "verified", "unverified", "unverified",
      "verified", "verified",
    ]);
    expect(classified[3]?.unverifiedReason).toBe("reversed-glitch");
    expect(classified[4]?.unverifiedReason).toBe("reversed-glitch");
    const ev = seriesEvents(points, TIMELINE_PREFS);
    expect(ev.filter((e) => e.kind === "unverified")).toHaveLength(1);
    expect(ev.some((e) => e.kind === "liquidity"
      || e.kind === "score" || e.kind === "band")).toBe(false);
    expect(liquidityStability(points).unstable).toBe(false);
  });

  test("genuine sustained collapse still alerts and every point stays verified", () => {
    const points = [
      hkt({ hourBucket: 100, capturedAt: 360_000, liquidity: 300_000, score: 13 }),
      hkt({ hourBucket: 101, capturedAt: 363_600, liquidity: 295_000, score: 13 }),
      hkt({ hourBucket: 102, capturedAt: 367_200, liquidity: 303_000, score: 13 }),
      hkt({ hourBucket: 103, capturedAt: 370_800, liquidity: 100_000, score: 24 }),
      hkt({
        hourBucket: 104, capturedAt: 374_400, liquidity: 95_000, score: 48,
        band: "caution", marketCap: 800_000, volume24h: 300_000, trades24h: 1_400,
      }),
      hkt({
        hourBucket: 105, capturedAt: 378_000, liquidity: 90_000, score: 50,
        band: "caution", marketCap: 780_000, volume24h: 290_000, trades24h: 1_350,
      }),
    ];
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "verified", "verified",
        "verified", "verified", "verified"]);
    const ev = seriesEvents(points, DEFAULT_PREFS);
    const liq = ev.find((e) => e.kind === "liquidity");
    expect(liq?.severity).toBe("alert");
    expect(liq?.title).toContain("67%");
    expect(ev.some((e) => e.kind === "unverified")).toBe(false);
    expect(liquidityStability(points).unstable).toBe(false);
  });
});

describe("liquidity guard sparse cadence (HOOKIT 2026-12-26 regression)", () => {
  // Domain board: score 7 on $547.8k, no unstable flag. Denser
  // series: score 13 on $264.2k. Sparse refresh aliasing inflated
  // prints must hold the stable level, never accept on count alone.
  const hkt = (over: Partial<SnapshotPoint> = {}): SnapshotPoint => point({
    name: "HOOKIT", ticker: "HKT", band: "lower",
    marketCap: 1_950_000, volume24h: 800_000, trades24h: 3_650, ...over,
  });
  const at = (bucket: number, liquidity: number, score: number,
    capturedAt = bucket * 3600): SnapshotPoint =>
    hkt({ hourBucket: bucket, capturedAt, liquidity, score });

  test("three sparse inflated prints do not accept; stable level held", () => {
    const points = [
      at(100, 264_200, 13), at(101, 270_000, 13),
      at(106, 547_800, 7), at(112, 552_000, 7), at(120, 547_800, 7),
    ];
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "verified", "unverified", "unverified", "unverified"]);
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.reportedLiquidity).toBe(547_800);
    expect(stability.effectiveLiquidity).toBe(270_000);
    expect(stability.candidateRun).toBe(3);
    expect(stability.required).toBe(12);
  });

  test("inflated print after a gap over 6h still opens an episode", () => {
    const points = [at(100, 264_200, 13), at(109, 547_800, 7), at(118, 550_000, 7)];
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "unverified", "unverified"]);
    expect(liquidityStability(points).unstable).toBe(true);
    expect(liquidityStability(points).effectiveLiquidity).toBe(264_200);
  });

  test("sparse inflated prints then a return resolve as glitch, not correction", () => {
    const points = [
      at(100, 264_200, 13),
      at(105, 547_800, 7), at(111, 552_000, 7), at(117, 549_000, 7),
      at(123, 266_000, 13),
    ];
    const classified = classifyTimelinePoints(points);
    expect(classified.map((c) => c.verification))
      .toEqual(["verified", "unverified", "unverified", "unverified", "verified"]);
    expect(classified[1]?.unverifiedReason).toBe("reversed-glitch");
    expect(liquidityStability(points).unstable).toBe(false);
  });

  test("sparse prints followed by a dense triple still do not accept a rise", () => {
    const points = [
      at(100, 264_200, 13),
      at(106, 547_800, 7), at(112, 552_000, 7),
      at(113, 549_000, 7), at(114, 551_000, 7), at(115, 548_000, 7),
    ];
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "unverified", "unverified", "unverified", "unverified", "unverified"]);
    expect(liquidityStability(points).unstable).toBe(true);
    expect(liquidityStability(points).effectiveLiquidity).toBe(264_200);
  });

  test("one missed hourly refresh (bucket gap 2) still does not accept a rise on a triple", () => {
    const points = [
      at(100, 264_200, 13),
      at(101, 547_800, 7), at(103, 549_000, 7), at(104, 551_000, 7),
    ];
    expect(liquidityStability(points).unstable).toBe(true);
  });

  test("sparse-gap transitions still emit fee/hook/score events (live cadence)", () => {
    // Live refresh gaps are routinely 3-5 hour buckets; requiring
    // bucket+1 made HOOKIT's timeline show zero detected changes.
    const points = [
      point({ hourBucket: 100, capturedAt: 360_000 }),
      point({
        hourBucket: 105, capturedAt: 360_000 + 5 * 3600, score: 55,
        effectiveFeeBps: 900, hooks: { antiSnipe: false, maxTx: true },
      }),
    ];
    const ev = seriesEvents(points, DEFAULT_PREFS);
    expect(ev.map((e) => e.kind)).toEqual(["score", "fee", "hooks"]);
    expect(ev[0]?.detail).toContain("5 hours apart");
  });

  test("sparse-gap discontinuity episode emits its info event", () => {
    const points = [
      at(100, 300_900, 13), at(104, 1_250_000, 5), at(109, 958_700, 7),
    ];
    const ev = seriesEvents(points, {
      scoreMove: 8, liquidityDropPct: 25, bandChange: true,
      feeChange: true, hookChange: true, newCreatorLaunch: false,
    });
    expect(ev.filter((e) => e.kind === "unverified")).toHaveLength(1);
    expect(ev.some((e) => e.kind === "liquidity")).toBe(false);
  });

  test("sustained sparse drop accepts as correction; inflated prior superseded", () => {
    // Live HOOKIT 2026-12-25: $2.37M then $303k/$306k/$308k over
    // 12.7h sparse. Dense-only acceptance left the stable level
    // unverified and the inflated point verified.
    const points = [
      at(100, 2_378_073, 2), at(103, 303_467, 13),
      at(107, 306_684, 13), at(112, 308_416, 13),
    ];
    const classified = classifyTimelinePoints(points);
    expect(classified.map((c) => c.verification))
      .toEqual(["unverified", "verified", "verified", "verified"]);
    expect(classified[0]?.unverifiedReason).toBe("superseded-by-correction");
    expect(liquidityStability(points).unstable).toBe(false);
  });

  test("three rapid prints spanning under 90 minutes do not accept", () => {
    const base = 101 * 3600;
    const points = [
      at(100, 264_200, 13),
      at(101, 547_800, 7, base + 3500),
      at(102, 549_000, 7, base + 3700),
      at(103, 551_000, 7, base + 7300),
    ];
    // Span 3800s < 90min despite bucket gaps of 1.
    expect(liquidityStability(points).unstable).toBe(true);
    expect(liquidityStability(points).effectiveLiquidity).toBe(264_200);
  });
});

describe("liquidity rise guard (2026-12-27 audit, HKT live series)", () => {
  // Live board timeline: $251k (score 13) -> $2.02M (score 2) while
  // FDV rose $5.10M -> $7.91M (+55%). The market-stability gate hid
  // the inflated print and it classified verified. External main
  // pool liquidity was ~$350k throughout.
  const hkt = (over: Partial<SnapshotPoint> = {}): SnapshotPoint => point({
    name: "HOOKIT", ticker: "HKT", band: "lower",
    volume24h: 271_441, trades24h: 6_000, ...over,
  });
  const at = (bucket: number, liquidity: number, marketCap: number,
    score: number): SnapshotPoint => hkt({
      hourBucket: bucket, capturedAt: bucket * 3600,
      liquidity, marketCap, score,
    });

  test("inflated rise during an FDV pump is held, scoring capped at last stable", () => {
    const points = [
      at(100, 251_443, 5_104_395, 13),
      at(101, 2_023_219, 7_912_596, 2),
    ];
    expect(liquidityDiscontinuity(points[0]!, points[1]!)?.direction).toBe("rise");
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.effectiveLiquidity).toBe(251_443);
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "unverified"]);
  });

  test("a second inflated print during the pump does not confirm the rise", () => {
    const points = [
      at(100, 251_443, 5_104_395, 13),
      at(101, 2_023_219, 7_912_596, 2),
      at(102, 1_900_000, 9_000_000, 2),
      at(103, 1_950_000, 9_400_000, 2),
    ];
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.effectiveLiquidity).toBe(251_443);
  });

  test("1.8x intermediate scope level is held (2026-12-26 $308k -> $555k)", () => {
    const points = [
      at(100, 308_416, 7_642_903, 13),
      at(101, 555_801, 6_272_539, 7),
    ];
    expect(liquidityDiscontinuity(points[0]!, points[1]!)?.direction).toBe("rise");
    expect(liquidityStability(points).effectiveLiquidity).toBe(308_416);
  });

  test("rise under 1.5x and halving-with-crash behaviour are unchanged", () => {
    expect(liquidityDiscontinuity(
      at(100, 300_000, 5_000_000, 13), at(101, 440_000, 5_100_000, 12),
    )).toBeNull();
    // Drop with FDV crash still alerts as collapse, not held.
    expect(liquidityDiscontinuity(
      at(100, 300_000, 5_000_000, 13), at(101, 100_000, 2_000_000, 48),
    )).toBeNull();
  });
});

describe("cumulative liquidity rise guard (2026-12-27 audit residual)", () => {
  // Steps each under 1.5x used to accumulate unheld: the path to an
  // inflated level mattered more than the level. Crossing 1.5x of
  // an anchor within 48h now opens the same rise episode a single
  // 1.5x step would.
  const seq = (rows: [number, number][]): SnapshotPoint[] =>
    rows.map(([liquidity, score], idx) => point({
      hourBucket: 100 + idx, capturedAt: (100 + idx) * 3600,
      liquidity, score, marketCap: 1_000_000,
      volume24h: 100_000, trades24h: 1_000,
    }));

  test("1.4x steps crossing 1.5x cumulative are held, capped at last verified", () => {
    const points = seq([[100_000, 40], [140_000, 38], [196_000, 20]]);
    // No single step is a discontinuity.
    expect(liquidityDiscontinuity(points[1]!, points[2]!)).toBeNull();
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "verified", "unverified"]);
    expect(classifyTimelinePoints(points)[2]?.unverifiedReason)
      .toBe("awaiting-confirmation");
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.reportedLiquidity).toBe(196_000);
    expect(stability.effectiveLiquidity).toBe(140_000);
    expect(stability.candidateRun).toBe(1);
    expect(stability.required).toBe(12);
    const ev = seriesEvents(points, DEFAULT_PREFS);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.kind).toBe("unverified");
    expect(ev[0]?.title).toContain("Cumulative liquidity rise unverified");
    expect(ev[0]?.detail).toContain("$100.0k → $196.0k (+96%)");
    expect(ev[0]?.detail).toContain("38 → 20");
    expect(ev[0]?.evidence).toContainEqual(
      { label: "Liquidity (cumulative)", before: "$100.0k", after: "$196.0k" });
  });

  test("continued gradual rise chains episodes; cap stays frozen", () => {
    const points = seq([
      [100_000, 40], [140_000, 38], [196_000, 30],
      [274_000, 24], [384_000, 18],
    ]);
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "verified", "unverified", "unverified", "unverified"]);
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.effectiveLiquidity).toBe(140_000);
    const ev = seriesEvents(points, DEFAULT_PREFS);
    expect(ev.filter((e) => e.kind === "unverified")).toHaveLength(2);
    expect(ev.some((e) => e.kind === "score" || e.kind === "band"
      || e.kind === "liquidity")).toBe(false);
  });

  test("below 1.5x cumulative stays verified; exactly 1.5x is held", () => {
    const under = seq([[100_000, 40], [120_000, 38], [144_000, 36]]);
    expect(classifyTimelinePoints(under).map((c) => c.verification))
      .toEqual(["verified", "verified", "verified"]);
    expect(liquidityStability(under).unstable).toBe(false);
    expect(liquidityStability(under).effectiveLiquidity).toBe(144_000);
    const atBar = seq([[100_000, 40], [125_000, 38], [150_000, 30]]);
    expect(liquidityStability(atBar).unstable).toBe(true);
    expect(liquidityStability(atBar).effectiveLiquidity).toBe(125_000);
  });

  test("a dip inside the ramp does not reset the anchor", () => {
    const points = seq([
      [100_000, 40], [140_000, 38], [120_000, 39], [165_000, 28],
    ]);
    expect(liquidityStability(points).unstable).toBe(true);
    expect(liquidityStability(points).effectiveLiquidity).toBe(120_000);
  });

  test("an FDV/volume pump does not corroborate a cumulative rise", () => {
    const points = seq([[100_000, 40], [140_000, 38], [196_000, 20]])
      .map((pt, idx) => ({
        ...pt, marketCap: 1_000_000 * (1 + idx * 0.5),
        volume24h: 100_000 * (1 + idx), trades24h: 1_000 * (1 + idx),
      }));
    expect(liquidityStability(points).unstable).toBe(true);
    expect(liquidityStability(points).effectiveLiquidity).toBe(140_000);
  });

  test("24h sustained dense coverage accepts a cumulative rise; ramp stays verified", () => {
    const rows: [number, number][] = [[100_000, 40], [140_000, 38]];
    for (let k = 0; k < 26; k++) rows.push([196_000 + (k % 3) * 2_000, 20]);
    const points = seq(rows);
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(false);
    expect(stability.effectiveLiquidity).toBe(points[points.length - 1]!.liquidity);
    // Genuine growth: neither the ramp nor the accepted level is
    // marked superseded/unverified.
    expect(classifyTimelinePoints(points)
      .every((c) => c.verification === "verified")).toBe(true);
    const ev = seriesEvents(points, DEFAULT_PREFS);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.title).toContain("Cumulative liquidity rise confirmed");
  });

  test("sparse crossing then 24h dense coverage still accepts", () => {
    const at = (bucket: number, liquidity: number): SnapshotPoint => point({
      hourBucket: bucket, capturedAt: bucket * 3600, liquidity,
      score: 20, marketCap: 1_000_000, volume24h: 100_000, trades24h: 1_000,
    });
    const points = [at(100, 100_000), at(101, 140_000), at(102, 196_000),
      at(110, 198_000)];
    for (let b = 111; b <= 135; b++) points.push(at(b, 198_000));
    expect(liquidityStability(points).unstable).toBe(false);
    expect(liquidityStability(points).effectiveLiquidity).toBe(198_000);
  });

  test("return to the prior level resolves as glitch; rebound stays quiet", () => {
    const points = seq([
      [100_000, 40], [140_000, 38], [196_000, 20],
      [135_000, 38], [138_000, 38],
    ]);
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "verified", "unverified", "verified", "verified"]);
    expect(classifyTimelinePoints(points)[2]?.unverifiedReason)
      .toBe("reversed-glitch");
    expect(liquidityStability(points).unstable).toBe(false);
    const ev = seriesEvents(points, DEFAULT_PREFS);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.title).toContain("glitch");
  });

  test("a second cumulative rise after a reversal is oscillation", () => {
    const points = seq([
      [100_000, 40], [140_000, 38], [196_000, 20],
      [135_000, 38], [189_000, 22],
    ]);
    const classified = classifyTimelinePoints(points);
    expect(classified.at(-1)?.verification).toBe("unverified");
    expect(classified.at(-1)?.unverifiedReason).toBe("oscillation-unverified");
    expect(liquidityStability(points).effectiveLiquidity).toBe(135_000);
    const ev = seriesEvents(points, DEFAULT_PREFS);
    expect(ev.at(-1)?.title).toContain("oscillating, cumulative rise");
  });

  test("gradual ramp from under $10k is caught via a >=$10k anchor", () => {
    const points = seq([
      [9_000, 60], [12_600, 55], [17_640, 50], [24_696, 42],
    ]);
    expect(classifyTimelinePoints(points).map((c) => c.verification))
      .toEqual(["verified", "verified", "verified", "unverified"]);
    expect(liquidityStability(points).effectiveLiquidity).toBe(17_640);
    // Documented residual: a single jump from under $10k stays
    // exempt (launch pools start ~$5k; no calibrated lower floor).
    const jump = seq([[9_000, 60], [40_000, 35]]);
    expect(liquidityDiscontinuity(jump[0]!, jump[1]!)).toBeNull();
    expect(liquidityStability(jump).unstable).toBe(false);
  });

  test("anchor window is 48h: sparse ramp inside it held, older anchor ignored", () => {
    const at = (bucket: number, liquidity: number): SnapshotPoint => point({
      hourBucket: bucket, capturedAt: bucket * 3600, liquidity,
      score: 30, marketCap: 1_000_000, volume24h: 100_000, trades24h: 1_000,
    });
    const inside = [at(100, 100_000), at(120, 140_000), at(140, 196_000)];
    expect(liquidityStability(inside).unstable).toBe(true);
    expect(liquidityStability(inside).effectiveLiquidity).toBe(140_000);
    const outside = [at(100, 100_000), at(130, 140_000), at(151, 196_000)];
    expect(liquidityStability(outside).unstable).toBe(false);
  });

  test("coverage-insufficient intermediate no longer breaks the ramp", () => {
    const points = seq([[100_000, 40], [140_000, 38], [196_000, 20]]);
    points[1] = { ...points[1]!, coverage: "insufficient" };
    const stability = liquidityStability(points);
    expect(stability.unstable).toBe(true);
    expect(stability.effectiveLiquidity).toBe(140_000);
  });
});
