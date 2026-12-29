// P0 fee disclosure (audit 2026-12-28, owner correction same day):
// one versioned server-side disclosure served inside the launch config.
// Planned: NO additional hook tax (0 bps buy, 0 bps sell), Hookit 1%
// base fee separate (60/10/30; creator 0.6% of volume via documented
// Factory v3 FeeEscrow), standard total 1% per swap before gas, price
// impact and any temporary anti-snipe charge. 0% team, no dev pre-buy.
// Hook-tax recipients/split/settlement: not applicable, none pending.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PENDING_LAUNCH_CONFIG, PLANNED_FEE_DISCLOSURE, SCHEDULED_LAUNCH_CONFIG,
  deriveLaunchDisplay, feeDisclosureBlocksActivation, feeDisclosureErrors,
  feeDisclosureLines, feeDisclosureSummary, feeReconciliation, formatBps,
  launchConfigErrors, type FeeDisclosure, type LaunchConfig,
} from "../shared/tokenLaunch";
import { EMPTY_HOOKS, scorePool, type PoolInput } from "../shared/scoring";
import {
  TOKEN_PROPOSAL, feeActivationReady, genesisFeeMatchesDisclosure,
  genesisMatchesProposal,
} from "../functions/_lib/token-policy";
import {
  PENDING_TOKEN_RECORD, proposeRevision, publicTokenView, validateRecord,
  type AdminCtx,
} from "../functions/_lib/token-staging";
import {
  CURRENT_LAUNCH_RECORD, publicLaunchConfig,
} from "../functions/_lib/token-launch-admin";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const clone = (): FeeDisclosure => structuredClone(PLANNED_FEE_DISCLOSURE);
const NOW = 1_800_000_000_000;
// Synthetic fixtures only (EIP-55 spec examples), never configuration.
const CA = "0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe";
const FACTORY = "0x52908400098527886E0F7030069857D2E4169EE7";

/** Fully verified fixture: proves the gate opens only with evidence. */
function verifiedFixture(): FeeDisclosure {
  const d = clone();
  d.status = "verified";
  d.baseFee.creatorDestinationStatus = "verified";
  d.baseFee.creatorDestination = "FeeEscrow (fixture)";
  d.temporaryFees = { status: "none-verified", charges: [] };
  d.verification = {
    evidenceDigest: "fixture-evidence", verifiedAtUtcMs: NOW,
    contract: CA, factory: FACTORY, poolId: "fixture-pool",
    launchTransaction: "0x" + "ab".repeat(32), mismatchReason: null,
  };
  return d;
}

