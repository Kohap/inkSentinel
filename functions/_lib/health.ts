// Public status + private admin diagnostics for refresh health
// (48h stabilization, 2026-12-31). Sir explicitly requested a
// public status page, overriding the prior backend-only rule for
// status (snapshot age was already public). The public shape is
// deliberately small: freshness, last success, next expected
// refresh, tracked count, quarantine flag and per-service state.
// No internal identifiers, bucket/revision strings, error text,
// user data or secret-adjacent values ever leave through here;
// admin diagnostics add counts/times/reason codes only and must
// be gated by the caller (see health-refresh.ts requireAdminFresh
// and the wiring notes in the stabilization report).

import { Db, type Env } from "./supabase";
import { validRepoSlug } from "./health-refresh";

export type Freshness = "healthy" | "delayed" | "stale" | "critical"
  | "unknown";

export interface FreshnessThresholds {
  healthyMin: number;
  delayedMin: number;
  staleMin: number;
}

/** Scanner cadence is 30 min (:07/:37 UTC): one missed slot is
 *  delayed, two is stale, beyond 90 min is critical. */
export const SCANNER_THRESHOLDS: FreshnessThresholds = {
  healthyMin: 45, delayedMin: 60, staleMin: 90,
};
/** Indexer cadence is 10 min, so its bands are tighter. */
export const INDEXER_THRESHOLDS: FreshnessThresholds = {
  healthyMin: 20, delayedMin: 30, staleMin: 45,
};

/**
 * Shared freshness classification. ageSec null/non-finite/negative
 * (future stamp = clock or data corruption) is "unknown", never
 * healthy. Boundaries are inclusive at the healthier band:
 * 45:00 healthy, 45:01 delayed, 60:00 delayed, 90:00 stale.
 */
export function classifyFreshness(
  ageSec: number | null,
  thresholds: FreshnessThresholds = SCANNER_THRESHOLDS,
): Freshness {
  if (ageSec == null || !Number.isFinite(ageSec) || ageSec < 0) {
    return "unknown";
  }
  const ageMin = ageSec / 60;
  if (ageMin <= thresholds.healthyMin) return "healthy";
  if (ageMin <= thresholds.delayedMin) return "delayed";
  if (ageMin <= thresholds.staleMin) return "stale";
  return "critical";
}

/** How long a refresh slot counts as in progress after its
 *  scheduled start (cron delay plus publish time). */
export const REFRESH_SLOT_WINDOW_SEC = 15 * 60;

/**
 * The slot whose publish is expected next (:07/:37 UTC). Inside a
 * slot window, before that slot has published, the current slot
 * is the expected one: jumping straight to the following slot
 * hid an in-progress (or just-missed) refresh for up to 30
 * minutes (reaudit 12). Once the window passes, or a success at
 * or after the slot start is recorded, the next slot is due.
 */
export function nextExpectedRefresh(
  nowSec: number,
  lastSuccessAtSec: number | null = null,
): number {
  const d = new Date(nowSec * 1000);
  const hourStart = Date.UTC(
    d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(),
  ) / 1000;
  const slots = [hourStart - 3600 + 37 * 60, hourStart + 7 * 60,
    hourStart + 37 * 60, hourStart + 3600 + 7 * 60];
  for (const slot of slots) {
    if (nowSec < slot) return slot;
    if (nowSec < slot + REFRESH_SLOT_WINDOW_SEC
        && (lastSuccessAtSec == null || lastSuccessAtSec < slot)) {
      return slot;
    }
  }
  return hourStart + 3600 + 7 * 60;
}

export interface RefreshHealthRecord {
  lastSuccessAt: number | null;
  lastAttemptAt: number | null;
  lastFailureAt: number | null;
  consecutiveFailures: number | null;
  lastDurationSec: number | null;
  lastPublished: number | null;
  quarantined: boolean;
}

function nonNegOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value : null;
}

/** Strict parse of the refreshHealth meta record written by
 *  scripts/refresh.ts. Malformed = all unknown, never invented. */
