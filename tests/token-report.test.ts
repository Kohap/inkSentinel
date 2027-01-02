import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  ReportLedger, matchBurnReceipt, validateBurnOrder,
  type BurnOrder, type DecodedBurnEvent,
} from "../functions/_lib/token-report";
import { PLANNED_FEE_DISCLOSURE } from "../shared/tokenLaunch";
import {
  PENDING_TOKEN_RECORD, approveControl, deriveReportMode, disableSwitch,
  enableSwitch, hookitListingUrl, proposeRevision, publicTokenView,
  validateRecord, type AdminCtx, type TokenLaunchRecord,
} from "../functions/_lib/token-staging";

// Synthetic fixtures only (EIP-55 spec examples); never configuration.
const CA = "0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe";
const FACTORY = "0x52908400098527886E0F7030069857D2E4169EE7";
const CREATOR = "0x8617E340B3D01FA5F11F306F4090FD50E238070D";
const WALLET = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const HASH = "0x" + "ab".repeat(32);
const NOW = 1_800_000_000_000;
const admin = (r: TokenLaunchRecord, digest = "ev"): AdminCtx => ({
  isAuthorizedAdmin: true, actorId: "owner", expectedRevision: r.revision,
  reauthenticated: true, confirmedEvidenceDigest: digest, confirmedAt: NOW, now: NOW,
});
function stagedPro(): TokenLaunchRecord {
  // Reaudit 15: verified fee disclosure, pending verification blocks
  // Pro/fallback activation in the public view.
  const feeDisclosure = structuredClone(PLANNED_FEE_DISCLOSURE);
  feeDisclosure.status = "verified";
  feeDisclosure.baseFee.creatorDestinationStatus = "verified";
  feeDisclosure.baseFee.creatorDestination = "FeeEscrow (fixture)";
  feeDisclosure.temporaryFees = { status: "none-verified", charges: [] };
  feeDisclosure.verification = {
    evidenceDigest: "fixture-evidence", verifiedAtUtcMs: NOW,
    contract: CA, factory: FACTORY, poolId: "p",
    launchTransaction: HASH, mismatchReason: null,
  };
  let r = proposeRevision(PENDING_TOKEN_RECORD, {
    feeDisclosure,
    state: "checking", allocationVerified: true,
    distribution: { teamBps: 0, accountedBps: 10_000, evidenceDigest: "d" },
    contract: CA, factory: FACTORY, creator: CREATOR, launchTransaction: HASH,
    poolId: "p", decimals: 18, canonicalBlockHash: HASH,
    listingUrl: hookitListingUrl(CA), minimumBaseUnits: "100",
    burnBaseUnitsPerReport: "5", verifiedBurnMethod: "sim-holder-burn-v1",
    reportContract: FACTORY, reportIssuer: CREATOR, reportGovernor: WALLET, reportEpoch: 1,
  }, admin(PENDING_TOKEN_RECORD));
  for (const c of ["identity", "pro"] as const) {
    r = approveControl(r, c, { ...admin(r, `ev-${c}`), evidenceDigest: `ev-${c}` });
    r = enableSwitch(r, c, admin(r, `ev-${c}`));
  }
  return r;
}

