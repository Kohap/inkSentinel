// Pre-launch token experience: countdown states, backend time sync,
// admin model, and placement/copy pins. Shipped config is SCHEDULED
// (owner-approved Tue 2026-12-29 19:00 UTC) with no contract/listing
// and every financial switch off; PENDING remains the fallback.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PENDING_LAUNCH_CONFIG, SCHEDULED_LAUNCH_CONFIG, calendarLinks,
  countdownParts, deriveLaunchDisplay, estimateServerNow,
  launchConfigErrors, launchDateLabel, serverOffsetMs,
  type LaunchConfig,
} from "../shared/tokenLaunch";
import {
  CURRENT_LAUNCH_RECORD, PENDING_LAUNCH_RECORD, applyLaunchChange,
  emergencyPauseLaunch, publicLaunchConfig, rollbackLaunch,
  type LaunchAdminCtx,
} from "../functions/_lib/token-launch-admin";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const NOW = 1_800_000_000_000;
const cfg = (patch: Partial<LaunchConfig>): LaunchConfig =>
  ({ ...structuredClone(PENDING_LAUNCH_CONFIG), ...patch });
const admin = (revision: number): LaunchAdminCtx => ({
  isAuthorizedAdmin: true, actorId: "owner", expectedRevision: revision,
  reauthenticated: true, now: NOW,
});
// Synthetic fixture only (EIP-55 spec example), never configuration.
const CA = "0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe";

