// Pure monitoring logic: hourly-snapshot diffs -> timeline/alert events,
// and the shareable Markdown report. No I/O; unit-tested in monitor.test.ts.

import { feeBreakdown } from "./fee";

export type Band = "lower" | "caution" | "high" | "extreme";

export interface SnapshotPoint {
  address: string;
  hourBucket: number;
  capturedAt: number;
  name: string;
  ticker: string;
  creator: string;
  score: number;
  band: Band;
  marketCap: number;
  liquidity: number;
  volume24h: number;
  // Optional: snapshots captured before migration 0006 have no trade
  // count; the discontinuity guard then judges stability without it.
  trades24h?: number;
  effectiveFeeBps: number | null;
  coverage: "complete" | "partial" | "insufficient";
  hooks: Record<string, boolean>;
  evolve: boolean;
  gatedBuy: boolean;
  velocityFee: boolean;
}

export interface AlertPrefs {
  scoreMove: number; // points between hourly snapshots; 0 disables (rules)
  liquidityDropPct: number; // percent drop between snapshots; 0 disables
  bandChange: boolean;
  feeChange: boolean;
  hookChange: boolean;
  newCreatorLaunch: boolean;
  // Directional refinements used by per-token rules (Alerts kit presets
  // watch for worsening, not any movement). Absent = the original global
  // behaviour: any band/fee/index movement counts, coverage always on.
  bandWorsensOnly?: boolean;
  feeRiseOnly?: boolean;
  scoreRiseOnly?: boolean;
  coverageChange?: boolean;
}

/** A per-token rule: every switch explicit, thresholds may be 0 (off). */
export interface RuleConfig {
  scoreMove: number;
  liquidityDropPct: number;
  bandChange: boolean;
  feeChange: boolean;
  hookChange: boolean;
  coverageChange: boolean;
  newCreatorLaunch: boolean;
  bandWorsensOnly: boolean;
  feeRiseOnly: boolean;
  scoreRiseOnly: boolean;
}

export type RulePreset = "essential" | "strict" | "hook-watch" | "creator-watch" | "custom";

/* Presets from the owner Alerts kit. Its "Pending decision" flag is not
   here: the Hookit feed does not report pending Evolve/DAO decisions, so
   that option is shown disabled with the reason instead of faked. */
export const RULE_PRESETS: Record<Exclude<RulePreset, "custom">, { label: string; config: RuleConfig }> = {
  essential: {
    label: "Essential",
    config: {
      scoreMove: 10, liquidityDropPct: 30, bandChange: true, feeChange: true,
      hookChange: false, coverageChange: true, newCreatorLaunch: false,
      bandWorsensOnly: true, feeRiseOnly: true, scoreRiseOnly: true,
    },
  },
  strict: {
    label: "Strict",
    config: {
      scoreMove: 5, liquidityDropPct: 15, bandChange: true, feeChange: true,
      hookChange: true, coverageChange: true, newCreatorLaunch: true,
      bandWorsensOnly: true, feeRiseOnly: true, scoreRiseOnly: true,
    },
  },
  "hook-watch": {
    label: "Hook Watch",
    config: {
      scoreMove: 0, liquidityDropPct: 0, bandChange: false, feeChange: true,
      hookChange: true, coverageChange: false, newCreatorLaunch: false,
      bandWorsensOnly: true, feeRiseOnly: true, scoreRiseOnly: true,
    },
  },
  "creator-watch": {
    label: "Creator Watch",
    config: {
      scoreMove: 0, liquidityDropPct: 0, bandChange: false, feeChange: false,
      hookChange: false, coverageChange: false, newCreatorLaunch: true,
      bandWorsensOnly: true, feeRiseOnly: true, scoreRiseOnly: true,
    },
  },
};

export function ruleConfigFromPrefs(prefs: AlertPrefs): RuleConfig {
  return {
    scoreMove: prefs.scoreMove, liquidityDropPct: prefs.liquidityDropPct,
    bandChange: prefs.bandChange, feeChange: prefs.feeChange,
    hookChange: prefs.hookChange, coverageChange: prefs.coverageChange !== false,
    newCreatorLaunch: prefs.newCreatorLaunch,
    bandWorsensOnly: prefs.bandWorsensOnly === true,
    feeRiseOnly: prefs.feeRiseOnly === true,
    scoreRiseOnly: prefs.scoreRiseOnly === true,
  };
}

/** Human summary of what a rule watches, for lists and the editor. */
export function summarizeRule(c: RuleConfig): string[] {
  const out: string[] = [];
  if (c.scoreMove > 0) out.push(`Index ${c.scoreRiseOnly ? "rises" : "moves"} ≥${c.scoreMove} pts`);
  if (c.liquidityDropPct > 0) out.push(`Liquidity falls ≥${c.liquidityDropPct}%`);
  if (c.bandChange) out.push(c.bandWorsensOnly ? "Risk band worsens" : "Risk band changes");
  if (c.feeChange) out.push(c.feeRiseOnly ? "Effective fee rises" : "Effective fee changes");
  if (c.hookChange) out.push("Hook setting changes");
  if (c.coverageChange) out.push("Coverage drops");
  if (c.newCreatorLaunch) out.push("New launch from creator");
  return out;
}

export interface RuleRevision { from: number; config: RuleConfig }
export interface PauseInterval {
  from: number;
  to: number | null;
  /** "global" marks a deleted-then-recreated gap, when the global
   *  thresholds governed instead of the rule. Absent = paused. */
  mode?: "paused" | "global";
}

/** Config in force at `at` (unix seconds), or null before the first
 *  revision, a new rule never produces retroactive alerts. */
export function configAt(revisions: RuleRevision[], at: number): RuleConfig | null {
  let current: RuleConfig | null = null;
  for (const r of revisions) {
    if (r.from <= at) current = r.config;
    else break;
  }
  return current;
}

export function inPause(pauses: PauseInterval[], at: number): boolean {
  return pauses.some((p) => p.mode !== "global" && at >= p.from && (p.to == null || at < p.to));
}

export function inGlobalInterval(pauses: PauseInterval[], at: number): boolean {
  return pauses.some((p) => p.mode === "global" && at >= p.from && (p.to == null || at < p.to));
}

export const DEFAULT_PREFS: AlertPrefs = {
  scoreMove: 10,
  liquidityDropPct: 30,
  bandChange: true,
  feeChange: true,
  hookChange: true,
  newCreatorLaunch: true,
};

export type EventKind = "band" | "score" | "liquidity" | "fee" | "hooks" | "creator" | "coverage" | "unverified";

export interface EvidenceRow { label: string; before: string; after: string }

export interface MonitorEvent {
  address: string;
  name: string;
  ticker: string;
  at: number; // unix seconds of the later snapshot
  kind: EventKind;
  severity: "info" | "warn" | "alert";
  title: string;
  detail: string;
  /** UTC hour bucket of the later snapshot; groups simultaneous reasons
   *  into one event and keys read state. Creator events use `at`. */
  bucket?: number;
  /** Before/after values for the evidence panel. */
  evidence?: EvidenceRow[];
}

/* Alert urgency, in words. Deliberately separate from the published risk
   index: priority says how much the change matters, not how risky the
   launch is. Critical = band worsened or liquidity fell ≥60%; High =
   index/liquidity/fee/hook/coverage warnings; Notice = information. */
export type Priority = "critical" | "high" | "notice";
export function priorityOf(severity: MonitorEvent["severity"]): Priority {
  return severity === "alert" ? "critical" : severity === "warn" ? "high" : "notice";
}

export function eventKey(e: MonitorEvent): string {
  return e.kind === "creator"
    ? `${e.address}|creator|${e.at}`
    : `${e.address}|${e.bucket ?? hourBucket(e.at)}`;
}

export interface GroupedEvent {
  key: string;
  address: string;
  name: string;
  ticker: string;
  at: number;
  severity: MonitorEvent["severity"];
  priority: Priority;
  /** Every condition that matched in the same accepted observation. */
  reasons: MonitorEvent[];
}

const SEVERITY_RANK = { info: 0, warn: 1, alert: 2 } as const;

/** Group simultaneous changes into one event per launch and observation,
 *  so a band + index + liquidity move is one alert with three reasons,
 *  never three notifications. Newest first. */
export function groupEvents(events: MonitorEvent[]): GroupedEvent[] {
  const byKey = new Map<string, MonitorEvent[]>();
  for (const e of events) {
    const key = eventKey(e);
    const list = byKey.get(key) ?? [];
    list.push(e);
    byKey.set(key, list);
  }
  const grouped: GroupedEvent[] = [];
  for (const [key, reasons] of byKey) {
    reasons.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
    const first = reasons[0]!;
    grouped.push({
      key, address: first.address, name: first.name, ticker: first.ticker,
      at: Math.max(...reasons.map((r) => r.at)),
      severity: first.severity, priority: priorityOf(first.severity),
      reasons,
    });
  }
  return grouped.sort((a, b) => b.at - a.at);
}

export const HOOK_LABELS: Record<string, string> = {
  antiSnipe: "Anti-snipe", antiMev: "Anti-MEV", maxTx: "Max tx",
  backedFloor: "Backed floor", deepenLps: "Deepen LPs", autoBurn: "Auto-burn",
  holderAirdrop: "Holder airdrop", buybackVesting: "Buyback vesting",
  dynamicFees: "Dynamic fees", hookToCreator: "Fees to creator",
  creatorShareToHook: "Creator share to hook", customHook: "Custom hook",
};

export function hourBucket(unixSec: number): number {
  return Math.floor(unixSec / 3600);
}

/**
 * True when a fresh feed's aggregate 24h activity has collapsed versus the
 * previous snapshot in a way a rolling 24h window cannot do organically
 * (observed 2026-12-24: Hookit transiently reported volume/trades/change
 * as 0 for every launch while liquidity stayed intact, and the zeroed
 * snapshot published). The caller only applies this while the previous
 * snapshot is recent, so a genuinely dead market after a long outage can
 * still publish.
 */
export function activityCollapse(
  prev: { volume24h: number; trades24h: number },
  next: { volume24h: number; trades24h: number },
): boolean {
  const volCollapse = prev.volume24h >= 10_000 && next.volume24h < prev.volume24h * 0.05;
  const tradeCollapse = prev.trades24h >= 100 && next.trades24h < prev.trades24h * 0.05;
  return volCollapse || tradeCollapse;
}

