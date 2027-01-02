// InkSentinel action handlers for the domain deployment.
// Same action names and response shapes as the Muse Space; backed
// by Supabase Postgres/Auth instead of the Space database. Public
// scanner reads are open; every private read/write is scoped to the
// verified Supabase Auth user (RLS is the second wall). Scoring
// weights and the liquidity-oscillation guard are the shared pure
// modules, unchanged.

import {
  HKT_DEPTH_FLAG, SCORING_VERSION, bandFor, isEvmAddress, scorePool,
  type Factor, type PoolInput,
} from "../../shared/scoring";
import {
  DEFAULT_PREFS, HOOK_LABELS, RULE_PRESETS, buildReport,
  classifyTimelinePoints, comparisonCounts, configAt, deriveServices,
  diffSnapshots, evaluateRule, groupEvents, hookChangeRows, hourBucket,
  inGlobalInterval, inPause, liquidityRuleText, liquidityStability,
  normalizeLaunchSearch, reportTimelinePoints, seriesEvents,
  seriesEventsResolved, summarizeRule, usd,
  type AlertPrefs, type LiquidityBasis, type MonitorEvent,
  type PauseInterval, type RuleConfig, type RulePreset,
  type RuleRevision, type SnapshotPoint,
} from "../../shared/monitor";
import { MAX_LOGO_BYTES, isCid, sniffImage, thumbUrl } from "../../shared/logos";
import {
  Db, eq, inList, readCappedBody, readCappedJson,
  type AuthUser, type Env,
} from "./supabase";
import { classifySignal } from "../../shared/radar";
import { heartbeatStatus, liquidityProvenance, publicationIdentity } from "../../shared/provenance";
import { guardedTransition } from "./token-host";
import { tokenUtilityEnabled, PRO_BENEFITS } from "./token-utility";
import { alertOutboxEnabled, idempotencyKey, selectFreshAlertEvents } from "./alert-outbox";
import {
  CURRENT_LAUNCH_RECORD, LAUNCH_RECORD_META_KEY, applyLaunchChange,
  emergencyPauseLaunch, parsePersistedLaunchRecord, publicLaunchConfig,
  rollbackLaunch, type LaunchAdminRecord, type LaunchPatch,
} from "./token-launch-admin";
import { PENDING_LAUNCH_CONFIG } from "../../shared/tokenLaunch";
import { INK_RPC, INK_RPC_SECONDARY } from "../../shared/radar";
import { evaluateProBalance, parseWallet } from "./pro-eligibility";
import {
  WALLET_LINK_TTL_MS, accountIdHash, recoverPersonalSigner, signWalletLink,
  verifyWalletLink, walletLinkMessage,
} from "./wallet-link";
import {
  PRO_FEATURES, applyProOp, compound, isDeleteOp, parseWorkspace,
  type ProOp, type ProWorkspace, type SnapshotObs,
} from "./pro-workspace";
import {
  getAdminDiagnostics as healthAdminDiagnostics,
  getPublicStatus as healthPublicStatus,
  parseRefreshHealth,
} from "./health";
import {
  decideManualRefresh, manualRefreshAudit, newManualRefreshState,
  recordManualAttempt, recordManualDispatch, requireAdminFresh,
  validRepoSlug,
} from "./health-refresh";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Args = Record<string, any>;

export interface Ctx {
  env: Env;
  db: Db;
  user: AuthUser | null;
  sessionInvalid: boolean;
  sessionToken: string | null;
  /** Per-request Pro balance-cache max age override (reaudit
   *  13): mutateProWorkspace sets 5s before reauthorizing. */
  proMaxAgeMs?: number;
}

const TIMELINE_PREFS: AlertPrefs = {
  scoreMove: 8, liquidityDropPct: 25, bandChange: true,
  feeChange: true, hookChange: true, newCreatorLaunch: false,
};

function cleanAddress(raw: unknown): string {
  const address = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!isEvmAddress(address)) {
    throw new Error("Enter a valid EVM contract address (0x + 40 hex characters).");
  }
  return address;
}

// Per-account row caps: private writes were unbounded, so one
// account could grow watches/rules/reads until getAlerts/export
// (selectAll over the user's rows) became a compute/storage DoS on
// the free tier. Caps are generous versus product use; the staged
// RLS migration revokes direct PostgREST writes so they cannot be
// bypassed with the session token + anon key.
const MAX_WATCH_ROWS = 500;
// Total watch rows including unwatched tombstones (reaudit
// 14): the 500 cap counts watched=true only, so unwatching
// frees a slot; this larger bound still stops create/unwatch
// cycles on new addresses growing the table without limit.
const MAX_WATCH_TOTAL_ROWS = 2000;
const MAX_ALERT_RULES = 500;
// Total rows including deleted tombstones: create/delete cycles on
// new addresses must not grow the table (and every loadRules scan)
// without bound, while deleted rules stay reusable below this.
const MAX_ALERT_RULE_ROWS = 2000;
const MAX_ALERT_READS = 10_000;
const MAX_RULE_REVISIONS = 200;

async function countRows(ctx: Ctx, table: string, select: string, query: string): Promise<number> {
  const page = await ctx.db.selectPage<Row>(table, `select=${select}&${query}&limit=1`);
  return page.total;
}

/** Watch capacity (reaudit 14): watched rows count toward
 *  MAX_WATCH_ROWS; creating a brand-new row (watched or
 *  tombstone) also counts toward MAX_WATCH_TOTAL_ROWS.
 *  Re-watching an existing tombstone checks the watched cap
 *  only, since no row is created. */
async function assertWatchCapacity(
  ctx: Ctx, userId: string,
  opts: { addingWatched: boolean; creatingRow: boolean },
): Promise<void> {
  if (opts.addingWatched) {
    const watchedCount = await countRows(
      ctx, "watches", "address",
      `${eq("user_id", userId)}&watched=eq.true`);
    if (watchedCount >= MAX_WATCH_ROWS)
      throw new Error("Watchlist limit reached. Remove a launch first.");
  }
  if (opts.creatingRow) {
    const totalRows = await countRows(
      ctx, "watches", "address", eq("user_id", userId));
    if (totalRows >= MAX_WATCH_TOTAL_ROWS)
      throw new Error("Watchlist limit reached. Remove a launch first.");
  }
}

function requireUser(ctx: Ctx): AuthUser {
  if (!ctx.user) throw new Error("Sign in to use your private watchlist, alerts and reports.");
  return ctx.user;
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ------------------------------------------------------------ row mapping

interface LaunchRow {
  address: string; name: string; ticker: string; description: string;
  twitter: string; website: string; telegram: string;
  quoteAsset: string; rail: string; creator: string;
  launchId: number; launchedAt: number; marketCap: number;
  liquidity: number; reportedLiquidity: number; liquidityUnstable: boolean;
  floorValue: number; priceEth: number; volume24h: number; volume1h: number;
  trades24h: number; change24h: number; change1h: number | null;
  drawdown6h: number | null; hookTaxBps: number | null;
  hooks: Record<string, boolean>; score: number;
  band: "lower" | "caution" | "high" | "extreme";
  breakdown: Factor[]; flags: string[]; creatorLaunches: number;
  fetchedAt: number; factory: string; poolId: string; marketCount: number;
  markets: unknown[]; modules: Record<string, unknown>;
  evolve: boolean; evolveFeeBps: number | null; evolveDao: boolean;
  effectiveFeeBps: number | null; gatedBuy: boolean; velocityFee: boolean;
  coverage: "complete" | "partial" | "insufficient";
  unknowns: string[]; scoringVersion: string; imageCid: string;
}

/** Columns mapLaunch reads; select=* dragged description/markets/
 *  modules blobs through every list query. */
const LAUNCH_COLS = "address,name,ticker,description,twitter,website,telegram,"
  + "quote_asset,rail,creator,launch_id,launched_at,market_cap,liquidity,"
  + "reported_liquidity,liquidity_unstable,floor_value,price_eth,volume24h,"
  + "volume1h,trades24h,change24h,change1h,drawdown6h,hook_tax_bps,hooks,"
  + "score,band,breakdown,flags,creator_launches,fetched_at,factory,pool_id,"
  + "market_count,markets,modules,evolve,evolve_fee_bps,evolve_dao,"
  + "effective_fee_bps,gated_buy,velocity_fee,coverage,unknowns,"
  + "scoring_version,image_cid";
const SNAPSHOT_COLS = "address,hour_bucket,captured_at,name,ticker,creator,"
  + "score,band,market_cap,liquidity,volume24h,trades24h,effective_fee_bps,"
  + "coverage,hooks,evolve,gated_buy,velocity_fee";

function mapLaunch(r: Row): LaunchRow {
  return {
    address: String(r.address), name: String(r.name ?? ""),
    ticker: String(r.ticker ?? ""), description: String(r.description ?? ""),
    twitter: String(r.twitter ?? ""), website: String(r.website ?? ""),
    telegram: String(r.telegram ?? ""),
    quoteAsset: String(r.quote_asset ?? ""), rail: String(r.rail ?? ""),
    creator: String(r.creator ?? ""),
    launchId: num(r.launch_id), launchedAt: num(r.launched_at),
    marketCap: num(r.market_cap), liquidity: num(r.liquidity),
    reportedLiquidity: num(r.reported_liquidity, num(r.liquidity)),
    liquidityUnstable: r.liquidity_unstable === true,
    floorValue: num(r.floor_value), priceEth: num(r.price_eth),
    volume24h: num(r.volume24h), volume1h: num(r.volume1h),
    trades24h: num(r.trades24h), change24h: num(r.change24h),
    change1h: r.change1h == null ? null : num(r.change1h),
    drawdown6h: r.drawdown6h == null ? null : num(r.drawdown6h),
    hookTaxBps: r.hook_tax_bps == null ? null : num(r.hook_tax_bps),
    hooks: (r.hooks ?? {}) as Record<string, boolean>,
    score: num(r.score), band: r.band,
    breakdown: (r.breakdown ?? []) as Factor[],
    flags: (r.flags ?? []) as string[],
    creatorLaunches: num(r.creator_launches),
    fetchedAt: num(r.fetched_at), factory: String(r.factory ?? ""),
    poolId: String(r.pool_id ?? ""), marketCount: num(r.market_count, 1),
    markets: (r.markets ?? []) as unknown[],
    modules: (r.modules ?? {}) as Record<string, unknown>,
    evolve: r.evolve === true,
    evolveFeeBps: r.evolve_fee_bps == null ? null : num(r.evolve_fee_bps),
    evolveDao: r.evolve_dao === true,
    effectiveFeeBps: r.effective_fee_bps == null ? null : num(r.effective_fee_bps),
    gatedBuy: r.gated_buy === true, velocityFee: r.velocity_fee === true,
    coverage: r.coverage, unknowns: (r.unknowns ?? []) as string[],
    scoringVersion: String(r.scoring_version ?? ""),
    imageCid: String(r.image_cid ?? ""),
  };
}

function toPoint(r: Row): SnapshotPoint {
  return {
    address: String(r.address), hourBucket: num(r.hour_bucket),
    capturedAt: num(r.captured_at), name: String(r.name ?? ""),
    ticker: String(r.ticker ?? ""), creator: String(r.creator ?? ""),
    score: num(r.score), band: r.band, marketCap: num(r.market_cap),
    liquidity: num(r.liquidity), volume24h: num(r.volume24h),
    trades24h: num(r.trades24h),
    effectiveFeeBps: r.effective_fee_bps == null ? null : num(r.effective_fee_bps),
    coverage: r.coverage, hooks: (r.hooks ?? {}) as Record<string, boolean>,
    evolve: r.evolve === true, gatedBuy: r.gated_buy === true,
    velocityFee: r.velocity_fee === true,
  };
}

// ------------------------------------------------- liquidity stability overlay
// Refresh already scores unstable launches on the stable level; this
// covers rows stored before the guard / during refresh failures.

interface LaunchOverlay {
  liquidity: number; reportedLiquidity: number; liquidityUnstable: boolean;
  score: number; band: LaunchRow["band"]; flags: string[]; breakdown: Factor[];
  liquidityBasis: LiquidityBasis;
}

/** Basis for a stored row when no episode analysis is available
 *  (no snapshot points, or points no longer show the episode):
 *  direction unknown, so the rule text names both directions
 *  instead of guessing the 3-capture drop rule for a rise. */
function storedBasis(row: LaunchRow): LiquidityBasis {
  const unstable = row.liquidityUnstable;
  return {
    ruleVersion: "liquidity-basis-v1",
    direction: null,
    verificationState: unstable ? "unverified" : "verified",
    reason: null,
    effectiveLiquidity: row.liquidity,
    reportedLiquidity: row.reportedLiquidity > 0 ? row.reportedLiquidity : row.liquidity,
    lastStableLiquidity: unstable ? row.liquidity : row.liquidity,
    requiredCount: 0, requiredDurationSec: 0,
    observedCount: 0, elapsedSec: 0,
    pending: unstable ? ["count", "duration"] : [],
    candidateFirstCapturedAt: null, candidateLastCapturedAt: null,
    sourceCapturedAt: row.fetchedAt || null,
    ruleText: liquidityRuleText(null),
  };
}

function poolFromRow(row: LaunchRow, liquidity: number): PoolInput {
  const known = (field: string) => !row.unknowns.includes(field);
  return {
    name: row.name, ticker: row.ticker, description: row.description,
    twitter: row.twitter, website: row.website, telegram: row.telegram,
    marketCap: known("market cap") ? row.marketCap : null,
    floorValue: row.floorValue, liquidity,
    change24h: known("24h change") ? row.change24h : null,
    drawdown6h: row.drawdown6h, hooks: row.hooks,
    hookTaxBps: row.hookTaxBps, evolve: row.evolve,
    evolveFeeBps: row.evolveFeeBps, evolveDao: row.evolveDao,
    velocityFee: row.velocityFee, gatedBuy: row.gatedBuy,
    quoteAsset: row.quoteAsset, contractAddress: row.address,
    priceEth: row.priceEth,
    volume24h: known("24h volume") ? row.volume24h : null,
    trades24h: known("24h trades") ? row.trades24h : null,
    creator: row.creator,
    launchedAt: known("launch time") ? row.launchedAt : null,
    rail: row.rail, marketCount: row.marketCount,
  };
}

// Stored rows scored before the 2026-12-27 HKT depth-scope label
// carry the vaguer "Exotic pair (HKT)" flag (or none, if the flag
// set predates it). Relabel on read so board, detail and reports
// state the scope before the next refresh rewrites the row. Points
// and score are untouched.
function relabelFlags(row: LaunchRow, flags: string[]): string[] {
  if (row.quoteAsset !== "HKT") return flags;
  const out = flags.filter((f) => f !== "Exotic pair (HKT)");
  return out.includes(HKT_DEPTH_FLAG) ? out : [...out, HKT_DEPTH_FLAG];
}

function overlayLaunch(row: LaunchRow, points: SnapshotPoint[]): LaunchOverlay {
  const base: LaunchOverlay = {
    liquidity: row.liquidity,
    reportedLiquidity: row.reportedLiquidity > 0
      ? row.reportedLiquidity : row.liquidity,
    liquidityUnstable: row.liquidityUnstable,
    score: row.score, band: row.band, flags: relabelFlags(row, row.flags),
    breakdown: row.breakdown,
    liquidityBasis: storedBasis(row),
  };
  if (points.length === 0) return base;
  const stability = liquidityStability(points);
  if (!stability.unstable) return base;
  const reported = stability.reportedLiquidity;
  if (!row.liquidityUnstable
      && Math.abs(base.reportedLiquidity - reported) > Math.max(1, reported * 0.01)) {
    return base;
  }
  const effective = stability.effectiveLiquidity;
  const note = ` Reported liquidity ${usd(reported)} is unstable/unverified`
    + ` (${stability.basis.observedCount} of ${stability.basis.requiredCount} required captures observed over ${(stability.basis.elapsedSec / 3600).toFixed(1)}h; pending: ${stability.basis.pending.join(", ") || "none"}. ${stability.basis.ruleText} Scoring caps at last stable until scope is proven);`
    + ` scored on ${usd(effective)}, the last stable verified / conservative level.`;
  const flags = base.flags.includes("Liquidity unstable (unverified)")
    ? base.flags
    : [...base.flags, "Liquidity unstable (unverified)"];
  const withNote = (factors: Factor[]): Factor[] => factors.map((f) =>
    f.label === "Liquidity depth" && !f.detail.includes("unstable/unverified")
      ? { ...f, detail: f.detail + note }
      : f);
  if (row.liquidity <= effective * 1.001 + 1) {
    return {
      ...base, reportedLiquidity: reported, liquidityUnstable: true,
      flags, breakdown: withNote(base.breakdown),
      liquidityBasis: stability.basis,
    };
  }
  const creatorLaunches = row.creator ? row.creatorLaunches : null;
  const reportedScored = scorePool(poolFromRow(row, reported), creatorLaunches, row.fetchedAt);
  const effectiveScored = scorePool(poolFromRow(row, effective), creatorLaunches, row.fetchedAt);
  const score = Math.max(2, Math.min(98,
    row.score + (effectiveScored.score - reportedScored.score)));
  let breakdown: Factor[];
  if (reportedScored.score === row.score) {
    breakdown = withNote(effectiveScored.factors);
  } else {
    const patched = base.breakdown
      .filter((f) => !["Mismatch floor", "Dead pool floor", "Score range adjustment"].includes(f.label))
      .map((f) => {
        // Stored breakdowns may carry the pre-rename factor label.
        const wanted = f.label === "Market cap / liquidity"
          ? "FDV / liquidity" : f.label;
        const replacement = effectiveScored.factors.find((e) => e.label === wanted);
        return replacement && ["Liquidity depth", "FDV / liquidity", "Market cap / liquidity"].includes(f.label)
          ? replacement
          : f;
      });
    const sum = patched.reduce((s, f) => s + f.points, 0);
    breakdown = withNote(score === sum
      ? patched
      : [...patched, {
          label: "Liquidity verification adjustment",
          points: score - sum,
          detail: "Reconciles the stored index to scoring on the last stable liquidity level instead of the unverified reported figure.",
        }]);
  }
  const liquidityFlags = effectiveScored.flags.filter((f) =>
    f.startsWith("Thin liquidity") || f === "FDV far exceeds liquidity"
    || f === "Market cap far exceeds liquidity");
  return {
    liquidity: effective, reportedLiquidity: reported,
    liquidityUnstable: true, score, band: bandFor(score),
    flags: [...flags, ...liquidityFlags.filter((f) => !flags.includes(f))],
    breakdown,
    liquidityBasis: stability.basis,
  };
}

async function overlaysFor(
  ctx: Ctx, rows: LaunchRow[],
): Promise<Map<string, LaunchOverlay>> {
  const out = new Map<string, LaunchOverlay>();
  if (rows.length === 0) return out;
  const latestBucket = Math.max(...rows.map((r) => hourBucket(r.fetchedAt)));
  // Chunked by address batch (reaudit 8): one selectAll over a
  // creator with >1,020 launches crossed the 50k ceiling and
  // threw. 200 addresses x 49 buckets stays near 9.8k rows.
  const snapRows: Row[] = [];
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200);
    snapRows.push(...await ctx.db.selectAll<Row>(
      "launch_snapshots",
      `select=address,hour_bucket,captured_at,liquidity,score,band,market_cap,volume24h,trades24h,effective_fee_bps,coverage,hooks,evolve,gated_buy,velocity_fee,name,ticker,creator&${inList("address", batch.map((r) => r.address))}`
        + `&hour_bucket=gte.${latestBucket - 48}&order=hour_bucket.asc,address.asc`,
    ));
  }
  const byAddress = new Map<string, SnapshotPoint[]>();
  for (const r of snapRows) {
    const point = toPoint(r);
    const list = byAddress.get(point.address) ?? [];
    list.push(point);
    byAddress.set(point.address, list);
  }
  for (const row of rows) {
    out.set(row.address, overlayLaunch(row, byAddress.get(row.address) ?? []));
  }
  return out;
}

function toLaunch(
  row: LaunchRow, watched: Set<string>, overlay?: LaunchOverlay,
  officialContract?: string | null,
) {
  return {
    address: row.address, name: row.name, ticker: row.ticker,
    quoteAsset: row.quoteAsset, rail: row.rail, creator: row.creator,
    launchedAt: row.launchedAt, marketCap: row.marketCap,
    liquidity: overlay?.liquidity ?? row.liquidity,
    reportedLiquidity: overlay?.reportedLiquidity ?? row.reportedLiquidity,
    liquidityUnstable: overlay?.liquidityUnstable ?? row.liquidityUnstable,
    floorValue: row.floorValue, priceEth: row.priceEth,
    volume24h: row.volume24h, volume1h: row.volume1h,
    trades24h: row.trades24h, change24h: row.change24h,
    change1h: row.change1h, hookTaxBps: row.hookTaxBps,
    effectiveFeeBps: row.effectiveFeeBps, evolve: row.evolve,
    evolveDao: row.evolveDao, gatedBuy: row.gatedBuy,
    velocityFee: row.velocityFee, marketCount: row.marketCount,
    factory: row.factory, poolId: row.poolId, coverage: row.coverage,
    unknowns: row.unknowns, scoringVersion: row.scoringVersion,
    hooks: row.hooks, score: overlay?.score ?? row.score,
    band: overlay?.band ?? row.band,
    flags: overlay?.flags ?? relabelFlags(row, row.flags),
    creatorLaunches: row.creatorLaunches,
    // Own-token disclosure in the row itself (reaudit 16), not
    // only below the results. Exact contract match against the
    // verified launch record; name/ticker never imply it.
    affiliated: !!officialContract
      && row.address.toLowerCase() === officialContract.toLowerCase(),
    watched: watched.has(row.address),
    liquidityBasis: overlay?.liquidityBasis ?? storedBasis(row),
    liquidityProvenance: {
      ...liquidityProvenance({
        reportedLiquidity: overlay?.reportedLiquidity ?? row.reportedLiquidity,
        lastStableLiquidity: overlay?.liquidityUnstable ? (overlay?.liquidity ?? row.liquidity) : null,
        scoringLiquidity: overlay?.liquidity ?? row.liquidity,
        unstable: overlay?.liquidityUnstable ?? row.liquidityUnstable,
      }),
      // Authoritative basis fields ride along so every surface can
      // render the same rule/observed/pending state.
      basis: overlay?.liquidityBasis ?? storedBasis(row),
    },
  };
}

