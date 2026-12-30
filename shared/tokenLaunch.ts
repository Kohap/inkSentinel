// InkSentinel pre-launch token experience: one backend-controlled launch
// configuration drives the header, token page and footer. Pure logic,
// shared by client rendering, server projection and tests.
//
// Fail-closed rules:
// - PENDING is the fallback: no launch date, countdown numbers hidden, no
//   contract, no listing, every financial switch off (token-staging lane).
// - The shipped record is SCHEDULED (owner-approved 2026-12-27): countdown
//   to Tue 2026-12-29 19:00 UTC, still no contract/listing/switches.
// - A timestamp NEVER authorizes anything. Reaching zero only moves the
//   display to VERIFYING. LIVE requires explicit owner approval of a
//   verified contract, network, deployment transaction and Hookit listing
//   (verifiedLive + contract + listingUrl all present and well-formed).
// - Invalid or stale configuration collapses to PENDING, never to live.

export type LaunchState =
  | "pending" | "scheduled" | "verifying" | "live" | "delayed" | "paused";

/* ---------------------------------------------------- fee disclosure */
/**
 * One versioned fee disclosure, served inside the launch config by
 * getTokenLaunch and rendered by every token surface (hero, tokenomics,
 * transparency, header sheet, footer). Planned terms are owner-confirmed
 * (2026-12-28): NO additional hook tax (0 bps on buys and 0 bps on
 * sells), so there is no hook-tax pot and hook-tax recipients, split
 * and settlement are not applicable. Hookit's documented standard
 * (hookit.fun/docs, checked 2026-12-28): a mandatory 1% base fee on
 * every swap, split 60% creator / 10% $HKT / 30% protocol; the creator
 * share is 0.6% of swap volume, claimed by the launching wallet from
 * FeeEscrow on Factory v3 (no payout router). That creator base-fee
 * compensation is disclosed here; whether a redirect module changes
 * the route for this launch is pending verification, as is every
 * on-chain term until the actual factory, pool and fee settings are
 * verified read-only on Ink 57073.
 * The app only displays what Hookit charges: it adds no second fee
 * collection, and this disclosure is never an input to the risk engine.
 */
export type FeeDisclosureStatus = "pending-verification" | "verified" | "mismatch";
export interface FeeSplitShare {
  recipient: string;
  /** Share in bps of `basis`; module shares are of the hook pot. */
  shareBps: number;
  basis: "hook-pot" | "gross-volume" | "distributed-proceeds";
  destination: string | null;
}
export interface TemporaryFee {
  label: string;
  direction: "buy" | "sell" | "both";
  bps: number | null;
  expiresAtUtcMs: number | null;
  expiryLabel: string | null;
}
export interface FeeDisclosure {
  version: 1;
  status: FeeDisclosureStatus;
  chainId: number;
  teamAllocationBps: number;
  /** Whole tokens; "0" = no developer pre-buy. */
  developerPreBuyTokens: string;
  hookTax: {
    mode: "fixed";
    buyBps: number;
    sellBps: number;
    /** Planned rate is zero in both directions; no hook charge. */
    chargePerSwap: "once";
    quoteOnly: boolean;
  };
  baseFee: {
    bps: number;
    separateFromHookTax: boolean;
    /** Hookit documented split of the base fee itself, in bps of it. */
    documentedSplitBps: { creator: number; hkt: number; protocol: number };
    /** Where this launch's creator base share goes: not yet verified
     *  (FeeEscrow, BuybackVault and the hook pot are distinct routes). */
    creatorDestinationStatus: "pending" | "verified";
    creatorDestination: string | null;
  };
  /** Base + hook tax per direction, before any other charges. */
  totalBeforeOtherChargesBps: { buy: number; sell: number };
  illustrative: { quoteBasis: number; base: number; hook: number; total: number };
  split: {
    /** Not applicable at a zero hook tax: no pot, no recipients. */
    status: "not-applicable" | "pending" | "verified";
    shares: FeeSplitShare[];
    creatorShareBpsOfHookPot: number | null;
    settlement: "not-applicable" | "pending" | "hookit-module" | "manual" | "separately-administered";
    routing: "not-applicable" | "pending" | "hookit-module" | "manual" | "separately-administered" | "unsupported";
  };
  temporaryFees: {
    status: "pending-verification" | "none-verified" | "active-verified";
    charges: TemporaryFee[];
  };
  /** 0% team allocation does not mean no creator compensation. */
  creatorRevenuePossible: boolean;
  secondCollectionByApp: boolean;
  verification: {
    evidenceDigest: string | null;
    verifiedAtUtcMs: number | null;
    contract: string | null;
    factory: string | null;
    poolId: string | null;
    launchTransaction: string | null;
    mismatchReason: string | null;
  };
}