/**
 * Liquidity-discontinuity guard (same data-integrity class as
 * activityCollapse). Observed 2026-12-24: HOOKIT/HKT liquidity read
 * $1,705,920 in one snapshot, then $296,115 in the next and stable
 * ~$283-296k after, while price/volume/trades stayed broadly stable,
 * inflated aggregation in the first snapshot, not an exit. It still
 * fired a false "Liquidity down 83%" alert and a 4 → 16 index jump.
 *
 * A halving of reported liquidity between snapshots while market
 * cap (the price proxy), 24h volume and 24h trades stay broadly
 * stable is not evidence of a collapse: a real pull that
 * size moves price or activity with it, or shows up in following
 * snapshots. Such a move is marked unverified, its collapse alert and
 * index jump are held, and seriesEvents resolves it as an episode
 * (correction / glitch / oscillation / confirmed collapse). Scoring
 * weights are untouched, this only governs which liquidity level is
 * trusted, events and alerts.
 *
 * Oscillation tightening (2026-12-25, HOOKIT/HKT live): liquidity
 * flip-flopped $300.9k → $732.8k (reversed glitch) → $290.5k →
 * $296.9k → $303.0k → $1.25M → $958.7k. Two inflated snapshots were
 * accepted as a correction and the three stable points were marked
 * superseded, improving the index 13 → 7.
 *
 * Sparse-cadence tightening (2026-12-26, HOOKIT/HKT regression):
 * the domain board showed score 7 on $547.8k with no unstable flag
 * while a denser series held score 13 on $264.2k. Sparse scheduled
 * refresh aliasing a flip-flopping series can land repeatedly on
 * inflated prints, and a gap over 6h dropped the episode entirely,
 * so the next inflated print read as verified. Acceptance is
 * direction-aware (see liquidityRuleText): a drop needs 3
 * in-tolerance captures (dense over 90 minutes, or spanning 6h);
 * a rise needs at least 12 in-tolerance captures spanning 24h at
 * dense cadence (bucket gaps of at most 2, captured gaps of at
 * most 2.5h), with no return to the prior level in between;
 * sparse candidate prints stay unverified evidence however many
 * accumulate, and scoring/display hold the last stable verified
 * level (or the conservative lower recent level) meanwhile. A
 * level that holds while the market moves with it is still a
 * confirmed collapse/surge.
 */
export interface LiquidityDiscontinuity {
  direction: "drop" | "rise";
  ratio: number; // curr / prev liquidity
  movePct: number; // signed percent change
}

const DISC_MIN_PREV_LIQUIDITY = 10_000; // aggregation inflation matters at scale
const DISC_MIN_MOVE_USD = 5_000;
const DISC_MIN_CURR_LIQUIDITY = 1_000; // a drain to ~zero is a collapse, not a correction
const DISC_RISE_RATIO = 1.5;
const DISC_DROP_RATIO = 0.5;
/* Cumulative-rise guard (2026-12-27 audit residual): steps each
 * under 1.5x (100k -> 140k -> 196k) accumulated unheld, so the
 * path to an inflated level mattered more than the level itself.
 * A series crossing 1.5x of an anchor level within 48h, in steps
 * each under 1.5x, now opens the same rise episode a single 1.5x
 * step would: candidate points unverified, scoring capped at the
 * last verified level, acceptance only via 24h sustained dense
 * coverage (no FDV/volume corroboration shortcut, as for rises).
 * The 48h window matches the history callers fetch; a slower ramp
 * is indistinguishable from sustained growth in that window. The
 * anchor keeps the $10k floor: launch pools start ~$5k and a
 * gradual ramp from below $10k is still caught once a >=$10k
 * anchor exists (9k -> 12.6k -> 17.6k -> 24.7k crosses 1.5x of
 * 12.6k). A single jump from under $10k (9k -> 40k) remains
 * exempt, as before: no live distribution data calibrates a lower
 * floor against genuine early growth. */
const CUMULATIVE_RISE_WINDOW_SEC = 48 * 3600;

function ratioStable(prev: number, curr: number, lo: number, hi: number): boolean {
  return prev > 0 && curr / prev >= lo && curr / prev <= hi;
}

export function liquidityDiscontinuity(
  prev: SnapshotPoint, curr: SnapshotPoint,
): LiquidityDiscontinuity | null {
  return discontinuity(prev, curr, false);
}

/** Pairwise discontinuity. `ignoreCoverage` is only for judging a
 *  point against the last sufficient-coverage anchor across an
 *  insufficient-coverage bridge (see analyzeEpisodes): missing
 *  liquidity encodes as 0, which the floors below already reject,
 *  so ignoring coverage there cannot invent a move from absent
 *  evidence — it only stops one insufficient print from laundering
 *  an inflated level into a verified anchor. */
function discontinuity(
  prev: SnapshotPoint, curr: SnapshotPoint, ignoreCoverage: boolean,
): LiquidityDiscontinuity | null {
  if (!ignoreCoverage
      && (prev.coverage === "insufficient" || curr.coverage === "insufficient")) {
    return null;
  }
  if (prev.liquidity < DISC_MIN_PREV_LIQUIDITY) return null;
  if (Math.abs(curr.liquidity - prev.liquidity) < DISC_MIN_MOVE_USD) return null;
  const ratio = curr.liquidity / prev.liquidity;
  // Rises are held at 1.5x, drops at 0.5x. Asymmetry is deliberate:
  // holding a rise only caps the score at the last stable level
  // (conservative), while holding a drop suppresses a collapse
  // alert. Observed HKT scope flips include a 1.8x intermediate
  // level ($308k -> $555k, 2026-12-26) that a 2x bar verified.
  const direction = ratio <= DISC_DROP_RATIO ? "drop"
    : ratio >= DISC_RISE_RATIO ? "rise" : null;
  if (!direction) return null;
  if (direction === "drop" && curr.liquidity < DISC_MIN_CURR_LIQUIDITY) return null;
  if (direction === "rise") {
    // No market-stability gate for rises (2026-12-27 audit): HKT
    // reported $251k -> $2.02M (score 2, verified) while FDV rose
    // 55% with it, so the stability gate hid exactly the inflated
    // print it exists to catch. A scope flip can coincide with a
    // pump; a genuine LP add is simply held unverified, scoring
    // capped at the last stable level, until sustained coverage
    // accepts it. Instability must never improve the score.
    return { direction, ratio, movePct: (ratio - 1) * 100 };
  }
  // Drops: market broadly stable, price (market cap) within ~±40%,
  // rolling 24h volume/trades within a wide band (they decay slowly
  // by construction, so a real exit that also kills activity
  // breaks it and still alerts as a collapse).
  if (!ratioStable(prev.marketCap, curr.marketCap, 0.7, 1.43)) return null;
  if (prev.volume24h >= 1_000 && !ratioStable(prev.volume24h, curr.volume24h, 0.4, 2.5)) return null;
  if ((prev.trades24h ?? 0) >= 20 && !ratioStable(prev.trades24h ?? 0, curr.trades24h ?? 0, 0.4, 2.5)) return null;
  return { direction, ratio, movePct: (ratio - 1) * 100 };
}

export function usd(n: number): string {
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `$${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(2)}k`;
  return `$${n.toFixed(0)}`;
}

