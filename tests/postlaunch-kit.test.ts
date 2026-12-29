// Post-launch kit gaps (2026-12-28): independent gates, fee-disclosure
// patch, revision guard, unavailable state, Scan CTA / awaiting
// indexing, config-driven header + copy, persisted approval record.
// Shipped state stays scheduled Tue 2026-12-29 19:00 UTC, gates OFF,
// 0% hook tax, no contract. Fixtures are synthetic only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PENDING_LAUNCH_CONFIG, SCHEDULED_LAUNCH_CONFIG, acceptLaunchConfig,
  allocationCopy, deriveLaunchDisplay, launchConfigErrors, launchStatusCopy,
  normalizeLaunchConfig, type FeeDisclosure, type LaunchConfig,
} from "../shared/tokenLaunch";
import {
  CURRENT_LAUNCH_RECORD, applyLaunchChange, parsePersistedLaunchRecord,
  publicLaunchConfig, type LaunchAdminCtx,
} from "../functions/_lib/token-launch-admin";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const NOW = Date.UTC(2026, 11, 29, 20, 0, 0);
const CA = "0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe";
const admin = (revision: number): LaunchAdminCtx => ({
  isAuthorizedAdmin: true, actorId: "owner", expectedRevision: revision,
  reauthenticated: true, now: NOW,
});
function verifiedFee(): FeeDisclosure {
  const fee = structuredClone(PENDING_LAUNCH_CONFIG.feeDisclosure);
  fee.status = "verified";
  fee.baseFee.creatorDestinationStatus = "verified";
  fee.baseFee.creatorDestination = "FeeEscrow (fixture)";
  fee.temporaryFees = { status: "none-verified", charges: [] };
  fee.verification = {
    evidenceDigest: "sim-evidence", verifiedAtUtcMs: NOW, contract: CA,
    factory: CA, poolId: "pool-fixture", launchTransaction: "0xfixture",
    mismatchReason: null,
  };
  return fee;
}
const liveCfg = (patch: Partial<LaunchConfig> = {}): LaunchConfig => ({
  ...structuredClone(PENDING_LAUNCH_CONFIG), revision: 9, state: "live",
  verifiedLive: true, contract: CA,
  listingUrl: `https://www.hookit.fun/token/${CA}`,
  feeDisclosure: verifiedFee(), ...patch,
});
const gates = (p: Partial<LaunchConfig["gates"]>) => ({
  publishIdentity: false, openListing: false, grantPro: false,
  acceptBurns: false, monthlyFallback: false, ...p,
});

describe("shipped staging state unchanged", () => {
  test("scheduled Tue 19:00 UTC, all gates off, not indexed, 0% tax", () => {
    const c = SCHEDULED_LAUNCH_CONFIG;
    expect(c.launchAtUtcMs).toBe(Date.UTC(2026, 11, 29, 19, 0, 0));
    expect(Object.values(c.gates).every((g) => g === false)).toBe(true);
    expect(c.indexed).toBe(false);
    expect(c.contract).toBeNull();
    expect(c.feeDisclosure.hookTax).toMatchObject({ buyBps: 0, sellBps: 0 });
    const d = deriveLaunchDisplay(c, NOW - 7_200_000);
    expect(d.headerLabel).toBe("Coming soon");
    expect(d.gates).toEqual({
      copy: false, buy: false, scan: false,
      pro: false, burns: false, monthlyFallback: false,
    });
    expect(d.awaitingIndexing).toBe(false);
  });
});

