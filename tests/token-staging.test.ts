import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PLANNED_FEE_DISCLOSURE } from "../shared/tokenLaunch";
import {
  PENDING_TOKEN_RECORD, SimulatedBurnCreditLedger, approveControl, baseUnits,
  checksumAddress, disableSwitch, enableSwitch, evaluateProGrant, hookitListingUrl,
  isAllowedHookitListing, isChecksummedAddress, keccak256Hex, pauseAll,
  proGrantValid, proposeRevision, publicTokenView, validateRecord,
  type AdminCtx, type SimulatedBurnReceipt, type TokenLaunchRecord,
} from "../functions/_lib/token-staging";

// Synthetic fixtures only; never configuration, never a real deployment.
// EIP-55 specification example addresses.
const CA = "0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe";
const FACTORY = "0x52908400098527886E0F7030069857D2E4169EE7";
const CREATOR = "0x8617E340B3D01FA5F11F306F4090FD50E238070D";
const WALLET = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const HASH = "0x" + "ab".repeat(32);
const NOW = 1_800_000_000_000;
const admin = (r: TokenLaunchRecord, digest = "evidence-1"): AdminCtx => ({
  isAuthorizedAdmin: true, actorId: "owner", expectedRevision: r.revision,
  reauthenticated: true, confirmedEvidenceDigest: digest,
  confirmedAt: NOW, now: NOW,
});
/** Fully staged simulated record: every control approved + enabled in order.
 *  Reaudit 15: carries a verified fee disclosure, since pending
 *  verification now blocks Pro/burns activation in the public view. */
function staged(): TokenLaunchRecord {
  const feeDisclosure = structuredClone(PLANNED_FEE_DISCLOSURE);
  feeDisclosure.status = "verified";
  feeDisclosure.baseFee.creatorDestinationStatus = "verified";
  feeDisclosure.baseFee.creatorDestination = "FeeEscrow (fixture)";
  feeDisclosure.temporaryFees = { status: "none-verified", charges: [] };
  feeDisclosure.verification = {
    evidenceDigest: "fixture-evidence", verifiedAtUtcMs: NOW,
    contract: CA, factory: FACTORY, poolId: "sim-pool-1",
    launchTransaction: HASH, mismatchReason: null,
  };
  let r = proposeRevision(PENDING_TOKEN_RECORD, {
    feeDisclosure,
    state: "checking", allocationVerified: true,
    distribution: { teamBps: 0, accountedBps: 10_000, evidenceDigest: "dist-1" },
    contract: CA, factory: FACTORY, creator: CREATOR, launchTransaction: HASH,
    poolId: "sim-pool-1", decimals: 18, canonicalBlockHash: HASH,
    listingUrl: hookitListingUrl(CA),
    minimumBaseUnits: "100", burnBaseUnitsPerReport: "5",
    verifiedBurnMethod: "sim-holder-burn-v1",
    reportContract: FACTORY, reportIssuer: CREATOR, reportGovernor: WALLET, reportEpoch: 1,
  }, admin(PENDING_TOKEN_RECORD));
  for (const control of ["identity", "listing", "pro", "burns"] as const) {
    r = approveControl(r, control, { ...admin(r, `ev-${control}`), evidenceDigest: `ev-${control}` });
    r = enableSwitch(r, control, admin(r, `ev-${control}`));
  }
  return r;
}
const receipt = (over: Partial<SimulatedBurnReceipt> = {}): SimulatedBurnReceipt => ({
  simulated: true, chainId: 57073, contract: CA, sender: WALLET,
  method: "sim-holder-burn-v1", amountBaseUnits: "5",
  supplyReductionBaseUnits: "5", txHash: HASH, logIndex: 3,
  status: "confirmed", postBurnBalanceBaseUnits: "115", ...over,
});