function feeText(bps: number | null): string {
  return bps == null ? "unknown" : `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

const BAND_LABEL: Record<Band, string> = {
  lower: "Lower risk", caution: "Caution", high: "High risk", extreme: "Extreme",
};

function settingText(v: boolean | undefined): string {
  return v === true ? "On" : v === false ? "Off" : "Unknown";
}

/** Hook/setting changes as before/after rows. Unknown stays unknown,
 *  an unreported setting is never shown as off. */
export function hookChangeRows(prev: SnapshotPoint, curr: SnapshotPoint): EvidenceRow[] {
  const rows: EvidenceRow[] = [];
  const keys = new Set([...Object.keys(prev.hooks), ...Object.keys(curr.hooks)]);
  for (const key of keys) {
    if (prev.hooks[key] === curr.hooks[key]) continue;
    rows.push({
      label: HOOK_LABELS[key] ?? key,
      before: settingText(prev.hooks[key]),
      after: settingText(curr.hooks[key]),
    });
  }
  if (prev.evolve !== curr.evolve) rows.push({ label: "Evolve", before: settingText(prev.evolve), after: settingText(curr.evolve) });
  if (prev.gatedBuy !== curr.gatedBuy) rows.push({ label: "Gated buys", before: settingText(prev.gatedBuy), after: settingText(curr.gatedBuy) });
  if (prev.velocityFee !== curr.velocityFee) rows.push({ label: "Velocity fee", before: settingText(prev.velocityFee), after: settingText(curr.velocityFee) });
  return rows;
}

/** Hook/setting changes between two snapshots, as human phrases. */
export function hookChanges(prev: SnapshotPoint, curr: SnapshotPoint): string[] {
  const out: string[] = [];
  const keys = new Set([...Object.keys(prev.hooks), ...Object.keys(curr.hooks)]);
  for (const key of keys) {
    const a = prev.hooks[key];
    const b = curr.hooks[key];
    if (a === b) continue;
    const label = HOOK_LABELS[key] ?? key;
    // Unknown -> on is reporting appearing, not a switch-on
    // (reaudit 15); only false -> true is a switch.
    if (b === true && a === false) out.push(`${label} switched on`);
    else if (b === false && a === true) out.push(`${label} switched off`);
    else out.push(`${label} reporting changed`);
  }
  if (prev.evolve !== curr.evolve) out.push(curr.evolve ? "Evolve switched on" : "Evolve switched off");
  if (prev.gatedBuy !== curr.gatedBuy) out.push(curr.gatedBuy ? "Gated buys switched on" : "Gated buys switched off");
  if (prev.velocityFee !== curr.velocityFee) out.push(curr.velocityFee ? "Velocity fee switched on" : "Velocity fee switched off");
  return out;
}

/**
 * How a liquidity discontinuity episode resolved against the
 * following snapshots. "unverified" = the new level has not met its
 * confirmation threshold yet; "oscillation" = the same, in a window
 * that already flip-flopped between levels; acceptance is
 * direction-aware (liquidityRuleText); "correction" =
 * the new level met that bar while the market stayed stable,
 * so the earlier figure was the wrong one; "glitch" = liquidity
 * bounced back to the prior level before the new level was
 * confirmed, so the move never happened; "confirmed" = the new
 * level held and the market moved with it, a real collapse/surge;
 * "suppress" = an internal/rebound leg of an episode already
 * labelled once, held so it cannot fire a false alert.
 */
type DiscontinuityResolution =
  | "unverified" | "oscillation" | "correction" | "glitch" | "confirmed" | "suppress";

/** A rise that crossed 1.5x of an earlier anchor level in steps
 *  each under 1.5x, so no single transition was a discontinuity. */
interface CumulativeRise {
  anchorLiquidity: number; // level the 1.5x crossing is measured from
  ratio: number; // curr / anchor liquidity at the crossing
}

interface EpisodeInfo {
  candidateRun: number; // candidate snapshots at the new level, any cadence
  required: number; // dense in-tolerance snapshots needed to accept it
  oscillation: boolean; // recent window already flip-flopped
  cumulative?: CumulativeRise; // set when the rise accumulated in small steps
  /** Set when the episode was judged against the last sufficient
   *  anchor across an insufficient-coverage bridge, so the pairwise
   *  transition alone shows no discontinuity. */
  discontinuity?: LiquidityDiscontinuity & { anchorLiquidity: number };
}

/**
 * Events between consecutive hourly snapshots of one launch.
 * Only changes the prefs ask for; a band change subsumes the score event.
 * A liquidity discontinuity (see liquidityDiscontinuity) holds its
 * collapse alert and index jump: pairwise it is labelled unverified,
 * and seriesEvents resolves the episode once following snapshots exist.
 */
export function diffSnapshots(
  prev: SnapshotPoint,
  curr: SnapshotPoint,
  prefs: AlertPrefs,
): MonitorEvent[] {
  return diffResolved(prev, curr, prefs, "unverified");
}

function diffResolved(
  prev: SnapshotPoint,
  curr: SnapshotPoint,
  prefs: AlertPrefs,
  resolution: DiscontinuityResolution,
  episode?: EpisodeInfo,
  forceHeld = false,
): MonitorEvent[] {
  const events: MonitorEvent[] = [];
  // Every discontinuity episode gets an info event for callers that
  // watch band/index/liquidity at all, even when the move is upward
  // or the index move is below the alert threshold (HOOKIT
  // 2026-12-25: the $732.8k and $1.25M shifts produced no event at
  // all under the old would-have-fired gate). Callers that mute all
  // three (the hook monitor, hook/creator-watch rules) stay silent.
  const labelEpisode = prefs.bandChange
    || (prefs.scoreMove > 0 && prefs.scoreMove <= 100)
    || (prefs.liquidityDropPct > 0 && prefs.liquidityDropPct <= 100);
  // Legacy rows encode missing metrics as 0. Never report an invented collapse.
  // Only insufficient coverage mutes: a partial-to-complete
  // improvement previously zeroed every pref and the genuine
  // move was never alerted on any later diff either (reaudit 5).
  if (prev.coverage === "insufficient" || curr.coverage === "insufficient") {
    prefs = { ...prefs, bandChange: false, scoreMove: 0, liquidityDropPct: 0 };
  }
  const base = {
    address: curr.address, name: curr.name, ticker: curr.ticker,
    at: curr.capturedAt, bucket: curr.hourBucket,
  };
  const worse = curr.score > prev.score;
  // Consecutive captures are usually one hour apart, but a missed refresh
  // or a launch leaving and re-entering the board makes the gap longer;
  // say so instead of calling every diff "hourly".
  const gapHours = Math.max(1, curr.hourBucket - prev.hourBucket);
  const between = gapHours === 1
    ? "between hourly snapshots"
    : `between snapshots ${gapHours} hours apart`;

  // A cumulative-rise episode starts on a step that is not itself
  // a discontinuity; the episode carries the crossing so the event
  // is labelled and the index move held exactly as for a jump.
  const cumulative = episode?.cumulative;
  const disc = liquidityDiscontinuity(prev, curr)
    ?? (cumulative
      ? { direction: "rise" as const, ratio: cumulative.ratio,
          movePct: (cumulative.ratio - 1) * 100 }
      : episode?.discontinuity ?? null);
  const held = forceHeld || (disc != null && resolution !== "confirmed");
  if (disc && held && resolution !== "suppress" && labelEpisode) {
    const move = cumulative
      ? `cumulatively ${usd(cumulative.anchorLiquidity)} → ${usd(curr.liquidity)} (+${disc.movePct.toFixed(0)}%) in steps each under 1.5x, crossing at ${usd(prev.liquidity)} → ${usd(curr.liquidity)} ${between}`
      : episode?.discontinuity
        ? `${usd(episode.discontinuity.anchorLiquidity)} → ${usd(curr.liquidity)} (${disc.movePct >= 0 ? "+" : ""}${disc.movePct.toFixed(0)}%) across an insufficient-coverage snapshot ${between}`
        : `${usd(prev.liquidity)} → ${usd(curr.liquidity)} (${disc.movePct >= 0 ? "+" : ""}${disc.movePct.toFixed(0)}%) ${between}`;
    const indexNote = curr.score !== prev.score
      ? ` The index move ${prev.score} → ${curr.score} is held with it.`
      : "";
    const runNote = episode
      ? ` ${episode.candidateRun} candidate snapshot${episode.candidateRun === 1 ? "" : "s"} at the new level so far. ${liquidityRuleText(disc.direction)}`
      : ` ${liquidityRuleText(disc.direction)}`;
    const [title, detail] = cumulative && resolution === "correction"
      ? ["Cumulative liquidity rise confirmed",
        `Reported liquidity rose ${move} and following snapshots held the new level${episode ? ` across ${episode.candidateRun} captures at dense cadence` : ""} meeting the rise rule (at least 12 in-tolerance captures spanning 24h), so the higher level is accepted. It was held unverified, scoring capped at the last stable verified level, until then.${indexNote}`]
      : cumulative && resolution === "glitch"
        ? ["Cumulative liquidity rise reversed, treated as a data glitch",
          `Reported liquidity rose ${move} then bounced back to the prior level before the new level was confirmed. No collapse alert fired.${indexNote}`]
        : cumulative && resolution === "oscillation"
          ? ["Liquidity oscillating, cumulative rise unverified",
            `Reported liquidity rose ${move} and recent snapshots already flip-flopped between levels. Held as unverified until at least 12 in-tolerance captures spanning 24h at dense cadence hold the new level with no return to the prior level; scoring and display use the last stable verified level meanwhile. No collapse alert fired.${runNote}${indexNote}`]
          : cumulative
            ? ["Cumulative liquidity rise unverified",
              `Reported liquidity rose ${move}. Held as unverified, scoring capped at the last stable verified level, until at least 12 in-tolerance captures spanning 24h at dense cadence accept the new level; a gradual scope flip must not improve the score step by step.${runNote}${indexNote}`]
            : resolution === "correction"
              ? ["Liquidity level shift confirmed, treated as a data correction",
                `Reported liquidity moved ${move} and following snapshots held the new level${episode ? ` across ${episode.candidateRun} captures at dense cadence` : ""}. The earlier figure looks like inflated aggregation, not an exit, so no collapse alert fired.${indexNote}`]
              : resolution === "glitch"
                ? ["Liquidity move reversed, treated as a data glitch",
                  `Reported liquidity moved ${move} then bounced back to the prior level before the new level was confirmed. No collapse alert fired.${indexNote}`]
                : resolution === "oscillation"
                  ? ["Liquidity oscillating, new level unverified",
                    `Reported liquidity moved ${move} and recent snapshots already flip-flopped between levels. Held as unverified until the applicable rule is met with no return to the prior level. ${liquidityRuleText(disc.direction)} scoring and display use the last stable verified level meanwhile. No collapse alert fired.${runNote}${indexNote}`]
                  : ["Liquidity move unverified",
                    `Reported liquidity moved ${move} Held as unverified, no collapse alert until following snapshots confirm the new level; this may be a data correction.${runNote}${indexNote}`];
    events.push({
      ...base, kind: "unverified", severity: "info", title, detail,
      evidence: [
        { label: "Liquidity", before: usd(prev.liquidity), after: usd(curr.liquidity) },
        ...(cumulative
          ? [{ label: "Liquidity (cumulative)", before: usd(cumulative.anchorLiquidity), after: usd(curr.liquidity) }]
          : []),
        { label: "Risk index", before: String(prev.score), after: String(curr.score) },
      ],
    });
  }

  const bandFires = prefs.bandChange && prev.band !== curr.band
    && (!prefs.bandWorsensOnly || worse);
  if (!held && bandFires) {
    events.push({
      ...base, kind: "band", severity: worse ? "alert" : "info",
      title: `Risk band ${BAND_LABEL[prev.band]} → ${BAND_LABEL[curr.band]}`,
      detail: `Index ${prev.score} → ${curr.score} ${between}.`,
      evidence: [
        { label: "Risk band", before: BAND_LABEL[prev.band], after: BAND_LABEL[curr.band] },
        { label: "Risk index", before: String(prev.score), after: String(curr.score) },
      ],
    });
  }
  // The index check is independent of the band check: simultaneous
  // conditions become reasons of one grouped alert (Alerts kit), so a
  // band + index + liquidity move reads as one event, three reasons.
  if (!held && prefs.scoreMove > 0
    && Math.abs(curr.score - prev.score) >= prefs.scoreMove
    && (!prefs.scoreRiseOnly || worse)) {
    events.push({
      ...base, kind: "score", severity: worse ? "warn" : "info",
      title: `Risk index ${prev.score} → ${curr.score}`,
      detail: `${worse ? "Up" : "Down"} ${Math.abs(curr.score - prev.score)} points ${between}.`,
      evidence: [
        { label: "Risk index", before: String(prev.score), after: String(curr.score) },
        { label: "Risk band", before: BAND_LABEL[prev.band], after: BAND_LABEL[curr.band] },
      ],
    });
  }

  if (!held && prefs.liquidityDropPct > 0 && prev.liquidity > 0 && curr.liquidity < prev.liquidity) {
    const dropPct = ((prev.liquidity - curr.liquidity) / prev.liquidity) * 100;
    if (dropPct + 1e-9 >= prefs.liquidityDropPct) {
      events.push({
        ...base, kind: "liquidity", severity: dropPct >= 60 ? "alert" : "warn",
        title: `Liquidity down ${dropPct.toFixed(0)}%`,
        detail: `${usd(prev.liquidity)} → ${usd(curr.liquidity)} ${between}.`
          + (disc && resolution === "confirmed"
            ? " Held unverified first, then confirmed: liquidity stayed at the new level as market cap fell."
            : ""),
        evidence: [
          { label: "Liquidity", before: usd(prev.liquidity), after: usd(curr.liquidity) },
          { label: "Drop", before: "-", after: `${dropPct.toFixed(1)}% (threshold ${prefs.liquidityDropPct}%)` },
        ],
      });
    }
  }

  const feeRose = prev.effectiveFeeBps != null && curr.effectiveFeeBps != null
    && curr.effectiveFeeBps > prev.effectiveFeeBps;
  if (prefs.feeChange && prev.effectiveFeeBps !== curr.effectiveFeeBps
    && (!prefs.feeRiseOnly || feeRose)) {
    // A fee becoming known is information, not a rise; a fee going unknown
    // is the worrying direction.
    const severity = curr.effectiveFeeBps == null
      ? "warn"
      : prev.effectiveFeeBps != null && curr.effectiveFeeBps > prev.effectiveFeeBps
        ? "warn"
        : "info";
    events.push({
      ...base, kind: "fee", severity,
      title: `Effective fee ${feeText(prev.effectiveFeeBps)} → ${feeText(curr.effectiveFeeBps)}`,
      detail: `Hookit-reported effective fee (hook tax, or the Evolve fee where it applies, not total trade cost) changed ${between}.`,
      evidence: [{
        label: "Effective fee",
        before: feeText(prev.effectiveFeeBps), after: feeText(curr.effectiveFeeBps),
      }],
    });
  }

  if (prefs.hookChange) {
    const changes = hookChanges(prev, curr);
    if (changes.length) {
      events.push({
        ...base, kind: "hooks", severity: "warn",
        title: "Hook settings changed",
        detail: changes.join("; ") + ".",
        evidence: hookChangeRows(prev, curr),
      });
    }
  }

  if (prefs.coverageChange !== false
    && prev.coverage !== "insufficient" && curr.coverage === "insufficient") {
    events.push({
      ...base, kind: "coverage", severity: "warn",
      title: "Assessment data went missing",
      detail: "Critical fields stopped being reported; the index is floored until evidence returns.",
      evidence: [{ label: "Coverage", before: prev.coverage, after: curr.coverage }],
    });
  }
  return events;
}

export interface ComparisonCounts {
  matched: number; // present in both buckets, so actually compared
  newInLatest: number; // only in the latest bucket
  missingFromLatest: number; // only in the previous bucket
  feeUnknown: number; // matched, but fee unknown in one bucket (fee not comparable)
  feeComparable: number; // matched with a known fee in both buckets
  hookComparable: number; // matched; hook settings compare over all matched
}

/** How much of two hourly buckets could actually be compared. A "no
 *  changes" claim is only honest over `matched`, never over the whole
 *  board, so the monitor reports these counts beside the result. */
export function comparisonCounts(
  prev: SnapshotPoint[], curr: SnapshotPoint[],
): ComparisonCounts {
  const prevBy = new Map(prev.map((p) => [p.address, p]));
  const currBy = new Map(curr.map((p) => [p.address, p]));
  let matched = 0, feeUnknown = 0;
  for (const [address, c] of currBy) {
    const p = prevBy.get(address);
    if (!p) continue;
    matched++;
    if (p.effectiveFeeBps == null || c.effectiveFeeBps == null) feeUnknown++;
  }
  return {
    matched,
    newInLatest: currBy.size - matched,
    missingFromLatest: prevBy.size - matched,
    feeUnknown,
    feeComparable: matched - feeUnknown,
    hookComparable: matched,
  };
}

/* ------------------------------------------------ timeline verification */

/** Why a snapshot point is excluded from timeline charting and from
 *  report index/liquidity ranges. The raw point is never deleted: it
 *  stays in the timeline payload and in the report as labelled
 *  evidence, beside the info event that explains it. */
export type UnverifiedReason =
  | "reversed-glitch" // move bounced back to the prior level; this point never happened
  | "superseded-by-correction" // new level confirmed; this older level was wrong
  | "oscillation-unverified" // flip-flopping window; new level needs 3 dense in-tolerance snapshots
  | "awaiting-confirmation"; // discontinuity not yet confirmed at dense cadence

export const UNVERIFIED_REASON_LABEL: Record<UnverifiedReason, string> = {
  "reversed-glitch": "liquidity move reversed back to the prior level, treated as a data glitch",
  "superseded-by-correction": "superseded by a confirmed level shift, treated as a data correction",
  "oscillation-unverified": "liquidity oscillating between levels (reported scope may be flipping), new level not confirmed; scoring caps at the last stable level until the applicable rule is met (a rise needs at least 12 in-tolerance captures spanning 24h at dense cadence; a drop needs 3 in-tolerance captures, dense over 90 minutes or spanning 6 hours)",
  "awaiting-confirmation": "liquidity move not yet confirmed (a rise needs at least 12 in-tolerance captures spanning 24h at dense cadence; a drop needs 3 in-tolerance captures, dense over 90 minutes or spanning 6 hours); scoring caps at the last stable level meanwhile",
};

export interface ClassifiedTimelinePoint {
  point: SnapshotPoint;
  verification: "verified" | "unverified";
  unverifiedReason: UnverifiedReason | null;
}

const REASON_RANK: Record<UnverifiedReason, number> = {
  "awaiting-confirmation": 1,
  "superseded-by-correction": 2,
  "oscillation-unverified": 3,
  "reversed-glitch": 4,
};

// Ordered observations of one launch, however sparse. Episode
// membership uses this, not a maximum gap: sparse scheduled refresh
// aliasing a flip-flopping series must not drop the episode (and
// with it the unstable flag) just because captures are hours apart.
// Only acceptance (below) demands dense cadence.
function orderedAfter(a: SnapshotPoint, b: SnapshotPoint): boolean {
  return a.address === b.address && b.hourBucket > a.hourBucket
    && b.capturedAt > a.capturedAt;
}

/* Drop acceptance of a candidate level: 3 in-tolerance captures at
 * dense cadence (rises use the stricter 12-over-24h bar below).
 * Bucket gaps of at most 2 (one missed hourly
 * refresh) and captured gaps of at most 2.5h keep the sampling
 * dense enough that a return to the prior level would be seen;
 * a span of at least 90 minutes stops three rapid manual refreshes
 * from confirming a level. Sparse prints never accept, however
 * many accumulate: they may be aliasing a flip-flopping series. */
const ACCEPT_RUN = 3;
const ACCEPT_MAX_BUCKET_GAP = 2;
const ACCEPT_MAX_GAP_SEC = 2.5 * 3600;
const ACCEPT_MIN_SPAN_SEC = 90 * 60;

/* Rise acceptance (2026-12-27 reconciliation): Hookit liquidity
 * scope flips between main-pool (~$250-350k for HKT) and an
 * inflated aggregate (~$1.3-2.0M) and the inflated scope can
 * persist for hours, so dense inflated prints were confirming
 * each other and improving HKT 13 -> 7. A rise therefore never
 * accepts on a dense triple: it needs 24h of sustained dense
 * coverage at the new level with no return to the prior level
 * (or market corroboration). Until then scoring caps at the
 * last stable verified level. Drops keep the dense-triple bar:
 * accepting a lower level is conservative. */
const RISE_ACCEPT_SPAN_SEC = 24 * 3600;
const RISE_ACCEPT_MIN_POINTS = 12;

function hasSustainedAcceptance(
  points: SnapshotPoint[], start: number, end: number,
): boolean {
  // Any maximal dense segment of the candidate run can accept: a
  // sparse gap before a full 24h of dense in-tolerance coverage
  // does not poison that coverage (the run is contiguous at the
  // new level either way, with no return to the prior level).
  let segmentStart = start;
  for (let k = start; k <= end; k++) {
    const a = points[k];
    const b = points[k + 1];
    const denseNext = k < end && a != null && b != null
      && b.hourBucket - a.hourBucket >= 1
      && b.hourBucket - a.hourBucket <= ACCEPT_MAX_BUCKET_GAP
      && b.capturedAt - a.capturedAt > 0
      && b.capturedAt - a.capturedAt <= ACCEPT_MAX_GAP_SEC;
    if (denseNext) continue;
    const first = points[segmentStart];
    if (first && a
        && k - segmentStart + 1 >= RISE_ACCEPT_MIN_POINTS
        && a.capturedAt - first.capturedAt >= RISE_ACCEPT_SPAN_SEC) {
      return true;
    }
    segmentStart = k + 1;
  }
  return false;
}

/* Drop acceptance at sparse cadence: accepting a LOWER level is
 * conservative (scoring already caps at it while unverified), and
 * live HOOKIT showed the failure mode of dense-only acceptance:
 * $2.37M, then $303k/$306k/$308k over 12.7h at sparse cadence stayed
 * "awaiting-confirmation" while the inflated first point stayed
 * verified and anchored the timeline range. Three in-tolerance
 * candidate snapshots spanning at least 6h accept a drop as a
 * correction. Rises keep the strict 24h dense bar above: accepting
 * a higher level is the direction that can flatter a score. */
const DROP_ACCEPT_MIN_SPAN_SEC = 6 * 3600;
function hasSustainedDropAcceptance(
  points: SnapshotPoint[], start: number, end: number,
): boolean {
  if (end - start + 1 < ACCEPT_RUN) return false;
  const first = points[start]; const last = points[end];
  return Boolean(first && last
    && last.capturedAt - first.capturedAt >= DROP_ACCEPT_MIN_SPAN_SEC);
}

function hasDenseAcceptance(
  points: SnapshotPoint[], start: number, end: number,
): boolean {
  for (let s = start; s + ACCEPT_RUN - 1 <= end; s++) {
    const a = points[s];
    const b = points[s + 1];
    const c = points[s + 2];
    if (!a || !b || !c) continue;
    const dense = (x: SnapshotPoint, y: SnapshotPoint) =>
      y.hourBucket - x.hourBucket >= 1
      && y.hourBucket - x.hourBucket <= ACCEPT_MAX_BUCKET_GAP
      && y.capturedAt - x.capturedAt > 0
      && y.capturedAt - x.capturedAt <= ACCEPT_MAX_GAP_SEC;
    if (dense(a, b) && dense(b, c)
        && c.capturedAt - a.capturedAt >= ACCEPT_MIN_SPAN_SEC) {
      return true;
    }
  }
  return false;
}

/* Level tolerances. A prior level is a contiguous run within
 * 0.67–1.5x of its last point. A candidate new level must hold
 * within 0.7–1.43x of its first point (and step-to-step), so
 * $1.25M → $958.7k is one candidate level but a return toward
 * ~$300k is not. */
function withinLevel(value: number, anchor: number, lo: number, hi: number): boolean {
  return anchor > 0 && value > 0 && value / anchor >= lo && value / anchor <= hi;
}

interface DiscontinuityEpisode extends EpisodeInfo {
  start: number; // index of first candidate point (transition start-1 → start)
  priorStart: number; // first index of the contiguous prior-level run
  priorEnd: number; // last prior-level point (the anchor judged against)
  candidateEnd: number; // last index of the candidate-level run
  direction: "drop" | "rise";
  resolution: Exclude<DiscontinuityResolution, "suppress">;
  rebound: number | null; // index of the return-to-prior point, for glitches
}

/**
 * Cumulative rise crossing at points[i]: curr reaches 1.5x of an
 * anchor level within the last 48h while prev was still under it,
 * every step from anchor to curr under 1.5x (a bigger step is a
 * pairwise episode of its own) and over 0.5x (a halving breaks the
 * ramp; anchoring across a collapse would misread a recovery).
 * The anchor may itself be an unverified candidate point: a ramp
 * that keeps rising past a candidate run's tolerance must chain
 * into a new episode, or the cap would jump to the inflated level.
 * The most recent qualifying anchor wins, so the ramp narrated is
 * the shortest one that crosses. An insufficient intermediate
 * with a real liquidity value does not break the ramp.
 */
function cumulativeRise(
  points: SnapshotPoint[], i: number,
): CumulativeRise | null {
  const prev = points[i - 1];
  const curr = points[i];
  if (!prev || !curr || curr.liquidity <= prev.liquidity) return null;
  // The crossing point itself must be sufficient-coverage (an
  // insufficient print is already floored and bridge-judged), but
  // an insufficient intermediate with a real liquidity value no
  // longer breaks the ramp: that was a one-print laundering path.
  if (curr.coverage === "insufficient") return null;
  for (let j = i - 2; j >= 0; j--) {
    const anchor = points[j];
    if (!anchor || anchor.coverage === "insufficient"
        || anchor.liquidity < DISC_MIN_PREV_LIQUIDITY
        || curr.capturedAt - anchor.capturedAt > CUMULATIVE_RISE_WINDOW_SEC
        || curr.liquidity < anchor.liquidity * DISC_RISE_RATIO
        || prev.liquidity >= anchor.liquidity * DISC_RISE_RATIO
        || curr.liquidity - anchor.liquidity < DISC_MIN_MOVE_USD) {
      continue;
    }
    let intact = true;
    for (let k = j + 1; k <= i; k++) {
      const a = points[k - 1];
      const b = points[k];
      if (!a || !b || !orderedAfter(a, b)
          || a.liquidity <= 0 || b.liquidity <= 0) {
        intact = false;
        break;
      }
      const step = b.liquidity / a.liquidity;
      if (step >= DISC_RISE_RATIO || step <= DISC_DROP_RATIO) {
        intact = false;
        break;
      }
    }
    if (intact) {
      return {
        anchorLiquidity: anchor.liquidity,
        ratio: curr.liquidity / anchor.liquidity,
      };
    }
  }
  return null;
}

/**
 * Analyse every liquidity-discontinuity episode in an ordered series.
 * Acceptance is direction-aware (liquidityRuleText: drop 3 captures,
 * rise 12 captures over 24h dense), so a stable run is never
 * superseded by a shorter or sparser conflicting run. Episode
 * membership itself has no maximum gap: candidate prints hours
 * apart still belong to the episode and stay unverified, and a
 * discontinuity first seen after a long gap is still an episode.
 * A candidate run that returns to the prior level before dense
 * acceptance is a glitch, however many sparse prints preceded the
 * return; a run that holds while market cap moves with it is a
 * confirmed collapse/surge.
 */
function analyzeEpisodes(points: SnapshotPoint[]): DiscontinuityEpisode[] {
  const episodes: DiscontinuityEpisode[] = [];
  let i = 1;
  while (i < points.length) {
    const prev = points[i - 1];
    const curr = points[i];
    if (!prev || !curr || !orderedAfter(prev, curr)) {
      i++;
      continue;
    }
    const pairwise = liquidityDiscontinuity(prev, curr);
    const cumulative = pairwise ? null : cumulativeRise(points, i);
    // Insufficient-coverage bridge (2026-12-27 staging audit): one
    // insufficient print used to launder an inflated level into a
    // verified anchor — 300k sufficient, 2M insufficient (score
    // floored), 2M sufficient read as verified depth with no
    // episode at all, and a drop across the same bridge fired no
    // collapse alert. Judge the point against the last sufficient
    // anchor instead. Missing liquidity encodes as 0 and is
    // rejected by the discontinuity floors, so absent evidence
    // still cannot invent a move.
    let bridge: {
      anchor: number;
      disc: LiquidityDiscontinuity & { anchorLiquidity: number };
    } | null = null;
    let start = i;
    if (!pairwise && !cumulative
        && (prev.coverage === "insufficient"
          || curr.coverage === "insufficient")) {
      let anchor = -1;
      for (let j = i - 1; j >= 0; j--) {
        if (points[j]?.coverage !== "insufficient") { anchor = j; break; }
      }
      const anchorPoint = anchor >= 0 ? points[anchor] : undefined;
      const bridged = anchorPoint
        ? discontinuity(anchorPoint, curr, true)
        : null;
      if (anchorPoint && bridged) {
        bridge = {
          anchor,
          disc: { ...bridged, anchorLiquidity: anchorPoint.liquidity },
        };
        // The episode starts at the first bridge point that already
        // sits at the new level, not at the sufficient print after it.
        for (let k = anchor + 1; k <= i; k++) {
          const point = points[k];
          if (point && discontinuity(anchorPoint, point, true)) {
            start = k;
            break;
          }
        }
      }
    }
    if (!pairwise && !cumulative && !bridge) {
      i++;
      continue;
    }
    const disc: LiquidityDiscontinuity = pairwise ?? bridge?.disc ?? {
      direction: "rise", ratio: cumulative!.ratio,
      movePct: (cumulative!.ratio - 1) * 100,
    };
    const priorEnd = bridge ? bridge.anchor : i - 1;
    const priorPoint = points[priorEnd] ?? prev;
    const startPoint = points[start] ?? curr;
    // Prior-level run ending at the anchor.
    let priorStart = priorEnd;
    while (priorStart > 0) {
      const older = points[priorStart - 1];
      const newer = points[priorStart];
      if (!older || !newer || !orderedAfter(older, newer)
          || older.coverage === "insufficient"
          || !withinLevel(older.liquidity, priorPoint.liquidity, 0.67, 1.5)) break;
      priorStart--;
    }
    // Candidate-level run starting at the first candidate point,
    // across gaps of any size. An insufficient print with a real
    // liquidity value at the candidate level belongs to the run;
    // one with missing liquidity (0) fails the tolerance check.
    let candidateEnd = start;
    while (candidateEnd + 1 < points.length) {
      const last = points[candidateEnd];
      const next = points[candidateEnd + 1];
      if (!last || !next || !orderedAfter(last, next)
          || !withinLevel(next.liquidity, startPoint.liquidity, 0.7, 1.43)
          || !withinLevel(next.liquidity, last.liquidity, 0.7, 1.43)) break;
      candidateEnd++;
    }
    const candidateRun = candidateEnd - start + 1;
    const accepted = disc.direction === "rise"
      ? hasSustainedAcceptance(points, start, candidateEnd)
      : hasDenseAcceptance(points, start, candidateEnd)
        || hasSustainedDropAcceptance(points, start, candidateEnd);
    // Oscillation: an earlier discontinuity in the recent window
    // (previous 8 transitions, within 48h of this episode).
    let oscillation = false;
    for (let k = i - 1; k >= Math.max(1, i - 8); k--) {
      const a = points[k - 1];
      const b = points[k];
      if (!a || !b || !orderedAfter(a, b)) break;
      if (curr.capturedAt - b.capturedAt > 48 * 3600) break;
      if (liquidityDiscontinuity(a, b)) { oscillation = true; break; }
    }
    // A cumulative rise that already reversed once in the window
    // is flip-flopping too; its crossing step is not a pairwise
    // discontinuity, so the scan above cannot see it. A still-open
    // prior episode chaining upward is not oscillation.
    if (!oscillation) {
      oscillation = episodes.some((ep) => ep.resolution === "glitch"
        && ep.start >= i - 8
        && curr.capturedAt - (points[ep.start]?.capturedAt ?? 0) <= 48 * 3600);
    }
    const required = disc.direction === "rise" ? RISE_ACCEPT_MIN_POINTS : ACCEPT_RUN;
    // Return to the prior level after the candidate run, skipping
    // insufficient prints with missing liquidity: they neither
    // confirm the candidate level nor break the return.
    let rebound: number | null = null;
    const lastCandidate = points[candidateEnd];
    for (let j = candidateEnd + 1; j < points.length; j++) {
      const after = points[j];
      if (!after || !lastCandidate || !orderedAfter(lastCandidate, after)) break;
      if (after.coverage === "insufficient" && after.liquidity <= 0) continue;
      if (withinLevel(after.liquidity, priorPoint.liquidity, 0.7, 1.43)) {
        rebound = j;
      }
      break;
    }
    // Market corroboration on a following candidate snapshot: the
    // level held and market cap fell with it, a real collapse.
    // Rises get no such shortcut (2026-12-27 audit): an FDV pump
    // does not corroborate liquidity scope, and two inflated
    // prints during a pump confirmed each other. A rise confirms
    // only via sustained dense acceptance above.
    let marketConfirmed = false;
    for (let k = start + 1; k <= candidateEnd; k++) {
      const p = points[k];
      if (!p) continue;
      // Missing market cap encodes as 0: absent evidence must not
      // corroborate a collapse.
      if (disc.direction === "drop" && p.coverage !== "insufficient"
          && p.marketCap > 0 && priorPoint.marketCap > 0
          && p.marketCap <= priorPoint.marketCap * 0.6) {
        marketConfirmed = true;
      }
    }
    const resolution: DiscontinuityEpisode["resolution"] =
      marketConfirmed && candidateRun >= 2 && (accepted || rebound == null)
        ? "confirmed"
        : accepted
          ? "correction"
          : rebound != null
            ? "glitch"
            : oscillation
              ? "oscillation"
              : "unverified";
    episodes.push({
      start, priorStart, priorEnd, candidateEnd,
      direction: disc.direction, resolution, rebound,
      candidateRun, required, oscillation,
      ...(cumulative ? { cumulative } : {}),
      ...(bridge ? { discontinuity: bridge.disc } : {}),
    });
    // Skip the candidate run's internal transitions. A glitch's
    // rebound leg is part of the episode; any other following
    // transition is judged on its own (it may start a new episode).
    i = resolution === "glitch" && rebound != null
      ? rebound + 1
      : candidateEnd + 1;
  }
  return episodes;
}

/**
 * Classify every point of an ordered series (oldest first) as verified
 * or as an unverified liquidity-discontinuity point, using the same
 * episode analysis as seriesEvents so chart, report and alerts agree:
 * - glitch: the candidate points are unverified (HOOKIT 2026-12-25:
 *   $294.5k → $1.54M → back; the $1.54M / index-2 point is excluded,
 *   the points either side stay verified);
 * - oscillation/unverified: the candidate points stay unverified
 *   until the confirmation threshold is met, and the prior stable
 *   run stays verified, never the reverse (HOOKIT 2026-12-25:
 *   $290–303k stable, then $1.25M/$958.7k unverified);
 * - correction (level confirmed, market stable): the superseded
 *   older level is unverified, the whole contiguous run at that
 *   level (HOOKIT 2026-12-24: the $1.71M / index-4 point, not the
 *   $296k level that held). An accepted cumulative rise is the
 *   exception: the ramp was genuine growth, so prior points keep
 *   their classification and only the candidate level is verified;
 * - confirmed (level held and the market moved with it): a real
 *   collapse/surge, every point stays verified and charted.
 * Gaps break judgement exactly as they break event derivation.
 */
/** Exit point of an unresolved rise episode that decayed to an
 *  intermediate level still far above the prior stable level
 *  (live HKT 2026-12-27: $2.02M unverified → $1.32M fired a false
 *  "Liquidity down 35%" alert and charted as verified). That point
 *  is still unverified scope, and its transition is held. A return
 *  to the prior level (glitch rebound) or a fall to/below it (a
 *  real collapse leg, judged on its own) is not an exit point. */
function riseExitIndex(
  points: SnapshotPoint[], ep: DiscontinuityEpisode,
): number | null {
  if (ep.direction !== "rise"
      || (ep.resolution !== "oscillation" && ep.resolution !== "unverified")) {
    return null;
  }
  const exit = ep.candidateEnd + 1;
  const point = points[exit];
  const prior = points[ep.priorEnd];
  if (!point || !prior) return null;
  return point.liquidity > prior.liquidity * 1.43 ? exit : null;
}

export function classifyTimelinePoints(
  points: SnapshotPoint[],
): ClassifiedTimelinePoint[] {
  const reasons = new Map<number, UnverifiedReason>();
  const mark = (index: number, reason: UnverifiedReason) => {
    const existing = reasons.get(index);
    if (!existing || REASON_RANK[reason] > REASON_RANK[existing]) {
      reasons.set(index, reason);
    }
  };
  for (const ep of analyzeEpisodes(points)) {
    if (ep.resolution === "correction" && !ep.cumulative) {
      for (let j = ep.priorStart; j < ep.start; j++) {
        mark(j, "superseded-by-correction");
      }
    } else if (ep.resolution !== "correction"
        && ep.resolution !== "confirmed") {
      const reason: UnverifiedReason = ep.resolution === "glitch"
        ? "reversed-glitch"
        : ep.resolution === "oscillation"
          ? "oscillation-unverified"
          : "awaiting-confirmation";
      for (let j = ep.start; j <= ep.candidateEnd; j++) mark(j, reason);
      const exit = riseExitIndex(points, ep);
      if (exit != null) mark(exit, reason);
    }
    // "confirmed": real move, both levels verified, mark nothing.
  }
  return points.map((point, idx) => {
    const reason = reasons.get(idx) ?? null;
    return {
      point,
      verification: reason ? "unverified" as const : "verified" as const,
      unverifiedReason: reason,
    };
  });
}


/* ------------------------------------------------ liquidity basis
 * Authoritative, backend-computed description of which liquidity
 * figure is scored/displayed and what would verify a new level.
 * Every surface renders ruleText from here (via the API payload)
 * instead of restating the rule, so detail, timeline, alerts,
 * methodology and reports cannot drift apart (2026-12-28 audit:
 * detail said "3 captures" for a rise that needs 12 over 24h).
 * Economics/scoring are unchanged; this only names the rule that
 * analyzeEpisodes already enforces. */
export const LIQUIDITY_RULE_VERSION = "liquidity-basis-v1";
export type LiquidityDirection = "rise" | "drop";

export function liquidityRuleText(direction: LiquidityDirection | null): string {
  const rise = "A higher level is accepted only after at least 12 in-tolerance captures spanning 24h at dense cadence (no capture gap over 2.5h and no return to the prior level); both the count and the duration must be met.";
  const drop = "A lower level is accepted after 3 in-tolerance captures at dense cadence spanning at least 90 minutes, or 3 in-tolerance captures spanning at least 6 hours.";
  return direction === "rise" ? rise : direction === "drop" ? drop : `${rise} ${drop}`;
}

export interface LiquidityBasis {
  ruleVersion: string;
  direction: LiquidityDirection | null;
  verificationState: "verified" | "unverified";
  reason: UnverifiedReason | null;
  /** Figure scoring/display use. */
  effectiveLiquidity: number;
  /** Latest Hookit-reported figure (present input, not verified evidence). */
  reportedLiquidity: number;
  lastStableLiquidity: number | null;
  requiredCount: number;
  requiredDurationSec: number;
  observedCount: number;
  elapsedSec: number;
  /** Which acceptance conditions are still unmet. */
  pending: ("count" | "duration" | "dense-cadence")[];
  candidateFirstCapturedAt: number | null;
  candidateLastCapturedAt: number | null;
  sourceCapturedAt: number | null;
  ruleText: string;
}

function makeBasis(args: Omit<LiquidityBasis, "ruleVersion" | "ruleText">): LiquidityBasis {
  return {
    ...args,
    ruleVersion: LIQUIDITY_RULE_VERSION,
    ruleText: liquidityRuleText(args.direction),
  };
}

export interface LiquidityStability {
  unstable: boolean;
  reportedLiquidity: number; // latest reported figure
  /** Liquidity scoring/display must use: the reported figure when
   *  stable, otherwise the last stable verified level or the
   *  conservative lower recent level, never an unverified higher
   *  figure, so instability cannot improve the score. */
  effectiveLiquidity: number;
  lastStableLiquidity: number | null;
  reason: UnverifiedReason | null;
  candidateRun: number;
  required: number;
  basis: LiquidityBasis;
}

/** Stability of the latest point of a series, for board/detail/
 *  report presentation and for scoring a fresh candidate point
 *  appended to its history. */
export function liquidityStability(points: SnapshotPoint[]): LiquidityStability {
  const latest = points[points.length - 1];
  if (!latest) {
    return {
      unstable: false, reportedLiquidity: 0, effectiveLiquidity: 0,
      lastStableLiquidity: null, reason: null, candidateRun: 0, required: ACCEPT_RUN,
      basis: makeBasis({
        direction: null, verificationState: "verified", reason: null,
        effectiveLiquidity: 0, reportedLiquidity: 0, lastStableLiquidity: null,
        requiredCount: 0, requiredDurationSec: 0, observedCount: 0,
        elapsedSec: 0, pending: [], candidateFirstCapturedAt: null,
        candidateLastCapturedAt: null, sourceCapturedAt: null,
      }),
    };
  }
  const classified = classifyTimelinePoints(points);
  const latestClass = classified[classified.length - 1];
  if (!latestClass || latestClass.verification === "verified") {
    return {
      unstable: false, reportedLiquidity: latest.liquidity,
      effectiveLiquidity: latest.liquidity,
      lastStableLiquidity: latest.liquidity, reason: null,
      candidateRun: 0, required: ACCEPT_RUN,
      basis: makeBasis({
        direction: null, verificationState: "verified", reason: null,
        effectiveLiquidity: latest.liquidity,
        reportedLiquidity: latest.liquidity,
        lastStableLiquidity: latest.liquidity,
        requiredCount: 0, requiredDurationSec: 0, observedCount: 0,
        elapsedSec: 0, pending: [], candidateFirstCapturedAt: null,
        candidateLastCapturedAt: null, sourceCapturedAt: latest.capturedAt,
      }),
    };
  }
  let lastStableLiquidity: number | null = null;
  for (let k = classified.length - 2; k >= 0; k--) {
    const c = classified[k];
    if (c && c.verification === "verified") {
      lastStableLiquidity = c.point.liquidity;
      break;
    }
  }
  const episode = analyzeEpisodes(points)
    .find((ep) => ep.start <= points.length - 1
      && (points.length - 1 <= ep.candidateEnd
        || riseExitIndex(points, ep) === points.length - 1));
  const recent = points.slice(-8)
    .map((p) => p.liquidity)
    .filter((v) => v > 0);
  const conservative = recent.length ? Math.min(...recent) : latest.liquidity;
  const effectiveLiquidity = lastStableLiquidity != null
    ? Math.min(latest.liquidity, lastStableLiquidity)
    : Math.min(latest.liquidity, conservative);
  const direction: LiquidityDirection | null = episode?.direction
    ?? (lastStableLiquidity != null
      ? (latest.liquidity > lastStableLiquidity ? "rise" : "drop")
      : null);
  // Observed evidence against the applicable rule. For a rise both
  // count and duration must hold inside one dense segment, so the
  // best dense segment is the honest observed pair; sparse prints
  // either side of a gap do not add up. For a drop either path
  // counts, so the whole candidate run is observed.
  let observedCount = episode?.candidateRun ?? 1;
  let elapsedSec = 0;
  let candidateFirstCapturedAt: number | null = null;
  let candidateLastCapturedAt: number | null = null;
  if (episode) {
    const first = points[episode.start];
    const last = points[episode.candidateEnd];
    candidateFirstCapturedAt = first?.capturedAt ?? null;
    candidateLastCapturedAt = last?.capturedAt ?? null;
    if (direction === "rise") {
      let segStart = episode.start;
      let best = { count: 1, span: 0 };
      for (let k = episode.start; k <= episode.candidateEnd; k++) {
        const a = points[k]; const b = points[k + 1];
        const denseNext = k < episode.candidateEnd && a != null && b != null
          && b.hourBucket - a.hourBucket >= 1
          && b.hourBucket - a.hourBucket <= ACCEPT_MAX_BUCKET_GAP
          && b.capturedAt - a.capturedAt > 0
          && b.capturedAt - a.capturedAt <= ACCEPT_MAX_GAP_SEC;
        if (denseNext) continue;
        const segFirst = points[segStart];
        if (segFirst && a) {
          const cand = { count: k - segStart + 1, span: a.capturedAt - segFirst.capturedAt };
          if (cand.count > best.count || (cand.count === best.count && cand.span > best.span)) best = cand;
        }
        segStart = k + 1;
      }
      observedCount = best.count;
      elapsedSec = best.span;
    } else if (first && last) {
      elapsedSec = Math.max(0, last.capturedAt - first.capturedAt);
    }
  }
  const requiredCount = direction === "rise" ? RISE_ACCEPT_MIN_POINTS : ACCEPT_RUN;
  const requiredDurationSec = direction === "rise" ? RISE_ACCEPT_SPAN_SEC : ACCEPT_MIN_SPAN_SEC;
  const pending: LiquidityBasis["pending"] = [];
  if (observedCount < requiredCount) pending.push("count");
  if (direction === "rise") {
    if (elapsedSec < RISE_ACCEPT_SPAN_SEC) pending.push("duration");
    if (episode && observedCount < episode.candidateRun) pending.push("dense-cadence");
  } else if (direction === "drop") {
    // Sparse path: 3 captures spanning 6h also accepts, so duration
    // is only pending while neither path's span is reached.
    if (elapsedSec < ACCEPT_MIN_SPAN_SEC) pending.push("duration");
    else if (elapsedSec < DROP_ACCEPT_MIN_SPAN_SEC && episode
        && !hasDenseAcceptance(points, episode.start, episode.candidateEnd)) {
      pending.push("dense-cadence");
    }
  }
  return {
    unstable: true,
    reportedLiquidity: latest.liquidity,
    effectiveLiquidity,
    lastStableLiquidity,
    reason: latestClass.unverifiedReason,
    candidateRun: episode?.candidateRun ?? 1,
    required: episode?.required ?? requiredCount,
    basis: makeBasis({
      direction, verificationState: "unverified",
      reason: latestClass.unverifiedReason,
      effectiveLiquidity, reportedLiquidity: latest.liquidity,
      lastStableLiquidity, requiredCount, requiredDurationSec,
      observedCount, elapsedSec, pending,
      candidateFirstCapturedAt, candidateLastCapturedAt,
      sourceCapturedAt: latest.capturedAt,
    }),
  };
}

/** Events across an ordered snapshot series (oldest first). A
 *  liquidity discontinuity episode is resolved against following
 *  snapshots: its collapse alert and index jump are held until the
 *  new level is confirmed, reversed, or corroborated by the market,
 *  and every episode emits an info event. */
export function seriesEvents(points: SnapshotPoint[], prefs: AlertPrefs): MonitorEvent[] {
  return seriesEventsResolved(points, () => prefs);
}

/** Like seriesEvents, but the prefs in force are resolved per transition
 *  (global history, per-token rule revisions, pause intervals). Returning
 *  null suppresses that transition entirely, paused, deleted or
 *  not-yet-created rules produce no events, and edits never rewrite what
 *  an earlier transition meant. */
export function seriesEventsResolved(
  points: SnapshotPoint[],
  resolve: (at: number) => AlertPrefs | null,
): MonitorEvent[] {
  const episodes = analyzeEpisodes(points);
  const byStart = new Map(episodes.map((ep) => [ep.start, ep]));
  // Internal candidate transitions and glitch rebound legs are held:
  // a step inside an unverified level (or back to the prior level)
  // must not fire a band/index/liquidity alert of its own.
  const heldTransitions = new Set<number>();
  for (const ep of episodes) {
    if (ep.resolution === "glitch" || ep.resolution === "oscillation"
        || ep.resolution === "unverified") {
      for (let k = ep.start + 1; k <= ep.candidateEnd; k++) heldTransitions.add(k);
    }
    if (ep.resolution === "glitch" && ep.rebound != null) {
      heldTransitions.add(ep.rebound);
    }
    // Decayed-but-still-inflated exit leg of an unresolved rise:
    // held so it cannot fire a false collapse/index alert, unless
    // it starts an episode of its own.
    const exit = riseExitIndex(points, ep);
    if (exit != null && !byStart.has(exit)) heldTransitions.add(exit);
  }
  const out: MonitorEvent[] = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    // Sparse refresh (gaps of several hour buckets are the live norm)
    // must not silently drop fee/hook/band/index/liquidity changes or
    // discontinuity-episode events: diffResolved already labels the
    // actual gap ("between snapshots N hours apart"). Episode
    // membership above uses the same orderedAfter rule, so chart,
    // timeline events and alerts agree.
    if (!prev || !curr || !orderedAfter(prev, curr)) continue;
    const prefs = resolve(curr.capturedAt);
    if (!prefs) continue;
    const ep = byStart.get(i);
    if (ep) {
      out.push(...diffResolved(prev, curr, prefs, ep.resolution, ep));
    } else if (heldTransitions.has(i)) {
      out.push(...diffResolved(prev, curr, prefs, "suppress", undefined, true));
    } else {
      out.push(...diffResolved(prev, curr, prefs, "unverified"));
    }
  }
  return out;
}

/** Dry-run a rule against one real snapshot pair. Pure: writes nothing,
 *  sends nothing. `held` means a liquidity discontinuity would hold the
 *  alert as unverified instead of firing it. */
export function evaluateRule(
  prev: SnapshotPoint, curr: SnapshotPoint, config: RuleConfig,
): { matched: MonitorEvent[]; held: boolean } {
  const matched = diffSnapshots(prev, curr, config)
    .filter((e) => e.kind !== "unverified");
  return {
    matched,
    held: liquidityDiscontinuity(prev, curr) != null,
  };
}

/* ------------------------------------------------ share report */

export interface ReportInput {
  name: string;
  ticker: string;
  address: string;
  creator: string;
  score: number;
  band: Band;
  coverage: string;
  unknowns: string[];
  flags: string[];
  marketCap: number;
  /** Liquidity used for the table/score: the last stable verified
   *  level while the reported figure is unstable/unverified. */
  liquidity: number;
  /** Latest Hookit-reported liquidity, when it differs from the
   *  stable level above because it is unverified. */
  reportedLiquidity?: number;
  liquidityUnstable?: boolean;
  liquidityBasis?: LiquidityBasis;
  volume24h: number;
  trades24h: number;
  change24h: number;
  /** Quote asset when known. HKT-quoted change24h is denominated
   *  in HKT, so it is never printed bare beside USD figures. */
  quoteAsset?: string;
  effectiveFeeBps: number | null;
  rail?: string;
  evolve?: boolean;
  dynamicFees?: boolean;
  antiSnipe?: boolean;
  creatorLaunches: number;
  scoringVersion: string;
  snapshotAt: number; // unix seconds
  breakdown: { label: string; points: number; detail: string }[];
  timeline: ReportTimelinePoint[];
  events: { at: number; title: string; detail: string }[];
}

export interface ReportTimelinePoint {
  at: number;
  score: number;
  liquidity: number;
  coverage?: string;
  /** Absent = verified (callers that predate classification). */
  verification?: "verified" | "unverified";
  unverifiedReason?: UnverifiedReason | null;
}

/** Timeline points for the share report, classified so unverified
 *  discontinuity points stay as evidence but never anchor the
 *  index/liquidity range. */
export function reportTimelinePoints(
  points: SnapshotPoint[],
): ReportTimelinePoint[] {
  return classifyTimelinePoints(points).map(({ point, verification, unverifiedReason }) => ({
    at: point.capturedAt, score: point.score, liquidity: point.liquidity,
    coverage: point.coverage, verification, unverifiedReason,
  }));
}

function esc(s: string): string {
  // Creator-controlled text (name, ticker, flags) must not inject Markdown
  // links, images or code spans into a shared report.
  return s
    .replace(/\\/g, "\\\\")
    .replace(/([|[\]`()!*_~])/g, "\\$1")
    // Raw HTML in a shared report: creator text must not become
    // markup when the Markdown is rendered somewhere unsanitized.
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\s+/g, " ")
    .trim();
}

