// Pure refresh logic for the GitHub Actions hourly job: validate
// the Hookit feed, reconcile duplicates, score with the published
// weights (shared/scoring.ts), apply the liquidity-oscillation
// guard (shared/monitor.ts), and build the atomic publish payload
// for the Supabase publish_snapshot RPC. No I/O here; scripts/
// refresh.ts owns fetch + PostgREST. Unit-tested in tests/.

import {
  SCORING_VERSION, creatorCounts, creatorOf, isEvmAddress,
  reconcilePools, reportedFee, scorePool, type PoolInput,
} from "../shared/scoring";
import {
  HOOK_LABELS, activityCollapse, hourBucket, liquidityStability, usd,
  type SnapshotPoint,
} from "../shared/monitor";
import { extractCid } from "../shared/logos";

export interface Feed {
  pools: PoolInput[];
  ethUsd?: number;
  rawCount: number;
  dropped: number;
}

const NUMERIC_KEYS = [
  "marketCap", "floorValue", "liquidity", "change24h", "change1h",
  "drawdown6h", "hookTaxBps", "evolveFeeBps", "priceEth",
  "volume24h", "volume1h", "trades24h", "launchedAt", "launchId",
  "marketCount",
] as const;

const STRING_KEYS = [
  "name", "ticker", "description", "image", "twitter", "website",
  "telegram", "quoteAsset", "contractAddress", "id", "creator",
  "creatorWallet", "rail", "factory", "poolId",
] as const;

/** Validate one raw feed pool. Returns null for a malformed row. */
function validatePool(raw: unknown): PoolInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const pool: Record<string, unknown> = {};
  const STRING_CAPS: Record<string, number> = {
    name: 200, ticker: 60, description: 2_000, image: 2_000,
    twitter: 500, website: 500, telegram: 500, quoteAsset: 40,
    contractAddress: 64, id: 64, creator: 64, creatorWallet: 64,
    rail: 40, factory: 64, poolId: 100,
  };
  for (const key of STRING_KEYS) {
    const value = src[key];
    if (value == null) continue;
    if (typeof value !== "string") return null;
    // An over-long creator string truncates; it must not delete the
    // launch from the board and every count derived from it.
    pool[key] = value.slice(0, STRING_CAPS[key] ?? 500);
  }
  for (const key of NUMERIC_KEYS) {
    const value = src[key];
    if (value == null) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    pool[key] = value;
  }
  // launchedByAgent belongs here: omitting it silently dropped the
  // agent flag for 421 live launches (2026-12-27 feed).
  for (const key of ["evolve", "evolveDao", "velocityFee", "gatedBuy",
    "launchedByAgent"] as const) {
    const value = src[key];
    if (value == null) continue;
    if (typeof value !== "boolean") return null;
    pool[key] = value;
  }
  if (src.hooks != null) {
    if (typeof src.hooks !== "object" || Array.isArray(src.hooks)) return null;
    // Keep only known hook keys: extra creator-controlled keys would
    // otherwise persist and surface verbatim in monitor events.
    const hooks: Record<string, boolean> = {};
    for (const key of Object.keys(HOOK_LABELS)) {
      const value = (src.hooks as Record<string, unknown>)[key];
      if (typeof value === "boolean") hooks[key] = value;
    }
    pool.hooks = hooks;
  }
  if (Array.isArray(src.markets)) pool.markets = src.markets.slice(0, 20);
  if (src.modules && typeof src.modules === "object" && !Array.isArray(src.modules)) {
    // Cap serialized size: arbitrarily nested modules would recurse
    // in canonical() on duplicate ties and crash every refresh.
    try {
      if (JSON.stringify(src.modules).length <= 16_384) {
        pool.modules = src.modules;
      }
    } catch { /* unserializable modules are dropped, launch kept */ }
  }
  // Bonding phase is a scalar in every observed feed; an object or
  // array here is malformed evidence, dropped rather than persisted.
  if (typeof src.bondingPhase === "string"
      || typeof src.bondingPhase === "number"
      || typeof src.bondingPhase === "boolean") {
    pool.bondingPhase = src.bondingPhase;
  }

  const p = pool as PoolInput;
  p.hookTaxBps = reportedFee(p.hookTaxBps);
  p.evolveFeeBps = reportedFee(p.evolveFeeBps);
  for (const key of ["liquidity", "marketCap", "volume24h", "trades24h",
    "priceEth", "floorValue", "volume1h"] as const) {
    if ((p[key] ?? 0) < 0) p[key] = null;
  }
  // Absurd magnitudes are upstream glitches, not depth: a trillion
  // dollar pool on Ink would otherwise score as maximally deep on
  // its first print, before the discontinuity guard has a prior
  // level to judge it against. Unknown (floored) is the honest read.
  for (const key of ["liquidity", "marketCap", "volume24h", "volume1h",
    "floorValue"] as const) {
    if ((p[key] ?? 0) > 1e12) p[key] = null;
  }
  if ((p.trades24h ?? 0) > 1e9) p.trades24h = null;
  if (p.trades24h != null && !Number.isInteger(p.trades24h)) p.trades24h = null;
  // Percent changes cannot fall below -100%; a drawdown is never
  // positive. Out-of-range values are unknown, not calm.
  for (const key of ["change24h", "change1h"] as const) {
    if (p[key] != null && (p[key]! < -100 || p[key]! > 1e7)) p[key] = null;
  }
  if (p.drawdown6h != null && (p.drawdown6h > 0 || p.drawdown6h < -100)) {
    p.drawdown6h = null;
  }
  if (p.marketCount != null
      && (!Number.isInteger(p.marketCount) || p.marketCount < 1
        || p.marketCount > 100)) {
    p.marketCount = null;
  }
  // One bad pool must not stale the board: absurd launch time/id or
  // price nulls that field only. launchedAt is unix seconds; a
  // millisecond value or far-future stamp would pin the launch as
  // newest forever and break age scoring for the whole snapshot.
  const nowSec = Math.floor(Date.now() / 1000);
  if (p.launchedAt != null
      && (!Number.isInteger(p.launchedAt) || p.launchedAt < 0
        || p.launchedAt > nowSec + 86_400)) {
    p.launchedAt = null;
  }
  if (p.launchId != null
      && (!Number.isInteger(p.launchId) || p.launchId < 0
        || p.launchId > 1e9)) {
    p.launchId = 0; // unknown id, same as unreported
  }
  if ((p.priceEth ?? 0) > 1e6) p.priceEth = null;
  const address = (p.contractAddress ?? p.id ?? "").trim().toLowerCase();
  if (!isEvmAddress(address)) return null;
  return p;
}

