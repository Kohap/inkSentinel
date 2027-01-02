// Server-only InkSentinel token staging lane (token-kit prompt + checklist).
// NEVER import from client code and never expose as a public route as-is:
// publicTokenView() is the only projection safe to serialize publicly.
//
// Guarantees enforced here, fail-closed:
// - One revisioned launch record, starting pending with every switch OFF
//   (mirrors token-kit/pending.json). No demo contract/symbol/URL/amount.
// - Identity, listing, Pro and burns are independent controls. Approving or
//   enabling one never approves or enables another; each needs its own
//   audited approval bound to the current content revision, plus its stated
//   dependency switch already on. Material changes bump the revision and
//   clear every approval and switch.
// - Validation: Ink chain 57073 only, EIP-55 checksummed addresses, exact
//   Hookit listing allowlist, 0% team allocation, exact integer base units.
// - Pro grants and Advanced Mode burn credits are accounting logic exercised
//   with simulated fixtures only. There is deliberately no transaction path
//   in this module: nothing here can move funds or submit anything on-chain.
// Existing scanner/scoring/alert features must not depend on this module.
import { PRO_BENEFITS } from "./token-utility";
import { TOKEN_IDENTITY } from "./token-identity";
import { TOKEN_PROPOSAL } from "./token-policy";
import {
  PLANNED_FEE_DISCLOSURE, feeDisclosureBlocksActivation, feeDisclosureErrors,
  type FeeDisclosure,
} from "../../shared/tokenLaunch";
export { TOKEN_PROPOSAL, PLANNED_FEE_DISCLOSURE };
export type { FeeDisclosure };

export const TOKEN_CHAIN_ID = 57073;
export const HOOKIT_HOST = "www.hookit.fun";
export const EXPLORER_HOST = "explorer.inkonchain.com";

export type TokenSwitch = "publishIdentity" | "openListing" | "grantPro" | "acceptBurns" | "scheduleReviews" | "monthlyFallback";
export type ReportMode = "off" | "paused" | "hold" | "fallback" | "burn";
export type TokenControl = "identity" | "listing" | "pro" | "burns" | "policyReviews" | "fallback";
export const SWITCH_FOR_CONTROL: Record<TokenControl, TokenSwitch> = {
  identity: "publishIdentity", listing: "openListing", pro: "grantPro", burns: "acceptBurns", policyReviews: "scheduleReviews", fallback: "monthlyFallback",
};
/** Dependency switch that must already be ON before a control may enable.
 * Dependencies gate; they never authorize. Burns also require Pro because
 * eligibility must hold before and after the proposed burn. */
const DEPENDS_ON: Record<TokenControl, TokenSwitch[]> = {
  identity: [], listing: ["publishIdentity"],
  pro: ["publishIdentity"], burns: ["publishIdentity", "grantPro"],
  policyReviews: ["publishIdentity", "grantPro"], fallback: ["publishIdentity", "grantPro"],
};

export interface ControlApproval {
  /** Content revision this approval was granted against. */
  revision: number; approvedBy: string; approvedAt: number;
  /** Digest of the exact evidence/policy the approver reviewed. */
  evidenceDigest: string;
}
export interface TokenLaunchRecord {
  product: "InkSentinel";
  /** Content revision. Material change increments it and invalidates all
   * approvals/switches. Approval and switch writes keep the revision; the
   * persistence layer must CAS on (revision, version) - see migration. */
  revision: number;
  /** Monotonic write version for compare-and-swap persistence. */
  version: number;
  chainId: number;
  state: "pending" | "checking" | "paused";
  teamAllocationBps: number;
  allocationVerified: boolean;
  /** Reconciled initial distribution; accountedBps must reach 10000. */
  distribution: null | { teamBps: number; accountedBps: number; evidenceDigest: string };
  contract: string | null; factory: string | null; creator: string | null;
  launchTransaction: string | null; poolId: string | null;
  decimals: number | null; canonicalBlockHash: string | null;
  listingUrl: string | null;
  /** Exact integer base units as decimal strings; never floats, never
   * preview numbers. Null until separately approved policy sets them. */
  minimumBaseUnits: string | null;
  burnBaseUnitsPerReport: string | null;
  /** Identifier of an independently reviewed holder-burn mechanism, or null.
   * Naming one here still creates no transaction path in this codebase. */
  verifiedBurnMethod: string | null;
  /** Revision-3 proposal, separate from active terms. Never enables anything. */
  proposal: typeof TOKEN_PROPOSAL;
  /** Versioned fee disclosure. Hook-tax split is not applicable at a
   *  zero rate; invalid disclosure invalidates the
   *  record, and activation stays blocked while verification is pending
   *  (see feeDisclosureBlocksActivation). */
  feeDisclosure: FeeDisclosure;
  /** Report contract lane, separate from token identity. Null until a
   * reviewed deployment exists; naming one creates no transaction path. */
  reportContract: string | null; reportIssuer: string | null;
  reportGovernor: string | null; reportEpoch: number | null;
  /** Mutually exclusive offer mode; must equal deriveReportMode(record). */
  reportMode: ReportMode;
  approvals: Record<TokenControl, ControlApproval | null>;
  switches: Record<TokenSwitch, boolean>;
}

