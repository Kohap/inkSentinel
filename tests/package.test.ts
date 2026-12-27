// Deploy-package tests: SQL/RLS shape, workflow cadence, env
// hygiene, refresh validation + publish guards, and the HOOKIT
// liquidity-oscillation regression through the publish payload.
// Shared scoring/monitor tests live in shared/*.test.ts.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertPublishGuards, buildPublishPayload, validateFeed,
} from "../scripts/refresh-lib";
import type { SnapshotPoint } from "../shared/monitor";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const HOOKIT = "0xcf010ba185fd6ee6027b141e2c32614d673f8258";

function point(
  hourBucket: number, liquidity: number, marketCap = 900_000,
): SnapshotPoint {
  return {
    address: HOOKIT, hourBucket, capturedAt: hourBucket * 3600 + 300,
    name: "HOOKIT", ticker: "HKT",
    creator: "0x1111111111111111111111111111111111111111",
    score: 13, band: "lower", marketCap, liquidity,
    volume24h: 50_000, trades24h: 400, effectiveFeeBps: 100,
    coverage: "complete", hooks: {}, evolve: false,
    gatedBuy: false, velocityFee: false,
  };
}

describe("supabase migration", () => {
  const sql = read("supabase/migrations/202612250001_inksentinel.sql");

  test("RLS is enabled on every table", () => {
    for (const table of [
      "launches", "launch_snapshots", "meta", "watches",
      "alert_rules", "preferences", "alert_reads", "saved_reports",
    ]) {
      expect(sql).toContain(
        `alter table public.${table} enable row level security`,
      );
    }
  });

  test("private tables are owner-only via auth.uid()", () => {
    for (const table of [
      "watches", "alert_rules", "preferences", "alert_reads", "saved_reports",
    ]) {
      expect(sql).toContain(`create policy ${table}_owner on public.${table}`);
    }
    expect(sql).toContain("using (auth.uid() = user_id)");
    expect(sql).toContain("with check (auth.uid() = user_id)");
    expect(sql).toContain("references auth.users (id) on delete cascade");
  });

  test("publish RPC is service-role only", () => {
    expect(sql).toContain(
      "revoke all on function public.publish_snapshot(jsonb) from public, anon, authenticated",
    );
    expect(sql).toContain(
      "grant execute on function public.publish_snapshot(jsonb) to service_role",
    );
  });

  test("no token, payment or wallet tables", () => {
    expect(sql.toLowerCase()).not.toMatch(
      /create table[^;]*(token|payment|wallet|billing|subscription)/,
    );
  });
});

describe("workflows and env hygiene", () => {
  test("refresh workflow runs hourly and manually", () => {
    const workflow = read(".github/workflows/refresh.yml");
    expect(workflow).toContain('cron: "7 * * * *"');
    expect(workflow).toContain("workflow_dispatch");
    expect(workflow).toContain("secrets.SUPABASE_SERVICE_ROLE_KEY");
  });

  test(".env.example holds placeholders only", () => {
    const env = read(".env.example");
    expect(env).toContain("SUPABASE_SERVICE_ROLE_KEY=");
    expect(env).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}/);
    expect(env).not.toMatch(/gh[pousr]_[A-Za-z0-9]{20,}/);
    expect(env).not.toMatch(/https:\/\/[a-z0-9]{16,}\.supabase\.co/);
  });

  test("domain is wired in config and docs", () => {
    expect(read("wrangler.toml")).toContain("inksentinel");
    expect(read("index.html")).toContain("https://inksentinel.xyz/");
    expect(read("DEPLOY.md")).toContain("inksentinel.xyz");
  });
});

describe("refresh validation and guards", () => {
  test("fixture feed drops the malformed row", () => {
    const feed = validateFeed(
      JSON.parse(read("tests/fixtures/feed.json")) as unknown,
    );
    expect(feed.pools.length).toBe(2);
    expect(feed.dropped).toBe(1);
  });

  test("empty or mostly-invalid feeds are rejected", () => {
    expect(() => validateFeed({ pools: [] })).toThrow();
    expect(() => validateFeed({ pools: [{ contractAddress: "nope" }] }))
      .toThrow();
  });

  test("publish guards reject shrink and coverage collapse", () => {
    const existing = {
      count: 100, volume24h: 1_000_000, trades24h: 10_000,
      fetchedAt: 1_000_000, insufficient: 5,
    };
    expect(() => assertPublishGuards(existing, {
      uniqueCount: 50, volume24h: 1_000_000, trades24h: 10_000,
      insufficient: 5,
    }, 1_000_600)).toThrow(/shrank/);
    expect(() => assertPublishGuards(existing, {
      uniqueCount: 100, volume24h: 1_000_000, trades24h: 10_000,
      insufficient: 40,
    }, 1_000_600)).toThrow(/coverage/);
    expect(() => assertPublishGuards(existing, {
      uniqueCount: 100, volume24h: 1_000_000, trades24h: 10_000,
      insufficient: 5,
    }, 1_000_600)).not.toThrow();
  });
});

