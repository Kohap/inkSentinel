import { describe, expect, test } from "bun:test";
import {
  formatReconciliationSummary,
  heartbeatStatus,
  liquidityProvenance,
  publicationCacheKey,
  publicationIdentity,
  reconcileSummary,
} from "./provenance";

const T0 = 1_800_000_000; // fixed clock, epoch seconds

describe("liquidity scope label", () => {
  test("HKT-like mismatch: reported vs last-stable vs scoring input", () => {
    // HOOKIT/HKT shape: inflated reported level, guard holds scoring
    // at the last stable verified level.
    const p = liquidityProvenance({
      reportedLiquidity: 1_705_920,
      lastStableLiquidity: 296_115,
      scoringLiquidity: 296_115,
      unstable: true,
    });
    expect(p.scope).toBe("hookit-reported-pool");
    expect(p.scopeLabel).toBe("Hookit-reported pool liquidity");
    expect(p.scopeNote).toContain("not an all-pool aggregate");
    expect(p.mismatch).toBe(true);
    expect(p.conservative).toBe(true);
    expect(p.reportedLiquidity).toBe(1_705_920);
    expect(p.lastStableLiquidity).toBe(296_115);
    expect(p.scoringLiquidity).toBe(296_115);
    expect(p.label).toContain("reported $1.71M");
    expect(p.label).toContain("scoring input $296.1k");
    expect(p.label).toContain("(conservative)");
    expect(p.detail).toContain("last stable verified level $296.1k");
    expect(p.detail).toContain("cannot improve the score");
  });

  test("agreeing figures are neither mismatch nor conservative", () => {
    const p = liquidityProvenance({
      reportedLiquidity: 50_000,
      lastStableLiquidity: 50_000,
      scoringLiquidity: 50_000,
    });
    expect(p.mismatch).toBe(false);
    expect(p.conservative).toBe(false);
    expect(p.label).toBe("Hookit-reported pool liquidity: $50.0k");
  });

  test("scoring above reported is a mismatch but not conservative", () => {
    const p = liquidityProvenance({
      reportedLiquidity: 10_000,
      scoringLiquidity: 90_000,
    });
    expect(p.mismatch).toBe(true);
    expect(p.conservative).toBe(false);
  });

  test("unreported liquidity stays unknown, zero stays zero", () => {
    const unknown = liquidityProvenance({});
    expect(unknown.reportedLiquidity).toBeNull();
    expect(unknown.scoringLiquidity).toBeNull();
    expect(unknown.conservative).toBe(false);
    expect(unknown.detail).toContain("No liquidity was reported");

    const zero = liquidityProvenance({
      reportedLiquidity: 0, scoringLiquidity: 0,
    });
    expect(zero.reportedLiquidity).toBe(0);
    expect(zero.mismatch).toBe(false);

    const invalid = liquidityProvenance({
      reportedLiquidity: Number.NaN, scoringLiquidity: -5,
    });
    expect(invalid.reportedLiquidity).toBeNull();
    expect(invalid.scoringLiquidity).toBeNull();
  });
});

describe("publication snapshot identity and cache key", () => {
  test("explicit ID + version form a stable cache key", () => {
    const input = { snapshotId: "snap-42", scoringVersion: "2.1.0" };
    expect(publicationCacheKey(input)).toBe(
      "inksentinel:publication:snap-42:scoring:2.1.0",
    );
    expect(publicationCacheKey(input)).toBe(publicationCacheKey({ ...input }));
  });

  test("new snapshot or new scoring version busts the cache key", () => {
    const base = publicationCacheKey({ snapshotId: "snap-42", scoringVersion: "2.1.0" });
    expect(publicationCacheKey({ snapshotId: "snap-43", scoringVersion: "2.1.0" }))
      .not.toBe(base);
    expect(publicationCacheKey({ snapshotId: "snap-42", scoringVersion: "2.2.0" }))
      .not.toBe(base);
  });

  test("ID derives deterministically from bucket + capture time", () => {
    const identity = publicationIdentity({
      capturedAt: T0, scoringVersion: "2.1.0",
    });
    expect(identity.bucket).toBe(Math.floor(T0 / 3600));
    expect(identity.snapshotId).toBe(`snap-${Math.floor(T0 / 3600)}-${T0}`);
    expect(identity.cacheKey).toContain(identity.snapshotId!);
    expect(identity.label).toContain("scoring v2.1.0");
  });

  test("no identity supplied means no invented ID and no cache key", () => {
    const identity = publicationIdentity({ scoringVersion: "2.1.0" });
    expect(identity.snapshotId).toBeNull();
    expect(identity.cacheKey).toBeNull();
    expect(identity.label).toBe("Snapshot identity unknown");
  });

  test("missing version reads unknown, never the current version", () => {
    const identity = publicationIdentity({ snapshotId: "snap-42" });
    expect(identity.version).toBe("unknown");
    expect(identity.cacheKey).toBe(
      "inksentinel:publication:snap-42:scoring:unknown",
    );
  });
});