/** The pending record: switches OFF, nothing published, nothing guessed. */
export const PENDING_TOKEN_RECORD: TokenLaunchRecord = {
  product: "InkSentinel", revision: 3, version: 1, chainId: TOKEN_CHAIN_ID,
  state: "pending", teamAllocationBps: 0, allocationVerified: false,
  distribution: null, contract: null, factory: null, creator: null,
  launchTransaction: null, poolId: null, decimals: null,
  canonicalBlockHash: null, listingUrl: null, minimumBaseUnits: null,
  burnBaseUnitsPerReport: null, verifiedBurnMethod: null,
  proposal: TOKEN_PROPOSAL,
  feeDisclosure: structuredClone(PLANNED_FEE_DISCLOSURE),
  reportContract: null, reportIssuer: null, reportGovernor: null,
  reportEpoch: null, reportMode: "off",
  approvals: { identity: null, listing: null, pro: null, burns: null, policyReviews: null, fallback: null },
  switches: { publishIdentity: false, openListing: false, grantPro: false, acceptBurns: false, scheduleReviews: false, monthlyFallback: false },
};

/* ------------------------------------------------------- EIP-55 checksum */
// Pure Keccak-256 (original Keccak padding, not SHA3) so checksummed
// addresses can be verified with no new dependency.
const MASK64 = (1n << 64n) - 1n;
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROT = [
  [0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56], [27, 20, 39, 8, 14],
];
const rotl = (v: bigint, n: number) => n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK64;
function keccakF(state: bigint[]): void {
  for (let round = 0; round < 24; round++) {
    const c: bigint[] = [], d: bigint[] = [];
    for (let x = 0; x < 5; x++) c[x] = state[x]! ^ state[x + 5]! ^ state[x + 10]! ^ state[x + 15]! ^ state[x + 20]!;
    for (let x = 0; x < 5; x++) d[x] = c[(x + 4) % 5]! ^ rotl(c[(x + 1) % 5]!, 1);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) state[x + 5 * y]! ^= d[x]!;
    const b = new Array<bigint>(25).fill(0n);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++)
      b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(state[x + 5 * y]!, KECCAK_ROT[x]![y]!);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++)
      state[x + 5 * y] = b[x + 5 * y]! ^ ((~b[((x + 1) % 5) + 5 * y]! & MASK64) & b[((x + 2) % 5) + 5 * y]!);
    state[0]! ^= KECCAK_RC[round]!;
  }
}
export function keccak256Hex(ascii: string): string {
  const bytes = new TextEncoder().encode(ascii), rate = 136;
  const state = new Array<bigint>(25).fill(0n);
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  padded.set(bytes); padded[bytes.length] = 0x01; padded[padded.length - 1]! |= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate; i++) {
      const lane = Math.floor(i / 8);
      state[lane]! ^= BigInt(padded[off + i]!) << BigInt(8 * (i % 8));
    }
    keccakF(state);
  }
  let out = "";
  for (let i = 0; i < 32; i++)
    out += Number((state[Math.floor(i / 8)]! >> BigInt(8 * (i % 8))) & 0xffn).toString(16).padStart(2, "0");
  return out;
}
/** EIP-55 checksummed form of a 20-byte hex address, or null if malformed. */
export function checksumAddress(address: unknown): string | null {
  if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  const lower = address.slice(2).toLowerCase();
  if (/^0+$/.test(lower)) return null; // zero address is never a contract/wallet here
  const hash = keccak256Hex(lower);
  let out = "0x";
  for (let i = 0; i < 40; i++) out += parseInt(hash[i]!, 16) >= 8 ? lower[i]!.toUpperCase() : lower[i];
  return out;
}
/** True only for the exact checksummed casing (all-lower/all-upper fails
 * unless that happens to be the checksum encoding). */
export function isChecksummedAddress(address: unknown): address is string {
  return typeof address === "string" && checksumAddress(address) === address;
}
const isHash = (x: unknown): x is string =>
  typeof x === "string" && /^0x[0-9a-f]{64}$/.test(x) && !/^0x0+$/.test(x);
const MAX_UINT256 = (1n << 256n) - 1n;
/** Exact positive integer base units from a decimal string, else null. */
export function baseUnits(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value) || value.length > 78) return null;
  const n = BigInt(value);
  return n <= MAX_UINT256 ? n : null;
}

/** Exact Hookit listing allowlist: HTTPS, the one official host, no userinfo,
 * port, query or fragment, and the /token/<contract> route naming this exact
 * checksummed contract. Lookalike hosts and redirects cannot pass because
 * only this canonical URL shape is ever stored or published. */
