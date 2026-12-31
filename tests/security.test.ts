// Security regression tests (2026-12-27 audit). The headline case:
// action "constructor" resolved through Object.prototype and
// returned ctx (env secrets + service-role key) unauthenticated.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch, verifyPrivy } from "../functions/_lib/handlers";
import { Db } from "../functions/_lib/supabase";
import { onRequestPost } from "../functions/actions";
import { publicLaunchConfig } from "../functions/_lib/token-launch-admin";
import { buildCsv, unifyRegistries } from "../functions/_lib/token-host";
import { csvCell } from "../functions/_lib/token-utility";
import { buildReport } from "../shared/monitor";
import { PENDING_LAUNCH_CONFIG } from "../shared/tokenLaunch";

const root = join(import.meta.dir, "..");
const env = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_ANON_KEY: "anon-placeholder",
  SUPABASE_SERVICE_ROLE_KEY: "service-placeholder-secret",
  GITHUB_REFRESH_TOKEN: "github-placeholder-secret",
  GITHUB_REPO: "owner/inksentinel",
};
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    ...init,
  });
}

describe("prototype dispatch (critical secret leak)", () => {
  test.each(["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])(
    "action %s is unknown and leaks nothing",
    async (action) => {
      const err = await dispatch(env, action, {}).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("Unknown action.");
      expect((err as Error).message).not.toContain("service-placeholder");
    },
  );

  test("POST /actions constructor -> 404, no secrets, security headers", async () => {
    const res = await onRequestPost({
      env,
      request: new Request("https://inksentinel.xyz/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "constructor", args: {} }),
      }),
    });
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain("service-placeholder");
    expect(text).not.toContain("github-placeholder");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("Db instance serializes without keys", () => {
    const serialized = JSON.stringify(new Db(env));
    expect(serialized).toBe("{}");
    expect(serialized).not.toContain("service-placeholder");
  });

  test("cross-origin browser POST is rejected", async () => {
    const res = await onRequestPost({
      env,
      request: new Request("https://inksentinel.xyz/actions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ action: "getAccount", args: {} }),
      }),
    });
    expect(res.status).toBe(403);
  });

  test("internal errors are sanitized", async () => {
    const res = await onRequestPost({
      env: {},
      request: new Request("https://inksentinel.xyz/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "getAccount", args: {} }),
      }),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain("Something went wrong");
    expect(text).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
  });

  test("sort=constructor cannot inject into the PostgREST order param", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/rpc/board_stats")) return jsonResponse({ pools: 0 });
      if (url.includes("/meta?")) return jsonResponse([]);
      if (url.includes("/launches?")) {
        return jsonResponse([], { headers: { "content-range": "0-0/0" } });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    await dispatch(env, "getBoard", { sort: "constructor" }, { clientIp: "203.0.113.20" });
    const boardUrl = urls.find((u) => u.includes("/launches?")) ?? "";
    expect(decodeURIComponent(boardUrl)).toContain("order=volume24h.desc,address.asc");
    expect(boardUrl).not.toContain("function");
  });
});

const b64url = (data: Uint8Array | string) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unsignedToken = (header: object, payload: object) =>
  `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}.${b64url(new Uint8Array(64))}`;

describe("Privy JWT verification", () => {
  const now = Math.floor(Date.now() / 1000);
  const basePayload = {
    iss: "privy.io", aud: "cmy2swlfr00wy0gjs0oxfizzs",
    sub: "did:privy:test123", iat: now - 10, exp: now + 3600,
  };

  test.each([
    ["alg none", unsignedToken({ alg: "none", kid: "k1" }, basePayload)],
    ["alg HS256", unsignedToken({ alg: "HS256", kid: "k1" }, basePayload)],
    ["missing exp", unsignedToken({ alg: "ES256", kid: "k1" },
      { iss: "privy.io", aud: basePayload.aud, sub: basePayload.sub })],
    ["expired", unsignedToken({ alg: "ES256", kid: "k1" },
      { ...basePayload, exp: now - 5 })],
    ["wrong aud", unsignedToken({ alg: "ES256", kid: "k1" },
      { ...basePayload, aud: "other-app" })],
    ["wrong iss", unsignedToken({ alg: "ES256", kid: "k1" },
      { ...basePayload, iss: "evil.example" })],
    ["non-did sub", unsignedToken({ alg: "ES256", kid: "k1" },
      { ...basePayload, sub: "admin" })],
    ["garbage", "not-a-jwt"],
  ])("rejects %s before any JWKS fetch", async (_name, token) => {
    let fetches = 0;
    globalThis.fetch = (async () => { fetches++; throw new Error("no network"); }) as unknown as typeof fetch;
    await expect(verifyPrivy(token)).rejects.toThrow("Invalid sign-in.");
    expect(fetches).toBe(0);
  });

  test("accepts a valid ES256 token, rejects a tampered payload", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
    ) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("auth.privy.io/api/v1/apps/");
      return jsonResponse({ keys: [{ ...jwk, kid: "test-kid", alg: "ES256" }] });
    }) as typeof fetch;
    const signingInput = `${b64url(JSON.stringify({ alg: "ES256", kid: "test-kid", typ: "JWT" }))}`
      + `.${b64url(JSON.stringify(basePayload))}`;
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
      new TextEncoder().encode(signingInput),
    ));
    const token = `${signingInput}.${b64url(signature)}`;
    await expect(verifyPrivy(token)).resolves.toBe("did:privy:test123");
    const tampered = `${signingInput.split(".")[0]}`
      + `.${b64url(JSON.stringify({ ...basePayload, sub: "did:privy:victim" }))}`
      + `.${b64url(signature)}`;
    await expect(verifyPrivy(tampered)).rejects.toThrow("Invalid sign-in.");
  });
});

