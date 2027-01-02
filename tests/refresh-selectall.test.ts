// Regression: the 2026-12-30 reaudit capped selectAll at 50k rows,
// but the refresh history read (48 dense hour buckets + ~47 sparse
// anchors, one row per tracked launch per bucket) legitimately
// returns 400k+ rows. Every refresh threw before publish and the
// board went stale for hours. These tests pin the bound above the
// real history size and the exact-count fast failure.
import { afterEach, describe, expect, test } from "bun:test";
import { MAX_SELECT_ROWS, selectAll } from "../scripts/refresh";
import { historyQuery } from "../scripts/refresh-lib";

const env = { url: "https://example.supabase.co", serviceKey: "test" };
const realFetch = globalThis.fetch;

function mockTable(totalRows: number) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const limit = Number(url.searchParams.get("limit") ?? 1000);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const count = Math.max(0, Math.min(limit, totalRows - offset));
    const rows = Array.from({ length: count }, (_, i) => ({
      address: `0x${String(offset + i).padStart(40, "0")}`,
    }));
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-range": count
          ? `${offset}-${offset + count - 1}/${totalRows}`
          : `*/${totalRows}`,
      },
    });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("refresh selectAll bound", () => {
  test("bound fits the real history read size", () => {
    // 48 dense buckets + anchors every 6h back to bucket-330.
    const anchors = Math.floor((330 - 54) / 6) + 1;
    const buckets = 48 + anchors;
    // Board was 4,537 tracked on 2026-12-30 and growing; allow 6k.
    expect(buckets * 6_000).toBeLessThan(MAX_SELECT_ROWS);
    expect(historyQuery(500_000)).toContain("hour_bucket");
  });

  test("a 400k-row history select completes in order", async () => {
    mockTable(400_123);
    const rows = await selectAll(env, "launch_snapshots", "select=address&order=address.asc");
    expect(rows.length).toBe(400_123);
    expect(rows[0]!.address).toContain("0000000000");
    expect(rows[400_122]!.address).toContain("0000400122");
  });

  test("over-bound table fails from the exact count, fast", async () => {
    mockTable(MAX_SELECT_ROWS + 1);
    await expect(
      selectAll(env, "launch_snapshots", "select=address&order=address.asc"),
    ).rejects.toThrow(/over the .* bound/);
  });

  test("small table returns one page", async () => {
    mockTable(3);
    const rows = await selectAll(env, "meta", "select=key,value&order=key.asc");
    expect(rows.length).toBe(3);
  });
});
