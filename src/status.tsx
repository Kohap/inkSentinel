import { useHealthSummary } from "./useHealthSummary";
// System Status page (Status kit, 2026-12-24) bound to real health
// evidence from getDataHealth — the same summary the footer strip reads.
// The kit's sample states, fixed clock and mock incidents are excluded:
// history bars come from retained hourly snapshots (no record where
// none exist), incidents are recorded snapshot gaps, and viewing this
// page never triggers a refresh.
import { useEffect, useState } from "react";

import { api, type ApiResponse } from "./api";
import "./status.css";

type Health = ApiResponse<typeof api, "getDataHealth">;
type Service = Health["services"][number];
type DayState = Health["history"][number]["states"]["feed"];

const SERVICE_LABEL: Record<Service["key"], string> = {
  feed: "Hookit data feed",
  ingestion: "Snapshot ingestion",
  scoring: "Scoring engine",
  monitor: "Hook Monitor inputs",
  alerts: "Sentinel Alerts inputs",
};

const STATE_LABEL: Record<Service["state"], string> = {
  operational: "Operational",
  delayed: "Delayed",
  stale: "Stale",
  unavailable: "Unavailable",
  unknown: "Unknown",
};

const HEADLINE: Record<Health["overall"], { title: string; sub: string }> = {
  operational: {
    title: "Snapshot inputs current",
    sub: "Recent snapshots are available. Alert processing and delivery are not independently verified.",
  },
  delayed: {
    title: "Refresh delayed",
    sub: "The latest hourly snapshot is behind schedule, or history is still collecting. Showing the last accepted data.",
  },
  stale: {
    title: "Data is stale",
    sub: "No fresh snapshot for over 75 minutes. Change detection waits for the next accepted snapshot; the last good data stays visible.",
  },
  unavailable: {
    title: "Service unavailable",
    sub: "A monitored check failed. See the individual service details below.",
  },
  unknown: {
    title: "Status unknown",
    sub: "No recent health evidence is on record, so current coverage cannot be confirmed.",
  },
};

const DAY_LABEL: Record<DayState, string> = {
  operational: "Operational",
  delayed: "Delayed",
  outage: "Major data gap",
  none: "No record",
};

