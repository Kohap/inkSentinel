// Token identity kit: exact name/raw symbol stay server-only until
// launch. Public website surfaces (bundle source, HTML, API copy)
// must carry no name or ticker before the publishIdentity gate opens
// on a verified record; then the server reveals identity and every
// surface renders it from config. Switches stay off throughout.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SCHEDULED_LAUNCH_CONFIG, deriveLaunchDisplay, launchConfigErrors,
  launchDateLabel, launchStatusCopy,
} from "../shared/tokenLaunch";
import {
  TOKEN_IDENTITY, isTokenSearchQuery, tokenIdentityErrors,
} from "../functions/_lib/token-identity";
import {
  CURRENT_LAUNCH_RECORD, publicLaunchConfig,
} from "../functions/_lib/token-launch-admin";
const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const NOW = Date.UTC(2026, 11, 28, 20, 0);
const CA = "0x1111111111111111111111111111111111111111";

describe("server-only identity", () => {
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
      ["Sp\u0435ctra", "ISPEC"], ["Spectra", "ISPE\u0421"]])
      expect(tokenIdentityErrors(n, s).length).toBeGreaterThan(0);
    expect(tokenIdentityErrors("Spectra", "ISPEC", { symbol: "$ISPEC" }))
      .toContain("listing-symbol-mismatch");
  });
  test("search aliases find candidates, never official by name", () => {
    for (const q of ["Spectra", "ISPEC", "$ISPEC", " $ispec "])
      expect(isTokenSearchQuery(q)).toBe(true);
    expect(isTokenSearchQuery("SPCT")).toBe(false);
  });
  test("no name or ticker in app surfaces; static pages carry verified identity post-launch", () => {
    for (const p of ["src/App.tsx", "src/tokenPage.tsx", "src/tokenStatus.tsx",
      "src/InkShell.tsx", "shared/tokenLaunch.ts",
      "functions/_lib/handlers.ts", "public/site.webmanifest",
      "public/robots.txt", "public/sitemap.xml"]) {
      const src = read(p);
      expect(src).not.toContain("Spectra");
      expect(src).not.toContain("ISPEC");
      expect(src).not.toContain("See beyond the surface");
    }
    expect(SCHEDULED_LAUNCH_CONFIG.identity).toBeNull();
    // Post-launch shipped record reveals identity via the server only.
    expect(publicLaunchConfig(CURRENT_LAUNCH_RECORD).identity)
      .toEqual({ name: "Spectra", symbol: "ISPEC" });
  });
  test("identity in a pre-launch config is a config error", () => {
    const leaked = { ...structuredClone(SCHEDULED_LAUNCH_CONFIG),
      identity: { name: "Spectra", symbol: "ISPEC" } };
    expect(launchConfigErrors(leaked)).toContain("identity-before-verification");
    expect(deriveLaunchDisplay(leaked, NOW).state).toBe("unavailable");
  });
  test("server reveals identity only on verified publishIdentity record", () => {
    const rec = structuredClone(CURRENT_LAUNCH_RECORD);
    rec.config = { ...rec.config, state: "verifying", verifiedLive: true,
      contract: CA, listingUrl: null,
      gates: { ...rec.config.gates, publishIdentity: true, openListing: false } };
    const pub = publicLaunchConfig(rec);
    expect(pub.identity).toEqual({ name: "Spectra", symbol: "ISPEC" });
    const d = deriveLaunchDisplay(pub, NOW);
    expect(d.headerLabel).toBe("Spectra \u00b7 Verifying");
    expect(launchStatusCopy(pub, d)).toContain("Ignore addresses in replies or DMs");
    // Gate closed again: identity disappears from the projection.
    rec.config.gates.publishIdentity = false;
    expect(publicLaunchConfig(rec).identity).toBeNull();
  });
  test("scheduled state: generic label, countdown, switches off", () => {
    const d = deriveLaunchDisplay(SCHEDULED_LAUNCH_CONFIG, NOW);
    expect(d.headerLabel).toBe("Coming soon");
    expect(d.headline).toBe("InkSentinel token launch");
    const copy = launchStatusCopy(SCHEDULED_LAUNCH_CONFIG, d);
    expect(copy).toContain("planned utility token of InkSentinel");
    expect(copy).toContain("Ignore any contract address in replies or DMs");
    expect(SCHEDULED_LAUNCH_CONFIG.contract).toBeNull();
    expect(SCHEDULED_LAUNCH_CONFIG.verifiedLive).toBe(false);
    expect(Object.values(SCHEDULED_LAUNCH_CONFIG.gates).every((g) => !g)).toBe(true);
    expect(SCHEDULED_LAUNCH_CONFIG.launchAtUtcMs).toBe(Date.UTC(2026, 11, 29, 19));
  });
  test("zero enters verifying with protective copy", () => {
    const at = SCHEDULED_LAUNCH_CONFIG.launchAtUtcMs!;
    const d = deriveLaunchDisplay(SCHEDULED_LAUNCH_CONFIG, at + 1000);
    expect(d.state).toBe("verifying");
    expect(d.headerLabel).toBe("Verifying");
    expect(launchStatusCopy(SCHEDULED_LAUNCH_CONFIG, d))
      .toContain("Ignore addresses in replies or DMs");
    expect(d.actionsEnabled).toBe(false);
  });
  test("launch fixes: grey disabled Buy, WAT date, solid nav, no flash", () => {
    expect(read("src/tokenPage.css")).toContain(".tp-btn-buy:disabled");
    expect(read("src/tokenStatus.css")).toContain(".tk-btn-buy.tk-btn-live");
    expect(launchDateLabel(Date.UTC(2026, 11, 29, 19)))
      .toContain("19:00 UTC");
    expect(launchDateLabel(Date.UTC(2026, 11, 29, 19)))
      .toContain("20:00 WAT");
    expect(read("src/tokenPage.tsx")).toContain('className="tp-count-date"');
    expect(read("src/InkShell.css")).not.toContain("color-mix(in srgb,var(--header-bg) 94%");
    expect(read("src/InkShell.tsx"))
      .toContain('launchStatus === "loading" ? "Loading"');
    expect(read("src/tokenPage.tsx")).toContain("not 30 days of Pro");
    expect(read("src/tokenStatus.tsx")).toContain("not 30 days of Pro");
  });
});
