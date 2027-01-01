// Backend-controlled launch config + server-time sync, shared by the
// token page and footer so every placement shows the same state. The
// device clock alone is never trusted: offsets come from getTokenLaunch,
// stale samples stop being trusted, and failure falls back to PENDING.
import { useEffect, useRef, useState } from "react";

import {
  PENDING_LAUNCH_CONFIG, acceptLaunchConfig, estimateServerNow,
  type LaunchConfig, type TimeSample,
} from "../shared/tokenLaunch";
import { api } from "./api";

export type LaunchSyncStatus = "loading" | "ready" | "unavailable";
interface LaunchSync {
  config: LaunchConfig; sample: TimeSample | null;
  status: LaunchSyncStatus;
}
// Header/footer/page share one sync: placements never disagree and the
// backend sees one pull per minute, not one per placement. Starts
// UNAVAILABLE (loading), never pending: pending is an announced state,
// not a placeholder for "not fetched yet".
let shared: LaunchSync = {
  config: PENDING_LAUNCH_CONFIG, sample: null, status: "loading",
};
let inflight: Promise<LaunchSync> | null = null;
async function pullShared(force = false): Promise<LaunchSync> {
  const age = shared.sample?.receivedMonoMs !== undefined
    ? performance.now() - shared.sample.receivedMonoMs
    : shared.sample ? Date.now() - shared.sample.receivedLocalMs : Infinity;
  if (age < 30_000 && !force && shared.status === "ready") return shared;
  // Focus/visibility/online storms must not spam the backend.
  if (force && age < 10_000 && shared.status === "ready") return shared;
  if (!inflight) {
    const sent = Date.now();
    const sentMono = performance.now();
    inflight = api.getTokenLaunch().then((res) => {
      if (res?.status === "unavailable") {
        // Server cannot vouch for the record: close every gate now
        // rather than keep showing the last good live state.
        shared = { ...shared, status: "unavailable" };
        return shared;
      }
      // Revision guard: older/invalid/same-revision-different configs
      // never replace the last good record.
      const accepted = res?.config
        ? acceptLaunchConfig(shared.config, res.config) : null;
      if (accepted && typeof res.serverNowMs === "number") {
        shared = {
          config: accepted, status: "ready",
          sample: {
            serverMs: res.serverNowMs, sentLocalMs: sent,
            receivedLocalMs: Date.now(),
            sentMonoMs: sentMono, receivedMonoMs: performance.now(),
          },
        };
      } else if (shared.status !== "ready") {
        shared = { ...shared, status: "unavailable" };
      }
      return shared;
    }).catch(() => {
      if (shared.status === "loading")
        shared = { ...shared, status: "unavailable" };
      return shared;
    }).finally(() => { inflight = null; });
  }
  return inflight;
}

/** Fetch config + server time; resync on focus/visibility and each minute.
 *  Browser sleep, tab switching and network loss therefore self-heal, and
 *  a stale sample stops being trusted instead of drifting. */
