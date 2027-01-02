// InkSentinel scoring specification v2.1.0 (2026-12-24).
//
// One deterministic scorer shared by the board, the detail sheet, the
// methodology page and any future API. The score is a descriptive index
// (0-100, higher = more risk signals), never a probability of loss and
// never a safety guarantee.
//
// What changed from v1 (weights and bands otherwise preserved):
// - Missing evidence is explicit. Unknown market cap / liquidity / volume /
//   trades / age / creator / hooks never earn the credit a good observed
//   value earns; they take a documented unknown penalty and are listed in
//   `unknowns`, with a coverage state (complete / partial / insufficient).
// - Social links are normalised before scoring: only a valid http(s) URL
//   or a valid @handle counts. Invalid strings score as absent.
// - Evolve coins are scored on their effective fee (evolveFeeBps), not the
//   zero standard hook tax. Evolve / DAO / velocity / gated-buy are flags.
// - Duplicate contract rows are resolved by the caller before scoring
//   (deepest liquidity wins, order-independent); creator counts are over
//   unique launches.
// - Every score is reproducible: factor points, floors and the final
//   2-98 range adjustment sum exactly to the displayed score.
// - 2026-12-27 audit clarification (presentation only, weights and
//   version unchanged): HKT-quoted pools carry an explicit
//   depth-scope flag/detail, because their liquidity, volume and FDV
//   are denominated in HKT and converted to USD, not ETH/USD exit
//   depth. Charging more than the published +3 quote points for that
//   would be a weight change and needs a new scoring version.
// - 2026-12-27 staging audit (weights and version unchanged; scores
//   move only where evidence was previously misread): bare social
//   handles/domains normalise instead of scoring as absent, fees
//   above the assumed 9% cap score as heavy instead of unknown,
//   rail/quote casing cannot reclassify a pool, a future launch
//   time is unknown age, and floor-value credit requires the
//   backed-floor module.

import { ageDetail } from "./age";
import { feeBreakdown } from "./fee";

export const SCORING_VERSION = "2.1.0";

/** Flag for pools whose depth is denominated in HKT, not ETH/USD.
 *  Shared so stored rows can be relabelled before the next refresh. */
export const HKT_DEPTH_FLAG = "HKT-quoted depth (exit via HKT)";

export type Band = "lower" | "caution" | "high" | "extreme";
export type Coverage = "complete" | "partial" | "insufficient";

export const BAND_BOUNDS: { band: Band; min: number; max: number }[] = [
  { band: "lower", min: 0, max: 34 },
  { band: "caution", min: 35, max: 59 },
  { band: "high", min: 60, max: 79 },
  { band: "extreme", min: 80, max: 100 },
];

export function bandFor(score: number): Band {
  if (score < 35) return "lower";
  if (score < 60) return "caution";
  if (score < 80) return "high";
  return "extreme";
}

export type Hooks = {
  antiSnipe: boolean;
  backedFloor: boolean;
  antiMev: boolean;
  maxTx: boolean;
  dynamicFees: boolean;
  buybackVesting: boolean;
  autoBurn: boolean;
  deepenLps: boolean;
  holderAirdrop: boolean;
  hookToCreator: boolean;
  creatorShareToHook: boolean;
  customHook: boolean;
};

export const EMPTY_HOOKS: Hooks = {
  antiSnipe: false, backedFloor: false, antiMev: false, maxTx: false,
  dynamicFees: false, buybackVesting: false, autoBurn: false,
  deepenLps: false, holderAirdrop: false, hookToCreator: false,
  creatorShareToHook: false, customHook: false,
};

