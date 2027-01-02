// Action client for the domain deployment (Cloudflare Pages).
// Same contract as the Muse Space: POST { action, args } to
// ./actions, where a Pages Function implements every action against
// Supabase. The browser never holds a Supabase key: sign-in returns
// a Supabase Auth access token, kept in sessionStorage and attached
// here to private actions; the Function verifies it server-side.

import { useSyncExternalStore } from "react";

const SESSION_KEY = "inksentinel-session";

export function getSessionToken(): string | null {
  try {
    const token = window.sessionStorage.getItem(SESSION_KEY);
    // Supabase access tokens are JWTs (three base64url segments).
    return token && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
      ? token
      : null;
  } catch {
    return null;
  }
}

// Tiny external store for signed-in state (reaudit 13): panels
// that read getSessionToken() during render never re-rendered when
// sign-in completed elsewhere, so they kept showing the guest
// state until some unrelated update. setSessionToken notifies.
const sessionListeners = new Set<() => void>();
function subscribeSession(onChange: () => void): () => void {
  sessionListeners.add(onChange);
  return () => { sessionListeners.delete(onChange); };
}
function sessionSnapshot(): boolean {
  return getSessionToken() !== null;
}
export function useSignedIn(): boolean {
  return useSyncExternalStore(subscribeSession, sessionSnapshot, () => false);
}

export function setSessionToken(token: string | null): void {
  try {
    if (token) window.sessionStorage.setItem(SESSION_KEY, token);
    else window.sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* private mode: the session simply will not persist */
  }
  for (const listener of [...sessionListeners]) listener();
}

// Server-clock offset (reaudit 14): snapshot ages and the 45/60/90
// freshness bands must not trust a skewed device clock. Every
// actions response carries a Date header; the offset against the
// request midpoint is stored and serverNow() ages against it.
// Before the first response the offset is 0 (device clock).
let serverOffsetMs = 0;
export function serverClockOffsetMs(
  dateHeader: string | null, sentMs: number, receivedMs: number,
): number | null {
  if (!dateHeader) return null;
  const serverMs = Date.parse(dateHeader);
  if (!Number.isFinite(serverMs)) return null;
  return serverMs - (sentMs + receivedMs) / 2;
}
export function serverNow(): number {
  return Date.now() + serverOffsetMs;
}

const SESSION_ACTIONS = new Set([
  "getBoard", "getLaunch", "toggleWatch", "setWatchNote", "getAlerts",
  "setAlertPrefs", "saveAlertRule", "setAlertRulePaused",
  "deleteAlertRule", "testAlertRule", "markAlertsRead", "saveReport",
  "listReports", "getReport", "deleteReport", "getAccount",
  "exportMyData", "deleteMyData", "signOut", "getSentinelPro", "tokenAdminTransition",
  "tokenLaunchAdmin",
  "requestProWalletChallenge", "linkProWallet", "getProWallet", "unlinkProWallet",
  "getProStatus", "getProWorkspace", "mutateProWorkspace",
]);

/** Hard ceiling per action so a hung request can never leave a
 *  button stuck on "Saving…" with the whole menu disabled. */
export const ACTION_TIMEOUT_MS = 15_000;

async function callAction(
  action: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<unknown> {
  const token = SESSION_ACTIONS.has(action) ? getSessionToken() : null;
  let res: Response;
  // Signal combinators are missing on older Safari; without a
  // fallback every action failed as a network error there.
  const controller = new AbortController();
  const timer = window.setTimeout(
    () => controller.abort(new DOMException("timed out", "TimeoutError")),
    ACTION_TIMEOUT_MS);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  let data: { result?: unknown; error?: string } | null;
  const sentMs = Date.now();
  try {
    res = await fetch("./actions", {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action,
        args: token ? { ...args, sessionToken: token } : args,
      }),
    });
    const offset = serverClockOffsetMs(
      res.headers.get("date"), sentMs, Date.now());
    if (offset !== null) serverOffsetMs = offset;
    // The timeout covers the body read too (reaudit 12): clearing
    // the timer when headers arrived let a stalled body hang the
    // action forever, past the ceiling this exists to enforce.
    data = await res.json().catch((err: unknown) => {
      if (err instanceof DOMException
        && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw err;
      }
      return null;
    }) as { result?: unknown; error?: string } | null;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError"
      && !(err as { cause?: unknown }).cause) {
      // Intentional cancellation (unmount/query change) is not a
      // timeout; surface it as-is so callers stay silent.
      throw err;
    }
    if (err instanceof DOMException
      && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new Error("Request timed out. Check before retrying.");
    }
    throw new Error("Network error. Check your connection and try again.");
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!res.ok || !data || typeof data !== "object" || "error" in data) {
    throw new Error(
      data && typeof data.error === "string" && data.error
        ? data.error
        : "Request failed. Try again.",
    );
  }
  return data.result;
}

