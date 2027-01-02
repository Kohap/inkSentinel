// Reaudit 14 backend (2027-01-02): feed depth cap, selectAll
// order requirement, rate-limit IP aggregation/eviction and
// unknown-action budget, Pro common-block freshness, indexer
// poison logs, history cumulative budget degradation, watch
// tombstone cap, JWKS stale-trust cap, getDataHealth cache,
// board search quote stripping.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Db } from "../functions/_lib/supabase";
import {
  dispatch, normalizeRateLimitIp, verifyPrivy,
} from "../functions/_lib/handlers";
import { CURRENT_LAUNCH_RECORD } from "../functions/_lib/token-launch-admin";
import {
  historyBuckets, jsonDepthWithin, validateFeed,
} from "../scripts/refresh-lib";
import { cleanPayloadStrings, selectHistory } from "../scripts/refresh";
import { FACTORIES, INK_RPC_SECONDARY, TOPIC, decodeLog } from "../shared/radar";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const realFetch = globalThis.fetch;
const realNow = Date.now;
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

const env = {
  SUPABASE_URL: "https://reaudit14.supabase.co",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service-placeholder-secret",
};

function nest(depth: number): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let cur = root;
  for (let i = 0; i < depth; i++) {
    const next: Record<string, unknown> = {};
    cur.a = next;
    cur = next;
  }
  return root;
}

describe("reaudit14 feed depth cap", () => {
  test("depth check is iterative and bounded", () => {
    expect(jsonDepthWithin({ a: { b: [1, { c: 2 }] } })).toBe(true);
    expect(jsonDepthWithin(nest(4000))).toBe(false);
    expect(jsonDepthWithin(nest(10))).toBe(true);
  });

  test("deep markets/modules drop, launch kept", () => {
    const feed = validateFeed({
      pools: [{
        contractAddress: "0x" + "1".repeat(40),
        name: "Deep", ticker: "DEEP",
        liquidity: 1000, marketCap: 2000,
        modules: nest(4000),
        markets: [nest(4000)],
      }],
    });
    expect(feed.pools).toHaveLength(1);
    expect(feed.pools[0]!.modules).toBeUndefined();
    expect(feed.pools[0]!.markets).toBeUndefined();
  });

  test("payload cleaner never stack-overflows", () => {
    const cleaned = cleanPayloadStrings(
      [{ name: "a\u0000b", modules: nest(4000) }]) as Record<string, unknown>[];
    expect(cleaned[0]!.name).toBe("ab");
    // Over-deep values become null at the bound.
    let cur: unknown = cleaned[0]!.modules;
    let depth = 0;
    while (cur && typeof cur === "object" && depth < 100) {
      cur = (cur as Record<string, unknown>).a;
      depth++;
    }
    expect(cur).toBeNull();
    expect(depth).toBeLessThan(40);
  });
});

describe("reaudit14 selectAll order requirement", () => {
  test("unordered selectAll refuses before any fetch", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const db = new Db(env);
    await expect(db.selectAll("watches", "select=address"))
      .rejects.toThrow("Database request failed.");
    expect(calls).toBe(0);
    globalThis.fetch = (async () => new Response(
      JSON.stringify([{ address: "0x" + "2".repeat(40) }]),
      { status: 200, headers: { "content-range": "0-0/1" } },
    )) as unknown as typeof fetch;
    const rows = await db.selectAll(
      "watches", "select=address&order=address.asc");
    expect(rows).toHaveLength(1);
  });

  test("every handler selectAll call site orders deterministically", () => {
    const lines = read("functions/_lib/handlers.ts").split("\n");
    let sites = 0;
    lines.forEach((line, i) => {
      if (!line.includes(".selectAll")) return;
      sites++;
      expect(lines.slice(i, i + 7).join("\n")).toContain("order=");
    });
    expect(sites).toBeGreaterThanOrEqual(17);
  });
});

