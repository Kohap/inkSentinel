// Launch-audit slice B: header/dialog/navigation. Source assertions
// plus a worst-case width model; they do not replace a live browser
// pass with real rectangles at 1363px and 200% zoom.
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

describe("header cannot overlap at 1363 or collapse late", () => {
  test("brand, nav and actions own separate grid columns", () => {
    expect(shellCss).toContain(
      "grid-template-columns:auto minmax(0,1fr) auto",
    );
    // The old absolute-centred nav painted over the actions.
    expect(shellCss).not.toContain("left:50%");
    expect(shellCss).not.toContain("translateX(-50%)");
    expect(shellCss).toContain(".is-header nav a{");
    expect(shellCss).toContain("white-space:nowrap");
  });

  test("shed then collapse breakpoints are em-based (zoom counts)", () => {
    // 93.75em=1500 Coming soon, 87.5em=1400 scanner CTA/badge,
    // 73.75em=1180 tighter gaps, 64em=1024 menu, all at 16px root.
    expect(shellCss).toContain("@media(max-width:93.75em){.is-soon{display:none}}");
    expect(shellCss).toContain("@media(max-width:87.5em){.is-solid{display:none}");
    expect(shellCss).toContain("@media(max-width:73.75em)");
    expect(shellCss).toContain("@media(max-width:64em)");
    const collapse = shellCss.slice(shellCss.indexOf("@media(max-width:64em)"));
    expect(collapse).toContain(".is-menu{display:flex");
    expect(collapse).toContain(".is-header nav{display:none;position:absolute");
    expect(collapse).toContain(".is-header nav[data-open=true]{display:flex");
    // Menu still shows Token with its Coming soon pill.
    expect(collapse).toContain(
      ".is-header nav a.is-token-link .is-soon{display:inline-flex}",
    );
    expect(shell).toContain('matchMedia("(min-width: 64.0625em)")');
  });

  test("worst-case width model fits above the collapse point", () => {
    // Estimates from the CSS: brand mark+word ~171, six nav labels
    // ~346, Coming soon pill ~92, long account label capped at
    // max-w-36 (144) + icon/padding = 192, theme 44, scanner CTA 158.
    const needed = (w: number) => {
      const padding = 2 * (Math.min(40, Math.max(16, 0.022 * w)) + 8);
      const navGap = w <= 1180 ? 12 : w <= 1240 ? 18 : 34;
      const nav = 346 + 5 * navGap + (w > 1500 ? 99 : 0);
      const actions = 192 + 44 + 10 + (w > 1400 ? 168 : 0);
      const columnGaps = 2 * (w <= 1180 ? 16 : 24);
      return padding + 171 + nav + actions + columnGaps;
    };
    // 1025 = first inline-nav width; 1363 = audited collision width.
    for (const w of [1025, 1181, 1241, 1280, 1363, 1366, 1401, 1440, 1501, 1920]) {
      expect(needed(w)).toBeLessThan(w - 64);
    }
    // 200% zoom halves CSS width: 1363->681 and 2048->1024 both land
    // in the menu range; 2560->1280 keeps the inline nav with slack.
    expect(1363 / 2).toBeLessThanOrEqual(1024);
    expect(2048 / 2).toBeLessThanOrEqual(1024);
    expect(needed(1280)).toBeLessThan(1280 - 64);
  });

  test("one token entry per viewport is preserved", () => {
    expect(shellCss).toContain("@media(min-width:64.0625em){");
    expect(shellCss).toContain(".tk-header{display:none}");
    expect(shellCss).toContain(".is-header nav a.is-token-link{display:inline-flex}");
  });
});

