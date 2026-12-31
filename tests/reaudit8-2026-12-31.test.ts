// Reaudit 8 (2026-12-31): quarantine clock wedge, scan ceilings,
// status degradation, rollback gate, frontend honesty fixes.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  assertPublishGuards, PublishQuarantineError,
} from "../scripts/refresh-lib";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const existing = {
  count: 100, volume24h: 1_000_000, trades24h: 10_000,
  fetchedAt: 1_000_000, insufficient: 5,
};
const shrunk = {
  uniqueCount: 70, volume24h: 1_000_000, trades24h: 10_000,
  insufficient: 3,
};

function quarantineAt(nowSec: number, prior = null as never) {
  try {
    assertPublishGuards(existing, shrunk, nowSec, prior);
  } catch (error) {
    if (error instanceof PublishQuarantineError) return error.record;
    throw error;
  }
  throw new Error("expected quarantine");
}

describe("reaudit8 quarantine clock", () => {
  test("expired record restarts the clock instead of wedging forever", () => {
    const t0 = 1_000_600;
    const first = quarantineAt(t0);
    expect(first.observedAt).toBe(t0);
    // 13h later the record is expired: corroboration refuses, and
    // the re-quarantine must carry a fresh observedAt (before
    // reaudit 8 it kept t0, so no later run could ever publish).
    const second = quarantineAt(t0 + 13 * 3600, first as never);
    expect(second.observedAt).toBe(t0 + 13 * 3600);
    // 30 min after that, a consistent candidate corroborates.
    expect(() => assertPublishGuards(
      existing, shrunk, t0 + 13 * 3600 + 1800, second,
    )).not.toThrow();
  });

  test("unexpired consistent re-quarantine keeps first observation", () => {
    const t0 = 1_000_600;
    const first = quarantineAt(t0);
    const again = quarantineAt(t0 + 600, first as never);
    expect(again.observedAt).toBe(t0);
  });
});

describe("reaudit8 backend", () => {
  test("alerts, overlays and siblings are bounded reads", () => {
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).toContain("i += 40"); // alerts batches
    expect(handlers).toContain("i += 200"); // overlay batches
    expect(handlers).toContain("limit=11"); // bounded siblings
    expect(handlers).toContain("siblingRows.total - 1");
  });

  test("status degrades to unknown when the database is down", () => {
    const health = read("functions/_lib/health.ts");
    expect(health).toContain("dbOk: false");
    expect(health).toContain("validRepoSlug(env.GITHUB_REPO)");
  });

  test("jwks forced refetch has a cooldown, rollback keeps contract gate", () => {
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).toContain("jwksForcedAt");
    expect(handlers).toContain("current.previous.contract !== current.config.contract");
  });

  test("retention delete windows are capped per run", () => {
    expect(read("scripts/refresh.ts")).toContain("windows < 31");
  });
});

describe("reaudit8 frontend", () => {
  test("stale launch sample rerenders so gates close offline", () => {
    expect(read("src/launchSync.ts")).toContain("staleTick");
  });

  test("refresh awaits the refetch before claiming success", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("throwOnError: true");
    expect(app).toContain("Refresh failed. Showing the last loaded snapshot.");
    expect(app).not.toContain("Refresh launches from Hookit");
  });

  test("unavailable token state shows no planned facts", () => {
    expect(read("src/tokenPage.tsx"))
      .toContain('display.state === "unavailable" ? "Status unavailable"');
    expect(read("src/tokenStatus.tsx"))
      .toContain('display.state === "unavailable" ? "Status unavailable"');
  });

  test("social labels only point at their own hosts", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("safeSocialUrl");
    expect(app).toContain('"t.me"');
  });

  test("one overview tabpanel, alerts remount on identity switch", () => {
    const app = read("src/App.tsx");
    expect(app.match(/id="detail-panel-overview"/g)?.length).toBe(1);
    expect(app).not.toContain('aria-labelledby="detail-tab-overview" className="detail-panel"');
    expect(app).toContain('key={viewerId ?? "guest"}');
    expect(read("src/account.tsx")).toContain('"alert-test"');
  });

  test("status page fetch times out and guards its payload", () => {
    const status = read("public/status.js");
    expect(status).toContain("AbortSignal.timeout(10000)");
    expect(status).toContain("!r.services");
    expect(status).toContain("No quarantined refresh candidate.");
  });

  test("history range label matches the rolling window", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("Last 24 hours");
    expect(monitor).not.toContain("Today (UTC)</option>");
  });
});