// Inflight dedupe for shared read headers: a page load fires board,
// revision, monitor, radar and alerts together, and each used to
// re-fetch meta/snapshot identity/board stats from Supabase,
// multiplying DB load exactly when launch traffic arrives
// (2026-12-30: scanner data intermittently not loading). Concurrent
// callers share one in-flight promise; nothing is cached past
// settle, so no surface ever serves stale identity from this.
const inflightReads = new Map<string, Promise<unknown>>();
function dedupeRead<T>(ctx: Ctx, name: string, run: () => Promise<T>): Promise<T> {
  const key = `${ctx.env.SUPABASE_URL ?? ""}:${name}`;
  const hit = inflightReads.get(key);
  if (hit) return hit as Promise<T>;
  const value = run().finally(() => {
    if (inflightReads.get(key) === value) inflightReads.delete(key);
  });
  inflightReads.set(key, value);
  return value;
}

async function metaMap(ctx: Ctx): Promise<Map<string, string>> {
  return dedupeRead(ctx, "meta", async () => {
    // Only the keys readers consume. The meta table also holds
    // append-only launch-admin audit snapshots; fetching the whole
    // table put every historical copy on every board load and
    // grew toward the selectAll ceiling (2026-12-30 reaudit).
    const rows = await ctx.db.select<Row>("meta",
      "select=key,value&key=in.(fetchedAt,ethUsd,scoringVersion,auditCounts)");
    return new Map(rows.map((r) => [String(r.key), String(r.value)]));
  });
}

/** refreshHealth meta record for honest board status (reaudit
 *  13); null when unreadable/absent, never invented. Separate
 *  from metaMap so its key list stays the identity keys. */
async function refreshHealthRecord(ctx: Ctx) {
  return dedupeRead(ctx, "refreshHealth", async () => {
    const rows = await ctx.db.select<Row>("meta",
      `select=value&${eq("key", "refreshHealth")}`);
    return rows[0] ? parseRefreshHealth(String(rows[0].value)) : null;
  }).catch(() => null);
}

async function boardStats(ctx: Ctx): Promise<Row> {
  return dedupeRead(ctx, "board_stats", () => ctx.db.rpc<Row>("board_stats"));
}

async function bucketProbe(ctx: Ctx, order: "asc" | "desc", before?: number) {
  const rows = await ctx.db.select<Row>("launch_snapshots",
    `select=hour_bucket,captured_at${before ? `&hour_bucket=lt.${before}` : ""}&order=hour_bucket.${order}&limit=1`);
  return rows[0] ? { bucket: num(rows[0].hour_bucket), capturedAt: num(rows[0].captured_at) } : null;
}
async function bucketCount(ctx: Ctx, bucket: number) {
  if (!bucket) return 0;
  const page = await ctx.db.selectPage<Row>("launch_snapshots",
    `select=address&hour_bucket=eq.${bucket}&limit=1`);
  return page.total;
}
async function snapshotMeta(ctx: Ctx) {
  return dedupeRead(ctx, "snapshotMeta", () => snapshotMetaUncached(ctx));
}

async function snapshotMetaUncached(ctx: Ctx) {
  // Emergency: health_summary grouped ~1.5M snapshot rows on every
  // board/detail/monitor/radar request (29s live). Indexed probes
  // on (hour_bucket) answer the same identity in milliseconds.
  const [latest, oldest, meta] = await Promise.all([
    bucketProbe(ctx, "desc"),
    bucketProbe(ctx, "asc"),
    metaMap(ctx).catch(() => new Map<string, string>()),
  ]);
  const capturedAt = latest?.capturedAt ?? 0;
  const bucket = latest?.bucket ?? 0;
  const launchesTracked = await bucketCount(ctx, bucket).catch(() => 0);
  // Only the length is used; never allocate from a DB-supplied
  // range (one far-future hour_bucket would OOM every board read).
  const buckets = latest && oldest
    ? { length: Math.min(24 * 31,
        Math.max(1, bucket - oldest.bucket + 1)) } : { length: 0 };
  const fetchedAt = num(meta.get("fetchedAt"));
  return {
    hoursTracked: buckets.length,
    lastCapturedAt: capturedAt,
    launchesTracked,
    retentionDays: 14,
    // Durable publication identity shared by board/detail/monitor/
    // radar/alerts/creator so clients can detect a new snapshot and
    // invalidate silently instead of serving a stale board.
    // fetchedAt is in the revision: refresh publishes snapshots
    // before meta, so the capture can appear while audit counts /
    // ETH price / scoring version are still the previous publish's.
    // When meta lands the revision must change again, or clients
    // that synced in the window keep pre-meta stats.
    publication: {
      revision: capturedAt > 0
        ? `pub-${bucket}-${capturedAt}-${launchesTracked}-${fetchedAt}`
        : "",
      capturedAt,
      fetchedAt,
      bucket: bucket || null,
      launchesTracked,
    },
  };
}

/** Lightweight revision check for silent client sync. No upstream
 *  ingestion, no private data: latest accepted capture + board
 *  fetch identity only. */
async function getPublicationRevision(ctx: Ctx) {
  // Lightweight sync must not 400 when health_summary blips:
  // fall back to meta identity so clients keep polling.
  const [snapshot, meta] = await Promise.all([
    snapshotMeta(ctx).catch(() => ({
      hoursTracked: 0, lastCapturedAt: 0, launchesTracked: 0,
      retentionDays: 14,
      publication: { revision: "", capturedAt: 0, fetchedAt: 0, bucket: null, launchesTracked: 0 },
    })),
    metaMap(ctx).catch(() => new Map<string, string>()),
  ]);
  const fetchedAt = num(meta.get("fetchedAt"));
  const scoringVersion = meta.get("scoringVersion") ?? SCORING_VERSION;
  return {
    revision: snapshot.publication.revision
      || (fetchedAt > 0 ? `pub-board-${fetchedAt}` : ""),
    capturedAt: snapshot.publication.capturedAt || fetchedAt,
    fetchedAt,
    scoringVersion,
    launchesTracked: snapshot.launchesTracked,
    serverNow: Math.floor(Date.now() / 1000),
  };
}

async function timelineFor(ctx: Ctx, address: string): Promise<SnapshotPoint[]> {
  // Retention is 14 days (336 hourly buckets): bound server-side
  // with only the columns toPoint reads, never select=* + slice.
  const rows = await ctx.db.select<Row>(
    "launch_snapshots",
    "select=address,hour_bucket,captured_at,name,ticker,creator,score,band,"
      + "market_cap,liquidity,volume24h,trades24h,effective_fee_bps,coverage,"
      + `hooks,evolve,gated_buy,velocity_fee&${eq("address", address)}`
      + "&order=hour_bucket.desc&limit=336",
  );
  return rows.reverse().map(toPoint);
}

async function watchedAddresses(ctx: Ctx): Promise<Set<string>> {
  if (!ctx.user) return new Set();
  const rows = await ctx.db.selectAll<Row>(
    "watches",
    `select=address&${eq("user_id", ctx.user.id)}&watched=eq.true&order=address.asc`,
  );
  return new Set(rows.map((r) => String(r.address)));
}

// ------------------------------------------------------------ public actions

async function resolveAddress(ctx: Ctx, args: Args) {
  const address = cleanAddress(args.address);
  // Reaudit 9: two limit=1 existence probes. The old unbounded
  // or-select transferred every launch by a prolific creator and
  // could page-cap the contract row out, answering contract:false
  // for an existing contract.
  const [contractRows, creatorRows] = await Promise.all([
    ctx.db.select<Row>("launches", `select=address&${eq("address", address)}&limit=1`),
    ctx.db.select<Row>("launches", `select=address&${eq("creator", address)}&limit=1`),
  ]);
  return { contract: contractRows.length > 0, creator: creatorRows.length > 0 };
}

async function getBoardInner(ctx: Ctx, args: Args) {
  const search = String(args.search ?? "").slice(0, 120);
  const band = String(args.band ?? "all");
  const view = String(args.view ?? "all");
  const sort = String(args.sort ?? "volume");
  const limit = Math.min(200, Math.max(1, Math.trunc(num(args.limit, 60))));
  const offset = Math.min(100_000, Math.max(0, Math.trunc(num(args.offset))));
  const nowSec = Math.floor(Date.now() / 1000);

  // Independent round-trips run together: sequential watched ->
  // stats/meta/snapshot -> page -> overlays measured ~2s live for a
  // filtered board. Only the watchlist view needs watched first.
  const watchedPromise = watchedAddresses(ctx);
  const [stats, meta, health, snapshot, launchRecord] = await Promise.all([
    // Cycle 35: one stats/meta blip blanked the whole homepage
    // while /status stayed healthy. Degrade to unknown stats
    // (nulls below) instead of failing the board read.
    boardStats(ctx).catch(() => null),
    metaMap(ctx).catch(() => new Map<string, string>()),
    refreshHealthRecord(ctx),
    // Publication identity must never take the board down with it:
    // on failure the board still serves with its fetch identity.
    snapshotMeta(ctx).catch(() => ({
      hoursTracked: 0, lastCapturedAt: 0, launchesTracked: 0,
      retentionDays: 14,
      publication: {
        revision: "", capturedAt: 0, fetchedAt: 0, bucket: null, launchesTracked: 0,
      },
    })),
    loadLaunchRecord(ctx).catch(() => null),
  ]);
  const officialContract = launchRecord
    ? publicLaunchConfig(launchRecord).contract : null;

  const conditions: string[] = [];
  if (["lower", "caution", "high", "extreme"].includes(band)) {
    conditions.push(eq("band", band));
  }
  // Anchor the 24h cohort to the snapshot, not wall clock: against
  // a stale snapshot, read-time anchoring shrinks "new" every hour
  // with no new data arriving.
  const snapshotFetchedAt = num(meta.get("fetchedAt"));
  const cohortAnchor = snapshotFetchedAt > 0 ? snapshotFetchedAt : nowSec;
  if (view === "new") conditions.push(`launched_at=gt.${cohortAnchor - 24 * 3600}`);
  let watched: Set<string> | null = null;
  if (view === "watchlist") {
    watched = await watchedPromise;
    conditions.push(watched.size
      ? inList("address", [...watched])
      : "address=eq.__none__");
  }
  const q = normalizeLaunchSearch(search);
  if (isEvmAddress(q)) {
    conditions.push(`or=(creator.eq.${q},address.eq.${q})`);
  } else if (q) {
    // Double quote stripped too (reaudit 14): it opens a quoted
    // string in PostgREST's or= grammar and breaks the filter.
    const pattern = encodeURIComponent(`*${q.replace(/[%_*(),\\"]/g, "")}*`);
    conditions.push(
      `or=(name.ilike.${pattern},ticker.ilike.${pattern},`
      + `address.ilike.${pattern},creator.ilike.${pattern})`,
    );
  }
  const orderings: Record<string, string> = {
    volume: "volume24h.desc,address.asc",
    newest: "launched_at.desc,address.asc",
    mcap: "market_cap.desc,address.asc",
    liquidity: "liquidity.desc,address.asc",
    riskLow: "score.asc,volume24h.desc,address.asc",
    riskHigh: "score.desc,volume24h.desc,address.asc",
    change: "change24h.desc,address.asc",
    trades: "trades24h.desc,address.asc",
  };
  const query = [
    "select=address,name,ticker,quote_asset,rail,creator,launch_id,launched_at,market_cap,liquidity,reported_liquidity,liquidity_unstable,floor_value,price_eth,volume24h,volume1h,trades24h,change24h,change1h,drawdown6h,hook_tax_bps,hooks,score,band,flags,creator_launches,fetched_at,factory,pool_id,market_count,evolve,evolve_fee_bps,evolve_dao,effective_fee_bps,gated_buy,velocity_fee,coverage,unknowns,scoring_version",
    ...conditions,
    `order=${Object.hasOwn(orderings, sort) ? orderings[sort] : orderings.volume}`,
    `limit=${limit}`,
    `offset=${offset}`,
  ].join("&");
  const pagePromise = ctx.db.selectPage<Row>("launches", query)
    .catch(async () => {
      // One bounded retry: transient DB timeouts were the cycle-35
      // failure mode, and a single retry is cheaper than a blank
      // homepage. A second failure falls to last-known-good.
      await new Promise((r) => setTimeout(r, 250));
      return ctx.db.selectPage<Row>("launches", query);
    });
  const [page, watchedSet] = await Promise.all([
    pagePromise,
    watched ?? watchedPromise.catch(() => new Set<string>()),
  ]);
  const rows = page.rows.map(mapLaunch);
  const overlays = await overlaysFor(ctx, rows)
    .catch(() => new Map<string, LaunchOverlay>());

  let auditCounts: unknown = null;
  try {
    auditCounts = JSON.parse(meta.get("auditCounts") ?? "null");
  } catch {
    auditCounts = null;
  }
  // board_stats() counts new24h against now(); recount anchored to
  // the snapshot so the KPI and the new view describe the same cohort.
  let anchoredNew24h: number | null = stats ? num(stats.new24h) : null;
  if (snapshotFetchedAt > 0) {
    try {
      const cohort = await ctx.db.selectPage<Row>(
        "launches",
        `select=address&launched_at=gt.${snapshotFetchedAt - 24 * 3600}&limit=1`,
      );
      if (typeof cohort.total === "number") anchoredNew24h = cohort.total;
    } catch { /* keep RPC figure rather than failing the board */ }
  }
  const ethUsdRaw = meta.get("ethUsd");
  const ethUsd = ethUsdRaw ? Number(ethUsdRaw) : null;
  const fetchedAt = num(meta.get("fetchedAt"))
    || snapshot.publication.capturedAt || 0;

  return {
    launches: rows.map((r) => toLaunch(r, watchedSet, overlays.get(r.address), officialContract)),
    total: page.total,
    stats: {
      // Unknown stats stay null, never fabricated zeros: the
      // homepage renders Unknown for a null KPI (cycle 35).
      pools: stats ? num(stats.pools)
        : snapshot.launchesTracked || null,
      auditCounts,
      volume24h: stats ? num(stats.volume24h) : null,
      trades24h: stats ? num(stats.trades24h) : null,
      new24h: anchoredNew24h,
      ethUsd: ethUsd && Number.isFinite(ethUsd) ? ethUsd : null,
      fetchedAt,
      scoringVersion: meta.get("scoringVersion") ?? SCORING_VERSION,
      bandCounts: stats?.bandCounts ?? null,
      coverageCounts: stats?.coverageCounts ?? null,
    },
    creators: (stats?.creators ?? []) as Row[],
    // Same revision/capturedAt the alerts/monitor/radar payloads
    // carry (latest accepted capture), plus the board fetch time:
    // one publication identity across surfaces, not one per query.
    publication: {
      ...publicationIdentity({
        capturedAt: snapshot.publication.capturedAt || fetchedAt || null,
        scoringVersion: meta.get("scoringVersion") ?? SCORING_VERSION,
      }),
      revision: snapshot.publication.revision
        || (fetchedAt > 0 ? `pub-board-${fetchedAt}` : ""),
      capturedAt: snapshot.publication.capturedAt || fetchedAt,
      fetchedAt,
    },
    snapshot,
    liquidityScope: "hookit-reported-pool",
    watchlist: ctx.user ? [...watchedSet] : [],
    isOwner: false,
    hasAccount: ctx.user != null,
    accountsEnabled: true,
    canWrite: ctx.user != null,
    // Honest refresh status (reaudit 13): the health record is
    // written at attempt end, so "running" is unknowable here
    // (null, not a fabricated false); error reflects a recorded
    // failure after the last success, null when no record exists.
    // Shape stays {running, attemptedAt, error}; the frontend
    // does not consume board status (checked src/App.tsx).
    status: {
      running: null,
      attemptedAt: health?.lastAttemptAt
        ? new Date(health.lastAttemptAt * 1000).toISOString()
        : fetchedAt ? new Date(fetchedAt * 1000).toISOString() : "",
      error: !health ? null
        : health.lastFailureAt != null
          && (health.lastSuccessAt == null
            || health.lastFailureAt > health.lastSuccessAt)
          ? "Refresh failed." : "",
    },
  };
}

// Last-known-good public board (cycle 35): a transient board
// read failure served blank stats while /status stayed healthy.
// Successful unauthenticated boards are kept per isolate (bounded,
// keyed by query) and served only when a fresh read fails, with
// the snapshot time and an error label intact. Signed-in boards
// are never cached or served from cache: watch state is private.
const lastGoodBoards = new Map<string, { at: number; value: unknown }>();
async function getBoard(ctx: Ctx, args: Args) {
  const cacheable = !ctx.user && String(args.view ?? "all") !== "watchlist";
  // Key from the same normalized values getBoardInner uses
  // (reaudit 15): raw args let ~64k-char search/band/view/sort
  // strings bloat keys and mint distinct entries for one board.
  const key = cacheable
    ? `${ctx.env.SUPABASE_URL ?? ""}|` + JSON.stringify([
      String(args.search ?? "").slice(0, 120),
      ["lower", "caution", "high", "extreme"].includes(String(args.band ?? "all"))
        ? String(args.band) : "all",
      String(args.view ?? "all") === "new" ? "new" : "all",
      ["volume", "newest", "mcap", "liquidity", "riskLow", "riskHigh",
        "change", "trades"].includes(String(args.sort ?? "volume"))
        ? String(args.sort) : "volume",
      Math.min(200, Math.max(1, Math.trunc(num(args.limit, 60)))),
      Math.min(100_000, Math.max(0, Math.trunc(num(args.offset)))),
    ])
    : "";
  try {
    const value = await getBoardInner(ctx, args);
    if (cacheable) {
      // Refresh recency on re-prime so the actively served
      // homepage board is the last entry evicted, not the first.
      lastGoodBoards.delete(key);
      if (lastGoodBoards.size >= 20) {
        const oldest = lastGoodBoards.keys().next().value;
        if (oldest) lastGoodBoards.delete(oldest);
      }
      lastGoodBoards.set(key, { at: Date.now(), value });
    }
    return value;
  } catch (err) {
    const hit = cacheable ? lastGoodBoards.get(key) : undefined;
    if (hit && Date.now() - hit.at < 6 * 3600_000) {
      const value = structuredClone(hit.value) as Row;
      value.status = {
        ...(value.status ?? {}),
        error: "Showing the last loaded data; refresh failed.",
      };
      return value;
    }
    throw err;
  }
}

async function getLaunch(ctx: Ctx, args: Args) {
  const address = cleanAddress(args.address);
  const rows = await ctx.db.select<Row>(
    "launches", `select=*&${eq("address", address)}`,
  );
  const row = rows[0] ? mapLaunch(rows[0]) : null;
  if (!row) {
    // Distinguish a verified on-chain launch Hookit has not indexed
    // yet from a genuine unknown: the chain event is evidence, the
    // absence of a scored row is not a wrong-chain verdict and no
    // provisional score is ever generated.
    let chainEvent: Row | null = null;
    try {
      chainEvent = (await ctx.db.select<Row>(
        "chain_events",
        `select=*&event_type=eq.launch&${eq("token", address)}`
          + "&order=block_number.desc,log_index.desc&limit=1",
      ))[0] ?? null;
    } catch { /* indexer table pending: genuine unknown below */ }
    const snapshot = await snapshotMeta(ctx);
    const seenAt = chainEvent
      ? (chainEvent.block_timestamp
          ? Math.floor(Date.parse(chainEvent.block_timestamp) / 1000)
          : Math.floor(Date.parse(chainEvent.observed_at) / 1000))
      : 0;
    return {
      launch: null, description: "", twitter: "", website: "", telegram: "",
      breakdown: [], modules: {}, markets: [], note: "",
      isOwner: false, hasAccount: ctx.user != null, accountsEnabled: true,
      creatorHistory: [], creatorHistoryTotal: 0,
      timeline: [], events: [], snapshot, snapshotAt: 0,
      publication: snapshot.publication,
      indexing: chainEvent
        ? {
            state: "awaiting-hookit-indexing" as const,
            chainId: 57073, contract: address,
            blockNumber: num(chainEvent.block_number),
            txHash: String(chainEvent.tx_hash ?? ""),
            seenAt: Number.isFinite(seenAt) ? seenAt : 0,
            launchId: num(chainEvent.launch_id),
          }
        : { state: "unknown" as const, chainId: 57073, contract: address },
    };
  }
  const [watchRows, siblingRows, points] = await Promise.all([
    ctx.user
      ? ctx.db.select<Row>(
          "watches",
          `select=*&${eq("user_id", ctx.user.id)}&${eq("address", address)}`,
        )
      : Promise.resolve([] as Row[]),
    row.creator
      // Bounded siblings (reaudit 8): only 10 show plus a total,
      // so fetch 11 narrow rows and take the exact count from
      // the page total instead of every sibling blob.
      ? ctx.db.selectPage<Row>(
          "launches",
          `select=${LAUNCH_COLS}&${eq("creator", row.creator)}`
            + "&order=launched_at.desc,address.asc&limit=11",
        )
      : Promise.resolve({ rows: [] as Row[], total: 0 }),
    timelineFor(ctx, address),
  ]);
  const watchedSet = new Set(
    watchRows.filter((w) => w.watched === true).map((w) => String(w.address)),
  );
  const siblings = siblingRows.rows.map(mapLaunch);
  const timelinePoints = points; // current reading is separate; only persisted history
  const overlay = overlayLaunch(row, timelinePoints);
  const historyRows = siblings.filter((s) => s.address !== address).slice(0, 10);
  const historyOverlays = await overlaysFor(ctx, historyRows);
  const snapshot = await snapshotMeta(ctx);
  const detailRecord = await loadLaunchRecord(ctx).catch(() => null);
  return {
    launch: toLaunch(row, watchedSet, overlay,
      detailRecord ? publicLaunchConfig(detailRecord).contract : null),
    description: row.description,
    twitter: row.twitter,
    website: row.website,
    telegram: row.telegram,
    breakdown: overlay.breakdown,
    modules: row.modules,
    markets: row.markets,
    note: ctx.user ? String(watchRows[0]?.note ?? "") : "",
    isOwner: false,
    hasAccount: ctx.user != null,
    accountsEnabled: true,
    creatorHistory: historyRows.map((s) => {
      const o = historyOverlays.get(s.address);
      return {
        address: s.address, name: s.name, ticker: s.ticker,
        launchedAt: s.launchedAt, score: o?.score ?? s.score,
        band: o?.band ?? s.band, coverage: s.coverage, volume24h: s.volume24h,
      };
    }),
    creatorHistoryTotal: Math.max(0, siblingRows.total - 1),
    timeline: classifyTimelinePoints(timelinePoints).map(
      ({ point: pt, verification, unverifiedReason }) => ({
        at: pt.capturedAt, score: pt.score, band: pt.band,
        liquidity: pt.liquidity, marketCap: pt.marketCap,
        volume24h: pt.volume24h, effectiveFeeBps: pt.effectiveFeeBps,
        coverage: pt.coverage, verification, unverifiedReason,
      }),
    ),
    events: seriesEvents(timelinePoints, TIMELINE_PREFS)
      .sort((a, b) => b.at - a.at).slice(0, 30),
    snapshot,
    // Same top-level publication identity board/radar carry; the
    // indexed path previously omitted it, so detail could not be
    // checked against the board publication at all.
    publication: snapshot.publication,
    snapshotAt: row.fetchedAt,
    indexing: { state: "indexed" as const, chainId: 57073, contract: address },
  };
}