/** Raw pool as reported by Hookit. Every numeric field may be absent. */
export type PoolInput = {
  name?: string;
  ticker?: string;
  description?: string;
  /** Creator-supplied logo reference (usually ipfs://<cid>). Display
      only, never an input to scoring. */
  image?: string;
  twitter?: string;
  website?: string;
  telegram?: string;
  marketCap?: number | null;
  floorValue?: number | null;
  liquidity?: number | null;
  change24h?: number | null;
  change1h?: number | null;
  drawdown6h?: number | null;
  hooks?: Partial<Hooks> | null;
  hookTaxBps?: number | null;
  evolve?: boolean;
  evolveFeeBps?: number | null;
  evolveDao?: boolean;
  velocityFee?: boolean;
  gatedBuy?: boolean;
  quoteAsset?: string;
  contractAddress?: string;
  id?: string;
  priceEth?: number | null;
  volume24h?: number | null;
  volume1h?: number | null;
  trades24h?: number | null;
  creator?: string;
  creatorWallet?: string;
  launchId?: number;
  launchedAt?: number | null;
  rail?: string;
  bondingPhase?: string | number | boolean | null;
  launchedByAgent?: boolean;
  factory?: string;
  poolId?: string;
  marketCount?: number | null;
  markets?: unknown;
  modules?: Record<string, unknown> | null;
};

export type Factor = { label: string; points: number; detail: string };

export type Scored = {
  score: number;
  band: Band;
  factors: Factor[];
  flags: string[];
  hooks: Hooks;
  coverage: Coverage;
  unknowns: string[];
  effectiveFeeBps: number | null;
  twitter: string;
  website: string;
  telegram: string;
};

const EVM_RE = /^0x[0-9a-f]{40}$/;
export function isEvmAddress(raw: string | undefined | null): boolean {
  return EVM_RE.test((raw ?? "").trim().toLowerCase());
}

const HOSTNAME_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** Only http(s) self-reported links may be stored or scored. A bare
 *  domain ("example.com", "t.me/foo" — 109 + most telegram fields in
 *  the 2026-12-27 live feed) is the same link without its scheme,
 *  not an absent link, so it is normalised instead of penalised.
 *  Single labels and free text stay absent. Embedded credentials
 *  are stripped: they are never part of a public link. */
export function safeStoredUrl(raw: string | undefined | null): string {
  const value = (raw ?? "").trim().slice(0, 300);
  if (!value || /\s/.test(value)) return "";
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    if (!HOSTNAME_RE.test(url.hostname)) return "";
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return "";
  }
}

const HANDLE_RE = /^@\s*([A-Za-z0-9_]{1,30})$/;
const BARE_HANDLE_RE = /^[A-Za-z0-9_]{1,30}$/;
/** Normalise a Twitter/X field to a stored URL or @handle, else "".
 *  Bare handles (147 in the 2026-12-27 live feed) and scheme-less
 *  x.com paths are the same link, not an absent one. */
export function normalizeTwitter(raw: string | undefined | null): string {
  const value = (raw ?? "").trim().slice(0, 300);
  if (!value) return "";
  const handle = HANDLE_RE.exec(value);
  if (handle) return `@${handle[1]}`;
  if (BARE_HANDLE_RE.test(value)) return `@${value}`;
  const url = safeStoredUrl(value);
  if (url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (host === "x.com" || host === "twitter.com" || host.endsWith(".x.com") || host.endsWith(".twitter.com")) {
        return url;
      }
    } catch { /* fall through */ }
    return "";
  }
  return "";
}

function num(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// Outer bound for reported Master hook / Evolve fees only. Never a
// total trade fee. The bound is 100%, not the 9% hook-tax cap seen
// live: dynamic-fee modules already report ranges up to 1000 bps
// (2026-12-27 feed), and a fee above an assumed cap is a heavy fee
// to score, not missing evidence to floor as "not reported".
// Fractional bps are rounded rather than voiding the whole fee.
export function reportedFee(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value)
    && value >= 0 && value <= 10_000
    ? Math.round(value)
    : null;
}

const usd = (n: number) =>
  n >= 1_000_000
    ? `$${(n / 1_000_000).toFixed(2)}M`
    : n >= 1_000
      ? `$${(n / 1_000).toFixed(1)}k`
      : `$${n.toFixed(0)}`;

/**
 * Score one pool. `creatorLaunches` is the count of unique launches from
 * the creator wallet in the same snapshot, or null when the creator is
 * unknown (never treated as a first launch).
 */
