// Reaudit 14 (2027-01-02) frontend: PrefsForm remount wipe, Privy
// re-sign-in no-op, device-clock freshness bands, mobile nav hash
// changes, /status stale values, Pro balance refresh, logo cache
// eviction of mounted logos, input caps and digits-only thresholds,
// guest watchlist sign-in prompt, plus low-risk lows.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("reaudit14 prefs form", () => {
  test("identity key, clean-only sync, edit-during-save guard kept", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).not.toContain("key={JSON.stringify(d.prefs)}");
    expect(monitor.split('<PrefsForm key="alert-prefs" prefs={d.prefs} />').length - 1).toBe(2);
    expect(monitor).toContain("const dirtyRef = useRef(false);");
    expect(monitor).toContain("if (dirtyRef.current) return; // keep in-flight edits");
    expect(monitor).toContain("dirtyRef.current = false;");
    // Reaudit 13 guard strings survive.
    expect(monitor).toContain("saveSnapshotRef.current = JSON.stringify(formValuesRef.current);");
    expect(monitor).toContain(
      "JSON.stringify(formValuesRef.current) === saveSnapshotRef.current");
  });
});

describe("reaudit14 privy re-sign-in", () => {
  test("exchange when authenticated without a session, no retry loop", () => {
    const privy = read("src/privyBridge.tsx");
    expect(privy).toContain("const signedIn = useSignedIn();");
    expect(privy).toContain("if (signedIn) return;");
    expect(privy).toContain("if (exchanged.current && !open) return;");
    expect(privy).toContain("if (exchanged.current && open && inFlight.current) return;");
    expect(privy).toContain("}, [open, privy.authenticated, signedIn]);");
    // Failure resets the flag; only reopening re-triggers.
    expect(privy).toContain("exchanged.current = false;");
  });
});

describe("reaudit14 server clock", () => {
  test("offset from Date header against request midpoint", async () => {
    const api = await import("../src/api");
    const sent = 1_700_000_000_000;
    const received = sent + 200;
    const header = new Date(sent + 60_100).toUTCString();
    // Date headers carry whole seconds, so +60.1s truncates to
    // +60s; against the +100ms midpoint the offset is 59.9s.
    expect(api.serverClockOffsetMs(header, sent, received)).toBe(59_900);
    expect(api.serverClockOffsetMs(null, sent, received)).toBeNull();
    expect(api.serverClockOffsetMs("not a date", sent, received)).toBeNull();
    expect(typeof api.serverNow()).toBe("number");
  });

  test("ages and bands use serverNow, not the device clock", () => {
    const api = read("src/api.ts");
    expect(api).toContain('res.headers.get("date")');
    expect(api).toContain("export function serverNow(): number {");
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain(
      "const ageSec = Math.floor(serverNow() / 1000) - capturedAt;");
    const app = read("src/App.tsx");
    expect(app).toContain("Math.floor(serverNow() / 1000) - fetchedAt");
    expect(app).toContain("(serverNow() / 1000 - fetchedAt) / 60");
    expect(app.split("Math.floor(serverNow()/1000) - stats.fetchedAt").length - 1).toBe(4);
    expect(app).not.toContain("Math.floor(Date.now()/1000) - stats.fetchedAt");
  });
});

describe("reaudit14 mobile nav", () => {
  test("hashchange closes the header menu", () => {
    const shell = read("src/InkShell.tsx");
    expect(shell).toContain('window.addEventListener("hashchange", onHashChange);');
    expect(shell).toContain("const onHashChange = () => setOpen(false);");
  });
});

describe("reaudit14 status page", () => {
  test("failed poll marks stale, age ticks, sequence guard kept", () => {
    const js = read("public/status.js");
    expect(js.split("if (seq !== loadSeq) return;").length - 1).toBe(2);
    expect(js).toContain("lastFailedAt = Date.now();");
    expect(js).toContain("which may be stale.");
    expect(js).toContain("setInterval(tickAge, 15000);");
    expect(js).toContain('set("state", "Status unavailable");');
    const html = read("public/status.html");
    expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: light)"');
    expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: dark)"');
    expect(html).toContain('id="state" aria-live="polite"');
    expect(html).toContain('id="checked"');
  });

  test("redirect aliases for hash routes", () => {
    const redirects = read("public/_redirects");
    expect(redirects).toContain("/overview /#overview 302");
    expect(redirects).toContain("/landing /#overview 302");
    expect(redirects).toContain("/board /#scanner 302");
    expect(redirects).toContain("/weights /#methodology 302");
  });
});

