// Server-only InkSentinel token policy revision 3 (staging, switches OFF).
// Proposal values are separate from the active launch record: nothing here
// approves, enables, or transacts. Ported from token-kit policy.mjs/Pricing.md.
import {
  PLANNED_FEE_DISCLOSURE, feeDisclosureBlocksActivation, feeDisclosureErrors,
  type FeeDisclosure,
} from "../../shared/tokenLaunch";
export { PLANNED_FEE_DISCLOSURE };
export const TOKEN_PROPOSAL = Object.freeze({
  initialSupplyTokens: "1000000000", devBuyTokens: "0", extraHookTaxBps: 0,
  // Direction-explicit fee terms, sourced from the one versioned
  // disclosure (shared/tokenLaunch) so policy and copy cannot drift.
  // extraHookTaxBps above is the legacy single-value alias of these.
  feeDisclosureVersion: PLANNED_FEE_DISCLOSURE.version,
  hookTaxBuyBps: PLANNED_FEE_DISCLOSURE.hookTax.buyBps,
  hookTaxSellBps: PLANNED_FEE_DISCLOSURE.hookTax.sellBps,
  hookitBaseFeeBps: PLANNED_FEE_DISCLOSURE.baseFee.bps,
  totalFeeBeforeOtherChargesBps: PLANNED_FEE_DISCLOSURE.totalBeforeOtherChargesBps.buy,
  feeSplitStatus: PLANNED_FEE_DISCLOSURE.split.status,
  feeSettlementStatus: PLANNED_FEE_DISCLOSURE.split.settlement,
  feeVerificationStatus: PLANNED_FEE_DISCLOSURE.status,
  proHoldTokens: "25000", burnTokensPerReport: "250", creditsPerBurn: 1,
  reviewDays: 30, noticeDays: 7, holdTargetUsdCents: 2500,
  burnTargetUsdCents: 25, reduceOnly: true, autoApply: false,
  includedReportsPerWindow: 1, windowSeconds: 2592000, orderMaxSeconds: 600,
});
export const INCLUDED_WINDOW_SECONDS = 2592000;
export const ORDER_MAX_SECONDS = 600;
export const INITIAL_POLICY = Object.freeze({ hold: 25000n, burn: 250n });
export const INITIAL_SUPPLY = 1000000000n;
export interface PolicyRate { hold: bigint; burn: bigint }
const positive = (x: unknown): x is bigint => typeof x === "bigint" && x > 0n;
export function validatePolicyRate(rate: PolicyRate): void {
  if (!positive(rate?.hold) || !positive(rate?.burn) ||
      rate.hold > INITIAL_POLICY.hold || rate.burn > INITIAL_POLICY.burn)
    throw new RangeError("Invalid approved policy");
}
export function wholeToBaseUnits(whole: bigint, decimals: number): bigint {
  if (typeof whole !== "bigint" || whole < 0n || !Number.isInteger(decimals) ||
      decimals < 0 || decimals > 255) throw new RangeError("Invalid token units");
  const full = INITIAL_SUPPLY * 10n ** BigInt(decimals);
  if (full >= 2n ** 256n || whole > INITIAL_SUPPLY) throw new RangeError("Impossible supply");
  return whole * 10n ** BigInt(decimals);
}
/** Exact-boundary check. Exactly 25,000 qualifies for Pro; 25,250 funds one
 * burn while retaining Pro. Shortfalls are exact whole-token amounts. */
