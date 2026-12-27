import { describe, expect, test } from "bun:test";
import {
  InMemoryAlertOutboxStore, alertOutboxEnabled, createAlertOutboxHost,
  decodeCursor, encodeCursor, idempotencyKey, retryDelayMs,
} from "../functions/_lib/alert-outbox";
import {
  InMemoryTokenGrantStore, buildCsv, createTokenHost, guardedTransition, unifyRegistries,
} from "../functions/_lib/token-host";
import { PENDING_REGISTRY, descriptor, transition } from "../functions/_lib/token-utility";
import { OFFICIAL_TOKEN_DEFAULT } from "../shared/radar";

// Synthetic fixtures only; never configuration. No contract/minimum is set by
// any default below: active registries are built in-test to prove the guard.
const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40), C = "0x" + "c".repeat(40);
const H = "0x" + "d".repeat(64), TX = "e".repeat(64);
const candidate = { id: `57073/0x${TX}/3`, height: 100, blockHash: H, token: A, creator: B, factory: C, decimals: 18, confirmed: true, canonical: true, chain: 57073 };
const policy = { token: A, creator: B, factory: C, decimals: 18, minimum: "10.5", features: ["advanced-alerts", "bulk-export"] };
function activeUtility() {
  const r = transition(PENDING_REGISTRY, "review", { isAuthorizedAdmin: true, expectedRevision: 0, indexedEvidence: candidate, reviewedPolicy: policy });
  return transition(r, "approve", { isAuthorizedAdmin: true, expectedRevision: 1, indexedEvidence: candidate, freshAdminConfirmation: true, confirmedDescriptor: descriptor(r) });
}
const officialRow = {
  id: 1, state: "active", chain_id: 57073, contract: A.toUpperCase().replace("0X", "0x"), creator: B,
  factory: C, launch_tx: "0x" + TX, decimals: 18, symbol: null,
  threshold_raw: (105n * 10n ** 17n).toString(), version: 2, verified_at: null,
};

function outbox(opts: { enabled?: boolean; permission?: any; deliver?: any; retry?: any } = {}) {
  const store = new InMemoryAlertOutboxStore();
  const sent: any[] = [];
  const host = createAlertOutboxHost({
    store, enabled: opts.enabled ?? true, now: () => 1_000, random: () => 0.5, retry: opts.retry,
    checkPermission: opts.permission ?? (async () => true),
    deliver: opts.deliver ?? (async (e: any, ctx: any) => { sent.push({ e, ctx }); }),
  });
  return { store, host, sent };
}
const msg = { userId: "u1", ruleVersion: 3, eventId: "ev1", channel: "in-app", payload: { title: "x" } };