export const PLANNED_FEE_DISCLOSURE: FeeDisclosure = {
  version: 1,
  status: "pending-verification",
  chainId: 57073,
  teamAllocationBps: 0,
  developerPreBuyTokens: "0",
  hookTax: { mode: "fixed", buyBps: 0, sellBps: 0, chargePerSwap: "once", quoteOnly: true },
  baseFee: {
    bps: 100, separateFromHookTax: true,
    documentedSplitBps: { creator: 6_000, hkt: 1_000, protocol: 3_000 },
    creatorDestinationStatus: "pending", creatorDestination: null,
  },
  totalBeforeOtherChargesBps: { buy: 100, sell: 100 },
  illustrative: { quoteBasis: 100, base: 1, hook: 0, total: 1 },
  split: {
    status: "not-applicable", shares: [], creatorShareBpsOfHookPot: null,
    settlement: "not-applicable", routing: "not-applicable",
  },
  temporaryFees: { status: "pending-verification", charges: [] },
  creatorRevenuePossible: true,
  secondCollectionByApp: false,
  verification: {
    evidenceDigest: null, verifiedAtUtcMs: null, contract: null,
    factory: null, poolId: null, launchTransaction: null, mismatchReason: null,
  },
};

/** 100 -> "1%", 60 -> "0.6%", 0 -> "0%". */
export function formatBps(bps: number): string {
  const pct = bps / 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%`;
}

const isBps = (x: unknown): x is number =>
  Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= 10_000;
// Validator totality (reaudit4): untrusted JSON may carry numbers or
// objects where strings belong; every .trim() below goes through a
// typeof check first so validation fails closed with an error list
// instead of throwing a TypeError.
const isText = (x: unknown): x is string =>
  typeof x === "string" && x.trim().length > 0;
const isTextOrNull = (x: unknown): boolean => x === null || typeof x === "string";

/**
 * Structural + arithmetic validation. Any drift from the version-1
 * planned terms (including any nonzero hook tax, a missing or
 * one-sided direction, invented hook-tax recipients for a pot that
 * does not exist, or a total that double-counts or drops the base
 * fee) is an error, so the config collapses to
 * pending instead of publishing contradictory fee claims.
 */
export function feeDisclosureErrors(d: FeeDisclosure): string[] {
  const errors: string[] = [];
  if (!d || typeof d !== "object") return ["bad-fee-disclosure"];
  if (d.version !== 1) errors.push("bad-fee-disclosure-version");
  if (!["pending-verification", "verified", "mismatch"].includes(d.status))
    errors.push("bad-fee-disclosure-status");
  if (d.chainId !== 57073) errors.push("fee-wrong-chain");
  if (d.teamAllocationBps !== 0) errors.push("fee-team-allocation-nonzero");
  if (d.developerPreBuyTokens !== "0") errors.push("fee-developer-prebuy-nonzero");
  const hook = d.hookTax;
  if (!hook || hook.mode !== "fixed" || hook.chargePerSwap !== "once" || hook.quoteOnly !== true)
    errors.push("bad-hook-tax-mode");
  // Both directions explicit and equal to the planned 0 bps. Any
  // nonzero rate, a missing side, or a one-sided pair all fail here.
  if (!isBps(hook?.buyBps) || !isBps(hook?.sellBps) ||
      hook.buyBps !== 0 || hook.sellBps !== 0)
    errors.push("fee-hook-tax-mismatch");
  const base = d.baseFee;
  if (!base || base.bps !== 100 || base.separateFromHookTax !== true)
    errors.push("fee-base-mismatch");
  const splitBps = base?.documentedSplitBps;
  if (!splitBps || splitBps.creator !== 6_000 || splitBps.hkt !== 1_000 ||
      splitBps.protocol !== 3_000 ||
      splitBps.creator + splitBps.hkt + splitBps.protocol !== 10_000)
    errors.push("fee-base-split-mismatch");
  if (base && !["pending", "verified"].includes(base.creatorDestinationStatus))
    errors.push("bad-fee-creator-destination-status");
  if (base?.creatorDestinationStatus === "pending" && base.creatorDestination !== null)
    errors.push("fee-creator-destination-invented");
  if (base?.creatorDestinationStatus === "verified" && !isText(base.creatorDestination))
    errors.push("fee-creator-destination-missing");
  const total = d.totalBeforeOtherChargesBps;
  if (!total || total.buy !== 100 || total.sell !== 100 ||
      (isBps(hook?.buyBps) && isBps(base?.bps) && total.buy !== base.bps + hook.buyBps) ||
      (isBps(hook?.sellBps) && isBps(base?.bps) && total.sell !== base.bps + hook.sellBps))
    errors.push("fee-total-mismatch");
  const ill = d.illustrative;
  if (!ill || ill.quoteBasis !== 100 || ill.base !== 1 || ill.hook !== 0 || ill.total !== 1 ||
      ill.base + ill.hook !== ill.total ||
      ill.base * 10_000 !== ill.quoteBasis * (base?.bps ?? -1) ||
      ill.hook * 10_000 !== ill.quoteBasis * (hook?.buyBps ?? -1))
    errors.push("fee-illustrative-mismatch");
  const split = d.split;
  if (!split || split.status !== "not-applicable" ||
      !Array.isArray(split.shares) || split.shares.length > 0 ||
      split.creatorShareBpsOfHookPot !== null ||
      split.settlement !== "not-applicable" || split.routing !== "not-applicable")
    // At a zero hook tax there is no pot: any recipient, share,
    // settlement or routing claim is invented and rejects the record.
    errors.push("fee-split-not-applicable");
  const temp = d.temporaryFees;
  if (!temp || !["pending-verification", "none-verified", "active-verified"].includes(temp.status) ||
      !Array.isArray(temp.charges))
    errors.push("bad-temporary-fees");
  else {
    if (temp.status === "none-verified" && temp.charges.length > 0)
      errors.push("temporary-fee-conflict");
    if (temp.status === "active-verified" && temp.charges.length === 0)
      errors.push("temporary-fee-missing");
    for (const charge of temp.charges)
      if (!isText(charge?.label) || !["buy", "sell", "both"].includes(charge.direction) ||
          !isBps(charge.bps) || charge.bps === 0 ||
          (charge.expiresAtUtcMs !== null &&
            !Number.isSafeInteger(charge.expiresAtUtcMs)) ||
          !isTextOrNull(charge.expiryLabel) ||
          (charge.expiresAtUtcMs === null && !isText(charge.expiryLabel)))
        errors.push("temporary-fee-invalid");
  }
  if (d.creatorRevenuePossible !== true) errors.push("fee-creator-revenue-hidden");
  if (d.secondCollectionByApp !== false) errors.push("fee-second-collection");
  const v = d.verification;
  if (!v || typeof v !== "object") errors.push("bad-fee-verification");
  else {
    if (!isTextOrNull(v.evidenceDigest) || !isTextOrNull(v.contract) ||
        !isTextOrNull(v.factory) || !isTextOrNull(v.poolId) ||
        !isTextOrNull(v.launchTransaction) || !isTextOrNull(v.mismatchReason) ||
        (v.verifiedAtUtcMs !== null && !Number.isSafeInteger(v.verifiedAtUtcMs)))
      errors.push("bad-fee-verification");
    if (d.status === "verified") {
      if (!isText(v.evidenceDigest) || !Number.isSafeInteger(v.verifiedAtUtcMs) ||
          !isText(v.contract) || !isText(v.factory) || !isText(v.poolId) ||
          !isText(v.launchTransaction) ||
          split?.status !== "not-applicable" || temp?.status === "pending-verification" ||
          base?.creatorDestinationStatus !== "verified")
        errors.push("fee-verified-without-evidence");
    } else if (d.status === "mismatch" && !isText(v.mismatchReason)) {
      errors.push("fee-mismatch-unexplained");
    }
  }
  return [...new Set(errors)];
}

/** Activation (Copy CA / Buy / utility) stays blocked until the fee
 *  terms and temporary fees are verified against read-only launch
 *  evidence. Hook-tax split is not applicable at a zero rate. */
export function feeDisclosureBlocksActivation(d: FeeDisclosure): boolean {
  return feeDisclosureErrors(d).length > 0 || d?.status !== "verified" ||
    d.split?.status !== "not-applicable" ||
    d.temporaryFees?.status === "pending-verification";
}

/** Fixture reconciliation: components sum once, per direction. */
export function feeReconciliation(d: FeeDisclosure, quoteBasis = 100) {
  const part = (bps: number) => quoteBasis * bps / 10_000;
  const side = (hookBps: number) => ({
    base: part(d.baseFee.bps), hook: part(hookBps),
    total: part(d.baseFee.bps) + part(hookBps),
    totalBps: d.baseFee.bps + hookBps,
  });
  return { quoteBasis, buy: side(d.hookTax.buyBps), sell: side(d.hookTax.sellBps) };
}

/** Concise breakdown for beside the purchase action and in the footer. */
export function feeDisclosureSummary(d: FeeDisclosure): string {
  const verified = d.status === "verified";
  return `${formatBps(d.teamAllocationBps)} team allocation ${verified ? "verified" : "planned"} · No developer pre-buy · ` +
    `No additional hook tax${verified ? "" : " planned"}: ${formatBps(d.hookTax.buyBps)} on buys and ` +
    `${formatBps(d.hookTax.sellBps)} on sells (${d.hookTax.buyBps} bps each). ` +
    `Hookit's ${formatBps(d.baseFee.bps)} base fee applies separately, split ` +
    `${formatBps(d.baseFee.documentedSplitBps.creator)} creator / ` +
    `${formatBps(d.baseFee.documentedSplitBps.hkt)} $HKT / ` +
    `${formatBps(d.baseFee.documentedSplitBps.protocol)} protocol: ` +
    `${formatBps(d.totalBeforeOtherChargesBps.buy)} per swap before gas, price impact ` +
    `and any temporary anti-snipe charge. The creator share is ` +
    `${formatBps(d.baseFee.bps * d.baseFee.documentedSplitBps.creator / 10_000)} of swap volume, ` +
    (verified && d.baseFee.creatorDestination
      ? `paid via ${d.baseFee.creatorDestination}.`
      : `via the documented Factory v3 FeeEscrow route, pending verification.`);
}

