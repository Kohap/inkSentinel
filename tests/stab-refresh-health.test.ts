// 48h stabilization Phase 2+3 (2026-12-31): refresh quarantine
// guards (elapsed time alone never authorizes publish), feed
// completeness/duplicate/missing/chronology validation, history
// integrity, freshness classification, public/admin health shapes
// and manual-refresh hardening helpers.
import { describe, expect, test } from "bun:test";
import {
  assertPublishGuards, corroborates, parseQuarantineRecord,
  PublishQuarantineError, validateFeed, validateHistoryRows,
  type QuarantineRecord,
} from "../scripts/refresh-lib";
import {
  buildAdminDiagnostics, buildPublicStatus, classifyFreshness,
  nextExpectedRefresh, parseQuarantineSummary, parseRefreshHealth,
  type HealthInputs,
} from "../functions/_lib/health";
import {
  decideManualRefresh, manualRefreshAudit, newManualRefreshState,
  recordManualAttempt, recordManualDispatch, requireAdminFresh,
  validRepoSlug,
} from "../functions/_lib/health-refresh";

const T0 = 1_800_000_000;
const existing = {
  count: 4600, volume24h: 1_200_000, trades24h: 14_000,
  fetchedAt: T0, insufficient: 15, liquidity: 5_000_000,
};
const healthyNext = {
  uniqueCount: 4610, volume24h: 1_210_000, trades24h: 14_100,
  insufficient: 15, liquidity: 5_050_000,
};

function quarantineRecord(
  overrides: Partial<QuarantineRecord> = {},
): QuarantineRecord {
  return {
    v: 1, observedAt: T0 + 3600, existingCount: existing.count,
    existingFetchedAt: existing.fetchedAt,
    candidate: { ...healthyNext, uniqueCount: 3500 },
    reasons: ["shrink"],
    ...overrides,
  };
}

