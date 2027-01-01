// Reaudit 13 (2027-01-01) frontend: navigation overlay leaks,
// account flicker, signedIn reactivity, numeric inputs, dead
// admin panel out of the shipped chunk, logo cache bounds,
// status poll ordering, spectra saved theme, sitemap lastmod,
// edit-during-save, radar preset restore, copy drift.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (p: string) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("reaudit13 navigation overlays", () => {
  test("hashchange closes passport, sign-in, token sheet, account menu", () => {
    const app = read("src/App.tsx");
    const sync = app.slice(app.indexOf('window.addEventListener("hashchange", sync)'));
    expect(app).toContain("setPassport(null);");
    expect(app).toContain("setSignInOpen(false);");
    expect(sync.length).toBeGreaterThan(0);

    const tokenStatus = read("src/tokenStatus.tsx");
    expect(tokenStatus).toContain('window.addEventListener("hashchange", onHashChange)');
    expect(tokenStatus).toContain("const onHashChange = () => setOpen(false);");
    // Scan link closes the sheet even when the hash does not change.
    expect(tokenStatus).toContain('className="tk-btn tk-btn-scan" onClick={onNavigate}');
    expect(tokenStatus).toContain("onNavigate={onClose}");

    const account = read("src/account.tsx");
    expect(account).toContain('window.addEventListener("hashchange", onHashChange)');
    expect(account).toContain("setOpen(false); setConfirm(null);");
  });
});

describe("reaudit13 account state", () => {
  test("hasAccount keeps last-known value keyed by viewerId", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("const lastKnownHasAccount = useRef");
    expect(app).toContain("lastKnownHasAccount.current.viewerId !== viewerId");
    expect(app).toContain("lastKnownHasAccount.current = null;");
    expect(app).toContain("lastKnownHasAccount.current = { viewerId, value: data.hasAccount };");
    // A present payload always wins over the remembered value.
    expect(app).toContain("? data.hasAccount === true");
    expect(app).toContain(": lastKnownHasAccount.current?.value === true;");
  });

  test("checking-account header button cannot open sign-in", () => {
    const account = read("src/account.tsx");
    expect(account).toContain("disabled={!account.error}");
    expect(account).toContain('"Checking account…"');
    expect(account).toContain('account.error ? "Sign in" : "Checking account"');
  });
});

describe("reaudit13 signedIn reactivity", () => {
  test("api exposes an external store notified by setSessionToken", async () => {
    const api = read("src/api.ts");
    expect(api).toContain("useSyncExternalStore(subscribeSession, sessionSnapshot");
    expect(api).toContain("export function useSignedIn(): boolean");
    expect(api).toContain("for (const listener of [...sessionListeners]) listener();");

    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage.split("const signedIn = useSignedIn();").length - 1).toBe(2);
    expect(tokenPage).not.toContain("const signedIn = !!getSessionToken();");

    // Token roundtrip against a mocked sessionStorage.
    const store = new Map<string, string>();
    const g = globalThis as Record<string, unknown>;
    const hadWindow = "window" in g;
    const prevWindow = g.window;
    g.window = {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    };
    try {
      const mod = await import("../src/api");
      expect(mod.getSessionToken()).toBeNull();
      mod.setSessionToken("aaa.bbb.ccc");
      expect(mod.getSessionToken()).toBe("aaa.bbb.ccc");
      mod.setSessionToken(null);
      expect(mod.getSessionToken()).toBeNull();
    } finally {
      if (hadWindow) g.window = prevWindow;
      else delete g.window;
    }
  });
});

describe("reaudit13 numeric inputs", () => {
  test("rule editor uses string state and blocks invalid save", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("const [scoreMoveText, setScoreMoveText]");
    expect(monitor).toContain("const [liquidityText, setLiquidityText]");
    expect(monitor).not.toContain("edit({ scoreMove: Number(e.target.value) || 0");
    expect(monitor).not.toContain("edit({ liquidityDropPct: Number(e.target.value) || 0");
    expect(monitor).toContain(
      '"Index rise must be 0 (off) or a whole number from 3 to 50 points."');
    expect(monitor).toContain(
      '"Liquidity fall must be 0 (off) or a whole number from 5 to 90 percent."');
    expect(monitor).toContain("if (scoreMoveValue === null || liquidityValue === null)");
    // Preset apply keeps the text fields in sync.
    expect(monitor).toContain("setScoreMoveText(String(next.scoreMove));");
    expect(monitor).toContain("setLiquidityText(String(next.liquidityDropPct));");
  });

  test("pro workspace numeric inputs validate before mutate", () => {
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).toContain('const [minRisk, setMinRisk] = useState("60");');
    expect(tokenPage).toContain('const [dropPct, setDropPct] = useState("25");');
    expect(tokenPage).toContain('const [scoreAtLeast, setScoreAtLeast] = useState("60");');
    expect(tokenPage).not.toContain("setMinRisk(Number(e.target.value))");
    expect(tokenPage).not.toContain("setDropPct(Number(e.target.value))");
    expect(tokenPage).not.toContain("setScoreAtLeast(Number(e.target.value))");
    expect(tokenPage).toContain(
      '"Minimum risk must be a whole number from 0 to 100."');
    expect(tokenPage).toContain(
      '"Liquidity drop must be a whole number from 1 to 100 percent."');
    expect(tokenPage).toContain(
      '"Risk floor must be a whole number from 0 to 100."');
    // Backend payload shapes unchanged: numbers under the same keys.
    expect(tokenPage).toContain(
      'kind: "preset.create", name: presetName, signal, minRisk: value');
    expect(tokenPage).toContain(
      'kind: "alert.create", name: alertName, contract: alertContract, dropPct: drop, scoreAtLeast: floor');
  });
});

