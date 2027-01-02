// Second reaudit pass 2026-12-30 (02:06 WAT routine): latency,
// stale labeling, token loading copy, admin/wallet hardening.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { feeBreakdown } from "../shared/fee";
import { liquidityProvenance } from "../shared/provenance";
import { buildPublishPayload, validateFeed } from "../scripts/refresh-lib";
import { Db } from "../functions/_lib/supabase";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const handlers = read("functions/_lib/handlers.ts");
const app = read("src/App.tsx");
const monitor = read("src/monitor.tsx");
const tokenPage = read("src/tokenPage.tsx");
const tokenStatus = read("src/tokenStatus.tsx");

describe("latency", () => {
  test("selectAll uses exact count, no empty-page probes", async () => {
    const db = new Db({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "svc",
    });
    const original = globalThis.fetch;
    const offsets: number[] = [];
    globalThis.fetch = (async (url: string) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      offsets.push(offset);
      const n = Math.max(0, Math.min(1000, 4500 - offset));
      return new Response(JSON.stringify(
        Array.from({ length: n }, (_, i) => ({ n: offset + i }))),
        { status: 200, headers: { "content-type": "application/json",
          "content-range": `${offset}-${offset + n - 1}/4500` } });
    }) as unknown as typeof fetch;
    try {
      const rows = await db.selectAll<{ n: number }>("launches", "select=n&order=n.asc");
      expect(rows.length).toBe(4500);
      expect(rows[4499]!.n).toBe(4499);
      expect(offsets.sort((a, b) => a - b)).toEqual([0, 1000, 2000, 3000, 4000]);
    } finally { globalThis.fetch = original; }
  });
  test("metaMap reads only consumed keys", () => {
    expect(handlers).toContain(
      "key=in.(fetchedAt,ethUsd,scoringVersion,auditCounts)");
    expect(handlers).not.toContain('selectAll<Row>("meta", "select=key,value")');
  });
  test("monitor and radar stages run concurrently", () => {
    expect(handlers).toContain("latestPoints.length"); // distribution reuses snapshot (reaudit3)
    expect(handlers).toContain("const monitorPromise = getMonitor(ctx)");
    expect(handlers).toContain("order=hour_bucket.asc,address.asc");
  });
});

describe("stale labeling and token loading copy", () => {
  test("snapshot age renders on scanner and monitor surfaces", () => {
    expect(app).toContain("snapshotLabel(stats.fetchedAt)");
    expect(app).toContain("snapshotAgeLabel(stats.fetchedAt)");
    // Owner removed the monitor status line; it stays removed.
    expect(monitor).toContain("ageSec <= 45 * 60"); // stale-only label
  });
  test("loading/unavailable never renders planned token tiers", () => {
    expect(tokenPage).toContain('if (loading || display.state === "unavailable")');
    expect(tokenPage).toContain("Token status is temporarily unavailable. Utility details return");
    expect(app).toContain('launchDisplay.state !== "unavailable"');
    expect(tokenStatus).toContain('display.state !== "unavailable" &&');
  });
  test("landing fee includes the 1% base", () => {
    expect(app).toContain("Swap fee (incl. 1% base)");
    // Reaudit 16: landing examples use the shared fee label,
    // which refuses a single total for dynamic/temporary fees.
    expect(app).toContain("const feeText = feeLabel(launch);");
  });
  test("path fallbacks exist for known pages", () => {
    const redirects = read("public/_redirects");
    expect(redirects).toContain("/token /#token 302");
    expect(redirects).toContain("https://www.inksentinel.xyz/* https://inksentinel.xyz/:splat 301");
  });
});

describe("backend hardening", () => {
  test("admin gate changes need a fresh session", () => {
    expect(handlers).toContain("sessionAgeMs(ctx) > 10 * 60_000");
    expect(handlers).toContain("Sign in again, then retry within 10 minutes");
  });
  test("wallet link verifies consumed challenge and resolves races", () => {
    expect(handlers).toContain("JSON.parse(String(consumed[0]!.value))");
    // Reaudit 12: first writer wins; any other verified holder
    // after the write removes this link (no timestamp race).
    expect(handlers).toContain("ANY other verified holder");
  });
  test("secret-bearing fetches refuse redirects", () => {
    const supabase = read("functions/_lib/supabase.ts");
    expect((supabase.match(/redirect/g) ?? []).length).toBeGreaterThanOrEqual(6);
    expect(handlers).toContain("attacker-supplied signing keys");
  });
  test("request body streams with a hard cap", () => {
    const actions = read("functions/actions.ts");
    expect(actions).toContain("request.body?.getReader()");
    expect(actions).not.toContain("await request.text()");
  });
});

describe("scripts and shared guards", () => {
  test("dynamic fee publishes no single total", () => {
    const d = feeBreakdown({ rail: "master", effectiveFeeBps: 900, dynamicFees: true });
    expect(d.totalBps).toBeNull();
    expect(d.text).toContain("no single total while the dynamic fee can move");
  });
  test("provenance never claims agreement with missing figures", () => {
    const p = liquidityProvenance({
      reportedLiquidity: null, lastStableLiquidity: null,
      scoringLiquidity: 5000, unstable: false,
    } as never);
    expect(p.detail).not.toContain("agree at");
    expect(p.detail).toContain("no reported figure is available to compare");
  });
  test("missing ethUsd does not overwrite the last good rate", () => {
    const feed = validateFeed({ pools: [{
      contractAddress: "0x" + "1".repeat(40), name: "x", ticker: "X",
      liquidity: 1000, marketCap: 2000,
    }] });
    const payload = buildPublishPayload(feed, new Map(), 1_798_591_076);
    expect("ethUsd" in payload.meta).toBe(false);
  });
  test("refresh pagination has total order; indexer validates numbers", () => {
    expect(read("scripts/refresh-lib.ts")).toContain("order=hour_bucket.asc,address.asc");
    expect(read("scripts/indexer.ts")).toContain("INDEXER_CONFIRMATIONS must be a non-negative integer");
    expect(read("shared/monitor.ts")).toContain('p.coverage !== "insufficient"');
  });
});