export function isAllowedHookitListing(url: unknown, contract: unknown): boolean {
  if (typeof url !== "string" || !isChecksummedAddress(contract)) return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  return parsed.protocol === "https:" && parsed.hostname === HOOKIT_HOST &&
    parsed.username === "" && parsed.password === "" && parsed.port === "" &&
    parsed.search === "" && parsed.hash === "" &&
    parsed.pathname === `/token/${contract}` &&
    url === `https://${HOOKIT_HOST}/token/${contract}`;
}
export const hookitListingUrl = (contract: string) => `https://${HOOKIT_HOST}/token/${contract}`;
export const explorerUrl = (contract: string) => `https://${EXPLORER_HOST}/address/${contract}`;

/** Offer modes are mutually exclusive: burn and fallback can never both
 * be on (validation rejects it); hold = Pro only, off = no new offer. */
export function deriveReportMode(r: TokenLaunchRecord): ReportMode {
  if (!r || typeof r !== "object") return "off";
  if (r.state === "paused") return "paused";
  if (r.switches?.acceptBurns) return "burn";
  if (r.switches?.monthlyFallback) return "fallback";
  if (r.switches?.grantPro) return "hold";
  return "off";
}

/* ------------------------------------------------------------ validation */
export type ValidationError =
  | "wrong-chain" | "bad-revision" | "team-allocation-nonzero"
  | "allocation-unreconciled" | "bad-contract" | "bad-factory" | "bad-creator"
  | "bad-launch-transaction" | "bad-pool" | "bad-decimals" | "bad-block-hash"
  | "bad-listing-url" | "bad-minimum" | "bad-burn-amount" | "bad-burn-method"
  | "switch-without-approval" | "dependency-off" | "paused-with-switch-on" | "bad-proposal"
  | "bad-report-contract" | "bad-report-mode" | "offer-mode-conflict" | "bad-fee-disclosure";
/** Key-order-insensitive deep equality for JSON-shaped values
 * (jsonb round-trips reorder object keys). Bounded by the small
 * fixed proposal shape; arrays stay order-sensitive. */
function canonicalEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((v, i) => canonicalEqual(v, b[i]));
  const ka = Object.keys(a as Record<string, unknown>).sort();
  const kb = Object.keys(b as Record<string, unknown>).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] &&
    canonicalEqual((a as Record<string, unknown>)[k],
      (b as Record<string, unknown>)[k]));
}
/** Structural validation of a candidate record. An empty result means the
 * record is well-formed; it does not mean any control is approved. */