describe("quarantine guards: age alone never authorizes", () => {
  test("healthy candidate publishes at any age", () => {
    expect(() => assertPublishGuards(existing, healthyNext, T0 + 600))
      .not.toThrow();
    expect(() => assertPublishGuards(
      existing, healthyNext, T0 + 72 * 3600)).not.toThrow();
  });

  test("shrink quarantines even after 72h stale (no age escape)", () => {
    const shrunk = { ...healthyNext, uniqueCount: 3500 };
    for (const at of [T0 + 600, T0 + 25 * 3600, T0 + 72 * 3600]) {
      expect(() => assertPublishGuards(existing, shrunk, at))
        .toThrow(PublishQuarantineError);
      expect(() => assertPublishGuards(existing, shrunk, at))
        .toThrow(/shrank/);
    }
  });

  test("coverage and activity collapse quarantine after 72h too", () => {
    expect(() => assertPublishGuards(existing,
      { ...healthyNext, insufficient: 900 }, T0 + 72 * 3600))
      .toThrow(/coverage/);
    expect(() => assertPublishGuards(existing,
      { ...healthyNext, volume24h: 1000, trades24h: 10 },
      T0 + 72 * 3600)).toThrow(/activity collapsed/);
  });

  test("truncated feed under 50% is a hard refusal, never corroborated", () => {
    const truncated = { ...healthyNext, uniqueCount: 2000 };
    const record = quarantineRecord({ candidate: truncated });
    let caught: unknown;
    try {
      assertPublishGuards(existing, truncated, T0 + 5400, record);
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(PublishQuarantineError);
    expect((caught as Error).message).toMatch(/50%/);
  });

  test("consistent re-observation one slot later corroborates", () => {
    const shrunk = { ...healthyNext, uniqueCount: 3510 };
    const record = quarantineRecord();
    expect(corroborates(record, existing, shrunk, T0 + 3600 + 1800))
      .toBe(true);
    expect(() => assertPublishGuards(
      existing, shrunk, T0 + 3600 + 1800, record)).not.toThrow();
  });

  test("too-soon, stale-record, changed-baseline and moving candidates do not corroborate", () => {
    const shrunk = { ...healthyNext, uniqueCount: 3510 };
    const record = quarantineRecord();
    // 5 minutes later is the same observation, not a second one.
    expect(corroborates(record, existing, shrunk, T0 + 3600 + 300))
      .toBe(false);
    // Record older than 12h is expired evidence.
    expect(corroborates(record, existing, shrunk, T0 + 3600 + 13 * 3600))
      .toBe(false);
    // Baseline moved: record judged against a different board.
    expect(corroborates(record,
      { ...existing, count: 4700 }, shrunk, T0 + 5400)).toBe(false);
    // Candidate still moving (still truncating).
    expect(corroborates(record, existing,
      { ...shrunk, uniqueCount: 3200 }, T0 + 5400)).toBe(false);
    expect(() => assertPublishGuards(existing,
      { ...shrunk, uniqueCount: 3200 }, T0 + 5400, record))
      .toThrow(PublishQuarantineError);
  });

  test("abnormal growth and activity explosion quarantine", () => {
    expect(() => assertPublishGuards(existing,
      { ...healthyNext, uniqueCount: 6000 }, T0 + 1800))
      .toThrow(/grew/);
    // Same growth after a long stall is within the scaled allowance.
    expect(() => assertPublishGuards(existing,
      { ...healthyNext, uniqueCount: 6000 }, T0 + 48 * 3600))
      .not.toThrow();
    expect(() => assertPublishGuards(existing,
      { ...healthyNext, volume24h: 50_000_000 }, T0 + 1800))
      .toThrow(/exploded/);
    expect(() => assertPublishGuards(existing,
      { ...healthyNext, liquidity: 500_000 }, T0 + 1800))
      .toThrow(/liquidity shifted/);
  });

  test("quarantine record round-trips and malformed records parse null", () => {
    const record = quarantineRecord();
    expect(parseQuarantineRecord(JSON.stringify(record))).toEqual(record);
    expect(parseQuarantineRecord("")).toBeNull();
    expect(parseQuarantineRecord("{nope")).toBeNull();
    expect(parseQuarantineRecord(JSON.stringify(
      { ...record, reasons: ["bogus"] }))).toBeNull();
    expect(parseQuarantineRecord(JSON.stringify(
      { ...record, candidate: { uniqueCount: -1 } }))).toBeNull();
  });
});

function pool(i: number, extra: Record<string, unknown> = {}) {
  return {
    contractAddress: `0x${i.toString(16).padStart(40, "0")}`,
    name: `Launch ${i}`, ticker: `L${i}`,
    liquidity: 10_000, marketCap: 20_000, volume24h: 100,
    trades24h: 5, launchedAt: 1_766_000_000, ...extra,
  };
}

describe("feed validation tightening", () => {
  test("paginated/incomplete feed metadata refuses", () => {
    const pools = Array.from({ length: 100 }, (_, i) => pool(i + 1));
    expect(() => validateFeed({ pools, total: 4600 })).toThrow(/incomplete/);
    expect(() => validateFeed({ pools, hasMore: true })).toThrow(/more pages/);
    expect(() => validateFeed({ pools, nextCursor: "abc" }))
      .toThrow(/more pages/);
    expect(validateFeed({ pools, total: 100 }).pools.length).toBe(100);
  });

  test("duplicate flood and missing-critical majority refuse", () => {
    const dupes = Array.from({ length: 100 }, () => pool(7));
    expect(() => validateFeed({ pools: dupes })).toThrow(/repeats/);
    const missing = Array.from({ length: 100 }, (_, i) =>
      pool(i + 1, { liquidity: null, marketCap: null }));
    expect(() => validateFeed({ pools: missing }))
      .toThrow(/missing liquidity/);
  });

  test("future-dated cohort and stale feed stamp refuse", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const future = Array.from({ length: 100 }, (_, i) =>
      pool(i + 1, { launchedAt: nowSec + 30 * 86_400 }));
    expect(() => validateFeed({ pools: future })).toThrow(/future-dated/);
    const pools = Array.from({ length: 10 }, (_, i) => pool(i + 1));
    expect(() => validateFeed({ pools, generatedAt: nowSec - 5 * 3600 }))
      .toThrow(/cached replay/);
    expect(() => validateFeed({ pools, generatedAt: nowSec + 3600 }))
      .toThrow(/future/);
  });

  test("history rows: duplicates and inconsistent stamps refuse", () => {
    const bucket = 500_000;
    const row = {
      address: pool(1).contractAddress, hour_bucket: bucket,
      captured_at: bucket * 3600 + 420, market_cap: 1, liquidity: 1,
      volume24h: 1, trades24h: 1, coverage: "complete",
    };
    expect(() => validateHistoryRows([row], [bucket])).not.toThrow();
    expect(() => validateHistoryRows([row, row], [bucket]))
      .toThrow(/duplicate/);
    expect(() => validateHistoryRows(
      [{ ...row, captured_at: bucket * 3600 + 99_999 }], [bucket]))
      .toThrow(/inconsistent/);
    expect(() => validateHistoryRows(
      [{ ...row, hour_bucket: bucket + 1 }], [bucket]))
      .toThrow(/inconsistent/);
  });
});

