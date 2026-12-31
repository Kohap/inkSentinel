// Phase 1 stabilization security (2026-12-31): production grant
// state (migrations 007/012/013) is unverified without DB access,
// so the one authorization-bearing preferences record, the Pro
// wallet link, must fail closed in code. A row written directly
// through PostgREST (possible for authenticated if 007 has not
// run) carries no server MAC and must authorize nothing.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signWalletLink, verifyWalletLink } from "../functions/_lib/wallet-link";
import { dispatch } from "../functions/_lib/handlers";

const root = join(import.meta.dir, "..");
const secret = "phase1-test-secret-not-a-real-key";
const userId = "11111111-2222-3333-4444-555555555555";
const whale = "0x00000000000000000000000000000000000000aa";

describe("pro wallet link integrity (fail closed without 007 proof)", () => {
  test("server-signed link verifies for its account", async () => {
    const record = await signWalletLink(secret, userId, whale, 1798700000000);
    expect(record.wallet).toBe(whale);
    expect(record.chainId).toBe(57073);
    expect(await verifyWalletLink(secret, userId, record)).toBe(true);
  });

  test("forged direct-write row (no MAC) is rejected", async () => {
    const forged = { wallet: whale, linkedAtMs: 1798700000000, chainId: 57073 };
    expect(await verifyWalletLink(secret, userId, forged)).toBe(false);
  });

  test("tampered wallet, timestamp, account or secret is rejected", async () => {
    const record = await signWalletLink(secret, userId, whale, 1798700000000);
    expect(await verifyWalletLink(secret, userId,
      { ...record, wallet: "0x00000000000000000000000000000000000000bb" }))
      .toBe(false);
    expect(await verifyWalletLink(secret, userId,
      { ...record, linkedAtMs: record.linkedAtMs - 1 })).toBe(false);
    expect(await verifyWalletLink(secret, "other-account", record)).toBe(false);
    expect(await verifyWalletLink("rotated-secret", userId, record)).toBe(false);
    expect(await verifyWalletLink("", userId, record)).toBe(false);
  });

  test("malformed records fail closed, never throw", async () => {
    for (const bad of [null, undefined, "x", 42, [], {},
      { wallet: whale.toUpperCase(), linkedAtMs: 1, chainId: 57073, mac: "0".repeat(64) },
      { wallet: whale, linkedAtMs: "now", chainId: 57073, mac: "0".repeat(64) },
      { wallet: whale, linkedAtMs: 1, chainId: 1, mac: "0".repeat(64) },
      { wallet: whale, linkedAtMs: 1, chainId: 57073, mac: "zz" },
    ]) {
      expect(await verifyWalletLink(secret, userId, bad)).toBe(false);
    }
  });

  test("handlers authorize Pro only through the verified link", () => {
    const handlers = readFileSync(
      join(root, "functions/_lib/handlers.ts"), "utf8");
    // Link creation stores the signed record, not a bare object.
    expect(handlers).toContain("value: JSON.stringify(signed)");
    expect(handlers).not.toContain(
      "value: JSON.stringify({ wallet, linkedAtMs, chainId: 57073 })");
    // Every authorization/read path goes through verifiedWalletLink:
    // export, getProWallet and proStatus (mutateProWorkspace
    // reauthorizes through proStatus).
    expect(handlers.match(/verifiedWalletLink\(ctx/g)?.length)
      .toBeGreaterThanOrEqual(3);
    // Holder-blocking checks ignore unsigned rows.
    expect(handlers).toContain("Only a server-signed link blocks");
  });
});

describe("unauthenticated privileged actions stay rejected", () => {
  const env = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_ANON_KEY: "anon-placeholder",
    SUPABASE_SERVICE_ROLE_KEY: "service-placeholder-secret",
  };
  test.each([
    "tokenLaunchAdmin", "tokenAdminTransition", "linkProWallet",
    "unlinkProWallet", "mutateProWorkspace", "exportMyData",
    "deleteMyData", "getProWorkspace",
  ])("%s without a session is rejected before any DB write", async (action) => {
    const err = await dispatch(env, action, {
      freshAdminConfirmation: true,
    }, { clientIp: "203.0.113.99" }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Sign in");
  });
});

describe("migration files 007/012/013 say what the report claims", () => {
  const read = (name: string) =>
    readFileSync(join(root, "supabase/migrations", name), "utf8");

  test("007 revokes authenticated writes and server-only tables", () => {
    const sql = read("202612270007_security_hardening.sql");
    for (const table of ["watches", "alert_rules", "preferences",
      "alert_reads", "saved_reports"]) {
      expect(sql).toContain(
        `revoke insert, update, delete on public.${table} from authenticated;`);
    }
    for (const table of ["privy_identities", "indexer_checkpoints",
      "official_token_registry"]) {
      expect(sql).toContain(
        `revoke all on public.${table} from anon, authenticated;`);
    }
    // 007 does not touch public-read tables or board RPCs: those
    // remain 001 grants until a later migration (012 for RPCs).
    expect(sql).not.toContain("meta");
    expect(sql).not.toContain("board_stats");
  });

  test("012 revokes anon/authenticated/PUBLIC RPC execute, keeps service", () => {
    const sql = read("202612300012_revoke_anon_board_rpcs.sql");
    for (const fn of ["board_stats", "health_summary"]) {
      expect(sql).toContain(
        `revoke execute on function public.${fn}()\n  from public, anon, authenticated;`);
      expect(sql).toContain(
        `grant execute on function public.${fn}() to service_role;`);
    }
  });

  test("013 is a plain idempotent index, not concurrent", () => {
    const sql = read("202612300013_snapshot_bucket_address_idx.sql");
    expect(sql).toContain(
      "create index if not exists launch_snapshots_bucket_address_idx");
    expect(sql).toContain("on public.launch_snapshots (hour_bucket, address);");
    expect(sql.toLowerCase()).not.toContain("concurrently");
  });
});