// Keyed by DB origin like dedupeRead (reaudit 13): a single
// unkeyed slot could serve one database's monitor payload to a
// request configured for another (staging/tests, env rotation).
const monitorCaches = new Map<string, { at: number; value: Promise<unknown> }>();
async function getMonitor(ctx: Ctx) {
  const key = ctx.env.SUPABASE_URL ?? "";
  const monitorCache = monitorCaches.get(key);
  if (monitorCache && Date.now() - monitorCache.at < 120_000)
    return monitorCache.value as ReturnType<typeof getMonitorUncached>;
  const value = getMonitorUncached(ctx).catch((e) => {
    if (monitorCaches.get(key)?.value === value) monitorCaches.delete(key);
    throw e;
  });
  monitorCaches.set(key, { at: Date.now(), value });
  return value;
}
async function getMonitorUncached(ctx: Ctx) {
  // Hook distribution and snapshot identity are independent of the
  // snapshot comparison: run them concurrently instead of stacking
  // three sequential selectAll stages (Monitor hit 11.6s live,
  // 2026-12-30, against a 15s client timeout).
  // Distribution is computed from the latest snapshot bucket below
  // when it exists; the separate full launches scan (5 pages) only
  // runs as a fallback, since it stacked onto the 9-page snapshot
  // comparison and pushed Monitor/Radar toward the client timeout
  // again on 2026-12-30 (Radar 11.7s live).
  const snapshotPromise = snapshotMeta(ctx);
  snapshotPromise.catch(() => { /* rethrown at await below */ });
  const latestProbe = await bucketProbe(ctx, "desc");
  const prevProbe = latestProbe ? await bucketProbe(ctx, "desc", latestProbe.bucket) : null;
  const latest = latestProbe?.bucket ?? 0;
  const prev = prevProbe?.bucket ?? 0;
  let changes: MonitorEvent[] = [];
  let totalChanges = 0;
  let comparison = { matched: 0, newInLatest: 0, missingFromLatest: 0, feeUnknown: 0, feeComparable: 0, hookComparable: 0 };
  let capturedFrom = 0;
  let capturedTo = 0;
  let latestPoints: SnapshotPoint[] = [];
  // Compare the two most recent buckets whatever the gap: sparse
  // scheduled refresh routinely leaves multi-hour bucket gaps, and
  // requiring prev+1 silently reported "no changes" (comparedFrom/To
  // 0) for exactly the fee/hook changes this monitor exists to show.
  // diffSnapshots labels the real gap in each event detail.
  if (latest && prev && latest > prev) {
    const rows = await ctx.db.selectAll<Row>(
      "launch_snapshots",
      `select=address,hour_bucket,captured_at,name,ticker,creator,score,band,market_cap,liquidity,volume24h,trades24h,effective_fee_bps,coverage,hooks,evolve,gated_buy,velocity_fee&hour_bucket=in.(${prev},${latest})&order=hour_bucket.asc,address.asc`,
    );
    const byAddress = new Map<string, SnapshotPoint[]>();
    const prevPoints: SnapshotPoint[] = [];
    latestPoints = [];
    for (const r of rows) {
      const pt = toPoint(r);
      const list = byAddress.get(pt.address) ?? [];
      list.push(pt);
      byAddress.set(pt.address, list);
      if (pt.hourBucket === prev) {
        prevPoints.push(pt);
        capturedFrom = Math.max(capturedFrom, pt.capturedAt);
      } else {
        latestPoints.push(pt);
        capturedTo = Math.max(capturedTo, pt.capturedAt);
      }
    }
    comparison = comparisonCounts(prevPoints, latestPoints);
    const prefs: AlertPrefs = {
      scoreMove: 10_000, liquidityDropPct: 101, bandChange: false,
      feeChange: true, hookChange: true, newCreatorLaunch: false,
    };
    for (const list of byAddress.values()) {
      if (list.length < 2) continue;
      list.sort((a, b) => a.hourBucket - b.hourBucket);
      changes.push(...diffSnapshots(list[0]!, list[1]!, prefs));
    }
    changes = changes
      .filter((e) => e.kind === "fee" || e.kind === "hooks")
      .sort((a, b) => a.name.localeCompare(b.name));
    totalChanges = changes.length;
    changes = changes.slice(0, 100);
  }
  const launches = latestPoints.length
    ? latestPoints.map((pt) => ({
        hooks: pt.hooks, evolve: pt.evolve,
        gated_buy: pt.gatedBuy, velocity_fee: pt.velocityFee,
      }))
    : await ctx.db.selectAll<Row>(
        "launches", "select=hooks,evolve,gated_buy,velocity_fee&order=address.asc",
      );
  const counts = new Map<string, number>();
  const reported = new Map<string, number>();
  let evolveCount = 0, gatedCount = 0, velocityCount = 0;
  for (const l of launches) {
    const hooks = (l.hooks ?? {}) as Record<string, boolean>;
    for (const key of Object.keys(HOOK_LABELS)) {
      // Denominator is launches where the setting was reported:
      // Classic rail reports only 4 of 12 hooks, and counting the
      // other 8 as "off" understates every master-only module.
      if (typeof hooks[key] === "boolean") {
        reported.set(key, (reported.get(key) ?? 0) + 1);
        if (hooks[key]) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    if (l.evolve === true) evolveCount++;
    if (l.gated_buy === true) gatedCount++;
    if (l.velocity_fee === true) velocityCount++;
  }
  const snapshot = await snapshotPromise;
  return {
    snapshot,
    publication: snapshot.publication,
    comparedFrom: capturedFrom,
    comparedTo: capturedTo,
    comparison,
    changes,
    totalChanges,
    distribution: Object.entries(HOOK_LABELS).map(([key, label]) => ({
      key, label, on: counts.get(key) ?? 0, total: reported.get(key) ?? 0,
    })).sort((a, b) => b.on - a.on),
    evolveCount, gatedCount, velocityCount,
    totalLaunches: launches.length,
  };
}


async function getRadar(ctx: Ctx) {
  // Radar chain signals must survive a monitor/health blip
  // (2026-12-29 launch check: getMonitor intermittently 400ed
  // and took all of Radar down). Degrade to no snapshot changes.
  const monitorPromise = getMonitor(ctx).catch(async () => {
    const snapshot = await snapshotMeta(ctx).catch(() => ({
      hoursTracked: 0, lastCapturedAt: 0, launchesTracked: 0,
      retentionDays: 14,
      publication: { revision: "", capturedAt: 0, fetchedAt: 0, bucket: null, launchesTracked: 0 },
    }));
    return { snapshot, changes: [] as MonitorEvent[] };
  });
  // Independent selects run together: sequential round-trips put
  // Radar at 8-12s live, against a 15s client timeout, so a slow
  // phone network read as "data not loading" (2026-12-30).
  // Launch events only: MarketLaunched rows are stored for evidence
  // but never shown, and fetching them halved the launch window
  // (live: 100 rows -> 50 signals, chainEventCount read as a total).
  const [monitor, chainEvents, checkpoint, launchRecord, recent] = await Promise.all([
    monitorPromise,
    ctx.db.select<Row>("chain_events", "select=id,token,launch_id,factory_label,factory,creator,tx_hash,block_number,block_timestamp,observed_at&event_type=eq.launch&order=block_number.desc,log_index.desc&limit=100").catch(() => [] as Row[]),
    ctx.db.select<Row>("indexer_checkpoints", "select=block_number,updated_at&name=eq.hookit-launches")
      .then((rows) => rows[0] ?? null).catch(() => null),
    // Official token truth is the same launch record getTokenLaunch
    // serves. The legacy registries were never updated at launch, so
    // reading them here reported not_launched beside live Pro.
    loadLaunchRecord(ctx).catch(() => null),
    ctx.db.select<Row>("launches", "select=address,name,ticker,creator,launched_at,score,band&order=launched_at.desc&limit=50").catch(() => [] as Row[]),
  ]);
  const launchConfig = launchRecord ? publicLaunchConfig(launchRecord) : null;
  // Enrich chain events by exact contract (chain 57073): once
  // Hookit indexes a launch its name/ticker must ride on the event
  // so symbol/name search finds it (2026-12-28 audit: MIND opened
  // from Radar but symbol search returned zero). Unindexed events
  // stay labelled awaiting indexing, never given a provisional
  // score. Duplicate tickers remain separate signals by address.
  const chainAddresses = [...new Set(chainEvents
    .map((e) => String(e.token ?? "").toLowerCase())
    .filter((a) => isEvmAddress(a)))];
  const indexedRows = chainAddresses.length
    ? await ctx.db.selectAll<Row>(
        "launches",
        `select=address,name,ticker,creator,launched_at,score,band&${inList("address", chainAddresses)}&order=address.asc`,
      ).catch(() => [] as Row[])
    : [];
  const indexedByAddress = new Map(indexedRows.map((r) => [String(r.address).toLowerCase(), r]));
  const chainSignals = chainEvents.map((e) => {
    const address = String(e.token ?? "").toLowerCase();
    const indexed = indexedByAddress.get(address);
    return {
      id: String(e.id), category: "launch", kind: "launch", address,
      name: indexed ? String(indexed.name ?? "") : "On-chain launch",
      ticker: indexed ? String(indexed.ticker ?? "") : "",
      indexed: Boolean(indexed),
      chainId: 57073,
      at: e.block_timestamp ? Math.floor(Date.parse(e.block_timestamp) / 1000) : Math.floor(Date.parse(e.observed_at) / 1000),
      title: indexed
        ? `Launch #${e.launch_id} $${indexed.ticker ?? ""} via ${e.factory_label}`
        : `Launch #${e.launch_id} via ${e.factory_label}`,
      detail: indexed
        ? "Confirmed TokenLaunched log on Ink; scored in the latest Hookit snapshot."
        : "Seen on Ink · awaiting Hookit indexing. No score until Hookit reports it.",
      source: "ink-rpc", txHash: e.tx_hash, blockNumber: num(e.block_number),
      factory: e.factory, creator: e.creator, evidence: [],
    };
  });
  // Merge Hookit-reported recents the indexer has not reached yet
  // (deduped by token address) instead of suppressing them whenever
  // any chain row exists: a lagging/stalled indexer otherwise hides
  // the newest launches behind stale on-chain signals.
  const onChain = new Set(chainSignals.map((s) => s.address.toLowerCase()));
  const apiSignals = recent
    .filter((r) => !onChain.has(String(r.address).toLowerCase()))
    .map((r) => ({
      id: `api:${r.address}`, category: "launch", kind: "launch", address: String(r.address), name: String(r.name ?? ""), ticker: String(r.ticker ?? ""),
      at: num(r.launched_at), title: `New launch $${r.ticker ?? ""}`, detail: "Hookit-reported launch; on-chain confirmation not yet indexed.",
      source: "hookit-api", txHash: null, blockNumber: null, creator: r.creator, evidence: [],
      indexed: true, chainId: 57073,
    }));
  const signals = [
    ...chainSignals,
    ...monitor.changes.map((e) => ({ id: `snap:${e.address}:${e.bucket}:${e.kind}`, category: classifySignal(e), ...e, source: "hourly-snapshot", txHash: null, blockNumber: null })),
    ...apiSignals,
  ].sort((a, b) => b.at - a.at).slice(0, 100);
  const checkpointAgeMs = checkpoint?.updated_at
    ? Date.now() - Date.parse(checkpoint.updated_at) : Infinity;
  return { snapshot: monitor.snapshot, signals, chainEventCount: chainEvents.length,
    publication: monitor.snapshot.publication,
    // Visible-window contract for the UI limit label, plus chain
    // time vs last scored snapshot kept as separate fields.
    signalLimit: 100,
    chainLatestAt: chainSignals.reduce((m, x) => Math.max(m, x.at || 0), 0),
    scoredSnapshotAt: monitor.snapshot.lastCapturedAt,
    checkpoint: checkpoint ? { blockNumber: num(checkpoint.block_number), updatedAt: checkpoint.updated_at } : null,
    indexerStatus: !chainEvents.length ? "initializing"
      : checkpointAgeMs > 30 * 60_000 ? "stale" : "publishing",
    officialToken: launchConfig ? {
      state: launchConfig.state === "live" ? "active"
        : launchConfig.state === "paused" ? "suspended"
        : launchConfig.state === "pending" ? "not_launched" : launchConfig.state,
      chainId: 57073, contract: launchConfig.contract,
      symbol: launchConfig.identity?.symbol ?? null,
      thresholdRaw: null,
      affiliation: "InkSentinel official token. Same scoring weights as every launch; no preferential scoring.",
      consistent: true, conflicts: [] as string[],
      grantsAllowed: launchConfig.state === "live" && launchConfig.verifiedLive
        && launchConfig.gates.grantPro && !proPaused(ctx),
      enabled: launchConfig.gates.grantPro,
      gates: launchConfig.gates,
    } : {
      state: "unavailable", chainId: 57073, contract: null, symbol: null,
      thresholdRaw: null,
      affiliation: "InkSentinel official token. Same scoring weights as every launch; no preferential scoring.",
      consistent: false, conflicts: ["launch-record-unavailable"],
      grantsAllowed: false, enabled: false, gates: null,
    } };
}

// Creator history is public and the heaviest unauthenticated
// read (full launch blobs + overlays); cache per isolate like
// getMonitor (reaudit 15). Keyed by DB origin + creator, errors
// evict, bounded to 50 creators.
const creatorCaches = new Map<string, { at: number; value: Promise<unknown> }>();
async function getCreator(ctx: Ctx, args: Args) {
  const key = `${ctx.env.SUPABASE_URL ?? ""}|${cleanAddress(args.address)}`;
  const hit = creatorCaches.get(key);
  if (hit && Date.now() - hit.at < 90_000)
    return hit.value as ReturnType<typeof getCreatorUncached>;
  const value = getCreatorUncached(ctx, args).catch((e) => {
    if (creatorCaches.get(key)?.value === value) creatorCaches.delete(key);
    throw e;
  });
  creatorCaches.delete(key);
  if (creatorCaches.size >= 50) {
    const oldest = creatorCaches.keys().next().value;
    if (oldest) creatorCaches.delete(oldest);
  }
  creatorCaches.set(key, { at: Date.now(), value });
  return value;
}
async function getCreatorUncached(ctx: Ctx, args: Args) {
  const creator = cleanAddress(args.address);
  const rows = (await ctx.db.selectAll<Row>(
    "launches",
    `select=${LAUNCH_COLS}&${eq("creator", creator)}&order=launched_at.desc,address.asc`,
  )).map(mapLaunch);
  const overlays = await overlaysFor(ctx, rows);
  const bandCounts = { lower: 0, caution: 0, high: 0, extreme: 0 };
  const coverageCounts = { complete: 0, partial: 0, insufficient: 0 };
  const hookCounts = new Map<string, number>();
  const hookReported = new Map<string, number>();
  const fees: number[] = [];
  const quotes = new Set<string>();
  let volume = 0, liquidity = 0, scoreSum = 0, evolveCount = 0;
  for (const r of rows) {
    const o = overlays.get(r.address);
    bandCounts[o?.band ?? r.band]++;
    if (r.coverage in coverageCounts) coverageCounts[r.coverage]++;
    volume += r.volume24h;
    liquidity += o?.liquidity ?? r.liquidity;
    scoreSum += o?.score ?? r.score;
    if (r.effectiveFeeBps != null) fees.push(r.effectiveFeeBps);
    if (r.quoteAsset) quotes.add(r.quoteAsset);
    if (r.evolve) evolveCount++;
    for (const key of Object.keys(HOOK_LABELS)) {
      if (typeof r.hooks[key] === "boolean") {
        hookReported.set(key, (hookReported.get(key) ?? 0) + 1);
        if (r.hooks[key]) hookCounts.set(key, (hookCounts.get(key) ?? 0) + 1);
      }
    }
  }
  fees.sort((a, b) => a - b);
  const medianFeeBps = fees.length
    ? Math.round(
        fees.length % 2 === 1
          ? fees[Math.floor(fees.length / 2)] ?? 0
          : ((fees[fees.length / 2 - 1] ?? 0) + (fees[fees.length / 2] ?? 0)) / 2,
      )
    : null;
  const times = rows.map((r) => r.launchedAt).filter((t) => t > 0);
  const snapshot = await snapshotMeta(ctx);
  return {
    creator,
    snapshot,
    publication: snapshot.publication,
    snapshotAt: rows.reduce((m, r) => Math.max(m, r.fetchedAt), 0),
    stats: {
      launches: rows.length,
      avgScore: rows.length ? Math.round(scoreSum / rows.length) : 0,
      totalVolume24h: volume, totalLiquidity: liquidity,
      firstAt: times.length ? Math.min(...times) : 0,
      lastAt: times.length ? Math.max(...times) : 0,
      bandCounts, coverageCounts, medianFeeBps, evolveCount,
      quoteAssets: [...quotes].sort(),
    },
    hookUsage: Object.entries(HOOK_LABELS).map(([key, label]) => ({
      key, label, on: hookCounts.get(key) ?? 0,
      total: hookReported.get(key) ?? 0,
    })).sort((a, b) => b.on - a.on),
    launches: rows.slice(0, 100).map((r) => {
      const o = overlays.get(r.address);
      return {
        address: r.address, name: r.name, ticker: r.ticker,
        launchedAt: r.launchedAt, score: o?.score ?? r.score,
        band: o?.band ?? r.band, coverage: r.coverage, volume24h: r.volume24h,
        liquidity: o?.liquidity ?? r.liquidity, marketCap: r.marketCap,
        reportedLiquidity: o?.reportedLiquidity ?? r.reportedLiquidity,
        liquidityUnstable: o?.liquidityUnstable ?? r.liquidityUnstable,
        liquidityBasis: o?.liquidityBasis ?? storedBasis(r),
        effectiveFeeBps: r.effectiveFeeBps,
      };
    }),
  };
}

async function reportFor(ctx: Ctx, address: string) {
  const rows = await ctx.db.select<Row>(
    "launches", `select=*&${eq("address", address)}`,
  );
  const row = rows[0] ? mapLaunch(rows[0]) : null;
  if (!row) throw new Error("That launch is not in the current snapshot.");
  const points = await timelineFor(ctx, address);
  const events = seriesEvents(points, TIMELINE_PREFS)
    .sort((a, b) => b.at - a.at).slice(0, 10);
  const overlay = overlayLaunch(row, points);
  const markdown = buildReport({
    name: row.name, ticker: row.ticker, address: row.address,
    creator: row.creator, score: overlay.score, band: overlay.band,
    coverage: row.coverage, unknowns: row.unknowns, flags: overlay.flags,
    marketCap: row.marketCap, liquidity: overlay.liquidity,
    reportedLiquidity: overlay.reportedLiquidity,
    liquidityUnstable: overlay.liquidityUnstable,
    volume24h: row.volume24h, trades24h: row.trades24h,
    change24h: row.change24h, quoteAsset: row.quoteAsset, effectiveFeeBps: row.effectiveFeeBps, rail: row.rail, evolve: row.evolve, dynamicFees: row.hooks?.dynamicFees, antiSnipe: row.hooks?.antiSnipe,
    creatorLaunches: row.creatorLaunches,
    scoringVersion: row.scoringVersion, snapshotAt: row.fetchedAt,
    breakdown: overlay.breakdown,
    timeline: reportTimelinePoints(points),
    events: events.map((e) => ({ at: e.at, title: e.title, detail: e.detail })),
  });
  return { row, markdown, score: overlay.score, band: overlay.band };
}

// One workflow dispatch per cooldown per isolate, however many
// callers ask: fetchedAt stays old until the dispatched run
// publishes, so gating on snapshot age alone let unauthenticated
// callers queue unbounded GitHub Actions runs. (Isolate-local:
// pair with a Cloudflare rate-limit rule for a hard global bound.)
const manualRefreshState = newManualRefreshState();

async function proHealthState(ctx: Ctx): Promise<"operational" | "paused" | "unknown"> {
  const record = await loadLaunchRecord(ctx).catch(() => null);
  if (!record) return "unknown";
  // Reaudit 9: emergency pause keeps grantPro true; status must
  // not claim Pro operational unless live and verified too.
  return record.config.state === "live" && record.config.verifiedLive
    && record.config.gates.grantPro && !proPaused(ctx) ? "operational" : "paused";
}

async function refreshLaunches(ctx: Ctx, args: Args) {
  // Manual dispatch is admin-only (48h stabilization): fresh
  // session + explicit confirmation, dedupe/cooldown, per-admin
  // limit, audit record inserted before any dispatch (fail
  // closed). Public users reload the last published snapshot;
  // scheduled refresh owns publishing every 30 minutes.
  requireAdminFresh({
    userId: ctx.user?.id ?? null,
    adminIdsEnv: ctx.env.TOKEN_ADMIN_USER_IDS,
    sessionAgeMs: sessionAgeMs(ctx),
    freshAdminConfirmation: args.freshAdminConfirmation,
  });
  const adminId = ctx.user!.id;
  const meta = await metaMap(ctx);
  const fetchedAt = num(meta.get("fetchedAt"));
  const stats = await boardStats(ctx);
  const token = ctx.env.GITHUB_REFRESH_TOKEN;
  const repo = ctx.env.GITHUB_REPO;
  const nowMs = Date.now();
  const decision = decideManualRefresh({
    state: manualRefreshState, adminId, nowMs,
    fetchedAtSec: fetchedAt,
    dispatchConfigured: Boolean(token) && validRepoSlug(repo),
  });
  let outcome: "updated" | "queued" | "already-current" | "failed";
  let retryAfterSec: number | undefined;
  if (decision.action === "already-current") outcome = "already-current";
  else if (decision.action === "queued") outcome = "queued";
  else if (decision.action === "rate-limited") {
    outcome = "failed"; retryAfterSec = decision.retryAfterSec;
  } else outcome = "failed"; // dispatch attempted below; updated on success
  // Reserve synchronously before any await: two parallel admin
  // requests must not both pass the cooldown/rate-limit decision
  // while the first is still writing its audit row.
  if (decision.action === "dispatch") {
    recordManualAttempt(manualRefreshState, adminId, nowMs);
    recordManualDispatch(manualRefreshState, nowMs);
    manualRefreshState.inFlight = true;
  }
  // Audit before dispatch, hashed admin id (meta may be publicly
  // readable until the revoke migration runs; never store the
  // raw internal id, token, IP or session material).
  try {
  await ctx.db.insert("meta", { ...manualRefreshAudit({
    adminId: accountIdHash(adminId), nowMs,
    outcome: decision.action, fetchedAtSec: fetchedAt,
    nonce: crypto.randomUUID(),
  }) });
  if (decision.action === "dispatch") {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${repo}/actions/workflows/refresh.yml/dispatches`,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "user-agent": "inksentinel-pages",
          },
          body: JSON.stringify({ ref: "main" }),
        },
      );
      // Body is never read: cancel immediately so a huge or
      // slow-drip GitHub response cannot buffer in the isolate.
      await res.body?.cancel().catch(() => undefined);
      outcome = res.ok ? "updated" : "failed";
    } catch {
      outcome = "failed";
    } finally {
      manualRefreshState.inFlight = false;
    }
  }
  } finally {
    // Audit-write failure must not wedge inFlight for the isolate
    // lifetime (reaudit 11); dispatch stays fail-closed above.
    if (decision.action === "dispatch") manualRefreshState.inFlight = false;
  }
  return {
    count: num(stats.pools),
    outcome,
    ...(retryAfterSec ? { retryAfterSec } : {}),
    fetchedAt,
    status: {
      running: outcome === "updated" || outcome === "queued",
      attemptedAt: fetchedAt ? new Date(fetchedAt * 1000).toISOString() : "",
      error: outcome === "failed" ? "Refresh failed." : "",
    },
  };
}

// 30s isolate cache (reaudit 14), same pattern as getMonitor
// and the public-status inputs: this heavy public read (two
// bucket scans plus probes) was recomputed per visitor. The
// payload carries no per-user data (bucket/meta/heartbeat
// aggregates only; ctx.user is never read), so one entry per
// database origin is safe. Errors evict, never cache.
const dataHealthCaches = new Map<string, { at: number; value: Promise<unknown> }>();
async function getDataHealth(ctx: Ctx) {
  const key = ctx.env.SUPABASE_URL ?? "";
  const hit = dataHealthCaches.get(key);
  if (hit && Date.now() - hit.at < 30_000)
    return hit.value as ReturnType<typeof getDataHealthUncached>;
  const value = getDataHealthUncached(ctx).catch((e) => {
    if (dataHealthCaches.get(key)?.value === value)
      dataHealthCaches.delete(key);
    throw e;
  });
  dataHealthCaches.set(key, { at: Date.now(), value });
  return value;
}
async function getDataHealthUncached(ctx: Ctx) {
  const [latestProbe, meta] = await Promise.all([
    bucketProbe(ctx, "desc"), metaMap(ctx),
  ]);
  const prevProbe = latestProbe ? await bucketProbe(ctx, "desc", latestProbe.bucket) : null;
  const oldestProbe = await bucketProbe(ctx, "asc");
  const probeList = [oldestProbe, prevProbe, latestProbe].filter(Boolean) as {bucket:number;capturedAt:number}[];
  const buckets = await Promise.all([...new Map(probeList.map(b=>[b.bucket,b])).values()]
    .sort((a,b)=>a.bucket-b.bucket)
    .map(async (b) => ({ ...b, count: await bucketCount(ctx, b.bucket).catch(() => 0) })));
  const latest = buckets[buckets.length - 1];
  const prev = buckets[buckets.length - 2];
  const nowSec = Math.floor(Date.now() / 1000);
  const fetchedAt = num(meta.get("fetchedAt"));
  const ageSec = latest ? nowSec - latest.capturedAt : Infinity;
  // Published 45/60/90 bands; future-dated capture is not fresh.
  const state = !latest || !Number.isFinite(ageSec) || ageSec < 0
    ? "unavailable" as const
    : ageSec <= 45 * 60
      ? "updated" as const
      : ageSec <= 60 * 60
        ? "delayed" as const
        : "stale" as const;

  let comparison = { matched: 0, newInLatest: 0, missingFromLatest: 0, feeUnknown: 0, feeComparable: 0, hookComparable: 0 };
  let comparedFrom = 0, comparedTo = 0;
  // Coverage counts for the latest bucket, counted from the same
  // rows the comparison already fetches. Null (unknown) when no
  // comparison ran, never fabricated zeros (reaudit 12).
  let coverageCounts: { complete: number; partial: number; insufficient: number } | null = null;
  // Compare the two most recent buckets whatever the gap, as
  // getMonitor does: requiring prev+1 reported zero matched after
  // any missed refresh, exactly when coverage honesty matters.
  if (latest && prev && latest.bucket > prev.bucket) {
    const rows = await ctx.db.selectAll<Row>(
      "launch_snapshots",
      `select=address,hour_bucket,captured_at,effective_fee_bps,coverage`
        + `&hour_bucket=in.(${prev.bucket},${latest.bucket})`
        + "&order=hour_bucket.asc,address.asc",
    );
    const prevMap = new Map<string, Row>();
    const latestMap = new Map<string, Row>();
    for (const r of rows) {
      if (num(r.hour_bucket) === prev.bucket) {
        prevMap.set(String(r.address), r);
        comparedFrom = Math.max(comparedFrom, num(r.captured_at));
      } else {
        latestMap.set(String(r.address), r);
        comparedTo = Math.max(comparedTo, num(r.captured_at));
      }
    }
    let matched = 0, feeUnknown = 0;
    for (const [address, curr] of latestMap) {
      const before = prevMap.get(address);
      if (!before) continue;
      matched++;
      if (before.effective_fee_bps == null || curr.effective_fee_bps == null) {
        feeUnknown++;
      }
    }
    comparison = {
      matched,
      newInLatest: latestMap.size - matched,
      missingFromLatest: prevMap.size - matched,
      feeUnknown,
      feeComparable: matched - feeUnknown,
      hookComparable: matched,
    };
    coverageCounts = { complete: 0, partial: 0, insufficient: 0 };
    for (const row of latestMap.values()) {
      if (row.coverage === "complete") coverageCounts.complete++;
      else if (row.coverage === "partial") coverageCounts.partial++;
      else if (row.coverage === "insufficient") coverageCounts.insufficient++;
    }
  }

  let audit: Row = {};
  try {
    audit = JSON.parse(meta.get("auditCounts") ?? "{}") as Row;
  } catch {
    audit = {};
  }
  // The 30-day history build that used to sit here was discarded
  // (history is reported unavailable below, since 3 probes cannot
  // prove 30 days of states); removed in reaudit 12.

  const incidents: {
    id: string; kind: "gap"; startedAt: number; endedAt: number;
    missingHours: number; detail: string;
  }[] = [];
  // Only the prev->latest pair is adjacent evidence; oldest->prev is
  // a probe span, not a proven gap. History below is likewise not
  // derivable from 3 probes, so it is reported unavailable.
  for (let i = Math.max(1, buckets.length - 1); i < buckets.length; i++) {
    const gap = buckets[i]!.bucket - buckets[i - 1]!.bucket - 1;
    if (gap >= 1) {
      const elapsedH = ((buckets[i]!.capturedAt - buckets[i - 1]!.capturedAt) / 3600)
        .toFixed(1);
      incidents.push({
        id: `gap-${buckets[i - 1]!.bucket}`,
        kind: "gap" as const,
        startedAt: (buckets[i - 1]!.bucket + 1) * 3600,
        endedAt: buckets[i]!.bucket * 3600,
        missingHours: gap,
        detail: `${gap} hourly snapshot${gap === 1 ? "" : "s"} missing between accepted captures ${elapsedH}h apart (elapsed time, not bucket labels).`,
      });
    }
  }

  let heartbeats: Row[] = [];
  try { heartbeats = await ctx.db.select<Row>("service_heartbeats", "select=service,last_attempt_at,last_success_at,last_error,cadence_seconds,updated_at&service=in.(feed,ingestion,scoring,monitor,alerts)&limit=5"); } catch { /* staging migration not run */ }
  const beatByService = new Map(heartbeats.map((h) => [String(h.service), h]));
  const heartbeatStates = Object.fromEntries(
    (["feed", "ingestion", "scoring", "monitor", "alerts"] as const).map((key) => {
      const beat = beatByService.get(key);
      return [key, beat ? heartbeatStatus(beat, nowSec).state : "unknown" as const];
    }),
  );
  // Feed freshness, comparison continuity and alert evaluation are
  // derived separately: an 8h bucket gap is not consecutive
  // evidence and a fresh feed never proves alert delivery. No
  // per-bucket scorer version / self-check is stored yet, so those
  // stay null (unknown) rather than assumed equal/passing; the
  // alerts service then needs a heartbeat to read operational.
  const derived = deriveServices({
    nowSec, buckets, comparison,
    scoringVersion: meta.get("scoringVersion") ?? SCORING_VERSION,
    prevScoringVersion: null,
    selfCheck: null,
    heartbeats: heartbeatStates,
  });
  const overall = derived.overall;
  // Honest attempt fields from the refresh job's own health
  // record (reaudit 12). No error text and no running flag are
  // stored anywhere, so those read null (unknown), not ""/false.
  const refreshHealthRows = await ctx.db.select<Row>("meta",
    `select=value&${eq("key", "refreshHealth")}`).catch(() => [] as Row[]);
  const refreshHealth = parseRefreshHealth(
    refreshHealthRows[0] ? String(refreshHealthRows[0].value) : null);
  const lastAttemptAt = refreshHealth.lastAttemptAt ?? fetchedAt;
  const lastAttemptFailed = refreshHealth.lastAttemptAt == null
    ? null
    : refreshHealth.lastFailureAt != null
      && (refreshHealth.lastSuccessAt == null
        || refreshHealth.lastFailureAt > refreshHealth.lastSuccessAt);
  // Span of retained hourly buckets, same basis as snapshotMeta;
  // buckets.length counted only the (at most 3) probes.
  const hoursTracked = latest && buckets[0]
    ? Math.min(24 * 31, Math.max(1, latest.bucket - buckets[0].bucket + 1))
    : 0;
  return {
    state,
    source: "Hookit public launches API",
    lastCapturedAt: latest?.capturedAt ?? 0,
    fetchedAt,
    attemptedAt: lastAttemptAt
      ? new Date(lastAttemptAt * 1000).toISOString() : "",
    lastError: null,
    launchesTracked: latest?.count ?? 0,
    hoursTracked,
    retentionDays: 14,
    scoringVersion: meta.get("scoringVersion") ?? SCORING_VERSION,
    overall,
    evaluatedAt: nowSec,
    chainId: 57073,
    // Refresh runs every 30 minutes (:07/:37 UTC).
    cadenceHours: 0.5,
    firstSnapshotAt: buckets[0]?.capturedAt ?? 0,
    lastAttemptAt,
    lastAttemptFailed,
    running: null,
    continuity: derived.continuity,
    publication: {
      revision: latest
        ? `pub-${latest.bucket}-${latest.capturedAt}-${latest.count}-${fetchedAt}`
        : "",
      capturedAt: latest?.capturedAt ?? 0,
      fetchedAt,
      bucket: latest?.bucket ?? null,
      launchesTracked: latest?.count ?? 0,
    },
    services: derived.services,
    coverage: {
      matched: comparison.matched,
      denominator: latest?.count ?? 0,
      newInLatest: comparison.newInLatest,
      missingFromLatest: comparison.missingFromLatest,
      feeUnknown: comparison.feeUnknown,
      comparedFrom, comparedTo,
      raw: audit.raw == null ? null : num(audit.raw),
      excluded: audit.excluded == null ? null : num(audit.excluded),
      duplicates: audit.duplicates == null ? null : num(audit.duplicates),
      conflicts: audit.conflicts == null ? null : num(audit.conflicts),
      published: audit.published == null ? null : num(audit.published),
      complete: coverageCounts?.complete ?? null,
      partial: coverageCounts?.partial ?? null,
      insufficient: coverageCounts?.insufficient ?? null,
    },
    history: [],
    historyUnavailable: true,
    incidents: incidents.slice(-50),
  };
}

// Bounded isolate cache: logos are content-addressed by CID, so a
// repeat board view should not refetch the same thumbnails upstream.
// Capped by total bytes (not just entry count) with oldest-first
// eviction; failures get a brief negative entry so a dead CID is
// not refetched on every board view.
const logoCache = new Map<string, { url: string | null; at: number }>();
const LOGO_CACHE_MAX = 300;
const LOGO_CACHE_MAX_BYTES = 8_000_000;
const LOGO_CACHE_TTL_MS = 60 * 60 * 1000;
const LOGO_NEGATIVE_TTL_MS = 5 * 60 * 1000;
let logoCacheBytes = 0;

function logoCacheSet(cid: string, url: string | null): void {
  const prior = logoCache.get(cid);
  if (prior?.url) logoCacheBytes -= prior.url.length;
  logoCache.delete(cid);
  logoCache.set(cid, { url, at: Date.now() });
  if (url) logoCacheBytes += url.length;
  while (logoCache.size > LOGO_CACHE_MAX
      || logoCacheBytes > LOGO_CACHE_MAX_BYTES) {
    const oldest = logoCache.keys().next().value;
    if (!oldest || oldest === cid) break;
    const entry = logoCache.get(oldest);
    if (entry?.url) logoCacheBytes -= entry.url.length;
    logoCache.delete(oldest);
  }
}

/** Stream-read with a hard byte cap: shared capped reader
 *  (supabase.ts); null on breach or empty body for logos. */
async function readCapped(res: Response, cap: number): Promise<Uint8Array | null> {
  const buf = await readCappedBody(res, cap);
  return buf && buf.length ? buf : null;
}

async function getTokenLogos(ctx: Ctx, args: Args) {
  const requested = Array.isArray(args.addresses) ? args.addresses : [];
  const addresses = [...new Set(
    requested.map((a: unknown) => String(a).trim().toLowerCase())
      .filter((a: string) => isEvmAddress(a)),
  )].slice(0, 60);
  if (addresses.length === 0) return { logos: [] };
  const rows = await ctx.db.select<Row>(
    "launches",
    `select=address,image_cid&${inList("address", addresses)}`,
  );
  const cidByAddress = new Map(rows.map((r) => [String(r.address), String(r.image_cid ?? "")]));
  // Creator-supplied logos are untrusted: only a validated IPFS CID
  // is fetched, only from Hookit's fixed thumbnail host, size-capped
  // and magic-byte sniffed (SVG rejected). Returned as a data URL so
  // the browser never contacts Hookit/IPFS and no storage is needed.
  // Total response budget: 60 max-size logos would otherwise be a
  // ~20 MB unauthenticated response. Thumbnails are normally a few
  // KB; anything past the budget keeps its monogram this round.
  let budget = 3_000_000;
  const fetchLogo = async (address: string) => {
    const cid = cidByAddress.get(address) ?? "";
    // Never interpolate an unvalidated DB value into the upstream
    // URL path (path traversal on the thumbnail host if a row is
    // ever poisoned); refresh already stores extractCid() output.
    if (!cid || !isCid(cid)) return { address, url: null };
    const hit = logoCache.get(cid);
    if (hit) {
      const ttl = hit.url ? LOGO_CACHE_TTL_MS : LOGO_NEGATIVE_TTL_MS;
      if (Date.now() - hit.at < ttl) {
        if (!hit.url) return { address, url: null };
        if (hit.url.length > budget) return { address, url: null };
        budget -= hit.url.length;
        return { address, url: hit.url };
      }
      if (hit.url) logoCacheBytes -= hit.url.length;
      logoCache.delete(cid);
    }
    // Budget pre-check (reaudit 12): never spend an upstream
    // fetch on a logo the response budget cannot carry. A data
    // URL under ~1KB carries no real thumbnail, so stop there
    // instead of fetching a batch that is then discarded.
    if (budget < 1024) return { address, url: null };
    try {
      const res = await fetch(thumbUrl(cid), {
        signal: AbortSignal.timeout(6_000),
        headers: { accept: "image/webp,image/png,image/jpeg,image/gif" },
        redirect: "error",
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        logoCacheSet(cid, null);
        return { address, url: null };
      }
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > MAX_LOGO_BYTES) {
        await res.body?.cancel().catch(() => undefined);
        logoCacheSet(cid, null);
        return { address, url: null };
      }
      const buf = await readCapped(res, MAX_LOGO_BYTES);
      if (!buf || buf.length === 0) {
        logoCacheSet(cid, null);
        return { address, url: null };
      }
      const sniffed = sniffImage(buf);
      if (!sniffed) { logoCacheSet(cid, null); return { address, url: null }; }
      let binary = "";
      for (let i = 0; i < buf.length; i += 8192) {
        binary += String.fromCharCode(...buf.slice(i, i + 8192));
      }
      const url = `data:${sniffed.contentType};base64,${btoa(binary)}`;
      logoCacheSet(cid, url);
      if (url.length > budget) return { address, url: null };
      budget -= url.length;
      return { address, url };
    } catch {
      logoCacheSet(cid, null);
      return { address, url: null };
    }
  };
  const logos: { address: string; url: string | null }[] = [];
  for (let i = 0; i < addresses.length; i += 10) {
    if (budget <= 0) {
      // Budget exhausted: remaining launches keep their monogram
      // this round instead of fetching logos we cannot return.
      for (const address of addresses.slice(i)) logos.push({ address, url: null });
      break;
    }
    logos.push(...await Promise.all(addresses.slice(i, i + 10).map(fetchLogo)));
  }
  return { logos };
}

// ------------------------------------------------------------ auth + account

const PRIVY_APP_ID = "cmy2swlfr00wy0gjs0oxfizzs";
function privyAppId(env: Env): string {
  // Staging may point at its own Privy app; never accept a malformed
  // id into the JWKS URL path.
  const fromEnv = typeof env.PRIVY_APP_ID === "string" ? env.PRIVY_APP_ID.trim() : "";
  return /^[A-Za-z0-9_-]{8,64}$/.test(fromEnv) ? fromEnv : PRIVY_APP_ID;
}
function b64u(x: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(x)) throw new Error("Invalid sign-in.");
  try {
    return Uint8Array.from(
      atob(x.replace(/-/g, "+").replace(/_/g, "/")
        .padEnd(Math.ceil(x.length / 4) * 4, "=")),
      (c) => c.charCodeAt(0),
    );
  } catch { throw new Error("Invalid sign-in."); }
}
// JWKS cache per app id: an unauthenticated login attempt must not
// force an upstream fetch every time. Unknown kid forces one
// refetch (key rotation), still bounded by the login rate limit.
const jwksCache = new Map<string, { keys: Row[]; at: number }>();
const jwksForcedAt = new Map<string, number>();
// Stale-key trust cap (reaudit 14): a cached JWKS set may
// ride out an upstream blip, but not forever. A key Privy
// rotated away (compromise response) must stop verifying
// within 24h even if every refetch keeps failing; past the
// cap, sign-in fails closed until a fresh set loads.
const JWKS_STALE_MAX_MS = 24 * 60 * 60_000;
async function privyJwks(appId: string, force = false): Promise<Row[]> {
  const hit = jwksCache.get(appId);
  const staleUsable = !!hit?.keys.length
    && Date.now() - hit.at < JWKS_STALE_MAX_MS;
  if (!force && hit && Date.now() - hit.at < 5 * 60_000) return hit.keys;
  // Reaudit 8: unknown-kid tokens must not force an upstream
  // JWKS fetch per attempt. One forced refetch per minute per
  // isolate; during cooldown the cached set decides.
  if (force && staleUsable
      && Date.now() - (jwksForcedAt.get(appId) ?? 0) < 60_000) {
    return hit!.keys;
  }
  if (force) jwksForcedAt.set(appId, Date.now());
  let data: Row | null = null;
  try {
    const res = await fetch(
      `https://auth.privy.io/api/v1/apps/${appId}/jwks.json`,
      // A redirect here would mean attacker-supplied signing keys.
      { redirect: "error", signal: AbortSignal.timeout(5_000) },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error("Invalid sign-in.");
    }
    data = await readCappedJson(res, 256 * 1024) as Row | null;
    if (!data || (Array.isArray(data.keys) && data.keys.length > 32))
      throw new Error("Invalid sign-in.");
  } catch {
    // A JWKS blip must not become a total login outage while a
    // previously verified key set exists; signature checks still
    // run against those keys, within the stale-trust cap.
    if (staleUsable) return hit!.keys;
    throw new Error("Invalid sign-in.");
  }
  const keys = Array.isArray(data?.keys) ? data.keys as Row[] : [];
  // Bounded key set: Privy publishes a handful; an oversized set
  // is a poisoned response, not a rotation to slice through.
  if (!keys.length || keys.length > 32) {
    if (staleUsable) return hit!.keys;
    throw new Error("Invalid sign-in.");
  }
  jwksCache.set(appId, { keys, at: Date.now() });
  return keys;
}
/** Verify a Privy access token: ES256 only, exact iss/aud, bounded
 *  sub, mandatory exp (a missing exp previously compared as NaN and
 *  passed), iat/nbf sanity, signature against Privy's JWKS. */
export async function verifyPrivy(token: string, appId: string = PRIVY_APP_ID): Promise<string> {
  const invalid = () => { throw new Error("Invalid sign-in."); };
  if (typeof token !== "string" || token.length === 0 || token.length > 8192) invalid();
  const parts = token.split(".");
  if (parts.length !== 3) invalid();
  const [h, p, sig] = parts as [string, string, string];
  let header: Row, payload: Row;
  try {
    header = JSON.parse(new TextDecoder().decode(b64u(h))) as Row;
    payload = JSON.parse(new TextDecoder().decode(b64u(p))) as Row;
  } catch { invalid(); }
  if (!header! || typeof header! !== "object" || Array.isArray(header!)
      || !payload! || typeof payload! !== "object" || Array.isArray(payload!))
    invalid();
  const nowSec = Math.floor(Date.now() / 1000);
  if (header!.alg !== "ES256" || typeof header!.kid !== "string"
      || header!.kid.length === 0 || header!.kid.length > 128) invalid();
  if (payload!.iss !== "privy.io" || payload!.aud !== appId) invalid();
  if (typeof payload!.sub !== "string" || payload!.sub.length > 256
      || !/^did:[A-Za-z0-9:._-]+$/.test(payload!.sub)) invalid();
  if (typeof payload!.exp !== "number" || !Number.isFinite(payload!.exp)
      || payload!.exp <= nowSec) invalid();
  // iat is mandatory (reaudit 5): without it a far-future exp
  // passed unbounded, since the 24h cap only applied with iat.
  if (typeof payload!.iat !== "number" || !Number.isFinite(payload!.iat)
      || payload!.iat > nowSec + 60
      || payload!.exp - payload!.iat > 24 * 3600
      || payload!.exp - nowSec > 24 * 3600) invalid();
  if (payload!.nbf != null && (typeof payload!.nbf !== "number"
      || !Number.isFinite(payload!.nbf) || payload!.nbf > nowSec + 60)) invalid();
  const signature = b64u(sig);
  if (signature.length !== 64) invalid();
  let keys = await privyJwks(appId);
  let jwk = keys.find((k) => k.kid === header!.kid);
  if (!jwk) {
    keys = await privyJwks(appId, true);
    jwk = keys.find((k) => k.kid === header!.kid);
  }
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256") invalid();
  let ok = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk", jwk as JsonWebKey,
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"],
    );
    ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, key, signature as BufferSource,
      new TextEncoder().encode(`${h}.${p}`),
    );
  } catch { invalid(); }
  if (!ok) invalid();
  return payload!.sub as string;
}
// Concurrent logins for the same DID share one password rotation +
// sign-in; racing rotations otherwise invalidate each other's
// freshly minted password and one tab fails sign-in.
const privyLoginInFlight = new Map<string, Promise<{ sessionToken: string; email: string }>>();
async function privyLogin(ctx: Ctx, args: Args) {
  const did = await verifyPrivy(String(args.accessToken ?? ""), privyAppId(ctx.env));
  const inFlight = privyLoginInFlight.get(did);
  if (inFlight) return inFlight;
  const run = (async () => {
    let password = crypto.randomUUID() + crypto.randomUUID();
    let userId: string | null = null;
    const lookup = () => ctx.db.select<Row>(
      "privy_identities", `select=*&${eq("did", did)}`,
    );
    let rows = await lookup();
    let email: string;
    if (rows[0]) {
      email = String(rows[0].email);
      userId = String(rows[0].user_id);
      await ctx.db.adminSetPassword(userId, password);
    } else {
      const hash = [...new Uint8Array(await crypto.subtle.digest(
        "SHA-256", new TextEncoder().encode(did),
      ))].map((x) => x.toString(16).padStart(2, "0")).join("");
      email = `privy+${hash.slice(0, 32)}@inksentinel.xyz`;
      let createdUserId: string | null = null;
      try {
        createdUserId = await ctx.db.adminCreateUser(email, password);
        await ctx.db.insert("privy_identities",
          [{ did, user_id: createdUserId, email }]);
      } catch {
        // If we created the auth user but the identity insert
        // failed for a non-race reason, delete the orphan: left
        // behind, it permanently locks this DID out (reaudit 5).
        // A race winner's identity row makes the lookup below
        // succeed; only delete when no identity row exists.
        const winner = await lookup().catch(() => []);
        if (createdUserId && !winner[0])
          await ctx.db.deleteUser(createdUserId).catch(() => {});
        // Lost a first-login race (or the deterministic email was
        // pre-registered): proceed only if an identity row now
        // exists for this DID; a squatted email with no identity
        // row stays a generic failure, never an account takeover.
        rows = await lookup();
        if (!rows[0]) throw new Error("Account setup failed.");
        email = String(rows[0].email);
        userId = String(rows[0].user_id);
        await ctx.db.adminSetPassword(userId, password);
      }
      if (!userId) userId = createdUserId;
    }
    let result;
    try {
      result = await ctx.db.signIn(email, password);
    } catch (err) {
      // Cross-isolate race (reaudit 15): a concurrent login for
      // the same DID in another isolate rotated the password
      // after ours, so this sign-in fails despite a valid Privy
      // token. Rotate once more and retry before giving up.
      if (!userId) throw err;
      password = crypto.randomUUID() + crypto.randomUUID();
      await ctx.db.adminSetPassword(userId, password);
      result = await ctx.db.signIn(email, password);
    }
    return { sessionToken: result.accessToken, email: "Privy account" };
  })();
  privyLoginInFlight.set(did, run);
  try { return await run; } finally { privyLoginInFlight.delete(did); }
}
async function signOut(ctx: Ctx) {
  if (ctx.sessionToken) await ctx.db.signOut(ctx.sessionToken);
  return { ok: true };
}

