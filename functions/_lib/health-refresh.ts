// Manual-refresh hardening (48h stabilization, 2026-12-31).
//
// Current live behavior (handlers.ts refreshLaunches): any
// unauthenticated caller can trigger a workflow dispatch when the
// snapshot is >=10 min stale, bounded only by an isolate-local
// 10-min cooldown and a 10/min IP rate limit. That made the
// refresh button a public lever on GitHub Actions minutes and on
// the dispatch token. These helpers are the replacement contract
// for the coordinator to wire into handlers.ts:
//   - admin-only (TOKEN_ADMIN_USER_IDS allowlist, unset = nobody)
//   - fresh session (issued within 10 min) + explicit confirmation
//   - one dispatch per cooldown across callers (dedupe/overlap),
//     plus a per-admin rate limit decision
//   - an audit record for every attempt (meta table, no migration)
//   - honest outcomes: unconfigured dispatch is "failed" when
//     stale, never "already-current"
// Token prep (Sir sets env, secret never in chat): see the
// stabilization report. Least privilege = fine-grained PAT scoped
// to the single repo with Actions: write only; GITHUB_REPO is the
// plain "owner/repo" variable. Classic PATs and repo-admin tokens
// must not be used.

export interface AdminGateInput {
  userId: string | null;
  /** Raw TOKEN_ADMIN_USER_IDS env value. */
  adminIdsEnv: string | undefined;
  /** Age of the verified session token in ms; Infinity unknown. */
  sessionAgeMs: number;
  freshAdminConfirmation: unknown;
}

export const ADMIN_FRESH_SESSION_MS = 10 * 60_000;

