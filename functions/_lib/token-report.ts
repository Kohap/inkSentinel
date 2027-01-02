// Server-only Advanced Mode report ledger model (token kit V3, staging).
// Ported from kit ledger.mjs + receipt.mjs + Integration.md as a pure,
// dependency-free model. This is NOT wired to any route, database, RPC or
// wallet: no transaction path exists here. Production must port the same
// constraints to the real datastore (unique intent/receipt, serializable
// account+wallet locking, transactional reservation + outbox) and only a
// trusted finality worker may call recordFinal / matchBurnReceipt with
// evidence it fetched itself. Browser-supplied receipts, finality flags,
// account mappings, balances or policy amounts must never reach this code.
import { INCLUDED_WINDOW_SECONDS, ORDER_MAX_SECONDS } from "./token-policy";
import { TOKEN_CHAIN_ID, isChecksummedAddress, type ReportMode } from "./token-staging";

export { INCLUDED_WINDOW_SECONDS, ORDER_MAX_SECONDS };
const INVALID = "Report offer unavailable or conflicting request";
const valid = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const isHash = (x: unknown): x is string =>
  typeof x === "string" && /^0x[0-9a-f]{64}$/.test(x) && !/^0x0+$/.test(x);
const normWallet = (w: unknown) => (typeof w === "string" ? w.toLowerCase() : "");

export interface ReportJob {
  request: string; account: string; wallet: string;
  kind: "credit" | "included";
  state: "pending" | "saved" | "failed";
  completedAt: number | null; output: string | null;
}

/** In-memory model of the durable ledger. Credits (earned by a confirmed
 * burn) are nonexpiring, account-bound and independent of the included
 * fallback allowance. The included allowance is one report per eligible
 * account AND wallet per rolling 30-day window from durable success, no
 * rollover, no accumulation; failure releases it. Switching account,
 * wallet or mode cannot reset the window. */
export class ReportLedger {
  private credits = new Map<string, { receipt: string; account: string; spentBy: string | null }>();
  private receipts = new Map<string, string>(); // receipt -> intent
  private jobs = new Map<string, ReportJob>();

  /** Exactly-once credit posting: intent and receipt each unique, owner
   * immutable. Returns true only for the first posting. */
  recordFinal(intent: string, receipt: string, account: string): boolean {
    if (![intent, receipt, account].every(valid)) throw new Error(INVALID);
    const existing = this.credits.get(intent);
    if (existing) {
      if (existing.receipt !== receipt || existing.account !== account) throw new Error(INVALID);
      return false;
    }
    if (this.receipts.has(receipt)) throw new Error(INVALID);
    this.credits.set(intent, { receipt, account, spentBy: null });
    this.receipts.set(receipt, intent);
    return true;
  }
  creditBalance(account: string): number {
    let n = 0;
    for (const c of this.credits.values()) if (c.account === account && c.spentBy === null) n++;
    return n;
  }
  /** Next included-report eligibility (epoch seconds) for an account+wallet
   * pair, or null if eligible now. Pending included jobs block; the window
   * runs from the later last success of either side. */
  nextIncludedEligibility(account: string, wallet: string, now: number): number | null {
    const w = normWallet(wallet);
    let latest: number | null = null;
    for (const j of this.jobs.values()) {
      if (j.kind !== "included" || (j.account !== account && j.wallet !== w)) continue;
      if (j.state === "pending") return Number.POSITIVE_INFINITY;
      if (j.state === "saved" && j.completedAt !== null)
        latest = latest === null ? j.completedAt : Math.max(latest, j.completedAt);
    }
    if (latest === null || now >= latest + INCLUDED_WINDOW_SECONDS) return null;
    return latest + INCLUDED_WINDOW_SECONDS;
  }
  /** Atomically reserve one benefit. Idempotent for the same request id +
   * account + kind + wallet; any conflict throws. Included requires
   * fallback mode, verified Pro eligibility and capacity; credit requires
   * an unspent earned credit and works in hold/fallback/burn modes,
   * below the Pro minimum, with no silent substitution between benefits. */
  reserve(q: {
    request: string; account: string; wallet: string | null;
    kind: "credit" | "included"; now: number; mode: ReportMode;
    eligible: boolean; capacity: boolean;
  }): ReportJob {
    if (!valid(q.request) || !valid(q.account) || !["credit", "included"].includes(q.kind))
      throw new Error(INVALID);
    const wallet = normWallet(q.wallet);
    const old = this.jobs.get(q.request);
    if (old && old.state !== "failed") {
      if (old.account !== q.account || old.kind !== q.kind || old.wallet !== wallet)
        throw new Error(INVALID);
      return structuredClone(old);
    }
    // A failed job restored its credit (reaudit 16): re-reserving
    // the same request id must be able to succeed, not return the
    // terminal failure forever.
    if (old && (old.account !== q.account || old.kind !== q.kind
        || old.wallet !== wallet)) throw new Error(INVALID);
    if (q.capacity !== true || !["hold", "fallback", "burn"].includes(q.mode))
      throw new Error(INVALID);
    if (q.kind === "included") {
      if (q.mode !== "fallback" || q.eligible !== true || !valid(wallet) ||
          !Number.isSafeInteger(q.now) || q.now < 0 ||
          this.nextIncludedEligibility(q.account, wallet, q.now) !== null)
        throw new Error(INVALID);
    } else {
      const entry = [...this.credits.entries()]
        .find(([, c]) => c.account === q.account && c.spentBy === null);
      if (!entry) throw new Error(INVALID);
      entry[1].spentBy = q.request;
    }
    const job: ReportJob = {
      request: q.request, account: q.account, wallet, kind: q.kind,
      state: "pending", completedAt: null, output: null,
    };
    this.jobs.set(q.request, job);
    return structuredClone(job);
  }
  /** Trusted worker finish: durable output id = success (starts the
   * included window), null = confirmed terminal failure (restores the
   * credit / releases the included slot exactly once). Reopening a saved
   * report is free; a settled job cannot change outcome. */
  finish(request: string, output: string | null, now: number): ReportJob {
    const j = this.jobs.get(request);
    if (!j || !Number.isSafeInteger(now) || now < 0 || (output !== null && !valid(output)))
      throw new Error(INVALID);
    if (j.state !== "pending") {
      if (j.output !== output) throw new Error(INVALID);
      return structuredClone(j);
    }
    if (output === null)
      for (const c of this.credits.values()) if (c.spentBy === request) c.spentBy = null;
    j.state = output === null ? "failed" : "saved";
    j.completedAt = now; j.output = output;
    return structuredClone(j);
  }
}