function stamp(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** Frozen, shareable Markdown report built only from stored snapshot data. */
export function buildReport(r: ReportInput): string {
  const lines: string[] = [];
  // Address/creator are interpolated into code spans and link URLs:
  // only a well-formed EVM address may take that path; anything else
  // is escaped as plain text and gets no links (link injection).
  const isAddress = (x: unknown): x is string =>
    typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x);
  const address = isAddress(r.address) ? r.address : null;
  const creator = isAddress(r.creator) ? r.creator : null;
  lines.push(`# InkSentinel report: ${esc(r.name)} ($${esc(r.ticker)})`);
  lines.push("");
  lines.push(`- Contract: \`${address ?? esc(String(r.address ?? ""))}\``);
  if (r.creator) lines.push(`- Creator: \`${creator ?? esc(String(r.creator))}\` (${r.creatorLaunches} Hookit launch${r.creatorLaunches === 1 ? "" : "es"})`);
  lines.push(`- Snapshot: ${stamp(r.snapshotAt)} · scoring v${esc(String(r.scoringVersion ?? ""))}`);
  lines.push(`- Risk index: **${r.score}/100: ${BAND_LABEL[r.band] ?? esc(String(r.band ?? ""))}** (descriptive index, not a probability of loss)`);
  lines.push(`- Assessment coverage: ${esc(String(r.coverage ?? ""))}${r.unknowns.length ? `, not reported: ${r.unknowns.map((u) => esc(String(u))).join(", ")}` : ""}`);
  lines.push("");
  lines.push("## Market (Hookit-reported)");
  lines.push("");
  lines.push(`| FDV | Liquidity | 24h volume | 24h trades | 24h change | Swap fees |`);
  lines.push(`| --- | --- | --- | --- | --- | --- |`);
  const metric = (key: string, text: string) => r.unknowns.includes(key) ? "Unknown" : text;
  const hktQuoted = String(r.quoteAsset ?? "").trim().toUpperCase() === "HKT";
  const changeCell = hktQuoted
    ? "Not quoted (HKT quote)"
    : (r.change24h >= 0 ? "+" : "") + r.change24h.toFixed(1) + "%";
  lines.push(`| ${metric("market cap", usd(r.marketCap))} | ${metric("liquidity", usd(r.liquidity))} | ${metric("24h volume", usd(r.volume24h))} | ${metric("24h trades", r.trades24h.toLocaleString("en-US"))} | ${metric("24h change", changeCell)} | ${feeBreakdown({ rail: r.rail, evolve: r.evolve, effectiveFeeBps: r.effectiveFeeBps, dynamicFees: r.dynamicFees, antiSnipe: r.antiSnipe }).shortText} |`);
  if (hktQuoted) {
    lines.push("");
    lines.push("Quote asset is HKT: the 24h change is denominated in HKT and is not quoted as a USD move beside the dollar figures above.");
  }
  lines.push("");
  if (r.liquidityUnstable) {
    const basis = r.liquidityBasis;
    lines.push(`Liquidity is unstable/unverified: Hookit most recently reported ${usd(r.reportedLiquidity ?? r.liquidity)}, which is not presented as verified fact and does not improve the score. The table, score breakdown and timeline ranges use ${usd(r.liquidity)} (the last stable verified level, or the conservative lower recent level). ${basis ? esc(basis.ruleText) : liquidityRuleText(null)}${basis ? ` Observed so far: ${basis.observedCount} of ${basis.requiredCount} captures over ${(basis.elapsedSec / 3600).toFixed(1)}h; pending: ${basis.pending.map((x) => esc(String(x))).join(", ") || "none"}.` : ""} Unverified points are kept as evidence in the timeline below.`);
    lines.push("");
  }
  lines.push(`FDV is Hookit-reported on a launch/max-supply basis, not circulating market cap. Swap fees: ${feeBreakdown({ rail: r.rail, evolve: r.evolve, effectiveFeeBps: r.effectiveFeeBps, dynamicFees: r.dynamicFees, antiSnipe: r.antiSnipe }).text}. The scoring input is the extra component only.`);
  if (r.flags.length) {
    lines.push("");
    lines.push("## Flags");
    lines.push("");
    for (const f of r.flags) lines.push(`- ${esc(f)}`);
  }
  lines.push("");
  lines.push("## Score breakdown");
  lines.push("");
  lines.push("| Factor | Points | Why |");
  lines.push("| --- | --- | --- |");
  for (const f of r.breakdown) {
    lines.push(`| ${esc(f.label)} | ${f.points > 0 ? "+" : ""}${f.points} | ${esc(f.detail)} |`);
  }
  if (r.timeline.length > 1) {
    // Unverified discontinuity points never anchor the range: a glitch
    // spike or a superseded inflated level would otherwise summarise
    // as a real index/liquidity move. They are listed as evidence.
    const verified = r.timeline.filter((p) => p.verification !== "unverified");
    const unverified = r.timeline.filter((p) => p.verification === "unverified");
    const coverageNote = (p: ReportTimelinePoint) =>
      p.coverage ? ` (${esc(String(p.coverage))} coverage)` : "";
    lines.push("");
    lines.push("## Hourly timeline");
    lines.push("");
    const first = verified[0];
    const last = verified[verified.length - 1];
    if (first && last && verified.length > 1) {
      lines.push(`${verified.length} verified hourly snapshots from ${stamp(first.at)} to ${stamp(last.at)}. Index ${first.score}${coverageNote(first)} → ${last.score}${coverageNote(last)}. Liquidity ${usd(first.liquidity)} → ${usd(last.liquidity)}.`);
    } else if (first) {
      lines.push(`1 verified hourly snapshot at ${stamp(first.at)}. Index ${first.score}${coverageNote(first)}. Liquidity ${usd(first.liquidity)}.`);
    } else {
      lines.push("No verified hourly snapshots in this window, so no index or liquidity range is summarised.");
    }
    if (unverified.length) {
      lines.push("");
      lines.push(`${unverified.length} unverified discontinuity snapshot${unverified.length === 1 ? "" : "s"} excluded from the index/liquidity range above, kept here as evidence:`);
      for (const p of unverified) {
        const reason = p.unverifiedReason
          ? `, ${UNVERIFIED_REASON_LABEL[p.unverifiedReason]}` : "";
        lines.push(`- ${stamp(p.at)}, reported liquidity ${usd(p.liquidity)}, index ${p.score}${coverageNote(p)}, marked unverified${reason}.`);
      }
    }
  }
  if (r.events.length) {
    lines.push("");
    lines.push("## Recent changes");
    lines.push("");
    for (const e of r.events.slice(0, 10)) {
      lines.push(`- ${stamp(e.at)}, **${esc(e.title)}.** ${esc(e.detail)}`);
    }
  }
  lines.push("");
  lines.push("## What remains unknown");
  lines.push("");
  lines.push("- Holder concentration is not included in the score until its data and methodology are validated.");
  lines.push("- Project description and social links are self-reported; linked accounts are not identity-verified.");
  lines.push("- Pending Evolve or DAO setting changes, and the real outcome of a sale, need separate checks.");
  lines.push("");
  if (address) {
    lines.push(`Links: [Hookit](https://www.hookit.fun/token/${address}) · [Ink explorer](https://explorer.inkonchain.com/address/${address})`);
  }
  lines.push("");
  lines.push("---");
  lines.push("InkSentinel: published weights, no paid scores. Scores describe risk signals and are not financial advice.");
  return lines.join("\n") + "\n";
}