export function fmtUtc(sec: number): string {
  if (!sec) return "Unknown";
  const d = new Date(sec * 1000);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} · ${hh}:${mm} UTC`;
}

function ageLabel(fromSec: number, nowSec: number): string {
  if (!fromSec) return "Unknown";
  const mins = Math.max(0, Math.floor((nowSec - fromSec) / 60));
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ${mins % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

function dayLabel(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
}

function Dot({ state }: { state: Service["state"] | DayState }) {
  return <i aria-hidden="true" className={`st-dot st-${state}`} />;
}

export function StatusPage({ onScan }: { onScan: () => void }) {
  const health = useHealthSummary();
  const [days, setDays] = useState<7 | 14 | 30>(14);
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) setTick((t) => t + 1);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const h = health.data;
  const nowSec = Math.floor(Date.now() / 1000);

  if (!h) {
    return (
      <div className="st-page">
        <section className="st-hero" aria-busy={health.isPending}>
          <p className="st-kicker">INK 57073 / HOURLY SNAPSHOTS</p>
          <h1>System status</h1>
          {health.isPending ? (
            <p role="status" className="st-headsub">Checking recorded health evidence…</p>
          ) : (
            <>
              <p role="alert" className="st-headsub">
                <Dot state="unknown" /> Status unknown — the health summary could not be
                loaded, so current coverage cannot be confirmed.
              </p>
              <button type="button" className="st-retry"
                onClick={() => void health.refetch()}>
                Try again
              </button>
            </>
          )}
        </section>
      </div>
    );
  }

  const headline = HEADLINE[h.overall] ?? { title: "Status unknown", sub: "No recent health evidence is on record." };
  const history = h.history.slice(-days);
  const coverage = h.coverage;
  const coveragePct = coverage.denominator > 0
    ? (coverage.matched / coverage.denominator) * 100 : 0;
  const metrics: [string, string][] = [
    ["Last good snapshot", h.lastCapturedAt ? fmtUtc(h.lastCapturedAt) : "None yet"],
    ["Snapshot age", ageLabel(h.lastCapturedAt, nowSec)],
    ["Launches tracked", h.launchesTracked ? h.launchesTracked.toLocaleString() : "—"],
    ["Scoring version", `v${h.scoringVersion}`],
  ];

  return (
    <div className="st-page">
      <section className="st-hero">
        <div className="st-signal" aria-hidden="true" />
        <p className="st-kicker">
          INK {h.chainId} / HOURLY SNAPSHOTS / EVALUATED {fmtUtc(h.evaluatedAt)}
        </p>
        <h1>System status</h1>
        <div aria-live="polite">
          <p className="st-headline">
            <Dot state={h.overall} /> {headline.title}
          </p>
          <p className="st-headsub">{headline.sub}</p>
          <p className="st-headsub">
            Last successful snapshot {fmtUtc(h.lastCapturedAt)}
            {h.lastAttemptAt > 0 && (
              <> · last attempt {fmtUtc(h.lastAttemptAt)}
                {h.lastAttemptFailed ? " (failed)" : ""}</>
            )}
            {h.running ? " · refresh running now" : ""}
            {" "}· {h.hoursTracked} hourly snapshots retained ({h.retentionDays} days)
          </p>
        </div>
      </section>

      <dl className="st-metrics">
        {metrics.map(([label, value]) => (
          <div key={label} className="st-metric">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>

      <div className="st-layout">
        <section aria-label="Service history">
          <div className="st-spread">
            <h2>Service history</h2>
            <div className="st-period" role="group" aria-label="History window">
              {([7, 14, 30] as const).map((d) => (
                <button key={d} type="button" aria-pressed={days === d}
                  onClick={() => setDays(d)}>
                  {d}D
                </button>
              ))}
            </div>
          </div>
          <p className="st-desc">
            Select a service for details. Each bar is one UTC day from retained
            hourly snapshots; grey means no record, never assumed uptime.
            Retention is {h.retentionDays} days, so older days in a 30-day
            window show as no record.
          </p>
          <div>
            {h.services.map((service) => {
              const exceptions = history
                .filter((day) => day.states[service.key] !== "operational")
                .map((day) =>
                  `${dayLabel(day.date)} · ${DAY_LABEL[day.states[service.key]]}${day.partial ? " (partial day)" : ""}`);
              return (
                <details key={service.key} className="st-service">
                  <summary>
                    <span className="st-rowhead">
                      <span>{SERVICE_LABEL[service.key]}</span>
                      <span className={`st-state st-text-${service.state}`}>
                        <Dot state={service.state} />{STATE_LABEL[service.state]}
                      </span>
                    </span>
                    <span className="st-bars" aria-hidden="true">
                      {history.map((day) => (
                        <span key={day.date}
                          className={`st-bar st-${day.states[service.key]}`}
                          title={`${dayLabel(day.date)} · ${DAY_LABEL[day.states[service.key]]}`} />
                      ))}
                    </span>
                  </summary>
                  <p>{service.detail}</p>
                  <p>
                    Evidence {fmtUtc(service.evidenceAt)}. {days} days through{" "}
                    {dayLabel(history[history.length - 1]?.date ?? "")} UTC, including
                    today (partial).{" "}
                    {exceptions.length > 0
                      ? exceptions.join(" / ")
                      : "No recorded disruptions in this window."}
                  </p>
                </details>
              );
            })}
          </div>
          <p className="st-legend">
            <span><Dot state="operational" />Operational</span>
            <span><Dot state="delayed" />Delayed</span>
            <span><Dot state="outage" />Major data gap</span>
            <span><Dot state="none" />No record</span>
          </p>
        </section>

        <div>
          <section className="st-panel" aria-label="Address overlap">
            <h3>Address overlap</h3>
            {coverage.denominator > 0 && coverage.comparedTo > 0 ? (
              <>
                <p>
                  Latest hourly comparison, {fmtUtc(coverage.comparedFrom)} →{" "}
                  {fmtUtc(coverage.comparedTo)}
                </p>
                <p className="st-big">{coveragePct.toFixed(1)}%</p>
                <div aria-hidden="true" className="st-track">
                  <div style={{ width: `${coveragePct}%` }} />
                </div>
                <div className="st-spread">
                  <span>In both snapshots</span>
                  <b>{coverage.matched.toLocaleString()} / {coverage.denominator.toLocaleString()}</b>
                </div>
                <div className="st-spread">
                  <span>Only in latest</span><b>{coverage.newInLatest.toLocaleString()}</b>
                </div>
                <div className="st-spread">
                  <span>Absent from latest</span>
                  <b>{coverage.missingFromLatest.toLocaleString()}</b>
                </div>
                <div className="st-spread">
                  <span>Fee unknown in one snapshot</span>
                  <b>{coverage.feeUnknown.toLocaleString()}</b>
                </div>
              </>
            ) : (
              <p>
                Coverage unavailable until two hourly snapshots can be compared.
                {h.firstSnapshotAt > 0
                  ? ` First snapshot ${fmtUtc(h.firstSnapshotAt)}.`
                  : ""}
              </p>
            )}
            <div className="st-spread">
              <span>Assessment coverage</span>
              <b>{coverage.complete.toLocaleString()} complete ·{" "}
                {coverage.partial.toLocaleString()} partial ·{" "}
                {coverage.insufficient.toLocaleString()} insufficient</b>
            </div>
            {coverage.raw != null && (
              <p className="st-small">
                Last accepted feed: {coverage.raw.toLocaleString()} reported,{" "}
                {(coverage.published ?? 0).toLocaleString()} published,{" "}
                {(coverage.excluded ?? 0).toLocaleString()} excluded by validation,{" "}
                {(coverage.duplicates ?? 0).toLocaleString()} duplicates,{" "}
                {(coverage.conflicts ?? 0).toLocaleString()} conflicting records quarantined.
              </p>
            )}
          </section>

          <section className="st-panel" aria-label="Incident log">
            <h3>Incident log</h3>
            {h.incidents.length === 0 ? (
              <p>
                No snapshot gaps of 3+ hours and no failing refresh in the
                retained {h.retentionDays}-day history. There is no separate
                incident record before retention, so earlier incidents are
                unknown rather than assumed absent.
              </p>
            ) : (
              h.incidents.map((incident) => (
                <details key={incident.id} className="st-incident"
                  open={incident.endedAt === 0}>
                  <summary>
                    {incident.kind === "gap"
                      ? `Snapshot gap · ${incident.missingHours} missing hours`
                      : "Refresh failing"}
                    <small>
                      {fmtUtc(incident.startedAt)} ·{" "}
                      {incident.endedAt ? `recovered ${fmtUtc(incident.endedAt)}` : "ongoing"}
                    </small>
                  </summary>
                  <p>{incident.detail}</p>
                </details>
              ))
            )}
            <p className="st-small">
              Incidents describe InkSentinel data collection only. They are
              separate from token risk and never imply a launch is safe or unsafe.
            </p>
          </section>
        </div>
      </div>

      <section className="st-policy" aria-label="How status is calculated">
        <details>
          <summary>How is status calculated?</summary>
          <p>
            From recorded evidence only: accepted hourly snapshot times, the
            last refresh attempt and whether it failed, comparison counts
            between the two latest snapshots, and a live scoring self-check
            on a known reference input. A snapshot older than 35 minutes is
            delayed; older than 75 minutes is stale. Unavailable is claimed
            only when refresh attempts are confirmed failing with no recent
            success. Missing evidence is unknown. A daily bar shows the most
            severe observed gap for the day. Three consecutive hours missing or under half the expected snapshots indicate a major data gap. This does not prove a service outage. Today is partial. Grey is
            missing evidence. Viewing this page never triggers a refresh,
            and a healthy feed never establishes token safety.
          </p>
        </details>
        <details>
          <summary>Data sources &amp; scoring versions</summary>
          <p>
            {h.source}. Snapshots are hourly, retained {h.retentionDays} days,
            and a failed or malformed feed never replaces the last good
            snapshot. The scanner uses a descriptive risk index (scoring
            v{h.scoringVersion}); historical reports keep their own version.
            Hook Monitor and Sentinel Alerts derive from the same accepted
            snapshots — there is no separate delivery log, and pending
            Evolve decisions are not reported by the feed, so they are shown
            as unavailable rather than guessed.
          </p>
          <p>
            <a href="https://www.hookit.fun/docs" target="_blank" rel="noreferrer">
              Hookit documentation ↗
            </a>{" "}
            ·{" "}
            <a href="https://explorer.inkonchain.com/" target="_blank" rel="noreferrer">
              Ink explorer ↗
            </a>
          </p>
        </details>
      </section>

      <button type="button" className="st-retry" onClick={onScan}>
        Open the scanner
      </button>
    </div>
  );
}