/** Full disclosure lines for tokenomics / transparency / accessible text. */
export function feeDisclosureLines(d: FeeDisclosure): string[] {
  const ill = feeReconciliation(d, d.illustrative.quoteBasis);
  const lines = [
    `${formatBps(d.teamAllocationBps)} ${d.status === "verified" ? "verified" : "planned"} team allocation. No developer pre-buy. ` +
      `Zero allocation does not mean no creator compensation: fees can produce creator revenue.`,
    `No additional hook tax${d.status === "verified" ? " is charged" : " is planned"}: ${formatBps(d.hookTax.buyBps)} (${d.hookTax.buyBps} bps) ` +
      `on buys and ${formatBps(d.hookTax.sellBps)} (${d.hookTax.sellBps} bps) on sells. ` +
      `There is no hook-tax charge on transfers, scans, holdings or report burns.`,
    `Hookit's base fee of ${formatBps(d.baseFee.bps)} applies separately on every swap ` +
      `(documented split of the base fee: ${formatBps(d.baseFee.documentedSplitBps.creator)} creator, ` +
      `${formatBps(d.baseFee.documentedSplitBps.hkt)} $HKT, ` +
      `${formatBps(d.baseFee.documentedSplitBps.protocol)} protocol; the creator share of the base ` +
      `fee is ${formatBps(d.baseFee.bps * d.baseFee.documentedSplitBps.creator / 10_000)} of swap ` +
      `volume: creator compensation even at zero team allocation). On Factory v3 that share is ` +
      `claimed by the launching wallet from FeeEscrow. Where this launch's creator base share ` +
      `is paid is ` +
      (d.baseFee.creatorDestinationStatus === "verified"
        ? `verified: ${d.baseFee.creatorDestination}.`
        : `pending verification against the actual launch configuration.`),
    `The standard total is ${formatBps(d.totalBeforeOtherChargesBps.buy)} per swap before gas, ` +
      `price impact and any temporary anti-snipe charge. Illustrative only: a ${ill.quoteBasis} ` +
      `quote basis incurs ${ill.buy.base} base + ${ill.buy.hook} hook tax = ${ill.buy.total}, ` +
      `on a buy or a sell. No trade or income is guaranteed.`,
    `Hook-tax recipients, split and settlement are not applicable: at ` +
      `${formatBps(d.hookTax.buyBps)} there is no hook-tax pot and no recipient to publish. ` +
      `Creator compensation comes only from the base-fee share disclosed above.`,
    d.temporaryFees.status === "active-verified"
      ? `Temporary fees, shown separately: ` + d.temporaryFees.charges.map((c) =>
          `${c.label} ${c.bps === null ? "" : formatBps(c.bps) + " "}on ${c.direction} swaps, ` +
          `expiring ${c.expiryLabel ?? new Date(c.expiresAtUtcMs!).toISOString()}`).join("; ") + `.`
      : d.temporaryFees.status === "none-verified"
        ? `No temporary fee is active; that was verified against the launch configuration.`
        : `Any temporary fee (such as an anti-snipe charge) would be separate from the ` +
          `${formatBps(d.totalBeforeOtherChargesBps.buy)} above and shown here with its expiry. ` +
          `Whether one applies is pending verification.`,
    `InkSentinel displays what Hookit charges and adds no second fee collection. ` +
      (d.status === "verified"
        ? `Fee terms were verified against launch evidence ${d.verification.evidenceDigest}.`
        : d.status === "mismatch"
          ? `Fee verification found a mismatch: ${d.verification.mismatchReason}. ` +
            `Copy CA, Buy on Hookit and token utility stay disabled.`
          : `Fee verification is pending: Copy CA, Buy on Hookit and token utility stay ` +
            `disabled until the contract, factory, pool and fee settings ` +
            `are verified on Ink ${d.chainId}.`),
  ];
  return lines;
}

