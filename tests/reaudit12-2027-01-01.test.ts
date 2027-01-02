// Reaudit 12 (2027-01-01): wallet-link race, empty-board guard,
// honest data-health fields, next-refresh slot window, session
// age window, Pro pause parsing, logo budget, read-RPC cache,
// selectAll truncation, api body timeout, publication revision
// ordering, Privy ready gating, CSP form-action, delayed copy,
// status polling/theme, sheet close lock, homepage loading copy,
// Pro workspace load generation.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { assertPublishGuards } from "../scripts/refresh-lib";
import { nextExpectedRefresh } from "../functions/_lib/health";
import { requireAdminFresh } from "../functions/_lib/health-refresh";
import { Db } from "../functions/_lib/supabase";
import { acceptPublicationRevision } from "../src/launchSync";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const candidate = {
  uniqueCount: 100, volume24h: 50_000, trades24h: 500, insufficient: 5,
};

describe("reaudit12 backend", () => {
  test("B2 empty board only skips guards when never published", () => {
    const empty = {
      count: 0, volume24h: 0, trades24h: 0, fetchedAt: 0, insufficient: 0,
    };
    expect(() => assertPublishGuards(empty, candidate, 1_000_000))
      .not.toThrow();
    // Empty count beside a recorded publish is contradictory:
    // hard refusal, whatever the candidate size.
    expect(() => assertPublishGuards(
      { ...empty, fetchedAt: 999_000 }, candidate, 1_000_000,
    )).toThrow(/empty beside a recorded publish/);
    expect(() => assertPublishGuards(
      { ...empty, fetchedAt: 999_000 },
      { ...candidate, uniqueCount: 5_000 }, 1_000_000,
    )).toThrow(/empty beside a recorded publish/);
  });

  test("B4 next refresh stays on the in-progress slot", () => {
    const at = (h: number, m: number) =>
      Date.UTC(2026, 11, 31, h, m) / 1000;
    expect(nextExpectedRefresh(at(7, 6))).toBe(at(7, 7));
    expect(nextExpectedRefresh(at(7, 10))).toBe(at(7, 7));
    // That slot already published: next is the following slot.
    expect(nextExpectedRefresh(at(7, 10), at(7, 8))).toBe(at(7, 37));
    // Window passed with no publish: next slot is due.
    expect(nextExpectedRefresh(at(7, 23))).toBe(at(7, 37));
    expect(nextExpectedRefresh(at(7, 40))).toBe(at(7, 37));
    expect(nextExpectedRefresh(at(23, 45))).toBe(at(23, 37));
  });

  test("B5 future-issued session is not fresh", () => {
    const gate = {
      userId: "admin-1", adminIdsEnv: "admin-1",
      freshAdminConfirmation: true,
    };
    expect(() => requireAdminFresh({ ...gate, sessionAgeMs: -30_000 }))
      .not.toThrow();
    expect(() => requireAdminFresh({ ...gate, sessionAgeMs: -120_000 }))
      .toThrow(/Fresh admin/);
    expect(() => requireAdminFresh({ ...gate, sessionAgeMs: NaN }))
      .toThrow(/Fresh admin/);
  });

  test("B9 selectPage and selectAll refuse truncated scans", async () => {
    const db = new Db({
      SUPABASE_URL: "https://reaudit12a.supabase.co",
      SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "svc",
    });
    // Missing Content-Range: total unknown, must throw.
    globalThis.fetch = (async () => new Response(
      JSON.stringify([{ n: 1 }]),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
    await expect(db.selectPage("launches", "select=n&limit=1"))
      .rejects.toThrow();
    // Short first page beside a larger exact total.
    globalThis.fetch = (async () => new Response(
      JSON.stringify([{ n: 1 }]),
      { status: 200, headers: {
        "content-type": "application/json",
        "content-range": "0-0/5000",
      } },
    )) as unknown as typeof fetch;
    await expect(db.selectAll("launches", "select=n")).rejects.toThrow();
    // Short later page.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const offset = Number(new URL(String(input)).searchParams.get("offset"));
      const n = offset === 0 ? 1000 : 10;
      return new Response(
        JSON.stringify(Array.from({ length: n }, (_, i) => ({ n: offset + i }))),
        { status: 200, headers: {
          "content-type": "application/json",
          "content-range": `${offset}-${offset + n - 1}/2500`,
        } },
      );
    }) as unknown as typeof fetch;
    await expect(db.selectAll("launches", "select=n")).rejects.toThrow();
  });

  test("B8 read RPC cache keys on args and clones in and out", async () => {
    const db = new Db({
      SUPABASE_URL: "https://reaudit12b.supabase.co",
      SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "svc",
    });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ pools: calls, nested: { x: 1 } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const first = await db.rpc<{ pools: number; nested: { x: number } }>(
      "board_stats", { a: 1 });
    first.nested.x = 99;
    const second = await db.rpc<{ pools: number; nested: { x: number } }>(
      "board_stats", { a: 1 });
    expect(calls).toBe(1);
    expect(second.nested.x).toBe(1);
    const third = await db.rpc<{ pools: number }>("board_stats", { a: 2 });
    expect(calls).toBe(2);
    expect(third.pools).toBe(2);
  });

  test("B1 B3 B6 B7 handler contracts", () => {
    const h = read("functions/_lib/handlers.ts");
    // B1 first writer wins, no timestamp displacement.
    expect(h).toContain("ANY other verified holder");
    expect(h).not.toContain("earliest link wins");
    expect(h).not.toContain("theirAt");
    // B3 honest health fields, dead history build gone.
    expect(h).toContain("cadenceHours: 0.5");
    expect(h).toContain("lastError: null");
    expect(h).toContain("running: null");
    expect(h).toContain("coverageCounts?.complete ?? null");
    expect(h).toContain("latest.bucket - buckets[0].bucket + 1");
    expect(h).not.toContain("history.push");
    // B6 pause parsing and secret gate.
    expect(h).toContain(".trim().toLowerCase() === \"true\"");
    expect(h).toContain("function walletLinkSecret");
    expect(h).toContain("secret.trim().length >= 16");
    expect(h).toContain(
      "Wallet linking is unavailable right now. Nothing was linked.");
    // No call site passes an empty-string secret any more.
    expect(h.split('SUPABASE_SERVICE_ROLE_KEY ?? ""').length - 1).toBe(1);
    // B7 budget checked before upstream fetch and between batches.
    expect(h).toContain("Budget pre-check");
    expect(h).toContain("if (budget < 1024) return { address, url: null };");
    expect(h).toContain("Budget exhausted: remaining launches");
    // B4 checkpoint failure marks the database not ok.
    const health = read("functions/_lib/health.ts");
    expect(health).toContain("checkpointOk = false");
    expect(health).toContain("dbOk: checkpointOk");
  });
});

