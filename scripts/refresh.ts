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
import {
  assertPublishGuards, buildPublishPayload, historyQuery, validateFeed,
  type ExistingBoard,
} from "./refresh-lib";

const LAUNCHES_URL = "https://www.hookit.fun/api/launches";

function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? (process.argv[idx + 1] ?? null) : null;
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<unknown> {
  // Transient upstream/database failures (network, timeout, 429, 5xx)
  // retry with backoff: one blip must not fail the whole refresh and
  // leave the board stale until the next slot. Every write through
  // here is idempotent (merge-duplicates upsert or delete), so a
  // retry after an ambiguous failure cannot duplicate rows.
  // Non-transient 4xx fails immediately.
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(60_000),
        headers: { accept: "application/json", ...(init.headers ?? {}) },
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const error = new Error(`${url} answered ${res.status}: ${body.slice(0, 300)}`);
        if (res.status !== 429 && res.status < 500) throw error;
        lastError = error;
      } else {
        const text = await res.text();
        return text ? JSON.parse(text) : null;
      }
    } catch (error) {
      if (error instanceof Error && / answered 4\d\d:/.test(error.message)
          && !/ answered 429:/.test(error.message)) throw error;
      lastError = error;
    }
    if (attempt < 3) {
      console.error(
        `fetch attempt ${attempt} failed (${lastError instanceof Error ? lastError.message : String(lastError)}); retrying`,
      );
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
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
  return { url, serviceKey };
}

function restHeaders(env: SupabaseEnv): Record<string, string> {
  return {
    apikey: env.serviceKey,
    authorization: `Bearer ${env.serviceKey}`,
    "content-type": "application/json",
  };
}

/** Paginated PostgREST select (1000-row pages). */
async function selectAll(
  env: SupabaseEnv, table: string, query: string,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; offset <= 50_000; offset += 1000) {
    const page = await fetchJson(
      `${env.url}/rest/v1/${table}?${query}&limit=1000&offset=${offset}`,
      { headers: restHeaders(env) },
    ) as Record<string, unknown>[];
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
  throw new Error(`selectAll ${table} exceeded 50k rows; refusing unbounded scan`);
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

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const fixture = argValue("--fixture");
  const nowSec = Math.floor(Date.now() / 1000);
  const bucket = hourBucket(nowSec);

  const raw = fixture
    ? JSON.parse(readFileSync(fixture, "utf8"))
    : await fetchJson(LAUNCHES_URL);
  const feed = validateFeed(raw);

  let historyByAddress = new Map<string, SnapshotPoint[]>();
  let existing: ExistingBoard = {
    count: 0, volume24h: 0, trades24h: 0, fetchedAt: 0, insufficient: 0,
  };
  let env: SupabaseEnv | null = null;

  if (!fixture) {
    env = supabaseEnv();
    const [boardRows, metaRows, historyRows] = await Promise.all([
      selectAll(env, "launches", "select=volume24h,trades24h,coverage&order=address.asc"),
      selectAll(env, "meta", "select=key,value&order=key.asc"),
      // Dense 48h + sparse anchors to the retention edge, slim
      // guard columns (see historyQuery): an unaccepted inflated
      // level must not become verified by history-window expiry.
      selectAll(env, "launch_snapshots", historyQuery(bucket)),
    ]);
    const meta = new Map(metaRows.map((r) => [String(r.key), String(r.value)]));
    existing = {
      count: boardRows.length,
      volume24h: boardRows.reduce((s, r) => s + Number(r.volume24h ?? 0), 0),
      trades24h: boardRows.reduce((s, r) => s + Number(r.trades24h ?? 0), 0),
      fetchedAt: Number(meta.get("fetchedAt") ?? 0),
      insufficient: boardRows.filter((r) => r.coverage === "insufficient").length,
    };
    for (const r of historyRows) {
      const point = toPoint(r);
      const list = historyByAddress.get(point.address) ?? [];
      list.push(point);
      historyByAddress.set(point.address, list);
    }
  }

  const payload = buildPublishPayload(feed, historyByAddress, nowSec);
  // Feed text sliced mid-emoji leaves lone surrogates PostgREST rejects.
  const clean = (v: unknown): unknown => typeof v === "string"
    ? v.replace(/\u0000/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    : Array.isArray(v) ? v.map(clean)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
    : v;
  payload.launches = clean(payload.launches) as typeof payload.launches;
  payload.snapshots = clean(payload.snapshots) as typeof payload.snapshots;
  assertPublishGuards(existing, {
    uniqueCount: payload.summary.published,
    volume24h: payload.summary.volume24h,
    trades24h: payload.summary.trades24h,
    insufficient: payload.summary.insufficient,
  }, nowSec);

  console.log(JSON.stringify({
    mode: dryRun ? "dry-run" : "publish",
    bucket: payload.bucket,
    ...payload.summary,
    existing: existing.count,
  }));

  if (dryRun) return;
  if (!env) throw new Error("Supabase env missing for publish.");
  // Monotonic guard: workflow concurrency serialises GitHub runs,
  // but a manual/local run can race one. Never let an older fetch
  // overwrite (or stale-delete) a newer published snapshot.
  const currentMeta = await selectAll(env, "meta", "select=key,value&key=eq.fetchedAt");
  const publishedAt = Number(currentMeta[0]?.value ?? 0);
  if (publishedAt > nowSec) {
    throw new Error(
      `A newer snapshot (${publishedAt}) is already published; refusing to overwrite it with this older fetch (${nowSec}).`,
    );
  }
  // Publish in small batches: one 8MB+ RPC body is rejected by PostgREST.
  const upsert = async (table: string, rows: Record<string, unknown>[], conflict: string) => {
    for (let i = 0; i < rows.length; i += 200) {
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
  await upsert("launches", payload.launches, "address");
  const keep = new Set(payload.launches.map((r) => String(r.address)));
  const stale = (await selectAll(env, "launches", "select=address&order=address.asc"))
    .map((r) => String(r.address)).filter((a) => !keep.has(a));
  for (let i = 0; i < stale.length; i += 100) {
    const list = stale.slice(i, i + 100).map((a) => `"${a}"`).join(",");
    await fetchJson(`${env.url}/rest/v1/launches?address=in.(${list})`, {
      method: "DELETE", headers: { ...restHeaders(env), prefer: "return=minimal" },
    });
  }
  await upsert("launch_snapshots", payload.snapshots, "address,hour_bucket");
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
    `select=address&hour_bucket=eq.${payload.bucket}&order=address.asc`,
  )).map((r) => String(r.address)).filter((a) => !keep.has(a));
  for (let i = 0; i < ghost.length; i += 100) {
    const list = ghost.slice(i, i + 100).map((a) => `"${a}"`).join(",");
    await fetchJson(
      `${env.url}/rest/v1/launch_snapshots?hour_bucket=eq.${payload.bucket}&address=in.(${list})`,
      { method: "DELETE", headers: { ...restHeaders(env), prefer: "return=minimal" } },
    );
  }
  await upsert("meta", Object.entries(payload.meta).map(([key, value]) => ({ key, value })), "key");
  await fetchJson(`${env.url}/rest/v1/launch_snapshots?hour_bucket=lt.${payload.bucket - 24 * 14 + 1}`, {
    method: "DELETE", headers: { ...restHeaders(env), prefer: "return=minimal" },
  });
  console.log("published", JSON.stringify({ published: payload.summary.published, bucket: payload.bucket }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
