// Reaudit 2026-12-30 regression pins: live-token truth on every
// surface, freeze/error recovery, and backend hardening bounds.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accountIdHash, walletLinkMessage } from "../functions/_lib/wallet-link";
import {
  CURRENT_LAUNCH_RECORD, rollbackLaunch,
} from "../functions/_lib/token-launch-admin";
import { validateFeed } from "../scripts/refresh-lib";
import { Db } from "../functions/_lib/supabase";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const handlers = read("functions/_lib/handlers.ts");
const app = read("src/App.tsx");
const monitor = read("src/monitor.tsx");
const tokenPage = read("src/tokenPage.tsx");
const tokenStatus = read("src/tokenStatus.tsx");

describe("official token truth", () => {
  test("radar and sentinel pro read the launch record, not stale registries", () => {
    const radar = handlers.slice(handlers.indexOf("async function getRadar"),
      handlers.indexOf("async function getCreator"));
    expect(radar).toContain("loadLaunchRecord(ctx)");
    expect(radar).not.toContain("official_token_registry");
    expect(radar).toContain("gates: launchConfig.gates");
    const pro = handlers.slice(handlers.indexOf("async function getSentinelPro"),
      handlers.indexOf("async function tokenAdminTransition"));
    expect(pro).toContain("loadLaunchRecord(ctx)");
    expect(pro).not.toContain("not active yet");
    expect(pro).toContain("Burns are not open");
  });
  test("no surface claims Pro inactive or roadmap", () => {
    for (const src of [app, tokenPage, tokenStatus]) {
      expect(src).not.toContain("pending-launch");
      expect(src).not.toContain("Pro and Advanced Mode are not active yet");
      expect(src).not.toContain("pricing (roadmap)");
    }
    expect(app).toContain("Advanced Mode burns and the monthly fallback are not open");
    expect(app).toContain("Last updated 30 December 2026");
    expect(app).toContain("compound alert rules");
    expect(app).toContain("a pending alert selection");
  });
  test("loading token status is neutral everywhere", () => {
    expect(tokenStatus).toContain("Checking token status.");
    expect(app).toContain('"Checking token status."');
  });
});

describe("freeze and invisible errors", () => {
  test("wallet link load failure offers retry, workspace reloads on sign-in", () => {
    expect(tokenPage).toContain("setLoadSeq((n) => n + 1)");
    expect(tokenPage).toContain("}, [signedIn, reloadKey]);");
    expect(tokenPage).toContain("!data && error");
  });
  test("saved reports and alert intent render errors with retry", () => {
    expect(monitor).toContain("Saved reports could not load.");
    expect(monitor).toContain("could not be verified right now");
    expect(monitor).toContain("clipboard timeout");
  });
  test("account loading still shows sign-in, lazy chunks have a boundary", () => {
    const account = read("src/account.tsx");
    expect(account).toContain("Checking account…");
    expect(app).toContain("LazyBoundary");
    expect(app).toContain("SignInFallback");
    expect(read("src/lazyBoundary.tsx")).toContain("Reload");
  });
  test("radar minRisk is a visible clearable chip", () => {
    expect(monitor).toContain("Risk ≥ {minRisk} (saved preset)");
    expect(monitor).toContain("setMinRisk(0)");
    expect(monitor).toContain("|| minRisk > 0");
  });
  test("eligibility result is bound to the checked wallet", () => {
    expect(tokenPage).toContain("checkSeq");
    expect(tokenPage).toContain("result.wallet === wallet.trim().toLowerCase()");
  });
});