export function checkPolicyBalance(balanceBase: bigint, decimals: number, rate: PolicyRate = INITIAL_POLICY) {
  validatePolicyRate(rate);
  if (typeof balanceBase !== "bigint" || balanceBase < 0n ||
      balanceBase > wholeToBaseUnits(INITIAL_SUPPLY, decimals))
    throw new RangeError("Invalid balance");
  const hold = wholeToBaseUnits(rate.hold, decimals);
  const burn = wholeToBaseUnits(rate.burn, decimals);
  const short = (need: bigint) => balanceBase >= need ? 0n : need - balanceBase;
  return {
    meetsMinimum: balanceBase >= hold,
    enoughForOne: balanceBase >= hold + burn,
    maxReports: balanceBase >= hold ? (balanceBase - hold) / burn : 0n,
    heldBaseUnits: balanceBase, requiredBaseUnits: hold,
    shortfallBaseUnits: short(hold), shortfallForOneBurnBaseUnits: short(hold + burn),
  };
}
/** Genesis mismatch stops activation: Hookit Factory v3 plan is exactly 1B
 * whole tokens, 0% team, zero dev buy, 0% (0 bps) hook tax. */
export function genesisMatchesProposal(q: {
  supplyWholeTokens: bigint; teamBps: number; devBuyWholeTokens: bigint; extraHookTaxBps: number;
}): boolean {
  return q.supplyWholeTokens === INITIAL_SUPPLY && q.teamBps === 0 &&
    q.devBuyWholeTokens === 0n && q.extraHookTaxBps === 0;
}
/** Direction-explicit genesis fee check against the disclosure: buy and
 * sell hook tax (both planned at zero) and the separate Hookit base
 * fee must each match the planned bps. Any nonzero hook tax fails,
 * and the base fee is never hidden behind the zero hook tax. Observed
 * values come from read-only launch evidence; nothing is assumed. */
export function genesisFeeMatchesDisclosure(q: {
  teamBps: number; devBuyWholeTokens: bigint;
  hookTaxBuyBps: number; hookTaxSellBps: number; hookitBaseFeeBps: number;
}, d: FeeDisclosure = PLANNED_FEE_DISCLOSURE): boolean {
  return feeDisclosureErrors(d).length === 0 &&
    q.teamBps === d.teamAllocationBps &&
    q.devBuyWholeTokens === BigInt(d.developerPreBuyTokens) &&
    q.hookTaxBuyBps === d.hookTax.buyBps &&
    q.hookTaxSellBps === d.hookTax.sellBps &&
    q.hookitBaseFeeBps === d.baseFee.bps;
}
/** True only when fee terms and temporary fees are verified; while
 * pending, Copy CA, Buy and utility stay blocked. */
export function feeActivationReady(d: FeeDisclosure = PLANNED_FEE_DISCLOSURE): boolean {
  return !feeDisclosureBlocksActivation(d);
}
/** 30-day reduce-only review proposal. Inputs must be 30 complete UTC days
 * of daily TWAP USD x genesis supply, rounded up, quality-gated upstream.
 * Bad data holds current rates. Result is a proposal only: owner approval
 * plus 7 days public notice are required elsewhere; never auto-applies,
 * never increases, never zero-cost. */
export function reviewPolicy(daily: bigint[], qualityPassed: boolean, current: PolicyRate = INITIAL_POLICY) {
  validatePolicyRate(current);
  const hold = (reason: string) => ({ status: "hold" as const, reason, ...current, autoApply: false, noticeDays: 7 });
  if (qualityPassed !== true || !Array.isArray(daily) || daily.length !== 30 ||
      !Array.from(daily).every(positive)) return hold("unverified window");
  const v = [...daily].sort((a, b) => a === b ? 0 : a < b ? -1 : 1);
  const usd = (v[14]! + v[15]! + 1n) / 2n;
  const min = (a: bigint, b: bigint) => a < b ? a : b;
  const nextHold = min(current.hold, 25n * INITIAL_SUPPLY / usd);
  const nextBurn = min(current.burn, INITIAL_SUPPLY / (4n * usd));
  if (!nextHold || !nextBurn) return hold("manual review required");
  if (nextHold === current.hold && nextBurn === current.burn) return hold("no reduction");
  return { status: "propose" as const, reason: "reduction", hold: nextHold, burn: nextBurn, autoApply: false, noticeDays: 7 };
}
