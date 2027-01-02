// Server-only alert outbox host (staging gap fix). Default OFF: nothing is
// enqueued or delivered until ALERT_OUTBOX_ENABLED is exactly "true" (or an
// explicit enabled:true is injected by a staging host). No network, secrets,
// contract or minimum here; persistence, permission and delivery are injected
// adapters. A real store must enforce the unique idempotency key atomically
// (alert_outbox unique(user_id, rule_version, event_id, channel)) and CAS
// updates on (status, attempts); this module never assumes it can overwrite.
export const ALERT_CHANNELS = new Set(["in-app", "email", "push", "webhook"]);
export type AlertStatus = "pending" | "delivered" | "suppressed" | "corrected";
export interface AlertEntry {
  key: string; userId: string; ruleVersion: number; eventId: string; channel: string;
  payload: Record<string, unknown>; status: AlertStatus; attempts: number;
  nextAttemptAt: number | null; createdAt: number; updatedAt: number;
  deliveredAt: number | null; reason: string | null;
  blockHash: string | null; blockNumber: number | null; correctsEventId: string | null;
}
export interface EnqueueInput {
  userId: string; ruleVersion: number; eventId: string; channel?: string;
  payload?: Record<string, unknown>; blockHash?: string | null; blockNumber?: number | null;
  /** Event time (ms). When supplied, stale/future events are refused so a
   * caller replaying history cannot backfill the outbox. Correction
   * entries omit it: a reorg notice for an old delivered alert must send. */
  eventAt?: number;
}
export interface RetryPolicy { maxAttempts: number; baseMs: number; maxMs: number; jitterRatio: number }
export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 5, baseMs: 1_000, maxMs: 60_000, jitterRatio: 0.25 };
export function alertOutboxEnabled(env: Record<string, unknown>): boolean {
  return env.ALERT_OUTBOX_ENABLED === "true";
}
/** Anti-backfill bound. getAlerts recomputes grouped events from 14 days
 * of snapshots on every poll, so enqueueing everything it returns would
 * spam users with history the first time the switch turns on (and again
 * for anyone returning after a long absence). Only events this fresh may
 * enter the outbox: two hourly snapshot cycles, so a genuinely new event
 * seen on the next poll is covered, while anything older stays in the
 * in-app feed/history only and is never delivered as a new alert. */
export const ALERT_OUTBOX_MAX_EVENT_AGE_MS = 2 * 60 * 60 * 1_000;
/** Small clock-skew allowance for snapshot timestamps slightly ahead. */
export const ALERT_OUTBOX_MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;
export function isFreshAlertEvent(eventAtMs: number, nowMs: number): boolean {
  return Number.isFinite(eventAtMs) && Number.isFinite(nowMs)
    && eventAtMs <= nowMs + ALERT_OUTBOX_MAX_FUTURE_SKEW_MS
    && nowMs - eventAtMs <= ALERT_OUTBOX_MAX_EVENT_AGE_MS;
}
/** Fresh subset of grouped events (at = unix seconds), order preserved. */
export function selectFreshAlertEvents<T extends { key: string; at: number }>(
  events: readonly T[], nowSec: number,
): T[] {
  return events.filter((e) => isFreshAlertEvent(e.at * 1_000, nowSec * 1_000));
}
/** Idempotency key: exactly user + ruleVersion + event + channel. JSON tuple
 * encoding keeps components unambiguous (no delimiter collisions). */
