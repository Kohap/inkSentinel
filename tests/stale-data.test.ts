// Stale-data audit 2026-12-28: publication sync races, meta-window
// identity, ghost snapshot rows, shell caching, open-sheet polling.
// Pure-logic + source-contract tests; no network, no secrets.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { acceptPublicationRevision } from "../src/launchSync";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("publication revision acceptance", () => {
  const base = {
    revision: "pub-10-1000-100-900", capturedAt: 1000, fetchedAt: 900,
    scoringVersion: "2.1.0",
  };
  test("meta landing after snapshots is a newer publication", () => {
    // Same capturedAt, newer fetchedAt: audit counts / ETH price /
    // scoring version just landed and must invalidate.
    expect(acceptPublicationRevision(base, {
      ...base, revision: "pub-10-1000-100-1000", fetchedAt: 1000,
    })).toBe(true);
    // Even if a revision string somehow did not change.
    expect(acceptPublicationRevision(base, { ...base, fetchedAt: 1000 }))
      .toBe(true);
  });
  test("older or identical responses never win", () => {
    expect(acceptPublicationRevision(base, { ...base })).toBe(false);
    expect(acceptPublicationRevision(base, {
      ...base, capturedAt: 900, fetchedAt: 2000,
    })).toBe(false);
    expect(acceptPublicationRevision(base, {
      ...base, fetchedAt: 800, scoringVersion: "9.9.9",
    })).toBe(false);
  });
  test("loaded board behind the first sighting still syncs", () => {
    const sync = read("src/launchSync.ts");
    // First sighting compares against the loaded publication
    // instead of silently becoming the baseline.
    expect(sync).toContain("behindLoaded");
    expect(sync).toContain("acceptPublicationRevision(loaded, next)");
    const app = read("src/App.tsx");
    expect(app).toContain("data?.publication?.revision");
  });
});

describe("one publication identity on every surface", () => {
  test("revision includes fetchedAt in snapshotMeta and health", () => {
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).toContain(
      "`pub-${bucket}-${capturedAt}-${launchesTracked}-${fetchedAt}`",
    );
    expect(handlers).toContain(
      "`pub-${latest.bucket}-${latest.capturedAt}-${latest.count}-${fetchedAt}`",
    );
  });
  test("detail/monitor/creator/alerts carry top-level publication", () => {
    const handlers = read("functions/_lib/handlers.ts");
    const occurrences = handlers.split("publication: snapshot.publication")
      .length - 1;
    // detail (indexed), monitor, creator, alerts guest + signed-in,
    // plus the awaiting-indexing detail path.
    expect(occurrences).toBeGreaterThanOrEqual(5);
  });
});

describe("refresh ghost rows and shell cache", () => {
  test("same-bucket snapshot rows for departed launches are deleted", () => {
    const refresh = read("scripts/refresh.ts");
    expect(refresh).toContain("hour_bucket=eq.${payload.bucket}");
    expect(refresh).toContain("ghost");
    // Ghost cleanup happens before meta publishes the identity.
    expect(refresh.indexOf("ghost")).toBeLessThan(
      refresh.indexOf('await upsert("meta"'),
    );
  });
  test("unhashed shell revalidates, hashed assets stay immutable", () => {
    const headers = read("public/_headers");
    expect(headers).toContain("/index.html\n  Cache-Control: no-cache");
    expect(headers).toContain("/theme-init.js\n  Cache-Control: no-cache");
    expect(headers).toContain("max-age=31536000, immutable");
    expect(headers).toContain("/actions\n  Cache-Control: no-store");
  });
});

describe("open surfaces converge without reload", () => {
  test("board polls on every route, detail and creator poll too", () => {
    const app = read("src/App.tsx");
    expect(app).not.toContain(
      'route.page === "scanner" || route.page === "overview" ? 60_000 : false',
    );
    expect(app).toContain("prevBoardFetchedAt");
    const monitor = read("src/monitor.tsx");
    // monitor, alerts, radar, creator passport
    expect(monitor.split("refetchInterval: 60_000").length - 1)
      .toBeGreaterThanOrEqual(4);
  });
  test("alerts hook comparison uses last pair across bucket gaps", () => {
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).not.toContain(
      "points.at(-1)?.hourBucket === candidate.hourBucket + 1",
    );
  });
  test("owner removals stay removed: no status UI, no pause motion", () => {
    const app = read("src/App.tsx");
    expect(app).not.toContain("System status");
    expect(read("src/monitor.tsx")).toContain("ageSec <= 45 * 60"); // stale-only label, no always-on status UI
    expect(app).not.toMatch(/Pause motion|Resume motion/);
  });
});