describe("V3 record: revision 3, fallback switch, report lane, mode", () => {
  test("pending rev3 all off, report lane null, mode off", () => {
    const r = PENDING_TOKEN_RECORD;
    expect(r.revision).toBe(3);
    expect(r.switches.monthlyFallback).toBe(false);
    expect(r.approvals.fallback).toBeNull();
    expect([r.reportContract, r.reportIssuer, r.reportGovernor, r.reportEpoch])
      .toEqual([null, null, null, null]);
    expect(r.reportMode).toBe("off");
    expect(validateRecord(r)).toEqual([]);
    expect(publicTokenView(r).reportMode).toBe("off");
    expect(publicTokenView(r).switches.monthlyFallback).toBe(false);
  });
  test("burn and fallback mutually exclusive; mode derives and validates", () => {
    let r = stagedPro();
    expect(deriveReportMode(r)).toBe("hold");
    r = approveControl(r, "fallback", { ...admin(r, "ev-fb"), evidenceDigest: "ev-fb" });
    r = enableSwitch(r, "fallback", admin(r, "ev-fb"));
    expect(r.reportMode).toBe("fallback");
    expect(publicTokenView(r).reportMode).toBe("fallback");
    // Burns cannot enable while fallback is on, even approved.
    const rb = approveControl(r, "burns", { ...admin(r, "ev-b"), evidenceDigest: "ev-b" });
    expect(() => enableSwitch(rb, "burns", admin(rb, "ev-b"))).toThrow();
    expect(validateRecord({ ...r, switches: { ...r.switches, acceptBurns: true } }))
      .toContain("offer-mode-conflict");
    expect(validateRecord({ ...r, reportMode: "burn" })).toContain("bad-report-mode");
    // Explicit stop first, then burn mode may enable.
    let r2 = disableSwitch(rb, "fallback", { isAuthorizedAdmin: true, actorId: "owner", expectedRevision: rb.revision });
    r2 = enableSwitch(r2, "burns", admin(r2, "ev-b"));
    expect(r2.reportMode).toBe("burn");
    // Disabling Pro cascades both offers off.
    const r3 = disableSwitch(r2, "pro", { isAuthorizedAdmin: true, actorId: "owner", expectedRevision: r2.revision });
    expect(r3.switches.acceptBurns).toBe(false);
    expect(r3.switches.monthlyFallback).toBe(false);
    expect(r3.reportMode).toBe("off");
  });
  test("burns evidence requires report lane + 18 decimals; fallback needs Pro minimum", () => {
    const noLane = proposeRevision(PENDING_TOKEN_RECORD,
      { minimumBaseUnits: "100", burnBaseUnitsPerReport: "5", verifiedBurnMethod: "sim-holder-burn-v1", decimals: 18 },
      admin(PENDING_TOKEN_RECORD));
    expect(() => approveControl(noLane, "burns", { ...admin(noLane, "e"), evidenceDigest: "e" })).toThrow();
    const fb = approveControl(noLane, "fallback", { ...admin(noLane, "e"), evidenceDigest: "e" });
    expect(fb.approvals.fallback).not.toBeNull();
    expect(fb.switches.monthlyFallback).toBe(false); // approval enables nothing
    expect(validateRecord({ ...PENDING_TOKEN_RECORD, reportContract: CA, contract: CA }))
      .toContain("bad-report-contract");
    expect(validateRecord({ ...PENDING_TOKEN_RECORD, reportIssuer: WALLET, reportGovernor: WALLET }))
      .toContain("bad-report-contract");
  });
});

describe("included fallback ledger (kit ledger.mjs port)", () => {
  const now = 2_000_000_000, day = 86400;
  const base = { request: "one", account: "alice", wallet: "0xAB", kind: "included" as const, now, mode: "fallback" as const, eligible: true, capacity: true };
  test("one per account AND wallet, rolling 30d from success, next eligibility", () => {
    const db = new ReportLedger();
    expect(db.reserve(base).state).toBe("pending");
    expect(db.reserve(base).state).toBe("pending"); // idempotent
    expect(() => db.reserve({ ...base, request: "two", wallet: "0xCD" })).toThrow();
    expect(() => db.reserve({ ...base, request: "two", wallet: "0xab", account: "bob" })).toThrow();
    db.finish("one", "saved/1", now + 7);
    expect(db.nextIncludedEligibility("alice", "0xZZ", now)).toBe(now + 7 + 30 * day);
    expect(() => db.reserve({ ...base, request: "two", now: now + 30 * day + 6 })).toThrow();
    expect(db.reserve({ ...base, request: "two", now: now + 30 * day + 7 }).state).toBe("pending");
  });
  test("requires fallback mode, Pro eligibility, wallet, capacity", () => {
    const db = new ReportLedger();
    for (const patch of [{ mode: "burn" as const }, { eligible: false }, { mode: "paused" as const },
      { wallet: null }, { capacity: false }, { mode: "hold" as const }])
      expect(() => db.reserve({ ...base, ...patch })).toThrow();
  });
  test("failure releases included slot, never consumes a credit", () => {
    const db = new ReportLedger();
    db.recordFinal("a", "receipt", "alice");
    db.reserve(base); db.finish("one", null, now);
    db.reserve({ ...base, request: "two" }); db.finish("two", "saved/2", now + 10);
    expect(db.creditBalance("alice")).toBe(1);
  });
  test("intent/receipt deduplicate, owner immutable, credit restore once", () => {
    const db = new ReportLedger();
    expect(db.recordFinal("a", "receipt", "alice")).toBe(true);
    expect(db.recordFinal("a", "receipt", "alice")).toBe(false);
    expect(() => db.recordFinal("b", "receipt", "alice")).toThrow();
    expect(() => db.recordFinal("a", "r2", "alice")).toThrow();
    expect(() => db.recordFinal("a", "receipt", "bob")).toThrow();
    const credit = { request: "one", account: "alice", wallet: null, kind: "credit" as const, now, mode: "hold" as const, eligible: false, capacity: true };
    expect(() => db.reserve({ ...credit, account: "bob" })).toThrow();
    db.reserve(credit); expect(db.creditBalance("alice")).toBe(0);
    db.finish("one", null, now); db.finish("one", null, now);
    expect(db.creditBalance("alice")).toBe(1);
    db.reserve({ ...credit, request: "two" }); db.finish("two", "saved/2", now);
    expect(db.reserve({ ...credit, request: "two" }).state).toBe("saved"); // reopen free
    expect(() => db.finish("two", null, now)).toThrow();
  });
});

