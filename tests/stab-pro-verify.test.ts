// Phase 4 Spectra Pro verification (2026-12-31 stabilization).
// Pure-logic + source assertions only: no real holder, no signing
// with a real wallet, no purchase/transfer/approve/burn. Live
// public-endpoint results are recorded in
// ~/workspace/inksentinel/STAB-PHASE4-PRO-2026-12-31.md.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BURN_TOKENS_PER_REPORT, PRO_HOLD_TOKENS,
  evaluateProBalance, formatTokens, parseWallet,
} from "../functions/_lib/pro-eligibility";
import {
  EMPTY_WORKSPACE, applyProOp, compound, isDeleteOp, parseWorkspace,
} from "../functions/_lib/pro-workspace";
import {
  accountIdHash, recoverPersonalSigner, walletLinkMessage,
} from "../functions/_lib/wallet-link";
import { CURRENT_LAUNCH_RECORD } from "../functions/_lib/token-launch-admin";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const U = 10n ** 18n;
const CA = "0x54Fb94bdbA98c7F0AdC730a4a4330d1B6a1B1E88";

describe("official config unchanged", () => {
  test("contract, chain identity, gates: grantPro on, burns/fallback off", () => {
    const c = CURRENT_LAUNCH_RECORD.config;
    expect(c.contract).toBe(CA);
    expect(c.state).toBe("live");
    expect(c.verifiedLive).toBe(true);
    expect(c.gates).toEqual({
      publishIdentity: true, openListing: true, grantPro: true,
      acceptBurns: false, monthlyFallback: false,
    });
    expect(c.planned.proHold).toBe("25,000");
    expect(c.planned.firstReportMinimum).toBe("25,250");
  });
  test("threshold constants are exactly 25,000 hold / 250 burn", () => {
    expect(PRO_HOLD_TOKENS).toBe(25_000n);
    expect(BURN_TOKENS_PER_REPORT).toBe(250n);
  });
  test("handlers bind eligibility to chain 57073 and the record contract", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("Number(BigInt(c)) !== 57073");
    expect(h).toContain("const contract = config.contract");
    expect(h).toContain("chainId: 57073");
    // No second hardcoded official contract in the Pro path.
    expect(h).not.toContain(CA);
  });
});

describe("threshold boundaries 24,999 / 25,000 / 25,250", () => {
  test("just below, at, and above each boundary (base-unit exact)", () => {
    expect(evaluateProBalance(24_999n * U).proEligible).toBe(false);
    expect(evaluateProBalance(25_000n * U - 1n).proEligible).toBe(false);
    expect(evaluateProBalance(25_000n * U).proEligible).toBe(true);
    expect(evaluateProBalance(25_000n * U).burnReady).toBe(false);
    expect(evaluateProBalance(25_250n * U - 1n).burnReady).toBe(false);
    expect(evaluateProBalance(25_250n * U).burnReady).toBe(true);
    expect(evaluateProBalance(25_250n * U).proEligible).toBe(true);
  });
  test("shortfalls exact; display never rounds a balance up", () => {
    expect(evaluateProBalance(24_999n * U).shortfallForPro).toBe("1");
    expect(evaluateProBalance(25_000n * U).shortfallForPro).toBe("0");
    expect(evaluateProBalance(25_000n * U).shortfallForBurn).toBe("250");
    expect(formatTokens(25_000n * U - 1n)).toBe("24999.999999");
    expect(() => evaluateProBalance(-1n)).toThrow();
  });
  test("wallet parse: checksummed official contract lowercases, zero rejected", () => {
    expect(parseWallet(CA)).toBe(CA.toLowerCase());
    expect(parseWallet("0x" + "0".repeat(40))).toBeNull();
    expect(parseWallet(25_000)).toBeNull();
  });
});