describe("abuse bounds", () => {
  test("privyLogin is rate limited per IP", async () => {
    let lastError = "";
    for (let i = 0; i < 21; i++) {
      lastError = await dispatch(env, "privyLogin", { accessToken: "junk" },
        { clientIp: "203.0.113.9" }).then(() => "", (e: Error) => e.message);
    }
    expect(lastError).toContain("Too many requests");
  });

  test("refreshLaunches is admin-only and dispatches at most once per cooldown", async () => {
    let githubDispatches = 0;
    const stale = Math.floor(Date.now() / 1000) - 3600;
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const sessionToken = `${b64({ alg: "none" })}.${b64({ iat: Math.floor(Date.now() / 1000) })}.sig`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        githubDispatches++;
        return new Response(null, { status: 204 });
      }
      if (url.includes("/auth/v1/user")) return jsonResponse({ id: "admin-1", email: "" });
      if (url.includes("/meta") && init?.method === "POST") return jsonResponse([]);
      if (url.includes("/meta?")) {
        return jsonResponse([{ key: "fetchedAt", value: String(stale) }]);
      }
      if (url.includes("/rpc/board_stats")) return jsonResponse({ pools: 3 });
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const adminEnv = { ...env, TOKEN_ADMIN_USER_IDS: "admin-1" };
    const args = { sessionToken, freshAdminConfirmation: true };
    const first = await dispatch(adminEnv, "refreshLaunches", args,
      { clientIp: "203.0.113.30" }) as { outcome: string };
    const second = await dispatch(adminEnv, "refreshLaunches", args,
      { clientIp: "203.0.113.31" }) as { outcome: string };
    expect(first.outcome).toBe("updated");
    expect(second.outcome).toBe("queued");
    expect(githubDispatches).toBe(1);
    await expect(dispatch(adminEnv, "refreshLaunches", {},
      { clientIp: "203.0.113.32" })).rejects.toThrow(/Sign in/);
  });

  test("poisoned image_cid never reaches the thumbnail URL", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/launches?")) {
        return jsonResponse([{
          address: "0x1111111111111111111111111111111111111111",
          image_cid: "../../admin?x=1",
        }]);
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const result = await dispatch(env, "getTokenLogos", {
      addresses: ["0x1111111111111111111111111111111111111111"],
    }, { clientIp: "203.0.113.40" }) as { logos: { url: string | null }[] };
    expect(result.logos[0]?.url).toBeNull();
    expect(urls.some((u) => u.includes("hookit.fun"))).toBe(false);
  });
});

describe("staged RLS hardening migration", () => {
  const sql = readFileSync(
    join(root, "supabase/migrations/202612270007_security_hardening.sql"), "utf8",
  );
  test("revokes direct PostgREST writes on private tables", () => {
    for (const table of ["watches", "alert_rules", "preferences", "alert_reads", "saved_reports"]) {
      expect(sql).toContain(`revoke insert, update, delete on public.${table} from authenticated`);
    }
  });
  test("cascades account deletion to outbox and grants", () => {
    expect(sql).toContain("alert_outbox_user_id_fkey");
    expect(sql).toContain("token_grants_user_id_fkey");
    expect(sql).toContain("on delete cascade");
  });
});