/** Independent post-launch gates. Each switch is approved separately:
 *  publishing the contract does not open the listing, indexing does not
 *  grant Pro, and Pro does not accept burns. All ship OFF. */
export interface LaunchGates {
  publishIdentity: boolean;
  openListing: boolean;
  grantPro: boolean;
  acceptBurns: boolean;
  monthlyFallback: boolean;
}
export const LAUNCH_GATES_OFF: LaunchGates = {
  publishIdentity: false, openListing: false, grantPro: false,
  acceptBurns: false, monthlyFallback: false,
};

export interface LaunchConfig {
  revision: number;
  state: LaunchState;
  /** Owner-approved UTC launch instant (epoch ms), or null. Never guessed. */
  launchAtUtcMs: number | null;
  countdownVisible: boolean;
  delayMessage: string | null;
  pauseMessage: string | null;
  /** True only after contract/network/tx/listing verification + approval. */
  verifiedLive: boolean;
  /** Public token identity, revealed by the server only after the
   *  publishIdentity gate opens on a verified record. Null in every
   *  pre-launch state: name and ticker must not ship to the public
   *  site (bundle, HTML or API) before launch. */
  identity: { name: string; symbol: string } | null;
  contract: string | null;
  listingUrl: string | null;
  chainId: number;
  /** Independent approval gates; every one ships OFF. */
  gates: LaunchGates;
  /** True only when Hookit has indexed the official token, so the
   *  scanner can actually resolve it. Set by server approval only. */
  indexed: boolean;
  /** Versioned fee disclosure served with this config to all surfaces. */
  feeDisclosure: FeeDisclosure;
  /** Planned terms (Token Kit V3 proposal), labelled planned until active. */
  planned: {
    supply: string; teamAllocation: string; developerPreBuy: string;
    additionalHookTax: string; network: string; launchPlatform: string;
    proHold: string; burnPerReport: string; firstReportMinimum: string;
  };
}

