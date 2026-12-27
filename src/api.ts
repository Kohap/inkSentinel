// Action client for the domain deployment (Cloudflare Pages).
// Same contract as the Muse Space: POST { action, args } to
// ./actions, where a Pages Function implements every action against
// Supabase. The browser never holds a Supabase key: sign-in returns
// a Supabase Auth access token, kept in sessionStorage and attached
// here to private actions; the Function verifies it server-side.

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

export function setSessionToken(token: string | null): void {
  try {
    if (token) window.sessionStorage.setItem(SESSION_KEY, token);
    else window.sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* private mode: the session simply will not persist */
  }
}

const SESSION_ACTIONS = new Set([
  "getBoard", "getLaunch", "toggleWatch", "setWatchNote", "getAlerts",
  "setAlertPrefs", "saveAlertRule", "setAlertRulePaused",
  "deleteAlertRule", "testAlertRule", "markAlertsRead", "saveReport",
  "listReports", "getReport", "deleteReport", "getAccount",
  "exportMyData", "deleteMyData", "signOut", "getSentinelPro", "tokenAdminTransition",
]);

/** Hard ceiling per action so a hung request can never leave a
 *  button stuck on "Saving…" with the whole menu disabled. */
export const ACTION_TIMEOUT_MS = 25_000;

async function callAction(
  action: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const token = SESSION_ACTIONS.has(action) ? getSessionToken() : null;
  let res: Response;
  try {
    res = await fetch("./actions", {
      method: "POST",
      signal: AbortSignal.timeout(ACTION_TIMEOUT_MS),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action,
        args: token ? { ...args, sessionToken: token } : args,
      }),
    });
  } catch (err) {
    if (err instanceof DOMException
      && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new Error("Request timed out. Check before retrying.");
    }
    throw new Error("Network error. Check your connection and try again.");
  }
  const data = (await res.json().catch(() => null)) as
    | { result?: unknown; error?: string }
    | null;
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
  | "getDataHealth" | "getCreator" | "reportMarkdown" | "saveReport"
  | "listReports" | "getReport" | "deleteReport"
  | "signOut" | "privyLogin" | "getAccount" | "setAccountsEnabled"
  | "exportMyData" | "deleteMyData" | "getTokenLogos" | "getSentinelPro" | "tokenAdminTransition" | "getTokenLaunch";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ActionClient = Record<ActionName, (args?: Record<string, unknown>) => Promise<any>>;
export const api: ActionClient = new Proxy(
  {},
  {
    get: (_target, prop) =>
      typeof prop === "string"
        ? (args: Record<string, unknown> = {}) => callAction(prop, args)
        : undefined,
  },
) as ActionClient;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApiResponse<_T, _K> = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApiRequest<_T, _K> = any;