describe("freshness classification and next slot", () => {
  test("boundaries 45/60/90 minutes", () => {
    expect(classifyFreshness(0)).toBe("healthy");
    expect(classifyFreshness(45 * 60)).toBe("healthy");
    expect(classifyFreshness(45 * 60 + 1)).toBe("delayed");
    expect(classifyFreshness(60 * 60)).toBe("delayed");
    expect(classifyFreshness(60 * 60 + 1)).toBe("stale");
    expect(classifyFreshness(90 * 60)).toBe("stale");
    expect(classifyFreshness(90 * 60 + 1)).toBe("critical");
    expect(classifyFreshness(null)).toBe("unknown");
    expect(classifyFreshness(-5)).toBe("unknown");
  });

  test("next expected refresh is the next :07/:37 UTC", () => {
    const at = (h: number, m: number, s = 0) =>
      Date.UTC(2026, 11, 31, h, m, s) / 1000;
    expect(nextExpectedRefresh(at(7, 6))).toBe(at(7, 7));
    // Reaudit 12: inside a slot window the current slot is the
    // expected publish, not the following one.
    expect(nextExpectedRefresh(at(7, 7))).toBe(at(7, 7));
    expect(nextExpectedRefresh(at(7, 37))).toBe(at(7, 37));
    expect(nextExpectedRefresh(at(23, 59))).toBe(
      Date.UTC(2027, 0, 1, 0, 7) / 1000);
  });
});

function healthInputs(overrides: Partial<HealthInputs> = {}): HealthInputs {
  return {
    nowSec: T0 + 1800, fetchedAt: T0, launchesTracked: 4665,
    health: parseRefreshHealth(JSON.stringify({
      lastSuccessAt: T0, lastAttemptAt: T0, lastFailureAt: null,
      consecutiveFailures: 0, lastDurationSec: 75,
      lastPublished: 4665, quarantined: false,
    })),
    quarantine: null, indexerUpdatedAt: T0 + 1500, dbOk: true,
    proState: "operational", indexerBlockNumber: 64_000_000,
    ...overrides,
  };
}

describe("public status and admin diagnostics shapes", () => {
  test("public status carries no internal identifiers", () => {
    const status = buildPublicStatus(healthInputs());
    expect(status.state).toBe("healthy");
    expect(status.launchesTracked).toBe(4665);
    expect(status.quarantined).toBe(false);
    const json = JSON.stringify(status);
    for (const banned of [
      "bucket", "revision", "blockNumber", "adminId", "token",
      "consecutiveFailures", "candidateCount",
    ]) {
      expect(json).not.toContain(banned);
    }
  });

  test("stale and quarantined states read honestly", () => {
    const stale = buildPublicStatus(healthInputs({
      nowSec: T0 + 100 * 60,
      quarantine: parseQuarantineSummary(JSON.stringify(
        quarantineRecord())),
    }));
    expect(stale.state).toBe("critical");
    expect(stale.quarantined).toBe(true);
    expect(stale.services.hookit.state).toBe("critical");
    const freshButQuarantined = buildPublicStatus(healthInputs({
      quarantine: parseQuarantineSummary(JSON.stringify(
        quarantineRecord())),
    }));
    expect(freshButQuarantined.services.hookit.state).toBe("delayed");
  });

  test("admin diagnostics add counts, never secret values", () => {
    const diag = buildAdminDiagnostics({
      ...healthInputs({
        health: parseRefreshHealth(JSON.stringify({
          lastSuccessAt: T0, lastAttemptAt: T0 + 1800,
          lastFailureAt: T0 + 1800, consecutiveFailures: 35,
          lastDurationSec: 121, lastPublished: null, quarantined: true,
        })),
        quarantine: parseQuarantineSummary(JSON.stringify(
          quarantineRecord())),
      }),
      indexerBlockNumber: 64_000_000, manualRefreshConfigured: false,
    });
    expect(diag.consecutiveFailures).toBe(35);
    expect(diag.quarantine?.reasons).toEqual(["shrink"]);
    expect(diag.manualRefreshConfigured).toBe(false);
  });

  test("malformed health/quarantine meta parses to unknown", () => {
    expect(parseRefreshHealth("{bad").consecutiveFailures).toBeNull();
    expect(parseQuarantineSummary("{bad")).toBeNull();
    expect(parseQuarantineSummary("")).toBeNull();
  });
});

