// Scanner launch data not loading (2026-12-30). Live evidence:
// board API answered 1.3-3.1s guest, but the snapshot was ~50 min
// stale (23:07 UTC refresh never published) and manual refresh
// answered "already-current" with dispatch env unset, so stale
// data could never be recovered from the UI. Radar took 8-12s
// from five sequential DB round-trips against a 15s client
// timeout. Fixes: honest refresh outcomes, parallel Radar
// selects, inflight dedupe of shared read headers.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch } from "../functions/_lib/handlers";

const root = join(import.meta.dir, "..");
const read = (f: string) => readFileSync(join(root, f), "utf8");
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200, headers: { "content-type": "application/json" },
  });
}

function mockDb(fetchedAt: number) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/auth/v1/user")) return jsonResponse({ id: "admin-1", email: "" });
    if (url.includes("/meta") && init?.method === "POST") return jsonResponse([]);
    if (url.includes("/meta?")) {
      return jsonResponse([{ key: "fetchedAt", value: String(fetchedAt) }]);
    }
    if (url.includes("/rpc/board_stats")) return jsonResponse({ pools: 3 });
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const adminArgs = {
  sessionToken: `${b64({ alg: "none" })}.${b64({ iat: Math.floor(Date.now() / 1000) })}.sig`,
  freshAdminConfirmation: true,
};

describe("refreshLaunches honesty", () => {
  test("stale data with no dispatch configured reports failed, not already-current", async () => {
    mockDb(Math.floor(Date.now() / 1000) - 3600);
    const env = {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-placeholder",
      SUPABASE_SERVICE_ROLE_KEY: "service-placeholder-secret",
      TOKEN_ADMIN_USER_IDS: "admin-1",
    };
    const r = await dispatch(env, "refreshLaunches", adminArgs,
      { clientIp: "203.0.113.60" }) as { outcome: string; status: { running: boolean } };
    expect(r.outcome).toBe("failed");
    expect(r.status.running).toBe(false);
  });

  test("fresh data reports already-current", async () => {
    mockDb(Math.floor(Date.now() / 1000) - 60);
    const env = {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-placeholder",
      SUPABASE_SERVICE_ROLE_KEY: "service-placeholder-secret",
      TOKEN_ADMIN_USER_IDS: "admin-1",
    };
    const r = await dispatch(env, "refreshLaunches", adminArgs,
      { clientIp: "203.0.113.61" }) as { outcome: string };
    expect(r.outcome).toBe("already-current");
  });
});

describe("scanner load shape", () => {
  test("radar selects run in parallel, not sequentially", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("const [monitor, chainEvents, checkpoint, launchRecord, recent] = await Promise.all([");
  });

  test("shared read headers are inflight-deduped, never TTL-cached", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("function dedupeRead");
    expect(h).toContain('dedupeRead(ctx, "meta"');
    expect(h).toContain('dedupeRead(ctx, "snapshotMeta"');
    expect(h).toContain('dedupeRead(ctx, "board_stats"');
  });

  test("UI distinguishes queued and stale-failed refresh", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("latest published snapshot");
    expect(app).toContain("Refresh runs every 30 minutes");
  });
});

import { Db } from "../functions/_lib/supabase";

describe("selectAll parallel paging", () => {
  test("returns every row in offset order across parallel pages", async () => {
    const total = 4506;
    let inflight = 0; let maxInflight = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      inflight++; maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight--;
      const rows = Array.from(
        { length: Math.max(0, Math.min(1000, total - offset)) },
        (_, i) => ({ n: offset + i }),
      );
      return new Response(JSON.stringify(rows), { status: 200, headers: {
        "content-type": "application/json",
        "content-range": `${offset}-${offset + rows.length - 1}/${total}`,
      } });
    }) as typeof fetch;
    const db = new Db({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-placeholder",
      SUPABASE_SERVICE_ROLE_KEY: "service-placeholder-secret",
    });
    const rows = await db.selectAll<{ n: number }>("launches", "select=n&order=n.asc");
    expect(rows.length).toBe(total);
    expect(rows[0]?.n).toBe(0);
    expect(rows[total - 1]?.n).toBe(total - 1);
    expect(rows.every((r, i) => r.n === i)).toBe(true);
    expect(maxInflight).toBeGreaterThan(1);
  });
});