/* ------------------------------------------------ search + radar states */

/** Normalize a launch search: trim, drop one leading $ (ticker
 *  convention), lowercase. Exact addresses stay exact (lowercased).
 *  "$MIND", "Mind" and "mind" are the same search (2026-12-28 audit:
 *  MIND resolved by address but not by symbol). */
export function normalizeLaunchSearch(raw: string): string {
  const q = String(raw ?? "").trim().toLowerCase();
  return q.startsWith("$") ? q.slice(1).trim() : q;
}

/** Client-side signal match by symbol ($ optional), name or address.
 *  Duplicate tickers are distinct rows: matching never merges them. */
export function matchesLaunchSearch(
  item: { name?: string; ticker?: string; address?: string },
  rawQuery: string,
): boolean {
  const q = normalizeLaunchSearch(rawQuery);
  if (!q) return true;
  const ticker = normalizeLaunchSearch(item.ticker ?? "");
  return ticker.includes(q)
    || (item.name ?? "").toLowerCase().includes(q)
    || (item.address ?? "").toLowerCase().includes(q);
}

export type RadarViewState =
  | "loading" | "empty" | "filtered-empty" | "stale" | "error" | "ready";

/** Distinct Radar states. Loading must never render as zero/empty;
 *  last-good data under a failed refresh (or a stale indexer) is
 *  "stale", not an error that blanks the page. */
