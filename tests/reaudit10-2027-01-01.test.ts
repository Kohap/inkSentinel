// Reaudit 10 (2027-01-01): focus trap in full analysis, private
// draft across account switch, stale bands aligned, scan busy
// state, reduced-motion skeleton, row-cap bounds, indexer
// redirect guard, deep markets poison row, manual-refresh
// reservation, non-live gate fee verification, future snapshot.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { reconcilePools } from "../shared/scoring";
import { deriveServices } from "../shared/monitor";
import {
  decideManualRefresh, newManualRefreshState,
} from "../functions/_lib/health-refresh";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("reaudit10 backend", () => {
  test("deep nested markets cannot crash reconciliation", () => {
    let deep: unknown = { leaf: 1 };
    for (let i = 0; i < 20000; i++) deep = [deep];
    const base = {
      contractAddress: "0x0000000000000000000000000000000000000001",
      liquidity: 100, volume24h: 10,
    };
    const out = reconcilePools([
      { ...base, markets: deep },
      { ...base, markets: [{ other: 2 }] },
    ] as never[]);
    expect(out.rows.length + out.conflicts.length).toBeGreaterThan(0);
    expect(read("scripts/refresh-lib.ts")).toContain("JSON.stringify(markets).length <= 16_384");
  });

  test("future fetchedAt is stale for manual refresh, not already-current", () => {
    const nowMs = 1_800_000_000_000;
    const decision = decideManualRefresh({
      state: newManualRefreshState(), adminId: "a", nowMs,
      fetchedAtSec: Math.floor(nowMs / 1000) + 86400,
      dispatchConfigured: true,
    });
    expect(decision.action).toBe("dispatch");
  });

  test("future-dated snapshot is unknown, not operational", () => {
    const nowSec = 1_800_000_000;
    const out = deriveServices({
      buckets: [{ bucket: 1, capturedAt: nowSec + 86400, count: 10 }],
      nowSec,
      comparison: { matched: 10 },
    } as never);
    expect(out.services[0]?.state).toBe("unknown");
  });

  test("indexer key-bearing fetches refuse redirects", () => {
    const indexer = read("scripts/indexer.ts");
    expect(indexer.match(/redirect: "error"/g)?.length).toBe(5);
  });

  test("row caps bound tombstones and repeat delete is a no-op", () => {
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).toContain("MAX_ALERT_RULE_ROWS = 2000");
    expect(handlers).toContain("if (row.deletedAt != null) return { address, deleted: true };");
    expect(handlers).not.toContain("watched=eq.true`) >= MAX_WATCH_ROWS");
  });

  test("manual refresh reserves before the audit await", () => {
    const handlers = read("functions/_lib/handlers.ts");
    const reserve = handlers.indexOf("Reserve synchronously before any await");
    const audit = handlers.indexOf("Audit before dispatch");
    expect(reserve).toBeGreaterThan(0);
    expect(reserve).toBeLessThan(audit);
  });

  test("newly opening a gate needs verified fee disclosure in any state", () => {
    expect(read("functions/_lib/token-launch-admin.ts"))
      .toContain("const newlyOpening = !cur.verifiedLive");
  });

  test("liquidity guard compares reported basis with finite sums", () => {
    const refresh = read("scripts/refresh.ts");
    expect(refresh).toContain("reported_liquidity ?? r.liquidity");
    expect(refresh).toContain("Number.isFinite(n) && n > 0 ? n : 0");
  });
});

describe("reaudit10 frontend", () => {
  test("full analysis traps focus and backdrop is excluded", () => {
    const app = read("src/App.tsx");
    expect(app).not.toContain('if (full || e.key !== "Tab"');
    expect(app).toContain('button:not([disabled]):not([tabindex="-1"])');
    expect(app).toContain('role="dialog"');
  });

  test("launch detail remounts per viewer, scan form shows busy", () => {
    const app = read("src/App.tsx");
    expect(app).toContain('key={viewerId ?? "guest"}');
    expect(app).toContain('busy ? "Scanning…" : "Scan"');
    expect(app).toContain("window.clearTimeout(closeTimer.current);");
  });

  test("stale bands aligned and landing error yields to data", () => {
    expect(read("src/monitor.tsx")).toContain("ageSec <= 45 * 60");
    expect(read("src/App.tsx")).toContain("{error && !loading && !data && (");
    expect(read("src/App.tsx")).toContain("snapshot {snapshotAgeLabel");
  });

  test("reduced motion stops the skeleton cycle", () => {
    const theme = read("src/theme.css");
    expect(theme).toContain("animation-iteration-count: 1 !important");
    expect(theme).toContain(".skeleton { animation: none; }");
  });

  test("token sheet copy matches live burns-closed state", () => {
    const sheet = read("src/tokenStatus.tsx");
    expect(sheet).toContain('"Burns not open yet"');
    expect(sheet).toContain("Burns are not open yet and no fallback path is available.");
  });
});