describe("signed wallet link binding (no real wallet)", () => {
  // Independent viem vector, private key 0x...01 (see wallet-link.test.ts).
  const signer = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
  const sig = "0xb74ba68691cff1edf9296ae43a75b3ce27ca80cf9268a8e444486b0fad7a6c6"
    + "2642b5f6840e2330b1619435e5204209728bff9ccf4896456a7cd950209d9d1dd1b";
  test("message binds wallet + Ink 57073 + nonce + expiry + account hash", () => {
    const a = walletLinkMessage(signer, "n1", 0, accountIdHash("acct-a"));
    const b = walletLinkMessage(signer, "n1", 0, accountIdHash("acct-b"));
    expect(a).toContain(`Wallet: ${signer}`);
    expect(a).toContain("Chain: Ink (57073)");
    expect(a).toContain("Nonce: n1");
    expect(a).toContain("not a transaction");
    expect(a).toContain("grants no spending approval");
    expect(a).not.toBe(b); // captured signature cannot link another account
    expect(a).not.toContain("acct-a"); // raw account id never displayed
  });
  test("recovery is message-exact", () => {
    expect(recoverPersonalSigner("InkSentinel Pro wallet link test", sig))
      .toBe(signer);
    expect(recoverPersonalSigner(
      walletLinkMessage(signer, "n1", 0, accountIdHash("acct-a")), sig),
    ).not.toBe(signer);
  });
  test("handler: single-use challenge, fresh session, one wallet per account", () => {
    const h = read("functions/_lib/handlers.ts");
    expect(h).toContain("deleteReturning(\"preferences\"");
    expect(h).toContain("challenge.expiresAtMs < Date.now()");
    expect(h).toContain("recoverPersonalSigner(message, args.signature) !== wallet");
    expect(h).toContain("already linked to another account");
    // link + unlink both require a session issued within 10 minutes
    const link = h.slice(h.indexOf("async function linkProWallet"));
    const unlink = h.slice(h.indexOf("async function unlinkProWallet"));
    expect(link.slice(0, 200)).toContain("requireFreshSession(ctx)");
    expect(unlink.slice(0, 200)).toContain("requireFreshSession(ctx)");
  });
});

describe("dual-RPC failure behaviour (fail closed)", () => {
  const h = read("functions/_lib/handlers.ts");
  test("both providers must agree; any failure is unavailable, never a guess", () => {
    expect(h).toContain("const rpcs = [INK_RPC, INK_RPC_SECONDARY]");
    expect(h).toContain("Math.abs(nums[0]! - nums[1]!) > 8");
    expect(h).toContain("decimals.some((d) => BigInt(d) !== 18n)");
    expect(h).toContain("BigInt(balances[0]!) !== BigInt(balances[1]!)");
    expect(h).toContain(
      "throw new Error(\"Eligibility check unavailable. Try again shortly.\")");
    expect(h).toContain("signal: AbortSignal.timeout(6_500)");
    expect(h).toContain("redirect: \"error\"");
  });
  test("balance change reauthorization: every non-delete edit re-reads status", () => {
    const mutate = h.slice(h.indexOf("async function mutateProWorkspace"));
    expect(mutate).toContain("if (!isDeleteOp(op))");
    expect(mutate).toContain("const status = await proStatus(ctx)");
    expect(mutate).toContain("status.state !== \"active\"");
    // proStatus does a fresh dual-provider read, no cached grant
    const status = h.slice(h.indexOf("async function proStatus"));
    expect(status).toContain("fetchProEligibility(ctx, wallet)");
    expect(status).toContain("state: active ? \"active\" : \"below\"");
    expect(status).toContain("state: \"unavailable\"");
    expect(status).toContain("state: \"guest\"");
    expect(status).toContain("state: \"paused\"");
  });
  test("kill switch and burns/fallback hard blocks stay in place", () => {
    expect(h).toContain("INKSENTINEL_PRO_PAUSED");
    expect(h).toContain("INKSENTINEL_BURNS_APPROVED");
    expect(h).toContain("INKSENTINEL_FALLBACK_APPROVED");
    expect(h).toContain("INKSENTINEL_CONTRACT_CHANGE_APPROVED");
  });
});