export function scorePool(
  pool: PoolInput,
  creatorLaunches: number | null,
  nowSec: number,
): Scored {
  const factors: Factor[] = [];
  const flags: string[] = [];
  const unknowns: string[] = [];
  const add = (label: string, points: number, detail: string) =>
    factors.push({ label, points, detail });

  const liq = num(pool.liquidity);
  const mcap = num(pool.marketCap);
  const vol = num(pool.volume24h);
  const trades = num(pool.trades24h);
  const launchedAt = num(pool.launchedAt);
  // Rail and quote labels are compared case-insensitively: a feed
  // casing change ("hkt", "Classic") must not reclassify a pool as
  // exotic-pair / unknown-hooks. Display keeps the reported label.
  const rail = (pool.rail ?? "").trim().toLowerCase();
  const quoteKey = (pool.quoteAsset ?? "").trim().toUpperCase();
  const required: (keyof Hooks)[] = rail === "classic"
    ? ["antiSnipe", "antiMev", "backedFloor", "customHook"]
    : Object.keys(EMPTY_HOOKS) as (keyof Hooks)[];
  const hooksKnown = required.every((key) => typeof pool.hooks?.[key] === "boolean")
    && (rail === "master" || rail === "classic");
  const hooks: Hooks = { ...EMPTY_HOOKS, ...(pool.hooks ?? {}) };

  add("Launchpad baseline", 30, "All launches start with the same published baseline.");

  // Liquidity depth (unknown takes the worst observed tier, never credit)
  if (liq == null || liq < 0) {
    unknowns.push("liquidity");
    add("Liquidity depth", 15, "Liquidity not reported by Hookit, treated as unknown, not as deep.");
    flags.push("Liquidity not reported");
  } else {
    const liqPts = liq >= 100_000 ? -8 : liq >= 50_000 ? -6 : liq >= 20_000 ? -4
      : liq >= 10_000 ? -2 : liq >= 6_000 ? 0 : liq >= 3_000 ? 5 : liq >= 1_000 ? 10 : 15;
    // HKT-quoted depth is denominated in HKT and converted to USD at
    // the HKT price; exiting means selling into HKT first, then HKT
    // into its own pool. The points are the published v2.1.0 tiers
    // either way; the scope must not read as ETH/USD exit depth.
    // Multi-market launches (11 live): Hookit's figure is sometimes
    // one market's slice (FDV/5 at 5 markets) and sometimes the
    // aggregate, with no scope field to tell them apart, so the
    // detail must not present it as all-market depth either way.
    const marketNote = (pool.marketCount ?? 1) > 1
      ? ` Reported across ${Math.trunc(pool.marketCount ?? 1)} markets; Hookit does not state whether this is one market's slice or the aggregate.`
      : "";
    add("Liquidity depth", liqPts, (quoteKey === "HKT"
      ? `${usd(liq)} of HKT-denominated pool liquidity, converted to USD at the HKT price. Not ETH/USD exit depth: a sale exits into HKT first.`
      : `${usd(liq)} of pool liquidity.`) + marketNote);
    if (liq < 1_000) flags.push("Thin liquidity under $1k");
    else if (liq < 3_000) flags.push("Thin liquidity");
  }

  // Market cap vs liquidity mismatch (missing cap can no longer calm a score)
  let ratio: number | null = null;
  // FDV 0 beside positive liquidity is unreported, not "fully
  // backed": it previously earned the best ratio tier and
  // complete coverage (reaudit 5). Unknown never earns credit.
  const mcapUnknown = mcap == null || mcap < 0
    || (mcap === 0 && (liq ?? 0) > 0);
  if (mcapUnknown || liq == null) {
    if (mcapUnknown) unknowns.push("market cap");
    add("FDV / liquidity", 12,
      "FDV or liquidity not reported, so the mismatch cannot be checked, no credit given.");
    if (mcapUnknown) flags.push("FDV not reported");
  } else {
    ratio = liq > 0 ? mcap / liq : 999;
    const ratioPts = ratio <= 1.2 ? -2 : ratio <= 2 ? 0 : ratio <= 5 ? 6
      : ratio <= 20 ? 12 : ratio <= 100 ? 18 : 26;
    add("FDV / liquidity", ratioPts,
      liq === 0 ? "Reported liquidity is zero. Ratio undefined. Maximum mismatch tier applied." :
      `FDV is ${ratio >= 100 ? Math.round(ratio) : ratio.toFixed(1)}x the liquidity backing it.`);
    if (liq > 0 && ratio > 20) flags.push("FDV far exceeds liquidity");
  }

  // Activity
  if (vol == null || vol < 0) {
    unknowns.push("24h volume");
    add("24h volume", 9, "24h volume not reported, treated as unknown, not as active.");
  } else {
    const volPts = vol >= 100_000 ? -6 : vol >= 25_000 ? -4 : vol >= 5_000 ? -3
      : vol >= 1_000 ? -1 : vol >= 100 ? 0 : vol > 0 ? 4 : 9;
    add("24h volume", volPts, `${usd(vol)} traded in the last 24 hours.`);
    if (vol === 0) flags.push("No reported dollar volume in 24h");
  }
  if (trades == null || trades < 0) {
    unknowns.push("24h trades");
    add("24h trades", 4, "24h trade count not reported.");
  } else {
    const tradePts = trades >= 500 ? -3 : trades >= 100 ? -2 : trades >= 20 ? -1
      : trades >= 5 ? 0 : 4;
    add("24h trades", tradePts, `${trades} trades in the last 24 hours.`);
  }

  // Age. A launch time in the future (or in milliseconds, which
  // reads as far-future seconds) is bad evidence, not a brand-new
  // launch: it takes the unknown penalty, never the new-launch tier
  // and never survival credit. One hour of clock skew is tolerated.
  if (launchedAt == null || launchedAt <= 0 || launchedAt > nowSec + 3600) {
    unknowns.push("launch time");
    add("Age", 6, launchedAt != null && launchedAt > nowSec + 3600
      ? "Launch time is dated in the future, survival cannot be credited."
      : "Launch time not reported, survival cannot be credited.");
  } else {
    const ageH = Math.max(0, (nowSec - launchedAt) / 3600);
    const agePts = ageH < 1 ? 9 : ageH < 6 ? 6 : ageH < 24 ? 3 : ageH < 72 ? 1
      : ageH < 168 ? -1 : -3;
    // Display text floors via the shared formatter (93d 23h -> "93d",
    // matching scanner rows); points above use exact elapsed time.
    add("Age", agePts, ageDetail(launchedAt, nowSec));
    if (ageH < 1) flags.push("Brand new launch");
  }

  // Hook protections (Hookit-reported settings; not a block-0 decode)
  let prot = 0;
  const protNames: string[] = [];
  if (!hooksKnown) {
    unknowns.push("hook settings");
    prot = 6;
    flags.push("Hook settings not reported");
    add("Hook protections", prot, "Required hook settings are incomplete or the rail is unsupported.");
  } else {
    if (hooks.antiSnipe) { prot -= 3; protNames.push("anti-snipe"); }
    if (hooks.antiMev) { prot -= 3; protNames.push("anti-MEV"); }
    if (hooks.maxTx) { prot -= 2; protNames.push("max tx"); }
    if (hooks.backedFloor) { prot -= 6; protNames.push("backed floor"); }
    if (hooks.deepenLps) { prot -= 2; protNames.push("deepen LPs"); }
    if (hooks.autoBurn) { prot -= 1; protNames.push("auto-burn"); }
    if (hooks.holderAirdrop) { prot -= 1; protNames.push("holder airdrop"); }
    if (hooks.buybackVesting) { prot -= 1; protNames.push("buyback vesting"); }
    const noCore = !hooks.antiSnipe && !hooks.antiMev && !hooks.maxTx && !hooks.backedFloor;
    if (noCore) { prot += 6; flags.push("No anti-snipe, anti-MEV, max-tx or floor"); }
    // Floor-value credit belongs to the backed-floor module: a
    // stray floorValue on a pool without the module is not a floor.
    // (Live 2026-12-27 floorValue is 0 for every pool, including
    // the 36 backed-floor ones, so this credit is currently dormant
    // and the -6 above rests on the module flag alone.)
    if (hooks.backedFloor && (num(pool.floorValue) ?? 0) > 0) prot -= 2;
    add("Hook protections", prot,
      protNames.length ? `Modules on: ${protNames.join(", ")}.` : "No protective hook modules.");
  }

  // Effective fee: Evolve coins carry a separate, changeable fee and a zero
  // standard hook tax. Scoring the zero would understate trade cost.
  const evolve = pool.evolve === true;
  const evolveFee = num(pool.evolveFeeBps);
  const hookTax = num(pool.hookTaxBps);
  const effectiveFeeBps = reportedFee(evolve ? evolveFee : hookTax);
  if (effectiveFeeBps == null || effectiveFeeBps < 0) {
    unknowns.push("effective fee");
    add("Effective fee", 2, evolve
      ? "Evolve coin, but Hookit did not report its current Evolve fee."
      : "Hook tax not reported for this rail.");
    flags.push("Fee not reported");
  } else {
    const taxPts = effectiveFeeBps === 0 ? -1 : effectiveFeeBps <= 100 ? 0
      : effectiveFeeBps <= 200 ? 2 : effectiveFeeBps <= 300 ? 4
      : effectiveFeeBps <= 500 ? 7 : 12;
    // Dynamic-fee pools: the headline hook tax is the current
    // setting, not the cap (live 2026-12-27: 900 bps headline with
    // a 990-1000 bps dynamic range). Name the range in the detail;
    // points stay on the published current-fee tiers.
    const dynMin = num(pool.modules?.dynamicFeeMinBps as number);
    const dynMax = num(pool.modules?.dynamicFeeMaxBps as number);
    // Module values are feed-controlled: only print a sane
    // integer bps range (reaudit 15), never -5% to 10000000%.
    const dynNote = hooksKnown && hooks.dynamicFees
        && dynMin != null && dynMax != null && dynMax > effectiveFeeBps
        && Number.isInteger(dynMin) && Number.isInteger(dynMax)
        && dynMin >= 0 && dynMax <= 10_000 && dynMin <= dynMax
      ? ` Dynamic fee range ${(dynMin / 100).toFixed(2)}% to ${(dynMax / 100).toFixed(2)}%; the headline is the current setting, not the cap.`
      : "";
    add("Effective fee", taxPts,
      `Scoring input is the extra only: ${feeBreakdown({
        rail: pool.rail, evolve, effectiveFeeBps,
        dynamicFees: hooksKnown && hooks.dynamicFees,
        antiSnipe: hooksKnown && hooks.antiSnipe,
      }).text}.` + dynNote);
    if (effectiveFeeBps > 500) flags.push(`Heavy fee ${(effectiveFeeBps / 100).toFixed(0)}%`);
  }
  if (evolve) flags.push(pool.evolveDao ? "Evolve (DAO-controlled settings)" : "Evolve (settings can change)");
  if (pool.velocityFee) flags.push("Velocity fee (sell malus can apply)");
  if (pool.gatedBuy) flags.push("Gated buys");

  // Creator extraction / alignment
  let align = 0;
  const alignNotes: string[] = [];
  if (hooksKnown && hooks.hookToCreator) { align += 4; alignNotes.push("hook fees flow to the creator"); flags.push("Hook fees to creator"); }
  if (hooksKnown && hooks.creatorShareToHook) { align -= 2; alignNotes.push("creator share feeds the hook"); }
  if (hooksKnown && hooks.dynamicFees) { align += 2; alignNotes.push("dynamic fees can change trade cost"); }
  if (hooksKnown && hooks.customHook) { align += 3; alignNotes.push("custom hook code"); flags.push("Custom hook"); }
  add("Fee alignment", align, alignNotes.length ? alignNotes.join("; ") + "." : "No creator extraction modules reported.");

  // Creator history (unknown creator never gets first-launch credit)
  if (creatorLaunches == null) {
    unknowns.push("creator wallet");
    add("Creator history", 4, "Creator wallet not reported, history cannot be checked.");
    flags.push("Creator not reported");
  } else {
    const serialPts = creatorLaunches <= 1 ? -2 : creatorLaunches <= 3 ? 0
      : creatorLaunches <= 7 ? 4 : creatorLaunches <= 15 ? 7 : 10;
    add("Creator history", serialPts,
      creatorLaunches <= 1 ? "First launch from this creator wallet on Hookit."
        : `Creator wallet has launched ${creatorLaunches} coins on Hookit.`);
    if (creatorLaunches >= 8) flags.push(`Serial creator (${creatorLaunches} launches)`);
  }

  // Public footprint: normalised first, so invalid strings earn nothing.
  const twitter = normalizeTwitter(pool.twitter);
  const website = safeStoredUrl(pool.website);
  const telegram = safeStoredUrl(pool.telegram);
  const hasTwitter = twitter !== "";
  const hasWeb = website !== "";
  let socialPts = hasTwitter && hasWeb ? -3 : hasTwitter || hasWeb ? -1 : 4;
  if (!pool.description?.trim()) socialPts += 2;
  add("Public footprint", socialPts,
    hasTwitter || hasWeb
      ? `Linked: ${[hasTwitter && "X/Twitter", hasWeb && "website"].filter(Boolean).join(" + ")} (self-reported, unverified).`
      : "No valid X/Twitter or website link reported.");
  if (!hasTwitter && !hasWeb) flags.push("No socials linked");

  // Volatility
  const chg = num(pool.change24h);
  const dd = num(pool.drawdown6h);
  if (dd == null) unknowns.push("6h drawdown");
  if (chg == null) {
    unknowns.push("24h change");
    add("Volatility", 2, "24h price change not reported.");
  } else {
    let volaPts = chg > 1000 ? 12 : chg > 300 ? 9 : chg > 100 ? 6 : chg > 50 ? 3
      : chg < -50 ? 9 : chg < -30 ? 5 : 0;
    if (dd != null && dd < -40) volaPts += 5;
    else if (dd != null && dd < -25) volaPts += 3;
    add("Volatility", volaPts, quoteKey === "HKT"
      ? "24h change is HKT-denominated for this pool and is not quoted as a USD move; volatility points still use the reported move."
      : `24h change ${chg >= 0 ? "+" : ""}${chg.toFixed(0)}%${dd != null && dd !== 0 ? `, 6h drawdown ${dd.toFixed(0)}%` : ""}.`);
    if (chg > 300) flags.push("Parabolic 24h move");
    if (chg < -50) flags.push("Down over 50% in 24h");
  }

  // Quote asset
  const quote = (pool.quoteAsset ?? "").trim();
  if (!quote) unknowns.push("quote asset");
  const quotePts = !quote || quoteKey === "ETH" ? 0
    : quoteKey === "USDG" || quoteKey === "USDT0" ? 1
    : quoteKey === "HKT" ? 3 : 4;
  add("Quote asset", quotePts, quoteKey === "HKT"
    ? "Trades against HKT. Liquidity, volume and FDV are denominated in HKT and converted to USD; v2.1.0 charges +3 for the quote and otherwise scores converted depth like USD depth, so this score rests on HKT-denominated depth."
    : quote ? `Trades against ${quote}.` : "Quote asset unreported.");
  if (quoteKey === "HKT") flags.push(HKT_DEPTH_FLAG);
  else if (quotePts >= 3) flags.push(`Exotic pair (${quote})`);

  // Bonding phase: Classic rail reports numeric 0; master reports null.
  // Only a truthy phase on a non-classic rail means "still bonding".
  const bonding = pool.bondingPhase;
  const stillBonding = bonding === true
    || (typeof bonding === "string" && bonding.trim() !== ""
      && bonding.trim().toLowerCase() !== "graduated");
  if (stillBonding) {
    add("Bonding phase", 3, "Still on the bonding curve, not yet graduated.");
    flags.push("Not graduated");
  }
  if (rail === "classic") flags.push("Legacy Classic launch");
  if ((pool.marketCount ?? 1) > 1) {
    flags.push(`${Math.trunc(pool.marketCount ?? 1)} markets`);
  }
  if (pool.launchedByAgent) flags.push("Launched by an AI agent");

  let score = factors.reduce((sum, f) => sum + f.points, 0);
  // Hard floors: a mismatch this large cannot score as calm whatever else is true.
  if (ratio != null && ratio > 50 && score < 60) {
    add("Mismatch floor", 60 - score, liq === 0 ? "Score floored at 60 for zero reported liquidity." : "Score floored at 60: FDV is over 50x liquidity.");
    score = 60;
  }
  if (liq != null && vol != null && liq < 250 && vol < 100 && score < 70) {
    add("Dead pool floor", 70 - score, "Score floored at 70: under $250 liquidity and near-zero volume.");
    score = 70;
  }
  // Insufficient critical evidence can never present as calm.
  const criticalUnknown = unknowns.some((u) =>
    u === "liquidity" || u === "market cap" || u === "hook settings" || u === "effective fee");
  if (criticalUnknown && score < 60) {
    add("Missing-evidence floor", 60 - score,
      "Score floored at 60: critical evidence is missing, so a calm score would mislead.");
    score = 60;
  }
  const clamped = Math.max(2, Math.min(98, Math.round(score)));
  if (clamped !== score) {
    add("Score range adjustment", clamped - score,
      `Raw total ${score} limited to the published 2-98 range.`);
    score = clamped;
  }

  const coverage: Coverage = criticalUnknown
    ? "insufficient"
    : unknowns.length > 0
      ? "partial"
      : "complete";

  return {
    score, band: bandFor(score), factors, flags, hooks, coverage,
    unknowns, effectiveFeeBps, twitter, website, telegram,
  };
}

