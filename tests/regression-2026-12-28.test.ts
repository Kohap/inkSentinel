import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { feeBreakdown } from "../shared/fee";
import { ageAtSnapshotLabel } from "../shared/age";
import { comparisonCounts } from "../shared/monitor";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("fee components (2026-12-28 regression)", () => {
  test("Master 0% hook tax is 1% total, 2% extra is 3% total", () => {
    const zero = feeBreakdown({ rail: "master", effectiveFeeBps: 0 });
    expect(zero.totalBps).toBe(100);
    expect(zero.text).toContain("1% Hookit base fee");
    expect(zero.text).toContain("0% hook tax");
    expect(zero.text).toContain("1% standard swap fee");
    const two = feeBreakdown({ rail: "master", effectiveFeeBps: 200 });
    expect(two.totalBps).toBe(300);
    expect(two.shortText).toBe("1% base + 2% hook tax");
  });
  test("Evolve replaces hook tax, never double counts", () => {
    const e = feeBreakdown({ rail: "master", evolve: true, effectiveFeeBps: 100 });
    expect(e.totalBps).toBe(200);
    expect(e.text).toContain("replaces hook tax");
    expect(e.text).not.toContain("hook tax ·");
  });
  test("unknown fee never becomes zero; unknown rail has no total", () => {
    const u = feeBreakdown({ rail: "master", effectiveFeeBps: null });
    expect(u.totalBps).toBeNull();
    expect(u.text).toContain("Hook tax unknown");
    expect(u.text).not.toContain("0% hook tax");
    const r = feeBreakdown({ rail: "mystery", effectiveFeeBps: 0 });
    expect(r.baseBps).toBeNull();
    expect(r.totalBps).toBeNull();
  });
  test("dynamic and anti-snipe are named, temporary blocks single total", () => {
    const d = feeBreakdown({ rail: "master", effectiveFeeBps: 900, dynamicFees: true });
    expect(d.extraLabel).toContain("Dynamic");
    const a = feeBreakdown({ rail: "master", effectiveFeeBps: 0, antiSnipe: true });
    expect(a.totalBps).toBeNull();
    expect(a.text).toContain("anti-snipe");
    const expired = feeBreakdown({
      rail: "classic", effectiveFeeBps: 0, antiSnipe: true, antiSnipeActive: false,
    });
    expect(expired.totalBps).toBe(100);
  });
  test("surfaces consume the one formatter", () => {
    expect(read("src/App.tsx")).toContain("feeBreakdown({");
    expect(read("shared/scoring.ts")).toContain("Scoring input is the extra only");
    expect(read("shared/monitor.ts")).toContain("Swap fees:");
  });
});

describe("snapshot age and monitor denominators", () => {
  test("INKUCHA fixture: 8m at snapshot with its clock", () => {
    const launched = Date.UTC(2026, 11, 28, 10, 11) / 1000;
    const snapshot = Date.UTC(2026, 11, 28, 10, 19) / 1000;
    expect(ageAtSnapshotLabel(launched, snapshot)).toBe("8m at snapshot · 10:19 UTC");
    expect(ageAtSnapshotLabel(0, snapshot)).toBe("age unknown");
  });
  test("fee denominator excludes unknowns, hook denominator does not", () => {
    const pt = (address: string, effectiveFeeBps: number | null) => ({
      address, effectiveFeeBps,
    }) as never;
    const prev = [pt("a", 0), pt("b", null), pt("c", 200)];
    const curr = [pt("a", 0), pt("b", 100), pt("c", 200)];
    const c = comparisonCounts(prev, curr);
    expect(c.matched).toBe(3);
    expect(c.feeUnknown).toBe(1);
    expect(c.feeComparable).toBe(2);
    expect(c.hookComparable).toBe(3);
    expect(read("src/monitor.tsx")).toContain("fees comparable across");
    expect(read("src/monitor.tsx")).toContain("No comparable data");
  });
  test("chart axis trims unverified ends", () => {
    expect(read("src/monitor.tsx")).toContain("chartPoints");
    expect(read("src/monitor.tsx")).toContain("firstVerifiedIdx");
  });
  test("board keeps previous results labelled and parallelizes queries", () => {
    expect(read("src/App.tsx")).toContain("keepPreviousData");
    expect(read("src/App.tsx")).toContain("showing the previous results");
    expect(read("functions/_lib/handlers.ts")).toContain("watchedPromise");
  });
  test("owner removals stay removed", () => {
    const app = read("src/App.tsx") + read("src/monitor.tsx");
    expect(app).not.toContain("Pause motion");
    expect(read("src/monitor.tsx")).toContain("ageSec <= 75 * 60"); // stale-only label, no always-on status UI
  });
});