export function validateFeed(data: unknown): Feed {
  if (!data || typeof data !== "object") {
    throw new Error("Hookit feed was not an object; keeping the previous snapshot.");
  }
  const feed = data as { pools?: unknown; ethUsd?: unknown };
  if (!Array.isArray(feed.pools) || feed.pools.length === 0) {
    throw new Error("Hookit feed contained no pools; keeping the previous snapshot.");
  }
  // Bound the work one feed can demand: the board tracks thousands
  // of launches, never hundreds of thousands.
  if (feed.pools.length > 50_000) {
    throw new Error("Hookit feed contained too many pools; keeping the previous snapshot.");
  }
  const pools: PoolInput[] = [];
  let dropped = 0;
  for (const raw of feed.pools) {
    const pool = validatePool(raw);
    if (pool) pools.push(pool);
    else dropped++;
  }
  if (pools.length === 0) {
    throw new Error("Hookit feed contained no valid launches; keeping the previous snapshot.");
  }
  if (pools.length < feed.pools.length * 0.5) {
    throw new Error("Hookit feed failed validation for most rows; keeping the previous snapshot.");
  }
  return {
    pools,
    ethUsd: typeof feed.ethUsd === "number" && Number.isFinite(feed.ethUsd)
      && feed.ethUsd > 1 && feed.ethUsd < 1e6
      ? feed.ethUsd : undefined,
    rawCount: feed.pools.length,
    dropped,
  };
}

