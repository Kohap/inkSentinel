import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("cycle 35 board last-known-good", () => {
  test("stats/meta failures degrade instead of blanking board", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("boardStats(ctx).catch(() => null)");
    expect(h).toContain('metaMap(ctx).catch(() => new Map<string, string>())');
    expect(h).toContain("bandCounts: stats?.bandCounts ?? null");
    expect(h).toContain("volume24h: stats ? num(stats.volume24h) : null");
  });
  test("public board served from last-known-good on read failure", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("lastGoodBoards");
    expect(h).toContain("Showing the last loaded data; refresh failed.");
    expect(h).toContain('String(args.view ?? "all") !== "watchlist"');
  });
  test("client paints stripped last good board on reload", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("inksentinel-last-good-board");
    expect(app).toContain("watchlist: [], hasAccount: false, canWrite: false");
    expect(app).toContain("readLastGoodBoard()");
    expect(app).not.toContain('stats.pools.toLocaleString() : "-"');
  });
});