describe("backend hardening", () => {
  test("wallet message binds domain and account hash", () => {
    const hash = accountIdHash("user-123");
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).not.toBe(accountIdHash("user-124"));
    const msg = walletLinkMessage("0xabc", "n", 0, hash);
    expect(msg).toContain("Domain: inksentinel.xyz");
    expect(msg).toContain(`Account: ${hash}`);
    expect(msg).not.toContain("user-123");
  });
  test("challenge consumption requires the deleted row", () => {
    expect(handlers).toContain("deleteReturning");
    expect(handlers).toContain("consumed.length !== 1");
  });
  test("rollback never reopens burns or fallback", () => {
    const prev = structuredClone(CURRENT_LAUNCH_RECORD.config);
    prev.gates = { ...prev.gates, acceptBurns: true, monthlyFallback: true };
    const record = { ...structuredClone(CURRENT_LAUNCH_RECORD), previous: prev };
    const rolled = rollbackLaunch(record, {
      isAuthorizedAdmin: true, actorId: "owner",
      expectedRevision: record.config.revision,
      reauthenticated: true, now: Date.now(),
    });
    expect(rolled.config.gates.acceptBurns).toBe(false);
    expect(rolled.config.gates.monthlyFallback).toBe(false);
  });
  test("confirmedAt is server-derived, tokenLaunchAdmin carries session", () => {
    expect(handlers).toContain("confirmedAt: Date.now()");
    expect(handlers).not.toContain("args.confirmedAt");
    expect(read("src/api.ts")).toContain('"tokenLaunchAdmin",');
  });
  test("safe user errors pass through, structured log has no args", () => {
    const actions = read("functions/actions.ts");
    expect(actions).toContain('"Link request expired"');
    expect(actions).toContain('"Unknown watchlist"');
    expect(actions).toContain('event: "action_error"');
  });
  test("logo proxy streams with a cap and byte-bounded cache", () => {
    expect(handlers).toContain("readCapped(res, MAX_LOGO_BYTES)");
    expect(handlers).toContain("LOGO_CACHE_MAX_BYTES = 8_000_000");
    expect(handlers).toContain("LOGO_NEGATIVE_TTL_MS");
    expect(handlers).not.toContain("await res.arrayBuffer()");
    expect(read("src/logo.tsx")).toContain("DATA_URL_RE.test(url)");
  });
  test("rate buckets and markAlertsRead are bounded", () => {
    expect(handlers).toContain("rateBuckets.size >= 10_000");
    expect(handlers).toContain("/^[A-Za-z0-9:._|-]{1,200}$/");
    expect(handlers).toContain("replace(/[%_*(),\\\\\"]/g");
  });
  test("selectAll has a page ceiling", async () => {
    const db = new Db({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "svc",
    });
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify(
        Array.from({ length: 1000 }, (_, i) => ({ n: i }))),
        { status: 200, headers: { "content-type": "application/json",
          "content-range": "0-999/999999" } });
    }) as unknown as typeof fetch;
    try {
      await expect(db.selectAll("launches", "select=n")).rejects.toThrow();
      expect(calls).toBeLessThanOrEqual(57);
    } finally { globalThis.fetch = original; }
  });
});

describe("feed bounds", () => {
  const pool = (patch: Record<string, unknown>) => ({
    contractAddress: "0x" + "1".repeat(40), name: "x", ticker: "X",
    liquidity: 1000, marketCap: 2000, ...patch,
  });
  test("absurd launchedAt/launchId null the field, keep the pool", () => {
    const feed = validateFeed({ pools: [
      pool({ launchedAt: Date.now(), launchId: 1e12 }),
      pool({ contractAddress: "0x" + "2".repeat(40), launchedAt: 1_700_000_000, launchId: 7 }),
    ], ethUsd: 3000 });
    expect(feed.pools.length).toBe(2);
    expect(feed.pools[0]!.launchedAt).toBeNull();
    expect(feed.pools[0]!.launchId).toBe(0);
    expect(feed.pools[1]!.launchedAt).toBe(1_700_000_000);
  });
  test("pool count and ethUsd are bounded", () => {
    expect(() => validateFeed({ pools: Array.from({ length: 50_001 }, () => pool({})) }))
      .toThrow();
    expect(validateFeed({ pools: [pool({})], ethUsd: 1e9 }).ethUsd).toBeUndefined();
    expect(validateFeed({ pools: [pool({})], ethUsd: 0.5 }).ethUsd).toBeUndefined();
  });
  test("indexer fails on checkpoint read failure when writing", () => {
    const indexer = read("scripts/indexer.ts");
    expect(indexer).toContain('throw new Error(`checkpoint read ${r.status}`)');
    expect(indexer).toContain("AbortSignal.timeout(30_000)");
  });
});

describe("labels and dead code", () => {
  test("board labels name the basis", () => {
    expect(app).toContain("FDV (max supply)");
    expect(app).toContain("Liquidity (Hookit pool)");
    expect(read("public/sitemap.xml")).toContain("<lastmod>2027-01-02</lastmod>");
  });
  test("header pill aligns with nav collapse, nav scrolls", () => {
    const css = read("src/InkShell.css");
    expect(css).toContain("@media(min-width:64.0625em)");
    expect(css).toContain("max-height:calc(100dvh - 68px);overflow-y:auto");
    expect(read("src/tokenPage.css")).toContain("font:400 16px");
  });
});