describe("audit 2026-12-27 backend fixes", () => {
  test("IP rate limit runs before session verification for every action", () => {
    const src = readFileSync(join(root, "functions/_lib/handlers.ts"), "utf8");
    const dispatchBody = src.slice(src.indexOf("export async function dispatch"));
    expect(dispatchBody.indexOf("checkRateLimit(action, `ip:${clientIp}`)"))
      .toBeLessThan(dispatchBody.indexOf("db.verifyUser"));
    expect(src).toContain("pauses.slice(-199)");
  });

  test("verifyPrivy rejects JSON null header/payload as invalid sign-in", async () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64url");
    await expect(verifyPrivy(`${b64("null")}.${b64("null")}.${b64("x")}`))
      .rejects.toThrow("Invalid sign-in.");
  });
});

describe("audit 2026-12-28 leak fixes", () => {
  test("getAccount never returns the synthetic Privy email", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/auth/v1/user")) {
        return jsonResponse({
          id: "11111111-1111-4111-8111-111111111111",
          email: "privy+0123456789abcdef0123456789abcdef@inksentinel.xyz",
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const result = await dispatch(env, "getAccount",
      { sessionToken: "aaa.bbb.ccc" }, { clientIp: "203.0.113.50" }) as { email: string };
    expect(result.email).toBe("Privy account");
    expect(JSON.stringify(result)).not.toContain("privy+");
  });

  test("pre-live pause does not leak candidate contract/listing", () => {
    const ca = "0x" + "1".repeat(40);
    const config = structuredClone(PENDING_LAUNCH_CONFIG);
    config.state = "paused";
    config.pauseMessage = "Paused.";
    config.contract = ca;
    config.listingUrl = `https://www.hookit.fun/token/${ca}`;
    config.feeDisclosure.verification.contract = ca;
    const pub = publicLaunchConfig({ config, audit: [], previous: null });
    expect(pub.contract).toBeNull();
    expect(pub.listingUrl).toBeNull();
    expect(pub.feeDisclosure.verification.contract).toBeNull();
    // Paused after verified live keeps the already-public identity,
    // but only once the publishIdentity gate has opened.
    config.verifiedLive = true;
    expect(publicLaunchConfig({ config, audit: [], previous: null }).contract)
      .toBeNull();
    config.gates.publishIdentity = true;
    const pubLive = publicLaunchConfig({ config, audit: [], previous: null });
    expect(pubLive.contract).toBe(ca);
  });

  test("candidate symbol/launchTx stay null until registries agree", () => {
    const view = unifyRegistries(
      { state: "candidate", contract: "0x" + "2".repeat(40),
        symbol: "SENT", launch_tx: "0x" + "a".repeat(64) } as never,
      null, { enabled: false },
    );
    expect(view.contract).toBeNull();
    expect(view.symbol).toBeNull();
    expect(view.launchTx).toBeNull();
  });

  test("CSV export cannot serialize prototype members or formulas", () => {
    expect(buildCsv(["constructor", "__proto__"], [{}]))
      .toBe("constructor,__proto__\r\n,\r\n");
    expect(csvCell("  =HYPERLINK(1)")).toBe("'  =HYPERLINK(1)");
    expect(csvCell("|calc")).toBe("'|calc");
  });

  test("shared report escapes raw HTML in creator text", () => {
    const md = buildReport({
      name: "<img src=x onerror=alert(1)>", ticker: "X",
      address: "0x" + "1".repeat(40), creator: "",
      score: 50, band: "caution", coverage: "partial",
      unknowns: [], flags: ["<script>alert(1)</script>"],
      marketCap: 0, liquidity: 0, volume24h: 0, trades24h: 0,
      change24h: 0, effectiveFeeBps: null, creatorLaunches: 0,
      scoringVersion: "test", snapshotAt: 0, breakdown: [],
      timeline: [], events: [],
    });
    expect(md).not.toContain("<img");
    expect(md).not.toContain("<script>");
    expect(md).toContain("&lt;img");
  });

  test("migration 011 revokes anon/authenticated like 004/008", () => {
    const sql = readFileSync(
      join(root, "supabase/migrations/202612270011_token_launch.sql"), "utf8",
    );
    expect(sql).toContain("revoke all on public.token_launch_config");
    expect(sql).toContain("from anon, authenticated");
  });
});