/** Public display helpers. Identity arrives from the server only
 *  after verification + publishIdentity approval; until then every
 *  public surface uses generic wording and the client bundle carries
 *  no name or ticker at all. */
export function tokenDisplayLabel(
  config: Pick<LaunchConfig, "identity">,
): string {
  return config.identity
    ? `${config.identity.name} ($${config.identity.symbol})`
    : "InkSentinel token";
}
export function tokenDisplayName(
  config: Pick<LaunchConfig, "identity">,
): string {
  return config.identity?.name ?? "our token";
}
/** Amount unit: the ticker once revealed, plain "tokens" before. */
export function tokenUnit(
  config: Pick<LaunchConfig, "identity">,
): string {
  return config.identity ? `$${config.identity.symbol}` : "tokens";
}

export const PENDING_LAUNCH_CONFIG: LaunchConfig = {
  revision: 3,
  state: "pending",
  launchAtUtcMs: null,
  countdownVisible: false,
  delayMessage: null,
  pauseMessage: null,
  verifiedLive: false,
  identity: null,
  contract: null,
  listingUrl: null,
  chainId: 57073,
  gates: { ...LAUNCH_GATES_OFF },
  indexed: false,
  feeDisclosure: structuredClone(PLANNED_FEE_DISCLOSURE),
  planned: {
    supply: "1,000,000,000", teamAllocation: "0%", developerPreBuy: "0%",
    additionalHookTax: "0%", network: "Ink", launchPlatform: "Hookit",
    proHold: "25,000", burnPerReport: "250", firstReportMinimum: "25,250",
  },
};

/**
 * Shipped launch record, revision 4. Owner approved scheduling the
 * countdown on 2026-12-27 for Tuesday 2026-12-29 19:00 UTC
 * (20:00 WAT). Scheduling authorizes nothing financial: verifiedLive
 * stays false, contract/listing stay null, Copy CA / Buy stay disabled,
 * and reaching zero only enters VERIFYING (see deriveLaunchDisplay).
 */
export const SCHEDULED_LAUNCH_CONFIG: LaunchConfig = {
  ...structuredClone(PENDING_LAUNCH_CONFIG),
  revision: 4,
  state: "scheduled",
  launchAtUtcMs: 1_798_570_800_000, // 2026-12-29T19:00:00Z
  countdownVisible: true,
};

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Structural validity. Live additionally demands verified identity. */
export function launchConfigErrors(c: LaunchConfig): string[] {
  const errors: string[] = [];
  if (!c || typeof c !== "object") return ["bad-config"];
  if (!Number.isSafeInteger(c.revision) || c.revision < 1) errors.push("bad-revision");
  if (!["pending", "scheduled", "verifying", "live", "delayed", "paused"]
      .includes(c.state))
    errors.push("bad-state");
  if (!isTextOrNull(c.delayMessage) || !isTextOrNull(c.pauseMessage))
    errors.push("bad-launch-message");
  if (typeof c.countdownVisible !== "boolean" ||
      typeof c.verifiedLive !== "boolean")
    errors.push("bad-launch-flags");
  if (c.chainId !== 57073) errors.push("wrong-chain");
  if (c.launchAtUtcMs !== null &&
      (!Number.isSafeInteger(c.launchAtUtcMs) || c.launchAtUtcMs <= 0))
    errors.push("bad-launch-time");
  if (c.state === "scheduled" && c.launchAtUtcMs === null)
    errors.push("scheduled-without-date");
  if (c.contract !== null &&
      (typeof c.contract !== "string" || !ADDRESS_RE.test(c.contract)))
    errors.push("bad-contract");
  if (c.listingUrl !== null && typeof c.listingUrl !== "string")
    errors.push("bad-listing");
  else if (c.listingUrl !== null) {
    let ok = false;
    try {
      const u = new URL(c.listingUrl);
      ok = u.protocol === "https:" && u.hostname === "www.hookit.fun" &&
        u.username === "" && u.password === "" && u.port === "" &&
        c.contract !== null && u.pathname === `/token/${c.contract}` &&
        c.listingUrl === `https://www.hookit.fun/token/${c.contract}`;
    } catch { ok = false; }
    if (!ok) errors.push("bad-listing");
  }
  if (c.identity !== null) {
    const id = c.identity as { name?: unknown; symbol?: unknown };
    if (!id || typeof id !== "object" ||
        typeof id.name !== "string" || !id.name.trim() ||
        id.name.length > 40 || /[<>]/.test(id.name) ||
        typeof id.symbol !== "string" ||
        !/^[A-Z0-9]{2,12}$/.test(id.symbol))
      errors.push("bad-identity");
    else if (!(c.verifiedLive && c.gates?.publishIdentity &&
        ["verifying", "live", "paused"].includes(c.state)))
      errors.push("identity-before-verification");
  }
  // Live needs verified identity; the listing is required only when
  // its independent gate is open (identity/scan may precede listing).
  if (c.state === "live" && !(c.verifiedLive && c.contract &&
      (!c.gates?.openListing || c.listingUrl)))
    errors.push("live-without-verification");
  // Identity can be verified while still verifying (publish/scan
  // gates may open before the listing); never in pre-launch states.
  if (c.verifiedLive && !["verifying", "live", "paused"].includes(c.state))
    errors.push("verified-but-not-live");
  const gates = c.gates;
  const gateKeys = ["publishIdentity", "openListing", "grantPro",
    "acceptBurns", "monthlyFallback"] as const;
  if (!gates || gateKeys.some((k) => typeof gates[k] !== "boolean"))
    errors.push("bad-gates");
  else {
    if ((gates.openListing || gates.grantPro || gates.acceptBurns ||
        gates.monthlyFallback) && !gates.publishIdentity)
      errors.push("gate-without-identity");
    if (gates.acceptBurns && gates.monthlyFallback)
      errors.push("burns-and-fallback");
    const anyGate = gateKeys.some((k) => gates[k]);
    if (anyGate && !(c.verifiedLive && c.contract))
      errors.push("gate-without-verification");
    if (anyGate && !["verifying", "live", "paused"].includes(c.state))
      errors.push("gate-before-verification");
  }
  if (typeof c.indexed !== "boolean") errors.push("bad-indexed-flag");
  else if (c.indexed && !(gates?.publishIdentity && c.verifiedLive && c.contract))
    errors.push("indexed-without-identity");
  // Fee disclosure drift (nonzero hook tax, missing direction, invented
  // recipients, bad totals) invalidates the whole config: surfaces fall
  // back to the pending disclosure instead of contradictory fee claims.
  errors.push(...feeDisclosureErrors(c.feeDisclosure));
  const d = c.feeDisclosure;
  if (d && typeof d === "object") {
    if (c.planned?.additionalHookTax !== formatBps(d.hookTax?.buyBps ?? -1) ||
        d.hookTax?.buyBps !== d.hookTax?.sellBps)
      errors.push("fee-planned-tax-drift");
    if (c.planned?.teamAllocation !== formatBps(d.teamAllocationBps ?? -1))
      errors.push("fee-planned-team-drift");
    if (d.developerPreBuyTokens !== "0" || c.planned?.developerPreBuy !== "0%")
      errors.push("fee-planned-prebuy-drift");
  }
  return [...new Set(errors)];
}