async function getAccount(ctx: Ctx) {
  if (ctx.user) {
    return {
      enabled: true, state: "visitor" as const, kind: "visitor" as const,
      // Never return the synthetic privy+<hash>@inksentinel.xyz
      // address: it is an internal account identifier (derived from
      // the DID), not a mailbox the user owns or should share.
      name: "", email: "Privy account", canWrite: true, isOwner: false,
      sessionInvalid: false,
    };
  }
  return {
    enabled: true, state: "guest" as const, kind: "none" as const,
    name: "", email: "", canWrite: false, isOwner: false,
    sessionInvalid: ctx.sessionInvalid,
  };
}

async function setAccountsEnabled() {
  // Domain deployment: Supabase Auth accounts are always on; there
  // is no owner toggle. Kept for client compatibility.
  return {
    enabled: true,
    detail: "Accounts are always on for the domain deployment (Supabase Auth).",
  };
}

// ------------------------------------------------------------ prefs + rules

interface PrefsRevision { from: number; prefs: AlertPrefs }

function sanitizePrefs(raw: Partial<AlertPrefs> | null | undefined): AlertPrefs {
  const clamp = (v: unknown, lo: number, hi: number, fallback: number) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  };
  return {
    scoreMove: clamp(raw?.scoreMove, 0, 50, DEFAULT_PREFS.scoreMove),
    liquidityDropPct: clamp(raw?.liquidityDropPct, 0, 90, DEFAULT_PREFS.liquidityDropPct),
    bandChange: raw?.bandChange !== false,
    feeChange: raw?.feeChange !== false,
    hookChange: raw?.hookChange !== false,
    newCreatorLaunch: raw?.newCreatorLaunch !== false,
  };
}