describe("reaudit14 rate limits", () => {
  test("IPv6 aggregates to /64, mapped folds to IPv4", () => {
    expect(normalizeRateLimitIp("2001:db8:1:2:3:4:5:6"))
      .toBe(normalizeRateLimitIp("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"));
    expect(normalizeRateLimitIp("2001:db8:1:2::1"))
      .not.toBe(normalizeRateLimitIp("2001:db8:1:3::1"));
    expect(normalizeRateLimitIp("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(normalizeRateLimitIp("203.0.113.09")).toBe("203.0.113.9");
    expect(normalizeRateLimitIp("not-an-ip")).toBe("unknown");
    expect(normalizeRateLimitIp("2001:db8::1::2")).toBe("unknown");
    expect(normalizeRateLimitIp(undefined)).toBe("unknown");
  });

  test("unknown/prototype actions consume the aggregate budget", async () => {
    // Rotating the low 64 bits of one /64 must not mint fresh
    // budgets: unknown actions are charged double against the
    // 900/min aggregate (reaudit 16), so 450 answer Unknown and
    // the rest trip the aggregate limit.
    let unknown = 0;
    let limited = 0;
    for (let i = 0; i < 901; i++) {
      try {
        await dispatch(env, i % 2 ? "constructor" : "noSuchAction14", {},
          { clientIp: `2001:db8:1401:1::${i.toString(16)}` });
      } catch (e) {
        const message = e instanceof Error ? e.message : "";
        if (message.startsWith("Unknown action")) unknown++;
        else if (message.startsWith("Too many requests")) limited++;
        else throw e;
      }
    }
    expect(unknown).toBe(450);
    expect(limited).toBe(451);
  });

  test("bucket saturation never resets an active bucket", async () => {
    const victim = "198.51.100.14";
    const attempt = async (ip: string) => {
      try {
        await dispatch(env, "noSuchAction14", {}, { clientIp: ip });
        return "ok";
      } catch (e) {
        return e instanceof Error ? e.message : "";
      }
    };
    for (let i = 0; i < 449; i++) await attempt(victim);
    // Flood distinct sources past the 10k bucket cap.
    for (let i = 0; i < 10_200; i++) {
      await attempt(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
    }
    // Victim count survived: 450th is Unknown, 451st limited
    // (unknown actions charge double, reaudit 16).
    expect(await attempt(victim)).toStartWith("Unknown action");
    expect(await attempt(victim)).toStartWith("Too many requests");
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("rateOverflowBuckets");
    expect(h).toContain("Touch on hit (reaudit 14)");
  });
});

describe("reaudit14 Pro common-block freshness", () => {
  const balanceHex = "0x" + (25_000n * 10n ** 18n).toString(16);
  function mockRpc(opts: {
    tsPrimary: number; tsSecondary?: number; hashSecondary?: string;
  }) {
    const counts = { block: 0, balance: 0 };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/rest/v1/meta")) {
        return new Response("[]", { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method: string; params: [{ data?: string }?];
      };
      const secondary = url === INK_RPC_SECONDARY;
      let result: unknown = "0x0";
      if (body.method === "eth_chainId") result = "0xdef1";
      else if (body.method === "eth_blockNumber") result = "0x100";
      else if (body.method === "eth_getBlockByNumber") {
        counts.block++;
        result = {
          number: "0x100",
          timestamp: "0x" + (secondary
            ? (opts.tsSecondary ?? opts.tsPrimary)
            : opts.tsPrimary).toString(16),
          hash: secondary && opts.hashSecondary
            ? opts.hashSecondary : "0x" + "a".repeat(64),
        };
      } else if (body.params[0]?.data === "0x313ce567") result = "0x12";
      else { counts.balance++; result = balanceHex; }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }),
        { status: 200 });
    }) as unknown as typeof fetch;
    return counts;
  }

  test("fresh agreeing block passes, gates unchanged", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const counts = mockRpc({ tsPrimary: nowSec - 5 });
    const out = await dispatch(env, "checkProEligibility",
      { wallet: "0x" + "c".repeat(40) },
      { clientIp: "203.0.113.140" }) as Record<string, unknown>;
    expect(out.proEligible).toBe(true);
    expect(out.proGateOpen).toBe(true);
    expect(out.burnsGateOpen).toBe(false);
    expect(counts.block).toBe(2); // both providers
    expect(counts.balance).toBe(2);
    expect(CURRENT_LAUNCH_RECORD.config.gates.grantPro).toBe(true);
    expect(CURRENT_LAUNCH_RECORD.config.gates.acceptBurns).toBe(false);
    expect(CURRENT_LAUNCH_RECORD.config.gates.monthlyFallback).toBe(false);
  });

  test("stale common block fails closed", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockRpc({ tsPrimary: nowSec - 3600 });
    await expect(dispatch(env, "checkProEligibility",
      { wallet: "0x" + "d".repeat(40) },
      { clientIp: "203.0.113.141" }))
      .rejects.toThrow("Eligibility check unavailable");
  });

  test("timestamp or hash disagreement fails closed", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockRpc({ tsPrimary: nowSec - 5, tsSecondary: nowSec - 15 });
    await expect(dispatch(env, "checkProEligibility",
      { wallet: "0x" + "e".repeat(40) },
      { clientIp: "203.0.113.142" }))
      .rejects.toThrow("Eligibility check unavailable");
    mockRpc({
      tsPrimary: nowSec - 5, hashSecondary: "0x" + "b".repeat(64),
    });
    await expect(dispatch(env, "checkProEligibility",
      { wallet: "0x" + "f".repeat(40) },
      { clientIp: "203.0.113.143" }))
      .rejects.toThrow("Eligibility check unavailable");
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("PRO_BLOCK_MAX_AGE_SEC = 180");
    expect(h).toContain("hitBlockAgeSec <= PRO_BLOCK_MAX_AGE_SEC");
    expect(h).toContain("ctx.proMaxAgeMs = 5_000;"); // mutate reauth kept
  });
});

