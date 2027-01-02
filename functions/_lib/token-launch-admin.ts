// Owner-only launch configuration model (staging). Pure transitions with
// server-side authorization checks, revision CAS and an audit trail.
// Nothing here is wired to a public route; a future handler must supply
// isAuthorizedAdmin from the session + TOKEN_ADMIN_USER_IDS allowlist and
// persist {config, audit} atomically. A timestamp alone can never move
// the config to live: that transition demands verified identity evidence.
import {
  LAUNCH_GATES_OFF, PENDING_LAUNCH_CONFIG, PLANNED_FEE_DISCLOSURE,
  SCHEDULED_LAUNCH_CONFIG,
  feeDisclosureBlocksActivation, launchConfigErrors, normalizeLaunchConfig,
  type FeeDisclosure, type LaunchConfig, type LaunchGates, type LaunchState,
} from "../../shared/tokenLaunch";
import { TOKEN_IDENTITY } from "./token-identity";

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
 * Current shipped record: verified live 2026-12-29. Owner supplied the
 * contract at launch; identity, factory, pool, launch transaction,
 * Hookit listing and fee settings were verified read-only on Ink
 * 57073 before this record shipped. publishIdentity, openListing
 * and grantPro are open; burns and monthly fallback stay OFF.
 * indexed is true: the scanner snapshot contains Spectra.
 * Previous scheduled config is kept for one-step rollback.
 */
const VERIFIED_EVIDENCE_DIGEST =
  "sha256:4e4d8be48d3603a50c7147c7af49e57bfb5658379ec7cce639dac329dc4a8742";
