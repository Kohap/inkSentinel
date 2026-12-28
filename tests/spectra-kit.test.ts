// Spectra ($ISPEC) identity kit: exact name/raw symbol, state copy,
// lookalike rejection, switches stay off.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SCHEDULED_LAUNCH_CONFIG, TOKEN_IDENTITY, deriveLaunchDisplay,
  isSpectraSearchQuery, launchStatusCopy, tokenIdentityErrors,
} from "../shared/tokenLaunch";
const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const NOW = Date.UTC(2026, 11, 28, 20, 0);

describe("spectra identity", () => {
  test("exact identity, raw symbol without dollar sign", () => {
    expect(TOKEN_IDENTITY).toMatchObject({ name: "Spectra", symbol: "ISPEC",
      displayTicker: "$ISPEC", chainId: 57073, platform: "Hookit" });
    expect(tokenIdentityErrors("Spectra", "ISPEC")).toEqual([]);
    expect(tokenIdentityErrors("Spectra", "ISPEC",
      { name: "Spectra", symbol: "ISPEC" })).toEqual([]);
  });
  test("lookalikes and drift block activation", () => {
    for (const [n, s] of [["Spectra", "$ISPEC"], ["Spectra", "SPCT"],
      ["Spectra", "SPECTRA"], ["Spectra", "ispec"], ["spectra", "ISPEC"],
      ["Spеctra", "ISPEC"], ["Spectra", "ISPEС"]])
      expect(tokenIdentityErrors(n, s).length).toBeGreaterThan(0);
    expect(tokenIdentityErrors("Spectra", "ISPEC", { symbol: "$ISPEC" }))
      .toContain("listing-symbol-mismatch");
  });
  test("search aliases find candidates, never official by name", () => {
    for (const q of ["Spectra", "ISPEC", "$ISPEC", " $ispec "])
      expect(isSpectraSearchQuery(q)).toBe(true);
    expect(isSpectraSearchQuery("SPCT")).toBe(false);
  });
  test("scheduled state: Spectra label, countdown, switches off", () => {
    const d = deriveLaunchDisplay(SCHEDULED_LAUNCH_CONFIG, NOW);
    expect(d.headerLabel).toBe("Spectra · Scheduled");
    expect(d.headline).toBe("Spectra ($ISPEC) launch");
    expect(launchStatusCopy(SCHEDULED_LAUNCH_CONFIG, d))
      .toContain("planned utility token of InkSentinel");
    expect(SCHEDULED_LAUNCH_CONFIG.contract).toBeNull();
    expect(SCHEDULED_LAUNCH_CONFIG.verifiedLive).toBe(false);
    expect(Object.values(SCHEDULED_LAUNCH_CONFIG.gates).every((g) => !g)).toBe(true);
    expect(SCHEDULED_LAUNCH_CONFIG.launchAtUtcMs).toBe(Date.UTC(2026, 11, 29, 19));
  });
  test("zero enters verifying with protective copy", () => {
    const at = SCHEDULED_LAUNCH_CONFIG.launchAtUtcMs!;
    const d = deriveLaunchDisplay(SCHEDULED_LAUNCH_CONFIG, at + 1000);
    expect(d.state).toBe("verifying");
    expect(d.headerLabel).toBe("Spectra · Verifying");
    expect(launchStatusCopy(SCHEDULED_LAUNCH_CONFIG, d))
      .toContain("Ignore addresses in replies or DMs");
    expect(d.actionsEnabled).toBe(false);
  });
  test("surfaces carry Spectra, planned Pro/burn in $ISPEC", () => {
    const page = read("src/tokenPage.tsx"), status = read("src/tokenStatus.tsx");
    for (const src of [page, status]) {
      expect(src).toContain("Spectra ($ISPEC)");
      expect(src).toContain("Scan Spectra");
      expect(src).not.toContain("SPCT");
    }
    expect(page).toContain("Hold ${config.planned.proHold} $ISPEC for InkSentinel Pro");
    expect(page).toContain("Burn ${config.planned.burnPerReport} $ISPEC");
    expect(read("index.html")).toContain("Spectra ($ISPEC)");
  });
});