describe("alert outbox host (default OFF)", () => {
  test("disabled by default: no enqueue, drain, correction or delivery", async () => {
    expect(alertOutboxEnabled({})).toBe(false);
    expect(alertOutboxEnabled({ ALERT_OUTBOX_ENABLED: "true" })).toBe(true);
    const { store, host, sent } = outbox({ enabled: false });
    expect(await host.enqueue(msg)).toEqual({ outcome: "disabled", entry: null });
    expect((await host.drain()).disabled).toBe(true);
    expect((await host.correctForReorg({ eventId: "ev1" })).disabled).toBe(true);
    expect(store.size).toBe(0); expect(sent.length).toBe(0);
    const bare = createAlertOutboxHost({ store, checkPermission: async () => true, deliver: async () => {} });
    expect(bare.enabled).toBe(false);
  });
  test("idempotent key user+ruleVersion+event+channel; duplicate suppressed untouched", async () => {
    const { store, host } = outbox();
    const first = await host.enqueue(msg);
    expect(first.outcome).toBe("enqueued");
    expect(first.entry!.key).toBe(idempotencyKey("u1", 3, "ev1", "in-app"));
    const dup = await host.enqueue({ ...msg, payload: { title: "changed" } }, 2_000);
    expect(dup.outcome).toBe("duplicate");
    expect(dup.outcome !== "disabled" && dup.suppressed).toBe(true);
    expect(dup.entry!.payload).toEqual({ title: "x" }); expect(dup.entry!.createdAt).toBe(1_000);
    expect((await host.enqueue({ ...msg, ruleVersion: 4 })).outcome).toBe("enqueued");
    expect((await host.enqueue({ ...msg, channel: "email" })).outcome).toBe("enqueued");
    expect((await host.enqueue({ ...msg, userId: "u2" })).outcome).toBe("enqueued");
    expect(store.size).toBe(4);
    await expect(host.enqueue({ ...msg, channel: "sms" })).rejects.toThrow();
    await expect(host.enqueue({ ...msg, ruleVersion: -1 })).rejects.toThrow();
  });
  test("backoff exponential, jitter bounded by maxMs, attempts exhaust to suppressed", async () => {
    expect(retryDelayMs(1, {}, 0.5)).toBe(1_000);
    expect(retryDelayMs(2, {}, 0.5)).toBe(2_000);
    expect(retryDelayMs(99, {}, 1)).toBeLessThanOrEqual(60_000);
    expect(retryDelayMs(1, {}, 0)).toBe(750);
    expect(retryDelayMs(1, {}, 1)).toBe(1_250);
    expect(() => retryDelayMs(1, { jitterRatio: 2 })).toThrow();
    let calls = 0;
    const { store, host } = outbox({ retry: { maxAttempts: 2, baseMs: 10, maxMs: 100 }, deliver: async () => { calls++; throw new Error("down"); } });
    await host.enqueue(msg, 0);
    expect((await host.drain({ at: 0 })).retried).toBe(1);
    const e = (await store.get(idempotencyKey("u1", 3, "ev1", "in-app")))!;
    expect(e.attempts).toBe(1); expect(e.nextAttemptAt).toBe(10);
    expect((await host.drain({ at: 5 })).delivered).toBe(0); // not due yet
    expect((await host.drain({ at: 10 })).suppressed).toBe(1);
    expect((await store.get(e.key))!.status).toBe("suppressed");
    expect((await store.get(e.key))!.reason).toBe("retry-exhausted");
    expect(calls).toBe(2);
  });
  test("delivery permission rechecked per attempt: deny suppresses, throw retries without delivering", async () => {
    let allowed = false, delivered = 0;
    const denied = outbox({ permission: async () => ({ allowed, reason: "opted-out" }), deliver: async () => { delivered++; } });
    await denied.host.enqueue(msg);
    expect((await denied.host.drain()).suppressed).toBe(1);
    expect(delivered).toBe(0);
    expect((await denied.store.get(idempotencyKey("u1", 3, "ev1", "in-app")))!.reason).toBe("opted-out");
    allowed = true; // suppressed is terminal; a later opt-in does not resurrect it
    expect((await denied.host.drain()).delivered).toBe(0);

    let checks = 0;
    const flaky = outbox({
      permission: async () => { if (++checks === 1) throw new Error("unknown"); return true; },
      deliver: async (_e: any, ctx: any) => { expect(ctx.idempotencyKey).toBe(idempotencyKey("u1", 3, "ev1", "in-app")); delivered++; },
    });
    await flaky.host.enqueue(msg, 0);
    expect((await flaky.host.drain({ at: 0 })).retried).toBe(1); expect(delivered).toBe(0);
    expect((await flaky.host.drain({ at: 1_000 })).delivered).toBe(1); expect(delivered).toBe(1);
    expect((await flaky.host.drain({ at: 2_000 })).delivered).toBe(0); // no redelivery
  });
  test("cursor pages due entries deterministically without revisiting", async () => {
    const { host, sent } = outbox();
    for (const n of [1, 2, 3]) await host.enqueue({ ...msg, eventId: `ev${n}` }, n);
    const page1 = await host.drain({ at: 10, limit: 2 });
    expect(page1.delivered).toBe(2); expect(page1.nextCursor).toBeTruthy();
    expect(decodeCursor(page1.nextCursor!)[2]).toContain("ev2");
    const page2 = await host.drain({ at: 10, limit: 2, cursor: page1.nextCursor });
    expect(page2.delivered).toBe(1); expect(page2.nextCursor).toBeNull();
    expect(sent.length).toBe(3);
    expect(decodeCursor(encodeCursor([1, 2, "k"]))).toEqual([1, 2, "k"]);
    await expect(host.drain({ cursor: "nope" })).rejects.toThrow();
  });
  test("reorg: pending corrected before delivery, delivered gets one correction, rerun no-op", async () => {
    const { store, host, sent } = outbox();
    await host.enqueue({ ...msg, blockHash: H }, 0);
    await host.enqueue({ ...msg, userId: "u2", blockHash: H }, 0);
    await host.drain({ at: 0, limit: 1 }); // u1 delivered, u2 still pending
    const r = await host.correctForReorg({ eventId: "ev1", removedBlockHash: H, at: 10 });
    expect(r.corrected).toBe(2); expect(r.correctionsEnqueued).toBe(1);
    const again = await host.correctForReorg({ eventId: "ev1", removedBlockHash: H, at: 11 });
    expect(again.corrected).toBe(0); expect(again.correctionsEnqueued).toBe(0);
    expect((await host.drain({ at: 20 })).delivered).toBe(1); // only the correction notice
    expect(sent.map((s: any) => s.e.eventId)).toEqual(["ev1", `ev1:correction:${H}`]);
    expect(sent[1].e.payload.correctsEventId).toBe("ev1");
    expect(store.size).toBe(3);
    // A different fork's block hash does not correct this entry.
    await host.enqueue({ ...msg, eventId: "ev9", blockHash: H }, 0);
    const other = await host.correctForReorg({ eventId: "ev9", removedBlockHash: "0x" + "f".repeat(64), at: 10 });
    expect(other.corrected).toBe(0); expect(other.skipped).toBe(1);
  });
});