/** Fill defaults for records persisted before gates/indexed existed.
 *  Missing gates default OFF, never on. Returns null for non-objects. */
export function normalizeLaunchConfig(raw: unknown): LaunchConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const c = structuredClone(raw) as LaunchConfig;
  c.gates = { ...LAUNCH_GATES_OFF, ...(c.gates ?? {}) };
  if (c.identity === undefined) c.identity = null;
  if (typeof c.indexed !== "boolean") c.indexed = false;
  return c;
}

/** Client revision guard: an older revision, an invalid config, or a
 *  same-revision config with different content never replaces the
 *  last good record. Equal revision + identical content is a refresh. */
export function acceptLaunchConfig(
  prev: LaunchConfig, nextRaw: unknown,
): LaunchConfig | null {
  const next = normalizeLaunchConfig(nextRaw);
  if (!next || launchConfigErrors(next).length > 0) return null;
  if (next.revision < prev.revision) return null;
  if (next.revision === prev.revision &&
      JSON.stringify(next) !== JSON.stringify(normalizeLaunchConfig(prev)))
    return null;
  return next;
}

export interface CountdownParts {
  days: number; hours: number; minutes: number; seconds: number;
  totalSeconds: number;
}

/** Non-negative parts; expiry clamps to zero, never negative. */
export function countdownParts(launchAtUtcMs: number, nowMs: number): CountdownParts {
  const totalSeconds = Math.max(0, Math.floor((launchAtUtcMs - nowMs) / 1000));
  return {
    days: Math.floor(totalSeconds / 86_400),
    hours: Math.floor((totalSeconds % 86_400) / 3_600),
    minutes: Math.floor((totalSeconds % 3_600) / 60),
    seconds: totalSeconds % 60,
    totalSeconds,
  };
}

export type LaunchDisplayState = LaunchState | "unavailable";
export interface EffectiveGates {
  copy: boolean; buy: boolean; scan: boolean;
  pro: boolean; burns: boolean; monthlyFallback: boolean;
}
export const EFFECTIVE_GATES_OFF: EffectiveGates = {
  copy: false, buy: false, scan: false,
  pro: false, burns: false, monthlyFallback: false,
};
export interface LaunchDisplay {
  state: LaunchDisplayState;
  headline: string;
  /** Short header pill label, derived from state (never static). */
  headerLabel: string;
  /** Countdown digits only when a confirmed future date is approved. */
  parts: CountdownParts | null;
  showCalendar: boolean;
  /** Legacy all-actions flag: Copy CA and Buy both enabled. */
  actionsEnabled: boolean;
  /** Independent effective gates for this state. */
  gates: EffectiveGates;
  /** Identity published but Hookit has not indexed it yet: show the
   *  awaiting state instead of a Scan CTA that cannot resolve. */
  awaitingIndexing: boolean;
}

function headerLabelFor(
  config: LaunchConfig, state: LaunchDisplayState,
): string {
  const suffix: Record<LaunchDisplayState, string> = {
    pending: "Coming soon", scheduled: "Coming soon",
    verifying: "Verifying", live: "Verified CA",
    delayed: "Delayed", paused: "Paused", unavailable: "Unavailable",
  };
  return config.identity && typeof config.identity.name === "string"
    ? `${config.identity.name} \· ${suffix[state]}`
    : suffix[state];
}

