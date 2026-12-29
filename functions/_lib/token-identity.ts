// Server-only token identity. This module is imported only by
// Cloudflare Functions code, never by the client bundle: the name
// and ticker stay off the public website (HTML, JS bundle and API
// responses) until the publishIdentity gate opens on a verified
// record, at which point publicLaunchConfig reveals them.

export const TOKEN_IDENTITY = {
  name: "Spectra", symbol: "ISPEC", displayTicker: "$ISPEC",
  label: "Spectra ($ISPEC)", tagline: "See beyond the surface.",
  chainId: 57073, platform: "Hookit",
} as const;

/** Exact on-chain identity check. Rejects the display ticker as raw
 *  symbol, lookalikes, mixed-script names and any name/symbol drift. */
export function tokenIdentityErrors(
  name: unknown, symbol: unknown,
  listing?: { name?: unknown; symbol?: unknown },
): string[] {
  const errors: string[] = [];
  if (name !== TOKEN_IDENTITY.name) errors.push("name-mismatch");
  if (symbol !== TOKEN_IDENTITY.symbol) errors.push("symbol-mismatch");
  if (listing) {
    if (listing.name !== undefined && listing.name !== TOKEN_IDENTITY.name)
      errors.push("listing-name-mismatch");
    if (listing.symbol !== undefined && listing.symbol !== TOKEN_IDENTITY.symbol)
      errors.push("listing-symbol-mismatch");
  }
  return errors;
}

/** Search normalization for server-side candidate matching: name,
 *  raw symbol and display ticker all find candidates, but a search
 *  hit is never official without contract approval. */
export function isTokenSearchQuery(q: string): boolean {
  return ["spectra", "ispec", "$ispec"].includes(q.trim().toLowerCase());
}