describe("countdown states", () => {
  test("pending: no date, digits hidden, actions off", () => {
    const d = deriveLaunchDisplay(PENDING_LAUNCH_CONFIG, NOW);
    expect(d.state).toBe("pending");
    expect(d.headline).toBe("Launch date to be announced.");
    expect(d.parts).toBeNull();
    expect(d.showCalendar).toBe(false);
    expect(d.actionsEnabled).toBe(false);
    expect(PENDING_LAUNCH_CONFIG.launchAtUtcMs).toBeNull();
    expect(PENDING_LAUNCH_CONFIG.contract).toBeNull();
    expect(PENDING_LAUNCH_CONFIG.listingUrl).toBeNull();
  });

  test("shipped config: scheduled Tue 2026-12-29 19:00 UTC, switches off, no CA", () => {
    const c = SCHEDULED_LAUNCH_CONFIG;
    expect(c.revision).toBe(4);
    expect(c.state).toBe("scheduled");
    expect(c.launchAtUtcMs).toBe(Date.UTC(2026, 11, 29, 19, 0, 0));
    expect(new Date(c.launchAtUtcMs!).toISOString()).toBe("2026-12-29T19:00:00.000Z");
    expect(launchDateLabel(c.launchAtUtcMs!)).toContain("29 December 2026");
    expect(c.countdownVisible).toBe(true);
    expect(c.verifiedLive).toBe(false);
    expect(c.contract).toBeNull();
    expect(c.listingUrl).toBeNull();
    expect(launchConfigErrors(c)).toEqual([]);
    const before = Date.UTC(2026, 11, 27, 18, 0, 0);
    const d = deriveLaunchDisplay(c, before);
    expect(d.state).toBe("scheduled");
    expect(d.parts).toEqual({ days: 2, hours: 1, minutes: 0, seconds: 0, totalSeconds: 176_400 });
    expect(d.showCalendar).toBe(true);
    expect(d.actionsEnabled).toBe(false);
    expect(calendarLinks(c, before)?.ics).toContain("DTSTART:20261229T190000Z");
    // Zero enters verifying, never live; actions stay off.
    const atZero = deriveLaunchDisplay(c, c.launchAtUtcMs!);
    expect(atZero.state).toBe("verifying");
    expect(atZero.actionsEnabled).toBe(false);
    // Public projection of the shipped record is the verified live
    // launch: identity, listing and Pro gates open; burns/fallback off.
    const pub = publicLaunchConfig(CURRENT_LAUNCH_RECORD);
    expect(pub).toMatchObject({
      revision: 7, state: "live", countdownVisible: false,
      verifiedLive: true,
      contract: "0x54Fb94bdbA98c7F0AdC730a4a4330d1B6a1B1E88",
      listingUrl: "https://www.hookit.fun/token/0x54Fb94bdbA98c7F0AdC730a4a4330d1B6a1B1E88",
      identity: { name: "Spectra", symbol: "ISPEC" },
      gates: { publishIdentity: true, openListing: true, grantPro: true,
        acceptBurns: false, monthlyFallback: false },
    });
    expect(launchConfigErrors(pub)).toEqual([]);
    expect(CURRENT_LAUNCH_RECORD.previous?.state).toBe("scheduled");
    expect(CURRENT_LAUNCH_RECORD.audit).toHaveLength(4);
  });

  test("scheduled: parts from approved UTC instant, calendar offered", () => {
    const c = cfg({ state: "scheduled", launchAtUtcMs: NOW + 90_061_000, countdownVisible: true });
    const d = deriveLaunchDisplay(c, NOW);
    expect(d.state).toBe("scheduled");
    expect(d.headline).toBe("InkSentinel token launch");
    expect(d.parts).toEqual({ days: 1, hours: 1, minutes: 1, seconds: 1, totalSeconds: 90_061 });
    expect(calendarLinks(c, NOW)?.google).toContain("calendar.google.com");
    expect(calendarLinks(c, NOW)?.ics).toContain("BEGIN:VEVENT");
  });

  test("expiry goes to verifying, never auto-live; no negative parts", () => {
    const c = cfg({ state: "scheduled", launchAtUtcMs: NOW, countdownVisible: true });
    const d = deriveLaunchDisplay(c, NOW + 60_000);
    expect(d.state).toBe("verifying");
    expect(d.headline).toBe("Launch verification in progress");
    expect(d.actionsEnabled).toBe(false);
    expect(countdownParts(NOW, NOW + 999_000).totalSeconds).toBe(0);
  });

  test("live only with verified identity; unverified live is unavailable", () => {
    const bad = cfg({ state: "live" });
    expect(launchConfigErrors(bad)).toContain("live-without-verification");
    expect(deriveLaunchDisplay(bad, NOW).state).toBe("unavailable");
    const fee = structuredClone(PENDING_LAUNCH_CONFIG.feeDisclosure);
    fee.status = "verified";
    fee.baseFee.creatorDestinationStatus = "verified";
    fee.baseFee.creatorDestination = "FeeEscrow (fixture)";
    fee.temporaryFees = { status: "none-verified", charges: [] };
    fee.verification = { evidenceDigest: "sim-evidence", verifiedAtUtcMs: NOW,
      contract: CA, factory: CA, poolId: "pool-fixture",
      launchTransaction: "0xfixture", mismatchReason: null };
    const good = cfg({
      state: "live", verifiedLive: true, contract: CA,
      listingUrl: `https://www.hookit.fun/token/${CA}`,
      gates: { publishIdentity: true, openListing: true, grantPro: true,
        acceptBurns: false, monthlyFallback: false },
      feeDisclosure: fee,
    });
    const d = deriveLaunchDisplay(good, NOW);
    expect(d.state).toBe("live");
    expect(d.actionsEnabled).toBe(true);
    // Live state alone opens nothing: gates are independent approvals.
    const gatesOff = cfg({ ...good, gates: { publishIdentity: false,
      openListing: false, grantPro: false, acceptBurns: false,
      monthlyFallback: false } });
    expect(deriveLaunchDisplay(gatesOff, NOW).actionsEnabled).toBe(false);
    const lookalike = cfg({ ...good, listingUrl: `https://hookit.fun.evil.example/token/${CA}` });
    expect(deriveLaunchDisplay(lookalike, NOW).actionsEnabled).toBe(false);
  });

  test("delayed and paused show accurate status, actions off", () => {
    const delayed = cfg({ state: "delayed", delayMessage: "Delayed for verification." });
    expect(deriveLaunchDisplay(delayed, NOW)).toMatchObject({
      state: "delayed", headline: "Delayed for verification.", actionsEnabled: false,
    });
    const paused = cfg({ state: "paused", pauseMessage: "Paused by owner." });
    expect(deriveLaunchDisplay(paused, NOW).headline).toBe("Paused by owner.");
    const hidden = cfg({ state: "scheduled", launchAtUtcMs: NOW + 60_000, countdownVisible: false });
    expect(deriveLaunchDisplay(hidden, NOW).parts).toBeNull();
    expect(calendarLinks(PENDING_LAUNCH_CONFIG, NOW)).toBeNull();
  });
});

describe("backend time sync", () => {
  test("offset from round trip corrects a wrong device clock", () => {
    const sample = { serverMs: NOW, sentLocalMs: NOW - 3_600_000, receivedLocalMs: NOW - 3_599_800 };
    expect(serverOffsetMs(sample)).toBe(3_599_900);
    expect(estimateServerNow(sample, NOW - 3_599_000)).toBe(NOW + 900);
  });
  test("stale or absurd samples are not trusted", () => {
    const sample = { serverMs: NOW, sentLocalMs: NOW, receivedLocalMs: NOW + 100 };
    expect(estimateServerNow(sample, NOW + 10 * 60_000)).toBeNull();
    expect(serverOffsetMs({ serverMs: NOW, sentLocalMs: NOW, receivedLocalMs: NOW + 60_000 })).toBeNull();
    expect(estimateServerNow(null, NOW)).toBeNull();
  });
});