/**
 * Effective gates: copy/scan may open during verifying once identity
 * is published (scan also needs the indexed flag); buy/Pro/burns/
 * fallback need live state plus their own gate. Fee verification
 * blocks copy/buy/utility, never the read-only scan. Paused keeps
 * copy/scan (the contract is already public) and closes the rest.
 */
export function effectiveGates(
  config: LaunchConfig, displayState: LaunchDisplayState,
): EffectiveGates {
  if (!["verifying", "live", "paused"].includes(displayState))
    return { ...EFFECTIVE_GATES_OFF };
  // Fee evidence for a different contract must never make this
  // config copy/buy eligible (reaudit4): eligibility only, the
  // record itself stays readable with those gates closed.
  const feeContract = config.feeDisclosure?.verification?.contract;
  const feeBlocked = feeDisclosureBlocksActivation(config.feeDisclosure) ||
    (feeContract != null &&
      (typeof feeContract !== "string" || typeof config.contract !== "string" ||
        feeContract.toLowerCase() !== config.contract.toLowerCase()));
  const identity = config.gates.publishIdentity && config.verifiedLive &&
    !!config.contract;
  const copy = identity && !feeBlocked;
  const live = displayState === "live";
  return {
    copy,
    buy: live && copy && config.gates.openListing && !!config.listingUrl,
    scan: identity && config.indexed,
    pro: live && copy && config.gates.grantPro,
    burns: live && copy && config.gates.acceptBurns,
    monthlyFallback: live && copy && config.gates.monthlyFallback,
  };
}

/**
 * What every placement renders. `serverNowMs` must come from backend
 * synchronization (see estimateServerNow), not the raw device clock.
 * No trusted time or an invalid config is UNAVAILABLE, never pending:
 * pending is a real announced state, and dressing a sync failure as
 * "launch date to be announced" misleads after a date is set.
 */
export function deriveLaunchDisplay(
  config: LaunchConfig, serverNowMs: number | null,
): LaunchDisplay {
  const base = (state: LaunchDisplayState, headline: string): LaunchDisplay => {
    const gates = effectiveGates(config, state);
    return {
      state, headline, headerLabel: headerLabelFor(config, state),
      parts: null, showCalendar: false,
      actionsEnabled: gates.copy && gates.buy, gates,
      awaitingIndexing: ["verifying", "live", "paused"].includes(state) &&
        config.gates.publishIdentity && config.verifiedLive &&
        !!config.contract && !config.indexed,
    };
  };
  const unavailable = (): LaunchDisplay => ({
    state: "unavailable",
    headline: "Token status unavailable. Check back shortly.",
    headerLabel: headerLabelFor(config, "unavailable"), parts: null,
    showCalendar: false, actionsEnabled: false,
    gates: { ...EFFECTIVE_GATES_OFF }, awaitingIndexing: false,
  });
  if (serverNowMs === null || !Number.isFinite(serverNowMs))
    return unavailable();
  const normalized = normalizeLaunchConfig(config);
  if (!normalized || launchConfigErrors(normalized).length > 0)
    return unavailable();
  config = normalized;
  if (config.state === "paused") {
    return base("paused", (isText(config.pauseMessage) ? config.pauseMessage.trim() : "") ||
      "Token launch paused. The scanner and saved work remain available.");
  }
  if (config.state === "live") {
    return base("live", `${tokenDisplayLabel(config)} \· Ink. Verified CA.`);
  }
  if (config.state === "delayed") {
    const future = config.launchAtUtcMs !== null &&
      config.launchAtUtcMs > serverNowMs && config.countdownVisible;
    const d = base("delayed", (isText(config.delayMessage) ? config.delayMessage.trim() : "") ||
      "Launch delayed. A new date will be announced here.");
    return {
      ...d, gates: { ...EFFECTIVE_GATES_OFF }, actionsEnabled: false,
      awaitingIndexing: false,
      parts: future ? countdownParts(config.launchAtUtcMs!, serverNowMs) : null,
      showCalendar: future,
    };
  }
  if (config.state === "scheduled" || config.state === "verifying") {
    if (config.state === "verifying" || config.launchAtUtcMs === null ||
        serverNowMs >= config.launchAtUtcMs) {
      if (config.state === "scheduled" && config.launchAtUtcMs === null)
        return unavailable();
      // Zero never declares live; verification decides.
      return base("verifying", "Launch verification in progress");
    }
    const d = base("scheduled", config.identity ? `${tokenDisplayLabel(config)} launch` : "InkSentinel token launch");
    return {
      ...d,
      parts: config.countdownVisible
        ? countdownParts(config.launchAtUtcMs, serverNowMs) : null,
      showCalendar: true,
    };
  }
  return base("pending", "Launch date to be announced.");
}

/** Config-driven allocation line (supply/team/tax from the record). */
export function allocationCopy(config: LaunchConfig): string {
  return `${formatBps(config.feeDisclosure.teamAllocationBps)} team allocation ` +
    `${config.verifiedLive ? "verified" : "planned"} · ` +
    `${config.planned.supply} initial supply ` +
    `${config.verifiedLive ? "verified" : "planned"} · zero developer buy · ` +
    `${formatBps(config.feeDisclosure.hookTax.buyBps)} hook tax ` +
    `${config.feeDisclosure.status === "verified" ? "verified" : "planned"}`;
}