export interface ExistingBoard {
  count: number;
  volume24h: number;
  trades24h: number;
  fetchedAt: number; // unix seconds, 0 when never published
  insufficient: number;
}

/** Publish guards: a truncated, zeroed or coverage-collapsed feed
 *  never replaces the last good snapshot. Throws with the reason. */
export function assertPublishGuards(
  existing: ExistingBoard,
  next: { uniqueCount: number; volume24h: number; trades24h: number; insufficient: number },
  nowSec: number,
): void {
  const prevAgeSec = existing.fetchedAt > 0 ? nowSec - existing.fetchedAt : Infinity;
  // Age escapes (reaudit6): shrink/coverage guards had none, so one
  // legit feed change (delistings, evidence source change) wedged
  // refresh forever behind an ever-older snapshot. A snapshot a day
  // old is worse than a shrunk-but-validated feed (validateFeed
  // already requires most rows valid); coverage escapes at the same
  // 6h age as the activity guard. The 50% floor still refuses a
  // truncated feed at any age.
  if (existing.count > 0 && next.uniqueCount < existing.count * 0.9
      && (prevAgeSec < 24 * 3600 || next.uniqueCount < existing.count * 0.5)) {
    throw new Error(
      `Hookit feed shrank from ${existing.count} to ${next.uniqueCount} launches; keeping the previous snapshot.`,
    );
  }
  if (existing.count > 0 && prevAgeSec < 6 * 3600
      && activityCollapse(
        { volume24h: existing.volume24h, trades24h: existing.trades24h },
        { volume24h: next.volume24h, trades24h: next.trades24h },
      )) {
    throw new Error(
      "Hookit feed activity collapsed versus the previous snapshot (possible upstream reset); keeping the previous snapshot.",
    );
  }
  if (existing.count > 0 && next.uniqueCount > 0 && prevAgeSec < 6 * 3600
      && next.insufficient / next.uniqueCount
        > existing.insufficient / existing.count + 0.1) {
    throw new Error("Critical evidence coverage fell unexpectedly. Previous snapshot retained.");
  }
}