// Feed rows are parsed JSON. Object key order carries no evidence.
function canonical(value: unknown, depth = 0): string {
  // Depth bound: feed JSON is untrusted and a poison row must
  // never stack-overflow reconciliation (and with it refresh).
  if (depth > 32) return '"[deep]"';
  if (Array.isArray(value))
    return "[" + value.map((v) => canonical(v, depth + 1)).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort()
      .map(k => JSON.stringify(k) + ":" + canonical(record[k], depth + 1))
      .join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

// Rank on reported depth, then volume. Quarantine unresolved top ties.
// A deeper row arriving later supersedes both earlier tied candidates.
export function reconcilePools<T extends PoolInput>(pools: T[]) {
  const winners = new Map<string, T>();
  const conflicts = new Set<string>();
  for (const pool of pools) {
    const address = (pool.contractAddress ?? pool.id ?? "").trim().toLowerCase();
    if (!isEvmAddress(address)) continue;
    const old = winners.get(address);
    if (!old) { winners.set(address, pool); continue; }
    const order = ((num(pool.liquidity) ?? -1) - (num(old.liquidity) ?? -1))
      || ((num(pool.volume24h) ?? -1) - (num(old.volume24h) ?? -1));
    if (order > 0) {
      winners.set(address, pool);
      conflicts.delete(address);
    } else if (order === 0 && canonical(pool) !== canonical(old)) {
      conflicts.add(address);
    }
  }
  const rows: T[] = [];
  for (const key of [...winners.keys()].sort()) {
    const row = winners.get(key);
    if (row && !conflicts.has(key)) rows.push(row);
  }
  return { rows, conflicts: [...conflicts].sort() };
}

export function dedupePools<T extends PoolInput>(pools: T[]): T[] {
  return reconcilePools(pools).rows;
}

/**
 * Creator identity for history counts: the launching wallet
 * (`creatorWallet`) first, the feed `creator` only as fallback.
 * Verified on Ink 2026-12-27 for the 39 pools where the fields
 * differ (all older C-generation factories): feed `creator` is the
 * TokenLaunched event's creator topic, a parameter the launcher
 * sets, and in all 39 it is a fresh singleton that never launches
 * again; `creatorWallet` is the launch transaction sender, which
 * repeats across launches. Counting by the creator parameter would
 * give every one of those repeat launchers first-launch credit, so
 * the signing wallet is authoritative for serial-creator history.
 * First valid address wins: an empty/invalid wallet must not mask a
 * valid creator.
 */
export function creatorOf(pool: PoolInput): string {
  for (const raw of [pool.creatorWallet, pool.creator]) {
    const creator = (raw ?? "").trim().toLowerCase();
    if (isEvmAddress(creator)) return creator;
  }
  return "";
}

/** Creator launch counts over unique launches; unknown creators excluded. */
export function creatorCounts(pools: PoolInput[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const pool of pools) {
    const creator = creatorOf(pool);
    if (!creator) continue;
    counts.set(creator, (counts.get(creator) ?? 0) + 1);
  }
  return counts;
}