export function useLaunchSync(): LaunchSync & { serverNow: number | null } {
  const [sync, setSync] = useState<LaunchSync>(shared);
  const [, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    const pull = async (force = false) => {
      const next = await pullShared(force);
      if (alive) setSync(next);
    };
    void pull();
    const minute = window.setInterval(() => void pull(true), 60_000);
    // Reaudit 8: rerender every 30s in every state so the
    // 5-minute stale-sample cutoff actually fires while pulls
    // keep failing or the tab is offline. Without this tick a
    // ready record kept live gates open indefinitely offline.
    const staleTick = window.setInterval(
      () => setTick((t) => t + 1), 30_000);
    // Tick each second only while a countdown is actually counting;
    // pending/delayed/paused/live placements must not rerender forever.
    const counting = (sync.config.state === "scheduled" || sync.config.state === "delayed")
      && sync.config.countdownVisible;
    const second = counting
      ? window.setInterval(() => setTick((t) => t + 1), 1_000)
      : undefined;
    const wake = () => { if (!document.hidden) void pull(true); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    return () => {
      alive = false;
      window.clearInterval(minute);
      window.clearInterval(staleTick);
      if (second !== undefined) window.clearInterval(second);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, [sync.config.state, sync.config.countdownVisible]);

  return {
    ...sync,
    // Unavailable/loading yields no trusted time, so every placement
    // derives the unavailable state with all gates closed. A ready
    // record whose sample goes stale does the same after 5 minutes.
    serverNow: sync.status === "ready"
      ? estimateServerNow(sync.sample, Date.now(), 5 * 60_000, performance.now())
      : null,
  };
}


/* ------------------------------------------------ publication sync
 * Silent client/backend consistency (2026-12-28 audit: Alerts
 * advanced to a new snapshot while Scanner kept serving the old
 * board until reload). A lightweight revision check runs on focus,
 * reconnect, route change and every 45s while visible; a changed
 * revision invalidates the data queries so every surface converges
 * on the same publication without a manual reload. This is backend
 * sync only: no status/freshness UI is rendered from it (the owner
 * removed internal status from the frontend). Out-of-order or
 * older responses never win. */
export interface PublicationRevision {
  revision: string;
  capturedAt: number; // unix seconds, latest accepted capture
  fetchedAt?: number;
  scoringVersion?: string;
}

export function acceptPublicationRevision(
  prev: PublicationRevision | null,
  next: PublicationRevision | null | undefined,
): boolean {
  if (!next || typeof next.revision !== "string" || !next.revision) return false;
  if (!Number.isFinite(next.capturedAt) || next.capturedAt <= 0) return false;
  if (!prev) return true;
  if (next.capturedAt > prev.capturedAt) return true;
  if (next.capturedAt < prev.capturedAt) return false;
  // Same capture: the refresh publishes snapshots before meta, so
  // fetchedAt (and with it audit counts / ETH price / scoring
  // version) can land after the revision first appears. A newer
  // fetchedAt is a newer publication even at the same capturedAt;
  // ignoring it left the board serving pre-meta stats until its
  // own interval happened to refetch.
  const prevFetched = Number.isFinite(prev.fetchedAt) ? prev.fetchedAt! : 0;
  const nextFetched = Number.isFinite(next.fetchedAt) ? next.fetchedAt! : 0;
  // Older same-capture response (reaudit 12): a different revision
  // string does not make a stale fetchedAt newer. Without this, an
  // out-of-order reply could roll the board back to pre-meta stats.
  if (nextFetched < prevFetched) return false;
  if (nextFetched > prevFetched) return true;
  if (nextFetched >= prevFetched && next.scoringVersion && prev.scoringVersion
      && next.scoringVersion !== prev.scoringVersion) return true;
  // Same capture, different revision (e.g. rescore): accept once.
  return next.revision !== prev.revision;
}

let knownRevision: PublicationRevision | null = null;
let revisionSeq = 0;
let revisionInflight: Promise<void> | null = null;
let lastRevisionCheckMs = 0;
// Callers that arrive while a check is in flight (reaudit 12):
// returning the shared promise dropped their loaded/onChange, so
// a surface that mounted mid-check could stay on the old board.
// Every caller subscribes and is evaluated against the response.
let revisionSubscribers: {
  onChange: (next: PublicationRevision) => void;
  loaded: PublicationRevision | null;
}[] = [];

export function checkPublicationRevision(
  onChange: (next: PublicationRevision) => void,
  force = false,
  loaded: PublicationRevision | null = null,
): Promise<void> {
  const now = Date.now();
  if (revisionInflight) {
    revisionSubscribers.push({ onChange, loaded });
    return revisionInflight;
  }
  if (!force && now - lastRevisionCheckMs < 10_000) return Promise.resolve();
  lastRevisionCheckMs = now;
  const seq = ++revisionSeq;
  revisionSubscribers = [{ onChange, loaded }];
  revisionInflight = api.getPublicationRevision()
    .then((res) => {
      if (seq !== revisionSeq) return; // superseded check: ignore
      const next = res as PublicationRevision | null;
      if (!next || typeof next.revision !== "string" || !next.revision) return;
      const accepted = acceptPublicationRevision(knownRevision, next);
      const first = knownRevision === null;
      if (accepted) knownRevision = next;
      // First sighting is not automatically a baseline: a board
      // query that started before a publish can land after it, and
      // recording the new revision without invalidating served the
      // old board until reload/interval. Compare against what is
      // actually loaded; that also retries on later polls while a
      // surface is still behind (e.g. its refetch failed), instead
      // of treating the recorded revision as converged.
      for (const { onChange, loaded } of revisionSubscribers) {
        const behindLoaded = loaded != null
          && acceptPublicationRevision(loaded, next);
        if (behindLoaded || (!first && accepted)) onChange(next);
      }
    })
    .catch(() => { /* keep last good publication; next check retries */ })
    .finally(() => {
      revisionInflight = null;
      revisionSubscribers = [];
    });
  return revisionInflight;
}

export function usePublicationSync(
  onChange: (next: PublicationRevision) => void,
  routeKey: string,
  loaded: PublicationRevision | null = null,
): void {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  useEffect(() => {
    const check = (force = false) => {
      if (!document.hidden) {
        void checkPublicationRevision(
          (next) => onChangeRef.current(next), force, loadedRef.current,
        );
      }
    };
    check();
    const poll = window.setInterval(() => check(), 45_000);
    const wake = () => check(true);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, []);
  // Route change: re-check (throttled inside) so navigating to a
  // surface after a publication cannot serve the previous one.
  useEffect(() => {
    if (!document.hidden) {
      void checkPublicationRevision(
        (next) => onChangeRef.current(next), false, loadedRef.current,
      );
    }
  }, [routeKey]);
}