export function radarViewState(args: {
  isPending: boolean; hasData: boolean; error: boolean;
  total: number; filtered: number; filtering: boolean;
  indexerStale: boolean;
}): RadarViewState {
  if (args.isPending && !args.hasData) return "loading";
  if (args.error && !args.hasData) return "error";
  if (args.hasData && args.total === 0) return "empty";
  if (args.hasData && args.filtered === 0 && args.filtering) return "filtered-empty";
  if (args.hasData && (args.error || args.indexerStale)) return "stale";
  return "ready";
}

/* ------------------------------------------------ service health
 * Feed freshness, comparison continuity and alert evaluation are
 * different claims and are derived separately (2026-12-28 audit:
 * two captures 8h apart read "operational" for Monitor/Alerts
 * because only the latest capture's age was judged). A bucket gap
 * is never consecutive evidence, elapsed time is reported beside
 * bucket distance, and a healthy feed never proves alert delivery:
 * alerts need evaluation evidence (self-check or heartbeat). */
export type ServiceKey = "feed" | "ingestion" | "scoring" | "monitor" | "alerts";
export type ServiceState = "operational" | "delayed" | "stale" | "unknown";

export interface ServiceHealth {
  key: ServiceKey;
  state: ServiceState;
  detail: string;
  evidenceAt: number;
  heartbeat: "unknown" | "operational" | "delayed" | "unavailable";
}