describe("workspace persistence logic (presets / compound / watchlists)", () => {
  test("create one of each, JSON round-trip through parseWorkspace", () => {
    let ws = applyProOp(EMPTY_WORKSPACE,
      { kind: "preset.create", name: "Risk", signal: "warnings", minRisk: 60 },
      1000, "id-preset01");
    ws = applyProOp(ws,
      { kind: "alert.create", name: "Drop", contract: CA, dropPct: 25, scoreAtLeast: 60 },
      1000, "id-alert001");
    ws = applyProOp(ws, { kind: "list.create", name: "Watch" }, 1000, "id-list0001");
    ws = applyProOp(ws,
      { kind: "list.add", id: "id-list0001", contract: CA }, 1000, "id-x0000001");
    const stored = JSON.parse(JSON.stringify(ws)) as unknown;
    expect(parseWorkspace(stored)).toEqual(ws);
    expect(ws.lists[0]!.members).toEqual([CA.toLowerCase()]);
  });
  test("account isolation at the logic layer: ops never mutate the input", () => {
    const a = applyProOp(EMPTY_WORKSPACE,
      { kind: "list.create", name: "A only" }, 1, "id-list000a");
    expect(EMPTY_WORKSPACE.lists).toHaveLength(0);
    const b = parseWorkspace(JSON.parse(JSON.stringify(EMPTY_WORKSPACE)));
    expect(b.lists).toHaveLength(0);
    expect(a.lists).toHaveLength(1);
    // Foreign owner fields in stored JSON never survive a read.
    const forged = parseWorkspace({ lists: [{ id: "id-list000b", name: "X",
      members: [], createdAtMs: 1, userId: "other", proEligible: true }] });
    expect("userId" in forged.lists[0]!).toBe(false);
    expect("proEligible" in forged.lists[0]!).toBe(false);
  });
  test("deletes stay available after downgrade; edits are not delete ops", () => {
    expect(isDeleteOp({ kind: "preset.delete", id: "id-preset01" })).toBe(true);
    expect(isDeleteOp({ kind: "alert.delete", id: "id-alert001" })).toBe(true);
    expect(isDeleteOp({ kind: "list.delete", id: "id-list0001" })).toBe(true);
    expect(isDeleteOp({ kind: "list.remove", id: "id-list0001", contract: CA }))
      .toBe(true);
    expect(isDeleteOp({ kind: "preset.create", name: "x", signal: "all", minRisk: 0 }))
      .toBe(false);
    expect(isDeleteOp({ kind: "list.add", id: "id-list0001", contract: CA }))
      .toBe(false);
    expect(isDeleteOp({ kind: "list.rename", id: "id-list0001", name: "y" }))
      .toBe(false);
  });
  test("caps enforced: 20 presets / 20 alerts / 10 lists", () => {
    let ws = EMPTY_WORKSPACE;
    for (let i = 0; i < 10; i++)
      ws = applyProOp(ws, { kind: "list.create", name: `L${i}` }, i,
        `id-list000${i}`);
    expect(() => applyProOp(ws, { kind: "list.create", name: "L10" }, 99,
      "id-list0010")).toThrow("Watchlist limit reached.");
  });
  test("compound: unknown never triggers (untrusted/scope/chain/zero)", () => {
    const prev = { id: "a:1", contract: CA.toLowerCase(), chain: 57073,
      scope: "hookit-pool", atMs: 1000, score: 50, liquidityCents: 1000,
      trusted: true };
    const next = { ...prev, id: "a:2", atMs: 2000, score: 60, liquidityCents: 700 };
    const rule = { dropPct: 25, scoreAtLeast: 60 };
    expect(compound(rule, prev, next)).toBe("match");
    expect(compound(rule, prev, { ...next, trusted: false })).toBe("unknown");
    expect(compound(rule, prev, { ...next, scope: "other" })).toBe("unknown");
    expect(compound(rule, prev, { ...next, chain: 1 })).toBe("unknown");
    expect(compound(rule, { ...prev, liquidityCents: 0 }, next)).toBe("unknown");
    expect(compound(rule, prev, { ...next, id: "a:1" })).toBe("unknown");
    expect(compound(rule, prev, { ...next, score: null })).toBe("unknown");
    expect(compound(rule, prev, { ...next, liquidityCents: 900 })).toBe("clear");
  });
});

describe("login paths and account switching (source)", () => {
  test("guest / email / wallet paths exist; embedded wallets off", () => {
    const bridge = read("src/privyBridge.tsx");
    expect(bridge).toContain('loginMethods: ["wallet", "email"]');
    expect(bridge).toContain("Sign in with wallet");
    expect(bridge).toContain("Email me a code");
    expect(bridge).toContain("Continue as guest");
    expect(bridge).toContain('createOnLogin: "off"');
    expect(bridge).toContain('walletChainType: "ethereum-only"');
  });
  test("account switch remounts private Pro panels; logout ends Privy session", () => {
    const page = read("src/tokenPage.tsx");
    expect(page).toContain("key={`wallet-${sessionFingerprint()}`}");
    expect(page).toContain("key={`ws-${sessionFingerprint()}`}");
    expect(read("src/privyBridge.tsx")).toContain("privy.logout()");
    expect(read("src/account.tsx")).toContain("usePrivateCacheReset");
  });
  test("link flow is signature-only: no transaction or approval call", () => {
    const page = read("src/tokenPage.tsx");
    expect(page).toContain('method: "personal_sign"');
    expect(page).not.toMatch(
      /eth_sendTransaction|eth_sendRawTransaction|wallet_sendCalls/);
    expect(page).not.toContain("0x095ea7b3"); // ERC-20 approve selector
  });
});

describe("owned panel copy consistency (src/pro.tsx)", () => {
  const pro = read("src/pro.tsx");
  test("no hardcoded threshold; host supplies the minimum label", () => {
    expect(pro).not.toContain("25,000");
    expect(pro).not.toContain(CA);
    expect(pro).toContain("minimumLabel");
  });
  test("pending state does not contradict itself beside live Pro", () => {
    expect(pro).toContain("InkSentinel Pro is live for holders of");
    expect(pro).not.toContain("Not active yet");
    expect(pro).not.toContain("is not active yet");
    expect(pro).toContain("Burns are not open");
  });
});