describe("pending record, switches off", () => {
  test("mirrors pending.json: pending, 57073, 0% team, all null, all off", () => {
    const r = PENDING_TOKEN_RECORD;
    expect(r.state).toBe("pending");
    expect(r.chainId).toBe(57073);
    expect(r.teamAllocationBps).toBe(0);
    expect(r.contract).toBeNull(); expect(r.listingUrl).toBeNull();
    expect(r.minimumBaseUnits).toBeNull(); expect(r.burnBaseUnitsPerReport).toBeNull();
    expect(Object.values(r.switches)).toEqual([false, false, false, false, false, false]);
    expect(Object.values(r.approvals)).toEqual([null, null, null, null, null, null]);
    expect(validateRecord(r)).toEqual([]);
    const view = publicTokenView(r);
    expect(view.state).toBe("pending");
    expect(view.contract).toBeNull(); expect(view.listingUrl).toBeNull();
    expect(view.copy).toContain("No official token contract has been published");
    expect(view.allocationLabel).toBe("0% team allocation planned");
  });
  test("candidate fields never leak before identity approval + switch", () => {
    const r = proposeRevision(PENDING_TOKEN_RECORD, {
      state: "checking", contract: CA, listingUrl: hookitListingUrl(CA),
      minimumBaseUnits: "100", burnBaseUnitsPerReport: "5",
    }, admin(PENDING_TOKEN_RECORD));
    const view = publicTokenView(r);
    expect(view.state).toBe("checking");
    expect(view.contract).toBeNull(); expect(view.listingUrl).toBeNull();
    expect(view.minimumBaseUnits).toBeNull(); expect(view.burnBaseUnitsPerReport).toBeNull();
    expect(JSON.stringify(view)).not.toContain(CA);
  });
});