const VERIFIED_CONTRACT = "0x54Fb94bdbA98c7F0AdC730a4a4330d1B6a1B1E88";
export const CURRENT_LAUNCH_RECORD: LaunchAdminRecord = {
  config: {
    ...structuredClone(SCHEDULED_LAUNCH_CONFIG),
    revision: 7,
    state: "live",
    countdownVisible: false,
    verifiedLive: true,
    identity: null,
    contract: VERIFIED_CONTRACT,
    listingUrl: `https://www.hookit.fun/token/${VERIFIED_CONTRACT}`,
    gates: {
      publishIdentity: true, openListing: true, grantPro: true,
      acceptBurns: false, monthlyFallback: false,
    },
    indexed: true,
    feeDisclosure: {
      ...structuredClone(PLANNED_FEE_DISCLOSURE),
      status: "verified",
      baseFee: {
        ...structuredClone(PLANNED_FEE_DISCLOSURE.baseFee),
        creatorDestinationStatus: "verified",
        creatorDestination:
          "Factory v3 FeeEscrow, claimed by launching wallet " +
          "0xEB31bE939C5dD99Cf9C27A217a9C3F860bc1F6b3 " +
          "(no hook redirect: hookToCreator and creatorShareToHook are off)",
      },
      temporaryFees: {
        status: "active-verified",
        charges: [{
          label: "Anti-snipe buy tax, 90% initial decaying over 30 seconds",
          direction: "buy",
          bps: 9_000,
          expiresAtUtcMs: 1_798_570_856_000,
          expiryLabel: "expired 2026-12-29 19:00:56 UTC",
        }],
      },
      verification: {
        evidenceDigest: VERIFIED_EVIDENCE_DIGEST,
        verifiedAtUtcMs: 1_798_570_922_328,
        contract: VERIFIED_CONTRACT,
        factory: "0x8098eD381d8145682618Eb2de779dB0d06d4050a",
        poolId:
          "0xe02cbe8cb76f64d7755c44860b98b38dde1086d0906d3b26549d58545f5be209",
        launchTransaction:
          "0xcd77ef93bf5d2de4c3fde511d7871fe5e8839634401b6184997958311c05ac7f",
        mismatchReason: null,
      },
    },
  },
  previous: structuredClone(SCHEDULED_LAUNCH_CONFIG),
  audit: [
    {
      revision: 4, actorId: "owner", at: 1_798_394_363_000,
      action: "launch-change", from: "pending", to: "scheduled",
      note: "Owner approved countdown Tue 2026-12-29 19:00 UTC; switches off, no contract.",
    },
    {
      revision: 5, actorId: "owner", at: 1_798_570_922_328,
      action: "launch-change", from: "scheduled", to: "live",
      note: "Owner supplied CA at launch; verified on Ink 57073 and " +
        "Hookit (factory, pool, tx, 0 bps hook tax, expired 30s " +
        "anti-snipe). Identity and listing gates open; Pro, burns " +
        "and fallback remain off.",
    },
    {
      revision: 7, actorId: "owner", at: 1798573124691,
      action: "launch-change", from: "live", to: "live",
      note: "Owner instructed Pro kit tonight. grantPro open: saved " +
        "Radar presets, compound in-app hourly alerts, extra " +
        "watchlists, dual-provider fresh balance reauthorization, " +
        "env kill switch. Burns and fallback remain off.",
    },
    {
      revision: 7, actorId: "owner", at: 1798573291362,
      action: "launch-change", from: "live", to: "live",
      note: "Scanner snapshot contains Spectra by exact contract; indexed true.",
    },
  ],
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
  /** Independent gates; merged over current, each approved separately. */
  gates?: Partial<LaunchGates>;
  /** Hookit indexing confirmed for the official contract. */
  indexed?: boolean;
  /** Full replacement fee disclosure (verified evidence included).
   *  Validated by launchConfigErrors; live requires it unblocked. */
  feeDisclosure?: FeeDisclosure;
  planned?: Partial<LaunchConfig["planned"]>;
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
  // Runtime type validation (reaudit 16): patch is unvalidated
  // JSON; non-string messages/digest threw raw TypeErrors and
  // junk gate/planned keys persisted into the record.
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw new Error(INVALID);
  for (const k of ["delayMessage", "pauseMessage", "contract",
      "listingUrl", "verificationEvidenceDigest", "note"] as const) {
    const v = patch[k];
    if (v !== undefined && v !== null && typeof v !== "string")
      throw new Error(INVALID);
  }
  if (patch.gates !== undefined) {
    if (!patch.gates || typeof patch.gates !== "object"
        || Array.isArray(patch.gates)) throw new Error(INVALID);
    for (const [k, v] of Object.entries(patch.gates)) {
      if (!(k in cur.gates) || typeof v !== "boolean")
        throw new Error(INVALID);
    }
  }
  if (patch.planned !== undefined) {
    if (!patch.planned || typeof patch.planned !== "object"
        || Array.isArray(patch.planned)) throw new Error(INVALID);
    for (const k of Object.keys(patch.planned)) {
      if (!(k in cur.planned)) throw new Error(INVALID);
    }
  }
  if (patch.indexed !== undefined && typeof patch.indexed !== "boolean")
    throw new Error(INVALID);
  if (patch.countdownVisible !== undefined
      && typeof patch.countdownVisible !== "boolean")
    throw new Error(INVALID);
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
    gates: { ...cur.gates, ...(patch.gates ?? {}) },
    indexed: patch.indexed ?? cur.indexed,
    feeDisclosure: patch.feeDisclosure !== undefined
      ? structuredClone(patch.feeDisclosure) : structuredClone(cur.feeDisclosure),
    planned: { ...cur.planned, ...(patch.planned ?? {}) },
    // Identity is never stored on the record or set by a patch: the
    // server reveals it in the public projection only (see below).
    identity: null,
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
    next.gates = { ...LAUNCH_GATES_OFF }; next.indexed = false;
  }
  // Opening any gate (or claiming indexing) is itself an approval of
  // verified identity: it needs the evidence digest, and the fee
  // disclosure must name the same contract.
  const openingGate = Object.values(next.gates).some(Boolean) || next.indexed;
  if (openingGate) {
    if (!patch.verificationEvidenceDigest?.trim() || !next.contract)
      throw new Error(INVALID);
    next.verifiedLive = true;
    const feeContract = next.feeDisclosure.verification.contract;
    if (feeContract !== null && feeContract !== next.contract)
      throw new Error(INVALID);
    // Newly opening a gate (or first claiming verified identity)
    // needs the same verified fee disclosure as going live, in
    // any state: a self-asserted digest in verifying/paused must
    // not reveal identity or open Pro. Edits that keep already
    // open gates on an already verified record are unaffected.
    const newlyOpening = !cur.verifiedLive
      || (Object.keys(next.gates) as (keyof typeof next.gates)[])
        .some((k) => next.gates[k] && !cur.gates[k])
      || (next.indexed && !cur.indexed);
    if (newlyOpening
        && (feeDisclosureBlocksActivation(next.feeDisclosure)
          || feeContract !== next.contract
          || next.feeDisclosure.verification.evidenceDigest !==
            patch.verificationEvidenceDigest.trim()))
      throw new Error(INVALID);
  }
  if (next.state === "delayed" && !next.delayMessage) throw new Error(INVALID);
  if (next.state === "live") {
    // Explicit approval of verified identity; time passing is not enough.
    if (!patch.verificationEvidenceDigest?.trim() || !next.contract ||
        (next.gates.openListing && !next.listingUrl)) throw new Error(INVALID);
    // Live additionally requires the fee disclosure verified against
    // this contract, with the same evidence digest the owner approved.
    if (feeDisclosureBlocksActivation(next.feeDisclosure) ||
        next.feeDisclosure.verification.contract !== next.contract ||
        next.feeDisclosure.verification.evidenceDigest !==
          patch.verificationEvidenceDigest.trim())
      throw new Error(INVALID);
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
  // Rollback is not an evidence path: it must never reopen the burn
  // or monthly-fallback gates, whatever the previous config held.
  // Reopening either needs applyLaunchChange with fresh evidence.
  next.gates = { ...next.gates, acceptBurns: false, monthlyFallback: false };
  if (launchConfigErrors(next).length > 0) throw new Error(INVALID);
  return {
    config: next, previous: structuredClone(cur),
    audit: [...record.audit, {
      revision: next.revision, actorId: ctx.actorId, at: ctx.now,
      action: "rollback", from: cur.state, to: next.state, note: null,
    }],
  };
}