describe("independent gates", () => {
  test("copy without buy, buy needs its own gate, pro without burns", () => {
    const copyOnly = deriveLaunchDisplay(
      liveCfg({ gates: gates({ publishIdentity: true }) }), NOW);
    expect(copyOnly.gates.copy).toBe(true);
    expect(copyOnly.gates.buy).toBe(false);
    expect(copyOnly.actionsEnabled).toBe(false);
    const proOnly = deriveLaunchDisplay(liveCfg({
      gates: gates({ publishIdentity: true, grantPro: true }),
    }), NOW);
    expect(proOnly.gates.pro).toBe(true);
    expect(proOnly.gates.burns).toBe(false);
    expect(proOnly.gates.monthlyFallback).toBe(false);
  });
  test("invalid gate combinations are config errors", () => {
    expect(launchConfigErrors(liveCfg({
      gates: gates({ openListing: true }),
    }))).toContain("gate-without-identity");
    expect(launchConfigErrors(liveCfg({
      gates: gates({ publishIdentity: true, acceptBurns: true, monthlyFallback: true }),
    }))).toContain("burns-and-fallback");
    expect(launchConfigErrors({
      ...structuredClone(SCHEDULED_LAUNCH_CONFIG),
      gates: gates({ publishIdentity: true }),
    })).toContain("gate-without-verification");
  });
  test("paused closes buy/pro/burns, keeps copy and scan", () => {
    const d = deriveLaunchDisplay(liveCfg({
      state: "paused", pauseMessage: "Paused (fixture).", indexed: true,
      gates: gates({ publishIdentity: true, openListing: true,
        grantPro: true, acceptBurns: true }),
    }), NOW);
    expect(d.gates).toMatchObject({
      copy: true, scan: true, buy: false, pro: false, burns: false,
    });
    expect(d.headerLabel).toBe("Paused");
  });
  test("fee pending blocks copy/buy/utility but not read-only scan", () => {
    const d = deriveLaunchDisplay(liveCfg({
      indexed: true,
      feeDisclosure: structuredClone(PENDING_LAUNCH_CONFIG.feeDisclosure),
      gates: gates({ publishIdentity: true, openListing: true, grantPro: true }),
    }), NOW);
    expect(d.gates.copy).toBe(false);
    expect(d.gates.buy).toBe(false);
    expect(d.gates.pro).toBe(false);
    expect(d.gates.scan).toBe(true);
  });
});

describe("scan CTA and awaiting indexing", () => {
  test("published but unindexed awaits; indexed opens scan", () => {
    const awaiting = deriveLaunchDisplay(liveCfg({
      gates: gates({ publishIdentity: true }),
    }), NOW);
    expect(awaiting.awaitingIndexing).toBe(true);
    expect(awaiting.gates.scan).toBe(false);
    expect(launchStatusCopy(liveCfg(), awaiting)).toContain("Awaiting first scanner snapshot");
    const indexed = deriveLaunchDisplay(liveCfg({
      indexed: true, gates: gates({ publishIdentity: true }),
    }), NOW);
    expect(indexed.awaitingIndexing).toBe(false);
    expect(indexed.gates.scan).toBe(true);
  });
  test("surfaces render the Scan CTA only behind the scan gate", () => {
    for (const p of ["src/tokenStatus.tsx", "src/tokenPage.tsx"]) {
      const src = read(p);
      expect(src).toContain('Scan {config.identity?.name ?? "token"}');
      expect(src).toContain("gates.scan");
      expect(src).toContain("#scanner?token=");
      expect(src).toContain("Awaiting first scanner snapshot");
    }
  });
});

describe("unavailable and revision guard", () => {
  test("no trusted time or invalid config is unavailable, gates closed", () => {
    for (const d of [
      deriveLaunchDisplay(SCHEDULED_LAUNCH_CONFIG, null),
      deriveLaunchDisplay({ ...liveCfg(), contract: "0xbad" }, NOW),
    ]) {
      expect(d.state).toBe("unavailable");
      expect(d.headerLabel).toBe("Unavailable");
      expect(Object.values(d.gates).every((g) => !g)).toBe(true);
    }
  });
  test("older, invalid, or same-revision-different configs are rejected", () => {
    const prev = structuredClone(SCHEDULED_LAUNCH_CONFIG);
    expect(acceptLaunchConfig(prev, { ...prev, revision: 3 })).toBeNull();
    expect(acceptLaunchConfig(prev, { ...prev, state: "live" })).toBeNull();
    expect(acceptLaunchConfig(prev, { ...prev, delayMessage: "x" })).toBeNull();
    expect(acceptLaunchConfig(prev, structuredClone(prev))?.revision).toBe(4);
    expect(acceptLaunchConfig(prev, { ...prev, revision: 5 })).not.toBeNull();
    // Legacy persisted record without gates/indexed defaults OFF.
    const legacy = structuredClone(prev) as Partial<LaunchConfig>;
    delete legacy.gates; delete legacy.indexed;
    const normalized = normalizeLaunchConfig(legacy);
    expect(Object.values(normalized!.gates).every((g) => !g)).toBe(true);
    expect(normalized!.indexed).toBe(false);
  });
  test("sync starts unavailable and keeps last good on failure", () => {
    const sync = read("src/launchSync.ts");
    expect(sync).toContain('status: "loading"');
    expect(sync).toContain("acceptLaunchConfig(shared.config, res.config)");
    expect(sync).toContain('res?.status === "unavailable"');
  });
});

