import { describe, expect, test } from "bun:test";
import { classifySignal, decodeLog, dedupeEvents, eligibility, OFFICIAL_TOKEN_DEFAULT, TOPIC } from "./radar";
const pad = (a: string) => "0x" + a.replace(/^0x/, "").padStart(64, "0");
const log = (over = {}) => ({
  address: "0x8098eD381d8145682618Eb2de779dB0d06d4050a",
  topics: [TOPIC.v3Launch, pad("b"), pad("2478725Cd920133Ab3D52c81C3143a4353877c68"), pad("1111111111111111111111111111111111111111")],
  data: "0x" + "74".padStart(64, "0") + pad("Cc3481b6Dbae518fb710447F8b0c6E67302F3ffF").slice(2) + pad("1").slice(2) + pad("2").slice(2) + pad("0").slice(2),
  blockNumber: "0x3d3c5e", blockHash: pad("aa"), transactionHash: pad("bb"), logIndex: "0x8", ...over,
});
describe("radar", () => {
  test("decodes v3 launch, rejects unknown factory/topic", () => {
    const e = decodeLog(log())!;
    expect(e.launchId).toBe("11"); expect(e.marketCount).toBe(2);
    expect(e.token).toBe("0x2478725cd920133ab3d52c81c3143a4353877c68");
    expect(decodeLog(log({ address: "0x0000000000000000000000000000000000000001" }))).toBeNull();
    expect(decodeLog(log({ topics: [pad("ff")] }))).toBeNull();
  });
  test("dedupe + reorg removal", () => {
    const e = decodeLog(log())!;
    expect(dedupeEvents([e, e])).toHaveLength(1);
    expect(dedupeEvents([e, { ...e, removed: true }])).toHaveLength(0);
  });
  test("severity deterministic, reduced never on collapse", () => {
    expect(classifySignal({ kind: "launch" })).toBe("launch");
    expect(classifySignal({ kind: "liquidity", liquidityDeltaPct: -70 })).toBe("critical");
    expect(classifySignal({ kind: "score", scoreDelta: -15, liquidityDeltaPct: -80 })).toBe("critical");
    expect(classifySignal({ kind: "score", scoreDelta: -15, liquidityDeltaPct: 0 })).toBe("reduced");
  });
  test("token inactive default, RPC failure not zero", () => {
    expect(eligibility(OFFICIAL_TOKEN_DEFAULT, 10n ** 18n)).toBe("token_inactive");
    const active = { ...OFFICIAL_TOKEN_DEFAULT, state: "active" as const, contract: "0x" + "1".repeat(40), thresholdRaw: "100" };
    expect(eligibility(active, null)).toBe("unavailable");
    expect(eligibility(active, 100n)).toBe("eligible");
    expect(eligibility(active, 99n)).toBe("below_threshold");
  });
});