describe("planned disclosure terms", () => {
  test("zero hook tax both sides, 1% base separate, split not applicable", () => {
    const d = PLANNED_FEE_DISCLOSURE;
    expect(d.version).toBe(1);
    expect(d.status).toBe("pending-verification");
    expect(d.chainId).toBe(57073);
    expect(d.teamAllocationBps).toBe(0);
    expect(d.developerPreBuyTokens).toBe("0");
    expect(d.hookTax).toEqual({ mode: "fixed", buyBps: 0, sellBps: 0,
      chargePerSwap: "once", quoteOnly: true });
    expect(d.baseFee.bps).toBe(100);
    expect(d.baseFee.separateFromHookTax).toBe(true);
    expect(d.baseFee.documentedSplitBps).toEqual({ creator: 6_000, hkt: 1_000, protocol: 3_000 });
    expect(d.baseFee.creatorDestinationStatus).toBe("pending");
    expect(d.baseFee.creatorDestination).toBeNull();
    expect(d.totalBeforeOtherChargesBps).toEqual({ buy: 100, sell: 100 });
    expect(d.illustrative).toEqual({ quoteBasis: 100, base: 1, hook: 0, total: 1 });
    expect(d.split).toEqual({ status: "not-applicable", shares: [],
      creatorShareBpsOfHookPot: null,
      settlement: "not-applicable", routing: "not-applicable" });
    expect(d.temporaryFees).toEqual({ status: "pending-verification", charges: [] });
    expect(d.creatorRevenuePossible).toBe(true);
    expect(d.secondCollectionByApp).toBe(false);
    expect(feeDisclosureErrors(d)).toEqual([]);
    expect(feeDisclosureBlocksActivation(d)).toBe(true);
    expect(formatBps(100)).toBe("1%");
    expect(formatBps(60)).toBe("0.6%");
    expect(formatBps(0)).toBe("0%");
  });

  test("reconciliation: 100 basis = 1 base + 0 hook, both directions", () => {
    const r = feeReconciliation(PLANNED_FEE_DISCLOSURE, 100);
    expect(r.buy).toEqual({ base: 1, hook: 0, total: 1, totalBps: 100 });
    expect(r.sell).toEqual({ base: 1, hook: 0, total: 1, totalBps: 100 });
    for (const basis of [1, 3, 333, 10_000]) {
      const x = feeReconciliation(PLANNED_FEE_DISCLOSURE, basis);
      expect(x.buy.base + x.buy.hook).toBeCloseTo(x.buy.total, 12);
      expect(x.sell.total).toBeCloseTo(basis * 0.01, 12);
    }
  });

  test("summary and full lines state every required term", () => {
    const summary = feeDisclosureSummary(PLANNED_FEE_DISCLOSURE);
    for (const s of ["0% team allocation planned", "No developer pre-buy",
      "No additional hook tax planned: 0% on buys and 0% on sells (0 bps each)",
      "1% base fee applies separately",
      "1% per swap before gas, price impact and any temporary anti-snipe charge",
      "split 60% creator / 10% $HKT / 30% protocol", "creator share is 0.6% of swap volume",
      "Factory v3 FeeEscrow route, pending verification"])
      expect(summary).toContain(s);
    const lines = feeDisclosureLines(PLANNED_FEE_DISCLOSURE).join("\n");
    for (const s of ["Zero allocation does not mean no creator compensation",
      "No additional hook tax is planned: 0% (0 bps) on buys and 0% (0 bps) on sells",
      "no hook-tax charge on transfers, scans, holdings or report burns",
      "60% creator", "10% $HKT", "30% protocol",
      "0.6% of swap volume: creator compensation even at zero team allocation",
      "claimed by the launching wallet from FeeEscrow",
      "standard total is 1% per swap before gas",
      "100 quote basis incurs 1 base + 0 hook tax = 1",
      "No trade or income is guaranteed",
      "Hook-tax recipients, split and settlement are not applicable",
      "no hook-tax pot and no recipient to publish",
      "temporary fee", "separate from the 1%", "with its expiry",
      "adds no second fee collection",
      "Fee verification is pending",
      "Copy CA, Buy on Hookit and token utility stay disabled"])
      expect(lines).toContain(s);
  });

  test("served inside the existing launch config, no handler change", () => {
    for (const c of [PENDING_LAUNCH_CONFIG, SCHEDULED_LAUNCH_CONFIG]) {
      expect(c.feeDisclosure).toEqual(PLANNED_FEE_DISCLOSURE);
      expect(c.planned.additionalHookTax).toBe("0%");
      expect(launchConfigErrors(c)).toEqual([]);
      expect(JSON.parse(JSON.stringify(c)).feeDisclosure)
        .toEqual(JSON.parse(JSON.stringify(PLANNED_FEE_DISCLOSURE)));
    }
    // Shipped live record carries the verified disclosure.
    const live = publicLaunchConfig(CURRENT_LAUNCH_RECORD);
    expect(live.feeDisclosure.status).toBe("verified");
    expect(live.feeDisclosure.hookTax).toMatchObject({ buyBps: 0, sellBps: 0 });
    expect(live.feeDisclosure.verification.contract).toBe(live.contract);
    expect(launchConfigErrors(live)).toEqual([]);
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).toContain("getTokenLaunch");
    expect(handlers).toContain("publicLaunchConfig(record)");
  });
});