function tokenHost(opts: any = {}) {
  const grants = new InMemoryTokenGrantStore();
  let clock = opts.at ?? 10_000;
  const host = createTokenHost({
    enabled: opts.enabled ?? true, grants, now: () => clock,
    official: async () => opts.official ?? officialRow,
    utility: async () => opts.utility ?? activeUtility(),
    checkEligibility: opts.checkEligibility ?? (async () => "eligible"),
    countUsage: opts.countUsage, paused: opts.paused,
    persistTransition: opts.persistTransition,
  });
  return { host, grants, setClock: (t: number) => { clock = t; } };
}

describe("token host canonical view (default OFF/pending)", () => {
  test("defaults: pending, no contract/minimum, grants not allowed", async () => {
    const view = unifyRegistries(null, null);
    expect(view.mode).toBe("pending"); expect(view.enabled).toBe(false);
    expect(view.contract).toBeNull(); expect(view.minimum).toBeNull(); expect(view.thresholdRaw).toBeNull();
    expect(view.grantsAllowed).toBe(false); expect(view.consistent).toBe(true);
    expect(view.official).toEqual(OFFICIAL_TOKEN_DEFAULT);
    expect(view.utility).toEqual(PENDING_REGISTRY);
    const bare = createTokenHost({});
    expect(bare.enabled).toBe(false);
    expect((await bare.canonical()).mode).toBe("pending");
    expect(await bare.issueGrant({ userId: "u1", wallet: B, feature: "advanced-alerts" }))
      .toMatchObject({ allowed: false, reason: "disabled" });
  });
  test("active DB rows unify; grants only when switch on", async () => {
    const on = unifyRegistries(officialRow, activeUtility(), { enabled: true });
    expect(on.mode).toBe("active"); expect(on.consistent).toBe(true); expect(on.grantsAllowed).toBe(true);
    expect(on.contract).toBe(A); expect(on.minimum).toBe("10.5");
    expect(on.thresholdRaw).toBe((105n * 10n ** 17n).toString());
    expect(on.features).toContain("bulk-export");
    const off = unifyRegistries(officialRow, activeUtility());
    expect(off.mode).toBe("active"); expect(off.grantsAllowed).toBe(false);
  });
  test("conflicts fail closed: contract, threshold, one-sided active, suspended", () => {
    for (const [official, utility, code] of [
      [{ ...officialRow, contract: C }, activeUtility(), "contract-mismatch"],
      [{ ...officialRow, threshold_raw: "1" }, activeUtility(), "threshold-mismatch"],
      [null, activeUtility(), "active-mismatch"],
      [{ ...officialRow, state: "suspended" }, activeUtility(), "suspended-mismatch"],
    ] as const) {
      const v = unifyRegistries(official as any, utility, { enabled: true });
      expect(v.conflicts).toContain(code);
      expect(v.grantsAllowed).toBe(false);
      expect(v.contract).toBeNull(); expect(v.minimum).toBeNull();
    }
    expect(unifyRegistries({ ...officialRow, state: "suspended" }, activeUtility()).mode).toBe("suspended");
    // Review staging with official still unlaunched is consistent, grants nothing.
    const review = transition(PENDING_REGISTRY, "review", { isAuthorizedAdmin: true, expectedRevision: 0, indexedEvidence: candidate, reviewedPolicy: policy });
    const v = unifyRegistries(null, review, { enabled: true });
    expect(v.mode).toBe("review"); expect(v.consistent).toBe(true); expect(v.grantsAllowed).toBe(false);
  });
});