describe("manual refresh hardening", () => {
  const gate = {
    userId: "admin-1", adminIdsEnv: "admin-1,admin-2",
    sessionAgeMs: 60_000, freshAdminConfirmation: true,
  };
  test("admin-only with fresh session and confirmation", () => {
    expect(() => requireAdminFresh(gate)).not.toThrow();
    expect(() => requireAdminFresh({ ...gate, userId: null }))
      .toThrow(/Sign in/);
    expect(() => requireAdminFresh({ ...gate, userId: "user-9" }))
      .toThrow(/Not authorized/);
    expect(() => requireAdminFresh({ ...gate, adminIdsEnv: undefined }))
      .toThrow(/Not authorized/);
    expect(() => requireAdminFresh(
      { ...gate, sessionAgeMs: 11 * 60_000 })).toThrow(/Fresh admin/);
    expect(() => requireAdminFresh(
      { ...gate, freshAdminConfirmation: false })).toThrow(/Fresh admin/);
  });

  test("decision: fresh, unconfigured, cooldown, in-flight, rate limit", () => {
    const state = newManualRefreshState();
    const nowMs = T0 * 1000;
    const base = {
      state, adminId: "admin-1", nowMs,
      fetchedAtSec: T0 - 3600, dispatchConfigured: true,
    };
    expect(decideManualRefresh({ ...base, fetchedAtSec: T0 - 60 }))
      .toEqual({ action: "already-current" });
    expect(decideManualRefresh({ ...base, dispatchConfigured: false }))
      .toEqual({ action: "failed", reason: "dispatch-unconfigured" });
    expect(decideManualRefresh(base)).toEqual({ action: "dispatch" });
    recordManualAttempt(state, "admin-1", nowMs);
    recordManualDispatch(state, nowMs);
    state.inFlight = true;
    expect(decideManualRefresh(base))
      .toEqual({ action: "queued", reason: "in-flight" });
    state.inFlight = false;
    expect(decideManualRefresh({ ...base, nowMs: nowMs + 60_000 }))
      .toEqual({ action: "queued", reason: "cooldown" });
    recordManualAttempt(state, "admin-1", nowMs + 1000);
    recordManualAttempt(state, "admin-1", nowMs + 2000);
    const limited = decideManualRefresh(
      { ...base, nowMs: nowMs + 11 * 60_000 });
    expect(limited.action).toBe("rate-limited");
  });

  test("audit record and repo slug validation", () => {
    const audit = manualRefreshAudit({
      adminId: "admin-1", nowMs: T0 * 1000, outcome: "dispatch",
      fetchedAtSec: T0 - 3600, nonce: "abc/../x",
    });
    expect(audit.key).not.toContain("..");
    expect(JSON.parse(audit.value).snapshotAgeSec).toBe(3600);
    expect(validRepoSlug("Kohap/inkSentinel")).toBe(true);
    expect(validRepoSlug("../etc")).toBe(false);
    expect(validRepoSlug("a/b/c")).toBe(false);
    expect(validRepoSlug(undefined)).toBe(false);
  });
});