function sanitizeRuleConfig(raw: Partial<RuleConfig> | null | undefined): RuleConfig {
  const clamp = (v: unknown, hi: number) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(0, n)) : 0;
  };
  return {
    scoreMove: clamp(raw?.scoreMove, 50),
    liquidityDropPct: clamp(raw?.liquidityDropPct, 90),
    bandChange: raw?.bandChange === true,
    feeChange: raw?.feeChange === true,
    hookChange: raw?.hookChange === true,
    coverageChange: raw?.coverageChange === true,
    newCreatorLaunch: raw?.newCreatorLaunch === true,
    bandWorsensOnly: raw?.bandWorsensOnly === true,
    feeRiseOnly: raw?.feeRiseOnly === true,
    scoreRiseOnly: raw?.scoreRiseOnly === true,
  };
}

async function loadPrefs(ctx: Ctx, userId: string): Promise<{
  prefs: AlertPrefs; history: PrefsRevision[];
}> {
  const rows = await ctx.db.select<Row>(
    "preferences",
    `select=key,value&${eq("user_id", userId)}`
      + "&key=in.(alertPrefs,alertPrefsHistory)",
  );
  const map = new Map(rows.map((r) => [String(r.key), String(r.value)]));
  let prefs = { ...DEFAULT_PREFS };
  let history: PrefsRevision[] = [];
  try {
    if (map.get("alertPrefs")) prefs = sanitizePrefs(JSON.parse(map.get("alertPrefs")!));
  } catch { /* keep defaults */ }
  try {
    const parsed = JSON.parse(map.get("alertPrefsHistory") ?? "[]") as PrefsRevision[];
    if (Array.isArray(parsed)) {
      history = parsed
        .filter((r) => typeof r?.from === "number" && r.prefs)
        .map((r) => ({ from: r.from, prefs: sanitizePrefs(r.prefs) }))
        .sort((a, b) => a.from - b.from);
    }
  } catch { /* keep empty */ }
  return { prefs, history };
}

function prefsAt(
  history: PrefsRevision[], current: AlertPrefs, at: number,
): AlertPrefs {
  let result = history[0]?.prefs ?? current;
  for (const revision of history) {
    if (revision.from <= at) result = revision.prefs;
    else break;
  }
  return result;
}

interface LoadedRule {
  address: string; preset: string; config: RuleConfig;
  revisions: RuleRevision[]; pauses: PauseInterval[];
  active: boolean; pausedAt: number | null; deletedAt: number | null;
  createdAt: number; updatedAt: number;
}

function mapRule(r: Row): LoadedRule {
  const revisionsRaw = Array.isArray(r.revisions) ? r.revisions : [];
  const pausesRaw = Array.isArray(r.pauses) ? r.pauses : [];
  return {
    address: String(r.address),
    preset: String(r.preset ?? "custom"),
    config: sanitizeRuleConfig(r.config as Partial<RuleConfig>),
    revisions: revisionsRaw
      .filter((x: Row) => typeof x?.from === "number" && x.config)
      .map((x: Row) => ({ from: x.from, config: sanitizeRuleConfig(x.config) }))
      .sort((a: RuleRevision, b: RuleRevision) => a.from - b.from),
    pauses: pausesRaw.filter((x: Row) => typeof x?.from === "number"),
    active: r.active === true,
    pausedAt: r.paused_at == null ? null : num(r.paused_at),
    deletedAt: r.deleted_at == null ? null : num(r.deleted_at),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  };
}

async function loadRules(ctx: Ctx, userId: string): Promise<LoadedRule[]> {
  const rows = await ctx.db.selectAll<Row>(
    "alert_rules",
    "select=address,preset,config,revisions,pauses,active,paused_at,"
      + `deleted_at,created_at,updated_at&${eq("user_id", userId)}&order=address.asc`,
  );
  return rows.map(mapRule);
}

function resolvePrefs(
  rule: LoadedRule | undefined,
  history: PrefsRevision[],
  current: AlertPrefs,
  at: number,
): AlertPrefs | null {
  if (!rule || at < rule.createdAt) return prefsAt(history, current, at);
  if (rule.deletedAt != null && at >= rule.deletedAt) {
    return prefsAt(history, current, at);
  }
  if (inGlobalInterval(rule.pauses, at)) return prefsAt(history, current, at);
  if (inPause(rule.pauses, at)) return null;
  return configAt(rule.revisions, at);
}

// ------------------------------------------------------------ watchlist

async function toggleWatch(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const address = cleanAddress(args.address);
  const watch = args.watch === true;
  const nowMs = Date.now();
  const existing = await ctx.db.select<Row>(
    "watches",
    `select=*&${eq("user_id", user.id)}&${eq("address", address)}`,
  );
  if (existing[0]) {
    if (watch && existing[0].watched !== true)
      await assertWatchCapacity(ctx, user.id,
        { addingWatched: true, creatingRow: false });
    await ctx.db.patch(
      "watches",
      `${eq("user_id", user.id)}&${eq("address", address)}`,
      {
        watched: watch,
        ...(watch && existing[0].watched !== true
          ? { added_at_ms: nowMs }
          : {}),
      },
    );
  } else {
    await assertWatchCapacity(ctx, user.id,
      { addingWatched: watch, creatingRow: true });
    await ctx.db.insert("watches", {
      user_id: user.id, address, watched: watch, note: "", added_at_ms: nowMs,
    });
  }
  return { address, watched: watch };
}

async function setWatchNote(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const address = cleanAddress(args.address);
  const note = String(args.note ?? "").slice(0, 2000);
  const existing = await ctx.db.select<Row>(
    "watches",
    `select=*&${eq("user_id", user.id)}&${eq("address", address)}`,
  );
  if (existing[0]) {
    // Note edits must not silently re-watch or reset the alert
    // backfill window (added_at_ms).
    await ctx.db.patch(
      "watches",
      `${eq("user_id", user.id)}&${eq("address", address)}`,
      { note },
    );
  } else {
    await assertWatchCapacity(ctx, user.id,
      { addingWatched: true, creatingRow: true });
    await ctx.db.insert("watches", {
      user_id: user.id, address, watched: true, note, added_at_ms: Date.now(),
    });
  }
  return { address, note };
}

// ------------------------------------------------------------ alerts