describe("service heartbeat state", () => {
  const hourly = { service: "ingestion", cadenceSeconds: 3600 };

  test("fresh success is operational", () => {
    const s = heartbeatStatus({ ...hourly, lastSuccessAt: T0 }, T0 + 10 * 60);
    expect(s.state).toBe("operational");
    expect(s.degraded).toBe(false);
    expect(s.ageSec).toBe(600);
  });

  test("stale heartbeat expiry degrades operational -> delayed -> unavailable", () => {
    const beat = { ...hourly, lastSuccessAt: T0 };
    // Within cadence + 15m grace.
    expect(heartbeatStatus(beat, T0 + 75 * 60).state).toBe("operational");
    // Past grace, inside the 3-cadence delayed window.
    const delayed = heartbeatStatus(beat, T0 + 76 * 60);
    expect(delayed.state).toBe("delayed");
    expect(delayed.degraded).toBe(true);
    expect(heartbeatStatus(beat, T0 + 3 * 3600).state).toBe("delayed");
    // Past expiry: unavailable even though the process never reported
    // a failure — readers age the beat themselves.
    const stale = heartbeatStatus(beat, T0 + 3 * 3600 + 1);
    expect(stale.state).toBe("unavailable");
    expect(stale.degraded).toBe(true);
    expect(stale.reason).toContain("cannot declare itself healthy");
    expect(stale.unavailableAfter).toBe(T0 + 3 * 3600);
  });

  test("no beat is unknown; error without success is unavailable", () => {
    expect(heartbeatStatus(hourly, T0).state).toBe("unknown");
    expect(heartbeatStatus(null, T0).state).toBe("unknown");
    const failed = heartbeatStatus(
      { ...hourly, lastAttemptAt: T0, lastError: "feed timeout" }, T0,
    );
    expect(failed.state).toBe("unavailable");
    expect(failed.reason).toContain("feed timeout");
  });

  test("error after a fresh success degrades to delayed", () => {
    const s = heartbeatStatus(
      {
        ...hourly, lastSuccessAt: T0,
        lastAttemptAt: T0 + 600, lastError: "publish rejected",
      },
      T0 + 900,
    );
    expect(s.state).toBe("delayed");
    expect(s.reason).toContain("publish rejected");
  });

  test("snake_case DB row and ISO timestamps are accepted", () => {
    const s = heartbeatStatus(
      {
        service: "monitor",
        last_success_at: new Date(T0 * 1000).toISOString(),
        cadence_seconds: 3600,
      },
      T0 + 60,
    );
    expect(s.state).toBe("operational");
    expect(s.service).toBe("monitor");
  });

  test("future-dated beat beyond skew tolerance is unknown", () => {
    const s = heartbeatStatus({ ...hourly, lastSuccessAt: T0 + 3600 }, T0);
    expect(s.state).toBe("unknown");
    expect(s.ageSec).toBeNull();
  });
});

