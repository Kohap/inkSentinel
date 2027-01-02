// Reaudit 15 backend (2027-01-02): growth-guard elapsed cap,
// feed width budget, bondingPhase cap, hook unknown->on label,
// dynamic-fee range validation, provenance byKind corruption,
// token-staging fee gate/redaction/proposal key order, alert
// outbox eventAt persistence + long correction id, token-host
// chain pin/contract requirement, plus source pins for the
// handlers/indexer/refresh/health wiring fixes.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  InMemoryAlertOutboxStore, createAlertOutboxHost,
} from "../functions/_lib/alert-outbox";
import { unifyRegistries } from "../functions/_lib/token-host";
import {
  PENDING_TOKEN_RECORD, approveControl, enableSwitch, hookitListingUrl,
  proposeRevision, publicTokenView, validateRecord,
  type AdminCtx, type TokenLaunchRecord,
} from "../functions/_lib/token-staging";
import { descriptor, transition, PENDING_REGISTRY } from "../functions/_lib/token-utility";
import {
  assertPublishGuards, jsonDepthWithin, validateFeed,
} from "../scripts/refresh-lib";
import { hookChanges, type SnapshotPoint } from "../shared/monitor";
import { reconcileSummary } from "../shared/provenance";
import { EMPTY_HOOKS, scorePool, type PoolInput } from "../shared/scoring";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const NOW = 1_800_000_000;

describe("reaudit15 publish guards", () => {
  test("elapsed time alone never authorizes abnormal growth", () => {
    const existing = {
      count: 4_800, volume24h: 1_000_000, trades24h: 10_000,
      fetchedAt: NOW - 30 * 24 * 3600, insufficient: 100,
      liquidity: 5_000_000,
    };
    const candidate = {
      uniqueCount: 40_000, volume24h: 1_000_000, trades24h: 10_000,
      insufficient: 800, liquidity: 5_000_000,
    };
    // 30 days of age previously granted 72,000 launches of
    // allowance and this published without quarantine.
    expect(() => assertPublishGuards(existing, candidate, NOW))
      .toThrow(/grew from 4800 to 40000/);
    // A plausible catch-up inside the capped allowance passes.
    expect(() => assertPublishGuards(existing, {
      ...candidate, uniqueCount: 5_500, insufficient: 110,
    }, NOW)).not.toThrow();
  });

  test("jsonDepthWithin width counts against the node budget", () => {
    const wide: Record<string, number> = {};
    for (let i = 0; i < 150_000; i++) wide[`k${i}`] = i;
    expect(jsonDepthWithin(wide)).toBe(false);
    const ok: Record<string, number> = {};
    for (let i = 0; i < 1_000; i++) ok[`k${i}`] = i;
    expect(jsonDepthWithin(ok)).toBe(true);
  });

  test("bondingPhase string is capped like other feed strings", () => {
    const feed = validateFeed({
      pools: [{
        contractAddress: "0x" + "1".repeat(40),
        name: "Phase", ticker: "PH",
        liquidity: 1000, marketCap: 2000,
        bondingPhase: "x".repeat(100_000),
      }],
    });
    expect(feed.pools).toHaveLength(1);
    expect(String(feed.pools[0]!.bondingPhase).length).toBeLessThanOrEqual(40);
  });
});

