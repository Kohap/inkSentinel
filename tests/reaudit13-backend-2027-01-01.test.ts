// Reaudit 13 backend (2027-01-01): bounded upstream bodies,
// aggregate rate bounds, Pro eligibility cache, indexer
// checkpoint safety, refresh overlap guards, wallet-holder
// selectAll, monitor cache keying, script origin validation,
// honest board status, getAlerts parallelism/read filter,
// compound single-query evaluation.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  Db, readCappedBody, readCappedJson, validateSupabaseOrigin,
} from "../functions/_lib/supabase";
import { dispatch } from "../functions/_lib/handlers";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const env = {
  SUPABASE_URL: "https://reaudit13.supabase.co",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service-placeholder-secret",
};

describe("reaudit13 bounded upstream bodies", () => {
  test("capped reader aborts past cap, empty body is empty", async () => {
    const chunk = new Uint8Array(1024).fill(97);
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(chunk); },
    });
    expect(await readCappedBody(new Response(stream), 4096)).toBeNull();
    const declared = new Response("x".repeat(100), {
      headers: { "content-length": "100" },
    });
    expect(await readCappedBody(declared, 10)).toBeNull();
    expect((await readCappedBody(new Response(null), 10))?.length).toBe(0);
    expect(await readCappedJson(
      new Response(JSON.stringify({ ok: true })), 1024,
    )).toEqual({ ok: true });
    expect(await readCappedJson(
      new Response("x".repeat(2048)), 1024,
    )).toBeNull();
  });

  test("auth body over 64KB reads as invalid, not buffered", async () => {
    const db = new Db(env);
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ id: "u1", pad: "x".repeat(100_000) }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
    expect(await db.verifyUser("aaa.bbb.ccc")).toBeNull();
  });

  test("PostgREST body over 32MB fails generic, no retry", async () => {
    const db = new Db(env);
    let calls = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    globalThis.fetch = (async () => {
      calls++;
      let sent = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (++sent > 40) { controller.close(); return; }
          controller.enqueue(chunk);
        },
      }), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(db.select("launches", "select=address"))
      .rejects.toThrow("Database request failed.");
    expect(calls).toBe(1);
  });

  test("origin validation refuses plaintext and credentialed URLs", () => {
    expect(validateSupabaseOrigin("https://x.supabase.co/"))
      .toBe("https://x.supabase.co");
    expect(() => validateSupabaseOrigin("http://x.supabase.co")).toThrow();
    expect(() => validateSupabaseOrigin("https://u:p@x.supabase.co"))
      .toThrow();
    expect(() => validateSupabaseOrigin("https://x.supabase.co/rest"))
      .toThrow();
    expect(() => validateSupabaseOrigin("not a url")).toThrow();
  });

  test("handler and script caps are wired", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("readCappedJson(res, 256 * 1024)"); // JWKS
    expect(h).toContain("data.keys.length > 32");
    expect(h).toContain("readCappedJson(res, 64 * 1024)"); // Pro RPC
    expect(h).toContain("await res.body?.cancel()"); // GitHub dispatch
    expect(h).toContain("readCapped(res, MAX_LOGO_BYTES)");
    const refresh = read("scripts/refresh.ts");
    expect(refresh).toContain("FEED_CAP = 48 * 1024 * 1024");
    expect(refresh).toContain("DB_PAGE_CAP = 32 * 1024 * 1024");
    expect(refresh).toContain("validateSupabaseOrigin(url)");
    // Upstream bodies stripped from errors/annotations.
    expect(refresh).not.toContain("body.slice(0, 300)");
    expect(refresh).toContain("upstream answered ${res.status}");
    const indexer = read("scripts/indexer.ts");
    expect(indexer).toContain('method === "eth_getLogs" ? 64 * 1024 * 1024 : 64 * 1024');
    expect(indexer).toContain("validateSupabaseOrigin");
    expect(indexer).not.toContain("data.error.message");
    expect(indexer).toContain("readCappedBody(r, 64 * 1024)"); // checkpoint
  });
});

describe("reaudit13 aggregate rate bounds", () => {
  test("rotating actions still hit the 900/min aggregate", async () => {
    const ip = "203.0.113.213";
    // 451 + 450 across two 600/min actions: only the aggregate
    // bucket can trip on the 901st request.
    for (let i = 0; i < 450; i++) {
      await dispatch(env, "getAccount", {}, { clientIp: ip });
      await dispatch(env, "setAccountsEnabled", {}, { clientIp: ip });
    }
    await expect(dispatch(env, "getAccount", {}, { clientIp: ip }))
      .rejects.toThrow("Too many requests");
  });

  test("aggregate sets, separate store, lowered heavy limits", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain('["__aggregateAll", { limit: 900, windowMs: 60_000 }]');
    expect(h).toContain('["__aggregatePro", { limit: 120, windowMs: 60_000 }]');
    expect(h).toContain('["__aggregateHeavy", { limit: 360, windowMs: 60_000 }]');
    expect(h).toContain("aggregateRateBuckets");
    expect(h).toContain('["getCreator", { limit: 60, windowMs: 60_000 }]');
    expect(h).toContain('["getAlerts", { limit: 60, windowMs: 60_000 }]');
    const dispatchBody = h.slice(h.indexOf("export async function dispatch"));
    expect(dispatchBody.indexOf("__aggregateAll"))
      .toBeLessThan(dispatchBody.indexOf("db.verifyUser"));
  });
});

