import { describe, expect, test } from "bun:test";
import { PENDING_REGISTRY, descriptor, eligibility, tokenUtilityEnabled, transition, units } from "../functions/_lib/token-utility";
// Synthetic fixtures only; never configuration.
const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40), C = "0x" + "c".repeat(40);
const H = "0x" + "d".repeat(64), TX = "e".repeat(64);
const candidate = { id: `57073/0x${TX}/3`, height: 100, blockHash: H, token: A, creator: B, factory: C, decimals: 18, confirmed: true, canonical: true, chain: 57073 };
const policy = { token: A, creator: B, factory: C, decimals: 18, minimum: "10.5", features: ["advanced-alerts"] };
const admin = { isAuthorizedAdmin: true, expectedRevision: 0 };
function active() {
  const r = transition(PENDING_REGISTRY, "review", { ...admin, indexedEvidence: candidate, reviewedPolicy: policy });
  return transition(r, "approve", { isAuthorizedAdmin: true, expectedRevision: 1, indexedEvidence: candidate, freshAdminConfirmation: true, confirmedDescriptor: descriptor(r) });
}
const host = (s: any, balance = 11n * 10n ** 18n, enabled = true) => ({
  enabled: () => enabled, registry: async () => s,
  currentAccount: async () => ({ id: "u1", session: "s1", verifiedWallet: B }),
  rpc: { chainId: async () => 57073, confirmedHeight: async () => 120, canonicalHash: async () => H, fresh: async () => true, balanceOf: async () => balance },
});
describe("token utility (pending by default)", () => {
  test("pending grants nothing; kill switch defaults off", async () => {
    expect(PENDING_REGISTRY).toEqual({ chain: 57073, mode: "pending", revision: 0, candidate: null, policy: null, approval: null });
    expect(tokenUtilityEnabled({})).toBe(false);
    expect(tokenUtilityEnabled({ TOKEN_UTILITY_ENABLED: "true" })).toBe(true);
    expect(await eligibility("advanced-alerts", host(PENDING_REGISTRY))).toBe("disabled");
    expect(await eligibility("scanner", host(active()))).toBe("outside-policy");
  });
  test("review cannot grant; approve needs admin, revision, fresh confirmation, exact descriptor", async () => {
    const r = transition(PENDING_REGISTRY, "review", { ...admin, indexedEvidence: candidate, reviewedPolicy: policy });
    expect(await eligibility("advanced-alerts", host(r))).toBe("disabled");
    expect(() => transition(r, "approve", { isAuthorizedAdmin: false, expectedRevision: 1 })).toThrow();
    expect(() => transition(r, "approve", { isAuthorizedAdmin: true, expectedRevision: 0, indexedEvidence: candidate, freshAdminConfirmation: true, confirmedDescriptor: descriptor(r) })).toThrow();
    expect(() => transition(r, "approve", { isAuthorizedAdmin: true, expectedRevision: 1, indexedEvidence: { ...candidate, token: B }, freshAdminConfirmation: true, confirmedDescriptor: descriptor(r) })).toThrow();
  });
  test("eligible at/above, below under, unknown on outage, disabled when switch off or suspended", async () => {
    const s = active();
    expect(await eligibility("advanced-alerts", host(s))).toBe("eligible");
    expect(await eligibility("advanced-alerts", host(s, 10n * 10n ** 18n))).toBe("below");
    expect(await eligibility("advanced-alerts", host(s, 11n * 10n ** 18n, false))).toBe("disabled");
    const down = host(s); down.rpc.balanceOf = async () => { throw new Error("offline"); };
    expect(await eligibility("advanced-alerts", down)).toBe("unknown");
    const susp = transition(s, "suspend", { isAuthorizedAdmin: true, expectedRevision: s.revision });
    expect(await eligibility("advanced-alerts", host(susp))).toBe("disabled");
  });
  test("exact units, ticker never used", () => {
    expect(units("10.5", 18)).toBe(105n * 10n ** 17n);
    expect(() => units("0", 18)).toThrow();
    expect(() => units("1.0000001", 6)).toThrow();
  });
});

import { PRO_BENEFITS, quotaAllows, csvCell, grantValid } from "../functions/_lib/token-utility";
describe("launch-95 pro rehearsal", () => {
  test("benefits defaults, quota race boundary, ineligible denied", () => {
    expect(PRO_BENEFITS.extraLists).toBe(5);
    expect(quotaAllows("extraLists", 4, true)).toBe(true);
    expect(quotaAllows("extraLists", 5, true)).toBe(false);
    expect(quotaAllows("extraLists", 0, false)).toBe(false);
  });
  test("csv formula neutralization", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("plain")).toBe("plain");
  });
  test("grant expiry, pause, revision change revoke", () => {
    const g = { revision: 3, checkedAt: 0, expiresAt: 300000 };
    expect(grantValid(g, 3, 100, false)).toBe(true);
    expect(grantValid(g, 3, 300000, false)).toBe(false);
    expect(grantValid(g, 3, 100, true)).toBe(false);
    expect(grantValid(g, 4, 100, false)).toBe(false);
  });
});