export function parseRefreshHealth(
  raw: string | null | undefined,
): RefreshHealthRecord {
  const empty: RefreshHealthRecord = {
    lastSuccessAt: null, lastAttemptAt: null, lastFailureAt: null,
    consecutiveFailures: null, lastDurationSec: null,
    lastPublished: null, quarantined: false,
  };
  if (!raw) return empty;
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return empty; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return empty;
  const r = data as Record<string, unknown>;
  return {
    lastSuccessAt: nonNegOrNull(r.lastSuccessAt),
    lastAttemptAt: nonNegOrNull(r.lastAttemptAt),
    lastFailureAt: nonNegOrNull(r.lastFailureAt),
    consecutiveFailures: nonNegOrNull(r.consecutiveFailures),
    lastDurationSec: nonNegOrNull(r.lastDurationSec),
    lastPublished: nonNegOrNull(r.lastPublished),
    quarantined: r.quarantined === true,
  };
}

export interface QuarantineSummary {
  observedAt: number;
  reasons: string[];
  candidateCount: number | null;
  existingCount: number | null;
}

const QUARANTINE_REASONS = new Set([
  "shrink", "activity-collapse", "coverage-collapse",
  "abnormal-growth", "activity-explosion", "liquidity-shift",
]);

/** Parse the refreshQuarantine meta record (same JSON shape
 *  scripts/refresh-lib.ts writes; parsed independently here so
 *  Pages Functions do not import the refresh script bundle). */
export function parseQuarantineSummary(
  raw: string | null | undefined,
): QuarantineSummary | null {
  if (!raw) return null;
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const r = data as Record<string, unknown>;
  const observedAt = nonNegOrNull(r.observedAt);
  if (r.v !== 1 || observedAt == null || !Array.isArray(r.reasons)) {
    return null;
  }
  const reasons = r.reasons.filter(
    (x): x is string => typeof x === "string" && QUARANTINE_REASONS.has(x),
  );
  if (reasons.length === 0) return null;
  const candidate = (r.candidate ?? {}) as Record<string, unknown>;
  return {
    observedAt,
    reasons,
    candidateCount: nonNegOrNull(candidate.uniqueCount),
    existingCount: nonNegOrNull(r.existingCount),
  };
}

export interface HealthInputs {
  nowSec: number;
  /** meta fetchedAt: last successful publish fetch, 0 if none. */
  fetchedAt: number;
  launchesTracked: number | null;
  health: RefreshHealthRecord;
  quarantine: QuarantineSummary | null;
  /** Indexer checkpoint updated_at epoch seconds, null unknown. */
  indexerUpdatedAt: number | null;
  /** True when the queries behind this status succeeded. */
  dbOk: boolean;
  /** Pro gate state from the launch record; null when unknown. */
  proState: "operational" | "paused" | "unknown";
  /** Admin-only; buildPublicStatus never reads it. */
  indexerBlockNumber?: number | null;
}

function iso(sec: number | null): string | null {
  // Bound epoch seconds: a corrupt huge fetchedAt threw RangeError
  // and 500ed public status (reaudit 9).
  return sec != null && sec > 0 && sec < 4_102_444_800
    ? new Date(sec * 1000).toISOString() : null;
}

export interface PublicStatus {
  state: Freshness;
  evaluatedAt: string;
  lastSuccessAt: string | null;
  snapshotAgeSec: number | null;
  nextExpectedRefreshAt: string;
  launchesTracked: number | null;
  quarantined: boolean;
  services: {
    scanner: { state: Freshness; lagSec: number | null };
    hookit: { state: Freshness; lagSec: number | null; basis: string };
    database: { state: "operational" | "unknown" };
    indexer: { state: Freshness; lagSec: number | null };
    pro: { state: "operational" | "paused" | "unknown" };
  };
}

/**
 * Public status. Hookit state is derived from the last successful
 * snapshot fetch (basis stated), not a live upstream probe: a
 * public endpoint must not amplify into per-visitor upstream
 * calls, and a fresh fetch is the only Hookit evidence we hold.
 * A quarantined candidate means upstream data arrived but was
 * refused, so Hookit reads no healthier than "delayed".
 */