describe("reaudit14 indexer poison logs", () => {
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const good = {
    address: FACTORIES[0]!.address,
    topics: [TOPIC.v3Launch, "0x" + word(7n),
      "0x" + "0".repeat(24) + "c".repeat(40),
      "0x" + "0".repeat(24) + "d".repeat(40)],
    data: "0x" + word(1n) + word(2n) + word(3n) + word(4n),
    blockNumber: "0x10", blockHash: "0x" + "e".repeat(64),
    transactionHash: "0x" + "f".repeat(64), logIndex: "0x0",
  };

  test("logIndex bounded to Postgres int range", () => {
    expect(decodeLog({ ...good, logIndex: "0x7fffffff" } as never))
      .not.toBeNull();
    expect(decodeLog({ ...good, logIndex: "0x80000000" } as never))
      .toBeNull();
    expect(decodeLog({ ...good, logIndex: "0xfffffffffffff" } as never))
      .toBeNull();
  });

  test("per-event topics/data minimums, malformed shapes null", () => {
    expect(decodeLog(good as never)).not.toBeNull();
    // Truncated topics (no token/creator) and truncated data
    // (no marketCount word) must not fabricate fields.
    expect(decodeLog({ ...good, topics: good.topics.slice(0, 2) } as never))
      .toBeNull();
    expect(decodeLog({ ...good, data: "0x" + word(1n) } as never))
      .toBeNull();
    expect(decodeLog({ ...good, topics: [...good.topics, good.topics[1]] } as never))
      .toBeNull(); // >4 topics is not a chain log
    expect(decodeLog({ ...good, removed: "false" } as never)).toBeNull();
    expect(decodeLog({ ...good, data: "0x123" } as never)).toBeNull();
    const market = {
      ...good, topics: [TOPIC.v3Market, "0x" + word(7n)], data: "0x",
    };
    expect(decodeLog(market as never)).toBeNull();
    expect(decodeLog({ ...market, data: "0x" + word(9n) } as never))
      .not.toBeNull();
  });

  test("indexer validates the logs array before decoding", () => {
    const s = read("scripts/indexer.ts");
    expect(s).toContain("!Array.isArray(logs) || logs.length > 200_000");
  });
});

describe("reaudit14 history cumulative budget", () => {
  test("plan degrades instead of crossing the budget", () => {
    const bucket = 500_000;
    expect(historyBuckets(bucket, 5_000)).toHaveLength(95);
    for (const board of [14_400, 20_000, 50_000, 100_000]) {
      const planned = historyBuckets(bucket, board);
      expect(planned.length * board).toBeLessThanOrEqual(750_000);
      expect(planned).toContain(bucket - 1); // newest kept
    }
  });

  test("budget enforced during collection, newest dense kept", async () => {
    const bucket = 500_000;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const b = Number((url.searchParams.get("hour_bucket") ?? "")
        .replace("eq.", ""));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const total = 10; // actual rows far above the estimate
      const count = Math.max(0, Math.min(1000, total - offset));
      const rows = Array.from({ length: count }, (_, i) => ({
        address: `0x${String(offset + i).padStart(40, "0")}`,
        hour_bucket: b,
      }));
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-range": count
            ? `${offset}-${offset + count - 1}/${total}` : `*/${total}`,
        },
      });
    }) as unknown as typeof fetch;
    const rows = await selectHistory(
      { url: "https://example.supabase.co", serviceKey: "test" },
      bucket, 1, 200,
    );
    expect(rows.length).toBeLessThanOrEqual(200);
    expect(rows.length).toBeGreaterThan(0);
    const buckets = rows.map((r) => Number(r.hour_bucket));
    expect(buckets).toContain(bucket - 1);
    expect(buckets).not.toContain(bucket - 330);
    expect(buckets).toEqual([...buckets].sort((a, b) => a - b));
  });
});