// The domain build keeps the Space's action names; response shapes
// are implemented by functions/_lib/handlers.ts and covered by the
// package tests. `any` here is deliberate: the contract type lives
// server-side, and the client was written against it in the Space.
type ActionName =
  | "resolveAddress" | "getBoard" | "getLaunch" | "refreshLaunches"
  | "toggleWatch" | "setWatchNote" | "getMonitor" | "getRadar" | "getAlerts"
  | "setAlertPrefs" | "saveAlertRule" | "setAlertRulePaused"
  | "deleteAlertRule" | "testAlertRule" | "markAlertsRead"
  | "getDataHealth" | "getPublicationRevision" | "getCreator" | "reportMarkdown" | "saveReport"
  | "listReports" | "getReport" | "deleteReport"
  | "signOut" | "privyLogin" | "getAccount" | "setAccountsEnabled"
  | "exportMyData" | "deleteMyData" | "getTokenLogos" | "getSentinelPro" | "checkProEligibility" | "tokenAdminTransition" | "getTokenLaunch" | "tokenLaunchAdmin"
  | "requestProWalletChallenge" | "linkProWallet" | "getProWallet" | "unlinkProWallet"
  | "getProStatus" | "getProWorkspace" | "mutateProWorkspace";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ActionClient = Record<ActionName, (args?: Record<string, unknown>, signal?: AbortSignal) => Promise<any>>;
export const api: ActionClient = new Proxy(
  {},
  {
    get: (_target, prop) =>
      typeof prop === "string"
        ? (args: Record<string, unknown> = {}, signal?: AbortSignal) => callAction(prop, args, signal)
        : undefined,
  },
) as ActionClient;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApiResponse<_T, _K> = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApiRequest<_T, _K> = any;

/* ------------------------------------------------ alert intent handoff
 * Radar/detail "Create alert" used to land on a bare #alerts with
 * no launch context, and sign-in lost it entirely. The intended
 * launch (public identity only: chain, contract, event id, ticker,
 * name) is kept in sessionStorage across sign-in and back
 * navigation. Never private notes, never session tokens, never in
 * the URL. Expires after 24h; the alerts page verifies the launch
 * against the current snapshot before prefilling anything and the
 * user still confirms explicitly before a rule is saved. */
export interface AlertIntent {
  chainId: number;
  contract: string;
  eventId?: string;
  ticker?: string;
  name?: string;
  createdAt: number; // unix seconds
}

const ALERT_INTENT_KEY = "inksentinel-alert-intent";
const ALERT_INTENT_TTL_SEC = 24 * 3600;
const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/;

export function serializeAlertIntent(intent: AlertIntent): string {
  // Whitelist fields: anything else on the object (notes, tokens)
  // can never reach storage.
  const clean: AlertIntent = {
    chainId: 57073,
    contract: String(intent.contract ?? "").toLowerCase(),
    createdAt: Math.floor(intent.createdAt),
  };
  if (intent.eventId) clean.eventId = String(intent.eventId).slice(0, 80);
  if (intent.ticker) clean.ticker = String(intent.ticker).slice(0, 32);
  if (intent.name) clean.name = String(intent.name).slice(0, 120);
  return JSON.stringify(clean);
}

export function parseAlertIntent(raw: string | null, nowSec: number): AlertIntent | null {
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  const o = parsed as Record<string, unknown>;
  const contract = String(o.contract ?? "").toLowerCase();
  const createdAt = Number(o.createdAt);
  if (!EVM_ADDRESS_RE.test(contract)) return null;
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null;
  if (nowSec - createdAt > ALERT_INTENT_TTL_SEC || createdAt - nowSec > 3600) return null;
  const intent: AlertIntent = { chainId: 57073, contract, createdAt: Math.floor(createdAt) };
  if (typeof o.eventId === "string" && o.eventId) intent.eventId = o.eventId.slice(0, 80);
  if (typeof o.ticker === "string" && o.ticker) intent.ticker = o.ticker.slice(0, 32);
  if (typeof o.name === "string" && o.name) intent.name = o.name.slice(0, 120);
  return intent;
}

export function saveAlertIntent(intent: Omit<AlertIntent, "chainId" | "createdAt">): void {
  try {
    window.sessionStorage.setItem(ALERT_INTENT_KEY, serializeAlertIntent({
      ...intent, chainId: 57073, createdAt: Math.floor(Date.now() / 1000),
    }));
  } catch { /* private mode: handoff simply will not persist */ }
}

export function readAlertIntent(): AlertIntent | null {
  try {
    return parseAlertIntent(
      window.sessionStorage.getItem(ALERT_INTENT_KEY),
      Math.floor(Date.now() / 1000),
    );
  } catch { return null; }
}

export function clearAlertIntent(): void {
  try { window.sessionStorage.removeItem(ALERT_INTENT_KEY); } catch { /* noop */ }
}
