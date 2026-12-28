// Backend-controlled launch config + server-time sync, shared by the
// token page and footer so every placement shows the same state. The
// device clock alone is never trusted: offsets come from getTokenLaunch,
// stale samples stop being trusted, and failure falls back to PENDING.
import { useEffect, useRef, useState } from "react";

import {
  PENDING_LAUNCH_CONFIG, estimateServerNow,
  type LaunchConfig, type TimeSample,
} from "../shared/tokenLaunch";
import { api } from "./api";

interface LaunchSync { config: LaunchConfig; sample: TimeSample | null }
// Header/footer/page share one sync: placements never disagree and the
// backend sees one pull per minute, not one per placement.
let shared: LaunchSync = { config: PENDING_LAUNCH_CONFIG, sample: null };
let inflight: Promise<LaunchSync> | null = null;
async function pullShared(force = false): Promise<LaunchSync> {
  const age = shared.sample?.receivedMonoMs !== undefined
    ? performance.now() - shared.sample.receivedMonoMs
    : shared.sample ? Date.now() - shared.sample.receivedLocalMs : Infinity;
  if (age < 30_000 && !force) return shared;
  // Focus/visibility/online storms must not spam the backend.
  if (force && age < 10_000) return shared;
  if (!inflight) {
    const sent = Date.now();
    const sentMono = performance.now();
    inflight = api.getTokenLaunch().then((res) => {
      if (res?.config && typeof res.serverNowMs === "number") {
        shared = {
          config: res.config as LaunchConfig,
          sample: {
            serverMs: res.serverNowMs, sentLocalMs: sent,
            receivedLocalMs: Date.now(),
            sentMonoMs: sentMono, receivedMonoMs: performance.now(),
          },
        };
      }
      return shared;
    }).catch(() => shared).finally(() => { inflight = null; });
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
      if (second !== undefined) window.clearInterval(second);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, [sync.config.state, sync.config.countdownVisible]);

  return {
    ...sync,
    serverNow: estimateServerNow(sync.sample, Date.now(), 5 * 60_000, performance.now()),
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
  // Same capture, different revision (e.g. rescore): accept once.
  return next.capturedAt === prev.capturedAt && next.revision !== prev.revision;
}

let knownRevision: PublicationRevision | null = null;
let revisionSeq = 0;
let revisionInflight: Promise<void> | null = null;
let lastRevisionCheckMs = 0;

export function checkPublicationRevision(
  onChange: (next: PublicationRevision) => void,
  force = false,
): Promise<void> {
  const now = Date.now();
  if (revisionInflight) return revisionInflight;
  if (!force && now - lastRevisionCheckMs < 10_000) return Promise.resolve();
  lastRevisionCheckMs = now;
  const seq = ++revisionSeq;
  revisionInflight = api.getPublicationRevision()
    .then((res) => {
      if (seq !== revisionSeq) return; // superseded check: ignore
      const next = res as PublicationRevision | null;
      if (!acceptPublicationRevision(knownRevision, next)) return;
      const first = knownRevision === null;
      knownRevision = next;
      // First sighting only records the baseline; the queries that
      // just loaded are already on (or converging to) it.
      if (!first && next) onChange(next);
    })
    .catch(() => { /* keep last good publication; next check retries */ })
    .finally(() => { revisionInflight = null; });
  return revisionInflight;
}

export function usePublicationSync(
  onChange: (next: PublicationRevision) => void,
  routeKey: string,
): void {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    const check = (force = false) => {
      if (!document.hidden) {
        void checkPublicationRevision((next) => onChangeRef.current(next), force);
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
      void checkPublicationRevision((next) => onChangeRef.current(next));
    }
  }, [routeKey]);
}