describe("reaudit13 dead admin panel", () => {
  test("panel lives in an unimported module, out of tokenPage", () => {
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).not.toContain("LaunchAdminPanel");
    expect(tokenPage).not.toContain("Launch administration");
    const panel = read("src/launchAdminPanel.tsx");
    expect(panel).toContain("export function LaunchAdminPanel");
    expect(panel).toContain("Launch administration");
    // Nothing in src imports it, so it stays out of the bundle.
    for (const f of ["src/App.tsx", "src/tokenPage.tsx", "src/tokenStatus.tsx",
      "src/monitor.tsx", "src/account.tsx", "src/main.tsx", "src/InkShell.tsx"]) {
      expect(read(f)).not.toContain("launchAdminPanel");
    }
  });
});

describe("reaudit13 logo cache", () => {
  test("receipt lowercases keys and both stores are capped", () => {
    const logo = read("src/logo.tsx");
    expect(logo).toContain("rawAddress.toLowerCase()");
    expect(logo).toContain("const CACHE_MAX = 300;");
    expect(logo).toContain("const DECODED_MAX = 300;");
    expect(logo).toContain("while (cache.size > CACHE_MAX)");
    expect(logo).toContain("while (decoded.size > DECODED_MAX)");
    expect(logo).not.toContain("cache.set(address, safe)");
    // decoded.add lives only inside the capped addDecoded helper.
    expect(logo.split("decoded.add(url)").length - 1).toBe(1);
    expect(logo).toContain("addDecoded(url); setLoadedUrl(url);");
  });
});

describe("reaudit13 public pages", () => {
  test("status poll sequence guard, spectra theme, sitemap date", () => {
    const statusJs = read("public/status.js");
    expect(statusJs).toContain("var loadSeq = 0;");
    expect(statusJs).toContain("var seq = ++loadSeq;");
    expect(statusJs.split("if (seq !== loadSeq) return;").length - 1).toBe(2);

    const spectra = read("public/spectra.html");
    expect(spectra).toContain('<script src="/theme-init.js"></script>');
    expect(spectra).toContain(':root[data-theme="dark"] body');
    expect(spectra).toContain(":root:not([data-theme]) body");

    const sitemap = read("public/sitemap.xml");
    expect(sitemap.split("<lastmod>2027-01-01</lastmod>").length - 1).toBe(3);
    expect(sitemap).not.toContain("2026-12-31");
  });
});

describe("reaudit13 edit during save", () => {
  test("prefs saved flag, pro input clearing, restore gating", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain("saveSnapshotRef.current = JSON.stringify(formValuesRef.current);");
    expect(monitor).toContain(
      "JSON.stringify(formValuesRef.current) === saveSnapshotRef.current");

    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).toContain(
      "setPresetName((prev) => prev === presetNameAtSave ? \"\" : prev);");
    expect(tokenPage).toContain(
      "setAlertName((prev) => prev === alertNameAtSave ? \"\" : prev);");
    expect(tokenPage).toContain(
      "setListName((prev) => prev === listNameAtSave ? \"\" : prev);");
    expect(tokenPage).toContain("(memberRef.current[op.id] ?? \"\") === memberAtSave");
    expect(tokenPage).toContain(
      'disabled={busy || loading} onClick={() => restore(p)}>Restore</button>');
    expect(tokenPage).toContain("if (busy || loading) return;\n    try { sessionStorage.setItem");
  });
});

describe("reaudit13 radar preset and copy", () => {
  test("minRisk clamps and warnings lands on a visible filter", () => {
    const monitor = read("src/monitor.tsx");
    expect(monitor).toContain(
      "setMinRisk(Math.min(100, Math.max(0, preset.minRisk)));");
    expect(monitor).toContain('warnings: "warning"');
    expect(monitor).toContain(
      '["all", "launch", "warning", "critical", "reduced"].includes(mapped)');
    // The Warning filter button exists in the toolbar.
    expect(monitor).toContain(
      '["all", "launch", "warning", "critical", "reduced"].map((f)');
  });

  test("token sheet copy aligns with token page", () => {
    const tokenStatus = read("src/tokenStatus.tsx");
    expect(tokenStatus).toContain('const proTag = display.gates.pro ? "Live"');
    expect(tokenStatus).not.toContain('const proTag = display.gates.pro ? "Active"');
    expect(tokenStatus).toContain("Adaptive pricing reviews may only reduce the Pro minimum");
    expect(tokenStatus).not.toContain("30-day review");
    const tokenPage = read("src/tokenPage.tsx");
    expect(tokenPage).toContain("Adaptive pricing reviews may only reduce the Pro");
    expect(tokenPage).toContain('const proTag = display.gates.pro ? "Live"');
  });
});
