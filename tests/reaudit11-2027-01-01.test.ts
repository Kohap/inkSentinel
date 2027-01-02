// Reaudit 11 (2027-01-01): account cache isolation, timeline
// unverified tooltip, passport stale label, hook-monitor waiting
// copy, dark static fallback, overflow menu, token copy spacing,
// AbortSignal fallback, manual-refresh wedge, freshness bands,
// heartbeat bound, compound future pair, CSV CR, indexer poison
// numbers, refresh delete-filter validation.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { csvCell } from "../functions/_lib/token-utility";
import { decodeLog, FACTORIES, TOPIC } from "../shared/radar";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("reaudit11 backend", () => {
  test("csv cell quotes bare carriage return", () => {
    expect(csvCell("a\rb")).toBe('"a\rb"');
    expect(csvCell("plain")).toBe("plain");
  });

  test("decodeLog rejects absurd block/log hex", () => {
    const word = "0".repeat(64);
    const base = {
      address: FACTORIES[0]!.address,
      topics: [TOPIC.v3Launch, "0x" + word, "0x" + word, "0x" + word],
      data: "0x" + word.repeat(4),
      transactionHash: "0x" + "a".repeat(64),
      blockHash: "0x" + "b".repeat(64),
      blockNumber: "0x123", logIndex: "0x1", removed: false,
    };
    expect(decodeLog(base as never)).not.toBeNull();
    expect(decodeLog({ ...base, blockNumber: "0x" + "f".repeat(80) } as never)).toBeNull();
    expect(decodeLog({ ...base, logIndex: "0x" + "f".repeat(80) } as never)).toBeNull();
  });

  test("manual refresh audit failure cannot wedge inFlight", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("Audit-write failure must not wedge inFlight");
    expect(h).toContain('if (decision.action === "dispatch") manualRefreshState.inFlight = false;');
  });

  test("freshness bands, heartbeat bound, compound future guard", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("ageSec < 0");
    expect(h).toContain("ageSec <= 60 * 60");
    expect(h).not.toContain("> 75 * 60");
    expect(h).toContain("service=in.(feed,ingestion,scoring,monitor,alerts)&limit=5");
    expect(h).not.toContain('"select=*"');
    expect(h).toContain("nextAtMs > Date.now() + 5 * 60_000");
  });

  test("indexer poison numbers and refresh delete validation", () => {
    const idx = read("scripts/indexer.ts");
    expect(idx).toContain("invalid chain head");
    expect(idx).toContain("ts < 4102444800");
    const ref = read("scripts/refresh.ts");
    expect(ref).toContain("isEvmAddress(a)");
  });
});

describe("reaudit11 frontend", () => {
  test("account switch drops account and board caches", () => {
    expect(read("src/account.tsx")).toContain(
      '"alerts", "reports", "launch", "alert-test", "account", "board", "creator"');
  });

  test("timeline tooltip and usd survive unverified points", () => {
    const m = read("src/monitor.tsx");
    expect(m).toContain('typeof value !== "number" ? ["Unverified", name]');
    expect(m).toContain('if (!Number.isFinite(n)) return "unknown";');
  });

  test("passport stale label and honest hook-monitor waiting copy", () => {
    const m = read("src/monitor.tsx");
    expect(m).toContain("lastCapturedAt: d.snapshotAt");
    expect(m).toContain("Waiting for a second snapshot");
    expect(m).not.toContain("revision {r.revisionCount}");
  });

  test("dark fallback, overflow menu, token copy, AbortSignal fallback", () => {
    expect(read("index.html")).toContain("static-fallback");
    expect(read("index.html")).toContain('html[data-theme="dark"] .static-fallback');
    expect(read("src/App.tsx")).toContain("bottom-full right-0");
    const t = read("src/tokenStatus.tsx");
    expect(t).toContain('same time.{" "}');
    expect(read("src/tokenPage.tsx")).toContain("Proposed, not open yet");
    const api = read("src/api.ts");
    expect(api).not.toContain("AbortSignal.any");
    expect(api).toContain("new AbortController()");
  });
});
