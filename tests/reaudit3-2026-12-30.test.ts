// Third reaudit pass 2026-12-30 (08:06 WAT routine): Privy exchange
// visibility, wallet-link timeout, focus recapture, double-submit
// guards, landing stale label, admin freshness, indexer checkpoint
// non-regression, workflow pinning, monitor latency trim.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("reaudit3 frontend", () => {
  test("privy exchange failure is visible and unlatches", () => {
    const s = read("src/privyBridge.tsx");
    expect(s).toContain("Sign-in did not complete. Tap Sign in to retry.");
    expect(s).toContain('throw new Error("no access token")');
    expect(s).toContain("token timeout");
  });
  test("wallet link signature and account requests time out; unlink confirms", () => {
    const s = read("src/tokenPage.tsx");
    expect(s).toContain("Signature request timed out. Nothing was linked.");
    expect(s).toContain("Wallet request timed out. Nothing was linked.");
    expect(s).toContain("Confirm unlink");
    expect(s).toContain("status.eligibility ?");
    expect(s).toContain("Burns not open yet.");
    expect(s).not.toContain("Burn by choice.");
  });
  test("focus traps recapture focus from outside the panel", () => {
    for (const f of ["src/App.tsx", "src/account.tsx", "src/tokenStatus.tsx"])
      expect(read(f)).toContain("contains(document.activeElement)");
    expect(read("src/monitor.tsx").match(/contains\(document\.activeElement\)/g)?.length).toBe(2);
  });
  test("prefs and rule saves cannot double-submit", () => {
    const s = read("src/monitor.tsx");
    expect(s).toContain("if (save.isPending) return;");
    expect(s).toContain('disabled={save.isPending}');
  });
  test("landing labels snapshot age and refresh failure over stale data", () => {
    const s = read("src/App.tsx");
    expect(s).toContain("Showing the last loaded data; refresh failed.");
    expect(s).toContain("Math.floor(Number(params.get(\"page\")");
    expect(s).toContain("copy timeout");
  });
});

describe("reaudit3 backend", () => {
  test("null payload is a 400, not a crash", () => {
    expect(read("functions/actions.ts")).toContain("Array.isArray(payload)");
  });
  test("tokenAdminTransition needs a fresh session like tokenLaunchAdmin", () => {
    const s = read("functions/_lib/handlers.ts");
    const seg = s.slice(s.indexOf("async function tokenAdminTransition"));
    expect(seg.slice(0, 600)).toContain("sessionAgeMs(ctx) > 10 * 60_000");
  });
  test("monitor distribution reuses latest snapshot, no extra launches scan", () => {
    const s = read("functions/_lib/handlers.ts");
    expect(s).toContain("latestPoints.length");
    expect(s).toContain("monitorCache.at < 120_000");
  });
  test("HKT 24h change is not quoted as a USD move in scoring detail", () => {
    expect(read("shared/scoring.ts")).toContain("not quoted as a USD move");
  });
  test("indexer checkpoint never regresses and inserts are chunked", () => {
    const s = read("scripts/indexer.ts");
    expect(s).toContain("checkpoint kept at");
    expect(s).toContain("rows.slice(i, i + 200)");
    expect(s).toContain("RPC returned no result");
  });
  test("refresh ghost query is ordered and selectAll is capped", () => {
    const s = read("scripts/refresh.ts");
    expect(s).toContain("hour_bucket=eq.${payload.bucket}&order=address.asc");
    // Bound must fit the 400k+ row history read; see
    // tests/refresh-selectall.test.ts (50k cap staled the board).
    expect(s).toContain("MAX_SELECT_ROWS = 750_000");
  });
  test("workflows pin bun, frozen lockfile only, no persisted credentials", () => {
    for (const wf of ["ci", "indexer", "refresh"]) {
      const s = read(`.github/workflows/${wf}.yml`);
      expect(s).toContain("bun-version: 1.4.4");
      expect(s).not.toContain("bun-version: latest");
      expect(s).not.toContain("|| bun install");
      expect(s).toContain("persist-credentials: false");
    }
  });
});