export function buildPublicStatus(input: HealthInputs): PublicStatus {
  const ageSec = input.fetchedAt > 0
    ? input.nowSec - input.fetchedAt : null;
  const scannerState = classifyFreshness(ageSec);
  const indexerLag = input.indexerUpdatedAt != null
    && input.indexerUpdatedAt > 0
    ? input.nowSec - input.indexerUpdatedAt : null;
  const quarantined = input.quarantine != null || input.health.quarantined;
  let hookitState = scannerState;
  if (quarantined && (hookitState === "healthy" || hookitState === "unknown")) {
    hookitState = "delayed";
  }
  return {
    state: scannerState,
    evaluatedAt: iso(input.nowSec)!,
    lastSuccessAt: iso(input.fetchedAt > 0 ? input.fetchedAt : null),
    snapshotAgeSec: ageSec != null && ageSec >= 0 ? ageSec : null,
    nextExpectedRefreshAt: iso(nextExpectedRefresh(
      input.nowSec,
      input.fetchedAt > 0 ? input.fetchedAt : null,
    ))!,
    launchesTracked: input.launchesTracked,
    quarantined,
    services: {
      scanner: {
        state: scannerState,
        lagSec: ageSec != null && ageSec >= 0 ? ageSec : null,
      },
      hookit: {
        state: hookitState,
        lagSec: ageSec != null && ageSec >= 0 ? ageSec : null,
        basis: "last successful snapshot fetch",
      },
      database: { state: input.dbOk ? "operational" : "unknown" },
      indexer: {
        state: classifyFreshness(indexerLag, INDEXER_THRESHOLDS),
        lagSec: indexerLag != null && indexerLag >= 0 ? indexerLag : null,
      },
      pro: { state: input.proState },
    },
  };
}

export interface AdminDiagnostics extends PublicStatus {
  consecutiveFailures: number | null;
  lastAttemptAt: string | null;
  lastFailureAt: string | null;
  lastDurationSec: number | null;
  lastPublished: number | null;
  quarantine: {
    observedAt: string;
    ageSec: number;
    reasons: string[];
    candidateCount: number | null;
    existingCount: number | null;
  } | null;
  indexerBlockNumber: number | null;
  manualRefreshConfigured: boolean;
}

/** Admin diagnostics: public status plus operational counts.
 *  Caller MUST gate with requireAdminFresh before returning this.
 *  manualRefreshConfigured is a boolean only; token/repo values
 *  never appear. */
export function buildAdminDiagnostics(
  input: HealthInputs & {
    indexerBlockNumber: number | null;
    manualRefreshConfigured: boolean;
  },
): AdminDiagnostics {
  return {
    ...buildPublicStatus(input),
    consecutiveFailures: input.health.consecutiveFailures,
    lastAttemptAt: iso(input.health.lastAttemptAt),
    lastFailureAt: iso(input.health.lastFailureAt),
    lastDurationSec: input.health.lastDurationSec,
    lastPublished: input.health.lastPublished,
    quarantine: input.quarantine
      ? {
          observedAt: iso(input.quarantine.observedAt)!,
          ageSec: Math.max(0, input.nowSec - input.quarantine.observedAt),
          reasons: input.quarantine.reasons,
          candidateCount: input.quarantine.candidateCount,
          existingCount: input.quarantine.existingCount,
        }
      : null,
    indexerBlockNumber: input.indexerBlockNumber,
    manualRefreshConfigured: input.manualRefreshConfigured,
  };
}

// Isolate-local 30s cache + in-flight dedupe, same pattern as the
// handlers' dedupeRead: a public status poll must not turn into
// per-visitor database load. Keyed by database origin only.
const statusCache = new Map<string, { at: number; value: HealthInputs }>();
const statusInflight = new Map<string, Promise<HealthInputs>>();