/** Public projection: candidate contract/listing never leak before
 *  the publishIdentity gate opens. With identity published but the
 *  listing gate closed, the contract shows and the listing does not
 *  (independent gates). Fee-disclosure identity follows the same rule. */
export function publicLaunchConfig(record: LaunchAdminRecord): LaunchConfig {
  const c = normalizeLaunchConfig(record.config) ?? record.config;
  if (launchConfigErrors(c).length > 0) return structuredClone(PENDING_LAUNCH_CONFIG);
  const pub = structuredClone(c);
  pub.identity = null;
  const identityPublic = c.gates.publishIdentity && c.verifiedLive &&
    ["verifying", "live", "paused"].includes(c.state);
  if (!identityPublic) {
    // A live record whose identity gate is closed projects as
    // verifying: valid config, no identity, no purchase claim.
    if (pub.state === "live") { pub.state = "verifying"; pub.countdownVisible = false; }
    pub.contract = null;
    pub.listingUrl = null;
    pub.verifiedLive = false;
    pub.gates = { ...LAUNCH_GATES_OFF };
    pub.indexed = false;
    pub.feeDisclosure.verification.contract = null;
    pub.feeDisclosure.verification.factory = null;
    pub.feeDisclosure.verification.poolId = null;
    pub.feeDisclosure.verification.launchTransaction = null;
    pub.feeDisclosure.baseFee.creatorDestination = null;
    if (pub.feeDisclosure.baseFee.creatorDestinationStatus === "verified")
      pub.feeDisclosure.baseFee.creatorDestinationStatus = "pending";
    if (pub.feeDisclosure.status === "verified")
      pub.feeDisclosure.status = "pending-verification";
    pub.feeDisclosure.verification.evidenceDigest = null;
    pub.feeDisclosure.verification.verifiedAtUtcMs = null;
  } else {
    // Identity revealed only here: verified record + publishIdentity
    // gate + verifying/live/paused. Before that, name and ticker
    // appear nowhere on the public website.
    pub.identity = { name: TOKEN_IDENTITY.name, symbol: TOKEN_IDENTITY.symbol };
    if (!c.gates.openListing || c.state !== "live") pub.listingUrl = null;
  }
  return pub;
}

/** Meta key holding the persisted launch record (existing meta table;
 *  no migration needed). Written only by the admin action. */
export const LAUNCH_RECORD_META_KEY = "tokenLaunchRecord";

/** Parse a persisted record. Throws on anything invalid or older than
 *  the shipped schedule, so callers surface UNAVAILABLE instead of
 *  silently falling back to a stale shipped state. */
export function parsePersistedLaunchRecord(value: string): LaunchAdminRecord {
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { throw new Error(INVALID); }
  if (!raw || typeof raw !== "object") throw new Error(INVALID);
  const rec = raw as LaunchAdminRecord;
  const config = normalizeLaunchConfig(rec.config);
  if (!config || launchConfigErrors(config).length > 0 ||
      config.revision < SCHEDULED_LAUNCH_CONFIG.revision ||
      !Array.isArray(rec.audit))
    throw new Error(INVALID);
  const previous = rec.previous == null ? null
    : normalizeLaunchConfig(rec.previous);
  if (rec.previous != null &&
      (!previous || launchConfigErrors(previous).length > 0))
    throw new Error(INVALID);
  return { config, audit: rec.audit, previous };
}
