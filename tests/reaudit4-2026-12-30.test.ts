// Fourth reaudit pass 2026-12-30: selectAll truncation guard,
// ignore-CA warning in every live placement, landing fee terms only
// on a ready record, pending copy gated to pre-live states, internal
// event ID off the Alerts UI, Pro workspace input resets, compound
// alert freshness, verifyUser failure downgrading to guest, total
// launch-config validation with fee-contract binding, share-report
// Markdown escaping plus HKT change suppression, and migration 012
// revoking anon board RPCs (owner-run, not auto-applied).
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch } from "../functions/_lib/handlers";
import { MAX_SELECT_ROWS, selectAll } from "../scripts/refresh";
import { buildReport, type ReportInput } from "../shared/monitor";
import {
  PENDING_LAUNCH_CONFIG, acceptLaunchConfig, deriveLaunchDisplay,
  effectiveGates, feeDisclosureBlocksActivation, feeDisclosureErrors,
  launchConfigErrors, type LaunchConfig,
} from "../shared/tokenLaunch";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const IGNORE_CA = "Ignore any contract address in replies or DMs.";
const NOW = 1_800_000_000_000;
// Synthetic fixture only (EIP-55 spec example), never configuration.
const CA = "0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe";
const OTHER_CA = "0x" + "1".repeat(40);

describe("reaudit4 refresh selectAll truncation guard", () => {
  const env = { url: "https://example.supabase.co", serviceKey: "test" };
  // Mock PostgREST pages: total is the exact count, pageLen decides
  // how many rows each offset actually returns.
  function mockPages(total: number, pageLen: (offset: number) => number) {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const count = pageLen(offset);
      const rows = Array.from({ length: count }, (_, i) => ({
        address: `0x${String(offset + i).padStart(40, "0")}`,
      }));
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-range": count
            ? `${offset}-${offset + count - 1}/${total}`
            : `*/${total}`,
        },
      });
    }) as typeof fetch;
  }

  test("short first page against a larger exact total throws", async () => {
    mockPages(5_000, () => 10);
    await expect(selectAll(env, "launches", "select=address&order=address.asc"))
      .rejects.toThrow(/refusing truncated scan/);
  });

  test("short middle page against the exact total throws", async () => {
    mockPages(2_500, (offset) => offset === 1_000 ? 10 : 1_000);
    await expect(selectAll(env, "launches", "select=address&order=address.asc"))
      .rejects.toThrow(/expected 1000 of 2500 total/);
  });

  test("over-bound total fails even when the first page is short", async () => {
    mockPages(MAX_SELECT_ROWS + 1, () => 3);
    await expect(selectAll(env, "launch_snapshots", "select=address&order=address.asc"))
      .rejects.toThrow(/over the .* bound/);
  });

  test("exact total with full pages still completes; bound stays 750k", async () => {
    expect(MAX_SELECT_ROWS).toBe(750_000);
    mockPages(2_500, (offset) => Math.min(1_000, 2_500 - offset));
    const rows = await selectAll(env, "launches", "select=address&order=address.asc");
    expect(rows.length).toBe(2_500);
  });
});

describe("reaudit4 frontend copy", () => {
  test("ignore-CA warning in every live placement", () => {
    expect(read("src/tokenPage.tsx"))
      .toContain(`Verify the contract below before acting. ${IGNORE_CA}`);
    const status = read("src/tokenStatus.tsx");
    expect(status)
      .toContain(`Verify the full contract above before acting. ${IGNORE_CA}`);
    expect(status).toContain(
      `Verify the full contract above before acting. ${IGNORE_CA} Holding or burning never changes any score.`);
    const app = read("src/App.tsx");
    const landing = app.slice(app.indexOf('aria-label="Token and pricing"'));
    expect(landing.slice(0, 1_200)).toContain(IGNORE_CA);
    expect(landing.slice(0, 1_200)).toContain('launchDisplay.state === "unavailable"');
    expect(landing.slice(0, 1_200)).toContain("launchDisplay.gates.copy");
  });

  test("landing fee summary only on a ready, available record", () => {
    const app = read("src/App.tsx");
    expect(app).toContain(
      'launchStatus === "ready" && launchDisplay.state !== "unavailable"');
    expect(app).not.toContain(
      'launchStatus !== "loading" && feeDisclosureSummary(launchConfig.feeDisclosure)');
  });

  test("contract-verification-pending copy only in pre-live states", () => {
    const status = read("src/tokenStatus.tsx");
    const gate = '["pending", "scheduled", "verifying", "delayed"].includes(display.state)';
    expect(status.split(gate).length - 1).toBe(2);
  });

  test("internal event ID is off the Alerts UI", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).not.toContain("event {intent.eventId}");
    expect(monitor).not.toContain("intent.eventId ?");
  });

  test("unlink confirm resets and list.add input clears on success", () => {
    const page = read("src/tokenPage.tsx");
    expect(page).toContain(
      "setState(await api.unlinkProWallet()); setConfirmUnlink(false);");
    expect(page).toContain('op.kind === "list.add"');
    expect(page).toContain('setMember((m) => ({ ...m, [op.id as string]: "" }))');
  });
});