async function getAlerts(ctx: Ctx) {
  const snapshot = await snapshotMeta(ctx);
  const nowSec = Math.floor(Date.now() / 1000);
  const dayStartUtc = Math.floor(nowSec / 86400) * 86400;
  if (!ctx.user) {
    return {
      isOwner: false, hasAccount: false, accountsEnabled: true,
      prefs: { ...DEFAULT_PREFS }, alerts: [], totalAlerts: 0,
      unreadCount: 0, watchCount: 0,
      stats: {
        watching: 0, activeRules: 0, eventsToday: 0,
        priorityToday: 0, dayStartUtc,
      },
      rules: [], watched: [], snapshot,
      publication: snapshot.publication,
    };
  }
  const user = ctx.user;
  const [{ prefs, history }, watchRows, rules] = await Promise.all([
    loadPrefs(ctx, user.id),
    ctx.db.selectAll<Row>(
      "watches",
      `select=address,added_at_ms&${eq("user_id", user.id)}&watched=eq.true&order=address.asc`,
    ),
    loadRules(ctx, user.id),
  ]);
  const watched = watchRows.map((w) => String(w.address));
  const watchedSince = new Map(watchRows.map((w) => [
    String(w.address), Math.ceil(num(w.added_at_ms) / 1000),
  ]));
  const rulesByAddress = new Map(rules.map((r) => [r.address, r]));
  const alerts: MonitorEvent[] = [];
  const creatorSources = new Map<string, string[]>();
  const pointsByAddress = new Map<string, SnapshotPoint[]>();
  const launchByAddress = new Map<string, LaunchRow>();

  if (watched.length) {
    const sinceBucket = hourBucket(nowSec) - 24 * 14;
    // Chunked by address batch (reaudit 8): 149 watched launches
    // with full 14-day history crossed the 50k selectAll ceiling
    // and the alerts page 500ed. 40 x 337 buckets is ~13.5k rows
    // per read; the watch cap is 500.
    // 4 chunk workers in parallel (reaudit 13): sequential
    // chunks stacked round-trips for large watchlists. Results
    // assemble in batch order, so row order is unchanged.
    const batches: string[][] = [];
    for (let i = 0; i < watched.length; i += 40)
      batches.push(watched.slice(i, i + 40));
    const chunkRows = new Array<{ snaps: Row[]; launches: Row[] }>(
      batches.length);
    let nextBatch = 0;
    await Promise.all(Array.from(
      { length: Math.min(4, batches.length) }, async () => {
        while (nextBatch < batches.length) {
          const idx = nextBatch++;
          const batch = batches[idx]!;
          const [snaps, launches] = await Promise.all([
            ctx.db.selectAll<Row>(
              "launch_snapshots",
              `select=${SNAPSHOT_COLS}&${inList("address", batch)}`
                + `&hour_bucket=gte.${sinceBucket}&order=hour_bucket.asc,address.asc`,
            ),
            ctx.db.selectAll<Row>(
              "launches", `select=${LAUNCH_COLS}&${inList("address", batch)}&order=address.asc`,
            ),
          ]);
          chunkRows[idx] = { snaps, launches };
        }
      }));
    const snapRows: Row[] = chunkRows.flatMap((c) => c.snaps);
    const launchRows: Row[] = chunkRows.flatMap((c) => c.launches);
    for (const r of snapRows) {
      const point = toPoint(r);
      const list = pointsByAddress.get(point.address) ?? [];
      list.push(point);
      pointsByAddress.set(point.address, list);
      if (point.creator) {
        const sources = creatorSources.get(point.creator) ?? [];
        if (!sources.includes(point.address)) sources.push(point.address);
        creatorSources.set(point.creator, sources);
      }
    }
    for (const [address, list] of pointsByAddress) {
      const rule = rulesByAddress.get(address);
      alerts.push(...seriesEventsResolved(
        list.filter((p) => p.capturedAt >= (watchedSince.get(address) ?? Infinity)),
        (at) => resolvePrefs(rule, history, prefs, at),
      ).filter((e) => e.kind !== "unverified"));
    }
    for (const r of launchRows) {
      const launch = mapLaunch(r);
      launchByAddress.set(launch.address, launch);
      if (launch.creator) {
        const sources = creatorSources.get(launch.creator) ?? [];
        if (!sources.includes(launch.address)) sources.push(launch.address);
        creatorSources.set(launch.creator, sources);
      }
    }
  }

  if (creatorSources.size) {
    const since = nowSec - 14 * 24 * 3600;
    // Server limit before the slice: only the newest 100 can show.
    const fresh = (await ctx.db.select<Row>(
      "launches",
      `select=${LAUNCH_COLS}&${inList("creator", [...creatorSources.keys()])}`
        + `&launched_at=gt.${since}&order=launched_at.desc&limit=100`,
    )).map(mapLaunch);
    const watchedSet = new Set(watched);
    for (const launch of fresh) {
      if (watchedSet.has(launch.address)) continue;
      const sources = creatorSources.get(launch.creator) ?? [];
      const governed = sources.some((address) => {
        if (launch.launchedAt > nowSec
            || launch.launchedAt < (watchedSince.get(address) ?? Infinity)) {
          return false;
        }
        const effective = resolvePrefs(
          rulesByAddress.get(address), history, prefs, launch.launchedAt,
        );
        return effective?.newCreatorLaunch === true;
      });
      if (!governed) continue;
      alerts.push({
        address: launch.address, name: launch.name, ticker: launch.ticker,
        at: launch.launchedAt, kind: "creator", severity: "info",
        title: "New launch from a watched creator",
        detail: `$${launch.ticker} was listed. Latest observed risk index ${launch.score} (${launch.band}). Creator history is evidence to investigate, not proof of intent.`,
        evidence: [
          ...(launch.creatorLaunches > 0 ? [{
            label: "Creator launches in snapshot",
            before: "Unknown",
            after: String(launch.creatorLaunches),
          }] : []),
          {
            label: "Latest observed risk index",
            before: "-", after: `${launch.score} (${launch.band})`,
          },
        ],
      });
    }
  }

  const grouped = groupEvents(alerts);
  // Only reads inside the 14-day event window can match a
  // grouped event; older read rows are dead weight per poll.
  const readRows = await ctx.db.selectAll<Row>(
    "alert_reads",
    `select=event_key&${eq("user_id", user.id)}`
      + `&read_at=gte.${nowSec - 14 * 24 * 3600}&order=event_key.asc`,
  );
  const readKeys = new Set(readRows.map((r) => String(r.event_key)));
  // Anti-backfill: grouped covers 14 days of history on every poll, so
  // only fresh, still-unread events may enter the outbox. Turning the
  // switch on (or returning after an absence) must not deliver history;
  // older events remain visible in the feed/history below.
  void enqueueAlertOutbox(
    ctx, user.id,
    selectFreshAlertEvents(grouped.filter((g) => !readKeys.has(g.key)), nowSec),
  );
  const withRead = grouped.map((g) => ({ ...g, read: readKeys.has(g.key) }));
  const today = withRead.filter((g) => g.at >= dayStartUtc);
  const liveRules = rules.filter((r) => r.deletedAt == null);
  const nameOf = (address: string) => {
    const launch = launchByAddress.get(address);
    const points = pointsByAddress.get(address);
    const last = points?.[points.length - 1];
    return {
      name: launch?.name ?? last?.name ?? "Watched launch",
      ticker: launch?.ticker ?? last?.ticker ?? "?",
    };
  };

  return {
    isOwner: false, hasAccount: true, accountsEnabled: true, prefs,
    alerts: withRead.slice(0, 200),
    totalAlerts: withRead.length,
    unreadCount: withRead.filter((g) => !g.read).length,
    watchCount: watched.length,
    stats: {
      watching: watched.length,
      activeRules: liveRules.filter(
        (r) => r.active && watchedSince.has(r.address),
      ).length,
      eventsToday: today.length,
      priorityToday: today.filter((g) => g.priority !== "notice").length,
      dayStartUtc,
    },
    rules: liveRules.map((r) => ({
      address: r.address, ...nameOf(r.address),
      preset: r.preset, active: r.active, config: r.config,
      summary: summarizeRule(r.config),
      createdAt: r.createdAt, updatedAt: r.updatedAt,
      revisionCount: r.revisions.length,
    })).sort((a, b) => a.name.localeCompare(b.name)),
    watched: watched.map((address) => {
      const launch = launchByAddress.get(address);
      const points = pointsByAddress.get(address) ?? [];
      const rule = rulesByAddress.get(address);
      const live = rule && rule.deletedAt == null ? rule : undefined;
      // Compare the last two observations whatever the bucket gap,
      // as getMonitor/getDataHealth do; requiring adjacent buckets
      // read as "only one comparable observation" after any missed
      // refresh. The UI labels the pair's actual capture times.
      const prev = points[points.length - 2];
      const curr = points[points.length - 1];
      const feeText = (bps: number | null) => bps == null
        ? "Unknown" : `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
      const settingRows = prev && curr ? [
        {
          label: "Effective fee",
          before: feeText(prev.effectiveFeeBps), after: feeText(curr.effectiveFeeBps),
        },
        ...["antiSnipe", "antiMev", "maxTx", "backedFloor", "dynamicFees", "customHook"]
          .map((key) => ({
            label: HOOK_LABELS[key] ?? key,
            before: prev.hooks[key] === true ? "On" : prev.hooks[key] === false ? "Off" : "Unknown",
            after: curr.hooks[key] === true ? "On" : curr.hooks[key] === false ? "Off" : "Unknown",
          })),
        {
          label: "Evolve",
          before: prev.evolve ? "On" : "Off", after: curr.evolve ? "On" : "Off",
        },
        {
          label: "Gated buys",
          before: prev.gatedBuy ? "On" : "Off", after: curr.gatedBuy ? "On" : "Off",
        },
        ...hookChangeRows(prev, curr).filter((r) =>
          !["Evolve", "Gated buys"].includes(r.label)
          && !["Anti-snipe", "Anti-MEV", "Max tx", "Backed floor", "Dynamic fees", "Custom hook"].includes(r.label)),
      ] : [];
      const overlay = launch ? overlayLaunch(launch, points) : null;
      return {
        address, ...nameOf(address),
        score: overlay?.score ?? curr?.score ?? null,
        band: overlay?.band ?? curr?.band ?? "",
        coverage: launch?.coverage ?? curr?.coverage ?? null,
        hasRule: live != null,
        rulePreset: live?.preset ?? "",
        ruleActive: live?.active === true,
        comparison: prev && curr
          ? {
              state: "compared" as const,
              fromAt: prev.capturedAt, toAt: curr.capturedAt, rows: settingRows,
            }
          : curr
            ? {
                state: "baseline" as const,
                fromAt: 0, toAt: curr.capturedAt, rows: [],
              }
            : { state: "missing" as const, fromAt: 0, toAt: 0, rows: [] },
      };
    }).sort((a, b) => a.name.localeCompare(b.name)),
    snapshot,
    publication: snapshot.publication,
  };
}

async function setAlertPrefs(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const { prefs: oldPrefs, history } = await loadPrefs(ctx, user.id);
  const prefs = sanitizePrefs({
    scoreMove: Math.min(50, Math.max(3, Math.trunc(num(args.scoreMove, 10)))),
    liquidityDropPct: Math.min(90, Math.max(5, Math.trunc(num(args.liquidityDropPct, 30)))),
    bandChange: args.bandChange === true,
    feeChange: args.feeChange === true,
    hookChange: args.hookChange === true,
    newCreatorLaunch: args.newCreatorLaunch === true,
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const nextHistory = history.length
    ? [...history, { from: nowSec, prefs }]
    : [{ from: 0, prefs: oldPrefs }, { from: nowSec, prefs }];
  await ctx.db.upsert("preferences", [
    { user_id: user.id, key: "alertPrefs", value: JSON.stringify(prefs) },
    {
      user_id: user.id, key: "alertPrefsHistory",
      value: JSON.stringify(nextHistory.slice(-200)),
    },
  ], "user_id,key");
  return { prefs };
}

function ruleConfigFromArgs(args: Args): { preset: RulePreset; config: RuleConfig } {
  const preset = (["essential", "strict", "hook-watch", "creator-watch", "custom"]
    .includes(String(args.preset)) ? String(args.preset) : "custom") as RulePreset;
  const config = preset === "custom"
    ? sanitizeRuleConfig(args.config as Partial<RuleConfig>)
    : RULE_PRESETS[preset].config;
  return { preset, config };
}

async function saveAlertRule(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const address = cleanAddress(args.address);
  const { preset, config } = ruleConfigFromArgs(args);
  if (summarizeRule(config).length === 0) {
    throw new Error("Choose at least one condition for this rule.");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const existingRows = await ctx.db.select<Row>(
    "alert_rules",
    `select=*&${eq("user_id", user.id)}&${eq("address", address)}`,
  );
  const existing = existingRows[0] ? mapRule(existingRows[0]) : null;
  if (!existing) {
    // Prefill/save only after verification: a new rule needs a
    // launch in the current Hookit snapshot. An on-chain launch
    // still awaiting indexing gets an honest error, not a rule
    // against unscored data. Editing an existing rule stays allowed
    // if the launch later delists.
    const launchRows = await ctx.db.select<Row>(
      "launches", `select=address&${eq("address", address)}`,
    );
    if (!launchRows[0]) {
      throw new Error("That launch is not in the current Hookit snapshot yet, so an alert cannot be saved for it.");
    }
  }
  // Live cap counts non-deleted rules only; resurrecting a
  // deleted rule re-checks it (reaudit 14: the old !existing
  // gate let tombstone resurrection bypass the cap). The
  // total-row bound applies only when a row is created.
  if (!existing || existing.deletedAt != null) {
    const liveRules = await countRows(ctx, "alert_rules", "address",
      `${eq("user_id", user.id)}&deleted_at=is.null`);
    if (liveRules >= MAX_ALERT_RULES)
      throw new Error("Alert rule limit reached. Delete a rule first.");
    if (!existing) {
      const totalRules = await countRows(ctx, "alert_rules", "address",
        eq("user_id", user.id));
      if (totalRules >= MAX_ALERT_RULE_ROWS)
        throw new Error("Alert rule limit reached. Delete a rule first.");
    }
  }
  if (!existing) {
    await ctx.db.insert("alert_rules", {
      user_id: user.id, address, preset, config,
      revisions: [{ from: nowSec, config }],
      active: true, paused_at: null, pauses: [], deleted_at: null,
      created_at: nowSec, updated_at: nowSec,
    });
  } else if (existing.deletedAt != null) {
    // Recreated after delete: the gap was governed by global prefs.
    const pauses = [
      ...existing.pauses,
      { from: existing.deletedAt, to: nowSec, mode: "global" as const },
    ].slice(-MAX_RULE_REVISIONS);
    await ctx.db.patch(
      "alert_rules",
      `${eq("user_id", user.id)}&${eq("address", address)}`,
      {
        preset, config,
        revisions: [...existing.revisions, { from: nowSec, config }].slice(-MAX_RULE_REVISIONS),
        active: true, paused_at: null, pauses, deleted_at: null,
        created_at: nowSec, updated_at: nowSec,
      },
    );
  } else {
    const remainsPaused = !existing.active;
    await ctx.db.patch(
      "alert_rules",
      `${eq("user_id", user.id)}&${eq("address", address)}`,
      {
        preset, config,
        revisions: [...existing.revisions, { from: nowSec, config }].slice(-MAX_RULE_REVISIONS),
        active: !remainsPaused,
        paused_at: remainsPaused ? existing.pausedAt : null,
        deleted_at: null, updated_at: nowSec,
      },
    );
  }
  return { address, preset };
}

async function setAlertRulePaused(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const address = cleanAddress(args.address);
  const paused = args.paused === true;
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = await ctx.db.select<Row>(
    "alert_rules",
    `select=*&${eq("user_id", user.id)}&${eq("address", address)}`,
  );
  const row = rows[0] ? mapRule(rows[0]) : null;
  if (!row || row.deletedAt != null) throw new Error("That rule no longer exists.");
  if (paused === !row.active) return { address, active: row.active };
  let pauses = row.pauses;
  if (paused && row.active) {
    // Bounded history: toggling pause must not grow the JSONB forever.
    pauses = [...pauses.slice(-199), { from: nowSec, to: null }];
  } else if (!paused) {
    pauses = pauses.map((p) => p.to == null && p.mode !== "global"
      ? { ...p, to: nowSec }
      : p);
  }
  await ctx.db.patch(
    "alert_rules",
    `${eq("user_id", user.id)}&${eq("address", address)}`,
    {
      active: !paused,
      paused_at: paused ? nowSec : null,
      pauses, updated_at: nowSec,
    },
  );
  return { address, active: !paused };
}

async function deleteAlertRule(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const address = cleanAddress(args.address);
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = await ctx.db.select<Row>(
    "alert_rules",
    `select=*&${eq("user_id", user.id)}&${eq("address", address)}`,
  );
  if (!rows[0]) return { address, deleted: false };
  const row = mapRule(rows[0]);
  if (row.deletedAt != null) return { address, deleted: true };
  const pauses = row.pauses.map((p) => p.to == null && p.mode !== "global"
    ? { ...p, to: nowSec }
    : p);
  await ctx.db.patch(
    "alert_rules",
    `${eq("user_id", user.id)}&${eq("address", address)}`,
    {
      active: false, paused_at: null, pauses,
      deleted_at: nowSec, updated_at: nowSec,
    },
  );
  return { address, deleted: true };
}

async function testAlertRule(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const address = cleanAddress(args.address);
  const { config } = ruleConfigFromArgs(args);
  const summary = summarizeRule(config);
  const [points, ruleRows] = await Promise.all([
    timelineFor(ctx, address),
    ctx.db.select<Row>(
      "alert_rules",
      `select=*&${eq("user_id", user.id)}&${eq("address", address)}`,
    ),
  ]);
  const rule = ruleRows[0] ? mapRule(ruleRows[0]) : null;
  const paused = rule != null && rule.deletedAt == null && !rule.active;
  const curr = points[points.length - 1];
  const prev = points[points.length - 2];
  const nowSec = Math.floor(Date.now() / 1000);
  const delayed = curr != null && (nowSec - curr.capturedAt > 45 * 60 || curr.capturedAt > nowSec);
  if (!curr) {
    return {
      state: "missing" as const, fromAt: 0, toAt: 0,
      delayed: false, paused, matched: [], summary,
    };
  }
  if (!prev || curr.hourBucket !== prev.hourBucket + 1) {
    return {
      state: "baseline" as const, fromAt: 0, toAt: curr.capturedAt,
      delayed, paused, matched: [], summary,
    };
  }
  const { matched, held } = evaluateRule(prev, curr, config);
  return {
    state: matched.length
      ? "matched" as const
      : held ? "held" as const : "no-match" as const,
    fromAt: prev.capturedAt, toAt: curr.capturedAt,
    delayed, paused, matched, summary,
  };
}

async function markAlertsRead(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  // Event keys are server-shaped (address:bucket:kind and friends):
  // reject anything outside that charset instead of storing junk.
  const keys = Array.isArray(args.keys)
    ? [...new Set(args.keys.map((k: unknown) => String(k))
        .filter((k: string) => /^[A-Za-z0-9:._|-]{1,200}$/.test(k)))].slice(0, 500)
    : [];
  if (keys.length === 0) return { marked: 0 };
  const nowSec = Math.floor(Date.now() / 1000);
  await ctx.db.upsert(
    "alert_reads",
    keys.map((event_key) => ({ user_id: user.id, event_key, read_at: nowSec })),
    "user_id,event_key",
  );
  // Bound read-state storage like saved reports: keep the newest
  // MAX_ALERT_READS rows, prune only the excess page.
  const excessRows = await ctx.db.select<Row>(
    "alert_reads",
    `select=event_key&${eq("user_id", user.id)}`
      + `&order=read_at.desc,event_key.desc&limit=1000&offset=${MAX_ALERT_READS}`,
  );
  // Chunked (reaudit 15): 1,000 excess keys of up to 200 chars in
  // one inList made a >200k-char DELETE URL that gateways reject,
  // so the prune always failed and alert_reads grew unbounded.
  const excessKeys = excessRows.map((r) => String(r.event_key));
  for (let i = 0; i < excessKeys.length; i += 50) {
    await ctx.db.delete(
      "alert_reads",
      `${eq("user_id", user.id)}&${inList("event_key", excessKeys.slice(i, i + 50))}`,
    );
  }
  return { marked: keys.length };
}

// ------------------------------------------------------------ reports + data

async function saveReport(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const { row, markdown, score, band } = await reportFor(
    ctx, cleanAddress(args.address),
  );
  const createdAt = Math.floor(Date.now() / 1000);
  const inserted = await ctx.db.insert<Row>("saved_reports", {
    user_id: user.id, address: row.address, name: row.name,
    ticker: row.ticker, score, band, markdown, created_at: createdAt,
  });
  // Bound storage per account: keep the newest 200 saved reports.
  // Fetch only the excess rows (offset past the keep window) instead
  // of every saved report, so saving stays one bounded query.
  const excessRows = await ctx.db.select<Row>(
    "saved_reports",
    `select=id&${eq("user_id", user.id)}&order=created_at.desc,id.desc&limit=1000&offset=200`,
  );
  const excess = excessRows.map((r) => String(r.id));
  // Chunked like markAlertsRead (reaudit 15): one inList URL for
  // 1,000 ids risks gateway URI limits and a prune that never runs.
  for (let i = 0; i < excess.length; i += 100) {
    await ctx.db.delete(
      "saved_reports",
      `${eq("user_id", user.id)}&${inList("id", excess.slice(i, i + 100))}`,
    );
  }
  return { id: num(inserted[0]?.id), markdown, createdAt };
}

async function listReports(ctx: Ctx) {
  if (!ctx.user) return { isOwner: false, hasAccount: false, reports: [] };
  const rows = await ctx.db.select<Row>(
    "saved_reports",
    `select=id,address,name,ticker,score,band,created_at`
      + `&${eq("user_id", ctx.user.id)}&order=created_at.desc,id.desc&limit=50`,
  );
  return {
    isOwner: false, hasAccount: true,
    reports: rows.map((r) => ({
      id: num(r.id), address: String(r.address), name: String(r.name),
      ticker: String(r.ticker), score: num(r.score), band: r.band,
      createdAt: num(r.created_at),
    })),
  };
}

async function getReport(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const id = Math.trunc(num(args.id));
  const rows = await ctx.db.select<Row>(
    "saved_reports",
    `select=id,address,name,ticker,markdown,created_at`
      + `&${eq("user_id", user.id)}&${eq("id", id)}`,
  );
  const r = rows[0];
  return {
    report: r
      ? {
          id: num(r.id), address: String(r.address), name: String(r.name),
          ticker: String(r.ticker), markdown: String(r.markdown),
          createdAt: num(r.created_at),
        }
      : null,
  };
}

async function deleteReport(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const id = Math.trunc(num(args.id));
  await ctx.db.delete(
    "saved_reports", `${eq("user_id", user.id)}&${eq("id", id)}`,
  );
  return { deleted: true };
}

async function exportMyData(ctx: Ctx) {
  const user = requireUser(ctx);
  requireFreshSession(ctx);
  // No catch-to-null (reaudit 16): a partial export read as
  // complete could precede deleteMyData and lose data forever.
  const proWallet = await verifiedWalletLink(ctx, user.id);
  const proWorkspace = await readWorkspace(ctx, user.id);
  const [watches, rules, prefs, reports] = await Promise.all([
    ctx.db.selectAll<Row>("watches", `select=*&${eq("user_id", user.id)}&order=address.asc`),
    loadRules(ctx, user.id),
    loadPrefs(ctx, user.id),
    ctx.db.selectAll<Row>(
      "saved_reports",
      `select=id,address,name,ticker,score,band,markdown,created_at`
        + `&${eq("user_id", user.id)}&order=created_at.desc,id.desc`,
    ),
  ]);
  return {
    json: JSON.stringify({
      exportedAt: new Date().toISOString(),
      complete: true,
      watchlist: watches.map((w) => ({
        address: String(w.address), watched: w.watched === true,
        note: String(w.note ?? ""), addedAtMs: num(w.added_at_ms),
      })),
      alertPrefs: prefs.prefs,
      proWalletLink: proWallet && parseWallet(proWallet.wallet)
        ? {
          wallet: parseWallet(proWallet.wallet),
          linkedAtMs: typeof proWallet.linkedAtMs === "number"
            ? proWallet.linkedAtMs : null,
        }
        : null,
      proWorkspace,
      alertRules: rules.filter((r) => r.deletedAt == null).map((r) => ({
        address: r.address, preset: r.preset, config: r.config,
        active: r.active, createdAt: r.createdAt, updatedAt: r.updatedAt,
      })),
      savedReports: reports.map((r) => ({
        id: num(r.id), address: String(r.address), name: String(r.name),
        ticker: String(r.ticker), score: num(r.score), band: r.band,
        markdown: String(r.markdown), createdAt: num(r.created_at),
      })),
    }, null, 2),
  };
}

async function deleteMyData(ctx: Ctx) {
  const user = requireUser(ctx);
  requireFreshSession(ctx);
  // Private rows cascade from auth.users; delete the account itself.
  await ctx.db.deleteUser(user.id);
  return { deleted: true };
}

// ------------------------------------------- pre-launch token config
/** Public, read-only launch config + server clock. The persisted
 *  record is live (grantPro open; acceptBurns and
 *  monthlyFallback closed) and publicLaunchConfig is the only
 *  projection clients see. Core scanner reads never depend on it. */
async function loadLaunchRecord(ctx: Ctx): Promise<LaunchAdminRecord> {
  const rows = await ctx.db.select<Row>(
    "meta", `select=value&${eq("key", LAUNCH_RECORD_META_KEY)}`);
  if (!rows[0]) return CURRENT_LAUNCH_RECORD;
  return parsePersistedLaunchRecord(String(rows[0].value));
}

async function getTokenLaunch(ctx: Ctx) {
  try {
    const record = await loadLaunchRecord(ctx);
    return {
      config: publicLaunchConfig(record), serverNowMs: Date.now(),
      status: "ready" as const,
    };
  } catch {
    // Persisted record unreadable/invalid: say unavailable instead of
    // dressing a stale shipped schedule up as current truth.
    return {
      config: structuredClone(PENDING_LAUNCH_CONFIG),
      serverNowMs: Date.now(), status: "unavailable" as const,
    };
  }
}

/** Persisted owner approval for the launch config. Allowlist-only
 *  (TOKEN_ADMIN_USER_IDS; unset = nobody), revision-checked, audited
 *  in the meta table (no migration). A timestamp alone authorizes
 *  nothing; gate/live transitions need evidence digests enforced by
  applyLaunchChange, and rollback never reopens burns/fallback. */
/** Session age from the verified token's iat claim. The token was
 *  already verified against Supabase Auth in dispatch; this only
 *  reads its issue time so admin gate changes require a recent
 *  sign-in, not merely a client-supplied confirmation boolean a
 *  stolen hour-old session could also send (2026-12-30 reaudit). */
function sessionAgeMs(ctx: Ctx): number {
  try {
    const payload = ctx.sessionToken?.split(".")[1] ?? "";
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const iat = Number((JSON.parse(json) as Row).iat);
    if (!Number.isFinite(iat) || iat <= 0) return Infinity;
    const age = Date.now() - iat * 1000;
    // A future iat is not freshness (reaudit 5).
    return age < -60_000 ? Infinity : Math.max(0, age);
  } catch { return Infinity; }
}

/** Sensitive account actions (export, delete, wallet link/unlink)
 *  require a session issued within 10 minutes, same bar as admin
 *  gate changes: a stolen older session must not exfiltrate data,
 *  delete the account, or swap the linked Pro wallet (reaudit 5). */
function requireFreshSession(ctx: Ctx): void {
  if (sessionAgeMs(ctx) > 10 * 60_000)
    throw new Error(
      "Sign in again to confirm this action, then retry within 10 minutes.");
}

async function tokenLaunchAdmin(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const admins = String(ctx.env.TOKEN_ADMIN_USER_IDS ?? "").split(",")
    .map((x) => x.trim()).filter(Boolean);
  if (!admins.includes(user.id)) throw new Error("Not authorized.");
  if (args.freshAdminConfirmation !== true
      || sessionAgeMs(ctx) > 10 * 60_000)
    throw new Error("Fresh admin confirmation required. Sign in again, then retry within 10 minutes.");
  const current = await loadLaunchRecord(ctx);
  const adminCtx = {
    isAuthorizedAdmin: true, actorId: user.id,
    expectedRevision: num(args.expectedRevision, -1),
    reauthenticated: true, now: Date.now(),
  };
  const action = String(args.action ?? "change");
  let next: LaunchAdminRecord;
  if (action === "change") {
    const patch = (args.patch ?? {}) as LaunchPatch;
    // Hard env blocks (reaudit 5): the evidence digest in a patch
    // is self-asserted, so one compromised fresh admin session
    // must not open burns/fallback or swap the official contract.
    // Each needs its own owner-set env approval in Cloudflare
    // Pages first; unset means blocked, never default-open.
    if (patch.gates?.acceptBurns === true
        && ctx.env.INKSENTINEL_BURNS_APPROVED !== "true")
      throw new Error("Burns are not approved to open.");
    if (patch.gates?.monthlyFallback === true
        && ctx.env.INKSENTINEL_FALLBACK_APPROVED !== "true")
      throw new Error("Monthly fallback is not approved to open.");
    if (patch.contract !== undefined
        && patch.contract !== current.config.contract
        && ctx.env.INKSENTINEL_CONTRACT_CHANGE_APPROVED !== "true")
      throw new Error("Contract change is not approved.");
    next = applyLaunchChange(current, patch, adminCtx);
  } else if (action === "pause") {
    next = emergencyPauseLaunch(current, adminCtx,
      typeof args.message === "string" ? args.message : undefined);
  } else if (action === "rollback") {
    // Reaudit 8: rollback must not swap the official contract
    // around the env approval the change path enforces.
    if (current.previous
        && current.previous.contract !== current.config.contract
        && ctx.env.INKSENTINEL_CONTRACT_CHANGE_APPROVED !== "true")
      throw new Error("Contract change is not approved.");
    next = rollbackLaunch(current, adminCtx);
  } else {
    throw new Error("Unknown launch action.");
  }
  // Audit snapshot first under a revision-only key (reaudit 15):
  // the insert is the compare-and-swap. Two concurrent changes
  // from the same revision both target revision+1; with a content
  // hash in the key they never collided and the later upsert
  // silently overwrote the first (an emergency pause could be
  // undone by a stale change). Now the second, different body
  // collides, fails the value comparison below, and is rejected
  // before the record upsert. An identical retry still proceeds.
  const body = JSON.stringify(next);
  const auditKey = `${LAUNCH_RECORD_META_KEY}:audit:${next.config.revision}`;
  try {
    await ctx.db.insert("meta", { key: auditKey, value: body });
  } catch {
    const rows = await ctx.db.select<Row>(
      "meta", `select=value&${eq("key", auditKey)}`);
    const stored = rows[0] ? String(rows[0].value) : null;
    if (stored !== body) {
      // Reaudit 16: if a previous attempt inserted the audit row
      // but its record upsert failed, the record is still at the
      // expected revision and every retry collided forever,
      // wedging even emergency pause. Complete that interrupted
      // publish with the stored (first writer) body, then reject
      // so the admin re-reads state before acting again.
      let recovered = false;
      if (stored) {
        try {
          const parsed = parsePersistedLaunchRecord(stored);
          if (parsed.config.revision === next.config.revision
              && current.config.revision === next.config.revision - 1) {
            await ctx.db.upsert("meta",
              { key: LAUNCH_RECORD_META_KEY, value: stored }, "key");
            recovered = true;
          }
        } catch { /* stored body invalid: plain rejection below */ }
      }
      void recovered;
      throw new Error("Launch configuration change rejected");
    }
  }
  await ctx.db.upsert("meta",
    { key: LAUNCH_RECORD_META_KEY, value: body }, "key");
  return {
    revision: next.config.revision, state: next.config.state,
    config: publicLaunchConfig(next),
  };
}


// --------------------------------------- pro eligibility (read-only)
/** Public read-only balance check against the verified live
 *  contract. Grants nothing by itself and asks for no signature;
 *  Pro access is rechecked server-side on every workspace edit.
 *  Unknown RPC state = error, never a guessed balance. */
async function checkProEligibility(ctx: Ctx, args: Args) {
  const wallet = parseWallet(args.wallet);
  if (!wallet) throw new Error("Enter a valid EVM wallet address.");
  return fetchProEligibility(ctx, wallet);
}

async function rpcCallRaw(
  rpc: string, method: string, params: unknown[],
): Promise<unknown> {
  const res = await fetch(rpc, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(6_500),
  });
  // Bounded body (reaudit 13): results here are short hex
  // strings or one block header; anything past 64KB is a
  // poisoned provider response.
  const body = await readCappedJson(res, 64 * 1024) as
    { result?: unknown; error?: unknown } | null;
  if (!res.ok || !body || body.error || body.result === undefined)
    throw new Error("rpc");
  return body.result;
}

async function rpcCall(rpc: string, method: string, params: unknown[]) {
  const result = await rpcCallRaw(rpc, method, params);
  if (typeof result !== "string" || result.length > 4096)
    throw new Error("rpc");
  return result;
}

// Pro eligibility caches (reaudit 13). Chain id + decimals are
// immutable per contract+provider: cached 1h after a validated
// dual-provider read. Balance+block cached 15s per
// wallet+contract with inflight dedupe, so page loads firing
// status/workspace/wallet together share one dual-RPC read.
// Gate fields are NEVER cached: proGateOpen/burnsGateOpen are
// recomputed from the freshly loaded launch record and pause
// switch on every request, and evaluateProBalance runs per
// request on the cached balance. Dual-RPC agreement is
// unchanged on every cache miss.
const proStaticCache = new Map<string, { at: number }>();
const proBalanceCache = new Map<string, {
  at: number; balance: bigint; block: number; blockTs: number;
  checkedAtMs: number;
}>();
const proBalanceInflight = new Map<string, Promise<{
  balance: bigint; block: number; blockTs: number; checkedAtMs: number;
}>>();
const PRO_STATIC_TTL_MS = 60 * 60_000;
const PRO_BALANCE_TTL_MS = 15_000;
// Common-block freshness bound (reaudit 14): heads within 8
// blocks of each other prove the providers agree, not that
// either is current; both can lag/freeze together and a
// drained wallet would keep reading its old balance. The
// common block's timestamp must be at most 3 minutes old
// (and not implausibly future-dated), checked on every read
// and again before a cached balance is reused.
const PRO_BLOCK_MAX_AGE_SEC = 180;

async function proBalanceRead(
  contract: string, wallet: string,
): Promise<{
  balance: bigint; block: number; blockTs: number; checkedAtMs: number;
}> {
  const rpcs = [INK_RPC, INK_RPC_SECONDARY];
  const heads = await Promise.all(
    rpcs.map((r) => rpcCall(r, "eth_blockNumber", [])));
  const nums = heads.map((h) => Number(BigInt(h)));
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)
      || Math.abs(nums[0]! - nums[1]!) > 8) throw new Error("rpc");
  const block = Math.min(...nums);
  const blockHex = "0x" + block.toString(16);
  const data = "0x70a08231" + wallet.slice(2).padStart(64, "0");
  const needStatic = rpcs.filter((r) => {
    const hit = proStaticCache.get(`${contract}|${r}`);
    return !hit || Date.now() - hit.at >= PRO_STATIC_TTL_MS;
  });
  const [balances, statics, blocks] = await Promise.all([
    Promise.all(rpcs.map((r) => rpcCall(r, "eth_call",
      [{ to: contract, data }, blockHex]))),
    // Validate chain+decimals on any provider whose static
    // cache is cold/expired, at the same common block.
    Promise.all(needStatic.map(async (r) => {
      const [chain, decimals] = await Promise.all([
        rpcCall(r, "eth_chainId", []),
        rpcCall(r, "eth_call", [{ to: contract, data: "0x313ce567" }, blockHex]),
      ]);
      return { rpc: r, chain, decimals };
    })),
    // Common-block header from BOTH providers (reaudit 14):
    // timestamp (and hash) must agree and be fresh, below.
    Promise.all(rpcs.map((r) => rpcCallRaw(r, "eth_getBlockByNumber",
      [blockHex, false]))),
  ]);
  const chains = statics.map((x) => x.chain);
  const decimals = statics.map((x) => x.decimals);
  if (chains.some((c) => Number(BigInt(c)) !== 57073)) throw new Error("rpc");
  if (decimals.some((d) => BigInt(d) !== 18n)) throw new Error("rpc");
  for (const x of statics)
    proStaticCache.set(`${contract}|${x.rpc}`, { at: Date.now() });
  if (BigInt(balances[0]!) !== BigInt(balances[1]!)) throw new Error("rpc");
  // Freshness agreement (reaudit 14), fail closed on any
  // malformed header: both providers must return the common
  // block itself, with identical hash and timestamp, and the
  // timestamp must be within the age bound.
  const headers = blocks.map((b) => {
    if (!b || typeof b !== "object" || Array.isArray(b))
      throw new Error("rpc");
    const h = b as Row;
    const hex = (v: unknown, max: number) => typeof v === "string"
      && new RegExp(`^0x[0-9a-fA-F]{1,${max}}$`).test(v) ? v : null;
    const numberHex = hex(h.number, 16);
    const tsHex = hex(h.timestamp, 16);
    const hash = typeof h.hash === "string"
      && /^0x[0-9a-fA-F]{64}$/.test(h.hash) ? h.hash.toLowerCase() : null;
    if (!numberHex || !tsHex || !hash
        || Number(BigInt(numberHex)) !== block) throw new Error("rpc");
    const ts = Number(BigInt(tsHex));
    if (!Number.isSafeInteger(ts) || ts <= 0) throw new Error("rpc");
    return { hash, ts };
  });
  if (headers[0]!.hash !== headers[1]!.hash
      || headers[0]!.ts !== headers[1]!.ts) throw new Error("rpc");
  const blockTs = headers[0]!.ts;
  const blockAgeSec = Math.floor(Date.now() / 1000) - blockTs;
  if (blockAgeSec > PRO_BLOCK_MAX_AGE_SEC || blockAgeSec < -60)
    throw new Error("rpc");
  return {
    balance: BigInt(balances[0]!), block, blockTs,
    checkedAtMs: Date.now(),
  };
}

/** Kit rule: two independent Ink providers must agree on chain,
 *  decimals and balance at a common recent block before any Pro
 *  decision. Disagreement or lag = unavailable, never a guess.
 *  ctx.proMaxAgeMs bounds balance-cache reuse (mutate reauth
 *  sets 5s); joining an inflight read is fresh at completion. */
async function fetchProEligibility(
  ctx: Ctx, wallet: string,
  maxAgeMs: number = ctx.proMaxAgeMs ?? PRO_BALANCE_TTL_MS,
) {
  let record: LaunchAdminRecord;
  try {
    record = await loadLaunchRecord(ctx);
  } catch {
    throw new Error("Token utility is disabled until the verified launch is live.");
  }
  const config = publicLaunchConfig(record);
  if (config.state !== "live" || !config.verifiedLive || !config.contract)
    throw new Error("Token utility is disabled until the verified launch is live.");
  const contract = config.contract;
  try {
    const key = `${wallet}|${contract}`;
    const hit = proBalanceCache.get(key);
    let read: {
      balance: bigint; block: number; blockTs: number; checkedAtMs: number;
    };
    const hitBlockAgeSec = hit
      ? Math.floor(Date.now() / 1000) - hit.blockTs : Infinity;
    if (hit && Date.now() - hit.at < Math.min(maxAgeMs, PRO_BALANCE_TTL_MS)
        && hitBlockAgeSec <= PRO_BLOCK_MAX_AGE_SEC
        && hitBlockAgeSec >= -60) {
      read = hit;
    } else {
      let pending = proBalanceInflight.get(key);
      if (!pending) {
        pending = proBalanceRead(contract, wallet).then((value) => {
          // Bounded cache: expired first, then oldest-inserted.
          if (proBalanceCache.size >= 5_000 && !proBalanceCache.has(key)) {
            const now = Date.now();
            for (const [k, v] of proBalanceCache)
              if (now - v.at >= PRO_BALANCE_TTL_MS) proBalanceCache.delete(k);
            while (proBalanceCache.size >= 5_000) {
              const oldest = proBalanceCache.keys().next().value;
              if (!oldest) break;
              proBalanceCache.delete(oldest);
            }
          }
          proBalanceCache.set(key, { at: Date.now(), ...value });
          return value;
        }).finally(() => {
          if (proBalanceInflight.get(key) === pending)
            proBalanceInflight.delete(key);
        });
        proBalanceInflight.set(key, pending);
      }
      read = await pending;
    }
    // Re-read the launch record after the balance read (reaudit
    // 15): a gate close/pause or contract swap landing during
    // the dual-RPC read must not be answered with the stale
    // pre-read gates. A changed contract invalidates the read.
    const fresh = publicLaunchConfig(await loadLaunchRecord(ctx));
    if (fresh.state !== "live" || !fresh.verifiedLive
        || fresh.contract !== contract)
      throw new Error("Token utility is disabled until the verified launch is live.");
    return {
      wallet, contract, chainId: 57073, block: read.block,
      checkedAtMs: read.checkedAtMs,
      proGateOpen: fresh.gates.grantPro && !proPaused(ctx),
      burnsGateOpen: fresh.gates.acceptBurns,
      ...evaluateProBalance(read.balance),
    };
  } catch {
    throw new Error("Eligibility check unavailable. Try again shortly.");
  }
}

/** Separate server-side Pro kill switch (kit): env pause overrides
 *  the grantPro gate instantly on redeploy; default follows gate. */
function proPaused(ctx: Ctx): boolean {
  // Fail closed on operator typos: "True" or " true " in the
  // Cloudflare env must still pause Pro (reaudit 12).
  return String((ctx.env as Record<string, unknown>).INKSENTINEL_PRO_PAUSED ?? "")
    .trim().toLowerCase() === "true";
}

/** HMAC key for wallet-link records, or null when the configured
 *  secret is empty or implausibly short. Call sites fail closed
 *  on null instead of signing/verifying with an empty string,
 *  which anyone could reproduce (reaudit 12). */
function walletLinkSecret(ctx: Ctx): string | null {
  const secret = ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  return secret.trim().length >= 16 ? secret : null;
}

// ------------------------------------------- pro wallet linking (phase 2)
/** A signed-in account links one wallet by EIP-191 signature proof,
 *  so Pro eligibility is bound to that account instead of a pasted
 *  address anyone could claim. Stored in the existing preferences
 *  table (no migration; cascades on account deletion). Linking
 *  grants no burn credit or spending approval; burns stay closed. */
const PRO_WALLET_KEY = "proWalletLink";
const PRO_CHALLENGE_KEY = "proWalletChallenge";

async function readPref(ctx: Ctx, userId: string, key: string): Promise<Row | null> {
  const rows = await ctx.db.select<Row>("preferences",
    `select=value&${eq("user_id", userId)}&${eq("key", key)}`);
  if (!rows[0]) return null;
  try {
    const parsed = JSON.parse(String(rows[0].value)) as Row;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch { return null; }
}

/** The account's wallet link, only if this server signed the
 *  record (see wallet-link.ts). A preferences row written any
 *  other way, including a direct PostgREST write if migration 007
 *  has not run, authorizes nothing and reads as not linked. */
async function verifiedWalletLink(
  ctx: Ctx, userId: string,
): Promise<{ wallet: string; linkedAtMs: number } | null> {
  const link = await readPref(ctx, userId, PRO_WALLET_KEY);
  const wallet = link ? parseWallet(link.wallet) : null;
  const secret = walletLinkSecret(ctx);
  if (!link || !wallet || !secret) return null;
  const ok = await verifyWalletLink(
    secret, userId, link,
  ).catch(() => false);
  if (!ok) return null;
  return {
    wallet,
    linkedAtMs: typeof link.linkedAtMs === "number" ? link.linkedAtMs : 0,
  };
}

async function requestProWalletChallenge(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const wallet = parseWallet(args.wallet);
  if (!wallet) throw new Error("Enter a valid EVM wallet address.");
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const expiresAtMs = Date.now() + WALLET_LINK_TTL_MS;
  await ctx.db.upsert("preferences", [{
    user_id: user.id, key: PRO_CHALLENGE_KEY,
    value: JSON.stringify({ wallet, nonce, expiresAtMs }),
  }], "user_id,key");
  return {
    wallet, expiresAtMs,
    message: walletLinkMessage(wallet, nonce, expiresAtMs, accountIdHash(user.id)),
  };
}

async function linkProWallet(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  requireFreshSession(ctx);
  const wallet = parseWallet(args.wallet);
  if (!wallet) throw new Error("Enter a valid EVM wallet address.");
  // Checked before the single-use challenge is consumed, so a
  // misconfigured secret does not burn the user's link request.
  const secret = walletLinkSecret(ctx);
  if (!secret)
    throw new Error("Wallet linking is unavailable right now. Nothing was linked.");
  // Single-use under parallel replay: the delete must return the
  // challenge row. Two concurrent links race on the same row and
  // only the winner gets it back; the loser stops here. Verify
  // against the consumed row itself: a challenge requested between
  // a pre-read and the delete must not let a superseded nonce pass
  // while consuming the new challenge (2026-12-30 reaudit).
  const consumed = await ctx.db.deleteReturning("preferences",
    `${eq("user_id", user.id)}&${eq("key", PRO_CHALLENGE_KEY)}`);
  if (consumed.length !== 1)
    throw new Error("Link request expired. Start again.");
  let challenge: Row | null = null;
  try {
    const parsed = JSON.parse(String(consumed[0]!.value)) as Row;
    challenge = parsed && typeof parsed === "object" ? parsed : null;
  } catch { challenge = null; }
  if (!challenge || challenge.wallet !== wallet
      || typeof challenge.nonce !== "string"
      || typeof challenge.expiresAtMs !== "number"
      || challenge.expiresAtMs < Date.now())
    throw new Error("Link request expired. Start again.");
  const message = walletLinkMessage(
    wallet, challenge.nonce, challenge.expiresAtMs, accountIdHash(user.id));
  if (recoverPersonalSigner(message, args.signature) !== wallet)
    throw new Error("Signature did not match that wallet. Nothing was linked.");
  // One wallet, one account: another account holding this wallet
  // must unlink first. Value is our own JSON with the lowercase
  // wallet, matched exactly after the LIKE prefilter.
  const holders = await ctx.db.selectAll<Row>("preferences",
    `select=user_id,value&${eq("key", PRO_WALLET_KEY)}`
    + `&value=like.${encodeURIComponent(`*${wallet}*`)}&order=user_id.asc`);
  for (const row of holders) {
    if (String(row.user_id) === user.id) continue;
    try {
      const held = JSON.parse(String(row.value)) as Row;
      // Only a server-signed link blocks: a forged row naming this
      // wallet must not deny the real owner's link.
      if (held.wallet === wallet && await verifyWalletLink(
        secret, String(row.user_id), held,
      ))
        throw new Error("That wallet is already linked to another account. Unlink it there first.");
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("That wallet")) throw e;
    }
  }
  const linkedAtMs = Date.now();
  const signed = await signWalletLink(
    secret, user.id, wallet, linkedAtMs,
  );
  await ctx.db.upsert("preferences", [{
    user_id: user.id, key: PRO_WALLET_KEY,
    value: JSON.stringify(signed),
  }], "user_id,key");
  // Close the check-then-write race without a migration: two
  // accounts linking the same wallet concurrently both pass the
  // holders check above. After writing, first writer wins: if
  // ANY other verified holder of this wallet exists, this link
  // is removed and the attempt fails, so one qualifying wallet
  // cannot mint many Pro accounts (reaudit 12; the previous
  // earliest-timestamp rule let a later writer displace the
  // account that linked first whenever clocks or write order
  // disagreed with linkedAtMs).
  const after = await ctx.db.selectAll<Row>("preferences",
    `select=user_id,value&${eq("key", PRO_WALLET_KEY)}`
    + `&value=like.${encodeURIComponent(`*${wallet}*`)}&order=user_id.asc`);
  for (const row of after) {
    if (String(row.user_id) === user.id) continue;
    let held: Row | null = null;
    try { held = JSON.parse(String(row.value)) as Row; } catch { /* ignore */ }
    if (!held || held.wallet !== wallet) continue;
    if (!await verifyWalletLink(
      secret, String(row.user_id), held,
    ).catch(() => false)) continue;
    // Value-scoped (reaudit 16): an unlink + re-link in another
    // tab between upsert and this check must not lose the newer
    // valid link to this cleanup.
    await ctx.db.delete("preferences",
      `${eq("user_id", user.id)}&${eq("key", PRO_WALLET_KEY)}`
      + `&${eq("value", JSON.stringify(signed))}`);
    throw new Error("That wallet is already linked to another account. Unlink it there first.");
  }
  return getProWallet(ctx);
}

async function getProWallet(ctx: Ctx) {
  const user = requireUser(ctx);
  const link = await verifiedWalletLink(ctx, user.id);
  const wallet = link?.wallet ?? null;
  if (!wallet) return { linked: false, wallet: null, eligibility: null };
  let eligibility: unknown = null;
  let eligibilityError: string | null = null;
  try {
    eligibility = await fetchProEligibility(ctx, wallet);
  } catch {
    eligibilityError = "Balance check unavailable right now. Your link is saved.";
  }
  return {
    linked: true, wallet,
    linkedAtMs: typeof link!.linkedAtMs === "number" ? link!.linkedAtMs : null,
    eligibility, eligibilityError,
  };
}

async function unlinkProWallet(ctx: Ctx) {
  const user = requireUser(ctx);
  requireFreshSession(ctx);
  await ctx.db.delete("preferences",
    `${eq("user_id", user.id)}&${eq("key", PRO_WALLET_KEY)}`);
  return { linked: false, wallet: null, eligibility: null };
}


// ------------------------------------------- pro workspace (kit)
const PRO_WORKSPACE_KEY = "proWorkspace";

async function readWorkspace(ctx: Ctx, userId: string): Promise<ProWorkspace> {
  const raw = await readPref(ctx, userId, PRO_WORKSPACE_KEY);
  return parseWorkspace(raw);
}
async function writeWorkspace(ctx: Ctx, userId: string, ws: ProWorkspace) {
  await ctx.db.upsert("preferences", [{
    user_id: userId, key: PRO_WORKSPACE_KEY, value: JSON.stringify(ws),
  }], "user_id,key");
}

/** Authenticated Pro state. Guest/link/below/active/paused/
 *  unavailable are distinct; client state never authorizes. */
async function proStatus(ctx: Ctx) {
  let record: LaunchAdminRecord;
  try {
    record = await loadLaunchRecord(ctx);
  } catch {
    // Corrupt/unreadable record reads unavailable, not a 400
    // with a misleading launch-change message (reaudit 16).
    return { state: "unavailable", features: [] as string[],
      wallet: null, eligibility: null };
  }
  const config = publicLaunchConfig(record);
  const gateOpen = config.state === "live" && config.verifiedLive
    && config.gates.grantPro && !proPaused(ctx);
  if (!gateOpen) return { state: "paused", features: [] as string[],
    wallet: null, eligibility: null };
  if (!ctx.user) return { state: "guest", features: [] as string[],
    wallet: null, eligibility: null };
  const link = await verifiedWalletLink(ctx, ctx.user.id);
  const wallet = link?.wallet ?? null;
  if (!wallet) return { state: "link", features: [] as string[],
    wallet: null, eligibility: null };
  try {
    const eligibility = await fetchProEligibility(ctx, wallet);
    const active = eligibility.proEligible && eligibility.proGateOpen;
    return { state: active ? "active" : "below",
      features: active ? [...PRO_FEATURES] : [], wallet, eligibility };
  } catch {
    return { state: "unavailable", features: [] as string[], wallet, eligibility: null };
  }
}

async function getProStatus(ctx: Ctx) { return proStatus(ctx); }

/** One bounded snapshot read for every compound rule (reaudit
 *  13): contracts in a single inList query, captured within
 *  4h, grouped in memory. A completing snapshot must be under
 *  3h old to fire, so its predecessor bucket (about 1h earlier)
 *  is inside the 4h window except at the extreme edge, where
 *  the rule simply does not fire this read. Null on failure:
 *  unknown data never triggers. */
async function compoundRows(
  ctx: Ctx, ws: ProWorkspace,
): Promise<Map<string, Row[]> | null> {
  const contracts = [...new Set(ws.alerts.map((r) => r.contract))];
  if (!contracts.length) return new Map();
  try {
    const since = Math.floor(Date.now() / 1000) - 4 * 3600;
    const rows = await ctx.db.selectAll<Row>("launch_snapshots",
      "select=address,hour_bucket,captured_at,score,liquidity,coverage"
      + `&${inList("address", contracts)}&captured_at=gte.${since}`
      + "&order=address.asc,hour_bucket.desc");
    const byContract = new Map<string, Row[]>();
    for (const row of rows) {
      const list = byContract.get(String(row.address)) ?? [];
      if (list.length < 2) list.push(row);
      byContract.set(String(row.address), list);
    }
    return byContract;
  } catch { return null; }
}

/** Compound alerts: evaluate on read against the last two hourly
 *  snapshots per rule (in-app, hourly). Only while active; unknown
 *  data never triggers; event key dedupes per snapshot pair. */
async function evaluateCompound(ctx: Ctx, ws: ProWorkspace): Promise<ProWorkspace> {
  const byContract = await compoundRows(ctx, ws);
  if (!byContract) return ws;
  let changed = false;
  for (const rule of ws.alerts) {
    try {
      const rows = byContract.get(rule.contract) ?? [];
      if (rows.length < 2) continue;
      const nextRow = rows[0]!, prevRow = rows[1]!;
      if (num(nextRow.hour_bucket) !== num(prevRow.hour_bucket) + 1) continue;
      // Freshness (reaudit4): the completing snapshot must land
      // after the rule was created and be no older than 3h, so a
      // new rule never fires on a pre-rule pair and a post-stall
      // read never fires on a stale pair.
      const nextAtMs = num(nextRow.captured_at) * 1000;
      if (!(nextAtMs > rule.createdAtMs)) continue;
      if (Date.now() - nextAtMs > 3 * 60 * 60_000) continue;
      if (nextAtMs > Date.now() + 5 * 60_000) continue; // future-dated pair never fires
      const obs = (r: Row): SnapshotObs => ({
        id: `${rule.contract}:${num(r.hour_bucket)}`, contract: rule.contract,
        chain: 57073, scope: "hookit-pool", atMs: num(r.captured_at) * 1000,
        score: Number.isInteger(r.score) ? r.score : null,
        liquidityCents: Math.round(num(r.liquidity) * 100),
        trusted: r.coverage === "complete",
      });
      if (compound(rule, obs(prevRow), obs(nextRow)) !== "match") continue;
      const key = `${rule.id}:${num(prevRow.hour_bucket)}:${num(nextRow.hour_bucket)}`;
      if (ws.events.some((e) => e.key === key)) continue;
      ws.events.unshift({ key, ruleId: rule.id, contract: rule.contract,
        atMs: num(nextRow.captured_at) * 1000,
        evidence: `Liquidity fell at least ${rule.dropPct}% between hourly snapshots `
          + `while risk score was ${num(nextRow.score)} (floor ${rule.scoreAtLeast}).` });
      ws.events = ws.events.slice(0, 100);
      changed = true;
    } catch { /* unknown: preserve state, never trigger */ }
  }
  if (changed && ctx.user) await writeWorkspace(ctx, ctx.user.id, ws);
  return ws;
}

async function getProWorkspace(ctx: Ctx) {
  const user = requireUser(ctx);
  const status = await proStatus(ctx);
  let workspace = await readWorkspace(ctx, user.id);
  if (status.state === "active") workspace = await evaluateCompound(ctx, workspace);
  return { status, workspace };
}

async function mutateProWorkspace(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const op = (args.op ?? {}) as ProOp;
  if (!op || typeof op.kind !== "string") throw new Error("Unknown Pro action.");
  // Deletes stay available after downgrade/pause; every create or
  // edit reauthorizes with a dual-provider balance read no older
  // than 5s (reaudit 13 cache bound for mutations).
  if (!isDeleteOp(op)) {
    ctx.proMaxAgeMs = 5_000;
    const status = await proStatus(ctx);
    if (status.state !== "active")
      throw new Error(status.state === "unavailable"
        ? "Pro check unavailable. Try again shortly."
        : "InkSentinel Pro is not active for this account.");
  }
  const current = await readWorkspace(ctx, user.id);
  const next = applyProOp(current, op, Date.now(), crypto.randomUUID());
  await writeWorkspace(ctx, user.id, next);
  return { workspace: next };
}

// ------------------------------------------------- sentinel pro
/** Same launch record as getTokenLaunch/getRadar: the legacy
 *  registries were never updated at launch and reported Pro inactive
 *  beside the live workspace. */
async function getSentinelPro(ctx: Ctx) {
  const record = await loadLaunchRecord(ctx).catch(() => null);
  const config = record ? publicLaunchConfig(record) : null;
  const admins = String(ctx.env.TOKEN_ADMIN_USER_IDS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const proOpen = !!config && config.state === "live" && config.verifiedLive
    && config.gates.grantPro && !proPaused(ctx);
  return {
    state: !config ? "unavailable" : proOpen ? "active"
      : config.state === "live" ? "paused" : config.state,
    enabled: proOpen, grantsAllowed: proOpen,
    contract: config?.contract ?? null,
    minimum: config?.planned.proHold ?? null,
    features: proOpen ? [...PRO_FEATURES] : [],
    consistent: config != null,
    conflicts: config ? [] as string[] : ["launch-record-unavailable"],
    revision: config?.revision ?? 0,
    benefits: PRO_BENEFITS, isAdmin: !!ctx.user && admins.includes(ctx.user.id),
    copy: proOpen
      ? "The scanner is free. InkSentinel Pro is live for holders of 25,000 tokens in one linked wallet: saved Radar presets, compound alerts and extra watchlists. Burns are not open. Verify the official contract here before acting."
      : "The scanner is free. Verify the official contract on the token page before acting. Ignore any contract address in replies or DMs. Burns are not open.",
    alertOutboxEnabled: alertOutboxEnabled(ctx.env as Record<string, unknown>),
  };
}

async function tokenAdminTransition(ctx: Ctx, args: Args) {
  const user = requireUser(ctx);
  const admins = String(ctx.env.TOKEN_ADMIN_USER_IDS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!admins.includes(user.id)) throw new Error("Not authorized.");
  if (args.freshAdminConfirmation !== true || sessionAgeMs(ctx) > 10 * 60_000)
    throw new Error("Fresh admin confirmation required. Sign in again, then retry within 10 minutes.");
  const action = String(args.action ?? "");
  if (!["review", "approve", "suspend"].includes(action)) throw new Error("Unknown token action.");
  if (action === "approve" && !tokenUtilityEnabled(ctx.env as Record<string, unknown>))
    throw new Error("Token utility is disabled. Approval stays pending until the owner enables it.");
  const rows = await ctx.db.select<Row>("token_utility_registry", "select=*&id=eq.1");
  if (!rows[0]) throw new Error("Token registry is not available yet.");
  const current = {
    chain: num(rows[0].chain, 57073), mode: rows[0].mode, revision: num(rows[0].revision),
    candidate: rows[0].candidate ?? null, policy: rows[0].policy ?? null, approval: rows[0].approval ?? null,
  };
  // Registry-conflict guard needs the official side (reaudit
  // 15): without it a candidate naming a different contract
  // than the live launch record passed review/approve. Suspend
  // is never blocked by a record read failure.
  let official: Record<string, unknown> | undefined;
  if (action !== "suspend") {
    const launch = publicLaunchConfig(await loadLaunchRecord(ctx));
    official = {
      state: launch.state === "live" ? "active"
        : launch.state === "paused" ? "suspended" : "candidate",
      chainId: 57073, contract: launch.contract,
      creator: null, factory: null, decimals: 18,
      symbol: launch.identity?.symbol ?? null,
      launchTx: null, thresholdRaw: null, version: launch.revision,
    };
  }
  const { registry, audit } = guardedTransition(current as never, action as never, {
    official,
    isAuthorizedAdmin: true, actorId: user.id,
    expectedRevision: num(args.expectedRevision, -1),
    indexedEvidence: args.indexedEvidence ?? undefined,
    reviewedPolicy: args.reviewedPolicy ?? undefined,
    freshAdminConfirmation: args.freshAdminConfirmation === true,
    confirmedDescriptor: typeof args.confirmedDescriptor === "string" ? args.confirmedDescriptor : undefined,
    confirmedAt: Date.now(), // server-derived; never client-supplied
  });
  const newRevision = await ctx.db.rpc<number>("token_utility_transition", {
    p_expected_revision: current.revision, p_mode: registry.mode,
    p_candidate: registry.candidate, p_policy: registry.policy,
    p_approval: registry.approval, p_actor: user.id, p_action: action,
    p_reason: typeof args.reason === "string" ? args.reason.slice(0, 500) : null,
    p_evidence: { descriptor: audit.descriptor },
  });
  return { mode: registry.mode, revision: newRevision };
}

/** Durable alert enqueue; no-op unless the outbox switch is on and
 *  the staging migration has run. In-app alerts remain the delivery.
 *  Callers must pass only fresh events (selectFreshAlertEvents): this
 *  inserts pending rows, so replaying history here would backfill. */
async function enqueueAlertOutbox(
  ctx: Ctx, userId: string, events: { key: string; at: number }[],
) {
  if (!alertOutboxEnabled(ctx.env as Record<string, unknown>) || !events.length) return 0;
  let inserted = 0;
  for (const event of events.slice(0, 200)) {
    const eventId = event.key;
    try {
      await ctx.db.insert("alert_outbox", {
        user_id: userId, rule_version: 1, event_id: eventId, channel: "in-app",
        payload: {
          idempotencyKey: idempotencyKey(userId, 1, eventId, "in-app"),
          eventAtMs: event.at * 1_000,
        },
      });
      inserted++;
    } catch { /* duplicate or migration pending: in-app record already exists */ }
  }
  return inserted;
}

// ------------------------------------------------------------ dispatch

// Map, not a plain object: HANDLERS["constructor"] on an object
// literal resolves through Object.prototype to the Object function,
// and calling it returned ctx itself -- env secrets, the Db
// service-role key and the session token -- to any unauthenticated
// caller. A Map has no inherited keys.
const HANDLERS = new Map<string, (ctx: Ctx, args: Args) => Promise<unknown>>(Object.entries({
  resolveAddress,
  getBoard,
  getLaunch,
  refreshLaunches,
  toggleWatch,
  setWatchNote,
  getMonitor: (ctx) => getMonitor(ctx),
  getRadar: (ctx) => getRadar(ctx),
  getAlerts: (ctx) => getAlerts(ctx),
  setAlertPrefs,
  saveAlertRule,
  setAlertRulePaused,
  deleteAlertRule,
  testAlertRule,
  markAlertsRead,
  getDataHealth: (ctx) => getDataHealth(ctx),
  getPublicStatus: async (ctx) => healthPublicStatus(ctx.env, await proHealthState(ctx)),
  getAdminDiagnostics: async (ctx, args) => {
    requireAdminFresh({
      userId: ctx.user?.id ?? null,
      adminIdsEnv: ctx.env.TOKEN_ADMIN_USER_IDS,
      sessionAgeMs: sessionAgeMs(ctx),
      freshAdminConfirmation: args.freshAdminConfirmation,
    });
    return healthAdminDiagnostics(ctx.env, await proHealthState(ctx));
  },
  getPublicationRevision: (ctx) => getPublicationRevision(ctx),
  getCreator,
  reportMarkdown: async (ctx, args) => {
    const { markdown } = await reportFor(ctx, cleanAddress(args.address));
    return { markdown };
  },
  saveReport,
  listReports: (ctx) => listReports(ctx),
  getReport,
  deleteReport,
  privyLogin,
  signOut: (ctx) => signOut(ctx),
  getAccount: (ctx) => getAccount(ctx),
  setAccountsEnabled: () => setAccountsEnabled(),
  exportMyData: (ctx) => exportMyData(ctx),
  deleteMyData: (ctx) => deleteMyData(ctx),
  getTokenLogos,
  getSentinelPro: (ctx) => getSentinelPro(ctx),
  checkProEligibility,
  requestProWalletChallenge,
  linkProWallet,
  getProWallet: (ctx) => getProWallet(ctx),
  unlinkProWallet: (ctx) => unlinkProWallet(ctx),
  getProStatus: (ctx) => getProStatus(ctx),
  getProWorkspace: (ctx) => getProWorkspace(ctx),
  mutateProWorkspace,
  getTokenLaunch: (ctx) => getTokenLaunch(ctx),
  tokenLaunchAdmin,
  tokenAdminTransition,
}));

// Isolate-local fixed-window rate limits. Not a global bound
// (Cloudflare runs many isolates); pair with a Cloudflare
// rate-limit rule on /actions for enforcement. Still stops
// single-source hammering of auth, workflow dispatch, upstream
// logo fetches and private writes from one isolate's view.
const RATE_LIMITS = new Map<string, { limit: number; windowMs: number }>([
  ["privyLogin", { limit: 20, windowMs: 5 * 60_000 }],
  ["refreshLaunches", { limit: 10, windowMs: 60_000 }],
  ["getTokenLogos", { limit: 90, windowMs: 60_000 }],
  ["tokenAdminTransition", { limit: 30, windowMs: 60_000 }],
  ["tokenLaunchAdmin", { limit: 30, windowMs: 60_000 }],
  ["checkProEligibility", { limit: 60, windowMs: 60_000 }],
  ["requestProWalletChallenge", { limit: 20, windowMs: 5 * 60_000 }],
  ["linkProWallet", { limit: 20, windowMs: 5 * 60_000 }],
  ["getProWallet", { limit: 60, windowMs: 60_000 }],
  ["unlinkProWallet", { limit: 20, windowMs: 5 * 60_000 }],
  ["getProStatus", { limit: 60, windowMs: 60_000 }],
  ["getProWorkspace", { limit: 60, windowMs: 60_000 }],
  ["mutateProWorkspace", { limit: 120, windowMs: 60_000 }],
  ["deleteMyData", { limit: 5, windowMs: 60 * 60_000 }],
  ["exportMyData", { limit: 20, windowMs: 60 * 60_000 }],
  // Heavy public reads (multi-query snapshot scans): legit clients
  // poll about once a minute per action, so 240/min per IP per
  // isolate stays generous for shared NATs while cutting the
  // unauthenticated DB-amplification ceiling well below 600.
  ["getBoard", { limit: 240, windowMs: 60_000 }],
  ["getLaunch", { limit: 240, windowMs: 60_000 }],
  ["getMonitor", { limit: 240, windowMs: 60_000 }],
  ["getRadar", { limit: 240, windowMs: 60_000 }],
  // Creator/alerts scans are the heaviest per call (full creator
  // history / 14-day watched snapshots): 60/min is still one poll
  // per second per IP (reaudit 13).
  ["getCreator", { limit: 60, windowMs: 60_000 }],
  ["getAlerts", { limit: 60, windowMs: 60_000 }],
  ["getDataHealth", { limit: 240, windowMs: 60_000 }],
  ["getPublicStatus", { limit: 240, windowMs: 60_000 }],
  // Multi-probe public reads that previously defaulted to
  // 600/min outside the heavy aggregate (reaudit 15).
  ["getPublicationRevision", { limit: 240, windowMs: 60_000 }],
  ["resolveAddress", { limit: 240, windowMs: 60_000 }],
  ["getTokenLaunch", { limit: 240, windowMs: 60_000 }],
  ["getSentinelPro", { limit: 240, windowMs: 60_000 }],
  ["getAdminDiagnostics", { limit: 60, windowMs: 60_000 }],
  ["reportMarkdown", { limit: 240, windowMs: 60_000 }],
]);
// Aggregate per-IP bounds (reaudit 13): per-action limits alone
// let one source rotate across every action and sum the ceilings
// (heavy reads alone allowed ~2,400/min). Synthetic buckets cap
// the total, the Pro set, and the heavy-read set per IP.
const AGGREGATE_LIMITS = new Map<string, { limit: number; windowMs: number }>([
  ["__aggregateAll", { limit: 900, windowMs: 60_000 }],
  ["__aggregatePro", { limit: 120, windowMs: 60_000 }],
  ["__aggregateHeavy", { limit: 360, windowMs: 60_000 }],
]);
const PRO_ACTIONS = new Set([
  "checkProEligibility", "requestProWalletChallenge", "linkProWallet",
  "getProWallet", "unlinkProWallet", "getProStatus", "getProWorkspace",
  "mutateProWorkspace",
]);
const HEAVY_READ_ACTIONS = new Set([
  "getBoard", "getLaunch", "getMonitor", "getRadar", "getCreator",
  "getAlerts", "getDataHealth", "getPublicStatus", "reportMarkdown",
  "getTokenLogos", "getPublicationRevision", "resolveAddress",
  "getTokenLaunch", "getSentinelPro",
]);
const WRITE_ACTIONS = new Set([
  "toggleWatch", "setWatchNote", "setAlertPrefs", "saveAlertRule",
  "setAlertRulePaused", "deleteAlertRule", "testAlertRule",
  "markAlertsRead", "saveReport", "deleteReport",
  "tokenLaunchAdmin", "requestProWalletChallenge", "linkProWallet",
  "unlinkProWallet", "mutateProWorkspace",
]);
const actionRateBuckets = new Map<string, { count: number; resetAt: number }>();
// Aggregate buckets live in their own store (reaudit 13): a flood
// of distinct per-action buckets evicting the shared map must not
// reset a victim IP's aggregate count. Each store keeps the same
// 10k cap within itself.
const aggregateRateBuckets = new Map<string, { count: number; resetAt: number }>();
// Shared overflow buckets (reaudit 14), keyed by store+action
// only, so bounded by the action count: when a store is full
// of unexpired buckets, new keys share the overflow bucket
// instead of evicting (resetting) an active bucket. A flood
// of distinct IPs therefore cannot reset a victim's or its
// own count; new sources during saturation share one limit
// until buckets expire.
const rateOverflowBuckets = new Map<string, { count: number; resetAt: number }>();
const rateSweepAt = new Map<object, number>();

/** Rate-limit identity for a client IP (reaudit 14): IPv4
 *  canonicalized; IPv6 aggregated to its /64, since one
 *  subscriber routinely controls the whole low half and
 *  rotating it must not mint fresh buckets. IPv4-mapped
 *  IPv6 folds to the IPv4 form. Anything unparseable shares
 *  the "unknown" bucket (fail-closed aggregation). */
export function normalizeRateLimitIp(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  let ip = raw.trim().toLowerCase();
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  if (!ip || ip.length > 64) return "unknown";
  const parseV4 = (text: string): number[] | null => {
    const parts = text.split(".");
    if (parts.length !== 4) return null;
    const octets: number[] = [];
    for (const part of parts) {
      if (!/^\d{1,3}$/.test(part)) return null;
      const n = Number(part);
      if (n > 255) return null;
      octets.push(n);
    }
    return octets;
  };
  if (!ip.includes(":")) {
    const v4 = parseV4(ip);
    return v4 ? v4.join(".") : "unknown";
  }
  // Embedded IPv4 tail counts as two hextets.
  if (ip.includes(".")) {
    const cut = ip.lastIndexOf(":");
    const v4 = cut >= 0 ? parseV4(ip.slice(cut + 1)) : null;
    if (!v4) return "unknown";
    ip = ip.slice(0, cut + 1)
      + ((v4[0]! << 8) | v4[1]!).toString(16) + ":"
      + ((v4[2]! << 8) | v4[3]!).toString(16);
  }
  const halves = ip.split("::");
  if (halves.length > 2) return "unknown";
  const parseGroups = (text: string): number[] | null => {
    if (text === "") return [];
    const groups: number[] = [];
    for (const part of text.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };
  const head = parseGroups(halves[0]!);
  const tail = halves.length === 2 ? parseGroups(halves[1]!) : [];
  if (!head || !tail) return "unknown";
  let groups: number[];
  if (halves.length === 2) {
    if (head.length + tail.length >= 8) return "unknown";
    groups = [...head,
      ...Array.from({ length: 8 - head.length - tail.length }, () => 0),
      ...tail];
  } else {
    if (head.length !== 8) return "unknown";
    groups = head;
  }
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff,
      groups[7]! >> 8, groups[7]! & 0xff].join(".");
  }
  return groups.slice(0, 4).map((g) => g.toString(16)).join(":") + "::/64";
}

function checkRateLimit(action: string, key: string): void {
  const aggregate = AGGREGATE_LIMITS.get(action);
  const rateBuckets = aggregate ? aggregateRateBuckets : actionRateBuckets;
  const rule = aggregate ?? RATE_LIMITS.get(action)
    ?? (WRITE_ACTIONS.has(action)
      ? { limit: 180, windowMs: 60_000 }
      : { limit: 600, windowMs: 60_000 });
  const now = Date.now();
  const bucketKey = `${action}:${key}`;
  const bucket = rateBuckets.get(bucketKey);
  if (bucket && bucket.resetAt > now) {
    // Touch on hit (reaudit 14): active buckets move to the
    // newest end, so expiry sweeps and saturation never treat
    // a bucket in current use as the stale one.
    rateBuckets.delete(bucketKey);
    rateBuckets.set(bucketKey, bucket);
    bucket.count++;
    if (bucket.count > rule.limit) {
      throw new Error("Too many requests. Try again shortly.");
    }
    return;
  }
  if (bucket) rateBuckets.delete(bucketKey);
  // Hard size cap: expired buckets first. Sweep at most once
  // a second per store: scanning 10k entries on every new-key
  // request once saturated was a CPU amplifier under exactly
  // the flood the cap exists for. Still full after the sweep
  // means every bucket is active: share the overflow bucket
  // rather than evicting/resetting one of them.
  if (rateBuckets.size >= 10_000) {
    if (now - (rateSweepAt.get(rateBuckets) ?? 0) >= 1_000) {
      rateSweepAt.set(rateBuckets, now);
      for (const [k, v] of rateBuckets)
        if (v.resetAt <= now) rateBuckets.delete(k);
    }
    if (rateBuckets.size >= 10_000) {
      const overflowKey = `${aggregate ? "agg" : "act"}:${action}`;
      const overflow = rateOverflowBuckets.get(overflowKey);
      if (!overflow || overflow.resetAt <= now) {
        rateOverflowBuckets.set(overflowKey,
          { count: 1, resetAt: now + rule.windowMs });
        return;
      }
      overflow.count++;
      if (overflow.count > rule.limit) {
        throw new Error("Too many requests. Try again shortly.");
      }
      return;
    }
  }
  rateBuckets.set(bucketKey, { count: 1, resetAt: now + rule.windowMs });
}

export async function dispatch(
  env: Env,
  action: string,
  args: Args,
  meta: { clientIp?: string } = {},
): Promise<unknown> {
  const handler = HANDLERS.get(action);
  const clientIp = normalizeRateLimitIp(meta.clientIp);
  // Every action is limited by IP before any session verification or
  // upstream call, so garbage JWT-shaped tokens cannot force a
  // Supabase Auth round-trip per request once over limit. The
  // per-user bucket below still applies after verification.
  // Unknown/prototype actions consume the aggregate budget too
  // (reaudit 14): probing action names must not be free, and
  // the answer stays 404 until the aggregate limit trips.
  checkRateLimit("__aggregateAll", `ip:${clientIp}`);
  if (!handler) {
    // Unknown actions are charged double against the aggregate
    // (reaudit 16): probing costs twice a real action, with no
    // extra bucket-map pressure under a flood.
    checkRateLimit("__aggregateAll", `ip:${clientIp}`);
    throw new Error("Unknown action.");
  }
  if (PRO_ACTIONS.has(action))
    checkRateLimit("__aggregatePro", `ip:${clientIp}`);
  if (HEAVY_READ_ACTIONS.has(action))
    checkRateLimit("__aggregateHeavy", `ip:${clientIp}`);
  checkRateLimit(action, `ip:${clientIp}`);
  const db = new Db(env);
  const rawToken = typeof args.sessionToken === "string" ? args.sessionToken : null;
  // Only JWT-shaped tokens reach Supabase Auth; anything else is an
  // invalid session, not a header to forward upstream.
  const sessionToken = rawToken
    && rawToken.length <= 4096
    && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(rawToken)
    ? rawToken : null;
  let user: AuthUser | null = null;
  let sessionInvalid = rawToken != null && sessionToken == null;
  if (sessionToken) {
    try {
      user = await db.verifyUser(sessionToken);
    } catch {
      // Auth upstream failure must not 500 public actions for
      // token-bearing clients: downgrade to guest and flag the
      // session invalid so the client can re-authenticate.
      user = null;
    }
    sessionInvalid = user == null;
  }
  if (user) {
    checkRateLimit(action, `user:${user.id}`);
    // Aggregates keyed by account too (reaudit 16): one account
    // rotating IPs could otherwise run every heavy action at its
    // per-action ceiling at once, past the aggregate intent.
    checkRateLimit("__aggregateAll", `user:${user.id}`);
    if (PRO_ACTIONS.has(action))
      checkRateLimit("__aggregatePro", `user:${user.id}`);
    if (HEAVY_READ_ACTIONS.has(action))
      checkRateLimit("__aggregateHeavy", `user:${user.id}`);
  }
  const ctx: Ctx = { env, db, user, sessionInvalid, sessionToken };
  return handler(ctx, args);
}