export function idempotencyKey(userId: string, ruleVersion: number, eventId: string, channel: string): string {
  return JSON.stringify([userId, ruleVersion, eventId, channel]);
}
const boundedText = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 512;
function validateInput(i: EnqueueInput): Required<Omit<EnqueueInput, "payload" | "blockHash" | "blockNumber" | "eventAt">> & EnqueueInput {
  const channel = i.channel ?? "in-app";
  if (!boundedText(i.userId) || !boundedText(i.eventId) || !ALERT_CHANNELS.has(channel) ||
    !Number.isSafeInteger(i.ruleVersion) || i.ruleVersion < 0 ||
    (i.payload !== undefined && (typeof i.payload !== "object" || i.payload === null || Array.isArray(i.payload))) ||
    (i.blockHash != null && !(typeof i.blockHash === "string" && /^0x[0-9a-f]{64}$/.test(i.blockHash))) ||
    (i.blockNumber != null && !(Number.isSafeInteger(i.blockNumber) && i.blockNumber >= 0)) ||
    (i.eventAt !== undefined && !Number.isFinite(i.eventAt)))
    throw new Error("Invalid alert outbox input");
  return { ...i, channel };
}
function retryPolicy(p?: Partial<RetryPolicy>): RetryPolicy {
  const r = { ...DEFAULT_RETRY, ...p };
  if (!Number.isSafeInteger(r.maxAttempts) || r.maxAttempts < 1 || r.maxAttempts > 20 ||
    !Number.isFinite(r.baseMs) || r.baseMs < 0 || r.baseMs > 3_600_000 ||
    !Number.isFinite(r.maxMs) || r.maxMs < r.baseMs || r.maxMs > 86_400_000 ||
    !Number.isFinite(r.jitterRatio) || r.jitterRatio < 0 || r.jitterRatio > 0.5)
    throw new Error("Invalid alert retry policy");
  return r;
}
/** Bounded exponential backoff with symmetric jitter. attempt is 1-based (the
 * attempt that just failed). Result is always within [0, maxMs]. */
export function retryDelayMs(attempt: number, policy: Partial<RetryPolicy> = {}, randomValue = 0.5): number {
  const r = retryPolicy(policy);
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error("Invalid alert retry policy");
  const capped = Math.min(r.maxMs, r.baseMs * 2 ** Math.min(attempt - 1, 30));
  const rand = Number.isFinite(randomValue) ? Math.min(1, Math.max(0, randomValue)) : 0.5;
  const jittered = capped * (1 + r.jitterRatio * (2 * rand - 1));
  return Math.round(Math.min(r.maxMs, Math.max(0, jittered)));
}
/* Cursor: opaque, versioned, over the deterministic due ordering
 * (nextAttemptAt, createdAt, key). Entries at/before it are never revisited. */
export type DueCursor = [number, number, string];
export function encodeCursor(c: DueCursor): string { return "v1." + encodeURIComponent(JSON.stringify(c)); }
export function decodeCursor(s: string): DueCursor {
  try {
    if (!s.startsWith("v1.")) throw new Error("bad");
    const c = JSON.parse(decodeURIComponent(s.slice(3))) as unknown;
    // Key bound is the real idempotency-key maximum (two 512-char
    // components plus JSON overhead), not 512 (reaudit 16).
    if (!Array.isArray(c) || c.length !== 3 || !Number.isFinite(c[0]) || !Number.isFinite(c[1])
        || typeof c[2] !== "string" || c[2].length === 0 || c[2].length > 1600) throw new Error("bad");
    return c as DueCursor;
  } catch { throw new Error("Invalid alert outbox cursor"); }
}
const dueOrder = (a: AlertEntry, b: AlertEntry) =>
  (a.nextAttemptAt ?? Infinity) - (b.nextAttemptAt ?? Infinity) || a.createdAt - b.createdAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const afterCursor = (e: AlertEntry, c: DueCursor) => dueOrder(e, { ...e, nextAttemptAt: c[0], createdAt: c[1], key: c[2] }) > 0;