/** Config-driven status sentence for header sheet/footer/homepage. */
export function launchStatusCopy(
  config: LaunchConfig, display: LaunchDisplay,
): string {
  switch (display.state) {
    case "unavailable":
      return "Token status is temporarily unavailable. The scanner stays free; check back here for the official contract.";
    case "live":
      if (display.awaitingIndexing)
        return `${tokenDisplayLabel(config)} \· Ink. InkSentinel\u2019s own token, scored under the same rules as every launch. Awaiting first scanner snapshot.`;
      return display.gates.copy
        ? `${tokenDisplayLabel(config)} \· Ink. InkSentinel\u2019s own token, scored under the same rules as every launch. Verify the full contract here before acting.`
        : `${tokenDisplayLabel(config)} \· Ink. Contract publication is not open here yet.`;
    case "verifying":
      return display.awaitingIndexing
        ? "Launch verification in progress. We\u2019re checking the Ink contract, Hookit listing and fees. Ignore addresses in replies or DMs."
        : "Launch verification in progress. We\u2019re checking the Ink contract, Hookit listing and fees. Ignore addresses in replies or DMs.";
    case "paused":
      return "Token actions are paused. The scanner and saved work remain available.";
    case "delayed":
      return display.headline;
    default:
      return "The planned utility token of InkSentinel. The scanner stays free. No official contract has been published. We\u2019ll post the verified address here. Ignore any contract address in replies or DMs.";
  }
}

/* ------------------------------------------------ backend time sync */
export interface TimeSample {
  serverMs: number; sentLocalMs: number; receivedLocalMs: number;
  /** Monotonic (performance.now) stamps, immune to device-clock jumps. */
  sentMonoMs?: number; receivedMonoMs?: number;
}
/** Offset of server clock vs device clock from one round trip (midpoint). */
export function serverOffsetMs(sample: TimeSample): number | null {
  const { serverMs, sentLocalMs, receivedLocalMs } = sample;
  if (![serverMs, sentLocalMs, receivedLocalMs].every(Number.isFinite)) return null;
  if (receivedLocalMs < sentLocalMs || receivedLocalMs - sentLocalMs > 30_000)
    return null;
  return serverMs - (sentLocalMs + receivedLocalMs) / 2;
}
export function estimateServerNow(
  sample: TimeSample | null, localNowMs: number, maxAgeMs = 5 * 60_000,
  monoNowMs?: number,
): number | null {
  if (!sample) return null;
  // Prefer the monotonic clock for age and elapsed time: a backward
  // device-clock jump must not freeze resync or stretch the countdown.
  if (sample.receivedMonoMs !== undefined && monoNowMs !== undefined) {
    const elapsed = monoNowMs - sample.receivedMonoMs;
    if (elapsed < 0 || elapsed > maxAgeMs) return null; // stale
    const rtt = sample.receivedLocalMs - sample.sentLocalMs;
    if (rtt < 0 || rtt > 30_000) return null;
    return sample.serverMs + rtt / 2 + elapsed;
  }
  const age = localNowMs - sample.receivedLocalMs;
  if (age < 0 || age > maxAgeMs) return null; // stale or clock jumped back
  const offset = serverOffsetMs(sample);
  return offset === null ? null : localNowMs + offset;
}

/* ------------------------------------------------------- calendar */
const icsStamp = (ms: number) =>
  new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** Add-to-calendar payloads; only for a confirmed future launch date. */
export function calendarLinks(config: LaunchConfig, serverNowMs: number) {
  const display = deriveLaunchDisplay(config, serverNowMs);
  if (!display.showCalendar || config.launchAtUtcMs === null) return null;
  const start = config.launchAtUtcMs;
  const end = start + 60 * 60_000;
  const title = "InkSentinel token launch on Ink";
  const details =
    "Verify the official contract at inksentinel.xyz before acting. " +
    "Ignore any contract address in replies or DMs. " +
    "Holding or burning never changes any risk score.";
  const google = "https://calendar.google.com/calendar/render?action=TEMPLATE" +
    `&text=${encodeURIComponent(title)}` +
    `&dates=${icsStamp(start)}/${icsStamp(end)}` +
    `&details=${encodeURIComponent(details)}`;
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//InkSentinel//Token Launch//EN",
    "BEGIN:VEVENT", `UID:inksentinel-token-${config.revision}@inksentinel.xyz`,
    `DTSTAMP:${icsStamp(serverNowMs)}`, `DTSTART:${icsStamp(start)}`,
    `DTEND:${icsStamp(end)}`, `SUMMARY:${title}`,
    `DESCRIPTION:${details}`, "URL:https://inksentinel.xyz/#token",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  return { google, ics };
}

/** Accessible static launch date, e.g. for aria-label / no-JS text. */
export function launchDateLabel(launchAtUtcMs: number): string {
  const fmt = (timeZone: string) => new Intl.DateTimeFormat("en-GB", {
    dateStyle: "full", timeStyle: "short", timeZone,
  }).format(new Date(launchAtUtcMs));
  return `${fmt("UTC")} UTC \· ${fmt("Africa/Lagos")} WAT`;
}