describe("token host grants enforcement", () => {
  test("issue only on eligible verdict; wallet one account, account one wallet", async () => {
    const { host } = tokenHost();
    const g = await host.issueGrant({ userId: "u1", wallet: B.toUpperCase().replace("0X", "0x"), feature: "advanced-alerts" });
    expect(g.allowed).toBe(true);
    if (g.allowed) { expect(g.grant.wallet).toBe(B); expect(g.grant.expiresAt - g.grant.checkedAt).toBe(300_000); }
    expect(await host.issueGrant({ userId: "u2", wallet: B, feature: "advanced-alerts" }))
      .toMatchObject({ allowed: false, reason: "wallet-in-use" });
    expect(await host.issueGrant({ userId: "u1", wallet: C, feature: "advanced-alerts" }))
      .toMatchObject({ allowed: false, reason: "account-has-wallet" });
    expect((await host.issueGrant({ userId: "u1", wallet: B, feature: "advanced-alerts" })).allowed).toBe(true); // refresh same pair
    const below = tokenHost({ checkEligibility: async () => "below" });
    expect(await below.host.issueGrant({ userId: "u1", wallet: B, feature: "advanced-alerts" }))
      .toMatchObject({ allowed: false, reason: "ineligible" });
    expect(await host.issueGrant({ userId: "u3", wallet: C, feature: "scanner" }))
      .toMatchObject({ allowed: false, reason: "outside-policy" });
  });
  test("expiry, revision bump and pause revoke on recheck", async () => {
    const { host, setClock } = tokenHost();
    await host.issueGrant({ userId: "u1", wallet: B, feature: "advanced-alerts" });
    expect((await host.checkGrant({ userId: "u1", wallet: B })).allowed).toBe(true);
    expect(await host.checkGrant({ userId: "u1", wallet: C })).toMatchObject({ allowed: false, reason: "wallet-mismatch" });
    setClock(10_000 + 300_000);
    expect(await host.checkGrant({ userId: "u1", wallet: B })).toMatchObject({ allowed: false, reason: "expired-or-revision" });

    const bumped = tokenHost({ utility: { ...activeUtility(), revision: 99 } });
    // approval no longer matches revision 99, so the view itself fails closed
    expect((await bumped.host.canonical()).grantsAllowed).toBe(false);

    const paused = tokenHost({ paused: true });
    expect(await paused.host.issueGrant({ userId: "u1", wallet: B, feature: "advanced-alerts" }))
      .toMatchObject({ allowed: false, reason: "paused" });
  });
  test("quota is server-side: usage adapter decides, unknown usage denies", async () => {
    let used = 4;
    const { host } = tokenHost({ countUsage: async () => used });
    await host.issueGrant({ userId: "u1", wallet: B, feature: "advanced-alerts" });
    expect((await host.authorizeQuota({ userId: "u1", wallet: B, kind: "extraLists" })).allowed).toBe(true);
    used = 5;
    expect(await host.authorizeQuota({ userId: "u1", wallet: B, kind: "extraLists" }))
      .toMatchObject({ allowed: false, reason: "quota-exceeded" });
    const noCounter = tokenHost();
    await noCounter.host.issueGrant({ userId: "u1", wallet: B, feature: "advanced-alerts" });
    expect(await noCounter.host.authorizeQuota({ userId: "u1", wallet: B, kind: "extraLists" }))
      .toMatchObject({ allowed: false, reason: "usage-unknown" });
  });
  test("CSV grant-gated, 90-day window, formula injection neutralized", async () => {
    const at = 200 * 86_400_000;
    const { host } = tokenHost({ at });
    const rows = [
      { at: at - 91 * 86_400_000, values: { name: "old", note: "x" } },
      { at: at - 1_000, values: { name: "=HYPERLINK(1)", note: 'a,"b"' } },
    ];
    expect(await host.exportHistoryCsv({ userId: "u1", wallet: B, columns: ["name", "note"], rows }))
      .toMatchObject({ allowed: false, csv: null });
    await host.issueGrant({ userId: "u1", wallet: B, feature: "bulk-export" });
    const out = await host.exportHistoryCsv({ userId: "u1", wallet: B, columns: ["name", "note"], rows });
    expect(out.allowed).toBe(true); expect(out.rows).toBe(1);
    expect(out.csv).toContain("'=HYPERLINK(1)"); expect(out.csv).toContain('"a,""b"""');
    expect(out.csv).not.toContain("old");
    expect(buildCsv(["a"], [{ a: "@SUM(1)" }])).toContain("'@SUM(1)");
  });
});