describe("admin model", () => {
  test("schedule needs admin, reauth, revision and a future date; audit grows", () => {
    expect(() => applyLaunchChange(PENDING_LAUNCH_RECORD,
      { state: "scheduled", launchAtUtcMs: NOW + 86_400_000, countdownVisible: true },
      { ...admin(3), isAuthorizedAdmin: false })).toThrow();
    expect(() => applyLaunchChange(PENDING_LAUNCH_RECORD,
      { state: "scheduled", launchAtUtcMs: NOW - 1 }, admin(3))).toThrow();
    const next = applyLaunchChange(PENDING_LAUNCH_RECORD,
      { state: "scheduled", launchAtUtcMs: NOW + 86_400_000, countdownVisible: true }, admin(3));
    expect(next.config.revision).toBe(4);
    expect(next.audit).toHaveLength(1);
    expect(next.audit[0]).toMatchObject({ actorId: "owner", from: "pending", to: "scheduled" });
    const rolled = rollbackLaunch(next, admin(4));
    expect(rolled.config.state).toBe("pending");
    expect(rolled.config.launchAtUtcMs).toBeNull();
  });

  test("timestamp never authorizes live; verified evidence required", () => {
    const scheduled = applyLaunchChange(PENDING_LAUNCH_RECORD,
      { state: "scheduled", launchAtUtcMs: NOW + 1_000, countdownVisible: true }, admin(3));
    expect(() => applyLaunchChange(scheduled, { state: "live" }, admin(4))).toThrow();
    expect(() => applyLaunchChange(scheduled,
      { state: "live", contract: CA, listingUrl: `https://www.hookit.fun/token/${CA}` },
      admin(4))).toThrow(); // no evidence digest
    // Evidence digest alone is not enough: live also needs the
    // verified fee-disclosure patch naming this contract.
    expect(() => applyLaunchChange(scheduled, {
      state: "live", contract: CA,
      listingUrl: `https://www.hookit.fun/token/${CA}`,
      verificationEvidenceDigest: "sim-evidence",
    }, admin(4))).toThrow();
    const fee = structuredClone(PENDING_LAUNCH_CONFIG.feeDisclosure);
    fee.status = "verified";
    fee.baseFee.creatorDestinationStatus = "verified";
    fee.baseFee.creatorDestination = "FeeEscrow (fixture)";
    fee.temporaryFees = { status: "none-verified", charges: [] };
    fee.verification = { evidenceDigest: "sim-evidence", verifiedAtUtcMs: NOW,
      contract: CA, factory: CA, poolId: "pool-fixture",
      launchTransaction: "0xfixture", mismatchReason: null };
    const live = applyLaunchChange(scheduled, {
      state: "live", contract: CA,
      listingUrl: `https://www.hookit.fun/token/${CA}`,
      gates: { publishIdentity: true, openListing: true },
      feeDisclosure: fee,
      verificationEvidenceDigest: "sim-evidence",
    }, admin(4));
    expect(live.config.verifiedLive).toBe(true);
    const paused = emergencyPauseLaunch(live,
      { isAuthorizedAdmin: true, actorId: "owner", expectedRevision: 5, now: NOW });
    expect(deriveLaunchDisplay(paused.config, NOW).actionsEnabled).toBe(false);
  });

  test("public projection hides candidate contract/listing pre-live", () => {
    const candidate = applyLaunchChange(PENDING_LAUNCH_RECORD,
      { contract: CA, listingUrl: `https://www.hookit.fun/token/${CA}` }, admin(3));
    const pub = publicLaunchConfig(candidate);
    expect(pub.contract).toBeNull();
    expect(pub.listingUrl).toBeNull();
    expect(publicLaunchConfig(PENDING_LAUNCH_RECORD).state).toBe("pending");
  });
});