describe("reaudit14 pro refresh", () => {
  test("wallet and workspace refetch on focus and 60s, checked-at shown", () => {
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage.split("window.setInterval(refresh, 60_000)").length - 1).toBe(2);
    expect(tokenPage.split('window.addEventListener("focus", refresh)').length - 1).toBe(2);
    expect(tokenPage.split("Checked {new Date(checkedAt).toLocaleTimeString()}.").length - 1).toBe(2);
    expect(tokenPage).toContain("if (!signedIn || busy) return;");
    expect(tokenPage).toContain("if (!signedIn || busy || loading) return;");
    // Gates copy unchanged in spirit: Pro live, burns not open.
    expect(tokenPage).toContain("Burns are not open.");
    expect(tokenPage).toContain("Advanced Mode burns are not open.");
  });

  test("workspace error renders once", () => {
    const tokenPage = read("src/tokenPage.tsx");
    const panel = tokenPage.slice(
      tokenPage.indexOf("function ProWorkspacePanel"),
      tokenPage.indexOf("export function TokenTransparency"));
    expect(panel).toContain("{error && data && <p role=\"alert\">{error}</p>}");
    expect(panel).not.toContain("\n      {error && <p role=\"alert\">{error}</p>}");
  });
});

describe("reaudit14 logo cache", () => {
  test("mounted waiters protected, newest-first persist, no waiter leak", () => {
    const logo = read("src/logo.tsx");
    expect(logo).toContain("if (waiters.get(key)?.size) continue;");
    expect(logo).toContain("for (const [address, url] of [...cache].reverse()) {");
    expect(logo).toContain("Object.entries(parsed).reverse()");
    expect(logo).toContain("for (const fn of [...set]) fn();");
    expect(logo).not.toContain("waiters.delete(address);");
    expect(logo).toContain(
      "if (set.size === 0 && waiters.get(key) === set) waiters.delete(key);");
    // Reaudit 13 caps survive.
    expect(logo).toContain("while (cache.size > CACHE_MAX)");
    expect(logo).toContain("while (decoded.size > DECODED_MAX)");
  });
});

describe("reaudit14 input caps and numeric validation", () => {
  test("maxLength matches server limits", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("maxLength={2000}"); // note, server slice(0, 2000)
    expect(app).toContain("maxLength={120}"); // search, server slice(0, 120)
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage.split("maxLength={48}").length - 1).toBe(3); // names
    expect(tokenPage.split("maxLength={42}").length - 1).toBe(3); // wallet + contracts
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("maxLength={120}");
  });

  test("thresholds are digits-only with numeric input mode", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor.split('inputMode="numeric" maxLength={3}').length - 1).toBe(4);
    expect(monitor).toContain("/^\\d+$/.test(scoreMove.trim())");
    expect(monitor).toContain("/^\\d+$/.test(text.trim())");
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage.split('inputMode="numeric" maxLength={3}').length - 1).toBe(3);
    expect(tokenPage).toContain("/^\\d+$/.test(text.trim())");
    // Exponent and hex forms the old Number() parse accepted.
    const digitsOnly = (t: string) => /^\d+$/.test(t.trim());
    expect(digitsOnly("1e1")).toBe(false);
    expect(digitsOnly("0x10")).toBe(false);
    expect(digitsOnly("25")).toBe(true);
    expect(digitsOnly("")).toBe(false);
  });
});

describe("reaudit14 guest watchlist", () => {
  test("sign-in prompt with CTA instead of empty copy", () => {
    const app = read("src/App.tsx");
    expect(app).toContain('"Sign in to see your watchlist."');
    expect(app).toContain(
      'route.view === "watchlist" && !route.search && !hasAccount');
    expect(app).toContain("onClick={openSignIn}");
  });
});

describe("reaudit14 lows", () => {
  test("focus trap, account delete lock, labels, guards", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("textarea:not([disabled])");
    expect(monitor).not.toContain("select:not([disabled]), textarea,");
    expect(monitor).toContain("if (!unixSec || !Number.isFinite(unixSec)) return \"-\";");
    expect(monitor).toContain('"Hookit pool liquidity (all, USD converted)"');
    expect(monitor).toContain("Liquidity (Hookit pool, USD converted)");
    expect(monitor).toContain("[overflow-wrap:anywhere]");

    const account = read("src/account.tsx");
    expect(account).toContain("const deletePendingRef = useRef(false);");
    expect(account).toContain("if (deletePendingRef.current) return;");
    expect(account).toContain("disabled={deleteData.isPending}");
    // Reaudit 13 hashchange string survives.
    expect(account).toContain("setOpen(false); setConfirm(null);");

    const app = read("src/App.tsx");
    expect(app).toContain('if (!Number.isFinite(n)) return "unknown";');
  });
});