async function loadHealthInputs(
  env: Env,
  proState: HealthInputs["proState"],
): Promise<HealthInputs> {
  const db = new Db(env);
  const nowSec = Math.floor(Date.now() / 1000);
  let metaRows: Record<string, unknown>[];
  let launchPage: { rows: Record<string, unknown>[]; total: number };
  let checkpointRows: Record<string, unknown>[];
  let checkpointOk = true;
  try {
    [metaRows, launchPage, checkpointRows] = await Promise.all([
    db.select<Record<string, unknown>>("meta",
      "select=key,value&key=in.(fetchedAt,refreshHealth,refreshQuarantine)"),
    db.selectPage<Record<string, unknown>>(
      "launches", "select=address&limit=1"),
    db.select<Record<string, unknown>>("indexer_checkpoints",
      "select=block_number,updated_at&name=eq.hookit-launches")
      .catch(() => {
        // A failed checkpoint read is a database failure, not an
        // empty result: dbOk must not stay true (reaudit 12).
        checkpointOk = false;
        return [] as Record<string, unknown>[];
      }),
    ]);
  } catch {
    // Reaudit 8: the status surface must degrade to "unknown"
    // when the database is down, not 500 in exactly the failure
    // it exists to report.
    return {
      nowSec, fetchedAt: 0, launchesTracked: null,
      health: parseRefreshHealth(null), quarantine: null,
      indexerUpdatedAt: null, dbOk: false, proState,
      indexerBlockNumber: null,
    };
  }
  const meta = new Map(
    metaRows.map((r) => [String(r.key), String(r.value)]),
  );
  const fetchedAtRaw = Number(meta.get("fetchedAt") ?? 0);
  const checkpoint = checkpointRows[0];
  const indexerUpdatedAt = checkpoint?.updated_at
    ? Math.floor(Date.parse(String(checkpoint.updated_at)) / 1000)
    : null;
  return {
    nowSec,
    fetchedAt: Number.isFinite(fetchedAtRaw) ? fetchedAtRaw : 0,
    launchesTracked: launchPage.total,
    health: parseRefreshHealth(meta.get("refreshHealth")),
    quarantine: parseQuarantineSummary(meta.get("refreshQuarantine")),
    indexerUpdatedAt: indexerUpdatedAt != null
        && Number.isFinite(indexerUpdatedAt)
      ? indexerUpdatedAt : null,
    dbOk: checkpointOk,
    proState,
    indexerBlockNumber: checkpoint
      ? nonNegOrNull(Number(checkpoint.block_number)) : null,
  };
}

function cachedInputs(
  env: Env,
  proState: HealthInputs["proState"],
): Promise<HealthInputs> {
  const key = env.SUPABASE_URL ?? "";
  const hit = statusCache.get(key);
  if (hit && Date.now() - hit.at < 30_000) {
    // Re-evaluate age against the current clock even on a cache
    // hit, so a cached "healthy" cannot outlive its band.
    return Promise.resolve({
      ...hit.value, nowSec: Math.floor(Date.now() / 1000), proState,
    });
  }
  const pending = statusInflight.get(key);
  // Joiners re-stamp clock/proState like cache hits (reaudit
  // 15): the in-flight value carries the first caller's
  // nowSec/proState from load start, understating snapshot age
  // and leaking one caller's proState into another's response.
  if (pending) return pending.then((value) => ({
    ...value, nowSec: Math.floor(Date.now() / 1000), proState,
  }));
  const promise = loadHealthInputs(env, proState)
    .then((value) => {
      statusCache.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => statusInflight.delete(key));
  statusInflight.set(key, promise);
  return promise;
}

/** Public status action body. proState is supplied by the caller
 *  from the launch record it already loads (grantPro/paused), so
 *  this module never duplicates gate logic. */
export async function getPublicStatus(
  env: Env,
  proState: HealthInputs["proState"] = "unknown",
): Promise<PublicStatus> {
  return buildPublicStatus(await cachedInputs(env, proState));
}

/** Admin diagnostics action body. Caller gates first. */
export async function getAdminDiagnostics(
  env: Env,
  proState: HealthInputs["proState"] = "unknown",
): Promise<AdminDiagnostics> {
  const inputs = await cachedInputs(env, proState);
  return buildAdminDiagnostics({
    ...inputs,
    indexerBlockNumber: inputs.indexerBlockNumber ?? null,
    manualRefreshConfigured: Boolean(env.GITHUB_REFRESH_TOKEN)
      && validRepoSlug(env.GITHUB_REPO),
  });
}