export interface AlertOutboxStore {
  get(key: string): Promise<AlertEntry | null>;
  /** Atomic insert-if-absent on key; returns the stored entry either way. */
  insertIfAbsent(entry: AlertEntry): Promise<{ entry: AlertEntry; inserted: boolean }>;
  /** CAS on expected status+attempts; false means a concurrent writer won. */
  update(entry: AlertEntry, expected: { status: AlertStatus; attempts: number }): Promise<boolean>;
  listDue(q: { now: number; limit: number; cursor: DueCursor | null }): Promise<{ entries: AlertEntry[]; nextCursor: string | null }>;
  listByEvent(eventId: string): Promise<AlertEntry[]>;
}
/** In-memory store for staging/tests; same contract a DB adapter must meet. */
export class InMemoryAlertOutboxStore implements AlertOutboxStore {
  private rows = new Map<string, AlertEntry>();
  async get(key: string) { const e = this.rows.get(key); return e ? structuredClone(e) : null; }
  async insertIfAbsent(entry: AlertEntry) {
    const existing = this.rows.get(entry.key);
    if (existing) return { entry: structuredClone(existing), inserted: false };
    this.rows.set(entry.key, structuredClone(entry));
    return { entry: structuredClone(entry), inserted: true };
  }
  async update(entry: AlertEntry, expected: { status: AlertStatus; attempts: number }) {
    const cur = this.rows.get(entry.key);
    if (!cur || cur.status !== expected.status || cur.attempts !== expected.attempts) return false;
    this.rows.set(entry.key, structuredClone(entry)); return true;
  }
  async listDue(q: { now: number; limit: number; cursor: DueCursor | null }) {
    const due = [...this.rows.values()]
      .filter((e) => e.status === "pending" && e.nextAttemptAt !== null && e.nextAttemptAt <= q.now && (!q.cursor || afterCursor(e, q.cursor)))
      .sort(dueOrder);
    const entries = due.slice(0, q.limit).map((e) => structuredClone(e));
    const last = entries[entries.length - 1];
    return { entries, nextCursor: due.length > q.limit && last ? encodeCursor([last.nextAttemptAt!, last.createdAt, last.key]) : null };
  }
  async listByEvent(eventId: string) {
    return [...this.rows.values()].filter((e) => e.eventId === eventId).sort(dueOrder).map((e) => structuredClone(e));
  }
  get size() { return this.rows.size; }
}

export interface AlertOutboxAdapters {
  store: AlertOutboxStore;
  enabled?: boolean; env?: Record<string, unknown>;
  now?: () => number; random?: () => number; retry?: Partial<RetryPolicy>;
  /** Rechecked immediately before every delivery attempt. Explicit deny
   * suppresses terminally; a throw is retryable and never delivers. */
  checkPermission: (entry: AlertEntry) => Promise<boolean | { allowed: boolean; reason?: string }>;
  /** Must dedupe downstream on the supplied idempotency key. */
  deliver: (entry: AlertEntry, ctx: { idempotencyKey: string; attempt: number }) =>
    Promise<void | { ok: boolean; retryable?: boolean; reason?: string }>;
}
export type EnqueueResult =
  | { outcome: "disabled"; entry: null }
  | { outcome: "stale"; entry: null; suppressed: true }
  | { outcome: "enqueued" | "duplicate"; entry: AlertEntry; suppressed: boolean };

