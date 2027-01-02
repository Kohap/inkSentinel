// Reaudit 9 (2026-12-31): future quarantine clock, history-read
// cliff stride, indexer poison log, retention backlog direction,
// tombstone caps, bounded resolveAddress, honest Pro status,
// modal stack membership, delete confirms, workspace reload.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  assertPublishGuards, historyBuckets, PublishQuarantineError,
} from "../scripts/refresh-lib";
import { decodeLog } from "../shared/radar";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const existing = {
  count: 100, volume24h: 1_000_000, trades24h: 10_000,
  fetchedAt: 1_000_000, insufficient: 5,
};
const shrunk = {
  uniqueCount: 70, volume24h: 1_000_000, trades24h: 10_000,
  insufficient: 3,
};

describe("reaudit9 backend", () => {
  test("future-dated quarantine record restarts the clock", () => {
    const t0 = 1_000_600;
    const future = {
      v: 1 as const, observedAt: t0 + 365 * 24 * 3600,
      existingCount: existing.count, existingFetchedAt: existing.fetchedAt,
      candidate: { ...shrunk }, reasons: ["shrink" as const],
    };
    try {
      assertPublishGuards(existing, shrunk, t0, future as never);
      throw new Error("expected quarantine");
    } catch (error) {
      if (!(error instanceof PublishQuarantineError)) throw error;
      expect(error.record.observedAt).toBe(t0);
    }
  });

  test("history anchor stride widens before the 750k cliff", () => {
    const bucket = 500_000;
    expect(historyBuckets(bucket, 4_719).length).toBe(95);
    expect(historyBuckets(bucket, 6_500).length).toBe(95);
    const at7900 = historyBuckets(bucket, 7_900);
    expect(at7900.length).toBeLessThan(95);
    expect(at7900.length * 7_900).toBeLessThan(750_000);
    expect(historyBuckets(bucket, 10_000).length * 10_000).toBeLessThan(750_000);
    expect(historyBuckets(bucket, 13_000).length * 13_000).toBeLessThan(750_000);
    // Dense 48h window never thins.
    for (let b = bucket - 48; b < bucket; b++)
      expect(at7900).toContain(b);
    expect(read("scripts/refresh.ts")).toContain("feed.pools.length");
  });

  test("poison log topics return null instead of throwing", () => {
    const hash = "0x" + "ab".repeat(32);
    const base = {
      address: "0x0000000000000000000000000000000000000000",
      topics: [hash, "0x"], data: "0x",
      transactionHash: hash, blockHash: hash,
      blockNumber: "0x10", logIndex: "0x0",
    };
    expect(decodeLog(base as never)).toBeNull();
    expect(decodeLog({ ...base, topics: [hash, hash],
      blockNumber: "junk" } as never)).toBeNull();
    expect(decodeLog({ ...base, topics: [hash, hash],
      transactionHash: "0x1234" } as never)).toBeNull();
  });

  test("retention iterates upward from the oldest bucket", () => {
    const refresh = read("scripts/refresh.ts");
    // Reaudit 16: windows start at the clamped oldest bucket so
    // a poison ancient bucket cannot wedge retention.
    expect(refresh).toContain("for (let lo = startBucket; lo < cutoff");
    expect(refresh).not.toContain("for (let hi = cutoff");
  });

  test("caps bound tombstones, resolveAddress is bounded", () => {
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).toContain("deleted_at=is.null");
    // Reaudit 10: watch-note cap counts all rows like toggleWatch;
    // alert rules keep an active cap plus a total-row bound.
    expect(handlers).toContain("MAX_ALERT_RULE_ROWS = 2000");
    expect(handlers).not.toContain("or=(address.eq.");
    expect(handlers).toContain('record.config.state === "live"');
    expect(read("functions/_lib/health.ts")).toContain("4_102_444_800");
  });
});

describe("reaudit9 frontend", () => {
  test("sign-in and token sheet join the modal stack", () => {
    expect(read("src/account.tsx")).toContain('acquireModal("sign-in")');
    expect(read("src/account.tsx")).toContain('isTopModal("sign-in")');
    expect(read("src/tokenStatus.tsx")).toContain('acquireModal("token-sheet")');
    expect(read("src/App.tsx")).toContain('isTopModal("sign-in")');
  });

  test("destructive deletes need a second confirm click", () => {
    expect(read("src/monitor.tsx")).toContain("confirmReportDelete");
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).toContain("confirmDelete");
    expect(tokenPage).toContain('"Confirm delete"');
  });

  test("workspace reloads after wallet link or unlink", () => {
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).toContain("onWalletChange");
    expect(tokenPage).toContain("reloadKey={walletVersion}");
    expect(tokenPage).toContain("}, [signedIn, reloadKey]);");
  });

  test("copy failure is shown, error panels yield to loaded data", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("Copy failed. Select the address");
    expect(app).toContain("detail.error && !d");
    expect(app).not.toContain("refresh from Hookit");
    expect(app).not.toContain("Refresh from Hookit");
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("monitor.error && !m");
    expect(monitor).toContain("alerts.error && !d");
  });

  test("status page survives older Safari and bad ages", () => {
    const status = read("public/status.js");
    expect(status).toContain("AbortController");
    expect(status).toContain("!(sec >= 0)");
  });
});
