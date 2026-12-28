// Owner-only launch configuration model (staging). Pure transitions with
// server-side authorization checks, revision CAS and an audit trail.
// Nothing here is wired to a public route; a future handler must supply
// isAuthorizedAdmin from the session + TOKEN_ADMIN_USER_IDS allowlist and
// persist {config, audit} atomically. A timestamp alone can never move
// the config to live: that transition demands verified identity evidence.
import {
  PENDING_LAUNCH_CONFIG, SCHEDULED_LAUNCH_CONFIG, launchConfigErrors,
  type LaunchConfig, type LaunchState,
} from "../../shared/tokenLaunch";

export interface LaunchAuditEntry {
  revision: number; actorId: string; at: number; action: string;
  from: LaunchState; to: LaunchState; note: string | null;
}
export interface LaunchAdminRecord {
  config: LaunchConfig;
  audit: LaunchAuditEntry[];
  /** Previous config for one-step rollback (feature-flag rollback). */
  previous: LaunchConfig | null;
}
export const PENDING_LAUNCH_RECORD: LaunchAdminRecord = {
  config: PENDING_LAUNCH_CONFIG, audit: [], previous: null,
};

/**
 * Current shipped record: countdown scheduled by the owner on
 * 2026-12-27 for Tue 2026-12-29 19:00 UTC. Previous pending config is
 * kept for one-step rollback. No contract, listing or financial switch
 * is authorized by this schedule.
 */
export const CURRENT_LAUNCH_RECORD: LaunchAdminRecord = {
  config: SCHEDULED_LAUNCH_CONFIG,
  previous: structuredClone(PENDING_LAUNCH_CONFIG),
  audit: [{
    revision: 4, actorId: "owner", at: 1_798_394_363_000,
    action: "launch-change", from: "pending", to: "scheduled",
    note: "Owner approved countdown Tue 2026-12-29 19:00 UTC; switches off, no contract.",
  }],
};

export interface LaunchAdminCtx {
  isAuthorizedAdmin: boolean; actorId: string; expectedRevision: number;
  reauthenticated: boolean; now: number;
}
export interface LaunchPatch {
  state?: LaunchState;
  launchAtUtcMs?: number | null;
  countdownVisible?: boolean;
  delayMessage?: string | null;
  pauseMessage?: string | null;
  contract?: string | null;
  listingUrl?: string | null;
  /** Evidence digest of independent verification; required for live. */
  verificationEvidenceDigest?: string;
  note?: string;
}

const INVALID = "Launch configuration change rejected";
const clean = (v: string | null | undefined) =>
  v == null ? null : v.trim().slice(0, 280) || null;

function requireAdmin(record: LaunchAdminRecord, ctx: LaunchAdminCtx): void {
  if (!ctx.isAuthorizedAdmin || !ctx.reauthenticated || !ctx.actorId ||
      ctx.expectedRevision !== record.config.revision ||
      !Number.isSafeInteger(ctx.now) || ctx.now <= 0)
    throw new Error(INVALID);
}

/**
 * Apply one owner change. Every change bumps the revision, appends audit
 * and keeps the prior config for rollback. Financial switches live in the
 * token-staging lane and are untouched here.
 */