describe("reaudit4 backend", () => {
  test("compound alerts need a post-rule, fresh completing snapshot", () => {
    const h = read("functions/_lib/handlers.ts");
    const seg = h.slice(h.indexOf("async function evaluateCompound"));
    expect(seg.slice(0, 1_600)).toContain("nextAtMs > rule.createdAtMs");
    expect(seg.slice(0, 1_600)).toContain("Date.now() - nextAtMs > 3 * 60 * 60_000");
  });

  test("verifyUser throw downgrades to guest with sessionInvalid", async () => {
    globalThis.fetch = (async () => {
      throw new Error("auth upstream down");
    }) as unknown as typeof fetch;
    const env = {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-placeholder",
      SUPABASE_SERVICE_ROLE_KEY: "service-placeholder",
    };
    const account = await dispatch(env, "getAccount", {
      sessionToken: "aaa.bbb.ccc",
    }, { clientIp: "203.0.113.44" }) as {
      state: string; sessionInvalid: boolean;
    };
    expect(account.state).toBe("guest");
    expect(account.sessionInvalid).toBe(true);
  });
});

describe("reaudit4 launch validator totality", () => {
  const cfg = (patch: Record<string, unknown>): LaunchConfig =>
    ({ ...structuredClone(PENDING_LAUNCH_CONFIG), ...patch }) as LaunchConfig;

  test("invalid state enum fails closed to unavailable", () => {
    const bad = cfg({ state: "launched" });
    expect(launchConfigErrors(bad)).toContain("bad-state");
    expect(deriveLaunchDisplay(bad, NOW).state).toBe("unavailable");
    expect(acceptLaunchConfig(PENDING_LAUNCH_CONFIG, bad)).toBeNull();
  });

  test("non-string delay/pause messages fail closed, never throw", () => {
    for (const patch of [
      { state: "delayed", delayMessage: 42 },
      { state: "paused", pauseMessage: { text: "x" } },
      { delayMessage: ["x"] },
    ]) {
      const bad = cfg(patch);
      expect(() => launchConfigErrors(bad)).not.toThrow();
      expect(launchConfigErrors(bad)).toContain("bad-launch-message");
      expect(deriveLaunchDisplay(bad, NOW).state).toBe("unavailable");
    }
  });

  test("non-string fee verification fields fail closed, never throw", () => {
    const fee = structuredClone(PENDING_LAUNCH_CONFIG.feeDisclosure) as
      Record<string, any>;
    fee.status = "verified";
    fee.verification.evidenceDigest = 12345;
    fee.verification.contract = { address: CA };
    fee.baseFee.creatorDestinationStatus = "verified";
    fee.baseFee.creatorDestination = 7;
    fee.temporaryFees = {
      status: "active-verified",
      charges: [{ label: 9, direction: "buy", bps: 100,
        expiresAtUtcMs: null, expiryLabel: 3 }],
    };
    expect(() => feeDisclosureErrors(fee as never)).not.toThrow();
    expect(feeDisclosureErrors(fee as never).length).toBeGreaterThan(0);
    expect(feeDisclosureBlocksActivation(fee as never)).toBe(true);
    const bad = cfg({ feeDisclosure: fee });
    expect(deriveLaunchDisplay(bad, NOW).state).toBe("unavailable");

    const mismatch = structuredClone(PENDING_LAUNCH_CONFIG.feeDisclosure) as
      Record<string, any>;
    mismatch.status = "mismatch";
    mismatch.verification.mismatchReason = 404;
    expect(feeDisclosureErrors(mismatch as never)).toContain("fee-mismatch-unexplained");
    // Missing nested objects block activation instead of throwing.
    expect(feeDisclosureBlocksActivation({} as never)).toBe(true);
  });

  function liveConfig(feeContract: string): LaunchConfig {
    const fee = structuredClone(PENDING_LAUNCH_CONFIG.feeDisclosure);
    fee.status = "verified";
    fee.baseFee.creatorDestinationStatus = "verified";
    fee.baseFee.creatorDestination = "FeeEscrow (fixture)";
    fee.temporaryFees = { status: "none-verified", charges: [] };
    fee.verification = {
      evidenceDigest: "fixture-evidence", verifiedAtUtcMs: NOW,
      contract: feeContract, factory: CA, poolId: "pool-fixture",
      launchTransaction: "0xfixture", mismatchReason: null,
    };
    return cfg({
      state: "live", verifiedLive: true, contract: CA,
      listingUrl: `https://www.hookit.fun/token/${CA}`,
      gates: { publishIdentity: true, openListing: true, grantPro: true,
        acceptBurns: false, monthlyFallback: false },
      indexed: true, feeDisclosure: fee,
    });
  }

  test("fee verification for another contract blocks copy and buy", () => {
    const bad = liveConfig(OTHER_CA);
    // Eligibility closes; the record stays readable (identity and
    // scan are not fee-gated), so display is live with copy off.
    const display = deriveLaunchDisplay(bad, NOW);
    expect(display.state).toBe("live");
    expect(display.gates.copy).toBe(false);
    expect(display.gates.buy).toBe(false);
    const gates = effectiveGates(bad, "live");
    expect(gates.copy).toBe(false);
    expect(gates.buy).toBe(false);
    expect(gates.pro).toBe(false);
  });

  test("fee verification naming the same contract (any case) still opens", () => {
    const good = liveConfig(CA.toLowerCase());
    expect(launchConfigErrors(good)).toEqual([]);
    const gates = effectiveGates(good, "live");
    expect(gates.copy).toBe(true);
    expect(gates.buy).toBe(true);
    expect(gates.burns).toBe(false);
    expect(gates.monthlyFallback).toBe(false);
  });
});

