// Frontend fixes for the token prelaunch (2026-12-27): countdown unit
// layout, single desktop token entry, distinct footer anchors,
// backend-driven sheet, no per-second rerender while pending, valid
// facts markup, copy-failure feedback. Pending/off throughout.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const page = read("src/tokenPage.tsx");
const pageCss = read("src/tokenPage.css");
const status = read("src/tokenStatus.tsx");
const shell = read("src/InkShell.tsx");
const shellCss = read("src/InkShell.css");
const sync = read("src/launchSync.ts");

describe("token frontend fixes", () => {
  test("countdown label sits under its numeral, fits 320px", () => {
    expect(page).toContain('className="tp-count-col"');
    expect(pageCss).toContain(".tp-count-col{display:flex;flex-direction:column}");
    expect(pageCss).toContain("clamp(30px,9.5vw,44px)");
  });

  test("one token entry per viewport: nav on desktop, pill on phones", () => {
    expect(shell).toContain("launchDisplay.headerLabel");
    expect(shellCss).toContain("@media(min-width:64.0625em){");
    expect(shellCss).toContain(".tk-header{display:none}");
    // Pill label is never hidden at phone widths.
    expect(shellCss).not.toMatch(/@media\(max-width:(790|640|430)px\)\{[^}]*tk-token-label/);
  });

  test("countdown heading names InkSentinel, never reads as HKT/Hookit", () => {
    const launch = read("shared/tokenLaunch.ts");
    expect(launch).toContain('"InkSentinel token launch"');
    expect(launch).not.toContain('headline: "Token launch on Ink"');
  });

  test("header pill label is state-driven, visible in the mobile menu", () => {
    expect(page).not.toContain("tp-soon");
    expect(page).not.toContain(">Coming soon<");
    expect(pageCss).not.toContain(".tp-soon");
    // Pill label derives from launch state; loading shows Coming
    // soon instead of flashing Unavailable on first paint.
    expect(shell).toContain('launchStatus === "loading" ? "Loading"');
    expect(shell).toContain("launchDisplay.headerLabel");
    // Phones: the normal mobile menu shows Token / Coming soon
    // (owner screenshot 2026-12-28: it was missing from the menu).
    expect(shellCss).toContain(".is-header nav a.is-token-link{display:inline-flex}");
    expect(shellCss).toContain(".is-header nav a.is-token-link .is-soon{display:inline-flex}");
    expect(shellCss).not.toContain(".is-header nav a.is-token-link{display:none}");
  });

  test("footer utility and tokenomics go to distinct sections", () => {
    expect(status).toContain('onSeeUtility("token-utility")');
    expect(status).toContain('onSeeUtility("tokenomics")');
    expect(page).toContain('id="token-utility"');
    expect(page).toContain('id="tokenomics"');
    expect(shell).toContain("goTokenSection");
    expect(shell).toContain("getElementById(section)");
  });

  test("sheet and header read the same backend config as footer/page", () => {
    const sheet = status.slice(status.indexOf("function TokenSheet"));
    expect(sheet).toContain("useLaunchSync()");
    expect(sheet).toContain("<h2 id={titleId}>{tokenDisplayLabel(config)}</h2>");
    expect(sheet).not.toContain("Token status: pending");
    // Live actions only behind the verified guard; pending = disabled.
    expect(sheet).toContain("display.gates.copy");
    expect(status).toContain('Scan {config.identity?.name ?? "token"}');
    expect(status).toContain("Awaiting first scanner snapshot");
    expect(status).not.toContain("TOKEN_LAUNCH");
    expect(status).toContain("Checking token status.");
  });

  test("no per-second rerender or pull spam while pending", () => {
    expect(sync).toContain('sync.config.state === "scheduled"');
    expect(sync).toContain("age < 10_000");
  });

  test("facts markup valid, disabled actions explained, copy failure shown", () => {
    expect(page).toContain('className="tp-facts-wrap"');
    expect(page).not.toMatch(/<dl[^>]*>[\s\S]*?<p className="tp-facts-note">[\s\S]*?<\/dl>/);
    expect(page).toContain("aria-describedby={noteId}");
    expect(status).toContain("describedBy={noteId}");
    expect(page).toContain("Copy failed. Select the contract above");
    expect(status).toContain("Copy failed. Select the contract above");
  });

  test("hero art cannot wash out copy on phones", () => {
    expect(pageCss).toContain(".tp-hero-art{opacity:.38}");
    expect(pageCss).toContain(".tp-hero-copy{position:relative;z-index:1");
  });
});