describe("token dialog is bounded by the viewport, not the header", () => {
  test("header creates no fixed containing block", () => {
    // backdrop-filter/filter/transform on an ancestor traps fixed
    // descendants: a 760px sheet centred in the 80px header settled
    // at y=-340 in the audit. None may return to the shell.
    expect(shellCss).not.toContain("backdrop-filter:");
    const headerRule = shellCss.match(/\.is-header\{[^}]*\}/)?.[0] ?? "";
    expect(headerRule).not.toContain("filter:");
    expect(headerRule).not.toContain("transform:");
    expect(headerRule).not.toContain("will-change");
    expect(headerRule).not.toContain("contain:");
  });

  test("backdrop covers viewport with safe areas, sheet scrolls inside", () => {
    expect(tokenCss).toContain(".tk-backdrop{position:fixed;inset:0");
    expect(tokenCss).toContain("env(safe-area-inset-top)");
    expect(tokenCss).toContain("env(safe-area-inset-bottom)");
    expect(tokenCss).toContain("max-height:min(760px,100%)");
    expect(tokenCss).toContain("overflow-y:auto");
    expect(tokenCss).toContain("overscroll-behavior:contain");
    // Title and Close stay reachable in short landscape viewports.
    expect(tokenCss).toContain(".tk-sheet-head{position:sticky;top:0");
  });

  test("focus trap, Escape, scroll lock and restore stay in the sheet", () => {
    expect(token).toContain('e.key === "Escape"');
    expect(token).toContain('e.key !== "Tab"');
    expect(token).toContain("closeRef.current?.focus()");
    expect(token).toContain('document.body.style.overflow = "hidden"');
    expect(token).toContain("opener.focus()");
    expect(token).toContain('aria-modal="true"');
  });
});

describe("pagination focuses results and reveals the first row", () => {
  test("only intentional pagination sets the intent", () => {
    expect(app).toContain("const pageIntent = useRef<number | null>(null)");
    expect(app).toContain("pageIntent.current = pageIndex");
    expect(app).toContain("onClick={() => goPage(Math.max(0, route.pageIndex - 1))}");
    expect(app).toContain(
      "onClick={() => goPage(Math.min(totalPages - 1, route.pageIndex + 1))}",
    );
    // Back/Forward/deep links and filter changes clear it: scroll and
    // focus are preserved there, and on drawer close/silent refresh
    // (neither sets the intent, and it is consumed once).
    expect(app).toContain("pageIntent.current = null; // Back/Forward/deep link");
    expect(app).toContain("[route.search, route.band, route.view, route.sort]");
    expect(app).toContain("pageIntent.current = null;\n    const heading");
  });

  test("heading announces the range, first row clears sticky header", () => {
    expect(app).toContain("<h2 ref={resultsHeading} tabIndex={-1}");
    expect(app).toContain("Results ${(route.pageIndex * PAGE_SIZE + 1)");
    expect(app).toContain("heading.focus({ preventScroll: true })");
    expect(app).toContain('heading.parentElement?.querySelector(".pv-line")');
    expect(app).toContain(
      'document.querySelector(".is-header")?.getBoundingClientRect().height',
    );
    expect(app).toContain("target.getBoundingClientRect().top + window.scrollY - headerH - 12");
    // The visible range live region is retained.
    expect(app).toContain('<span aria-live="polite">');
    // Waits for the new page data instead of scrolling stale rows.
    expect(app).toContain("board.isFetching) return");
  });
});

describe("footer socials and nav labels are honest", () => {
  test("Telegram is an inactive label, never a homepage link", () => {
    expect(shell).not.toContain('href="https://inksentinel.xyz"');
    expect(shell).toContain('className="is-social-soon"');
    expect(shell).toContain('aria-label="InkSentinel Telegram coming soon"');
    expect(shellCss).toContain(".is-socials .is-social-soon{");
    // Confirmed destinations stay exact.
    expect(shell).toContain('href="https://x.com/InkSentinel_"');
    // Owner hid the GitHub profile from the site (2026-12-28).
    expect(shell).not.toContain('github.com/Kohap');
    expect(shell).not.toContain('InkSentinel on GitHub');
  });

  test("no stray trailing 0 on Monitor/Alerts nav labels", () => {
    expect(shell).toContain('["monitor", "Monitor"]');
    expect(shell).toContain('["alerts", "Alerts"]');
    // No numeric && badge expression that could render a bare 0.
    expect(shell).not.toMatch(/\{[^}]*&&\s*<small/);
    expect(shell).not.toMatch(/Monitor\s*\{|Alerts\s*\{/);
  });

  test("owner removals are not re-added against the audit text", () => {
    // john removed pause/resume controls and the internal status
    // frontend; the audit asks for both back. Owner instruction wins
    // until he reverses it, so pin the absence and flag the conflict.
    expect(shell).not.toContain("System Status");
    expect(shell).not.toMatch(/Pause motion|Resume motion/);
    expect(app).toContain('status: "overview"');
  });
});
