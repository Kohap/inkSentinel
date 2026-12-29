// Token staging UI lane: pending status only. Source assertions pin
// placement and the fail-closed defaults; they do not replace a live
// browser pass at real widths.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const shell = read("src/InkShell.tsx");
const shellCss = read("src/InkShell.css");
const token = read("src/tokenStatus.tsx");
const tokenCss = read("src/tokenStatus.css");
const app = read("src/App.tsx");
const page = read("src/tokenPage.tsx");

describe("pending launch record fails closed", () => {
  test("no contract, listing, symbol or amount; every switch off", () => {
    expect(token).toContain('state: "pending"');
    expect(token).toContain("contract: null");
    expect(token).toContain("listingUrl: null");
    for (const sw of ["publishIdentity", "openListing", "grantPro", "acceptBurns", "scheduleReviews", "monthlyFallback"]) {
      expect(token).toContain(`${sw}: false`);
    }
    // No demo address, guessed Hookit listing or preview amounts.
    expect(token).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(token).not.toContain("hookit.fun/token");
    expect(token).not.toMatch(/\b(100|120) units\b/);
    expect(token).not.toMatch(/burn 5\b/i);
    expect(token).not.toMatch(/\$[A-Z]{2,}\b/);
    expect(token).not.toContain("Spectra");
  });

  test("checklist pending copy and 0% team planned, never achieved", () => {
    expect(token).toContain(
      "The planned utility token of InkSentinel. The scanner stays free. No official contract has been published. Ignore any contract address in replies or DMs.",
    );
    expect(token).toContain(
      "Contract verification pending. Check back here for the official address.",
    );
    expect(token).toContain("0% team allocation planned");
    expect(token).not.toContain("0% team allocation ·");
    expect(app).toContain("feeDisclosureSummary(launchConfig.feeDisclosure)");
    expect(app).toContain("feeDisclosureSummary(config.feeDisclosure)");
    expect(token).toContain("0% hook tax planned");
    expect(token).not.toContain("zero optional hook tax");
    expect(token).not.toContain("2% hook tax");
  });

  test("Copy CA and Buy on Hookit render disabled in sheet and footer", () => {
    expect(token).toContain('className="tk-btn tk-btn-copy" disabled');
    expect(token).toContain('className="tk-btn tk-btn-buy" disabled');
    expect(token).toContain('<GateActions variant="sheet"');
    expect(token).toContain('<GateActions variant="footer"');
    // Copy/buy links exist only behind the verified-live guard; the
    // pending branch renders disabled buttons and copies nothing.
    expect(token).toContain("g.copy && config.contract");
    expect(token).toContain("if (!display.gates.copy || !config.contract) return;");
  });
});

describe("placement", () => {
  test("header Token sits with account controls, outside the mobile menu", () => {
    const actions = shell.indexOf('className="is-actions"');
    const control = shell.indexOf("<TokenHeaderControl");
    const account = shell.indexOf("{account}");
    const navEnd = shell.indexOf("</nav>");
    expect(actions).toBeGreaterThan(navEnd);
    expect(control).toBeGreaterThan(actions);
    expect(control).toBeLessThan(account);
    expect(token).toContain('aria-label={`${tokenDisplayLabel(config)} on Ink`}');
    expect(token).toContain('className="tk-token-label">Token</span>');
    // Desktop nav is the single token entry (pill hidden >=791px);
    // on phones the pill label stays visible outside the menu.
    expect(shellCss).toContain("@media(min-width:791px){");
    expect(shellCss).toContain(".tk-header{display:none}");
    expect(shellCss).not.toMatch(/@media\(max-width:(790|640|430)px\)\{[^}]*tk-token-label/);
    expect(tokenCss).toContain("min-height:44px");
    // 320px fit: wordmark yields, Token/account/theme/menu remain.
    expect(shellCss).toContain(".is-header .is-brand-word{display:none}");
  });

  test("bottom sheet is an accessible modal with See utility", () => {
    expect(token).toContain('role="dialog"');
    expect(token).toContain('aria-modal="true"');
    expect(token).toContain('aria-haspopup="dialog"');
    expect(token).toContain('e.key === "Escape"');
    expect(token).toContain('e.key !== "Tab"');
    expect(token).toContain("opener.focus()");
    expect(token).toContain("See utility");
    expect(tokenCss).toContain("align-items:flex-end");
    expect(tokenCss).toContain("env(safe-area-inset-bottom)");
    expect(tokenCss).toContain("@media(prefers-reduced-motion:reduce)");
  });

  test("footer group repeats status above existing links, legal retained", () => {
    const group = shell.indexOf("<TokenFooterGroup");
    const links = shell.indexOf('className="is-links"');
    expect(group).toBeGreaterThan(-1);
    expect(group).toBeLessThan(links);
    expect(token).toContain("Ink · 57073");
    expect(token).toContain("Not published yet. No contract address exists to copy.");
    expect(token).toContain('rel="noopener noreferrer"');
    expect(tokenCss).toContain("overflow-wrap:anywhere");
    expect(shell).toContain('{ label: "Privacy policy", to: "privacy" }');
    expect(shell).toContain('{ label: "Terms of use", to: "terms" }');
  });
});

describe("Pro and Advanced copy, scanner preserved", () => {
  test("planned utility copy, proposal amounts not approved", () => {
    for (const src of [token, page]) {
      expect(src).toContain("InkSentinel Pro");
      expect(src).toContain("InkSentinel Advanced Mode");
    }
    expect(token).toContain("no lockup, spending approval or transfer");
    expect(token).toContain("nontransferable, nonexpiring report credit");
    expect(token).toContain("saved report would"); expect(token).toContain("25,000"); expect(token).toContain("not approved or active");
    expect(token).toContain("never change any score");
    expect(app).not.toContain("Possible future Pro");
    expect(app).not.toContain("Possible future API");
  });

  test("scanner nav, CTA and routes are untouched", () => {
    for (const label of ["Overview", "Scanner", "Monitor", "Alerts", "Methodology"]) {
      expect(shell).toContain(`"${label}"`);
    }
    expect(shell).toContain("Open scanner");
    expect(app).toContain('route.page === "token"');
    expect(app).toContain("Use the free scanner");
  });
});