export function createAlertOutboxHost(adapters: AlertOutboxAdapters) {
  const enabled = adapters.enabled ?? (adapters.env ? alertOutboxEnabled(adapters.env) : false);
  const now = adapters.now ?? Date.now, random = adapters.random ?? Math.random;
  const policy = retryPolicy(adapters.retry), store = adapters.store;

  async function enqueue(input: EnqueueInput, at = now()): Promise<EnqueueResult> {
    if (!enabled) return { outcome: "disabled", entry: null };
    const i = validateInput(input);
    if (!Number.isFinite(at)) throw new Error("Invalid alert outbox input");
    if (i.eventAt !== undefined && !isFreshAlertEvent(i.eventAt, at))
      return { outcome: "stale", entry: null, suppressed: true };
    const key = idempotencyKey(i.userId, i.ruleVersion, i.eventId, i.channel);
    // Persist eventAt into the payload (reaudit 15): drain's
    // stale suppression reads payload.eventAtMs, so an eventAt
    // passed only as the documented field was lost and stale
    // alerts delivered after worker downtime.
    const payload = structuredClone(i.payload ?? {});
    if (i.eventAt !== undefined) payload.eventAtMs = i.eventAt;
    const entry: AlertEntry = {
      key, userId: i.userId, ruleVersion: i.ruleVersion, eventId: i.eventId, channel: i.channel,
      payload, status: "pending", attempts: 0,
      nextAttemptAt: at, createdAt: at, updatedAt: at, deliveredAt: null, reason: null,
      blockHash: i.blockHash ?? null, blockNumber: i.blockNumber ?? null,
      correctsEventId: typeof i.payload?.correctsEventId === "string" ? i.payload.correctsEventId : null,
    };
    const { entry: stored, inserted } = await store.insertIfAbsent(entry);
    // Duplicate (any status, incl. delivered/corrected) is suppressed: the
    // original is returned untouched, never reset or redelivered.
    return inserted
      ? { outcome: "enqueued", entry: stored, suppressed: false }
      : { outcome: "duplicate", entry: stored, suppressed: true };
  }

  async function settle(entry: AlertEntry, patch: Partial<AlertEntry>, at: number): Promise<boolean> {
    return store.update({ ...entry, ...patch, updatedAt: at }, { status: entry.status, attempts: entry.attempts });
  }
  async function fail(entry: AlertEntry, at: number, reason: string, retryable = true) {
    const attempts = entry.attempts + 1;
    if (!retryable || attempts >= policy.maxAttempts)
      return { outcome: "suppressed" as const, ok: await settle(entry, { status: "suppressed", attempts, nextAttemptAt: null, reason: retryable ? "retry-exhausted" : reason }, at) };
    return { outcome: "retried" as const, ok: await settle(entry, { attempts, nextAttemptAt: at + retryDelayMs(attempts, policy, random()), reason }, at) };
  }

  async function drain(q: { limit?: number; cursor?: string | null; at?: number } = {}) {
    const at = q.at ?? now();
    const summary = { disabled: !enabled, delivered: 0, suppressed: 0, retried: 0, skipped: 0, conflicts: 0, nextCursor: null as string | null, results: [] as { key: string; outcome: string }[] };
    if (!enabled) return summary;
    const limit = Math.min(100, Math.max(1, Number.isSafeInteger(q.limit) ? q.limit! : 25));
    const { entries, nextCursor } = await store.listDue({ now: at, limit, cursor: q.cursor ? decodeCursor(q.cursor) : null });
    summary.nextCursor = nextCursor;
    for (const listed of entries) {
      // Re-read: a reorg correction / suppression may have raced the listing.
      const entry = await store.get(listed.key);
      if (!entry || entry.status !== "pending" || entry.nextAttemptAt === null || entry.nextAttemptAt > at) {
        summary.skipped++; summary.results.push({ key: listed.key, outcome: "skipped" }); continue;
      }
      let outcome: string, ok = true;
      // A pending row whose event has aged out (worker down, switch off
      // for hours) is suppressed, not delivered as a stale burst.
      const eventAtMs = entry.payload.eventAtMs;
      if (typeof eventAtMs === "number" && !isFreshAlertEvent(eventAtMs, at)) {
        ok = await settle(entry, { status: "suppressed", nextAttemptAt: null, reason: "stale-event" }, at);
        if (!ok) { summary.conflicts++; summary.results.push({ key: entry.key, outcome: "conflict" }); }
        else { summary.suppressed++; summary.results.push({ key: entry.key, outcome: "suppressed" }); }
        continue;
      }
      try {
        const perm = await adapters.checkPermission(structuredClone(entry));
        const allowed = typeof perm === "boolean" ? perm : perm?.allowed === true;
        if (!allowed) {
          ok = await settle(entry, { status: "suppressed", nextAttemptAt: null, reason: (typeof perm === "object" && perm.reason) || "permission-revoked" }, at);
          outcome = "suppressed";
        } else {
          const res = await adapters.deliver(structuredClone(entry), { idempotencyKey: entry.key, attempt: entry.attempts + 1 });
          if (res && res.ok === false) ({ outcome, ok } = await fail(entry, at, res.reason ?? "delivery-failed", res.retryable !== false));
          else {
            ok = await settle(entry, { status: "delivered", attempts: entry.attempts + 1, deliveredAt: at, nextAttemptAt: null, reason: null }, at);
            outcome = "delivered";
          }
        }
      } catch {
        // Permission/delivery adapter failure: fail closed (no delivery
        // assumed), bounded retry, then suppressed as retry-exhausted.
        ({ outcome, ok } = await fail(entry, at, "adapter-error"));
      }
      if (!ok) { summary.conflicts++; outcome = "conflict"; }
      else if (outcome === "delivered") summary.delivered++;
      else if (outcome === "suppressed") summary.suppressed++;
      else if (outcome === "retried") summary.retried++;
      summary.results.push({ key: entry.key, outcome });
    }
    return summary;
  }

  /** Reorg: pending alerts for a removed event are corrected before they can
   * deliver; already-delivered ones get exactly one idempotent correction
   * entry (a delivered alert cannot be unsent). Re-running is a no-op. */
  async function correctForReorg(q: { eventId: string; removedBlockHash?: string | null; replacementEventId?: string | null; at?: number }) {
    const at = q.at ?? now();
    const out = { disabled: !enabled, corrected: 0, correctionsEnqueued: 0, replacementsEnqueued: 0, skipped: 0, duplicates: 0 };
    if (!enabled) return out;
    if (!boundedText(q.eventId) || (q.removedBlockHash != null && !/^0x[0-9a-f]{64}$/.test(q.removedBlockHash)))
      throw new Error("Invalid alert outbox input");
    for (const entry of await store.listByEvent(q.eventId)) {
      if (q.removedBlockHash && entry.blockHash && entry.blockHash !== q.removedBlockHash) { out.skipped++; continue; }
      if (entry.status === "suppressed" || entry.status === "corrected") { out.duplicates++; continue; }
      const wasDelivered = entry.status === "delivered";
      // Enqueue correction/replacement BEFORE settling corrected
      // (reaudit 15): settling first meant an enqueue failure
      // (e.g. correction id over the 512-char cap for a long
      // eventId) permanently lost the correction, since a rerun
      // sees "corrected" and skips. The correction id is a hash
      // of the original eventId, so it is always within cap and
      // still unique per original event.
      if (wasDelivered) {
        const suffix = q.removedBlockHash ?? entry.blockHash ?? "reorg";
        let correctionId = `${entry.eventId}:correction:${suffix}`;
        if (correctionId.length > 512) {
          let h = 5381;
          for (let i = 0; i < entry.eventId.length; i++)
            h = ((h << 5) + h + entry.eventId.charCodeAt(i)) >>> 0;
          correctionId = `correction:${h.toString(16)}:${suffix}`;
        }
        const r = await enqueue({
          userId: entry.userId, ruleVersion: entry.ruleVersion, channel: entry.channel,
          eventId: correctionId,
          payload: { kind: "correction", correctsEventId: entry.eventId, reason: "reorg-removed" },
        }, at);
        if (r.outcome === "enqueued") out.correctionsEnqueued++; else out.duplicates++;
      }
      if (q.replacementEventId) {
        const r = await enqueue({
          userId: entry.userId, ruleVersion: entry.ruleVersion, channel: entry.channel,
          eventId: q.replacementEventId,
          // Strip the original eventAtMs (reaudit 16): inheriting
          // it made drain suppress the replacement as stale.
          payload: { ...entry.payload, eventAtMs: undefined, replacesEventId: entry.eventId },
        }, at);
        if (r.outcome === "enqueued") out.replacementsEnqueued++; else out.duplicates++;
      }
      if (!await settle(entry, { status: "corrected", nextAttemptAt: null, reason: "reorg-removed" }, at)) { out.skipped++; continue; }
      out.corrected++;
    }
    return out;
  }
  return { enabled, enqueue, drain, correctForReorg };
}
export type AlertOutboxHost = ReturnType<typeof createAlertOutboxHost>;