describe("reaudit12 frontend", () => {
  test("F2 older same-capture revision is rejected", () => {
    const base = {
      revision: "pub-10-1000-100-900", capturedAt: 1000, fetchedAt: 900,
      scoringVersion: "2.1.0",
    };
    expect(acceptPublicationRevision(base, {
      ...base, revision: "pub-10-1000-100-800", fetchedAt: 800,
    })).toBe(false);
    expect(acceptPublicationRevision(base, {
      ...base, revision: "pub-10-1000-101-900",
    })).toBe(true);
    const sync = read("src/launchSync.ts");
    expect(sync).toContain("revisionSubscribers.push({ onChange, loaded })");
  });

  test("F1 F3 F4 timeout, Privy ready, CSP form-action", () => {
    const api = read("src/api.ts");
    expect(api).toContain("timeout covers the body read");
    expect(api.indexOf("data = await res.json()"))
      .toBeLessThan(api.indexOf("window.clearTimeout(timer)"));
    const privy = read("src/privyBridge.tsx");
    expect(privy).toContain("disabled={!privy.ready}");
    expect(privy).toContain("Loading sign-in");
    expect(privy.indexOf("privy.login({"))
      .toBeLessThan(privy.indexOf("onClose();", privy.indexOf("privy.login({")));
    expect(read("public/_headers")).toContain("form-action 'self'");
  });

  test("F5 F6 F7 F8 F9 copy, status, sheet lock, loading, generation", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("data is over 45");
    expect(monitor).not.toContain("over two");
    expect(monitor).toContain("busy={save.isPending}");
    expect(monitor).toContain("busy={deleteRule.isPending}");
    expect(monitor).toContain("<fieldset disabled={locked}");
    expect(monitor).toContain("if (!busyRef.current) onCloseRef.current();");

    const statusJs = read("public/status.js");
    expect(statusJs).toContain("60000");
    expect(statusJs).toContain("document.hidden");
    expect(statusJs).toContain("fmtTime(r.lastSuccessAt)");
    const statusHtml = read("public/status.html");
    expect(statusHtml).toContain("/theme-init.js");
    expect(statusHtml).toContain('data-theme="dark"');
    expect(statusHtml).toContain("prefers-color-scheme: dark");

    const app = read("src/App.tsx");
    expect(app).toContain('loading ? "Loading launch data');
    expect(app).toContain('error ? "Launch data unavailable."');
    expect(app).toContain("Loading reported settings");

    const token = read("src/tokenPage.tsx");
    expect(token).toContain("const loadSeq = useRef(0);");
    expect(token).toContain("if (busy || loading) return;");
    expect(token).toContain("disabled={busy || loading}");
    expect(token).toContain("seq !== loadSeq.current");
  });
});
