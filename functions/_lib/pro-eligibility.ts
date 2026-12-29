// Read-only Pro eligibility (utility phase 1). Pure evaluation only:
// no grant, no wallet signature, no transaction. A balance check can
// never enable Pro features or burns by itself; those gates stay in
// the launch record until independently tested.
export const PRO_HOLD_TOKENS = 25_000n;
export const BURN_TOKENS_PER_REPORT = 250n;
const DECIMALS = 18n;
const UNIT = 10n ** DECIMALS;

export function parseWallet(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const wallet = value.trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(wallet) && !/^0x0+$/.test(wallet)
    ? wallet : null;
}

/** Exact token amount string (max 6 dp shown, never rounded up). */
export function formatTokens(baseUnits: bigint): string {
  const whole = baseUnits / UNIT;
  const frac = ((baseUnits % UNIT) / 10n ** 12n).toString()
    .padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export interface ProEligibility {
  balance: string;
  proEligible: boolean;
  burnReady: boolean;
  shortfallForPro: string;
  shortfallForBurn: string;
}

export function evaluateProBalance(balanceBaseUnits: bigint): ProEligibility {
  if (balanceBaseUnits < 0n) throw new Error("Invalid balance");
  const hold = PRO_HOLD_TOKENS * UNIT;
  const burnReadyAt = (PRO_HOLD_TOKENS + BURN_TOKENS_PER_REPORT) * UNIT;
  const short = (target: bigint) =>
    formatTokens(balanceBaseUnits >= target ? 0n : target - balanceBaseUnits);
  return {
    balance: formatTokens(balanceBaseUnits),
    proEligible: balanceBaseUnits >= hold,
    burnReady: balanceBaseUnits >= burnReadyAt,
    shortfallForPro: short(hold),
    shortfallForBurn: short(burnReadyAt),
  };
}