describe("validation: chain, checksum, Hookit allowlist, 0% team", () => {
  test("keccak-256 and EIP-55 vectors", () => {
    expect(keccak256Hex("")).toBe("c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    for (const a of [CA, FACTORY, CREATOR, WALLET]) {
      expect(isChecksummedAddress(a)).toBe(true);
      expect(checksumAddress(a.toLowerCase())).toBe(a);
      expect(isChecksummedAddress(a.toLowerCase())).toBe(false);
      // FACTORY/CREATOR are EIP-55 all-caps examples, so only flip-case check:
      const flipped = a.replace(/[a-f]/i, (c) => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
      expect(isChecksummedAddress(flipped)).toBe(false);
    }
    expect(isChecksummedAddress("0x" + "0".repeat(40))).toBe(false);
    expect(isChecksummedAddress(CA.slice(0, -1) + "f")).toBe(false); // corrupted case digit
  });
  test("wrong chain, nonzero team, unreconciled allocation rejected", () => {
    expect(validateRecord({ ...PENDING_TOKEN_RECORD, chainId: 1 })).toContain("wrong-chain");
    expect(validateRecord({ ...PENDING_TOKEN_RECORD, teamAllocationBps: 1 }))
      .toContain("team-allocation-nonzero");
    expect(validateRecord({ ...PENDING_TOKEN_RECORD, allocationVerified: true }))
      .toContain("allocation-unreconciled");
    expect(validateRecord({ ...PENDING_TOKEN_RECORD, allocationVerified: true,
      distribution: { teamBps: 0, accountedBps: 9_999, evidenceDigest: "d" } }))
      .toContain("allocation-unreconciled");
    expect(validateRecord({ ...PENDING_TOKEN_RECORD, allocationVerified: true,
      distribution: { teamBps: 5, accountedBps: 10_000, evidenceDigest: "d" } }))
      .toContain("allocation-unreconciled");
  });
  test("Hookit URL allowlist: exact host, route and contract only", () => {
    expect(isAllowedHookitListing(hookitListingUrl(CA), CA)).toBe(true);
    const bad = [
      `http://www.hookit.fun/token/${CA}`,
      `https://hookit.fun/token/${CA}`,
      `https://www.hookit.fun.evil.example/token/${CA}`,
      `https://www-hookit.fun/token/${CA}`,
      `https://www.hookit.fun@evil.example/token/${CA}`,
      `https://www.hookit.fun:8443/token/${CA}`,
      `https://www.hookit.fun/token/${CA}?next=https://evil.example`,
      `https://www.hookit.fun/token/${CA}#x`,
      `https://www.hookit.fun/token/${CA}/`,
      `https://www.hookit.fun/swap/${CA}`,
      `https://www.hookit.fun/token/${FACTORY}`, // mismatched asset
      `https://www.hookit.fun/token/${CA.toLowerCase()}`, // not checksummed
    ];
    for (const url of bad) expect(isAllowedHookitListing(url, CA)).toBe(false);
  });
  test("base units are exact positive integers", () => {
    expect(baseUnits("100")).toBe(100n);
    for (const v of ["0", "-5", "1.5", "1e3", " 100", "", null, 100])
      expect(baseUnits(v)).toBeNull();
  });
});

describe("independent approval controls", () => {
  test("approving/enabling one control authorizes no other", () => {
    let r = staged();
    expect(publicTokenView(r).switches)
      .toEqual({ publishIdentity: true, openListing: true, grantPro: true, acceptBurns: true, scheduleReviews: false, monthlyFallback: false });
    // Fresh staging: identity only.
    r = proposeRevision(PENDING_TOKEN_RECORD, {
      allocationVerified: true,
      distribution: { teamBps: 0, accountedBps: 10_000, evidenceDigest: "d" },
      contract: CA, factory: FACTORY, creator: CREATOR, launchTransaction: HASH,
      poolId: "p", decimals: 18, canonicalBlockHash: HASH,
      listingUrl: hookitListingUrl(CA), minimumBaseUnits: "100",
      burnBaseUnitsPerReport: "5", verifiedBurnMethod: "sim-holder-burn-v1",
      reportContract: FACTORY, reportIssuer: CREATOR, reportGovernor: WALLET, reportEpoch: 1,
    }, admin(PENDING_TOKEN_RECORD));
    r = approveControl(r, "identity", { ...admin(r, "ev-id"), evidenceDigest: "ev-id" });
    expect(r.approvals.listing).toBeNull();
    expect(r.approvals.pro).toBeNull(); expect(r.approvals.burns).toBeNull();
    expect(Object.values(r.switches)).toEqual([false, false, false, false, false, false]);
    // Listing cannot enable on identity approval, nor before identity switch.
    expect(() => enableSwitch(r, "listing", admin(r, "ev-id"))).toThrow();
    r = enableSwitch(r, "identity", admin(r, "ev-id"));
    expect(() => enableSwitch(r, "listing", admin(r, "ev-id"))).toThrow(); // no listing approval
    expect(() => enableSwitch(r, "pro", admin(r, "ev-id"))).toThrow();
    expect(() => enableSwitch(r, "burns", admin(r, "ev-id"))).toThrow();
    const view = publicTokenView(r);
    expect(view.contract).toBe(CA);
    expect(view.listingUrl).toBeNull(); // Buy hidden until listing matches + approved
    expect(view.minimumBaseUnits).toBeNull();
  });
  test("admin, reauth, freshness, revision and digest are all required", () => {
    const r = staged();
    const off = disableSwitch(r, "listing", { isAuthorizedAdmin: true, actorId: "owner", expectedRevision: r.revision });
    expect(() => enableSwitch(off, "listing", { ...admin(off, "ev-listing"), isAuthorizedAdmin: false })).toThrow();
    expect(() => enableSwitch(off, "listing", { ...admin(off, "ev-listing"), reauthenticated: false })).toThrow();
    expect(() => enableSwitch(off, "listing", { ...admin(off, "ev-listing"), confirmedAt: NOW - 600_000 })).toThrow();
    expect(() => enableSwitch(off, "listing", { ...admin(off, "ev-listing"), expectedRevision: 99 })).toThrow();
    expect(() => enableSwitch(off, "listing", admin(off, "wrong-digest"))).toThrow();
    expect(enableSwitch(off, "listing", admin(off, "ev-listing")).switches.openListing).toBe(true);
  });
  test("material change bumps revision, clears approvals and switches", () => {
    const r = staged();
    const next = proposeRevision(r, { minimumBaseUnits: "200" }, admin(r));
    expect(next.revision).toBe(r.revision + 1);
    expect(Object.values(next.switches)).toEqual([false, false, false, false, false, false]);
    expect(Object.values(next.approvals)).toEqual([null, null, null, null, null, null]);
    expect(publicTokenView(next).contract).toBeNull();
  });
  test("identity approval blocked without verified 0% distribution + evidence", () => {
    const r = proposeRevision(PENDING_TOKEN_RECORD, { contract: CA }, admin(PENDING_TOKEN_RECORD));
    expect(() => approveControl(r, "identity", { ...admin(r, "e"), evidenceDigest: "e" })).toThrow();
  });
  test("emergency pause turns everything off; public view is status only", () => {
    const r = pauseAll(staged(), { isAuthorizedAdmin: true, actorId: "owner", expectedRevision: staged().revision });
    expect(Object.values(r.switches)).toEqual([false, false, false, false, false, false]);
    const view = publicTokenView(r);
    expect(view.state).toBe("paused"); expect(view.contract).toBeNull();
    expect(() => enableSwitch(r, "identity", admin(r, "ev-identity"))).toThrow();
  });
  test("disabling Pro also disables burns, identity/listing untouched", () => {
    const r = staged();
    const next = disableSwitch(r, "pro", { isAuthorizedAdmin: true, actorId: "owner", expectedRevision: r.revision });
    expect(next.switches).toEqual({ publishIdentity: true, openListing: true, grantPro: false, acceptBurns: false, scheduleReviews: false, monthlyFallback: false });
  });
});

describe("Pro grant accounting (simulated fixtures)", () => {
  test("below / equal / above minimum, unknown balance, disabled", () => {
    const r = staged();
    const q = { record: r, accountId: "u1", wallet: WALLET, now: NOW };
    expect(evaluateProGrant({ ...q, balanceBaseUnits: 99n })).toEqual({ allowed: false, reason: "below-minimum" });
    expect(evaluateProGrant({ ...q, balanceBaseUnits: 100n }).allowed).toBe(true);
    expect(evaluateProGrant({ ...q, balanceBaseUnits: 120n }).allowed).toBe(true);
    expect(evaluateProGrant({ ...q, balanceBaseUnits: null })).toEqual({ allowed: false, reason: "unknown-balance" });
    expect(evaluateProGrant({ ...q, record: PENDING_TOKEN_RECORD, balanceBaseUnits: 10n ** 18n }))
      .toEqual({ allowed: false, reason: "disabled" });
    expect(evaluateProGrant({ ...q, wallet: WALLET.toLowerCase(), balanceBaseUnits: 120n }))
      .toEqual({ allowed: false, reason: "unlinked" });
  });
  test("one account per wallet, one wallet per account, expiry + revision", () => {
    const r = staged();
    const q = { record: r, accountId: "u1", wallet: WALLET, balanceBaseUnits: 120n, now: NOW };
    expect(evaluateProGrant({ ...q, walletOwnerAccountId: "u2" }))
      .toEqual({ allowed: false, reason: "wallet-in-use" });
    const grant = evaluateProGrant(q);
    if (!grant.allowed) throw new Error("expected grant");
    expect(proGrantValid(grant.grant, r, "u1", WALLET, NOW + 1_000)).toBe(true);
    expect(proGrantValid(grant.grant, r, "u1", WALLET, grant.grant.expiresAt)).toBe(false);
    expect(proGrantValid(grant.grant, { ...r, revision: r.revision + 1 }, "u1", WALLET, NOW)).toBe(false);
    expect(proGrantValid(grant.grant, r, "u2", WALLET, NOW)).toBe(false);
    expect(evaluateProGrant({ ...q, wallet: CREATOR, existingGrant: grant.grant }))
      .toEqual({ allowed: false, reason: "account-has-wallet" });
  });
});

describe("burn credit accounting (simulated fixtures only)", () => {
  test("120 -> burn 5 -> one credit; survives drop to 80; spend/settle/reopen", () => {
    const r = staged(), ledger = new SimulatedBurnCreditLedger();
    const intent = ledger.createIntent({ record: r, accountId: "u1", wallet: WALLET,
      balanceBaseUnits: 120n, proEligible: true, now: NOW });
    expect(ledger.confirmSimulated(intent.id, receipt(), r, NOW + 1_000)).toBe(1);
    // Duplicate event / replay earns nothing more.
    expect(() => ledger.confirmSimulated(intent.id, receipt(), r, NOW + 2_000)).toThrow();
    expect(ledger.creditBalance("u1")).toBe(1);
    // Balance drop to 80: Pro lost, credit still redeemable.
    expect(evaluateProGrant({ record: r, accountId: "u1", wallet: WALLET, balanceBaseUnits: 80n, now: NOW }).allowed).toBe(false);
    expect(ledger.reserveCredit("u1", "report-1", NOW)).toBe(true);
    expect(ledger.reserveCredit("u1", "report-1", NOW)).toBe(true); // idempotent
    expect(ledger.creditBalance("u1")).toBe(0);
    expect(ledger.settleCredit("u1", "report-1", NOW)).toBe(true);
    expect(ledger.settleCredit("u1", "report-1", NOW)).toBe(true); // reopen free
    expect(ledger.creditBalance("u1")).toBe(0);
    expect(ledger.reserveCredit("u1", "report-2", NOW)).toBe(false);
    expect(() => ledger.transferCredit()).toThrow();
  });
  test("burn crossing the minimum, ineligible, or switches off: blocked", () => {
    const r = staged(), ledger = new SimulatedBurnCreditLedger();
    const base = { record: r, accountId: "u1", wallet: WALLET, proEligible: true, now: NOW };
    expect(() => ledger.createIntent({ ...base, balanceBaseUnits: 104n })).toThrow(); // 104-5 < 100
    expect(ledger.createIntent({ ...base, balanceBaseUnits: 105n }).state).toBe("open");
    const l2 = new SimulatedBurnCreditLedger();
    expect(() => l2.createIntent({ ...base, balanceBaseUnits: 120n, proEligible: false })).toThrow();
    expect(() => l2.createIntent({ ...base, record: PENDING_TOKEN_RECORD, balanceBaseUnits: 120n })).toThrow();
  });
  test("spoofed, auto-burn, dead-address and mismatched receipts earn nothing", () => {
    const r = staged();
    for (const bad of [
      receipt({ simulated: false as never }),
      receipt({ chainId: 1 }), receipt({ contract: FACTORY }),
      receipt({ sender: CREATOR }), receipt({ method: "auto-burn" }),
      receipt({ method: "transfer-to-dead" }), receipt({ method: "transfer" }),
      receipt({ amountBaseUnits: "6" }), receipt({ supplyReductionBaseUnits: "0" }),
      receipt({ postBurnBalanceBaseUnits: "80" }), // would cross minimum
      receipt({ txHash: "0x1234" }),
    ]) {
      const ledger = new SimulatedBurnCreditLedger();
      const intent = ledger.createIntent({ record: r, accountId: "u1", wallet: WALLET,
        balanceBaseUnits: 120n, proEligible: true, now: NOW });
      expect(() => ledger.confirmSimulated(intent.id, bad, r, NOW)).toThrow();
      expect(ledger.creditBalance("u1")).toBe(0);
    }
  });
  test("failed earns nothing; needs-review reconciles once; failed job restores", () => {
    const r = staged(), ledger = new SimulatedBurnCreditLedger();
    const i1 = ledger.createIntent({ record: r, accountId: "u1", wallet: WALLET,
      balanceBaseUnits: 120n, proEligible: true, now: NOW });
    expect(ledger.confirmSimulated(i1.id, receipt({ status: "needs-review" }), r, NOW)).toBe(0);
    // No second intent while reconciliation is pending.
    expect(() => ledger.createIntent({ record: r, accountId: "u1", wallet: WALLET,
      balanceBaseUnits: 120n, proEligible: true, now: NOW })).toThrow();
    expect(ledger.confirmSimulated(i1.id, receipt(), r, NOW + 60_000)).toBe(1);
    expect(ledger.reserveCredit("u1", "job-1", NOW)).toBe(true);
    expect(ledger.restoreCredit("u1", "job-1", NOW)).toBe(true); // job failed
    expect(ledger.creditBalance("u1")).toBe(1);
    expect(ledger.reserveCredit("u1", "job-1", NOW)).toBe(true); // retry after restore
    const i2 = ledger.createIntent({ record: r, accountId: "u2", wallet: WALLET,
      balanceBaseUnits: 120n, proEligible: true, now: NOW });
    expect(ledger.confirmSimulated(i2.id, receipt({ status: "failed", txHash: "0x" + "cd".repeat(32) }), r, NOW)).toBe(0);
    expect(ledger.creditBalance("u2")).toBe(0);
  });
  test("expired intent cannot confirm; a fresh intent may follow", () => {
    const r = staged(), ledger = new SimulatedBurnCreditLedger();
    const i1 = ledger.createIntent({ record: r, accountId: "u1", wallet: WALLET,
      balanceBaseUnits: 120n, proEligible: true, now: NOW });
    expect(() => ledger.confirmSimulated(i1.id, receipt(), r, NOW + 600_001)).toThrow();
    expect(ledger.createIntent({ record: r, accountId: "u1", wallet: WALLET,
      balanceBaseUnits: 120n, proEligible: true, now: NOW + 600_002 }).state).toBe("open");
  });
});

describe("no transaction path", () => {
  test("module contains no submission, signing or network call", () => {
    const src = readFileSync(new URL("../functions/_lib/token-staging.ts", import.meta.url), "utf8");
    for (const banned of ["eth_send", "sendTransaction", "signTransaction", "privateKey",
      "fetch(", "XMLHttpRequest", "WebSocket", "approve(", "transferFrom"])
      expect(src).not.toContain(banned);
  });
  test("migration is authored pending/off and was not run by these tests", () => {
    const sql = readFileSync(new URL(
      "../supabase/migrations/202612270008_token_staging.sql", import.meta.url), "utf8");
    expect(sql).toContain("DO NOT RUN");
    expect(sql).toContain("check (chain_id = 57073)");
    expect(sql).toContain("check (team_allocation_bps = 0)");
    expect(sql).toContain("publish_identity boolean not null default false");
    expect(sql).toContain("accept_burns boolean not null default false");
    expect(sql).toContain("revoke all on public.token_launch_record");
  });
});
