// Reaudit 6 (2026-12-31): refresh publish-guard age escapes.
// Shrink/coverage guards had no age escape, so one legit feed
// change wedged refresh forever behind an ever-older snapshot
// (activity guard already escaped at 6h).
import { describe, expect, test } from "bun:test";
import { assertPublishGuards } from "../scripts/refresh-lib";

const existing = {
  count: 100, volume24h: 1_000_000, trades24h: 10_000,
  fetchedAt: 1_000_000, insufficient: 5,
};
const shrunk = {
  uniqueCount: 70, volume24h: 1_000_000, trades24h: 10_000,
  insufficient: 3,
};

describe("reaudit6 publish guards, age escapes removed in stabilization", () => {
  test("shrink still refused while snapshot is fresh", () => {
    expect(() => assertPublishGuards(existing, shrunk, 1_000_600))
      .toThrow(/shrank/);
    expect(() => assertPublishGuards(
      existing, shrunk, 1_000_000 + 23 * 3600)).toThrow(/shrank/);
  });

  test("shrink quarantines even after 24h stale, truncated feed hard-refuses", () => {
    expect(() => assertPublishGuards(
      existing, shrunk, 1_000_000 + 25 * 3600)).toThrow(/quarantined/);
    expect(() => assertPublishGuards(existing, {
      ...shrunk, uniqueCount: 40,
    }, 1_000_000 + 72 * 3600)).toThrow(/shrank/);
  });

  test("coverage collapse quarantines even after 6h stale", () => {
    const collapsed = {
      uniqueCount: 100, volume24h: 1_000_000, trades24h: 10_000,
      insufficient: 40,
    };
    expect(() => assertPublishGuards(existing, collapsed, 1_000_600))
      .toThrow(/coverage/);
    expect(() => assertPublishGuards(
      existing, collapsed, 1_000_000 + 7 * 3600)).toThrow(/quarantined/);
  });
});
