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
  /** Valid rows whose address repeats an earlier valid row. A few
   *  can be legit pool overlap; a flood means pagination replay. */
  duplicateCount: number;
  /** Valid rows missing both liquidity and market cap evidence. */
  missingCriticalCount: number;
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

/**
 * Iterative nesting-depth check for untrusted feed JSON
 * (reaudit 14). The serialized-size cap alone still admits
 * ~2,700 levels of `{"a":{...}}` inside 16KB, and recursive
 * consumers (payload string cleaning, canonical()) then
 * stack-overflow and stall every refresh until the poison row
 * leaves the feed. Real markets/modules nest a few levels;
 * 16 is generous. Iterative with an explicit stack so the
 * check itself cannot overflow, and node-bounded so a wide
 * value cannot make it scan without limit.
 */
export function jsonDepthWithin(value: unknown, maxDepth = 16): boolean {
  const stack: { v: unknown; depth: number }[] = [{ v: value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const { v, depth } = stack.pop()!;
    if (++nodes > 100_000) return false;
    if (!v || typeof v !== "object") continue;
    if (depth >= maxDepth) return false;
    const children = Array.isArray(v) ? v : Object.values(v);
    // Width counts against the node budget before pushing
    // (reaudit 15): checking only on pop let a 1.5M-key object
    // allocate the full stack before the cap tripped.
    if (children.length > 100_000 - nodes - stack.length) return false;
    for (const child of children) stack.push({ v: child, depth: depth + 1 });
  }
  return true;
}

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
  if (Array.isArray(src.markets)) {
    // Same serialized cap as modules: a deeply nested markets
    // value recurses in canonical() on duplicate ties and would
    // crash every refresh until the row leaves the feed.
    try {
      const markets = src.markets.slice(0, 20);
      if (jsonDepthWithin(markets)
          && JSON.stringify(markets).length <= 16_384) pool.markets = markets;
    } catch { /* unserializable markets are dropped, launch kept */ }
  }
  if (src.modules && typeof src.modules === "object" && !Array.isArray(src.modules)) {
    // Cap serialized size: arbitrarily nested modules would recurse
    // in canonical() on duplicate ties and crash every refresh.
    try {
      if (jsonDepthWithin(src.modules)
          && JSON.stringify(src.modules).length <= 16_384) {
        pool.modules = src.modules;
      }
    } catch { /* unserializable modules are dropped, launch kept */ }
  }
  // Bonding phase is a scalar in every observed feed; an object or
  // array here is malformed evidence, dropped rather than persisted.
  if (typeof src.bondingPhase === "string"
      || typeof src.bondingPhase === "number"
      || typeof src.bondingPhase === "boolean") {
    // Cap like every other feed string (reaudit 15): a
    // multi-MB bondingPhase was retained verbatim.
    pool.bondingPhase = typeof src.bondingPhase === "string"
      ? src.bondingPhase.slice(0, 40) : src.bondingPhase;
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

/**
 * Pagination completeness, from explicit feed metadata only. The
 * observed Hookit payload is a single complete `pools` array with
 * no page fields; if upstream ever starts paginating (total larger
 * than the page, hasMore/next cursor present), publishing page one
 * as the whole board would shrink/delete everything past it. That
 * must quarantine, never publish, however stale the board is.
 * Unknown/absent metadata is not guessed at.
 */
function assertFeedComplete(feed: Record<string, unknown>, poolCount: number): void {
  for (const key of ["total", "totalCount", "count", "totalPools"]) {
    const value = feed[key];
    if (typeof value === "number" && Number.isFinite(value)
        && value > poolCount) {
      throw new Error(
        `Hookit feed is paginated/incomplete (${poolCount} of ${value} pools); keeping the previous snapshot.`,
      );
    }
  }
  if (feed.hasMore === true || feed.has_more === true
      || (typeof feed.nextCursor === "string" && feed.nextCursor !== "")
      || (typeof feed.next === "string" && feed.next !== "")) {
    throw new Error(
      "Hookit feed reports more pages; keeping the previous snapshot.",
    );
  }
  // Feed-level chronology, when a parseable epoch stamp is present:
  // a cached/replayed response hours old, or stamped in the future,
  // is not fresh evidence and must not replace the board.
  const nowSec = Math.floor(Date.now() / 1000);
  for (const key of ["generatedAt", "fetchedAt", "updatedAt", "timestamp"]) {
    const value = feed[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      continue;
    }
    const sec = value > 1e12 ? Math.floor(value / 1000) : value;
    if (sec > nowSec + 600) {
      throw new Error(
        "Hookit feed is timestamped in the future; keeping the previous snapshot.",
      );
    }
    if (sec < nowSec - 2 * 3600) {
      throw new Error(
        "Hookit feed timestamp is over 2h old (possible cached replay); keeping the previous snapshot.",
      );
    }
  }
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
  assertFeedComplete(data as Record<string, unknown>, feed.pools.length);
  const pools: PoolInput[] = [];
  let dropped = 0;
  let futureLaunched = 0;
  const nowSec = Math.floor(Date.now() / 1000);
  for (const raw of feed.pools) {
    // Count future launch stamps before validatePool nulls them:
    // one bad row is noise, a cohort of them means the feed clock
    // or unit changed and chronology cannot be trusted.
    const launchedAt = (raw as Record<string, unknown> | null)?.launchedAt;
    if (typeof launchedAt === "number" && launchedAt > nowSec + 86_400) {
      futureLaunched++;
    }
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
  if (futureLaunched > Math.max(5, feed.pools.length * 0.01)) {
    throw new Error(
      `Hookit feed has ${futureLaunched} future-dated launches; keeping the previous snapshot.`,
    );
  }
  const seen = new Set<string>();
  let duplicateCount = 0;
  let missingCriticalCount = 0;
  for (const pool of pools) {
    const address = (pool.contractAddress ?? pool.id ?? "").trim().toLowerCase();
    if (seen.has(address)) duplicateCount++;
    else seen.add(address);
    if (pool.liquidity == null && pool.marketCap == null) {
      missingCriticalCount++;
    }
  }
  // Duplicate flood = pagination overlap/replay, not pool overlap.
  if (duplicateCount > Math.max(10, pools.length * 0.05)) {
    throw new Error(
      `Hookit feed repeats ${duplicateCount} launch addresses; keeping the previous snapshot.`,
    );
  }
  // Most rows missing both depth and value evidence means the
  // evidence source broke; scoring that as a board of unknowns
  // would replace good data with a coverage collapse.
  if (missingCriticalCount > pools.length * 0.5) {
    throw new Error(
      "Hookit feed is missing liquidity and market cap for most launches; keeping the previous snapshot.",
    );
  }
  return {
    pools,
    ethUsd: typeof feed.ethUsd === "number" && Number.isFinite(feed.ethUsd)
      && feed.ethUsd > 1 && feed.ethUsd < 1e6
      ? feed.ethUsd : undefined,
    rawCount: feed.pools.length,
    dropped,
    duplicateCount,
    missingCriticalCount,
  };
}

export interface ExistingBoard {
  count: number;
  volume24h: number;
  trades24h: number;
  fetchedAt: number; // unix seconds, 0 when never published
  insufficient: number;
  /** Aggregate reported liquidity; optional for older callers. */
  liquidity?: number;
}

export interface CandidateStats {
  uniqueCount: number;
  volume24h: number;
  trades24h: number;
  insufficient: number;
  liquidity?: number;
}

export type QuarantineReason =
  | "shrink" | "activity-collapse" | "coverage-collapse"
  | "abnormal-growth" | "activity-explosion" | "liquidity-shift";

/**
 * A suspicious-but-possibly-legit candidate (mass delisting,
 * evidence-source change, upstream reset that turns out real).
 * Quarantine = do not publish, preserve last-known-good, persist
 * this record, annotate the workflow run. A later run may publish
 * only when it independently observes a consistent candidate:
 * elapsed time alone NEVER authorizes incomplete, corrupt or
 * inconsistent data (the reaudit6 age escapes are removed; a
 * 72h-stale board plus one shrunk feed still quarantines).
 */
export interface QuarantineRecord {
  v: 1;
  /** First observation of this candidate against this baseline. */
  observedAt: number;
  existingCount: number;
  existingFetchedAt: number;
  candidate: CandidateStats;
  reasons: QuarantineReason[];
}

export class PublishQuarantineError extends Error {
  readonly record: QuarantineRecord;
  constructor(message: string, record: QuarantineRecord) {
    super(message);
    this.name = "PublishQuarantineError";
    this.record = record;
  }
}

const QUARANTINE_REASONS = new Set<string>([
  "shrink", "activity-collapse", "coverage-collapse",
  "abnormal-growth", "activity-explosion", "liquidity-shift",
]);

function finiteNonNeg(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value : null;
}

/** Strict parse of the persisted quarantine record; anything
 *  malformed is no record (never a reason to publish). */
export function parseQuarantineRecord(raw: string | null | undefined):
  QuarantineRecord | null {
  if (!raw) return null;
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const r = data as Record<string, unknown>;
  const c = r.candidate as Record<string, unknown> | undefined;
  if (r.v !== 1 || !c || typeof c !== "object") return null;
  const observedAt = finiteNonNeg(r.observedAt);
  const existingCount = finiteNonNeg(r.existingCount);
  const existingFetchedAt = finiteNonNeg(r.existingFetchedAt);
  const uniqueCount = finiteNonNeg(c.uniqueCount);
  const volume24h = finiteNonNeg(c.volume24h);
  const trades24h = finiteNonNeg(c.trades24h);
  const insufficient = finiteNonNeg(c.insufficient);
  if (observedAt == null || existingCount == null
      || existingFetchedAt == null || uniqueCount == null
      || volume24h == null || trades24h == null || insufficient == null
      || !Array.isArray(r.reasons) || r.reasons.length === 0
      || r.reasons.length > 6
      || !r.reasons.every((x) => typeof x === "string"
        && QUARANTINE_REASONS.has(x))) {
    return null;
  }
  const liquidity = finiteNonNeg(c.liquidity);
  return {
    v: 1, observedAt, existingCount, existingFetchedAt,
    candidate: {
      uniqueCount, volume24h, trades24h, insufficient,
      ...(liquidity != null ? { liquidity } : {}),
    },
    reasons: r.reasons as QuarantineReason[],
  };
}

/**
 * Corroboration: a prior quarantined observation of a consistent
 * candidate, against the same last-known-good baseline, separated
 * by at least one refresh slot (>=20 min; cadence is 30) and no
 * more than 12h old. Consistency is on the candidate's own stats,
 * so a feed still moving (still truncating, still collapsing)
 * re-quarantines with a fresh record instead of publishing.
 */
export function corroborates(
  record: QuarantineRecord | null,
  existing: ExistingBoard,
  next: CandidateStats,
  nowSec: number,
): boolean {
  if (!record) return false;
  const separation = nowSec - record.observedAt;
  if (separation < 20 * 60 || separation > 12 * 3600) return false;
  if (record.existingCount !== existing.count
      || record.existingFetchedAt !== existing.fetchedAt) return false;
  const prev = record.candidate;
  const countTol = Math.max(10, prev.uniqueCount * 0.02);
  if (Math.abs(next.uniqueCount - prev.uniqueCount) > countTol) return false;
  const ratio = (n: number, d: number) => (d > 0 ? n / d : 0);
  if (Math.abs(ratio(next.insufficient, next.uniqueCount)
      - ratio(prev.insufficient, prev.uniqueCount)) > 0.03) return false;
  const withinFactor = (a: number, b: number, factor: number, floor: number) =>
    a <= Math.max(b * factor, b + floor)
    && b <= Math.max(a * factor, a + floor);
  if (!withinFactor(next.volume24h, prev.volume24h, 2, 10_000)) return false;
  if (!withinFactor(next.trades24h, prev.trades24h, 2, 100)) return false;
  if (next.liquidity != null && prev.liquidity != null
      && !withinFactor(next.liquidity, prev.liquidity, 1.5, 50_000)) {
    return false;
  }
  return true;
}

/**
 * Publish guards. Hard refusals (never publish, never corroborate):
 * a candidate under 50% of the board is a truncated feed at any
 * age. Everything else suspicious quarantines unless a prior
 * consistent observation corroborates it; snapshot age is not an
 * input to any escape. Throws PublishQuarantineError for
 * quarantine, plain Error for hard refusal.
 */
export function assertPublishGuards(
  existing: ExistingBoard,
  next: CandidateStats,
  nowSec: number,
  priorQuarantine: QuarantineRecord | null = null,
): void {
  // Only a truly empty board (never published) skips the guards.
  // An empty count beside a recent fetchedAt is contradictory
  // evidence (board wiped or count read failed): publishing over
  // it could replace a live board with a truncated candidate, so
  // refuse hard until the existing state reads consistently.
  if (existing.count <= 0 && existing.fetchedAt <= 0) return;
  if (existing.count <= 0) {
    throw new Error(
      "Existing board reads empty beside a recorded publish time; keeping the previous snapshot until the board state is consistent.",
    );
  }
  if (next.uniqueCount < existing.count * 0.5) {
    throw new Error(
      `Hookit feed shrank from ${existing.count} to ${next.uniqueCount} launches (under the 50% truncated-feed floor); keeping the previous snapshot.`,
    );
  }
  const reasons: QuarantineReason[] = [];
  const notes: string[] = [];
  if (next.uniqueCount < existing.count * 0.9) {
    reasons.push("shrink");
    notes.push(
      `Hookit feed shrank from ${existing.count} to ${next.uniqueCount} launches`,
    );
  }
  if (activityCollapse(
    { volume24h: existing.volume24h, trades24h: existing.trades24h },
    { volume24h: next.volume24h, trades24h: next.trades24h },
  )) {
    reasons.push("activity-collapse");
    notes.push("Hookit feed activity collapsed versus the previous snapshot (possible upstream reset)");
  }
  if (next.uniqueCount > 0
      && next.insufficient / next.uniqueCount
        > existing.insufficient / existing.count + 0.1) {
    reasons.push("coverage-collapse");
    notes.push("Critical evidence coverage fell unexpectedly");
  }
  // Abnormal growth: new launches accrue with elapsed time (about
  // 128/day observed), so the allowance scales with the gap; a
  // step far beyond it is scope change or pagination replay.
  // The elapsed contribution is capped at 48h (reaudit 15):
  // uncapped, a long stall disabled this guard entirely (30
  // days of age authorized a jump to 40,000 launches), and
  // elapsed time alone must never authorize publish. A genuine
  // long-stall catch-up goes through quarantine corroboration.
  const elapsedHours = existing.fetchedAt > 0
    ? Math.max(0, (nowSec - existing.fetchedAt) / 3600) : 0;
  const growthAllowance = Math.max(200, existing.count * 0.1)
    + Math.min(elapsedHours, 48) * 100;
  if (next.uniqueCount - existing.count > growthAllowance) {
    reasons.push("abnormal-growth");
    notes.push(
      `Hookit feed grew from ${existing.count} to ${next.uniqueCount} launches in one step`,
    );
  }
  if ((existing.volume24h >= 10_000 && next.volume24h > existing.volume24h * 10)
      || (existing.trades24h >= 100 && next.trades24h > existing.trades24h * 20)) {
    reasons.push("activity-explosion");
    notes.push("Hookit feed activity exploded versus the previous snapshot (possible unit/scope change)");
  }
  if (existing.liquidity != null && next.liquidity != null
      && existing.liquidity >= 100_000
      && (next.liquidity < existing.liquidity * 0.2
        || next.liquidity > existing.liquidity * 5)) {
    reasons.push("liquidity-shift");
    notes.push("Aggregate reported liquidity shifted abnormally versus the previous snapshot");
  }
  if (reasons.length === 0) return;
  if (corroborates(priorQuarantine, existing, next, nowSec)) return;
  throw new PublishQuarantineError(
    `${notes.join("; ")}; candidate quarantined, previous snapshot retained pending a consistent re-observation.`,
    {
      v: 1,
      // Keep the first observation time when the same candidate is
      // re-quarantined against the same baseline, so the
      // corroboration clock measures the candidate's stability,
      // not the latest run. A changed candidate starts fresh.
      // Reaudit 8: an expired record (>12h) must not keep its
      // original observedAt, or corroboration can never succeed
      // again and the candidate wedges forever. Expired means
      // this run is a fresh first observation.
      observedAt: priorQuarantine
          && nowSec - priorQuarantine.observedAt >= 0
          && nowSec - priorQuarantine.observedAt <= 12 * 3600
          && corroboratesShape(priorQuarantine, existing, next)
        ? priorQuarantine.observedAt
        : nowSec,
      existingCount: existing.count,
      existingFetchedAt: existing.fetchedAt,
      candidate: { ...next },
      reasons,
    },
  );
}

/** Same baseline + consistent stats, ignoring separation window. */
function corroboratesShape(
  record: QuarantineRecord,
  existing: ExistingBoard,
  next: CandidateStats,
): boolean {
  return corroborates(
    { ...record, observedAt: 0 }, existing, next, 20 * 60,
  );
}

/**
 * History-read integrity: per-bucket exact counts already prove
 * pagination completeness (selectAll); this proves the rows
 * themselves are consistent. Duplicate (address, bucket) pairs or
 * out-of-window capture stamps mean the guard would judge on
 * corrupt evidence, so the run refuses rather than publishing
 * scores built on it. Missing buckets are normal after a stall.
 */
export function validateHistoryRows(
  rows: Record<string, unknown>[],
  buckets: number[],
): void {
  const allowed = new Set(buckets);
  const seen = new Set<string>();
  for (const row of rows) {
    const address = String(row.address ?? "").toLowerCase();
    const bucket = Number(row.hour_bucket);
    const capturedAt = Number(row.captured_at);
    if (!isEvmAddress(address) || !Number.isInteger(bucket)
        || !allowed.has(bucket)
        || !Number.isFinite(capturedAt)
        || capturedAt < bucket * 3600 - 3600
        || capturedAt > bucket * 3600 + 7200) {
      throw new Error(
        "Snapshot history read returned inconsistent rows; keeping the previous snapshot.",
      );
    }
    const key = `${bucket}:${address}`;
    if (seen.has(key)) {
      throw new Error(
        "Snapshot history read returned duplicate rows; keeping the previous snapshot.",
      );
    }
    seen.add(key);
    for (const field of ["market_cap", "liquidity", "volume24h", "trades24h"]) {
      const value = Number(row[field] ?? 0);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(
          "Snapshot history read returned invalid values; keeping the previous snapshot.",
        );
      }
    }
    if (row.coverage != null
        && !["complete", "partial", "insufficient"].includes(String(row.coverage))) {
      throw new Error(
        "Snapshot history read returned invalid coverage; keeping the previous snapshot.",
      );
    }
  }
}

function cappedJson(value: unknown, fallback: unknown): unknown {
  try {
    // Depth first (reaudit 14): stringify itself recurses, so a
    // value that somehow bypassed validatePool must be refused
    // before it reaches a recursive serializer or the payload
    // string cleaner.
    if (!jsonDepthWithin(value)) return fallback;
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
/** Cumulative history-read row budget (reaudit 14): the plan
 *  below and selectHistory's during-collection enforcement
 *  share it, so a growing board degrades the history window
 *  instead of crossing a cliff where every refresh hard-fails
 *  after paying the full read. */
export const HISTORY_ROW_BUDGET = 750_000;

export function historyBuckets(
  bucket: number, boardCount = 0, maxRows = HISTORY_ROW_BUDGET,
): number[] {
  // Reaudit 9: 95 buckets x board size hits the 750k history-read
  // bound near 7,900 tracked launches and every refresh then
  // fails after paying the full read. Widen the anchor stride as
  // the board grows: stride 12 caps near 10,400, stride 24 near
  // 12,500, stride 48 near 14,400. Below 6,500 the bucket set is
  // unchanged.
  // Reaudit 14: past ~14,400 the fixed tiers ran out and the
  // read crossed the budget again. Keep widening the stride,
  // then shrink the dense window from the oldest end (newest
  // buckets kept), then drop anchors, so the planned read
  // always fits the budget at the estimated board size. A
  // sparser history only delays liquidity acceptance (the
  // conservative direction); publish/quarantine guards do not
  // read history and are untouched.
  let stride = boardCount > 12_500 ? 48
    : boardCount > 9_500 ? 24
    : boardCount > 6_500 ? 12 : 6;
  const anchorsFor = (s: number): number[] => {
    const anchors: number[] = [];
    for (let b = bucket - 54; b >= bucket - 330; b -= s) anchors.push(b);
    return anchors;
  };
  let anchors = anchorsFor(stride);
  if (boardCount > 0) {
    while ((48 + anchors.length) * boardCount > maxRows
        && stride < 384) {
      stride *= 2;
      anchors = anchorsFor(stride);
    }
  }
  let denseCount = 48;
  if (boardCount > 0 && (denseCount + anchors.length) * boardCount > maxRows) {
    denseCount = Math.floor(maxRows / boardCount) - anchors.length;
    if (denseCount < 1) {
      anchors = [];
      denseCount = Math.max(1, Math.floor(maxRows / boardCount));
    }
  }
  const buckets: number[] = [];
  for (let b = bucket - denseCount; b < bucket; b++) buckets.push(b);
  buckets.push(...anchors);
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
    liquidity: number;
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
      quote_asset: (p.quoteAsset ?? "").trim().slice(0, 40),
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
      liquidity: unique.reduce((s, p) => s + Math.max(0, p.liquidity ?? 0), 0),
    },
  };
}