describe("drift fails closed", () => {
  const cfgWith = (d: FeeDisclosure, plannedTax = "0%"): LaunchConfig => ({
    ...structuredClone(PENDING_LAUNCH_CONFIG), feeDisclosure: d,
    planned: { ...PENDING_LAUNCH_CONFIG.planned, additionalHookTax: plannedTax },
  });

  test("any nonzero hook tax, missing direction, wrong base/total", () => {
    // Explicitly rejected fixture: a nonzero rate in either direction.
    for (const [buy, sell] of [[200, 200], [200, 0], [0, 200], [1, 1]] as const) {
      const nonzero = clone();
      nonzero.hookTax.buyBps = buy; nonzero.hookTax.sellBps = sell;
      expect(feeDisclosureErrors(nonzero)).toContain("fee-hook-tax-mismatch");
      expect(deriveLaunchDisplay(cfgWith(nonzero), NOW).actionsEnabled).toBe(false);
    }
    const missingSell = clone();
    delete (missingSell.hookTax as Partial<FeeDisclosure["hookTax"]>).sellBps;
    expect(feeDisclosureErrors(missingSell)).toContain("fee-hook-tax-mismatch");

    const noBase = clone(); noBase.baseFee.bps = 0;
    expect(feeDisclosureErrors(noBase)).toContain("fee-base-mismatch");
    const inflatedTotal = clone();
    inflatedTotal.totalBeforeOtherChargesBps = { buy: 300, sell: 300 };
    expect(feeDisclosureErrors(inflatedTotal)).toContain("fee-total-mismatch");
    const badIllustrative = clone(); badIllustrative.illustrative.hook = 1;
    expect(feeDisclosureErrors(badIllustrative)).toContain("fee-illustrative-mismatch");
    const driftedCopy = cfgWith(clone(), "1%");
    expect(launchConfigErrors(driftedCopy)).toContain("fee-planned-tax-drift");
    expect(deriveLaunchDisplay(driftedCopy, NOW).state).toBe("unavailable");
  });

  test("invented hook-tax recipients/split for a pot that does not exist", () => {
    const invented = clone();
    invented.split = { status: "verified",
      shares: [{ recipient: "Someone", shareBps: 10_000,
        basis: "hook-pot", destination: CA }],
      creatorShareBpsOfHookPot: 10_000,
      settlement: "hookit-module", routing: "hookit-module" };
    expect(feeDisclosureErrors(invented)).toContain("fee-split-not-applicable");
    const pendingSplit = clone();
    pendingSplit.split = { status: "pending", shares: [],
      creatorShareBpsOfHookPot: null, settlement: "pending", routing: "pending" };
    expect(feeDisclosureErrors(pendingSplit)).toContain("fee-split-not-applicable");
  });

  test("temporary fees separate, expiry required, conflicts rejected", () => {
    const noExpiry = verifiedFixture();
    noExpiry.temporaryFees = { status: "active-verified", charges: [
      { label: "Anti-snipe (fixture)", direction: "buy", bps: 500,
        expiresAtUtcMs: null, expiryLabel: null }] };
    expect(feeDisclosureErrors(noExpiry)).toContain("temporary-fee-invalid");

    const active = verifiedFixture();
    active.temporaryFees = { status: "active-verified", charges: [
      { label: "Anti-snipe (fixture)", direction: "buy", bps: 500,
        expiresAtUtcMs: null, expiryLabel: "60 seconds after launch (fixture)" }] };
    expect(feeDisclosureErrors(active)).toEqual([]);
    const lines = feeDisclosureLines(active).join("\n");
    expect(lines).toContain("Temporary fees, shown separately");
    expect(lines).toContain("expiring 60 seconds after launch (fixture)");

    const conflict = verifiedFixture();
    conflict.temporaryFees = { status: "none-verified", charges: [
      { label: "Anti-snipe (fixture)", direction: "buy", bps: 500,
        expiresAtUtcMs: NOW, expiryLabel: null }] };
    expect(feeDisclosureErrors(conflict)).toContain("temporary-fee-conflict");
  });

  test("verified needs evidence; mismatch needs a reason and blocks", () => {
    const bare = clone(); bare.status = "verified";
    expect(feeDisclosureErrors(bare)).toContain("fee-verified-without-evidence");
    expect(feeDisclosureBlocksActivation(bare)).toBe(true);

    const unexplained = clone(); unexplained.status = "mismatch";
    expect(feeDisclosureErrors(unexplained)).toContain("fee-mismatch-unexplained");
    const mismatch = clone(); mismatch.status = "mismatch";
    mismatch.verification.mismatchReason = "observed hook tax is nonzero (fixture)";
    expect(feeDisclosureErrors(mismatch)).toEqual([]);
    expect(feeDisclosureBlocksActivation(mismatch)).toBe(true);
    expect(feeDisclosureLines(mismatch).join("\n")).toContain("mismatch");

    const verified = verifiedFixture();
    expect(feeDisclosureErrors(verified)).toEqual([]);
    expect(feeDisclosureBlocksActivation(verified)).toBe(false);
  });
});