export interface DeriveServicesInput {
  nowSec: number;
  buckets: { bucket: number; count: number; capturedAt: number }[];
  comparison: { matched: number; newInLatest: number; missingFromLatest: number; feeUnknown: number; feeComparable?: number; hookComparable?: number };
  scoringVersion?: string | null;
  prevScoringVersion?: string | null;
  /** True only when an isolated alert-evaluation self-check passed. */
  selfCheck?: boolean | null;
  heartbeats?: Partial<Record<ServiceKey, ServiceHealth["heartbeat"]>>;
}

export interface DeriveServicesResult {
  overall: ServiceState;
  services: ServiceHealth[];
  continuity: {
    consecutive: boolean;
    bucketGap: number | null;
    missingBuckets: number;
    elapsedSec: number | null;
    comparedFrom: number;
    comparedTo: number;
  };
}

// Published freshness bands (reaudit 16): operational to 45m,
// delayed to 90m, stale past that. The old 75m/3h constants read
// operational through two missed 30-minute refresh slots while
// the public status already read delayed/stale.
const FRESH_SEC = 45 * 60;
const STALE_SEC = 90 * 60;

function fmtElapsed(sec: number): string {
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  const h = sec / 3600;
  return `${Number.isInteger(h) ? h : h.toFixed(1)}h`;
}

