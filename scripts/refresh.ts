// Hourly refresh (GitHub Actions): fetch Hookit's public launches
// API, validate + score + stability-guard, then publish atomically
// to Supabase via the publish_snapshot RPC (service-role key from
// the environment; never committed, never sent to the browser).
//
// Usage:
//   bun scripts/refresh.ts              # live publish
//   bun scripts/refresh.ts --dry-run    # fetch + build, publish nothing
//   bun scripts/refresh.ts --dry-run --fixture tests/fixtures/feed.json
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (live mode only).

import { readFileSync } from "node:fs";
import { hourBucket, type SnapshotPoint } from "../shared/monitor";
import { isEvmAddress } from "../shared/scoring";
import {
  assertPublishGuards, buildPublishPayload, HISTORY_COLS, historyBuckets,
  parseQuarantineRecord, PublishQuarantineError, validateFeed,
  validateHistoryRows, type ExistingBoard, type QuarantineRecord,
} from "./refresh-lib";
import {
  readCappedBody, validateSupabaseOrigin,
} from "../functions/_lib/supabase";

const LAUNCHES_URL = "https://www.hookit.fun/api/launches";

function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx < 0) return null;
  const value = process.argv[idx + 1];
  // Missing value must be a usage error (reaudit 16): --fixture
  // with no path silently became a live publish.
  if (!value || value.startsWith("--"))
    throw new Error(`${flag} requires a value`);
  return value;
}
for (const a of process.argv.slice(2)) {
  if (a.startsWith("--") && !["--dry-run", "--fixture"].includes(a))
    throw new Error(`unknown flag ${a}`);
}

const FEED_CAP = 48 * 1024 * 1024;
const DB_PAGE_CAP = 32 * 1024 * 1024;