export function validateRecord(r: TokenLaunchRecord): ValidationError[] {
  const errors: ValidationError[] = [];
  if (!r || typeof r !== "object") return ["bad-revision"];
  if (r.chainId !== TOKEN_CHAIN_ID) errors.push("wrong-chain");
  if (!Number.isSafeInteger(r.revision) || r.revision < 1 ||
      !Number.isSafeInteger(r.version) || r.version < 1) errors.push("bad-revision");
  if (r.teamAllocationBps !== 0) errors.push("team-allocation-nonzero");
  // Proposal must match revision 3 exactly; any drift is a material change
  // requiring a new reviewed revision, never silent activation.
  // Canonical (key-order-insensitive) compare (reaudit 15): the
  // record round-trips through jsonb, which reorders keys, so a
  // raw JSON.stringify compare failed every stored record.
  if (!canonicalEqual(r.proposal, TOKEN_PROPOSAL)) errors.push("bad-proposal");
  // Fee disclosure must be internally exact: legacy zero tax, missing
  // direction or invented hook-tax recipients reject the record.
  if (feeDisclosureErrors(r.feeDisclosure).length > 0) errors.push("bad-fee-disclosure");
  if (r.feeDisclosure?.teamAllocationBps !== r.teamAllocationBps)
    errors.push("bad-fee-disclosure");
  if (r.distribution !== null) {
    const d = r.distribution;
    if (!d || d.teamBps !== 0 || !Number.isSafeInteger(d.accountedBps) ||
        d.accountedBps < 0 || d.accountedBps > 10_000 ||
        typeof d.evidenceDigest !== "string" || d.evidenceDigest.length === 0)
      errors.push("allocation-unreconciled");
  }
  // "0% team" may only be presented as achieved with a fully reconciled
  // distribution behind it; a policy statement alone is not verification.
  if (r.allocationVerified && !(r.distribution && r.distribution.teamBps === 0 &&
      r.distribution.accountedBps === 10_000)) errors.push("allocation-unreconciled");
  if (r.contract !== null && !isChecksummedAddress(r.contract)) errors.push("bad-contract");
  if (r.factory !== null && !isChecksummedAddress(r.factory)) errors.push("bad-factory");
  if (r.creator !== null && !isChecksummedAddress(r.creator)) errors.push("bad-creator");
  if (r.launchTransaction !== null && !isHash(r.launchTransaction)) errors.push("bad-launch-transaction");
  if (r.poolId !== null && !(typeof r.poolId === "string" && r.poolId.length >= 1 &&
      r.poolId.length <= 128 && !/\s/.test(r.poolId))) errors.push("bad-pool");
  if (r.decimals !== null && !(Number.isSafeInteger(r.decimals) && r.decimals >= 0 && r.decimals <= 255))
    errors.push("bad-decimals");
  if (r.canonicalBlockHash !== null && !isHash(r.canonicalBlockHash)) errors.push("bad-block-hash");
  if (r.listingUrl !== null && !isAllowedHookitListing(r.listingUrl, r.contract)) errors.push("bad-listing-url");
  if (r.minimumBaseUnits !== null && baseUnits(r.minimumBaseUnits) === null) errors.push("bad-minimum");
  if (r.burnBaseUnitsPerReport !== null && baseUnits(r.burnBaseUnitsPerReport) === null) errors.push("bad-burn-amount");
  if (r.verifiedBurnMethod !== null && !(typeof r.verifiedBurnMethod === "string" &&
      /^[a-z0-9][a-z0-9._-]{2,63}$/.test(r.verifiedBurnMethod))) errors.push("bad-burn-method");
  for (const addr of [r.reportContract, r.reportIssuer, r.reportGovernor])
    if (addr !== null && !isChecksummedAddress(addr)) errors.push("bad-report-contract");
  if ((r.reportContract !== null && r.reportContract === r.contract) ||
      (r.reportIssuer !== null && r.reportIssuer === r.reportGovernor))
    errors.push("bad-report-contract");
  if (r.reportEpoch !== null && !(Number.isSafeInteger(r.reportEpoch) && r.reportEpoch >= 1))
    errors.push("bad-report-contract");
  if (r.switches?.acceptBurns && r.switches?.monthlyFallback) errors.push("offer-mode-conflict");
  // State enum + boolean switches (reaudit 16): a crafted record
  // with switches.grantPro "false" (truthy string) validated and
  // projected as ON.
  if (!["pending", "checking", "paused"].includes(r.state as string))
    errors.push("bad-revision");
  if (r.product !== "InkSentinel") errors.push("bad-revision");
  if (r.switches && typeof r.switches === "object") {
    for (const v of Object.values(r.switches))
      if (typeof v !== "boolean") errors.push("bad-revision");
  } else errors.push("bad-revision");
  if (r.reportMode !== deriveReportMode(r)) errors.push("bad-report-mode");
  for (const control of Object.keys(SWITCH_FOR_CONTROL) as TokenControl[]) {
    const sw = SWITCH_FOR_CONTROL[control];
    if (!r.switches?.[sw]) continue;
    if (r.state === "paused") errors.push("paused-with-switch-on");
    if (!approvalCurrent(r, control)) errors.push("switch-without-approval");
    if (DEPENDS_ON[control].some((dep) => !r.switches[dep])) errors.push("dependency-off");
  }
  return [...new Set(errors)];
}
export function approvalCurrent(r: TokenLaunchRecord, control: TokenControl): boolean {
  const a = r?.approvals?.[control];
  return !!a && a.revision === r.revision && typeof a.approvedBy === "string" &&
    a.approvedBy.length > 0 && Number.isSafeInteger(a.approvedAt) && a.approvedAt > 0 &&
    typeof a.evidenceDigest === "string" && a.evidenceDigest.length > 0;
}
/** Evidence each control needs before it can be approved at all. */
function controlEvidenceReady(r: TokenLaunchRecord, control: TokenControl): boolean {
  switch (control) {
    case "identity":
      return r.allocationVerified && isChecksummedAddress(r.contract) &&
        isChecksummedAddress(r.factory) && isChecksummedAddress(r.creator) &&
        isHash(r.launchTransaction) && r.poolId !== null && r.decimals !== null &&
        isHash(r.canonicalBlockHash);
    case "listing":
      return isAllowedHookitListing(r.listingUrl, r.contract);
    case "pro":
      return baseUnits(r.minimumBaseUnits) !== null;
    case "burns":
      return baseUnits(r.burnBaseUnitsPerReport) !== null && r.verifiedBurnMethod !== null &&
        baseUnits(r.minimumBaseUnits) !== null && r.decimals === 18 &&
        isChecksummedAddress(r.reportContract) && isChecksummedAddress(r.reportIssuer) &&
        isChecksummedAddress(r.reportGovernor) && r.reportEpoch !== null;
    case "fallback":
      return baseUnits(r.minimumBaseUnits) !== null;
    case "policyReviews":
      return canonicalEqual(r.proposal, TOKEN_PROPOSAL) &&
        baseUnits(r.minimumBaseUnits) !== null;
  }
}

const INVALID = "Token staging record is pending or invalid";
export interface AdminCtx {
  isAuthorizedAdmin: boolean; actorId: string; expectedRevision: number;
  /** Recent reauthentication + explicit fresh confirmation of the exact
   * evidence digest being approved/enabled. */
  reauthenticated: boolean; confirmedEvidenceDigest: string;
  confirmedAt: number; now: number;
}
function requireAdmin(r: TokenLaunchRecord, ctx: AdminCtx, digest?: string): void {
  const fresh = Number.isSafeInteger(ctx.now) && Number.isSafeInteger(ctx.confirmedAt) &&
    ctx.confirmedAt <= ctx.now + 30_000 && ctx.now - ctx.confirmedAt <= 300_000;
  if (!ctx.isAuthorizedAdmin || !ctx.reauthenticated || !fresh ||
      typeof ctx.actorId !== "string" || ctx.actorId.length === 0 ||
      ctx.expectedRevision !== r.revision ||
      (digest !== undefined && ctx.confirmedEvidenceDigest !== digest) ||
      validateRecord(r).length > 0) throw new Error(INVALID);
}
const clone = (r: TokenLaunchRecord): TokenLaunchRecord => structuredClone(r);

