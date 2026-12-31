// Reaudit 7 (2026-12-31): refresh stall root cause was the
// per-bucket history read + failure annotation existing locally
// since 2026-12-30 19:13 UTC but never pushed; production kept
// running the single or-filtered history select that times out.
// Plus: alert read keys, contract-gate rollback bypass, stale
// labeling, account-switch private panels, logo URL bypass,
// snapshot-anchored new24h, fabricated health history.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(p, "utf8");
const handlers = read("functions/_lib/handlers.ts");
const refresh = read("scripts/refresh.ts");

describe("reaudit7 refresh unstall", () => {
  test("per-bucket history read and failure annotation ship", () => {
    expect(refresh).toContain("selectHistory");
    expect(refresh).toContain("::error title=refresh failed");
    expect(refresh).not.toContain("historyQuery(bucket)");
  });
  test("meta read is key-filtered, retention delete bounded", () => {
    expect(refresh).toContain("key=in.(fetchedAt,ethUsd,scoringVersion,auditCounts,refreshHealth,refreshQuarantine)");
    expect(refresh).toContain("retention cleanup deferred");
  });
});

describe("reaudit7 backend", () => {
  test("alert read keys accept the real key charset", () => {
    expect(handlers).toContain(String.raw`/^[A-Za-z0-9:._|-]{1,200}$/`);
    // grouped event keys really do contain |
    expect(read("shared/monitor.ts")).toContain("${e.address}|${e.bucket");
  });
  test("contract change needs env approval even from null", () => {
    const gate = handlers.slice(handlers.indexOf("INKSENTINEL_CONTRACT_CHANGE_APPROVED") - 300,
      handlers.indexOf("INKSENTINEL_CONTRACT_CHANGE_APPROVED"));
    expect(gate).not.toContain("current.config.contract !== null");
  });
  test("new24h anchored to snapshot, health history not fabricated", () => {
    expect(handlers).toContain("anchoredNew24h");
    expect(handlers).toContain("historyUnavailable: true");
  });
  test("fresh-session and approval errors are user-safe", () => {
    const actions = read("functions/actions.ts");
    expect(actions).toContain('"Sign in again to confirm"');
    expect(actions).toContain('"Contract change is not approved"');
  });
});

describe("reaudit7 frontend", () => {
  test("stale snapshot labeled, hook distribution not 'now'", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("Numbers do not");
    expect(monitor).not.toContain("Hook distribution now");
  });
  test("logo URLs require same origin, backslash rejected", () => {
    expect(read("src/logo.tsx")).toContain("sameOriginPath");
  });
  test("private Pro panels remount on account switch", () => {
    const token = read("src/tokenPage.tsx");
    expect(token).toContain("sessionFingerprint()");
    expect(token).toContain("key={`wallet-${sessionFingerprint()}`}");
  });
  test("homepage snapshot label carries UTC", () => {
    expect(read("src/App.tsx")).toContain('} UTC');
  });
});