describe("placement and copy", () => {
  const shell = read("src/InkShell.tsx");
  const page = read("src/tokenPage.tsx");
  const pageCss = read("src/tokenPage.css");
  const app = read("src/App.tsx");
  const handlers = read("functions/_lib/handlers.ts");

  test("header Token nav label is config-driven; #token route kept", () => {
    expect(shell).toContain('["token", "Token"]');
    expect(shell).toContain("launchDisplay.headerLabel");
    expect(shell).toContain('launchStatus === "loading" ? "Loading"');
    expect(app).toContain('route.page === "token"');
  });

  test("hero, planned facts, utility, transparency per spec", () => {
    expect(page).toContain("Hold for Pro.");
    expect(page).toContain("Burns not open yet.");
    expect(page).toContain("The planned utility token of InkSentinel. The scanner stays free.");
    for (const label of ["Initial supply", "Team allocation", "Developer pre-buy",
      "Additional hook tax", "Network", "Launch platform"]) {
      expect(page).toContain(label);
    }
    expect(page).toContain("Planned configuration, labelled as planned until independently verified at launch.");
    for (const c of ["team allocation", "No paid risk scores",
      "No mandatory staking", "No automatic token spending",
      "Independent creator fee disclosure"]) {
      expect(page).toContain(c);
    }
    expect(page).toContain("never influences a project's risk score");
    // Owner removed tax 2026-12-28: 0% hook tax planned.
    expect(PENDING_LAUNCH_CONFIG.planned.additionalHookTax).toBe("0%");
    expect(SCHEDULED_LAUNCH_CONFIG.planned.additionalHookTax).toBe("0%");
    expect(page).toContain("No additional hook tax is charged");
    expect(page).toContain("checked against the live launch");
    expect(page).not.toContain("zero optional hook tax");
    expect(app).toContain("feeDisclosureSummary(launchConfig.feeDisclosure)");
    expect(app).toContain("feeDisclosureSummary(config.feeDisclosure)");
    expect(page).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(page).not.toContain("hookit.fun/token");
  });

  test("countdown design: tabular mono, digit transition, reduced motion, sr date", () => {
    expect(pageCss).toContain("font-variant-numeric:tabular-nums");
    expect(pageCss).toContain("var(--font-mono)");
    expect(pageCss).toContain("@keyframes tp-digit");
    expect(pageCss).toContain("@media(prefers-reduced-motion:reduce)");
    expect(page).toContain("aria-hidden=\"true\"");
    expect(page).toContain("launchDateLabel");
    for (const w of ["900px", "640px", "380px"]) expect(pageCss).toContain(w);
  });

  test("backend sync action serves scheduled record; admin panel owner-gated", () => {
    expect(handlers).toContain("getTokenLaunch");
    expect(handlers).toContain("publicLaunchConfig(record)");
    expect(handlers).toContain("tokenLaunchAdmin");
    expect(handlers).toContain("parsePersistedLaunchRecord");
    // Reaudit13: admin panel moved to an unimported module so it no
    // longer ships in the token page chunk; still owner-gated there.
    const adminPanel = read("src/launchAdminPanel.tsx");
    expect(adminPanel).toContain("if (!isAdmin) return null;");
    expect(adminPanel).toContain("Emergency pause");
    expect(adminPanel).toContain("Report contract status");
    expect(page).not.toContain("Launch administration");
  });

  test("migration authored pending/off, not run by tests", () => {
    const sql = read("supabase/migrations/202612270011_token_launch.sql");
    expect(sql).toContain("DO NOT RUN");
    expect(sql).toContain("default 'pending'");
    expect(sql).toContain("enable row level security");
  });
});

describe("audit 2026-12-27 frontend fixes", () => {
  test("no trusted server time renders unavailable, never pending or epoch-zero", () => {
    for (const c of [SCHEDULED_LAUNCH_CONFIG, PENDING_LAUNCH_CONFIG]) {
      const d = deriveLaunchDisplay(c, null);
      expect(d.state).toBe("unavailable");
      expect(d.parts).toBeNull();
      expect(d.actionsEnabled).toBe(false);
    }
    expect(deriveLaunchDisplay(SCHEDULED_LAUNCH_CONFIG, Number.NaN).state)
      .toBe("unavailable");
    for (const p of ["src/tokenStatus.tsx", "src/tokenPage.tsx"])
      expect(read(p)).not.toContain("serverNow ?? 0");
  });

  test("monotonic sample survives backward device-clock jump", () => {
    const sample = {
      serverMs: NOW, sentLocalMs: NOW - 100, receivedLocalMs: NOW,
      sentMonoMs: 1_000, receivedMonoMs: 1_100,
    };
    // Wall clock jumped back an hour; monotonic elapsed is 60s.
    expect(estimateServerNow(sample, NOW - 3_600_000, 300_000, 61_100))
      .toBe(NOW + 50 + 60_000);
    // Stale by monotonic age even though wall age looks fresh.
    expect(estimateServerNow(sample, NOW, 300_000, 1_100 + 300_001)).toBeNull();
    // Wall-only sample with negative age is distrusted.
    expect(estimateServerNow(
      { serverMs: NOW, sentLocalMs: NOW, receivedLocalMs: NOW },
      NOW - 1_000)).toBeNull();
  });

  test("theme init is external so production CSP allows it", () => {
    const html = read("index.html");
    expect(html).toContain('<script src="/theme-init.js"></script>');
    expect(html).not.toContain("inksentinel-theme");
    expect(read("public/theme-init.js")).toContain("inksentinel-theme");
    expect(read("public/_headers")).toContain("script-src 'self'");
  });

  test("sheet shows countdown and no raw internal state title", () => {
    const status = read("src/tokenStatus.tsx");
    expect(status).not.toContain("Token status: {display.state}");
    expect(status).toContain("<h2 id={titleId}>{tokenDisplayLabel(config)}</h2>");
    expect(read("src/launchSync.ts")).toContain('sync.config.state === "delayed"');
  });
});
