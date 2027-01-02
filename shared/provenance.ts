// Pure provenance logic for staging gap fixes. No I/O, no network,
// and no invented values: absent evidence stays absent (null /
// "unknown") instead of being filled with a plausible default.
//
// Covers four honesty surfaces that must agree everywhere:
//  1. Liquidity scope: the figure is Hookit-reported pool liquidity,
//     never an all-pool aggregate, and the reported / last-stable /
//     scoring-input values are distinguished when they diverge.
//  2. Publication identity: a snapshot ID + scoring version pair and
//     the cache key derived from them, so a new publication or a new
//     scoring version can never be served from a stale cache entry.
//  3. Service heartbeat state: readers age the last beat themselves,
//     so a stopped process degrades operational -> delayed ->
//     unavailable even though it never reports its own failure.
//  4. Reconciliation summary over a supplied 20-launch / 10-event
//     sample (scripts/reconcile.ts feeds it a JSON file).

// ------------------------------------------------------------------
// 1. Liquidity scope
// ------------------------------------------------------------------

export const LIQUIDITY_SCOPE = "hookit-reported-pool" as const;
export const LIQUIDITY_SCOPE_LABEL = "Hookit-reported pool liquidity";
export const LIQUIDITY_SCOPE_NOTE =
  "Hookit-reported pool liquidity for this launch's reported pool, " +
  "not an all-pool aggregate across every market or venue.";

export interface LiquidityProvenanceInput {
  /** Latest figure Hookit reported, USD. Null/absent = not reported. */
  reportedLiquidity?: number | null;
  /** Last stable verified level, USD, when a guard is holding one. */
  lastStableLiquidity?: number | null;
  /** Figure actually fed to scoring/display, USD. */
  scoringLiquidity?: number | null;
  /** True while the reported level is unverified/oscillating. */
  unstable?: boolean | null;
}

export interface LiquidityProvenance {
  scope: typeof LIQUIDITY_SCOPE;
  scopeLabel: string;
  scopeNote: string;
  reportedLiquidity: number | null;
  lastStableLiquidity: number | null;
  scoringLiquidity: number | null;
  unstable: boolean;
  /** Reported, last-stable and scoring-input do not all agree. */
  mismatch: boolean;
  /**
   * Scoring uses a lower figure than Hookit most recently reported
   * (or than the last stable level), so instability cannot improve
   * the score. False when there is no scoring input to judge.
   */
  conservative: boolean;
  /** One-line label safe to show verbatim. */
  label: string;
  /** Sentence explaining which figure is used and why. */
  detail: string;
}

