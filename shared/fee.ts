// One fee formatter for every surface. Hookit docs (checked
// 2026-12-28): every Master and graduated Classic swap pays a
// mandatory 1% base fee; Master hook tax is an optional extra on
// top; an Evolve coin's fee replaces hook tax (no other hook tax,
// no dynamic fees); anti-snipe is a temporary buy-only tax that
// decays to zero. The scoring input (effectiveFeeBps) is only the
// extra component, never the whole charge, so surfaces must not
// present it as the total. Totals are shown only when every
// applicable component is known; a missing fee never becomes zero.

export interface FeeInput {
  rail?: string | null;
  evolve?: boolean;
  /** Scoring input: hook tax, or Evolve fee on Evolve coins. */
  effectiveFeeBps: number | null;
  dynamicFees?: boolean;
  antiSnipe?: boolean;
  /** Only set when the caller actually knows the window state. */
  antiSnipeActive?: boolean | null;
  antiSnipeBps?: number | null;
}

export interface FeeBreakdown {
  baseBps: number | null;
  extraBps: number | null;
  extraLabel: string;
  /** Standard swap total; null when any component is unknown or a
   *  temporary/dynamic charge makes a single total misleading. */
  totalBps: number | null;
  text: string;
  shortText: string;
}

export function formatFeeBps(bps: number): string {
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

const KNOWN_BASE_RAILS = new Set(["master", "classic"]);

export function feeBreakdown(input: FeeInput): FeeBreakdown {
  const rail = (input.rail ?? "").trim().toLowerCase();
  const baseBps = KNOWN_BASE_RAILS.has(rail) ? 100 : null;
  const extraBps = input.effectiveFeeBps != null
    && Number.isFinite(input.effectiveFeeBps) && input.effectiveFeeBps >= 0
    ? Math.round(input.effectiveFeeBps) : null;
  const extraLabel = input.evolve ? "Evolve fee"
    : input.dynamicFees ? "Dynamic fee (current)"
    : "Hook tax";
  const temporaryUnknown = input.antiSnipe === true
    && input.antiSnipeActive == null;
  const temporaryActive = input.antiSnipe === true
    && input.antiSnipeActive === true;
  // Dynamic fees move within a range: base + current extra is not
  // a standard total, so no single total is published for them.
  const totalBps = baseBps != null && extraBps != null
    && !temporaryUnknown && !temporaryActive && !input.dynamicFees
    ? baseBps + extraBps : null;

  const parts: string[] = [];
  parts.push(baseBps != null
    ? `${formatFeeBps(baseBps)} Hookit base fee`
    : "Hookit base fee unknown for this rail");
  parts.push(extraBps != null
    ? `${formatFeeBps(extraBps)} ${input.evolve ? extraLabel : extraLabel.toLowerCase()}${input.evolve ? " (changeable, replaces hook tax)" : ""}`
    : `${extraLabel} unknown`);
  if (temporaryActive) {
    parts.push(input.antiSnipeBps != null
        && Number.isFinite(input.antiSnipeBps) && input.antiSnipeBps >= 0
      ? `plus temporary anti-snipe buy tax ${formatFeeBps(input.antiSnipeBps)} decaying to 0%`
      : "plus a temporary anti-snipe buy tax decaying to 0% (amount not reported)");
  } else if (temporaryUnknown) {
    parts.push("anti-snipe is on; whether its temporary buy tax is still active is not reported");
  }
  if (totalBps != null) {
    parts.push(`${formatFeeBps(totalBps)} standard swap fee before gas and price impact`);
  } else if (baseBps != null && extraBps != null) {
    parts.push(input.dynamicFees
      ? "no single total while the dynamic fee can move; gas and price impact are separate"
      : "no single total while the temporary charge is unresolved; gas and price impact are separate");
  } else {
    parts.push("total unknown; gas and price impact are separate");
  }

  const shortText = extraBps == null
    ? `${extraLabel} · unknown`
    : baseBps != null
      ? `${formatFeeBps(baseBps)} base + ${formatFeeBps(extraBps)} ${extraLabel.toLowerCase()}`
      : `${extraLabel} ${formatFeeBps(extraBps)} · base unknown`;
  return {
    baseBps, extraBps, extraLabel, totalBps,
    text: parts.join(" · "), shortText,
  };
}