/** Material change: new content revision, every approval cleared and every
 * switch OFF. The only way candidate identity/policy fields may change. */
export function proposeRevision(
  current: TokenLaunchRecord,
  patch: Partial<Omit<TokenLaunchRecord, "revision" | "version" | "approvals" | "switches" | "product" | "reportMode">>,
  ctx: AdminCtx,
): TokenLaunchRecord {
  requireAdmin(current, ctx);
  const next: TokenLaunchRecord = {
    ...clone(current), ...structuredClone(patch),
    product: "InkSentinel", revision: current.revision + 1, version: current.version + 1,
    approvals: { identity: null, listing: null, pro: null, burns: null, policyReviews: null, fallback: null },
    switches: { publishIdentity: false, openListing: false, grantPro: false, acceptBurns: false, scheduleReviews: false, monthlyFallback: false },
    reportMode: "off",
  };
  if (validateRecord(next).length > 0) throw new Error(INVALID);
  return next;
}

/** Approve exactly one control against the current revision. Approving one
 * control touches no other approval and enables no switch. */
export function approveControl(
  current: TokenLaunchRecord, control: TokenControl,
  ctx: AdminCtx & { evidenceDigest: string },
): TokenLaunchRecord {
  requireAdmin(current, ctx, ctx.evidenceDigest);
  if (!controlEvidenceReady(current, control)) throw new Error(INVALID);
  const next = clone(current);
  next.version += 1;
  next.approvals[control] = {
    revision: current.revision, approvedBy: ctx.actorId,
    approvedAt: ctx.now, evidenceDigest: ctx.evidenceDigest,
  };
  return next;
}

/** Enable exactly one switch. Requires that control's own current approval
 * (confirmed by digest) and its dependency switches already on. */
export function enableSwitch(
  current: TokenLaunchRecord, control: TokenControl, ctx: AdminCtx,
): TokenLaunchRecord {
  const approval = current.approvals[control];
  requireAdmin(current, ctx, approval?.evidenceDigest);
  if (current.state === "paused" || !approvalCurrent(current, control) ||
      !controlEvidenceReady(current, control) ||
      DEPENDS_ON[control].some((dep) => !current.switches[dep])) throw new Error(INVALID);
  // Mode switch requires stopping + reconciling the other offer first:
  // never flip burn<->fallback in one step or during ambiguous orders.
  if ((control === "burns" && current.switches.monthlyFallback) ||
      (control === "fallback" && current.switches.acceptBurns)) throw new Error(INVALID);
  const next = clone(current);
  next.version += 1;
  next.switches[SWITCH_FOR_CONTROL[control]] = true;
  next.reportMode = deriveReportMode(next);
  return next;
}

/** Emergency stop / disable: authorized admin + expected revision only, so a
 * missing digest can never block it. Disabling a dependency also turns its
 * dependents off; approvals are retained but inert while switches are off,
 * and re-enabling still needs fresh confirmation per control. */
export function disableSwitch(
  current: TokenLaunchRecord, control: TokenControl,
  ctx: { isAuthorizedAdmin: boolean; actorId: string; expectedRevision: number },
): TokenLaunchRecord {
  if (!ctx.isAuthorizedAdmin || !ctx.actorId || ctx.expectedRevision !== current.revision)
    throw new Error(INVALID);
  // Runtime-invalid control must reject, not write
  // switches["undefined"] and report success (reaudit 16).
  if (!Object.hasOwn(SWITCH_FOR_CONTROL, control)) throw new Error(INVALID);
  const next = clone(current);
  next.version += 1;
  const off = (c: TokenControl) => { next.switches[SWITCH_FOR_CONTROL[c]] = false; };
  off(control);
  if (control === "identity") { off("listing"); off("pro"); off("burns"); off("policyReviews"); off("fallback"); }
  if (control === "pro") { off("burns"); off("policyReviews"); off("fallback"); }
  next.reportMode = deriveReportMode(next);
  return next;
}
export function pauseAll(
  current: TokenLaunchRecord,
  ctx: { isAuthorizedAdmin: boolean; actorId: string; expectedRevision: number },
): TokenLaunchRecord {
  const next = disableSwitch(current, "identity", ctx);
  next.state = "paused";
  next.reportMode = "paused";
  return next;
}

/* ------------------------------------------------------- public projection */
export interface PublicTokenView {
  state: "pending" | "checking" | "identity" | "paused";
  chainId: number; copy: string;
  contract: string | null; explorerUrl: string | null;
  listingUrl: string | null; allocationLabel: string;
  minimumBaseUnits: string | null; burnBaseUnitsPerReport: string | null;
  switches: Record<TokenSwitch, boolean>; revision: number; reportMode: ReportMode;
  /** Same versioned disclosure as the launch config; no hook-tax
   *  recipients exist to publish at a zero rate. */
  feeDisclosure: FeeDisclosure;
  feeVerificationPending: boolean;
}
/** Status-only until identity is approved AND published. Candidate contract,
 * listing, minimum and burn amount never leak through this projection, and
 * any invalid/conflicted record collapses back to pending. */