describe("reaudit15 shared labels and counts", () => {
  const point = (hooks: Record<string, boolean>): SnapshotPoint => ({
    address: "0x" + "a".repeat(40), hourBucket: 100, capturedAt: 360_000,
    name: "Test", ticker: "TST", creator: "0x" + "b".repeat(40),
    score: 40, band: "caution", marketCap: 100_000, liquidity: 20_000,
    volume24h: 5_000, effectiveFeeBps: 200, coverage: "complete",
    hooks, evolve: false, gatedBuy: false, velocityFee: false,
  });

  test("unknown -> on is reporting changed, not switched on", () => {
    expect(hookChanges(point({}), point({ antiSnipe: true })))
      .toEqual(["Anti-snipe reporting changed"]);
    expect(hookChanges(point({ antiSnipe: false }), point({ antiSnipe: true })))
      .toEqual(["Anti-snipe switched on"]);
  });

  test("dynamic-fee range prints only for sane integer bps", () => {
    const base: PoolInput = {
      name: "X", ticker: "X", description: "d",
      marketCap: 5000, liquidity: 5000, volume24h: 1000, trades24h: 50,
      launchedAt: NOW - 200 * 3600, rail: "master", quoteAsset: "ETH",
      hookTaxBps: 900, change24h: 0, drawdown6h: 0,
      hooks: { ...EMPTY_HOOKS, antiSnipe: true, dynamicFees: true },
    };
    const sane = scorePool({
      ...base, modules: { dynamicFeeMinBps: 990, dynamicFeeMaxBps: 1000 },
    }, 1, NOW);
    expect(sane.factors.find((f) => f.label === "Effective fee")?.detail)
      .toContain("9.90% to 10.00%");
    const poisoned = scorePool({
      ...base, modules: { dynamicFeeMinBps: -500, dynamicFeeMaxBps: 1_000_000_000 },
    }, 1, NOW);
    expect(poisoned.factors.find((f) => f.label === "Effective fee")?.detail)
      .not.toContain("Dynamic fee range");
  });

  test("byKind survives __proto__/constructor kinds", () => {
    const summary = reconcileSummary({
      events: [
        { id: "e1", kind: "__proto__" },
        { id: "e2", kind: "constructor" },
        { id: "e3", kind: "score" },
        { id: "e4", kind: "score" },
      ],
    });
    expect(summary.events.byKind["__proto__"]).toBe(1);
    expect(summary.events.byKind["constructor"]).toBe(1);
    expect(summary.events.byKind["score"]).toBe(2);
  });
});

const CA = "0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe";
const FACTORY = "0x52908400098527886E0F7030069857D2E4169EE7";
const CREATOR = "0x8617E340B3D01FA5F11F306F4090FD50E238070D";
const HASH = "0x" + "ab".repeat(32);
const admin = (r: TokenLaunchRecord, digest = "evidence-1"): AdminCtx => ({
  isAuthorizedAdmin: true, actorId: "owner", expectedRevision: r.revision,
  reauthenticated: true, confirmedEvidenceDigest: digest,
  confirmedAt: NOW * 1000, now: NOW * 1000,
});
function stagedPro(): TokenLaunchRecord {
  let r = proposeRevision(PENDING_TOKEN_RECORD, {
    state: "checking", allocationVerified: true,
    distribution: { teamBps: 0, accountedBps: 10_000, evidenceDigest: "dist-1" },
    contract: CA, factory: FACTORY, creator: CREATOR, launchTransaction: HASH,
    poolId: "sim-pool-1", decimals: 18, canonicalBlockHash: HASH,
    listingUrl: hookitListingUrl(CA), minimumBaseUnits: "100",
  }, admin(PENDING_TOKEN_RECORD));
  for (const control of ["identity", "pro"] as const) {
    r = approveControl(r, control, { ...admin(r, `ev-${control}`), evidenceDigest: `ev-${control}` });
    r = enableSwitch(r, control, admin(r, `ev-${control}`));
  }
  return r;
}

