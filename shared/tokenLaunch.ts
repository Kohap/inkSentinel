// InkSentinel pre-launch token experience: one backend-controlled launch
// configuration drives the header, token page and footer. Pure logic,
// shared by client rendering, server projection and tests.
//
// Fail-closed rules:
// - PENDING is the fallback: no launch date, countdown numbers hidden, no
//   contract, no listing, every financial switch off (token-staging lane).
// - The shipped record is SCHEDULED (owner-approved 2026-12-27): countdown
//   to Tue 2026-12-29 19:00 UTC, still no contract/listing/switches.
// - A timestamp NEVER authorizes anything. Reaching zero only moves the
//   display to VERIFYING. LIVE requires explicit owner approval of a
//   verified contract, network, deployment transaction and Hookit listing
//   (verifiedLive + contract + listingUrl all present and well-formed).
// - Invalid or stale configuration collapses to PENDING, never to live.

export type LaunchState =
  | "pending" | "scheduled" | "verifying" | "live" | "delayed" | "paused";

export interface LaunchConfig {
  revision: number;
  state: LaunchState;
  /** Owner-approved UTC launch instant (epoch ms), or null. Never guessed. */
  launchAtUtcMs: number | null;
  countdownVisible: boolean;
  delayMessage: string | null;
  pauseMessage: string | null;
  /** True only after contract/network/tx/listing verification + approval. */
  verifiedLive: boolean;
  contract: string | null;
  listingUrl: string | null;
  chainId: number;
  /** Planned terms (Token Kit V3 proposal), labelled planned until active. */
  planned: {
    supply: string; teamAllocation: string; developerPreBuy: string;
    additionalHookTax: string; network: string; launchPlatform: string;
    proHold: string; burnPerReport: string; firstReportMinimum: string;
  };
}

export const PENDING_LAUNCH_CONFIG: LaunchConfig = {
  revision: 3,
  state: "pending",
  launchAtUtcMs: null,
  countdownVisible: false,
  delayMessage: null,
  pauseMessage: null,
  verifiedLive: false,
  contract: null,
  listingUrl: null,
  chainId: 57073,
  planned: {
    supply: "1,000,000,000", teamAllocation: "0%", developerPreBuy: "0%",
    additionalHookTax: "0%", network: "Ink", launchPlatform: "Hookit",
    proHold: "25,000", burnPerReport: "250", firstReportMinimum: "25,250",
  },
};

/**
 * Shipped launch record, revision 4. Owner approved scheduling the
 * countdown on 2026-12-27 for Tuesday 2026-12-29 19:00 UTC
 * (20:00 WAT). Scheduling authorizes nothing financial: verifiedLive
 * stays false, contract/listing stay null, Copy CA / Buy stay disabled,
 * and reaching zero only enters VERIFYING (see deriveLaunchDisplay).
 */
export const SCHEDULED_LAUNCH_CONFIG: LaunchConfig = {
  ...structuredClone(PENDING_LAUNCH_CONFIG),
  revision: 4,
  state: "scheduled",
  launchAtUtcMs: 1_798_570_800_000, // 2026-12-29T19:00:00Z
  countdownVisible: true,
};

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Structural validity. Live additionally demands verified identity. */
export function launchConfigErrors(c: LaunchConfig): string[] {
  const errors: string[] = [];
  if (!c || typeof c !== "object") return ["bad-config"];
  if (!Number.isSafeInteger(c.revision) || c.revision < 1) errors.push("bad-revision");
  if (c.chainId !== 57073) errors.push("wrong-chain");
  if (c.launchAtUtcMs !== null &&
      (!Number.isSafeInteger(c.launchAtUtcMs) || c.launchAtUtcMs <= 0))
    errors.push("bad-launch-time");
  if (c.state === "scheduled" && c.launchAtUtcMs === null)
    errors.push("scheduled-without-date");
  if (c.contract !== null && !ADDRESS_RE.test(c.contract))
    errors.push("bad-contract");
  if (c.listingUrl !== null) {
    let ok = false;
    try {
      const u = new URL(c.listingUrl);
      ok = u.protocol === "https:" && u.hostname === "www.hookit.fun" &&
        u.username === "" && u.password === "" && u.port === "" &&
        c.contract !== null && u.pathname === `/token/${c.contract}` &&
        c.listingUrl === `https://www.hookit.fun/token/${c.contract}`;
    } catch { ok = false; }
    if (!ok) errors.push("bad-listing");
  }
  if (c.state === "live" && !(c.verifiedLive && c.contract && c.listingUrl))
    errors.push("live-without-verification");
  if (c.verifiedLive && c.state !== "live" && c.state !== "paused")
    errors.push("verified-but-not-live");
  return errors;
}

export interface CountdownParts {
  days: number; hours: number; minutes: number; seconds: number;
  totalSeconds: number;
}

/** Non-negative parts; expiry clamps to zero, never negative. */
export function countdownParts(launchAtUtcMs: number, nowMs: number): CountdownParts {
  const totalSeconds = Math.max(0, Math.floor((launchAtUtcMs - nowMs) / 1000));
  return {
    days: Math.floor(totalSeconds / 86_400),
    hours: Math.floor((totalSeconds % 86_400) / 3_600),
    minutes: Math.floor((totalSeconds % 3_600) / 60),
    seconds: totalSeconds % 60,
    totalSeconds,
  };
}

export interface LaunchDisplay {
  state: LaunchState;
  headline: string;
  /** Countdown digits only when a confirmed future date is approved. */
  parts: CountdownParts | null;
  showCalendar: boolean;
  /** Actions (Copy CA / Buy) only in verified live state. */
  actionsEnabled: boolean;
}

/**
 * What every placement renders. `serverNowMs` must come from backend
 * synchronization (see estimateServerNow), not the raw device clock.
 */