describe("admin transition guard wrapping transition()", () => {
  const now = 50_000;
  const reviewCtx = (over: any = {}) => ({
    isAuthorizedAdmin: true, actorId: "admin1", expectedRevision: 0,
    indexedEvidence: candidate, reviewedPolicy: policy, freshAdminConfirmation: true,
    confirmedAt: now, now,
    confirmedDescriptor: descriptor({ ...PENDING_REGISTRY, candidate, policy }), ...over,
  });
  test("review and approve need authorized actor, expected revision, fresh confirmation, exact descriptor", () => {
    expect(() => guardedTransition(PENDING_REGISTRY, "review", reviewCtx({ isAuthorizedAdmin: false }))).toThrow();
    expect(() => guardedTransition(PENDING_REGISTRY, "review", reviewCtx({ actorId: "" }))).toThrow();
    expect(() => guardedTransition(PENDING_REGISTRY, "review", reviewCtx({ expectedRevision: 1 }))).toThrow();
    expect(() => guardedTransition(PENDING_REGISTRY, "review", reviewCtx({ confirmedAt: now - 300_001 }))).toThrow();
    expect(() => guardedTransition(PENDING_REGISTRY, "review", reviewCtx({ freshAdminConfirmation: false }))).toThrow();
    expect(() => guardedTransition(PENDING_REGISTRY, "review", reviewCtx({ confirmedDescriptor: "x" }))).toThrow();
    const { registry: review, audit } = guardedTransition(PENDING_REGISTRY, "review", reviewCtx());
    expect(review.mode).toBe("review"); expect(audit).toMatchObject({ actorId: "admin1", priorRevision: 0, newRevision: 1 });
    const approveCtx = {
      isAuthorizedAdmin: true, actorId: "admin1", expectedRevision: 1, indexedEvidence: candidate,
      freshAdminConfirmation: true, confirmedAt: now, now, confirmedDescriptor: descriptor(review),
    };
    expect(() => guardedTransition(review, "approve", { ...approveCtx, confirmedDescriptor: descriptor(PENDING_REGISTRY as any) })).toThrow();
    const { registry: active } = guardedTransition(review, "approve", approveCtx);
    expect(active.mode).toBe("active");
    // Approved in staging still grants nothing while the master switch is OFF.
    expect(unifyRegistries(officialRow, active).grantsAllowed).toBe(false);
  });
  test("suspend kill switch needs no descriptor; suspended official blocks review", () => {
    const { registry } = guardedTransition(activeUtility(), "suspend", {
      isAuthorizedAdmin: true, actorId: "admin1", expectedRevision: 2, now,
    });
    expect(registry.mode).toBe("suspended");
    expect(() => guardedTransition(PENDING_REGISTRY, "review",
      reviewCtx({ official: { ...officialRow, state: "suspended" } }))).toThrow();
  });
  test("host persists via CAS; lost CAS is a conflict, not an overwrite", async () => {
    const ok = tokenHost({
      official: null, utility: PENDING_REGISTRY, at: now, persistTransition: async () => true,
    });
    const done = await ok.host.adminTransition("review", reviewCtx());
    expect(done.registry.mode).toBe("review"); expect(done.view.mode).toBe("review");
    expect(done.view.grantsAllowed).toBe(false);
    const lost = tokenHost({
      official: null, utility: PENDING_REGISTRY, at: now, persistTransition: async () => false,
    });
    await expect(lost.host.adminTransition("review", reviewCtx())).rejects.toThrow("revision conflict");
  });
});