/** Valid USD amount or null. Zero is a real reported value. */
function usdAmount(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function fmtUsd(value: number | null): string {
  if (value == null) return "not reported";
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}k`;
  return `$${value.toFixed(value % 1 === 0 ? 0 : 2)}`;
}

/** Relative tolerance before two liquidity figures count as different. */
const LIQUIDITY_MATCH_TOLERANCE = 0.005;

function differs(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return false;
  const scale = Math.max(a, b);
  if (scale === 0) return false;
  return Math.abs(a - b) / scale > LIQUIDITY_MATCH_TOLERANCE;
}

export function liquidityProvenance(
  input: LiquidityProvenanceInput,
): LiquidityProvenance {
  const reported = usdAmount(input.reportedLiquidity);
  const lastStable = usdAmount(input.lastStableLiquidity);
  const scoring = usdAmount(input.scoringLiquidity);
  const unstable = input.unstable === true;

  const mismatch =
    differs(reported, lastStable) ||
    differs(reported, scoring) ||
    differs(lastStable, scoring);
  const conservative =
    scoring != null &&
    ((reported != null && scoring < reported && differs(scoring, reported)) ||
      (lastStable != null && scoring < lastStable && differs(scoring, lastStable)));

  let detail: string;
  if (reported == null && scoring == null) {
    detail =
      `${LIQUIDITY_SCOPE_NOTE} No liquidity was reported, so none is ` +
      "shown or scored as if it were deep.";
  } else if (mismatch) {
    detail =
      `${LIQUIDITY_SCOPE_NOTE} Hookit most recently reported ` +
      `${fmtUsd(reported)}` +
      (lastStable != null ? `; last stable verified level ${fmtUsd(lastStable)}` : "") +
      (scoring != null
        ? `; scoring uses ${fmtUsd(scoring)}` +
          (conservative
            ? ", the conservative lower figure, so the unverified level cannot improve the score."
            : ".")
        : "; no scoring input is available.");
  } else if (reported != null && lastStable != null && scoring != null) {
    detail =
      `${LIQUIDITY_SCOPE_NOTE} Reported, last-stable and scoring-input ` +
      `figures agree at ${fmtUsd(scoring)}.`;
  } else {
    // Missing figures cannot agree with present ones; say what is
    // actually known instead of claiming verified agreement.
    detail =
      `${LIQUIDITY_SCOPE_NOTE} ` +
      (scoring != null
        ? `Scoring uses ${fmtUsd(scoring)}; ` +
          (reported == null
            ? "no reported figure is available to compare."
            : "no last-stable figure is available to compare.")
        : `Hookit reported ${fmtUsd(reported)}; no scoring input is available.`);
  }
  if (unstable && !mismatch) {
    detail += " The reported level is currently unverified.";
  }

  return {
    scope: LIQUIDITY_SCOPE,
    scopeLabel: LIQUIDITY_SCOPE_LABEL,
    scopeNote: LIQUIDITY_SCOPE_NOTE,
    reportedLiquidity: reported,
    lastStableLiquidity: lastStable,
    scoringLiquidity: scoring,
    unstable,
    mismatch,
    conservative,
    label: mismatch
      ? `${LIQUIDITY_SCOPE_LABEL}: reported ${fmtUsd(reported)}, ` +
        `scoring input ${fmtUsd(scoring)}${conservative ? " (conservative)" : ""}`
      : `${LIQUIDITY_SCOPE_LABEL}: ${fmtUsd(scoring ?? reported)}`,
    detail,
  };
}

// ------------------------------------------------------------------
// 2. Publication snapshot identity + cache key
// ------------------------------------------------------------------

export interface PublicationInput {
  snapshotId?: string | number | null;
  /** Hour bucket of the publication, when no explicit ID exists. */
  bucket?: number | null;
  hourBucket?: number | null;
  /** Capture/publish time, epoch seconds (or ms) or ISO string. */
  capturedAt?: number | string | null;
  publishedAt?: number | string | null;
  fetchedAt?: number | string | null;
  scoringVersion?: string | number | null;
  version?: string | number | null;
}

export interface PublicationIdentity {
  /** Null when neither an ID nor a capture time was supplied. */
  snapshotId: string | null;
  /** Scoring version, or "unknown" — never silently assumed current. */
  version: string;
  capturedAt: number | null; // epoch seconds
  bucket: number | null;
  /** Null exactly when snapshotId is null: nothing safe to cache under. */
  cacheKey: string | null;
  label: string;
}

/** Epoch seconds from seconds / milliseconds / ISO string, else null. */
export function epochSec(value: number | string | null | undefined): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Milliseconds since epoch are ~1e12 today; seconds are ~1e9.
    return Math.floor(value >= 1e11 ? value / 1000 : value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed / 1000) : null;
  }
  return null;
}

function cleanToken(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  const text = String(value).trim().replace(/\s+/g, "-");
  return text ? text : null;
}

export function publicationIdentity(input: PublicationInput): PublicationIdentity {
  const capturedAt =
    epochSec(input.capturedAt) ?? epochSec(input.publishedAt) ?? epochSec(input.fetchedAt);
  const rawBucket = input.bucket ?? input.hourBucket;
  const bucket =
    typeof rawBucket === "number" && Number.isFinite(rawBucket) && rawBucket > 0
      ? Math.floor(rawBucket)
      : capturedAt != null
        ? Math.floor(capturedAt / 3600)
        : null;
  const version = cleanToken(input.scoringVersion ?? input.version) ?? "unknown";

  let snapshotId = cleanToken(input.snapshotId);
  if (!snapshotId && bucket != null && capturedAt != null) {
    snapshotId = `snap-${bucket}-${capturedAt}`;
  } else if (!snapshotId && capturedAt != null) {
    snapshotId = `snap-${capturedAt}`;
  }

  const cacheKey = snapshotId
    ? `inksentinel:publication:${encodeURIComponent(snapshotId)}` +
      `:scoring:${encodeURIComponent(version)}`
    : null;

  return {
    snapshotId,
    version,
    capturedAt,
    bucket,
    cacheKey,
    label: snapshotId
      ? `Snapshot ${snapshotId} · scoring v${version}`
      : "Snapshot identity unknown",
  };
}

/** Cache key for a publication, or null when it has no identity. */
export function publicationCacheKey(input: PublicationInput): string | null {
  return publicationIdentity(input).cacheKey;
}

// ------------------------------------------------------------------
// 3. Service heartbeat state
// ------------------------------------------------------------------

export type HeartbeatState = "unknown" | "operational" | "delayed" | "unavailable";

export interface HeartbeatInput {
  service?: string | null;
  /** Epoch seconds/ms or ISO string; snake_case mirrors the DB row. */
  lastSuccessAt?: number | string | null;
  last_success_at?: number | string | null;
  lastAttemptAt?: number | string | null;
  last_attempt_at?: number | string | null;
  lastError?: string | null;
  last_error?: string | null;
  /** Expected beat interval, seconds. Defaults to hourly. */
  cadenceSeconds?: number | null;
  cadence_seconds?: number | null;
}

export interface HeartbeatStatus {
  service: string;
  state: HeartbeatState;
  label: string;
  /** Seconds since last success at `nowSec`; null if never/invalid. */
  ageSec: number | null;
  cadenceSeconds: number;
  lastSuccessAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
  /** When operational status expires without a fresh success. */
  operationalUntil: number | null;
  /** When delayed status expires into unavailable. */
  unavailableAfter: number | null;
  /** True when expiry or a later error forced a worse state. */
  degraded: boolean;
  reason: string;
}

export const DEFAULT_CADENCE_SECONDS = 3600;
/** Grace past one cadence before operational expires (hourly -> 75m). */
const OPERATIONAL_GRACE_SECONDS = 15 * 60;
/** Delayed window ends at this many cadences (hourly -> 3h). */
const UNAVAILABLE_AFTER_CADENCES = 3;
/** Clock skew tolerated on a future-dated beat before distrusting it. */
const FUTURE_SKEW_SECONDS = 5 * 60;

export function heartbeatStatus(
  input: HeartbeatInput | null | undefined,
  nowSec: number,
): HeartbeatStatus {
  const service = cleanToken(input?.service) ?? "service";
  const rawCadence = input?.cadenceSeconds ?? input?.cadence_seconds;
  const cadenceSeconds =
    typeof rawCadence === "number" && Number.isFinite(rawCadence) && rawCadence > 0
      ? Math.floor(rawCadence)
      : DEFAULT_CADENCE_SECONDS;
  const lastSuccessAt = epochSec(input?.lastSuccessAt ?? input?.last_success_at);
  const lastAttemptAt = epochSec(input?.lastAttemptAt ?? input?.last_attempt_at);
  const rawError = input?.lastError ?? input?.last_error;
  const lastError =
    typeof rawError === "string" && rawError.trim() ? rawError.trim() : null;
  const now = epochSec(nowSec);

  const base = {
    service,
    cadenceSeconds,
    lastSuccessAt,
    lastAttemptAt,
    lastError,
    operationalUntil:
      lastSuccessAt != null ? lastSuccessAt + cadenceSeconds + OPERATIONAL_GRACE_SECONDS : null,
    unavailableAfter:
      lastSuccessAt != null
        ? lastSuccessAt + Math.max(
            UNAVAILABLE_AFTER_CADENCES * cadenceSeconds,
            cadenceSeconds + OPERATIONAL_GRACE_SECONDS,
          )
        : null,
  };

  if (now == null) {
    return {
      ...base, state: "unknown", label: "Unknown", ageSec: null, degraded: false,
      reason: "No trustworthy clock was supplied, so heartbeat age cannot be judged.",
    };
  }
  if (lastSuccessAt == null) {
    // A recorded error is evidence of failure; no evidence at all is not.
    return lastError
      ? {
          ...base, state: "unavailable", label: "Unavailable", ageSec: null,
          degraded: true,
          reason: `No successful heartbeat recorded; last error: ${lastError}`,
        }
      : {
          ...base, state: "unknown", label: "Unknown", ageSec: null, degraded: false,
          reason: "No heartbeat has been recorded for this service yet.",
        };
  }
  if (lastSuccessAt - now > FUTURE_SKEW_SECONDS) {
    return {
      ...base, state: "unknown", label: "Unknown", ageSec: null, degraded: false,
      reason: "Last heartbeat is dated in the future beyond clock-skew tolerance.",
    };
  }

  const ageSec = Math.max(0, now - lastSuccessAt);
  const errorAfterSuccess =
    lastError != null && (lastAttemptAt == null || lastAttemptAt >= lastSuccessAt);

  let state: HeartbeatState;
  let reason: string;
  if (base.unavailableAfter != null && now > base.unavailableAfter) {
    state = "unavailable";
    reason =
      `Last successful heartbeat is ${ageSec}s old, past the ` +
      `${UNAVAILABLE_AFTER_CADENCES}-cadence expiry; a stopped process ` +
      "cannot declare itself healthy.";
  } else if (base.operationalUntil != null && now > base.operationalUntil) {
    state = "delayed";
    reason =
      `Last successful heartbeat is ${ageSec}s old, past one ` +
      `${cadenceSeconds}s cadence plus grace.`;
  } else if (errorAfterSuccess) {
    state = "delayed";
    reason = `Latest attempt after the last success reported an error: ${lastError}`;
  } else {
    state = "operational";
    reason = `Last successful heartbeat ${ageSec}s ago, within cadence.`;
  }

  return {
    ...base,
    state,
    label: state[0]!.toUpperCase() + state.slice(1),
    ageSec,
    degraded: state !== "operational",
    reason,
  };
}

// ------------------------------------------------------------------
// 4. Reconciliation summary (20 launches / 10 events by default)
// ------------------------------------------------------------------

export const RECONCILE_LAUNCH_TARGET = 20;
export const RECONCILE_EVENT_TARGET = 10;

export interface ReconcileLaunch {
  address?: string | null;
  contractAddress?: string | null;
  id?: string | number | null;
  name?: string | null;
  ticker?: string | null;
  reportedLiquidity?: number | null;
  reported_liquidity?: number | null;
  lastStableLiquidity?: number | null;
  scoringLiquidity?: number | null;
  /** Board/display liquidity: the scoring input when scoringLiquidity
   *  is not given separately. */
  liquidity?: number | null;
  liquidityUnstable?: boolean | null;
  liquidity_unstable?: boolean | null;
}

export interface ReconcileEvent {
  id?: string | number | null;
  address?: string | null;
  launchAddress?: string | null;
  kind?: string | null;
  type?: string | null;
  at?: number | string | null;
  capturedAt?: number | string | null;
}

export interface ReconcileInput {
  expectedLaunches?: number | null;
  expectedEvents?: number | null;
  launches?: unknown;
  launchSamples?: unknown;
  events?: unknown;
  eventSamples?: unknown;
  publication?: PublicationInput | null;
  heartbeats?: unknown;
  /** Clock for heartbeat ageing; defaults to the publication time. */
  nowSec?: number | null;
}

export interface ReconciliationSummary {
  complete: boolean;
  launches: {
    expected: number;
    provided: number;
    sampled: number;
    truncated: number;
    unique: number;
    duplicates: number;
    invalid: number;
    shortfall: number;
    liquidityMismatch: number;
    liquidityConservative: number;
    liquidityUnknown: number;
    liquidityUnstable: number;
  };
  events: {
    expected: number;
    provided: number;
    sampled: number;
    truncated: number;
    unique: number;
    duplicates: number;
    invalid: number;
    shortfall: number;
    linkedToSampledLaunches: number;
    orphaned: number;
    byKind: Record<string, number>;
  };
  publication: PublicationIdentity | null;
  heartbeats: {
    total: number;
    byState: Record<HeartbeatState, number>;
    services: { service: string; state: HeartbeatState }[];
  };
  problems: string[];
}

function asArray(value: unknown, field: string): unknown[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError(`"${field}" must be an array`);
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function target(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function launchIdentity(row: Record<string, unknown>): string | null {
  const raw = row.address ?? row.contractAddress ?? row.id;
  const text = cleanToken(
    typeof raw === "string" || typeof raw === "number" ? raw : null,
  );
  return text ? text.toLowerCase() : null;
}

function eventIdentity(row: Record<string, unknown>): string | null {
  const id = cleanToken(
    typeof row.id === "string" || typeof row.id === "number" ? row.id : null,
  );
  if (id) return `id:${id.toLowerCase()}`;
  const address = launchIdentity({
    address: row.address ?? row.launchAddress,
  });
  const kind = cleanToken(typeof (row.kind ?? row.type) === "string"
    ? ((row.kind ?? row.type) as string)
    : null);
  const at = epochSec(
    typeof row.at === "number" || typeof row.at === "string"
      ? row.at
      : typeof row.capturedAt === "number" || typeof row.capturedAt === "string"
        ? row.capturedAt
        : null,
  );
  return address && kind && at != null ? `${address}:${kind.toLowerCase()}:${at}` : null;
}

function numField(row: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "number") return usdAmount(value);
  }
  return null;
}

/**
 * Summarise a supplied sample. Only the first `expected` launches /
 * events form the sample; extra rows are reported as truncated, never
 * silently counted toward the target. Nothing is fetched or invented:
 * an empty input yields zeros and a full shortfall.
 */
export function reconcileSummary(input: ReconcileInput): ReconciliationSummary {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("reconciliation input must be a JSON object");
  }
  const expectedLaunches = target(input.expectedLaunches, RECONCILE_LAUNCH_TARGET);
  const expectedEvents = target(input.expectedEvents, RECONCILE_EVENT_TARGET);
  const launchRows = asArray(input.launches ?? input.launchSamples, "launches");
  const eventRows = asArray(input.events ?? input.eventSamples, "events");
  const sampledLaunches = launchRows.slice(0, expectedLaunches);
  const sampledEvents = eventRows.slice(0, expectedEvents);

  const launchIds = new Set<string>();
  let launchDuplicates = 0;
  let launchInvalid = 0;
  let liquidityMismatch = 0;
  let liquidityConservative = 0;
  let liquidityUnknown = 0;
  let liquidityUnstable = 0;
  for (const raw of sampledLaunches) {
    const row = asRecord(raw);
    const id = row ? launchIdentity(row) : null;
    if (!row || !id) {
      launchInvalid++;
      continue;
    }
    if (launchIds.has(id)) launchDuplicates++;
    else launchIds.add(id);
    const provenance = liquidityProvenance({
      reportedLiquidity: numField(row, "reportedLiquidity", "reported_liquidity"),
      lastStableLiquidity: numField(row, "lastStableLiquidity"),
      scoringLiquidity: numField(row, "scoringLiquidity", "liquidity"),
      unstable: row.liquidityUnstable === true || row.liquidity_unstable === true,
    });
    if (provenance.mismatch) liquidityMismatch++;
    if (provenance.conservative) liquidityConservative++;
    if (provenance.reportedLiquidity == null && provenance.scoringLiquidity == null) {
      liquidityUnknown++;
    }
    if (provenance.unstable) liquidityUnstable++;
  }

  const eventIds = new Set<string>();
  // Null-prototype (reaudit 15): kind is input-controlled, and
  // "__proto__"/"constructor" kinds corrupted counts on a plain
  // object (vanished count / stringified function).
  const byKind: Record<string, number> = Object.create(null);
  let eventDuplicates = 0;
  let eventInvalid = 0;
  let linked = 0;
  let orphaned = 0;
  for (const raw of sampledEvents) {
    const row = asRecord(raw);
    const id = row ? eventIdentity(row) : null;
    if (!row || !id) {
      eventInvalid++;
      continue;
    }
    if (eventIds.has(id)) {
      eventDuplicates++;
      continue;
    }
    eventIds.add(id);
    const kind =
      cleanToken(typeof (row.kind ?? row.type) === "string"
        ? ((row.kind ?? row.type) as string)
        : null)?.toLowerCase() ?? "unknown";
    byKind[kind] = (byKind[kind] ?? 0) + 1;
    const address = launchIdentity({ address: row.address ?? row.launchAddress });
    if (address && launchIds.has(address)) linked++;
    else if (address) orphaned++;
  }

  const publication = input.publication ? publicationIdentity(input.publication) : null;
  const nowSec =
    epochSec(input.nowSec) ?? publication?.capturedAt ?? Math.floor(Date.now() / 1000);
  const heartbeatRows = asArray(input.heartbeats, "heartbeats");
  const byState: Record<HeartbeatState, number> = {
    unknown: 0, operational: 0, delayed: 0, unavailable: 0,
  };
  const services: { service: string; state: HeartbeatState }[] = [];
  for (const raw of heartbeatRows) {
    const row = asRecord(raw);
    if (!row) continue;
    const status = heartbeatStatus(row as HeartbeatInput, nowSec);
    byState[status.state]++;
    services.push({ service: status.service, state: status.state });
  }

  const launches = {
    expected: expectedLaunches,
    provided: launchRows.length,
    sampled: sampledLaunches.length,
    truncated: launchRows.length - sampledLaunches.length,
    unique: launchIds.size,
    duplicates: launchDuplicates,
    invalid: launchInvalid,
    shortfall: Math.max(0, expectedLaunches - launchIds.size),
    liquidityMismatch,
    liquidityConservative,
    liquidityUnknown,
    liquidityUnstable,
  };
  const events = {
    expected: expectedEvents,
    provided: eventRows.length,
    sampled: sampledEvents.length,
    truncated: eventRows.length - sampledEvents.length,
    unique: eventIds.size,
    duplicates: eventDuplicates,
    invalid: eventInvalid,
    shortfall: Math.max(0, expectedEvents - eventIds.size),
    linkedToSampledLaunches: linked,
    orphaned,
    byKind,
  };

  const problems: string[] = [];
  if (launches.shortfall > 0) {
    problems.push(
      `launches: ${launches.unique}/${expectedLaunches} unique sampled, ` +
        `shortfall ${launches.shortfall}`,
    );
  }
  if (events.shortfall > 0) {
    problems.push(
      `events: ${events.unique}/${expectedEvents} unique sampled, ` +
        `shortfall ${events.shortfall}`,
    );
  }
  if (launchDuplicates > 0) problems.push(`launches: ${launchDuplicates} duplicate identities`);
  if (eventDuplicates > 0) problems.push(`events: ${eventDuplicates} duplicate identities`);
  if (launchInvalid > 0) problems.push(`launches: ${launchInvalid} rows without an identity`);
  if (eventInvalid > 0) problems.push(`events: ${eventInvalid} rows without an identity`);
  if (orphaned > 0) {
    problems.push(`events: ${orphaned} reference launches outside the sample`);
  }
  if (input.publication && !publication?.snapshotId) {
    problems.push("publication: no snapshot ID or capture time supplied");
  }

  return {
    complete: problems.length === 0,
    launches,
    events,
    publication,
    heartbeats: { total: services.length, byState, services },
    problems,
  };
}

/** Plain-text rendering of a reconciliation summary for CLI output. */
export function formatReconciliationSummary(summary: ReconciliationSummary): string {
  const l = summary.launches;
  const e = summary.events;
  const kinds = Object.entries(e.byKind)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => `${kind}=${count}`)
    .join(", ");
  const lines = [
    `Reconciliation: ${summary.complete ? "COMPLETE" : "INCOMPLETE"}`,
    `Launches: ${l.unique}/${l.expected} unique sampled ` +
      `(provided ${l.provided}, sampled ${l.sampled}, truncated ${l.truncated}, ` +
      `duplicates ${l.duplicates}, invalid ${l.invalid}, shortfall ${l.shortfall})`,
    `Liquidity (${LIQUIDITY_SCOPE_LABEL.toLowerCase()}, not all-pool aggregate): ` +
      `mismatch ${l.liquidityMismatch}, conservative scoring input ` +
      `${l.liquidityConservative}, unknown ${l.liquidityUnknown}, unstable ${l.liquidityUnstable}`,
    `Events: ${e.unique}/${e.expected} unique sampled ` +
      `(provided ${e.provided}, sampled ${e.sampled}, truncated ${e.truncated}, ` +
      `duplicates ${e.duplicates}, invalid ${e.invalid}, shortfall ${e.shortfall}, ` +
      `linked ${e.linkedToSampledLaunches}, orphaned ${e.orphaned})` +
      (kinds ? ` [${kinds}]` : ""),
  ];
  if (summary.publication) {
    lines.push(
      `Publication: ${summary.publication.label}` +
        (summary.publication.cacheKey
          ? ` · cache key ${summary.publication.cacheKey}`
          : " · no cache key"),
    );
  }
  if (summary.heartbeats.total > 0) {
    const states = summary.heartbeats.services
      .map((s) => `${s.service}=${s.state}`)
      .join(", ");
    lines.push(`Heartbeats: ${states}`);
  }
  for (const problem of summary.problems) lines.push(`Problem: ${problem}`);
  return lines.join("\n");
}