describe("reconciliation summary", () => {
  const launch = (i: number, over: Record<string, unknown> = {}) => ({
    address: `0x${String(i).padStart(40, "0")}`,
    ticker: `T${i}`,
    reportedLiquidity: 50_000,
    lastStableLiquidity: 50_000,
    scoringLiquidity: 50_000,
    ...over,
  });
  const event = (i: number, over: Record<string, unknown> = {}) => ({
    id: `ev-${i}`,
    address: `0x${String(i % 20).padStart(40, "0")}`,
    kind: i % 2 ? "score" : "liquidity",
    at: T0 + i * 60,
    ...over,
  });

  test("full 20-launch / 10-event sample reconciles complete", () => {
    const summary = reconcileSummary({
      launches: Array.from({ length: 20 }, (_, i) => launch(i)),
      events: Array.from({ length: 10 }, (_, i) => event(i)),
      publication: { snapshotId: "snap-42", scoringVersion: "2.1.0", capturedAt: T0 },
      heartbeats: [{ service: "ingestion", lastSuccessAt: T0, cadenceSeconds: 3600 }],
      nowSec: T0 + 300,
    });
    expect(summary.complete).toBe(true);
    expect(summary.problems).toEqual([]);
    expect(summary.launches.unique).toBe(20);
    expect(summary.launches.shortfall).toBe(0);
    expect(summary.events.unique).toBe(10);
    expect(summary.events.linkedToSampledLaunches).toBe(10);
    expect(summary.events.orphaned).toBe(0);
    expect(summary.events.byKind).toEqual({ liquidity: 5, score: 5 });
    expect(summary.publication?.cacheKey).toBe(
      "inksentinel:publication:snap-42:scoring:2.1.0",
    );
    expect(summary.heartbeats.byState.operational).toBe(1);
    expect(formatReconciliationSummary(summary)).toContain("COMPLETE");
  });

  test("counts duplicates, invalid, orphans, mismatch and truncation", () => {
    const launches = Array.from({ length: 22 }, (_, i) => launch(i));
    launches[1] = launch(0); // duplicate identity inside the sample
    launches[2] = { ticker: "NOID" } as ReturnType<typeof launch>; // invalid
    launches[3] = launch(3, {
      reportedLiquidity: 1_705_920,
      lastStableLiquidity: 296_115,
      scoringLiquidity: 296_115,
      liquidityUnstable: true,
    });
    launches[4] = launch(4, {
      reportedLiquidity: null, lastStableLiquidity: null, scoringLiquidity: null,
    });
    const events = Array.from({ length: 12 }, (_, i) => event(i));
    events[1] = event(0); // duplicate event id
    events[2] = event(2, { address: `0x${"f".repeat(40)}` }); // orphan

    const summary = reconcileSummary({ launches, events });
    expect(summary.complete).toBe(false);
    expect(summary.launches).toMatchObject({
      expected: 20, provided: 22, sampled: 20, truncated: 2,
      unique: 18, duplicates: 1, invalid: 1, shortfall: 2,
      liquidityMismatch: 1, liquidityConservative: 1,
      liquidityUnknown: 1, liquidityUnstable: 1,
    });
    expect(summary.events).toMatchObject({
      expected: 10, provided: 12, sampled: 10, truncated: 2,
      unique: 9, duplicates: 1, invalid: 0, shortfall: 1,
      linkedToSampledLaunches: 8, orphaned: 1,
    });
    expect(summary.problems.length).toBeGreaterThan(0);
    expect(formatReconciliationSummary(summary)).toContain("INCOMPLETE");
  });

  test("empty input invents nothing: zeros and full shortfall", () => {
    const summary = reconcileSummary({});
    expect(summary.complete).toBe(false);
    expect(summary.launches.unique).toBe(0);
    expect(summary.launches.shortfall).toBe(20);
    expect(summary.events.unique).toBe(0);
    expect(summary.events.shortfall).toBe(10);
    expect(summary.publication).toBeNull();
    expect(summary.heartbeats.total).toBe(0);
  });

  test("stale heartbeat inside a sample reads unavailable", () => {
    const summary = reconcileSummary({
      launches: Array.from({ length: 20 }, (_, i) => launch(i)),
      events: Array.from({ length: 10 }, (_, i) => event(i)),
      heartbeats: [{ service: "alerts", lastSuccessAt: T0, cadenceSeconds: 3600 }],
      nowSec: T0 + 4 * 3600,
    });
    expect(summary.heartbeats.byState.unavailable).toBe(1);
    expect(summary.heartbeats.services).toEqual([
      { service: "alerts", state: "unavailable" },
    ]);
  });

  test("malformed shapes throw instead of being guessed at", () => {
    expect(() => reconcileSummary(null as never)).toThrow(TypeError);
    expect(() => reconcileSummary({ launches: "nope" as never })).toThrow(TypeError);
  });
});