export function publicTokenView(r: TokenLaunchRecord): PublicTokenView {
  const base: PublicTokenView = {
    state: "pending", chainId: TOKEN_CHAIN_ID,
    copy: "InkSentinel is free to scan. No official token contract has been published here.",
    contract: null, explorerUrl: null, listingUrl: null,
    allocationLabel: "0% team allocation planned",
    minimumBaseUnits: null, burnBaseUnitsPerReport: null,
    switches: { publishIdentity: false, openListing: false, grantPro: false, acceptBurns: false, scheduleReviews: false, monthlyFallback: false },
    reportMode: "off",
    // Invalid/conflicted records publish the canonical pending
    // disclosure, never candidate fee terms.
    feeDisclosure: structuredClone(PLANNED_FEE_DISCLOSURE),
    feeVerificationPending: true,
    revision: Number.isSafeInteger(r?.revision) ? r.revision : 1,
  };
  if (!r || validateRecord(r).length > 0) return base;
  // Until identity is published the fee disclosure must not leak
  // candidate contract/factory/pool/creator destination (reaudit
  // 15), same redaction publicLaunchConfig applies.
  const redactedFee = structuredClone(r.feeDisclosure);
  redactedFee.verification.contract = null;
  redactedFee.verification.factory = null;
  redactedFee.verification.poolId = null;
  redactedFee.verification.launchTransaction = null;
  redactedFee.baseFee.creatorDestination = null;
  if (redactedFee.baseFee.creatorDestinationStatus === "verified")
    redactedFee.baseFee.creatorDestinationStatus = "pending";
  if (redactedFee.status === "verified")
    redactedFee.status = "pending-verification";
  redactedFee.verification.evidenceDigest = null;
  redactedFee.verification.verifiedAtUtcMs = null;
  const fee = {
    feeDisclosure: redactedFee,
    feeVerificationPending: feeDisclosureBlocksActivation(r.feeDisclosure),
  };
  if (r.state === "paused") return { ...base, ...fee, state: "paused", reportMode: "paused",
    copy: "Token actions are paused. The scanner and saved work remain available." };
  if (!r.switches.publishIdentity || !approvalCurrent(r, "identity") ||
      !controlEvidenceReady(r, "identity"))
    return r.contract ? { ...base, ...fee, state: "checking",
      copy: "Contract verification pending. Check back here for the official address." } : { ...base, ...fee };
  const listingOn = r.switches.openListing && approvalCurrent(r, "listing") &&
    isAllowedHookitListing(r.listingUrl, r.contract);
  const proOn = r.switches.grantPro && approvalCurrent(r, "pro") &&
    baseUnits(r.minimumBaseUnits) !== null &&
    !feeDisclosureBlocksActivation(r.feeDisclosure);
  // Full evidence check, same as approval requires (reaudit 16):
  // the projection is the last line of defense.
  const burnsOn = proOn && r.switches.acceptBurns && approvalCurrent(r, "burns") &&
    controlEvidenceReady(r, "burns");
  const fallbackOn = proOn && !burnsOn && r.switches.monthlyFallback
    && approvalCurrent(r, "fallback") && controlEvidenceReady(r, "fallback");
  return {
    state: "identity", chainId: TOKEN_CHAIN_ID,
    copy: `${TOKEN_IDENTITY.label} · Ink ${TOKEN_CHAIN_ID}`,
    contract: r.contract, explorerUrl: explorerUrl(r.contract!),
    listingUrl: listingOn ? r.listingUrl : null,
    allocationLabel: "0% team allocation · View distribution",
    minimumBaseUnits: proOn ? r.minimumBaseUnits : null,
    burnBaseUnitsPerReport: burnsOn ? r.burnBaseUnitsPerReport : null,
    switches: { publishIdentity: true, openListing: listingOn, grantPro: proOn, acceptBurns: burnsOn,
      scheduleReviews: proOn && r.switches.scheduleReviews && approvalCurrent(r, "policyReviews")
        && controlEvidenceReady(r, "policyReviews"),
      monthlyFallback: fallbackOn },
    reportMode: burnsOn ? "burn" : fallbackOn ? "fallback" : proOn ? "hold" : "off",
    feeDisclosure: structuredClone(r.feeDisclosure),
    feeVerificationPending: fee.feeVerificationPending,
    revision: r.revision,
  };
}

/* ------------------------------------------------- Pro grant accounting */
export interface ProGrant {
  accountId: string; wallet: string; revision: number;
  checkedAt: number; expiresAt: number; paused: boolean;
}
export type ProDeny = "disabled" | "unlinked" | "wallet-in-use" | "account-has-wallet"
  | "below-minimum" | "unknown-balance" | "expired-or-revision" | "paused";