export function deriveServices(input: DeriveServicesInput): DeriveServicesResult {
  const buckets = [...input.buckets].sort((a, b) => a.bucket - b.bucket);
  const latest = buckets[buckets.length - 1];
  const prev = buckets[buckets.length - 2];
  const hb = (key: ServiceKey) => input.heartbeats?.[key] ?? "unknown" as const;
  if (!latest) {
    return {
      overall: "unknown",
      services: (["feed", "ingestion", "scoring", "monitor", "alerts"] as ServiceKey[])
        .map((key) => ({
          key, state: "unknown" as const,
          detail: "No accepted snapshot yet, so this service has no evidence.",
          evidenceAt: 0, heartbeat: hb(key),
        })),
      continuity: {
        consecutive: false, bucketGap: null, missingBuckets: 0,
        elapsedSec: null, comparedFrom: 0, comparedTo: 0,
      },
    };
  }
  const ageSec = input.nowSec - latest.capturedAt;
  // A future-dated capture is corrupt evidence, not fresh.
  const feedState: ServiceState = ageSec < -300 ? "unknown"
    : ageSec <= FRESH_SEC ? "operational"
    : ageSec <= STALE_SEC ? "delayed" : "stale";
  const bucketGap = prev ? latest.bucket - prev.bucket : null;
  const missingBuckets = bucketGap != null ? Math.max(0, bucketGap - 1) : 0;
  const elapsedSec = prev ? latest.capturedAt - prev.capturedAt : null;
  const consecutive = bucketGap === 1 && elapsedSec != null && elapsedSec > 0
    && elapsedSec <= 2.5 * 3600;
  const continuity = {
    consecutive, bucketGap, missingBuckets, elapsedSec,
    comparedFrom: prev?.capturedAt ?? 0, comparedTo: latest.capturedAt,
  };
  const gapNote = !prev
    ? "only one accepted capture exists, so no comparison continuity yet"
    : consecutive
      ? `consecutive captures ${fmtElapsed(elapsedSec!)} apart (adjacent hourly buckets)`
      : `${missingBuckets} hourly bucket${missingBuckets === 1 ? "" : "s"} missing between captures ${elapsedSec != null ? fmtElapsed(elapsedSec) : "?"} apart; the gap is not consecutive evidence`;
  const versionKnown = Boolean(input.scoringVersion);
  const versionChanged = Boolean(input.scoringVersion && input.prevScoringVersion
    && input.scoringVersion !== input.prevScoringVersion);
  const matched = input.comparison.matched;

  const monitorState: ServiceState = feedState === "stale" ? "stale"
    : feedState !== "operational" || !consecutive || matched === 0 || versionChanged
      ? "delayed" : "operational";
  const evaluationEvidence = input.selfCheck === true || hb("alerts") === "operational";
  const alertsState: ServiceState = feedState === "stale" ? "stale"
    : monitorState !== "operational" || !evaluationEvidence
      ? "delayed" : "operational";

  const services: ServiceHealth[] = [
    {
      key: "feed", state: feedState, evidenceAt: latest.capturedAt, heartbeat: hb("feed"),
      detail: `Latest accepted snapshot ${new Date(latest.capturedAt * 1000).toISOString()} (${fmtElapsed(Math.max(0, ageSec))} old).`,
    },
    {
      key: "ingestion", state: feedState, evidenceAt: latest.capturedAt, heartbeat: hb("ingestion"),
      detail: `${latest.count.toLocaleString()} launches in the latest accepted capture; ${gapNote}.`,
    },
    {
      key: "scoring",
      state: !versionKnown ? "unknown" : versionChanged && feedState === "operational" ? "delayed" : feedState,
      evidenceAt: latest.capturedAt, heartbeat: hb("scoring"),
      detail: !versionKnown
        ? "Scoring version not recorded for the latest capture."
        : versionChanged
          ? `Scoring version changed ${input.prevScoringVersion} -> ${input.scoringVersion} between compared captures; index moves across the change are not like-for-like.`
          : `Scoring v${input.scoringVersion} on the latest capture.`,
    },
    {
      key: "monitor", state: monitorState, evidenceAt: latest.capturedAt, heartbeat: hb("monitor"),
      detail: matched === 0 && prev
        ? `No launches matched between the compared captures, so nothing was actually compared; ${gapNote}.`
        : `${matched.toLocaleString()} launches matched between compared captures; ${gapNote}.`,
    },
    {
      key: "alerts", state: alertsState, evidenceAt: latest.capturedAt, heartbeat: hb("alerts"),
      detail: !evaluationEvidence
        ? "No alert-evaluation evidence (self-check or heartbeat) is recorded; a fresh feed alone does not prove alerts were evaluated or delivered."
        : `Alert evaluation evidenced; ${gapNote}; ${matched.toLocaleString()} matched launches compared.`,
    },
  ];
  const overall: ServiceState = feedState === "stale" ? "stale"
    : services.some((s) => s.state !== "operational") ? "delayed" : "operational";
  return { overall, services, continuity };
}