describe("policy and staging lanes", () => {
  test("proposal derives from disclosure; genesis requires zero hook tax", () => {
    expect(TOKEN_PROPOSAL).toMatchObject({
      extraHookTaxBps: 0, hookTaxBuyBps: 0, hookTaxSellBps: 0,
      hookitBaseFeeBps: 100, totalFeeBeforeOtherChargesBps: 100,
      feeSplitStatus: "not-applicable", feeSettlementStatus: "not-applicable",
      feeVerificationStatus: "pending-verification", feeDisclosureVersion: 1,
    });
    const good = { teamBps: 0, devBuyWholeTokens: 0n,
      hookTaxBuyBps: 0, hookTaxSellBps: 0, hookitBaseFeeBps: 100 };
    expect(genesisFeeMatchesDisclosure(good)).toBe(true);
    // Explicitly rejected fixture: any nonzero hook tax at genesis.
    expect(genesisFeeMatchesDisclosure({ ...good, hookTaxBuyBps: 200 })).toBe(false);
    expect(genesisFeeMatchesDisclosure({ ...good, hookTaxSellBps: 200 })).toBe(false);
    expect(genesisFeeMatchesDisclosure({ ...good, hookitBaseFeeBps: 0 })).toBe(false);
    expect(genesisFeeMatchesDisclosure({ ...good, teamBps: 1 })).toBe(false);
    expect(genesisMatchesProposal({ supplyWholeTokens: 1_000_000_000n,
      teamBps: 0, devBuyWholeTokens: 0n, extraHookTaxBps: 0 })).toBe(true);
    expect(genesisMatchesProposal({ supplyWholeTokens: 1_000_000_000n,
      teamBps: 0, devBuyWholeTokens: 0n, extraHookTaxBps: 200 })).toBe(false);
    expect(feeActivationReady()).toBe(false);
    expect(feeActivationReady(verifiedFixture())).toBe(true);
  });

  test("staging record carries disclosure; invalid record collapses", () => {
    expect(PENDING_TOKEN_RECORD.feeDisclosure).toEqual(PLANNED_FEE_DISCLOSURE);
    expect(validateRecord(PENDING_TOKEN_RECORD)).toEqual([]);
    const view = publicTokenView(PENDING_TOKEN_RECORD);
    expect(view.feeDisclosure).toEqual(PLANNED_FEE_DISCLOSURE);
    expect(view.feeVerificationPending).toBe(true);
    expect(view.switches).toEqual({ publishIdentity: false, openListing: false,
      grantPro: false, acceptBurns: false, scheduleReviews: false, monthlyFallback: false });

    const invented = clone();
    invented.split.shares = [{ recipient: "Invented Recipient", shareBps: 10_000,
      basis: "hook-pot", destination: CA }];
    const bad = { ...PENDING_TOKEN_RECORD, feeDisclosure: invented };
    expect(validateRecord(bad)).toContain("bad-fee-disclosure");
    const badView = publicTokenView(bad);
    expect(badView.state).toBe("pending");
    expect(badView.feeDisclosure).toEqual(PLANNED_FEE_DISCLOSURE);
    expect(JSON.stringify(badView)).not.toContain("Invented Recipient");

    const admin: AdminCtx = { isAuthorizedAdmin: true, actorId: "owner",
      expectedRevision: PENDING_TOKEN_RECORD.revision, reauthenticated: true,
      confirmedEvidenceDigest: "e", confirmedAt: NOW, now: NOW };
    expect(() => proposeRevision(PENDING_TOKEN_RECORD,
      { feeDisclosure: invented }, admin)).toThrow();
  });
});