describe("reaudit4 share report", () => {
  const report = (patch: Partial<ReportInput>): string => buildReport({
    name: "Fixture", ticker: "FIX", address: "0x" + "a".repeat(40),
    creator: "0x" + "b".repeat(40), score: 42, band: "caution",
    coverage: "complete", unknowns: [], flags: [],
    marketCap: 100_000, liquidity: 20_000, volume24h: 5_000,
    trades24h: 12, change24h: 12.3, effectiveFeeBps: 200,
    creatorLaunches: 3, scoringVersion: "2.1.0",
    snapshotAt: 1_767_225_600, breakdown: [], timeline: [], events: [],
    ...patch,
  });

  test("malicious address and creator cannot inject Markdown links", () => {
    const md = report({
      address: "x](https://evil.example/phish)",
      creator: "` [click](https://evil.example)",
      coverage: "[cov](https://evil.example)",
      unknowns: ["[u](https://evil.example)"],
      scoringVersion: "[v](https://evil.example)",
    });
    expect(md).not.toContain("](https://evil.example");
    expect(md).not.toContain("Links: [Hookit]");
    expect(md).toContain("\\[cov\\]");
  });

  test("well-formed address keeps its Hookit and explorer links", () => {
    const md = report({});
    expect(md).toContain(
      `Links: [Hookit](https://www.hookit.fun/token/${"0x" + "a".repeat(40)})`);
    expect(md).toContain("+12.3%");
  });

  test("HKT-quoted 24h change is not printed bare beside USD figures", () => {
    const md = report({ quoteAsset: "HKT" });
    expect(md).not.toContain("+12.3%");
    expect(md).toContain("Not quoted (HKT quote)");
    expect(md).toContain("not quoted as a USD move");
    // The handler passes the row quote through to the report.
    expect(read("functions/_lib/handlers.ts"))
      .toContain("quoteAsset: row.quoteAsset");
  });
});

describe("reaudit4 migration 012", () => {
  test("revokes anon board RPCs, service_role only, owner-run header", () => {
    const sql = read(
      "supabase/migrations/202612300012_revoke_anon_board_rpcs.sql");
    expect(sql).toContain(
      "revoke execute on function public.board_stats()\n  from public, anon, authenticated;");
    expect(sql).toContain(
      "revoke execute on function public.health_summary()\n  from public, anon, authenticated;");
    expect(sql).toContain(
      "grant execute on function public.board_stats() to service_role;");
    expect(sql).toContain(
      "grant execute on function public.health_summary() to service_role;");
    expect(sql).toContain("Supabase SQL editor");
    expect(sql).toContain("NOT auto-applied by this commit");
    expect(sql).toContain("Handlers already use\n-- service_role");
    // Signatures match migration 001 (no-argument functions).
    const m001 = read("supabase/migrations/202612250001_inksentinel.sql");
    expect(m001).toContain("create or replace function public.board_stats()");
    expect(m001).toContain("create or replace function public.health_summary()");
  });
});
