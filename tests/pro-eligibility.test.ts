import { describe, expect, test } from "bun:test";
import { evaluateProBalance, parseWallet } from "../functions/_lib/pro-eligibility";
const U = 10n ** 18n;
describe("pro eligibility checker", () => {
  test("boundaries exact", () => {
    expect(evaluateProBalance(24_999n * U).proEligible).toBe(false);
    expect(evaluateProBalance(25_000n * U).proEligible).toBe(true);
    expect(evaluateProBalance(25_249n * U).burnReady).toBe(false);
    expect(evaluateProBalance(25_250n * U).burnReady).toBe(true);
    expect(evaluateProBalance(0n).shortfallForPro).toBe("25000");
    expect(evaluateProBalance(25_000n * U).shortfallForBurn).toBe("250");
  });
  test("wallet parse rejects zero/garbage", () => {
    expect(parseWallet("0x" + "0".repeat(40))).toBeNull();
    expect(parseWallet("nope")).toBeNull();
    expect(parseWallet(" 0x54Fb94bdbA98c7F0AdC730a4a4330d1B6a1B1E88 "))
      .toBe("0x54fb94bdba98c7f0adc730a4a4330d1b6a1b1e88");
  });
});