describe("surfaces render the one disclosure and stay blocked", () => {
  test("token page and status consume config disclosure, zero-tax copy", () => {
    const page = read("src/tokenPage.tsx");
    const status = read("src/tokenStatus.tsx");
    for (const src of [page, status]) {
      expect(src).toContain("feeDisclosureSummary(config.feeDisclosure)");
      expect(src).toContain("No additional hook tax");
    }
    // Fee blocking is enforced in the shared gate derivation; the
    // hero also reads it directly for its explanatory note.
    expect(page).toContain("feeDisclosureBlocksActivation(config.feeDisclosure)");
    expect(status).toContain("display.gates.copy");
    expect(page).toContain("feeDisclosureLines(d)");
    expect(page).toContain("Not applicable: no hook tax");
    expect(page).toContain("Total before other charges");
    expect(status).toContain("feeVerificationPending: true");
    expect(status).toContain("!TOKEN_LAUNCH.feeVerificationPending");
    expect(status).toContain('className="tk-btn tk-btn-copy" disabled');
    expect(status).toContain('className="tk-btn tk-btn-buy" disabled');
    expect(page).toContain("disabled aria-describedby={noteId}");
    // No surface in this slice claims a nonzero hook tax.
    for (const path of ["shared/tokenLaunch.ts", "src/tokenPage.tsx",
      "src/tokenStatus.tsx", "functions/_lib/token-policy.ts",
      "functions/_lib/token-staging.ts"])
      expect(read(path)).not.toMatch(/\b200\b/);
  });
});

describe("equivalent scoring, no hardcoded affiliation", () => {
  test("affiliated fixture scores exactly like a non-affiliated one", () => {
    const base: PoolInput = {
      marketCap: 20_000, liquidity: 10_000, launchedAt: 1_798_117_200 - 86_400 * 10,
      volume24h: 1_200, trades24h: 30, quoteAsset: "ETH", rail: "master",
      description: "Synthetic", hookTaxBps: PLANNED_FEE_DISCLOSURE.hookTax.buyBps,
      hooks: { ...EMPTY_HOOKS, antiMev: true },
    };
    const affiliated = scorePool({ ...base, name: "InkSentinel (fixture)",
      ticker: "FIXTURE", contractAddress: CA, creatorWallet: FACTORY }, 1, 1_798_117_200);
    const other = scorePool({ ...base, name: "Other (fixture)",
      ticker: "OTHER", contractAddress: FACTORY, creatorWallet: CA }, 1, 1_798_117_200);
    expect(affiliated.score).toBe(other.score);
    expect(affiliated.factors).toEqual(other.factors);
    expect(affiliated.effectiveFeeBps).toBe(0);
    const scoring = read("shared/scoring.ts");
    expect(scoring).not.toContain("feeDisclosure");
    expect(scoring).not.toContain("PLANNED_FEE_DISCLOSURE");
  });
});