export function parseAdminIds(env: string | undefined): string[] {
  return String(env ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

export function isAdmin(input: AdminGateInput): boolean {
  return input.userId != null
    && parseAdminIds(input.adminIdsEnv).includes(input.userId);
}

/**
 * Gate for admin diagnostics and manual refresh. Error messages
 * reuse the existing safe prefixes in functions/actions.ts
 * ("Not authorized", "Fresh admin confirmation required",
 * "Sign in to use") so no actions.ts change is needed for errors.
 */
export function requireAdminFresh(input: AdminGateInput): void {
  if (input.userId == null) {
    throw new Error("Sign in to use this administrator action.");
  }
  if (!isAdmin(input)) throw new Error("Not authorized.");
  // A negative age beyond clock skew means the token claims to be
  // issued in the future; that is not a fresh session (reaudit 12).
  if (input.freshAdminConfirmation !== true
      || input.sessionAgeMs < -60_000
      || !(input.sessionAgeMs <= ADMIN_FRESH_SESSION_MS)) {
    throw new Error(
      "Fresh admin confirmation required. Sign in again, then retry within 10 minutes.",
    );
  }
}

export interface ManualRefreshState {
  lastDispatchAtMs: number;
  inFlight: boolean;
  /** Per-admin dispatch timestamps (ms), pruned by the decider. */
  attemptsByAdmin: Map<string, number[]>;
}

export function newManualRefreshState(): ManualRefreshState {
  return { lastDispatchAtMs: 0, inFlight: false, attemptsByAdmin: new Map() };
}

export const MANUAL_REFRESH_COOLDOWN_MS = 10 * 60_000;
export const MANUAL_REFRESH_PER_ADMIN_LIMIT = 3;
export const MANUAL_REFRESH_PER_ADMIN_WINDOW_MS = 60 * 60_000;

export type ManualRefreshDecision =
  | { action: "dispatch" }
  | { action: "queued"; reason: "in-flight" | "cooldown" }
  | { action: "rate-limited"; retryAfterSec: number }
  | { action: "already-current" }
  | { action: "failed"; reason: "dispatch-unconfigured" };

/**
 * Decide a manual refresh attempt. Pure over the passed state and
 * clock so it is unit-testable; the caller owns dispatch I/O and
 * must call recordDispatch/recordAttempt to mutate state.
 * A fresh snapshot (<10 min) is already-current and never
 * dispatches; a stale snapshot with no dispatch env is an honest
 * failure, not already-current (2026-12-30 lesson).
 */
export function decideManualRefresh(args: {
  state: ManualRefreshState;
  adminId: string;
  nowMs: number;
  fetchedAtSec: number;
  dispatchConfigured: boolean;
}): ManualRefreshDecision {
  const { state, adminId, nowMs, fetchedAtSec, dispatchConfigured } = args;
  // A future or non-finite stamp is corrupt evidence, not fresh:
  // it must not wedge manual refresh as already-current forever.
  const stale = !Number.isFinite(fetchedAtSec) || fetchedAtSec <= 0
    || fetchedAtSec * 1000 > nowMs + 5 * 60_000
    || nowMs - fetchedAtSec * 1000 >= MANUAL_REFRESH_COOLDOWN_MS;
  if (!stale) return { action: "already-current" };
  if (!dispatchConfigured) {
    return { action: "failed", reason: "dispatch-unconfigured" };
  }
  const attempts = (state.attemptsByAdmin.get(adminId) ?? [])
    .filter((t) => nowMs - t < MANUAL_REFRESH_PER_ADMIN_WINDOW_MS);
  state.attemptsByAdmin.set(adminId, attempts);
  if (attempts.length >= MANUAL_REFRESH_PER_ADMIN_LIMIT) {
    const oldest = Math.min(...attempts);
    return {
      action: "rate-limited",
      retryAfterSec: Math.max(1, Math.ceil(
        (oldest + MANUAL_REFRESH_PER_ADMIN_WINDOW_MS - nowMs) / 1000,
      )),
    };
  }
  if (state.inFlight) return { action: "queued", reason: "in-flight" };
  if (nowMs - state.lastDispatchAtMs < MANUAL_REFRESH_COOLDOWN_MS) {
    return { action: "queued", reason: "cooldown" };
  }
  return { action: "dispatch" };
}

export function recordManualAttempt(
  state: ManualRefreshState, adminId: string, nowMs: number,
): void {
  const attempts = state.attemptsByAdmin.get(adminId) ?? [];
  attempts.push(nowMs);
  state.attemptsByAdmin.set(adminId, attempts);
}

export function recordManualDispatch(
  state: ManualRefreshState, nowMs: number,
): void {
  state.lastDispatchAtMs = nowMs;
}

export interface ManualRefreshAudit {
  key: string;
  value: string;
}

/**
 * Audit record for one manual-refresh attempt, stored in the meta
 * table under a unique key (same pattern as launch-admin audit
 * snapshots). Contains the admin user id (internal, admin-only
 * table read path), outcome and snapshot age; never tokens, IPs
 * or session material. Coordinator: insert before dispatch so a
 * crash still leaves the attempt on record; a failed audit insert
 * must fail the attempt closed, not dispatch unaudited.
 */
export function manualRefreshAudit(args: {
  adminId: string;
  nowMs: number;
  outcome: string;
  fetchedAtSec: number;
  nonce: string;
}): ManualRefreshAudit {
  const safeNonce = args.nonce.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32)
    || "0";
  return {
    key: `manualRefresh:audit:${args.nowMs}:${safeNonce}`,
    value: JSON.stringify({
      v: 1,
      at: new Date(args.nowMs).toISOString(),
      adminId: args.adminId,
      outcome: args.outcome.slice(0, 40),
      snapshotAgeSec: args.fetchedAtSec > 0
        ? Math.max(0, Math.floor(args.nowMs / 1000) - args.fetchedAtSec)
        : null,
    }),
  };
}

/** Validate the GITHUB_REPO shape before a token is sent to a
 *  URL built from it (dot segments would rewrite the API path). */
export function validRepoSlug(repo: string | undefined): boolean {
  return typeof repo === "string"
    && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)
    && !repo.split("/").some((seg) => seg === "." || seg === "..");
}