async function fetchJson(
  url: string, init: RequestInit = {}, withTotal = false,
  timeoutMs = 60_000, capBytes: number = DB_PAGE_CAP,
): Promise<unknown> {
  // Transient upstream/database failures (network, timeout, 429, 5xx)
  // retry with jittered backoff: one blip must not fail the whole
  // refresh and leave the board stale until the next slot. Every
  // write through here is idempotent (merge-duplicates upsert or
  // delete), so a retry after an ambiguous failure cannot
  // duplicate rows. Non-transient 4xx fails immediately. A 429
  // Retry-After is honoured up to a cap so a rate-limited upstream
  // is not hammered inside its own penalty window.
  // Bodies are stream-capped per call (reaudit 13: feed 48MB,
  // database pages 32MB) and upstream error bodies are never
  // read into errors/logs/annotations: fixed reason + status.
  let lastError: unknown = null;
  let retryAfterMs = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const headers = {
        accept: "application/json", ...(init.headers ?? {}),
      } as Record<string, string>;
      const res = await fetch(url, {
        ...init,
        // The service key rides a custom header fetch does not
        // strip on cross-origin redirect: never follow one when
        // credentials are attached.
        redirect: headers.authorization ? "error" : "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        const error = new Error(
          `upstream answered ${res.status}`) as Error & { status?: number };
        error.status = res.status;
        if (res.status !== 429 && res.status < 500) throw error;
        const retryAfter = Number(res.headers.get("retry-after"));
        retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 30_000) : 0;
        lastError = error;
      } else {
        const buf = await readCappedBody(res, capBytes);
        if (!buf) {
          // Deterministic breach: retrying re-downloads the same
          // oversized body. Fail with a fixed reason.
          const error = new Error(
            "upstream response exceeded size cap") as Error & { status?: number };
          error.status = 0;
          throw error;
        }
        let body: unknown = null;
        if (buf.length) {
          try {
            body = JSON.parse(new TextDecoder().decode(buf)) as unknown;
          } catch {
            const error = new Error(
              "upstream returned invalid JSON") as Error & { status?: number };
            error.status = 0;
            throw error;
          }
        }
        if (!withTotal) return body;
        // PostgREST exact count: Content-Range "0-999/431234".
        const range = res.headers.get("content-range") ?? "";
        const total = Number(range.split("/")[1]);
        return { body, total: Number.isFinite(total) ? total : null };
      }
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (typeof status === "number"
          && (status === 0 || (status >= 400 && status < 500 && status !== 429)))
        throw error;
      lastError = error;
    }
    if (attempt < 3) {
      console.error(
        `fetch attempt ${attempt} failed (${lastError instanceof Error ? lastError.message : String(lastError)}); retrying`,
      );
      const backoff = Math.max(
        retryAfterMs, attempt * 3000 + Math.random() * 1000,
      );
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

interface SupabaseEnv { url: string; serviceKey: string }

function supabaseEnv(): SupabaseEnv {
  const url = (process.env.SUPABASE_URL ?? "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !serviceKey) {
    throw new Error(
      "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (GitHub Actions secrets).",
    );
  }
  // Never send the service key to a non-https or credentialed
  // origin from a misconfigured secret (reaudit 13).
  return { url: validateSupabaseOrigin(url), serviceKey };
}

function restHeaders(env: SupabaseEnv): Record<string, string> {
  return {
    apikey: env.serviceKey,
    authorization: `Bearer ${env.serviceKey}`,
    "content-type": "application/json",
  };
}

/**
 * Paginated PostgREST select (1000-row pages, fetched 8 at a time).
 *
 * The bound must fit the history read: historyQuery spans 48 dense
 * hour buckets plus ~47 sparse anchors, and every tracked launch
 * (~4,500 and growing) has a row per bucket, so that one select
 * legitimately returns 400k+ rows. A 50k cap (2026-12-30 reaudit)
 * threw on every refresh before publish and left the board stale
 * for hours. 750k leaves headroom for board growth while still
 * refusing a truly unbounded scan; the exact count is checked from
 * the first page's Content-Range before the rest is fetched.
 */
// Must equal HISTORY_ROW_BUDGET in refresh-lib.ts (the
// history plan and this scan cap share the budget; kept as a
// literal here so the bound is visible at the scan site).
export const MAX_SELECT_ROWS = 750_000;
const PAGE = 1000;
const PAGE_CONCURRENCY = 8;

export async function selectAll(
  env: SupabaseEnv, table: string, query: string,
  maxRows: number = MAX_SELECT_ROWS,
): Promise<Record<string, unknown>[]> {
  // Same ORDER BY refusal as the handlers copy (reaudit 16):
  // offset pagination without a stable order duplicates/drops.
  if (!/(^|&)order=/.test(query))
    throw new Error("selectAll requires an explicit order");
  const pageUrl = (offset: number) =>
    `${env.url}/rest/v1/${table}?${query}&limit=${PAGE}&offset=${offset}`;
  // First page carries an exact count so an over-bound table fails
  // immediately instead of after hundreds of page fetches.
  const first = await fetchJson(pageUrl(0), {
    headers: { ...restHeaders(env), prefer: "count=exact" },
  }, true) as { body: Record<string, unknown>[]; total: number | null };
  const rows = [...first.body];
  const total = first.total;
  // Silent-truncation guard (reaudit4): when the exact total is
  // known, every page must carry exactly the rows its offset
  // implies. A short first page used to return before the total
  // was even checked, publishing from a truncated read.
  const expectPage = (offset: number, page: Record<string, unknown>[]) => {
    if (page.length > PAGE) {
      throw new Error(
        `selectAll ${table} page at offset ${offset} returned ${page.length} rows, over the ${PAGE} page size; refusing truncated scan`,
      );
    }
    if (total == null) return;
    const expected = Math.min(PAGE, total - offset);
    if (page.length !== expected) {
      throw new Error(
        `selectAll ${table} page at offset ${offset} returned ${page.length} rows, expected ${expected} of ${total} total; refusing truncated scan`,
      );
    }
  };
  if (total != null && (!Number.isSafeInteger(total) || total < 0)) {
    throw new Error(
      `selectAll ${table} reported an invalid exact total (${total}); refusing truncated scan`,
    );
  }
  if (total != null && total > maxRows) {
    throw new Error(
      `selectAll ${table} has ${total} rows, over the ${maxRows} bound; refusing unbounded scan`,
    );
  }
  expectPage(0, first.body);
  if (first.body.length < PAGE) return rows;
  // Without a count, page until a short page, still bounded.
  const lastOffset = total != null
    ? Math.floor((total - 1) / PAGE) * PAGE
    : maxRows;
  const offsets: number[] = [];
  for (let offset = PAGE; offset <= lastOffset; offset += PAGE) {
    offsets.push(offset);
  }
  const pages = new Map<number, Record<string, unknown>[]>();
  for (let i = 0; i < offsets.length; i += PAGE_CONCURRENCY) {
    const batch = offsets.slice(i, i + PAGE_CONCURRENCY);
    const fetched = await Promise.all(batch.map(async (offset) => ({
      offset,
      page: await fetchJson(pageUrl(offset), {
        headers: restHeaders(env),
      }) as Record<string, unknown>[],
    })));
    for (const { offset, page } of fetched) {
      expectPage(offset, page);
      pages.set(offset, page);
    }
    // Countless fallback: stop once a short page ends the table.
    if (total == null && fetched.some(({ page }) => page.length < PAGE)) {
      const end = Math.min(
        ...fetched.filter(({ page }) => page.length < PAGE)
          .map(({ offset }) => offset),
      );
      for (const offset of [...pages.keys()]) {
        if (offset > end) pages.delete(offset);
      }
      break;
    }
  }
  for (const offset of offsets) {
    const page = pages.get(offset);
    if (!page) break;
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  if (rows.length > maxRows) {
    throw new Error(
      `selectAll ${table} exceeded ${maxRows} rows; refusing unbounded scan`,
    );
  }
  if (total != null && rows.length !== total) {
    throw new Error(
      `selectAll ${table} collected ${rows.length} rows, expected ${total} total; refusing truncated scan`,
    );
  }
  return rows;
}

/**
 * History read, one hour bucket at a time. The previous single
 * or-filtered select spanned ~95 buckets / 400k+ rows; with only a
 * (hour_bucket) index and order by hour_bucket,address, Postgres
 * re-sorted the whole matched set for every 1000-row page, and
 * 8-way parallel pages multiplied that on a nano instance. It
 * worked until the table grew, then every run from 2026-12-30
 * 16:07 UTC failed before publish and the board stalled ~3.5h
 * (dispatch was fine; the step itself failed). Per bucket, each
 * page query filters one bucket via the bucket index and sorts
 * only that bucket's ~5k rows. Same bucket set, same columns,
 * same ascending order as the old historyQuery.
 */
export async function selectHistory(
  env: SupabaseEnv, bucket: number, boardCount = 0,
  maxRows = MAX_SELECT_ROWS,
): Promise<Record<string, unknown>[]> {
  const buckets = historyBuckets(bucket, boardCount, maxRows);
  // Fetch priority (reaudit 14): newest dense buckets first,
  // then sparse anchors newest-first. The cumulative row
  // budget is enforced DURING collection: each in-flight
  // bucket reserves its allocation, so collected + reserved
  // never exceeds maxRows. A bucket that does not fit its
  // allocation (history larger than the feed estimate) is
  // retried sequentially against the true remaining budget;
  // one that still does not fit is dropped and logged, so
  // the window degrades instead of every refresh hard-failing
  // after paying the full read. Non-budget errors still fail
  // the run: partial history from a database outage must not
  // silently weaken the liquidity guard.
  const priority = [...buckets].sort((a, b) =>
    (a >= bucket - 48 ? 0 : 1) - (b >= bucket - 48 ? 0 : 1) || b - a);
  const byBucket = new Map<number, Record<string, unknown>[]>();
  const deferred: number[] = [];
  let collected = 0;
  let reserved = 0;
  let maxBucketRows = 0;
  const overBound = (e: unknown) => e instanceof Error
    && /over the \d+ bound|exceeded \d+ rows/.test(e.message);
  const fetchBucket = (b: number, cap: number) => selectAll(
    env, "launch_snapshots",
    `select=${HISTORY_COLS}&hour_bucket=eq.${b}&order=address.asc`,
    cap,
  );
  let next = 0;
  const worker = async () => {
    while (next < priority.length) {
      const b = priority[next++]!;
      const estimate = Math.max(1, Math.min(
        Math.max(boardCount, maxBucketRows,
          Math.ceil(maxRows / Math.max(1, priority.length))),
        Math.ceil(maxRows / 4) || 1,
      ));
      const cap = Math.min(estimate, maxRows - collected - reserved);
      if (cap <= 0) { deferred.push(b); continue; }
      reserved += cap;
      try {
        const rows = await fetchBucket(b, cap);
        byBucket.set(b, rows);
        collected += rows.length;
        if (rows.length > maxBucketRows) maxBucketRows = rows.length;
      } catch (e) {
        if (!overBound(e)) throw e;
        deferred.push(b);
      } finally {
        reserved -= cap;
      }
    }
  };
  // 4 buckets in flight; pages within a bucket already fan out.
  await Promise.all(Array.from({ length: 4 }, worker));
  // Sequential retry of deferred buckets against the exact
  // remaining budget, same priority order.
  const dropped: number[] = [];
  for (const b of priority.filter((x) => deferred.includes(x))) {
    const remaining = maxRows - collected;
    if (remaining <= 0) { dropped.push(b); continue; }
    try {
      const rows = await fetchBucket(b, remaining);
      byBucket.set(b, rows);
      collected += rows.length;
    } catch (e) {
      if (!overBound(e)) throw e;
      dropped.push(b);
    }
  }
  if (dropped.length) {
    console.error(JSON.stringify({
      stage: "history-degraded",
      plannedBuckets: buckets.length,
      fetchedBuckets: byBucket.size,
      droppedBuckets: dropped.length,
      collectedRows: collected,
      maxRows,
    }));
  }
  const rows: Record<string, unknown>[] = [];
  for (const b of buckets) rows.push(...(byBucket.get(b) ?? []));
  if (rows.length > maxRows) {
    throw new Error(
      `selectHistory collected ${rows.length} rows, over the ${maxRows} bound; refusing unbounded scan`,
    );
  }
  return rows;
}

function toPoint(r: Record<string, unknown>): SnapshotPoint {
  return {
    address: String(r.address),
    hourBucket: Number(r.hour_bucket),
    capturedAt: Number(r.captured_at),
    name: String(r.name ?? ""),
    ticker: String(r.ticker ?? ""),
    creator: String(r.creator ?? ""),
    // History rows are slim (guard columns only); score/band/fee/
    // hooks default rather than reading as NaN/undefined.
    score: Number(r.score ?? 0),
    band: (r.band ?? "caution") as SnapshotPoint["band"],
    marketCap: Number(r.market_cap ?? 0),
    liquidity: Number(r.liquidity ?? 0),
    volume24h: Number(r.volume24h ?? 0),
    trades24h: Number(r.trades24h ?? 0),
    effectiveFeeBps: r.effective_fee_bps == null
      ? null : Number(r.effective_fee_bps),
    coverage: r.coverage as SnapshotPoint["coverage"],
    hooks: (r.hooks ?? {}) as Record<string, boolean>,
    evolve: r.evolve === true,
    gatedBuy: r.gated_buy === true,
    velocityFee: r.velocity_fee === true,
  };
}

// Run state shared with the failure handler so a failed or
// quarantined run can still record health/quarantine in meta
// (counts, times and reason codes only; safe if read publicly).
interface RunState {
  env: SupabaseEnv | null;
  live: boolean;
  startedMs: number;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
}
const runState: RunState = {
  env: null, live: false, startedMs: Date.now(),
  lastSuccessAt: null, consecutiveFailures: 0,
};

function healthRecord(outcome: {
  successAt?: number;
  published?: number;
  quarantined: boolean;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  return JSON.stringify({
    lastSuccessAt: outcome.successAt ?? runState.lastSuccessAt,
    lastAttemptAt: nowSec,
    lastFailureAt: outcome.successAt ? null : nowSec,
    consecutiveFailures: outcome.successAt
      ? 0 : runState.consecutiveFailures + 1,
    lastDurationSec: Math.round((Date.now() - runState.startedMs) / 1000),
    lastPublished: outcome.published ?? null,
    quarantined: outcome.quarantined,
  });
}

/** Best-effort failure/quarantine bookkeeping. Never masks the
 *  original error: if the database is the thing that failed, this
 *  write fails too and the run still reports the first cause. */
async function recordFailure(
  quarantine: QuarantineRecord | null,
): Promise<void> {
  if (!runState.live || !runState.env) return;
  // Overlap guard (reaudit 13): if a newer run already published
  // after this run started, its success health is fresher than
  // this failure. Writing failure/quarantine over it would mark
  // a healthy board failed (and re-quarantine a cleared board).
  try {
    const rows = await fetchJson(
      `${runState.env.url}/rest/v1/meta?select=key,value`
        + "&key=in.(fetchedAt,refreshHealth)",
      { headers: restHeaders(runState.env) }, false, 15_000,
    ) as Record<string, unknown>[];
    const meta = new Map(rows.map((r) => [String(r.key), String(r.value)]));
    const startedSec = Math.floor(runState.startedMs / 1000);
    let lastSuccessAt = Number(meta.get("fetchedAt") ?? 0);
    try {
      const health = JSON.parse(meta.get("refreshHealth") ?? "{}") as
        Record<string, unknown>;
      if (typeof health.lastSuccessAt === "number")
        lastSuccessAt = Math.max(lastSuccessAt, health.lastSuccessAt);
    } catch { /* fetchedAt alone still guards */ }
    if (lastSuccessAt >= startedSec && lastSuccessAt > 0) {
      console.error(
        "failure record skipped: newer publish landed during this run");
      return;
    }
    // Early failures (feed/board reads) reach here before the
    // main flow loaded prior health into runState (reaudit 15):
    // merge it from this guard read, or the failure write below
    // erases lastSuccessAt and resets consecutiveFailures to 1
    // on every upstream outage.
    if (runState.lastSuccessAt == null && runState.consecutiveFailures === 0) {
      try {
        const health = JSON.parse(meta.get("refreshHealth") ?? "{}") as
          Record<string, unknown>;
        runState.lastSuccessAt = typeof health.lastSuccessAt === "number"
          ? health.lastSuccessAt
          : (lastSuccessAt > 0 ? lastSuccessAt : null);
        runState.consecutiveFailures =
          typeof health.consecutiveFailures === "number"
            && Number.isFinite(health.consecutiveFailures)
            ? Math.max(0, Math.trunc(health.consecutiveFailures)) : 0;
      } catch {
        runState.lastSuccessAt = lastSuccessAt > 0 ? lastSuccessAt : null;
      }
    }
  } catch {
    // Guard read failed (database may be the failure): fall
    // through to the best-effort write below, as before.
  }
  const rows = [
    { key: "refreshHealth", value: healthRecord({ quarantined: quarantine != null }) },
    ...(quarantine
      ? [{ key: "refreshQuarantine", value: JSON.stringify(quarantine) }]
      : []),
  ];
  try {
    await fetchJson(
      `${runState.env.url}/rest/v1/meta?on_conflict=key`,
      {
        method: "POST",
        headers: {
          ...restHeaders(runState.env),
          prefer: "resolution=merge-duplicates,return=minimal",
        },
        body: JSON.stringify(rows),
      },
      false, 15_000,
    );
  } catch (error) {
    console.error("health record deferred:",
      error instanceof Error ? error.message : String(error));
  }
}

/**
 * Strip NULs and lone surrogates (feed text sliced mid-emoji
 * leaves surrogates PostgREST rejects) from every string in
 * the publish payload. Depth-bounded (reaudit 14): a value
 * nested past 32 levels is dropped to null instead of
 * recursing until the stack overflows and stalls refresh.
 * Legitimate payload nesting is a handful of levels, and
 * validatePool already caps feed markets/modules at 16.
 */
export function cleanPayloadStrings(v: unknown, depth = 0): unknown {
  if (typeof v === "string")
    return v.replace(/\u0000/g, "")
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
  if (depth >= 32) return null;
  if (Array.isArray(v)) return v.map((x) => cleanPayloadStrings(x, depth + 1));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, cleanPayloadStrings(x, depth + 1)]));
  return v;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const fixture = argValue("--fixture");
  runState.live = !dryRun && !fixture;
  const nowSec = Math.floor(Date.now() / 1000);
  const bucket = hourBucket(nowSec);

  // Env first (non-fixture): a Hookit fetch failure must still be
  // recordable in refreshHealth, which needs the database handle.
  let env: SupabaseEnv | null = null;
  if (!fixture) {
    env = supabaseEnv();
    runState.env = env;
  }
  const raw = fixture
    ? JSON.parse(readFileSync(fixture, "utf8"))
    : await fetchJson(LAUNCHES_URL, {}, false, 30_000, FEED_CAP);
  const feed = validateFeed(raw);

  let historyByAddress = new Map<string, SnapshotPoint[]>();
  let existing: ExistingBoard = {
    count: 0, volume24h: 0, trades24h: 0, fetchedAt: 0, insufficient: 0,
  };
  let priorQuarantine: QuarantineRecord | null = null;

  if (!fixture && env) {
    const [boardRows, metaRows, historyRows] = await Promise.all([
      selectAll(env, "launches",
        "select=volume24h,trades24h,coverage,liquidity,reported_liquidity&order=address.asc"),
      // Key-filtered: the meta table also holds growing launch-admin
      // audit snapshots; reading it whole every run scales with them.
      selectAll(env, "meta",
        "select=key,value&key=in.(fetchedAt,ethUsd,scoringVersion,auditCounts,refreshHealth,refreshQuarantine)&order=key.asc"),
      // Dense 48h + sparse anchors to the retention edge, slim
      // guard columns, read per bucket (see selectHistory): an
      // unaccepted inflated level must not become verified by
      // history-window expiry.
      selectHistory(env, bucket, feed.pools.length),
    ]);
    validateHistoryRows(historyRows, historyBuckets(bucket, feed.pools.length));
    console.log(JSON.stringify({
      stage: "reads-done", boardRows: boardRows.length,
      historyRows: historyRows.length,
      elapsedSec: Math.floor(Date.now() / 1000) - nowSec,
    }));
    const meta = new Map(metaRows.map((r) => [String(r.key), String(r.value)]));
    // Finite-only sums (a NaN row must not disable the publish
    // guards) and reported liquidity, matching the candidate
    // aggregate basis; stored liquidity is the capped effective
    // figure and comparing across bases trips or masks shifts.
    const finite = (v: unknown) => {
      const n = Number(v ?? 0);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    existing = {
      count: boardRows.length,
      volume24h: boardRows.reduce((s, r) => s + finite(r.volume24h), 0),
      trades24h: boardRows.reduce((s, r) => s + finite(r.trades24h), 0),
      fetchedAt: Number(meta.get("fetchedAt") ?? 0),
      insufficient: boardRows.filter((r) => r.coverage === "insufficient").length,
      liquidity: boardRows.reduce(
        (s, r) => s + finite(r.reported_liquidity ?? r.liquidity), 0),
    };
    priorQuarantine = parseQuarantineRecord(meta.get("refreshQuarantine"));
    try {
      const prior = JSON.parse(meta.get("refreshHealth") ?? "{}") as
        Record<string, unknown>;
      runState.lastSuccessAt = typeof prior.lastSuccessAt === "number"
        ? prior.lastSuccessAt
        : (existing.fetchedAt > 0 ? existing.fetchedAt : null);
      runState.consecutiveFailures =
        typeof prior.consecutiveFailures === "number"
          && Number.isFinite(prior.consecutiveFailures)
          ? Math.max(0, Math.trunc(prior.consecutiveFailures)) : 0;
    } catch {
      runState.lastSuccessAt = existing.fetchedAt > 0
        ? existing.fetchedAt : null;
    }
    for (const r of historyRows) {
      const point = toPoint(r);
      const list = historyByAddress.get(point.address) ?? [];
      list.push(point);
      historyByAddress.set(point.address, list);
    }
  }

  const payload = buildPublishPayload(feed, historyByAddress, nowSec);
  payload.launches = cleanPayloadStrings(payload.launches) as typeof payload.launches;
  payload.snapshots = cleanPayloadStrings(payload.snapshots) as typeof payload.snapshots;
  // Suspicious candidates quarantine (PublishQuarantineError):
  // last-known-good stays published, the record is persisted by
  // the failure handler, and only a later consistent observation
  // can corroborate. Snapshot age never authorizes publish.
  assertPublishGuards(existing, {
    uniqueCount: payload.summary.published,
    volume24h: payload.summary.volume24h,
    trades24h: payload.summary.trades24h,
    insufficient: payload.summary.insufficient,
    liquidity: payload.summary.liquidity,
  }, nowSec, priorQuarantine);
  if (priorQuarantine) {
    console.log(JSON.stringify({
      stage: "quarantine-cleared",
      reasons: priorQuarantine.reasons,
      observedAt: priorQuarantine.observedAt,
    }));
  }

  console.log(JSON.stringify({
    mode: dryRun ? "dry-run" : "publish",
    bucket: payload.bucket,
    ...payload.summary,
    existing: existing.count,
  }));

  if (dryRun) return;
  if (!env) throw new Error("Supabase env missing for publish.");
  // Soft deadline inside the workflow's 10-min timeout: starting
  // a non-atomic batched publish that the runner then kills
  // mid-way is worse than refusing and keeping last-known-good.
  if (Date.now() - runState.startedMs > 8 * 60_000) {
    throw new Error(
      "Refresh exceeded its 8-minute soft deadline before publish; keeping the previous snapshot.",
    );
  }
  // Monotonic guard: workflow concurrency serialises GitHub runs,
  // but a manual/local run can race one. Never let an older fetch
  // overwrite (or stale-delete) a newer published snapshot.
  const assertNoNewerPublish = async () => {
    const currentMeta = await selectAll(env!, "meta", "select=key,value&key=eq.fetchedAt&order=key.asc");
    const publishedAt = Number(currentMeta[0]?.value ?? 0);
    if (publishedAt >= nowSec && publishedAt > 0) {
      throw new Error(
        `A newer snapshot (${publishedAt}) is already published; refusing to overwrite it with this older fetch (${nowSec}).`,
      );
    }
  };
  await assertNoNewerPublish();
  // Publish in small batches: one 8MB+ RPC body is rejected by PostgREST.
  // Board/snapshot batches re-check the monotonic guard as they
  // go (reaudit 15): previously only deletes/meta were guarded,
  // so an older concurrent run could upsert its stale board rows
  // over a newer publish that landed after the first check.
  const upsert = async (
    table: string, rows: Record<string, unknown>[], conflict: string,
    guard = false,
  ) => {
    for (let i = 0; i < rows.length; i += 200) {
      if (guard && (i / 200) % 5 === 0) await assertNoNewerPublish();
      await fetchJson(`${env!.url}/rest/v1/${table}?on_conflict=${conflict}`, {
        method: "POST",
        headers: { ...restHeaders(env!), prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(rows.slice(i, i + 200)),
      });
    }
  };
  // Order matters because batches are not atomic (observed live
  // 2026-12-27: board mixed new launches with the previous
  // publication identity/audit counts): board first, stale rows
  // out, snapshots next, and meta — the publication identity —
  // only once everything it describes is actually published. A
  // crash mid-publish then leaves an honestly stale label, never
  // a fresh label on a half-written board.
  await upsert("launches", payload.launches, "address", true);
  const keep = new Set(payload.launches.map((r) => String(r.address)));
  // Overlap guard (reaudit 13): only rows fetched at or before
  // this run's fetch may be stale-deleted. A concurrent newer
  // publish's rows (fetched_at > nowSec) are not this run's to
  // remove, even when absent from this older feed.
  const stale = (await selectAll(
    env, "launches", "select=address,fetched_at&order=address.asc"))
    .filter((r) => Number(r.fetched_at) < nowSec)
    .map((r) => String(r.address))
    // Never interpolate an unvalidated stored address into a
    // PostgREST delete filter (reaudit 11 poison-row defense).
    .filter((a) => !keep.has(a) && isEvmAddress(a));
  for (let i = 0; i < stale.length; i += 100) {
    const list = stale.slice(i, i + 100).map((a) => `"${a}"`).join(",");
    await fetchJson(
      `${env.url}/rest/v1/launches?address=in.(${list})&fetched_at=lt.${nowSec}`, {
        method: "DELETE", headers: { ...restHeaders(env), prefer: "return=minimal" },
      });
  }
  await upsert("launch_snapshots", payload.snapshots, "address,hour_bucket", true);
  // Same-bucket ghost rows: refresh runs twice an hour into one
  // hour bucket, and upsert alone never removes a launch that left
  // the feed between the :07 and :37 runs. Its snapshot row then
  // inflated launchesTracked/publication count and read as still
  // present in monitor/health comparisons. Delete this bucket's
  // rows for addresses no longer published (older buckets are
  // history and stay). Before meta, so the publication identity
  // only lands once the count it names is true.
  const ghost = (await selectAll(
    env, "launch_snapshots",
    `select=address,captured_at&hour_bucket=eq.${payload.bucket}&order=address.asc`,
  ))
    // Overlap guard (reaudit 13): a newer concurrent publish in
    // the same bucket stamps captured_at > nowSec; its rows stay.
    .filter((r) => Number(r.captured_at) < nowSec)
    .map((r) => String(r.address)).filter((a) => !keep.has(a) && isEvmAddress(a));
  for (let i = 0; i < ghost.length; i += 100) {
    const list = ghost.slice(i, i + 100).map((a) => `"${a}"`).join(",");
    await fetchJson(
      `${env.url}/rest/v1/launch_snapshots?hour_bucket=eq.${payload.bucket}&captured_at=lt.${nowSec}&address=in.(${list})`,
      { method: "DELETE", headers: { ...restHeaders(env), prefer: "return=minimal" } },
    );
  }
  // Health + quarantine clear ride the same meta write as the
  // publication identity, so status can never claim a success (or
  // a cleared quarantine) for a publish that did not land.
  payload.meta.refreshHealth = healthRecord({
    successAt: nowSec,
    published: payload.summary.published,
    quarantined: false,
  });
  payload.meta.refreshQuarantine = "";
  // Final overlap guard (reaudit 13): re-read fetchedAt right
  // before the meta/health write. If a newer publish landed
  // while this run wrote board/snapshots, its publication
  // identity and health must not be overwritten by this older
  // run. Board rows above are already guarded by fetched_at /
  // captured_at on deletes and merge on upsert.
  const latestMeta = await selectAll(
    env, "meta", "select=key,value&key=eq.fetchedAt&order=key.asc");
  if (Number(latestMeta[0]?.value ?? 0) > nowSec) {
    throw new Error(
      "A newer snapshot was published during this run; "
      + "skipping meta/health write for this older fetch.");
  }
  await upsert("meta", Object.entries(payload.meta).map(([key, value]) => ({ key, value })), "key");
  // Retention delete in day-wide windows: one unbounded DELETE
  // after a stall can time out and fail a run that already
  // published. Bounded windows keep each statement small; a
  // failure here is logged, not fatal, because the board is live.
  try {
    const cutoff = payload.bucket - 24 * 14 + 1;
    const oldest = await fetchJson(
      `${env.url}/rest/v1/launch_snapshots?select=hour_bucket&order=hour_bucket.asc&limit=1`,
      { headers: restHeaders(env) },
    ) as Record<string, unknown>[];
    const oldestBucket = Number(oldest[0]?.hour_bucket ?? cutoff);
    // Cap windows per run (reaudit 8): a poison ancient bucket
    // must not turn retention into thousands of sequential
    // deletes after publish. Remainder goes next run.
    // Reaudit 9: iterate upward from the oldest bucket. Downward
    // from the cutoff re-scanned the same newest 31 windows every
    // run, so a backlog older than 31 windows never cleared.
    // A poison ancient bucket must not wedge retention forever
    // (reaudit 16): sweep everything older than the 31-window
    // span in one statement (own try: a timeout there must not
    // block the normal windows), then window from the clamp.
    const windowStart = cutoff - 31 * 24;
    if (Number.isFinite(oldestBucket) && oldestBucket < windowStart) {
      try {
        await fetchJson(
          `${env.url}/rest/v1/launch_snapshots?hour_bucket=lt.${windowStart}`,
          { method: "DELETE", headers: { ...restHeaders(env), prefer: "return=minimal" } },
        );
      } catch (error) {
        console.error("ancient retention sweep deferred:",
          error instanceof Error ? error.message : String(error));
      }
    }
    let windows = 0;
    const startBucket = Number.isFinite(oldestBucket)
      ? Math.max(oldestBucket, windowStart) : windowStart;
    for (let lo = startBucket; lo < cutoff && windows < 31; lo += 24, windows++) {
      await fetchJson(
        `${env.url}/rest/v1/launch_snapshots?hour_bucket=gte.${lo}&hour_bucket=lt.${Math.min(lo + 24, cutoff)}`,
        { method: "DELETE", headers: { ...restHeaders(env), prefer: "return=minimal" } },
      );
    }
  } catch (error) {
    console.error("retention cleanup deferred:",
      error instanceof Error ? error.message : String(error));
  }
  console.log("published", JSON.stringify({ published: payload.summary.published, bucket: payload.bucket }));
}

// Only run when executed directly, so tests can import selectAll.
if (import.meta.main) {
  main().catch(async (error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    // Persist health (and the quarantine record, when the guards
    // refused a suspicious candidate) before exiting, so public
    // status and admin diagnostics can show consecutive failures
    // and quarantine state without GitHub log access. The run
    // still exits 1: quarantine is a failed publish, honestly.
    const quarantine = error instanceof PublishQuarantineError
      ? error.record : null;
    await recordFailure(quarantine);
    // Surface the failure reason as a workflow annotation: run logs
    // need admin rights, annotations are readable via the public
    // API, and a stale board with no visible cause cost hours on
    // 2026-12-30. Strip the service key if it ever appears, cap
    // length, and escape workflow-command metacharacters.
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
    const safe = (key ? message.split(key).join("[redacted]") : message)
      .slice(0, 400).replace(/%/g, "%25").replace(/\r/g, "%0D")
      .replace(/\n/g, "%0A");
    console.log(quarantine
      ? `::warning title=refresh quarantined::${safe}`
      : `::error title=refresh failed::${safe}`);
    process.exit(1);
  });
}