describe("burn order + receipt matching (kit receipt.mjs port)", () => {
  const order: BurnOrder = {
    id: HASH, account: "alice", wallet: WALLET, chain: 57073, token: CA,
    contract: FACTORY, priceBaseUnits: 250n, minimumBaseUnits: 25000n,
    epoch: 1n, expiresAt: 2_000_000_600,
  };
  const events: DecodedBurnEvent[] = [
    { kind: "Transfer", address: CA, index: 1, transactionHash: HASH, blockHash: HASH,
      from: WALLET, to: "0x0000000000000000000000000000000000000000", valueBaseUnits: 250n },
    { kind: "ReportBurned", address: FACTORY, index: 2, transactionHash: HASH, blockHash: HASH,
      id: HASH, holder: WALLET, amountBaseUnits: 250n, epoch: 1n },
  ];
  const receipt = { status: 1, hash: HASH, blockHash: HASH, blockNumber: 10, events };
  const canonical = { finalized: true, chain: 57073, blockHash: HASH, blockNumber: 10 };
  test("exact finalized match posts once into ledger", () => {
    expect(validateBurnOrder(order, 2_000_000_000)).toBe(true);
    expect(validateBurnOrder({ ...order, expiresAt: 2_000_000_601 }, 2_000_000_000)).toBe(false);
    const [intent, key, account] = matchBurnReceipt(receipt, order, canonical);
    const db = new ReportLedger();
    expect(db.recordFinal(intent, key, account)).toBe(true);
    expect(db.recordFinal(intent, key, account)).toBe(false);
    expect(db.creditBalance("alice")).toBe(1);
  });
  test("wrong wallet/amount/epoch, unfinalized, transfer-only all rejected", () => {
    expect(() => matchBurnReceipt(receipt, { ...order, wallet: CREATOR }, canonical)).toThrow();
    expect(() => matchBurnReceipt(receipt, { ...order, priceBaseUnits: 251n }, canonical)).toThrow();
    expect(() => matchBurnReceipt(receipt, { ...order, epoch: 2n }, canonical)).toThrow();
    expect(() => matchBurnReceipt(receipt, order, { ...canonical, finalized: false })).toThrow();
    expect(() => matchBurnReceipt({ ...receipt, events: [events[0]!] }, order, canonical)).toThrow();
    expect(() => matchBurnReceipt({ ...receipt, events: [events[1]!, { ...events[0]!, index: 3 }] }, order, canonical)).toThrow();
    expect(() => matchBurnReceipt({ ...receipt, status: 0 }, order, canonical)).toThrow();
  });
  test("no transaction path in report module; contract reference paused, migration off", () => {
    const src = readFileSync(new URL("../functions/_lib/token-report.ts", import.meta.url), "utf8");
    for (const banned of ["eth_send", "sendTransaction", "signTransaction", "privateKey", "fetch("])
      expect(src).not.toContain(banned);
    const sol = readFileSync(new URL("../contracts/InkSentinelReport.sol", import.meta.url), "utf8");
    expect(sol).toContain("STAGING REFERENCE ONLY");
    expect(sol).toContain("bool public paused = true");
    const sql = readFileSync(new URL("../supabase/migrations/202612270010_token_v3.sql", import.meta.url), "utf8");
    expect(sql).toContain("DO NOT RUN");
    expect(sql).toContain("monthly_fallback boolean not null default false");
    expect(sql).toContain("report_mode text not null default 'off'");
  });
});