describe("reaudit13 Pro eligibility cache", () => {
  test("balance cached 15s, static 1h, gates recomputed", async () => {
    const counts = { chain: 0, decimals: 0, balance: 0, head: 0 };
    const balanceHex = "0x" + (25_000n * 10n ** 18n).toString(16);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/rest/v1/meta")) {
        return new Response("[]", { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method: string; params: [{ data?: string }?];
      };
      let result: unknown = "0x0";
      if (body.method === "eth_chainId") { counts.chain++; result = "0xdef1"; }
      else if (body.method === "eth_blockNumber") {
        counts.head++; result = "0x100";
      } else if (body.method === "eth_getBlockByNumber") {
        result = { number: "0x100", hash: "0x" + "c".repeat(64),
          timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) };
      } else if (body.params[0]?.data === "0x313ce567") {
        counts.decimals++; result = "0x12";
      } else { counts.balance++; result = balanceHex; }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }),
        { status: 200 });
    }) as unknown as typeof fetch;
    const wallet = "0x" + "a".repeat(40);
    const first = await dispatch(env, "checkProEligibility",
      { wallet }, { clientIp: "203.0.113.214" }) as Record<string, unknown>;
    expect(first.proEligible).toBe(true);
    expect(first.proGateOpen).toBe(true);
    expect(first.burnsGateOpen).toBe(false);
    const afterFirst = { ...counts };
    expect(afterFirst.balance).toBe(2); // dual provider
    expect(afterFirst.chain).toBe(2);
    const second = await dispatch(env, "checkProEligibility",
      { wallet }, { clientIp: "203.0.113.214" }) as Record<string, unknown>;
    expect(counts).toEqual(afterFirst); // fully cached read
    expect(second.checkedAtMs).toBe(first.checkedAtMs);
    expect(second.proGateOpen).toBe(true);
    // New wallet: balance re-read dual-provider, static stays cached.
    await dispatch(env, "checkProEligibility",
      { wallet: "0x" + "b".repeat(40) }, { clientIp: "203.0.113.214" });
    expect(counts.balance).toBe(afterFirst.balance + 2);
    expect(counts.chain).toBe(afterFirst.chain);
    expect(counts.decimals).toBe(afterFirst.decimals);
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("ctx.proMaxAgeMs = 5_000;"); // mutate reauth bound
    expect(h).toContain("PRO_STATIC_TTL_MS = 60 * 60_000");
    expect(h).toContain("PRO_BALANCE_TTL_MS = 15_000");
  });
});

describe("reaudit13 indexer and refresh overlap", () => {
  test("indexer checkpoint contract", () => {
    const s = read("scripts/indexer.ts");
    expect(s).toContain("block_number=lt.${to}");
    expect(s).toContain('prefer: "return=representation"');
    expect(s).toContain("checkpoint kept at");
    expect(s).toContain("--allow-gap");
    expect(s).toContain("pass explicit --from to bootstrap");
    expect(s).toContain("hash mismatch; refusing to resume");
    expect(s).toContain("eth_getBlockByNumber");
    // Insert only after a no-row patch and a no-row re-read.
    expect(s.indexOf("readCheckpoint(url, key)"))
      .toBeLessThan(s.indexOf('fetch(`${url}/rest/v1/indexer_checkpoints`'));
    expect(s.match(/redirect: "error"/g)?.length).toBe(5);
  });

  test("refresh overlap guards", () => {
    const s = read("scripts/refresh.ts");
    // Reaudit 16: equal-second concurrent publish is protected
    // too (lt, not lte).
    expect(s).toContain("fetched_at=lt.${nowSec}");
    expect(s).toContain("captured_at=lt.${nowSec}");
    expect(s).toContain("Number(r.fetched_at) < nowSec");
    expect(s).toContain("Number(r.captured_at) < nowSec");
    expect(s).toContain("skipping meta/health write");
    expect(s).toContain("newer publish landed during this run");
    expect(s).toContain("lastSuccessAt >= startedSec");
    // Meta re-read happens before the meta upsert.
    expect(s.indexOf("const latestMeta"))
      .toBeLessThan(s.indexOf('await upsert("meta"'));
  });
});

describe("reaudit13 small bundle and query shapes", () => {
  test("wallet holders, monitor key, board status, alerts, compound", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain('ctx.db.selectAll<Row>("preferences"');
    expect(h).not.toContain('ctx.db.select<Row>("preferences",\n    `select=user_id,value&${eq("key", PRO_WALLET_KEY)}`');
    expect(h).toContain("monitorCaches.get(key)");
    expect(h).toContain("monitorCache.at < 120_000");
    // Board status derived, running honestly unknown.
    expect(h).toContain("running: null");
    expect(h).toContain("refreshHealthRecord(ctx)");
    expect(h).not.toContain("running: false,\n      attemptedAt: fetchedAt");
    // getAlerts: 4 workers, read_at window filter.
    expect(h).toContain("Math.min(4, batches.length)");
    expect(h).toContain("read_at=gte.${nowSec - 14 * 24 * 3600}");
    // Compound: one inList query, 4h window, grouped in memory.
    expect(h).toContain("async function compoundRows");
    expect(h).toContain("captured_at=gte.${since}");
    expect(h).toContain("inList(\"address\", contracts)");
    const seg = h.slice(h.indexOf("async function evaluateCompound"));
    expect(seg.slice(0, 1600)).toContain("nextAtMs > rule.createdAtMs");
  });
});