function cappedJson(value: unknown, fallback: unknown): unknown {
  try {
    const json = JSON.stringify(value);
    return json != null && json.length <= 16_384 ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Snapshot-history query for the liquidity guard. Dense coverage
 * for the last 48 buckets (acceptance/cumulative windows), plus a
 * sparse anchor every 6 buckets back to the 14-day retention edge:
 * with only 48h of history, a sparse-cadence inflated level that
 * never met acceptance became verified by window expiry once the
 * prior stable level aged out of the fetch, not by proof. The
 * read-side overlay (14 days) masked it on display, but the stored
 * score/band/sort read as verified. Columns are the slim set the
 * guard actually judges (liquidity/market/activity/coverage), so
 * the wider window costs less than the old select=* 48h fetch.
 */
/**
 * The exact bucket set historyQuery covers, ascending: 48 dense
 * buckets before `bucket`, plus anchors every 6 buckets from
 * bucket-54 back to bucket-330. Refresh reads these one bucket at
 * a time (see selectHistory in refresh.ts): a single or-filtered
 * select over all of them re-sorts ~400k rows for every 1000-row
 * page (no (hour_bucket, address) index), which timed out on the
 * nano instance from 2026-12-30 16:07 UTC and stalled the board.
 */
export function historyBuckets(bucket: number): number[] {
  const buckets: number[] = [];
  for (let b = bucket - 48; b < bucket; b++) buckets.push(b);
  for (let b = bucket - 54; b >= bucket - 330; b -= 6) buckets.push(b);
  return [...new Set(buckets)].sort((a, b) => a - b);
}

export const HISTORY_COLS =
  "address,hour_bucket,captured_at,market_cap,liquidity,volume24h,trades24h,coverage";

export function historyQuery(bucket: number): string {
  const anchors: number[] = [];
  for (let b = bucket - 54; b >= bucket - 330; b -= 6) anchors.push(b);
  return "select=address,hour_bucket,captured_at,market_cap,liquidity,"
    + "volume24h,trades24h,coverage"
    + `&or=(and(hour_bucket.gte.${bucket - 48},hour_bucket.lt.${bucket}),`
    + `hour_bucket.in.(${anchors.join(",")}))`
    // Total order: hour_bucket alone leaves page boundaries
    // unstable across thousands of same-bucket rows.
    + "&order=hour_bucket.asc,address.asc";
}

export interface PublishPayload {
  bucket: number;
  launches: Record<string, unknown>[];
  snapshots: Record<string, unknown>[];
  meta: Record<string, string>;
  summary: {
    published: number;
    conflicts: number;
    unstable: number;
    insufficient: number;
    volume24h: number;
    trades24h: number;
  };
}

/**
 * Build the publish payload. While reported liquidity is an
 * unverified discontinuity (especially oscillating), the launch is
 * scored/displayed on the last stable verified level with published
 * weights unchanged; snapshots keep the reported figure as evidence.
 */
export function buildPublishPayload(
  feed: Feed,
  historyByAddress: Map<string, SnapshotPoint[]>,
  nowSec: number,
): PublishPayload {
  const { rows: unique, conflicts } = reconcilePools(feed.pools);
  if (unique.length === 0) {
    throw new Error("Hookit feed contained no unique launches; keeping the previous snapshot.");
  }
  if (conflicts.length > Math.max(5, unique.length * 0.02)) {
    throw new Error(
      `Conflicting launch records for ${conflicts.length} addresses. Previous snapshot retained.`,
    );
  }
  const bucket = hourBucket(nowSec);
  const counts = creatorCounts(unique);
  let unstable = 0;
  let insufficient = 0;

  const launches = unique.map((p) => {
    const creator = creatorOf(p);
    const creatorLaunches = creator ? (counts.get(creator) ?? 1) : 0;
    const address = (p.contractAddress ?? p.id ?? "").trim().toLowerCase();
    const reportedLiquidity = p.liquidity ?? 0;
    let scored = scorePool(p, creator ? creatorLaunches : null, nowSec);

    let stability = null as ReturnType<typeof liquidityStability> | null;
    const history = historyByAddress.get(address) ?? [];
    if (p.liquidity != null && history.length > 0) {
      const candidate: SnapshotPoint = {
        address, hourBucket: bucket, capturedAt: nowSec,
        name: (p.name ?? "Unnamed").slice(0, 200),
        ticker: (p.ticker ?? "?").slice(0, 60),
        creator, score: scored.score, band: scored.band,
        marketCap: p.marketCap ?? 0, liquidity: reportedLiquidity,
        volume24h: p.volume24h ?? 0,
        trades24h: Math.trunc(p.trades24h ?? 0),
        effectiveFeeBps: scored.effectiveFeeBps,
        coverage: scored.coverage,
        hooks: (p.hooks ?? {}) as Record<string, boolean>,
        evolve: p.evolve === true, gatedBuy: p.gatedBuy === true,
        velocityFee: p.velocityFee === true,
      };
      const assessed = liquidityStability([...history, candidate]);
      if (assessed.unstable) stability = assessed;
    }

    let factors = scored.factors;
    let flags = scored.flags;
    if (stability) {
      unstable++;
      if (stability.effectiveLiquidity < reportedLiquidity) {
        scored = scorePool(
          { ...p, liquidity: stability.effectiveLiquidity },
          creator ? creatorLaunches : null, nowSec,
        );
        factors = scored.factors;
        flags = scored.flags;
      }
      const note = ` Reported liquidity ${usd(reportedLiquidity)} is unstable/unverified`
        + ` (${stability.candidateRun} candidate snapshot${stability.candidateRun === 1 ? "" : "s"} at the new level; acceptance needs sustained dense coverage, 24h for a rise; scoring caps at last stable until scope is proven);`
        + ` scored on ${usd(stability.effectiveLiquidity)}, the last stable verified / conservative level.`;
      factors = factors.map((f) => f.label === "Liquidity depth"
        ? { ...f, detail: f.detail + note }
        : f);
      if (!flags.includes("Liquidity unstable (unverified)")) {
        flags = [...flags, "Liquidity unstable (unverified)"];
      }
    }
    if (scored.coverage === "insufficient") insufficient++;

    return {
      address,
      name: (p.name ?? "Unnamed").slice(0, 200),
      ticker: (p.ticker ?? "?").slice(0, 60),
      description: (p.description ?? "").slice(0, 2000),
      twitter: scored.twitter,
      website: scored.website,
      telegram: scored.telegram,
      quote_asset: (p.quoteAsset ?? "").slice(0, 40),
      rail: (p.rail ?? "").slice(0, 40),
      creator,
      launch_id: Math.trunc(p.launchId ?? 0),
      launched_at: Math.trunc(p.launchedAt ?? 0),
      market_cap: p.marketCap ?? 0,
      liquidity: stability ? stability.effectiveLiquidity : reportedLiquidity,
      reported_liquidity: reportedLiquidity,
      liquidity_unstable: stability != null,
      floor_value: p.floorValue ?? 0,
      price_eth: p.priceEth ?? 0,
      volume24h: p.volume24h ?? 0,
      volume1h: p.volume1h ?? 0,
      trades24h: Math.trunc(p.trades24h ?? 0),
      change24h: p.change24h ?? 0,
      change1h: p.change1h ?? null,
      drawdown6h: p.drawdown6h ?? null,
      hook_tax_bps: reportedFee(p.hookTaxBps),
      hooks: p.hooks ?? {},
      score: scored.score,
      band: scored.band,
      breakdown: factors,
      flags,
      creator_launches: creatorLaunches,
      fetched_at: nowSec,
      factory: isEvmAddress(p.factory) ? (p.factory ?? "").toLowerCase() : "",
      pool_id: (p.poolId ?? "").slice(0, 100),
      market_count: Math.max(1, Math.trunc(p.marketCount ?? 1)),
      markets: cappedJson(Array.isArray(p.markets) ? p.markets.slice(0, 20) : [], []),
      modules: cappedJson(p.modules ?? {}, {}),
      evolve: p.evolve === true,
      evolve_fee_bps: reportedFee(p.evolveFeeBps),
      evolve_dao: p.evolveDao === true,
      effective_fee_bps: scored.effectiveFeeBps == null
        ? null : Math.trunc(scored.effectiveFeeBps),
      gated_buy: p.gatedBuy === true,
      velocity_fee: p.velocityFee === true,
      coverage: scored.coverage,
      unknowns: scored.unknowns,
      scoring_version: SCORING_VERSION,
      image_cid: extractCid(p.image) ?? "",
    };
  });

  const snapshots = launches.map((r) => ({
    address: r.address,
    hour_bucket: bucket,
    captured_at: nowSec,
    name: r.name,
    ticker: r.ticker,
    creator: r.creator,
    score: r.score,
    band: r.band,
    market_cap: r.market_cap,
    liquidity: r.reported_liquidity,
    volume24h: r.volume24h,
    trades24h: r.trades24h,
    effective_fee_bps: r.effective_fee_bps,
    coverage: r.coverage,
    hooks: r.hooks,
    evolve: r.evolve,
    gated_buy: r.gated_buy,
    velocity_fee: r.velocity_fee,
  }));

  const auditCounts = {
    raw: feed.rawCount,
    excluded: feed.dropped,
    duplicates: feed.pools.length - unique.length - conflicts.length,
    conflicts: conflicts.length,
    published: unique.length,
  };

  return {
    bucket,
    launches,
    snapshots,
    meta: {
      fetchedAt: String(nowSec),
      lastSnapshotAt: String(nowSec),
      // Omit rather than overwrite: one feed response without a
      // valid rate must not erase the last good ethUsd.
      ...(feed.ethUsd != null ? { ethUsd: String(feed.ethUsd) } : {}),
      scoringVersion: SCORING_VERSION,
      auditCounts: JSON.stringify(auditCounts),
    },
    summary: {
      published: unique.length,
      conflicts: conflicts.length,
      unstable,
      insufficient,
      volume24h: unique.reduce((s, p) => s + Math.max(0, p.volume24h ?? 0), 0),
      trades24h: unique.reduce((s, p) => s + Math.max(0, p.trades24h ?? 0), 0),
    },
  };
}