describe("reaudit15 token staging", () => {
  test("proposal equality survives jsonb key reordering", () => {
    const r = structuredClone(PENDING_TOKEN_RECORD);
    const reordered = Object.fromEntries(
      Object.entries(r.proposal).reverse());
    const roundTripped = { ...r, proposal: reordered } as TokenLaunchRecord;
    expect(validateRecord(roundTripped)).not.toContain("bad-proposal");
  });

  test("fee verification pending blocks Pro activation in the view", () => {
    // Staged record carries the planned (pending-verification)
    // disclosure: switches may stage, activation must not.
    const view = publicTokenView(stagedPro());
    expect(view.feeVerificationPending).toBe(true);
    expect(view.switches.grantPro).toBe(false);
    expect(view.switches.acceptBurns).toBe(false);
    expect(view.reportMode).toBe("off");
    expect(view.minimumBaseUnits).toBeNull();
  });

  test("candidate identity does not leak via fee disclosure pre-publish", () => {
    const r = stagedPro();
    r.switches.publishIdentity = false;
    r.feeDisclosure.verification.contract = CA;
    r.feeDisclosure.verification.factory = FACTORY;
    r.feeDisclosure.verification.poolId = "sim-pool-1";
    r.feeDisclosure.verification.launchTransaction = HASH;
    r.feeDisclosure.baseFee.creatorDestination = CREATOR;
    const view = publicTokenView(r);
    expect(view.contract).toBeNull();
    expect(view.feeDisclosure.verification.contract).toBeNull();
    expect(view.feeDisclosure.verification.factory).toBeNull();
    expect(view.feeDisclosure.verification.poolId).toBeNull();
    expect(view.feeDisclosure.verification.launchTransaction).toBeNull();
    expect(view.feeDisclosure.baseFee.creatorDestination).toBeNull();
  });
});

describe("reaudit15 alert outbox", () => {
  test("eventAt persists so drain suppresses stale alerts", async () => {
    const store = new InMemoryAlertOutboxStore();
    const sent: unknown[] = [];
    const host = createAlertOutboxHost({
      store, enabled: true, now: () => 1_000, random: () => 0.5,
      checkPermission: async () => true,
      deliver: async (e) => { sent.push(e); },
    });
    const t0 = 1_000_000;
    await host.enqueue({
      userId: "u1", ruleVersion: 1, eventId: "ev1", channel: "in-app",
      payload: { title: "x" }, eventAt: t0,
    }, t0);
    // Worker down for 3h: past the 2h freshness window.
    const summary = await host.drain({ at: t0 + 3 * 3600_000 });
    expect(summary.suppressed).toBe(1);
    expect(sent).toHaveLength(0);
  });

  test("correction for a long eventId is enqueued, not lost", async () => {
    const store = new InMemoryAlertOutboxStore();
    const sent: { eventId: string }[] = [];
    const host = createAlertOutboxHost({
      store, enabled: true, now: () => 1_000, random: () => 0.5,
      checkPermission: async () => true,
      deliver: async (e) => { sent.push(e); },
    });
    const longId = "e".repeat(500);
    const blockHash = "0x" + "d".repeat(64);
    await host.enqueue({
      userId: "u1", ruleVersion: 1, eventId: longId, channel: "in-app",
      payload: {}, blockHash,
    }, 0);
    await host.drain({ at: 0 });
    const r = await host.correctForReorg({
      eventId: longId, removedBlockHash: blockHash, at: 10,
    });
    expect(r.corrected).toBe(1);
    expect(r.correctionsEnqueued).toBe(1);
    await host.drain({ at: 20 });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.eventId.length).toBeLessThanOrEqual(512);
  });
});

