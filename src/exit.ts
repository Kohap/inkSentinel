// Size relative to reported liquidity. No sale, price impact or output is simulated.
export type ExitInput = {
  liquidity: number | null;
  effectiveFeeBps: number | null;
  evolve: boolean;
  gatedBuy: boolean;
  velocityFee: boolean;
  marketCount: number;
  liquidityUnstable?: boolean;
};

export function estimateExit(launch: ExitInput, position: number) {
  const { liquidity, effectiveFeeBps } = launch;
  const feeBps = effectiveFeeBps != null && Number.isInteger(effectiveFeeBps)
    && effectiveFeeBps >= 0 && effectiveFeeBps <= 900 ? effectiveFeeBps : null;
  const notes: string[] = [launch.liquidityUnstable
    ? "This comparison uses last stable depth; the reported figure is unstable/unverified. It cannot predict proceeds or confirm a sale."
    : "This comparison uses reported depth. It cannot predict proceeds or confirm a sale."];
  if (feeBps == null) notes.push("Reported hook tax / Evolve fee unavailable — trade cost unknown.");
  if (launch.evolve) notes.push("Evolve fees can change.");
  if (launch.gatedBuy) notes.push("Buy restrictions are reported. Sell eligibility is unverified.");
  if (launch.velocityFee) notes.push("An additional velocity fee may apply.");
  if (launch.marketCount > 1) notes.push("Aggregate depth may span multiple markets.");
  const valid = liquidity != null && Number.isFinite(liquidity) && liquidity > 0
    && Number.isFinite(position) && position > 0;
  const ratio = valid ? position / liquidity : null;
  return {
    position, feeBps, notes, netProceeds: null,
    share: ratio != null && Number.isFinite(ratio * 100) ? ratio : null,
    status: liquidity === 0 ? "zero" : valid ? "comparison" : "unavailable",
  };
}