describe("reaudit14 watch tombstone cap", () => {
  function mockWatchDb(watched: number, total: number) {
    const state = { inserted: false };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/auth/v1/user")) {
        return new Response(JSON.stringify(
          { id: "user-14", email: "u@example.com" }), { status: 200 });
      }
      if (init?.method === "POST") {
        state.inserted = true;
        return new Response(JSON.stringify([{ address: "x" }]),
          { status: 201 });
      }
      if (url.includes("select=address&")) {
        const n = url.includes("watched=eq.true") ? watched : total;
        return new Response(JSON.stringify(
          n > 0 ? [{ address: "0x" + "3".repeat(40) }] : []),
          { status: 200, headers: { "content-range": `0-0/${n}` } });
      }
      return new Response("[]", { status: 200 }); // existing-row probe
    }) as unknown as typeof fetch;
    return state;
  }
  const args = {
    address: "0x" + "4".repeat(40), watch: true,
    sessionToken: "aaa.bbb.ccc",
  };

  test("tombstones do not consume the watched cap", async () => {
    const state = mockWatchDb(499, 1500);
    const out = await dispatch(env, "toggleWatch", args,
      { clientIp: "203.0.113.144" }) as Record<string, unknown>;
    expect(out.watched).toBe(true);
    expect(state.inserted).toBe(true);
  });

  test("watched cap still binds at 500 watched", async () => {
    mockWatchDb(500, 500);
    await expect(dispatch(env, "toggleWatch", args,
      { clientIp: "203.0.113.145" }))
      .rejects.toThrow("Watchlist limit reached");
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("MAX_WATCH_TOTAL_ROWS = 2000");
    expect(h).toContain("existing.deletedAt != null) {");
  });
});

describe("reaudit14 JWKS stale-trust cap", () => {
  const b64u = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const b64uJson = (v: unknown) =>
    b64u(new TextEncoder().encode(JSON.stringify(v)));

  test("stale keys trusted 24h at most, then fail closed", async () => {
    const appId = "reaudit14app";
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
    ) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const sign = async (iat: number) => {
      const header = b64uJson({ alg: "ES256", kid: "k14", typ: "JWT" });
      const payload = b64uJson({
        iss: "privy.io", aud: appId, sub: "did:privy:user14",
        iat, exp: iat + 12 * 3600,
      });
      const sig = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
        new TextEncoder().encode(`${header}.${payload}`),
      );
      return `${header}.${payload}.${b64u(new Uint8Array(sig))}`;
    };
    const t0 = Math.floor(Date.now() / 1000);
    globalThis.fetch = (async () => new Response(JSON.stringify({
      keys: [{ ...jwk, kid: "k14" }],
    }), { status: 200 })) as unknown as typeof fetch;
    expect(await verifyPrivy(await sign(t0), appId)).toBe("did:privy:user14");

    // Upstream down from here: stale set rides out the blip
    // inside 24h, then stops verifying.
    globalThis.fetch = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    const laterToken = await sign(t0 + 23 * 3600);
    Date.now = () => (t0 + 23.5 * 3600) * 1000;
    expect(await verifyPrivy(laterToken, appId)).toBe("did:privy:user14");
    Date.now = () => (t0 + 24.5 * 3600) * 1000;
    await expect(verifyPrivy(laterToken, appId))
      .rejects.toThrow("Invalid sign-in.");
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("JWKS_STALE_MAX_MS = 24 * 60 * 60_000");
  });
});

describe("reaudit14 getDataHealth cache and search quote", () => {
  test("second call inside 30s reuses the cached payload", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("[]", {
        status: 200, headers: { "content-range": "*/0" },
      });
    }) as unknown as typeof fetch;
    const healthEnv = {
      ...env, SUPABASE_URL: "https://reaudit14-health.supabase.co",
    };
    const first = await dispatch(healthEnv, "getDataHealth", {},
      { clientIp: "203.0.113.146" }) as Record<string, unknown>;
    const afterFirst = calls;
    expect(afterFirst).toBeGreaterThan(0);
    const second = await dispatch(healthEnv, "getDataHealth", {},
      { clientIp: "203.0.113.146" }) as Record<string, unknown>;
    expect(calls).toBe(afterFirst);
    expect(second.evaluatedAt).toBe(first.evaluatedAt);
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("dataHealthCaches");
    expect(h).toContain("Date.now() - hit.at < 30_000");
  });

  test("board search strips the PostgREST quote character", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain('q.replace(/[%_*(),\\\\"]/g, "")');
  });
});