describe("reaudit15 token host registry pinning", () => {
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40), C = "0x" + "c".repeat(40);
  const H = "0x" + "d".repeat(64), TX = "e".repeat(64);
  const candidate = {
    id: `57073/0x${TX}/3`, height: 100, blockHash: H, token: A,
    creator: B, factory: C, decimals: 18, confirmed: true,
    canonical: true, chain: 57073,
  };
  const policy = {
    token: A, creator: B, factory: C, decimals: 18,
    minimum: "10.5", features: ["advanced-alerts"],
  };
  function activeUtility() {
    const r = transition(PENDING_REGISTRY, "review", {
      isAuthorizedAdmin: true, expectedRevision: 0,
      indexedEvidence: candidate, reviewedPolicy: policy,
    });
    return transition(r, "approve", {
      isAuthorizedAdmin: true, expectedRevision: 1,
      indexedEvidence: candidate, freshAdminConfirmation: true,
      confirmedDescriptor: descriptor(r),
    });
  }
  const officialRow = {
    id: 1, state: "active", chain_id: 57073, contract: A, creator: B,
    factory: C, launch_tx: "0x" + TX, decimals: 18, symbol: null,
    threshold_raw: (105n * 10n ** 17n).toString(), version: 2,
    verified_at: null,
  };

  test("agreeing registries on a wrong chain never grant", () => {
    const view = unifyRegistries(
      { ...officialRow, chain_id: 999 },
      { ...activeUtility(), chain: 999 },
      { enabled: true },
    );
    expect(view.conflicts).toContain("wrong-chain");
    expect(view.grantsAllowed).toBe(false);
    expect(view.contract).toBeNull();
  });

  test("active official record without a contract never agrees", () => {
    const view = unifyRegistries(
      { ...officialRow, contract: null }, activeUtility(),
      { enabled: true },
    );
    expect(view.conflicts).toContain("contract-missing");
    expect(view.grantsAllowed).toBe(false);
  });

  test("matching active registries on Ink still agree", () => {
    const view = unifyRegistries(officialRow, activeUtility(), { enabled: true });
    expect(view.consistent).toBe(true);
    expect(view.grantsAllowed).toBe(true);
    expect(view.contract).toBe(A);
  });
});

describe("reaudit15 wiring pins (handlers/indexer/refresh/health)", () => {
  const handlers = read("functions/_lib/handlers.ts");
  const indexer = read("scripts/indexer.ts");
  const refresh = read("scripts/refresh.ts");
  const health = read("functions/_lib/health.ts");

  test("prune deletes are chunked, audit key is the CAS", () => {
    expect(handlers).toContain("excessKeys.slice(i, i + 50)");
    expect(handlers).toContain("excess.slice(i, i + 100)");
    expect(handlers).toContain(
      "const auditKey = `${LAUNCH_RECORD_META_KEY}:audit:${next.config.revision}`;");
    expect(handlers).not.toContain("audit:${next.config.revision}:${hash");
  });

  test("board cache key normalized, creator cached, heavy reads covered", () => {
    expect(handlers).toContain('String(args.search ?? "").slice(0, 120)');
    expect(handlers).toContain("creatorCaches");
    for (const action of [
      "getPublicationRevision", "resolveAddress",
      "getTokenLaunch", "getSentinelPro",
    ]) {
      expect(handlers).toContain(`["${action}", { limit: 240, windowMs: 60_000 }]`);
    }
  });

  test("logo bodies cancelled, budget threshold, privy rotation retry", () => {
    expect(handlers).toContain("if (budget < 1024) return { address, url: null };");
    expect(handlers.match(/res\.body\?\.cancel\(\)/g)?.length)
      .toBeGreaterThanOrEqual(2);
    expect(handlers).toContain("Cross-isolate race (reaudit 15)");
  });

  test("Pro gates re-read after balance read; status requires gate open", () => {
    expect(handlers).toContain(
      "const fresh = publicLaunchConfig(await loadLaunchRecord(ctx));");
    expect(handlers).toContain(
      "const active = eligibility.proEligible && eligibility.proGateOpen;");
    expect(handlers).toContain("official,");
  });

  test("indexer range/hash bounds and non-retryable failures", () => {
    expect(indexer).toContain("outside ${from}-${to}");
    expect(indexer).toContain("blockHash does not match canonical block");
    expect(indexer).toContain("class FatalRpcError extends Error {}");
    expect(indexer).toContain("e instanceof FatalRpcError");
  });

  test("refresh health merge and per-batch overlap guard", () => {
    expect(refresh).toContain("merge it from this guard read");
    expect(refresh).toContain("const assertNoNewerPublish = async () => {");
    expect(refresh).toContain('await upsert("launches", payload.launches, "address", true);');
    expect(refresh).toContain(
      'await upsert("launch_snapshots", payload.snapshots, "address,hour_bucket", true);');
  });

  test("health in-flight joiners re-stamp clock and proState", () => {
    expect(health).toContain("pending.then((value) => ({");
    expect(health).toContain("nowSec: Math.floor(Date.now() / 1000), proState,");
  });
});