export function deriveLaunchDisplay(
  config: LaunchConfig, serverNowMs: number | null,
): LaunchDisplay {
  const pending: LaunchDisplay = {
    state: "pending", headline: "Launch date to be announced.",
    parts: null, showCalendar: false, actionsEnabled: false,
  };
  // No trusted backend time (never synced, stale sample, offline):
  // every placement falls back to pending. Substituting epoch zero
  // here once rendered a 20,816-day countdown in the footer.
  if (serverNowMs === null || !Number.isFinite(serverNowMs)) return pending;
  if (launchConfigErrors(config).length > 0) return pending;
  if (config.state === "paused") {
    return {
      state: "paused",
      headline: config.pauseMessage?.trim() ||
        "Token launch paused. The scanner and saved work remain available.",
      parts: null, showCalendar: false, actionsEnabled: false,
    };
  }
  if (config.state === "live") {
    return {
      state: "live", headline: "InkSentinel token is live on Ink.",
      parts: null, showCalendar: false, actionsEnabled: true,
    };
  }
  if (config.state === "delayed") {
    const future = config.launchAtUtcMs !== null &&
      config.launchAtUtcMs > serverNowMs && config.countdownVisible;
    return {
      state: "delayed",
      headline: config.delayMessage?.trim() ||
        "Launch delayed. A new date will be announced here.",
      parts: future ? countdownParts(config.launchAtUtcMs!, serverNowMs) : null,
      showCalendar: future, actionsEnabled: false,
    };
  }
  if (config.state === "scheduled" || config.state === "verifying") {
    if (config.launchAtUtcMs === null) return pending;
    if (serverNowMs >= config.launchAtUtcMs) {
      // Zero never declares live; verification decides.
      return {
        state: "verifying", headline: "Launch verification in progress.",
        parts: null, showCalendar: false, actionsEnabled: false,
      };
    }
    return {
      // Name the token explicitly: a bare "Token launch on Ink" reads
      // as the Hookit/HKT token, which this countdown is not for.
      state: "scheduled", headline: "InkSentinel token launch",
      parts: config.countdownVisible
        ? countdownParts(config.launchAtUtcMs, serverNowMs) : null,
      showCalendar: true, actionsEnabled: false,
    };
  }
  return pending;
}

/* ------------------------------------------------ backend time sync */
export interface TimeSample {
  serverMs: number; sentLocalMs: number; receivedLocalMs: number;
  /** Monotonic (performance.now) stamps, immune to device-clock jumps. */
  sentMonoMs?: number; receivedMonoMs?: number;
}
/** Offset of server clock vs device clock from one round trip (midpoint). */
export function serverOffsetMs(sample: TimeSample): number | null {
  const { serverMs, sentLocalMs, receivedLocalMs } = sample;
  if (![serverMs, sentLocalMs, receivedLocalMs].every(Number.isFinite)) return null;
  if (receivedLocalMs < sentLocalMs || receivedLocalMs - sentLocalMs > 30_000)
    return null;
  return serverMs - (sentLocalMs + receivedLocalMs) / 2;
}
export function estimateServerNow(
  sample: TimeSample | null, localNowMs: number, maxAgeMs = 5 * 60_000,
  monoNowMs?: number,
): number | null {
  if (!sample) return null;
  // Prefer the monotonic clock for age and elapsed time: a backward
  // device-clock jump must not freeze resync or stretch the countdown.
  if (sample.receivedMonoMs !== undefined && monoNowMs !== undefined) {
    const elapsed = monoNowMs - sample.receivedMonoMs;
    if (elapsed < 0 || elapsed > maxAgeMs) return null; // stale
    const rtt = sample.receivedLocalMs - sample.sentLocalMs;
    if (rtt < 0 || rtt > 30_000) return null;
    return sample.serverMs + rtt / 2 + elapsed;
  }
  const age = localNowMs - sample.receivedLocalMs;
  if (age < 0 || age > maxAgeMs) return null; // stale or clock jumped back
  const offset = serverOffsetMs(sample);
  return offset === null ? null : localNowMs + offset;
}

/* ------------------------------------------------------- calendar */
const icsStamp = (ms: number) =>
  new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** Add-to-calendar payloads; only for a confirmed future launch date. */
export function calendarLinks(config: LaunchConfig, serverNowMs: number) {
  const display = deriveLaunchDisplay(config, serverNowMs);
  if (!display.showCalendar || config.launchAtUtcMs === null) return null;
  const start = config.launchAtUtcMs;
  const end = start + 60 * 60_000;
  const title = "InkSentinel token launch on Ink";
  const details =
    "Verify the official contract at inksentinel.xyz before acting. " +
    "Holding or burning never changes any risk score.";
  const google = "https://calendar.google.com/calendar/render?action=TEMPLATE" +
    `&text=${encodeURIComponent(title)}` +
    `&dates=${icsStamp(start)}/${icsStamp(end)}` +
    `&details=${encodeURIComponent(details)}`;
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//InkSentinel//Token Launch//EN",
    "BEGIN:VEVENT", `UID:inksentinel-token-${config.revision}@inksentinel.xyz`,
    `DTSTAMP:${icsStamp(serverNowMs)}`, `DTSTART:${icsStamp(start)}`,
    `DTEND:${icsStamp(end)}`, `SUMMARY:${title}`,
    `DESCRIPTION:${details}`, "URL:https://inksentinel.xyz/#token",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  return { google, ics };
}

/** Accessible static launch date, e.g. for aria-label / no-JS text. */
export function launchDateLabel(launchAtUtcMs: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "full", timeStyle: "short", timeZone: "UTC",
  }).format(new Date(launchAtUtcMs)) + " UTC";
}