/* ------------------------------------- burn order + receipt matching */
export interface BurnOrder {
  id: string; account: string; wallet: string; chain: number;
  token: string; contract: string; priceBaseUnits: bigint;
  minimumBaseUnits: bigint; epoch: bigint; expiresAt: number;
}
/** Order terms are server-issued, single-use and short-lived (<=600s).
 * The holder must retain the Pro minimum after the exact burn. */
export function validateBurnOrder(order: BurnOrder, now: number): boolean {
  return isHash(order?.id) && valid(order.account) &&
    isChecksummedAddress(order.wallet) && order.chain === TOKEN_CHAIN_ID &&
    isChecksummedAddress(order.token) && isChecksummedAddress(order.contract) &&
    order.token !== order.contract &&
    typeof order.priceBaseUnits === "bigint" && order.priceBaseUnits > 0n &&
    typeof order.minimumBaseUnits === "bigint" && order.minimumBaseUnits > 0n &&
    typeof order.epoch === "bigint" && order.epoch > 0n &&
    Number.isSafeInteger(order.expiresAt) && Number.isSafeInteger(now) &&
    order.expiresAt > now && order.expiresAt - now <= ORDER_MAX_SECONDS;
}
export interface DecodedBurnEvent {
  kind: "ReportBurned" | "Transfer"; address: string; index: number;
  removed?: boolean; transactionHash: string; blockHash: string;
  id?: string; holder?: string; amountBaseUnits?: bigint; epoch?: bigint;
  from?: string; to?: string; valueBaseUnits?: bigint;
}
const ZERO = "0x0000000000000000000000000000000000000000";
const sameAddr = (a: unknown, b: unknown) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/** Match a worker-fetched, canonical-finalized receipt (decoded events)
 * to a reserved order. Exactly one ReportBurned from the approved report
 * contract, bound to order id, holder, exact amount and epoch, preceded
 * by the token Transfer-to-zero of the exact amount. A Transfer log alone,
 * an ordinary/dead-address transfer, Auto-Burn or any mismatch earns
 * nothing. Returns [intent, receiptKey, account] for recordFinal. */
export function matchBurnReceipt(
  receipt: { status: number; hash: string; blockHash: string; blockNumber: number; events: DecodedBurnEvent[] },
  order: BurnOrder,
  canonical: { finalized: boolean; chain: number; blockHash: string; blockNumber: number },
): [string, string, string] {
  const bad = () => { throw new Error("Unmatched burn"); };
  if (canonical?.finalized !== true || canonical.chain !== order.chain ||
      order.chain !== TOKEN_CHAIN_ID ||
      canonical.blockHash !== receipt?.blockHash ||
      canonical.blockNumber !== receipt?.blockNumber ||
      receipt.status !== 1 || !isHash(receipt.hash) || !isHash(receipt.blockHash) ||
      !isHash(order.id) || !(order.priceBaseUnits > 0n) || !(order.epoch > 0n) ||
      !valid(order.account) || !Array.isArray(receipt.events)) bad();
  const burns = receipt.events.filter((e) =>
    e.kind === "ReportBurned" && sameAddr(e.address, order.contract) && e.id === order.id);
  if (burns.length !== 1) bad();
  const burn = burns[0]!;
  if (burn.removed || burn.transactionHash !== receipt.hash ||
      burn.blockHash !== receipt.blockHash ||
      !sameAddr(burn.holder, order.wallet) ||
      burn.amountBaseUnits !== order.priceBaseUnits || burn.epoch !== order.epoch ||
      !Number.isSafeInteger(burn.index) || burn.index < 0) bad();
  const transfer = receipt.events.some((e) =>
    e.kind === "Transfer" && sameAddr(e.address, order.token) &&
    !e.removed && e.transactionHash === receipt.hash &&
    e.blockHash === receipt.blockHash && e.index < burn.index &&
    sameAddr(e.from, order.wallet) && sameAddr(e.to, ZERO) &&
    e.valueBaseUnits === order.priceBaseUnits);
  if (!transfer) bad();
  return [order.id, `${order.chain}:${receipt.hash.toLowerCase()}:${burn.index}`, order.account];
}