export type ProResult = { allowed: true; grant: ProGrant } | { allowed: false; reason: ProDeny };

/** Simulated-fixture Pro evaluation: verified linked wallet + server-side
 * confirmed balance in integer base units. A null balance (provider failure)
 * is unknown, never zero and never an extension. One qualifying account per
 * wallet and one wallet per account. Grants are short-lived and bound to
 * account, wallet and record revision. */
export function evaluateProGrant(q: {
  record: TokenLaunchRecord; accountId: string; wallet: string | null;
  balanceBaseUnits: bigint | null; now: number;
  existingGrant?: ProGrant | null; walletOwnerAccountId?: string | null;
}): ProResult {
  const view = publicTokenView(q.record);
  if (!view.switches.grantPro || q.record.state === "paused") return { allowed: false, reason: "disabled" };
  if (!q.accountId || !isChecksummedAddress(q.wallet)) return { allowed: false, reason: "unlinked" };
  if (q.walletOwnerAccountId && q.walletOwnerAccountId !== q.accountId)
    return { allowed: false, reason: "wallet-in-use" };
  if (q.existingGrant && q.existingGrant.accountId === q.accountId &&
      q.existingGrant.wallet !== q.wallet) return { allowed: false, reason: "account-has-wallet" };
  if (q.balanceBaseUnits === null || typeof q.balanceBaseUnits !== "bigint" || q.balanceBaseUnits < 0n)
    return { allowed: false, reason: "unknown-balance" };
  if (!Number.isSafeInteger(q.now) || q.now <= 0) return { allowed: false, reason: "unknown-balance" };
  if (q.balanceBaseUnits < baseUnits(q.record.minimumBaseUnits)!)
    return { allowed: false, reason: "below-minimum" };
  return { allowed: true, grant: {
    accountId: q.accountId, wallet: q.wallet, revision: q.record.revision,
    checkedAt: q.now, expiresAt: q.now + PRO_BENEFITS.grantLifetimeMs, paused: false,
  } };
}
export function proGrantValid(
  grant: ProGrant | null, record: TokenLaunchRecord, accountId: string, wallet: string, now: number,
): boolean {
  return !!grant && publicTokenView(record).switches.grantPro &&
    grant.accountId === accountId && grant.wallet === wallet &&
    grant.revision === record.revision && !grant.paused &&
    Number.isSafeInteger(now) && grant.checkedAt <= now && grant.expiresAt > now &&
    grant.expiresAt - grant.checkedAt <= PRO_BENEFITS.grantLifetimeMs;
}

/* ------------------------------------------- burn credit accounting (sim) */
/** Simulated receipt fixture. The `simulated: true` marker is mandatory:
 * this ledger can never credit a real on-chain event, because no real
 * transaction path exists yet. A future release replaces the fixture source
 * with independently validated receipts behind the same accounting rules. */
export interface SimulatedBurnReceipt {
  simulated: true; chainId: number; contract: string; sender: string;
  method: string; amountBaseUnits: string; supplyReductionBaseUnits: string;
  txHash: string; logIndex: number;
  status: "confirmed" | "failed" | "needs-review";
  postBurnBalanceBaseUnits: string;
}
export interface BurnIntent {
  id: string; accountId: string; wallet: string; revision: number;
  amountBaseUnits: string; method: string; createdAt: number; expiresAt: number;
  state: "open" | "confirmed" | "failed" | "needs-review" | "expired";
}
type CreditEntry = { kind: "earn" | "reserve" | "settle" | "restore"; accountId: string; ref: string; at: number };

/** In-memory model of the durable ledger (see migration for the persisted
 * shape and its uniqueness constraints). Credits are nontransferable and
 * nonexpiring, survive losing Pro, and one confirmed eligible burn earns
 * exactly one. Reopening a settled report is free; failed jobs restore. */
export class SimulatedBurnCreditLedger {
  readonly simulated = true;
  private intents = new Map<string, BurnIntent>();
  private consumedReceipts = new Set<string>(); // chain/txHash/logIndex
  private balances = new Map<string, number>();
  private reservations = new Map<string, { accountId: string; state: "reserved" | "settled" | "restored" }>();
  readonly entries: CreditEntry[] = [];
  private counter = 0;

  creditBalance(accountId: string): number { return this.balances.get(accountId) ?? 0; }

