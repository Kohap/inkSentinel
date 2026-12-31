// Regression: refresh stalled again 2026-12-30 16:07 UTC. Dispatch
// was fine (every :07/:37 run arrived); the refresh step failed
// before publish. The single or-filtered history select re-sorted
// ~400k rows per 1000-row page (only a (hour_bucket) index), which
// the nano instance could no longer sustain as the table grew.
// History is now read one bucket at a time, same bucket set.
import { afterEach, describe, expect, test } from "bun:test";
import { selectHistory } from "../scripts/refresh";
import { historyBuckets, historyQuery } from "../scripts/refresh-lib";

const env = { url: "https://example.supabase.co", serviceKey: "test" };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe("historyBuckets", () => {
  test("matches the historyQuery bucket set exactly", () => {
    const bucket = 500_000;
    const buckets = historyBuckets(bucket);
    // 48 dense + anchors bucket-54..bucket-330 step 6.
    expect(buckets.length).toBe(48 + (Math.floor((330 - 54) / 6) + 1));
    expect(buckets).toContain(bucket - 48);
    expect(buckets).toContain(bucket - 1);
    expect(buckets).not.toContain(bucket);
    expect(buckets).toContain(bucket - 54);
    expect(buckets).toContain(bucket - 330);
    expect([...buckets].sort((a, b) => a - b)).toEqual(buckets);
    expect(new Set(buckets).size).toBe(buckets.length);
    // The legacy query names the same dense range and anchors.
    const q = historyQuery(bucket);
    expect(q).toContain(`hour_bucket.gte.${bucket - 48}`);
    expect(q).toContain(`hour_bucket.lt.${bucket}`);
    expect(q).toContain(String(bucket - 54));
    expect(q).toContain(String(bucket - 330));
  });
});

describe("selectHistory", () => {
  test("reads per bucket, no or-filter, rows in bucket order", async () => {
    const bucket = 500_000;
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      seen.push(url.search);
      const eq = url.searchParams.get("hour_bucket") ?? "";
      const b = Number(eq.replace("eq.", ""));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const total = 2; // two rows per bucket, one page
      const count = Math.max(0, Math.min(1000, total - offset));
      const rows = Array.from({ length: count }, (_, i) => ({
        address: `0x${String(offset + i).padStart(40, "0")}`,
        hour_bucket: b,
      }));
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-range": count ? `${offset}-${offset + count - 1}/${total}` : `*/${total}`,
        },
      });
    }) as typeof fetch;

    const rows = await selectHistory(env, bucket);
    const buckets = historyBuckets(bucket);
    expect(rows.length).toBe(buckets.length * 2);
    // Ascending bucket order despite concurrent reads.
    const order = rows.map((r) => Number(r.hour_bucket));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Every request is single-bucket; none uses the or-filter that
    // forced the full-set sort per page.
    expect(seen.length).toBe(buckets.length);
    for (const s of seen) {
      expect(s).not.toContain("or=");
      expect(decodeURIComponent(s)).toContain("hour_bucket=eq.");
    }
  });
});