describe("fee patch and persisted approval", () => {
  test("live requires fee patch; gates open only with evidence", () => {
    const scheduled = { ...structuredClone(CURRENT_LAUNCH_RECORD),
      config: structuredClone(CURRENT_LAUNCH_RECORD.previous!) };
    expect(() => applyLaunchChange(scheduled, {
      state: "verifying", contract: CA,
      gates: { publishIdentity: true },
    }, admin(4))).toThrow(); // no evidence digest
    const verifying = applyLaunchChange(scheduled, {
      state: "verifying", contract: CA, indexed: true,
      gates: { publishIdentity: true },
      feeDisclosure: verifiedFee(),
      verificationEvidenceDigest: "sim-evidence",
    }, admin(4));
    const d = deriveLaunchDisplay(publicLaunchConfig(verifying), NOW);
    expect(d.gates.copy).toBe(true);
    expect(d.gates.scan).toBe(true);
    expect(d.gates.buy).toBe(false); // listing gate still closed
    expect(publicLaunchConfig(verifying).listingUrl).toBeNull();
  });
  test("persisted record parses; stale or corrupt records throw", () => {
    const body = JSON.stringify(CURRENT_LAUNCH_RECORD);
    expect(parsePersistedLaunchRecord(body).config.revision).toBe(6);
    expect(() => parsePersistedLaunchRecord("{nope")).toThrow();
    const stale = structuredClone(CURRENT_LAUNCH_RECORD);
    stale.config.revision = 2;
    expect(() => parsePersistedLaunchRecord(JSON.stringify(stale))).toThrow();
  });
  test("admin action is allowlist, confirmation and revision checked", () => {
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).toContain("tokenLaunchAdmin");
    expect(handlers).toContain("TOKEN_ADMIN_USER_IDS");
    expect(handlers).toContain("freshAdminConfirmation");
    expect(handlers).toContain("LAUNCH_RECORD_META_KEY");
    expect(handlers).toContain('status: "unavailable"');
  });
});

describe("config-driven header and copy", () => {
  test("header label follows state", () => {
    expect(deriveLaunchDisplay(liveCfg(), NOW).headerLabel).toBe("Verified CA");
    expect(deriveLaunchDisplay(
      { ...liveCfg(), state: "verifying" }, NOW).headerLabel).toBe("Verifying");
    expect(deriveLaunchDisplay(
      { ...structuredClone(PENDING_LAUNCH_CONFIG), state: "delayed",
        delayMessage: "Delayed." }, NOW).headerLabel).toBe("Delayed");
    expect(read("src/InkShell.tsx")).toContain("launchDisplay.headerLabel");
  });
  test("allocation and status copy derive from the record", () => {
    expect(allocationCopy(SCHEDULED_LAUNCH_CONFIG))
      .toContain("0% team allocation planned");
    expect(allocationCopy(liveCfg())).toContain("verified");
    expect(launchStatusCopy(liveCfg(), deriveLaunchDisplay(
      liveCfg({ gates: gates({ publishIdentity: true }) }), NOW)))
      .toContain("InkSentinel token · Ink");
    const app = read("src/App.tsx");
    expect(app).toContain("launchStatusCopy(launchConfig, launchDisplay)");
    expect(app).not.toContain("No official token contract has\n              been published here");
  });
});