  /** Preview + single-use expiring intent. Blocks, before anything could be
   * submitted, a burn that would cross the Pro minimum. Creates no
   * transaction and asks for no approval of any kind. */
  createIntent(q: {
    record: TokenLaunchRecord; accountId: string; wallet: string;
    balanceBaseUnits: bigint | null; proEligible: boolean; now: number;
  }): BurnIntent {
    const view = publicTokenView(q.record);
    if (!view.switches.acceptBurns || !q.proEligible || !q.accountId ||
        !isChecksummedAddress(q.wallet) || q.balanceBaseUnits === null ||
        typeof q.balanceBaseUnits !== "bigint" || !Number.isSafeInteger(q.now))
      throw new Error(INVALID);
    for (const i of this.intents.values()) {
      if (i.state === "open" && q.now > i.expiresAt) i.state = "expired";
      if (i.accountId === q.accountId && (i.state === "open" || i.state === "needs-review"))
        throw new Error(INVALID); // reconcile the prior intent before any retry
    }
    const amount = baseUnits(q.record.burnBaseUnitsPerReport)!;
    const minimum = baseUnits(q.record.minimumBaseUnits)!;
    if (q.balanceBaseUnits - amount < minimum) throw new Error(INVALID);
    const intent: BurnIntent = {
      id: `sim-intent-${++this.counter}`, accountId: q.accountId, wallet: q.wallet,
      revision: q.record.revision, amountBaseUnits: amount.toString(),
      method: q.record.verifiedBurnMethod!, createdAt: q.now,
      expiresAt: q.now + 600_000, state: "open",
    };
    this.intents.set(intent.id, intent);
    return structuredClone(intent);
  }

  /** Credit exactly once from a simulated confirmed receipt that matches the
   * intent on chain, contract, sender, method, amount, attributable supply
   * reduction and post-burn Pro eligibility. Auto-burn, dead-address and
   * ordinary transfers never match the verified method and earn nothing. */
  confirmSimulated(intentId: string, receipt: SimulatedBurnReceipt, record: TokenLaunchRecord, now: number): number {
    const intent = this.intents.get(intentId);
    if (!intent || intent.state === "confirmed" || intent.state === "failed") throw new Error(INVALID);
    if ((intent.state === "open" || intent.state === "needs-review")
        && now > intent.expiresAt) {
      intent.state = "expired"; throw new Error(INVALID);
    }
    const key = `${receipt?.chainId}/${receipt?.txHash}/${receipt?.logIndex}`;
    const amount = baseUnits(intent.amountBaseUnits)!;
    const minimum = baseUnits(record.minimumBaseUnits);
    const valid = receipt?.simulated === true && receipt.chainId === TOKEN_CHAIN_ID &&
      receipt.contract === record.contract && isChecksummedAddress(receipt.contract) &&
      receipt.sender === intent.wallet && receipt.method === intent.method &&
      receipt.method === record.verifiedBurnMethod &&
      baseUnits(receipt.amountBaseUnits) === amount &&
      baseUnits(receipt.supplyReductionBaseUnits) === amount &&
      isHash(receipt.txHash) && Number.isSafeInteger(receipt.logIndex) && receipt.logIndex >= 0 &&
      minimum !== null && (baseUnits(receipt.postBurnBalanceBaseUnits) ?? -1n) >= minimum &&
      intent.revision === record.revision; // pause never blocks reconciliation
    if (!valid) throw new Error(INVALID);
    if (receipt.status === "needs-review") { intent.state = "needs-review"; return this.creditBalance(intent.accountId); }
    if (receipt.status === "failed") { intent.state = "failed"; return this.creditBalance(intent.accountId); }
    if (receipt.status !== "confirmed" || this.consumedReceipts.has(key)) throw new Error(INVALID);
    this.consumedReceipts.add(key);
    intent.state = "confirmed";
    this.balances.set(intent.accountId, this.creditBalance(intent.accountId) + 1);
    this.entries.push({ kind: "earn", accountId: intent.accountId, ref: key, at: now });
    return this.creditBalance(intent.accountId);
  }

  /** Spend one credit: reserve atomically by owner + report request id.
   * Idempotent for the same request; settle once the report is durably
   * saved, restore on confirmed job failure. No Pro check: earned credits
   * remain redeemable after a balance drop. */
  reserveCredit(accountId: string, reportRequestId: string, now: number): boolean {
    if (!accountId || !reportRequestId) return false;
    const existing = this.reservations.get(reportRequestId);
    if (existing && existing.state !== "restored")
      return existing.accountId === accountId;
    if (existing && existing.accountId !== accountId) return false;
    if (this.creditBalance(accountId) < 1) return false;
    this.balances.set(accountId, this.creditBalance(accountId) - 1);
    this.reservations.set(reportRequestId, { accountId, state: "reserved" });
    this.entries.push({ kind: "reserve", accountId, ref: reportRequestId, at: now });
    return true;
  }
  settleCredit(accountId: string, reportRequestId: string, now: number): boolean {
    const r = this.reservations.get(reportRequestId);
    if (!r || r.accountId !== accountId) return false;
    if (r.state === "settled") return true; // reopening a saved report is free
    if (r.state !== "reserved") return false;
    r.state = "settled";
    this.entries.push({ kind: "settle", accountId, ref: reportRequestId, at: now });
    return true;
  }
  restoreCredit(accountId: string, reportRequestId: string, now: number): boolean {
    const r = this.reservations.get(reportRequestId);
    if (!r || r.accountId !== accountId || r.state !== "reserved") return false;
    r.state = "restored";
    this.balances.set(accountId, this.creditBalance(accountId) + 1);
    this.entries.push({ kind: "restore", accountId, ref: reportRequestId, at: now });
    return true;
  }
  /** Credits are nontransferable and have no cash-out. */
  transferCredit(): never { throw new Error(INVALID); }
}