export function applyLaunchChange(
  record: LaunchAdminRecord, patch: LaunchPatch, ctx: LaunchAdminCtx,
): LaunchAdminRecord {
  requireAdmin(record, ctx);
  const cur = record.config;
  const next: LaunchConfig = {
    ...structuredClone(cur),
    revision: cur.revision + 1,
    state: patch.state ?? cur.state,
    launchAtUtcMs: patch.launchAtUtcMs !== undefined
      ? patch.launchAtUtcMs : cur.launchAtUtcMs,
    countdownVisible: patch.countdownVisible ?? cur.countdownVisible,
    delayMessage: patch.delayMessage !== undefined
      ? clean(patch.delayMessage) : cur.delayMessage,
    pauseMessage: patch.pauseMessage !== undefined
      ? clean(patch.pauseMessage) : cur.pauseMessage,
    contract: patch.contract !== undefined ? patch.contract : cur.contract,
    listingUrl: patch.listingUrl !== undefined ? patch.listingUrl : cur.listingUrl,
    verifiedLive: cur.verifiedLive,
  };
  if (next.state === "scheduled") {
    // Scheduling needs an owner-approved future UTC instant.
    if (next.launchAtUtcMs === null || next.launchAtUtcMs <= ctx.now)
      throw new Error(INVALID);
  }
  if (next.state === "pending") {
    next.launchAtUtcMs = null; next.countdownVisible = false;
    next.verifiedLive = false;
  }
  if (next.state === "delayed" && !next.delayMessage) throw new Error(INVALID);
  if (next.state === "live") {
    // Explicit approval of verified identity; time passing is not enough.
    if (!patch.verificationEvidenceDigest?.trim() ||
        !next.contract || !next.listingUrl) throw new Error(INVALID);
    next.verifiedLive = true; next.countdownVisible = false;
  } else if (cur.state === "live" && next.state !== "paused") {
    next.verifiedLive = false; // leaving live revokes the live claim
  }
  if (launchConfigErrors(next).length > 0) throw new Error(INVALID);
  return {
    config: next,
    previous: structuredClone(cur),
    audit: [...record.audit, {
      revision: next.revision, actorId: ctx.actorId, at: ctx.now,
      action: "launch-change", from: cur.state, to: next.state,
      note: clean(patch.note),
    }],
  };
}

/** Emergency pause: authorized admin + revision only, never blocked by a
 *  missing digest. Disables token actions via deriveLaunchDisplay. */
export function emergencyPauseLaunch(
  record: LaunchAdminRecord,
  ctx: { isAuthorizedAdmin: boolean; actorId: string; expectedRevision: number; now: number },
  message?: string,
): LaunchAdminRecord {
  if (!ctx.isAuthorizedAdmin || !ctx.actorId ||
      ctx.expectedRevision !== record.config.revision)
    throw new Error(INVALID);
  const cur = record.config;
  const next: LaunchConfig = {
    ...structuredClone(cur), revision: cur.revision + 1,
    state: "paused", pauseMessage: clean(message) ?? cur.pauseMessage,
  };
  return {
    config: next, previous: structuredClone(cur),
    audit: [...record.audit, {
      revision: next.revision, actorId: ctx.actorId, at: ctx.now,
      action: "emergency-pause", from: cur.state, to: "paused", note: null,
    }],
  };
}

/** Roll back to the previous config as a new audited revision. */
export function rollbackLaunch(
  record: LaunchAdminRecord, ctx: LaunchAdminCtx,
): LaunchAdminRecord {
  requireAdmin(record, ctx);
  if (!record.previous) throw new Error(INVALID);
  const cur = record.config;
  const next: LaunchConfig = {
    ...structuredClone(record.previous), revision: cur.revision + 1,
  };
  if (launchConfigErrors(next).length > 0) throw new Error(INVALID);
  return {
    config: next, previous: structuredClone(cur),
    audit: [...record.audit, {
      revision: next.revision, actorId: ctx.actorId, at: ctx.now,
      action: "rollback", from: cur.state, to: next.state, note: null,
    }],
  };
}

/** Public projection: candidate contract/listing never leak pre-live.
 *  Paused only keeps the identity when it was already verified live
 *  (the contract is public by then); a pre-live pause must strip it
 *  like every other non-live state. The fee disclosure's verification
 *  identity fields are stripped on the same rule. */
export function publicLaunchConfig(record: LaunchAdminRecord): LaunchConfig {
  const c = record.config;
  if (launchConfigErrors(c).length > 0) return structuredClone(PENDING_LAUNCH_CONFIG);
  if (c.state === "live" || (c.state === "paused" && c.verifiedLive))
    return structuredClone(c);
  const pub = structuredClone(c);
  pub.contract = null;
  pub.listingUrl = null;
  pub.verifiedLive = false;
  pub.feeDisclosure.verification.contract = null;
  pub.feeDisclosure.verification.factory = null;
  pub.feeDisclosure.verification.poolId = null;
  pub.feeDisclosure.verification.launchTransaction = null;
  pub.feeDisclosure.baseFee.creatorDestination = null;
  if (pub.feeDisclosure.baseFee.creatorDestinationStatus === "verified")
    pub.feeDisclosure.baseFee.creatorDestinationStatus = "pending";
  return pub;
}
