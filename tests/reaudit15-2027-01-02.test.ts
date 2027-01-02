// Reaudit 15 (2027-01-02) frontend: SignInFallback modal stack,
// refresh toast pre-refresh staleness, markRead silent failure,
// alert-history subset caveat, watched aside cap, saved-reports
// cap, confirm-delete arming expiry, hard-coded burns copy,
// logo waiter for cached logos, copy-timer cleanup, toast icon,
// radar reduced-motion listener, rename length cap.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("reaudit15 sign-in fallback modal", () => {
  test("joins modal stack, traps Tab, returns focus", () => {
    const app = read("src/App.tsx");
    const fallback = app.slice(
      app.indexOf("function SignInFallback"),
      app.indexOf("export function App()"));
    expect(fallback).toContain('acquireModal("sign-in")');
    expect(fallback).toContain("closeBtn.current?.focus();");
    expect(fallback).toContain('if (!isTopModal("sign-in")) return;');
    expect(fallback).toContain("releaseModal();");
    expect(fallback).toContain(
      "if (opener instanceof HTMLElement) opener.focus();");
    expect(fallback).toContain("<button ref={closeBtn}");
  });
});

describe("reaudit15 refresh toast", () => {
  test("band computed from post-refresh cache stats", () => {
    const app = read("src/App.tsx");
    expect(app).toContain('queryClient.getQueriesData<Board>(');
    expect(app).toContain("onSuccess: (fetchedAt) => {");
    expect(app).toContain("ageSec > STALE_MINUTES * 60");
    expect(app).not.toContain("showToast(stale\n");
    // 45/60/90 bands unchanged.
    expect(app).toContain("const STALE_MINUTES = 45;");
    expect(app).toContain('ageSec > 90 * 60 ? "critical"');
    expect(app).toContain(': ageSec > 60 * 60 ? "stale" : "delayed"');
  });

  test("failure toasts get the warning icon", () => {
    const app = read("src/App.tsx");
    expect(app).toContain(
      "/failed|no matching|could not|did not complete|unavailable/i");
  });
});

describe("reaudit15 alerts honesty", () => {
  test("markRead failure surfaces a toast", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain(
      'onError: () => onToast("Could not mark alerts read. They stay unread."),');
  });

  test("history view carries the subset caveat", () => {
    const monitor = read("src/monitor.tsx");
    const history = monitor.slice(
      monitor.indexOf('{view === "history" && ('),
      monitor.indexOf("<aside"));
    expect(history).toContain("d.totalAlerts > d.alerts.length");
    expect(history).toContain("older matches may not appear here");
    // Activity caveat from earlier reaudits survives.
    expect(monitor).toContain(
      "Showing the newest {d.alerts.length} of {d.totalAlerts.toLocaleString()} grouped alerts in retention.");
  });

  test("watched aside lists every launch in a scroll region", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).not.toContain("d.watched.slice(0, 12)");
    expect(monitor).toContain("{d.watched.map((w) => (");
    expect(monitor).toContain("max-h-[560px] divide-y divide-[var(--border)] overflow-y-auto");
    expect(monitor).not.toContain("Showing 12 of");
  });

  test("saved reports cap is labelled at 50", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("list.length >= 50");
    expect(monitor).toContain("Only the newest 50 saved reports are listed here.");
  });
});

describe("reaudit15 confirm arming expiry", () => {
  test("armed deletes and unlink disarm after 10s", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain(
      "window.setTimeout(() => setConfirmReportDelete(null), 10_000)");
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).toContain(
      "window.setTimeout(() => setConfirmUnlink(false), 10_000)");
    expect(tokenPage).toContain(
      "window.setTimeout(() => setConfirmDelete(null), 10_000)");
  });
});

describe("reaudit15 burns copy follows the gate", () => {
  test("hero, utility, checker, wallet link and workspace", () => {
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).toContain('gates.burns ? "Burns open."');
    expect(tokenPage).toContain('"Monthly report included."');
    expect(tokenPage).toContain("burnsOpen={display.gates.burns}");
    expect(tokenPage.split("burnsOpen={display.gates.burns}").length - 1)
      .toBe(3);
    expect(tokenPage).toContain(
      'burnsOpen ? "Burns are open." : "Burns are not open."');
    expect(tokenPage).toContain('"Advanced Mode burns are open."');
    // Current live copy (burns off) is preserved in the off branch.
    expect(tokenPage).toContain('"Burns are not open."');
    expect(tokenPage).toContain('"Advanced Mode burns are not open."');
    expect(tokenPage).toContain('"Burns not open yet."');
  });

  test("rename enforces the 48 character cap", () => {
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).toContain("if (name.length > 48) {");
    expect(tokenPage).toContain('"Names are limited to 48 characters."');
  });
});

describe("reaudit15 logo waiter and copy timers", () => {
  test("cached logos register a waiter before the cache check", () => {
    const logo = read("src/logo.tsx");
    const effect = logo.slice(logo.indexOf("function useTokenLogo"));
    expect(effect.indexOf("waiters.set(key, set);"))
      .toBeLessThan(effect.indexOf("if (cache.has(key))"));
    expect(logo).toContain("if (waiters.get(key)?.size) continue;");
  });

  test("token sheet and footer clear copy timers", () => {
    const tokenStatus = read("src/tokenStatus.tsx");
    expect(tokenStatus.split(
      "useEffect(() => () => window.clearTimeout(copyTimer.current), []);")
      .length - 1).toBe(2);
    expect(tokenStatus).not.toContain(
      '\n    window.setTimeout(() => setCopyState("idle"), 4000);');
  });
});

describe("reaudit15 radar reduced motion", () => {
  test("follows OS preference changes", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain(
      'window.matchMedia("(prefers-reduced-motion: reduce)")');
    expect(monitor).toContain('mq.addEventListener("change", onChange);');
    expect(monitor).toContain("setReducedMotion(mq.matches);");
  });
});

describe("reaudit15 clean checks stay clean", () => {
  test("no em dashes, github links, or XSS sinks in UI source", () => {
    for (const p of [
      "src/App.tsx", "src/monitor.tsx", "src/tokenPage.tsx",
      "src/tokenStatus.tsx", "src/InkShell.tsx", "src/account.tsx",
      "index.html", "public/spectra.html", "public/status.html",
      "public/status.js",
    ]) {
      const src = read(p);
      expect(src).not.toContain("—");
      expect(src.toLowerCase()).not.toContain("github.com");
      expect(src).not.toContain("dangerouslySetInnerHTML");
      expect(src).not.toContain("innerHTML");
    }
  });

  test("Spectra identity copy unchanged", () => {
    const spectra = read("public/spectra.html");
    expect(spectra).toContain(
      "0x54Fb94bdbA98c7F0AdC730a4a4330d1B6a1B1E88");
    expect(read("index.html")).toContain(
      "0x54Fb94bdbA98c7F0AdC730a4a4330d1B6a1B1E88");
  });
});