describe("HOOKIT oscillation through the publish payload", () => {
  // Exact live sequence (2026-12-25): stable ~$300k, $732.8k glitch,
  // back to $290-303k, then $1.25M and the fixture's $958.7k print.
  const history = [
    point(100, 300_900),
    point(101, 732_800),
    point(102, 290_500),
    point(103, 296_900),
    point(104, 303_000),
    point(105, 1_250_000),
  ];
  const nowSec = 106 * 3600 + 300;

  test("inflated level is unstable and scored on the stable level", () => {
    const feed = validateFeed(
      JSON.parse(read("tests/fixtures/feed.json")) as unknown,
    );
    const payload = buildPublishPayload(
      feed, new Map([[HOOKIT, history]]), nowSec,
    );
    const row = payload.launches.find((r) => r.address === HOOKIT);
    expect(row).toBeDefined();
    expect(row!.liquidity_unstable).toBe(true);
    expect(row!.reported_liquidity).toBe(958_700);
    expect(row!.liquidity).toBe(303_000);
    expect(payload.summary.unstable).toBe(1);
    // Snapshot keeps the reported figure as evidence.
    const snapshot = payload.snapshots.find((s) => s.address === HOOKIT);
    expect(snapshot!.liquidity).toBe(958_700);
    const flags = row!.flags as string[];
    expect(flags).toContain("Liquidity unstable (unverified)");
  });

  test("a third consecutive inflated print does not accept; capped at last stable", () => {
    const feed = validateFeed(
      JSON.parse(read("tests/fixtures/feed.json")) as unknown,
    );
    const sustained = [...history, point(106, 958_700)];
    const payload = buildPublishPayload(
      feed, new Map([[HOOKIT, sustained]]), 107 * 3600 + 300,
    );
    const row = payload.launches.find((r) => r.address === HOOKIT);
    expect(row!.liquidity_unstable).toBe(true);
    expect(row!.liquidity).toBe(303_000);
    expect(row!.reported_liquidity).toBe(958_700);
  });
});

describe("action dispatch guards", () => {
  const env = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_ANON_KEY: "anon-placeholder",
    SUPABASE_SERVICE_ROLE_KEY: "service-placeholder",
  };

  test("guest account state is read-only", async () => {
    const { dispatch } = await import("../functions/_lib/handlers");
    const account = await dispatch(env, "getAccount", {}) as {
      state: string; canWrite: boolean; isOwner: boolean;
    };
    expect(account.state).toBe("guest");
    expect(account.canWrite).toBe(false);
    expect(account.isOwner).toBe(false);
  });

  test("guest private writes are rejected before any database call", async () => {
    const { dispatch } = await import("../functions/_lib/handlers");
    await expect(dispatch(env, "toggleWatch", {
      address: "0x1111111111111111111111111111111111111111", watch: true,
    })).rejects.toThrow(/Sign in/);
    await expect(dispatch(env, "exportMyData", {})).rejects.toThrow(/Sign in/);
  });

  test("unknown actions are rejected", async () => {
    const { dispatch } = await import("../functions/_lib/handlers");
    await expect(dispatch(env, "definitelyNotAnAction", {}))
      .rejects.toThrow(/Unknown action/);
  });
});

describe("FDV unknown display (2026-12-27 audit)", () => {
  test("displayAmount maps marketCap to the scoring unknowns key", () => {
    // shared/scoring.ts emits unknowns: ["market cap"]; mapping the
    // display field to "FDV" rendered an unreported FDV as $0.
    const app = read("src/App.tsx");
    expect(app).toContain('marketCap: "market cap"');
    expect(app).not.toContain('marketCap: "FDV"');
  });
});
