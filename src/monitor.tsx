// Monitoring UI: hourly-snapshot timeline, alerts, hook monitor, creator
// passport and shareable reports. All data comes from server actions over
// stored hourly snapshots, changes are detected between hourly captures,
// never presented as real-time.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity, ArrowRight, Bell, Copy, Download, FileText, Trash2, X,
} from "lucide-react";
import {
  CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { actionFields } from "./fieldsShim";
import type { Actions } from "./contract";
import { api, clearAlertIntent, readAlertIntent, saveAlertIntent, serverNow, type ApiResponse } from "./api";
import { TokenLogo } from "./logo";
import { acquireModal, isTopModal } from "./modalStack";
import "./radar.css";
import { ageLabel } from "../shared/age";
import {
  RULE_PRESETS, UNVERIFIED_REASON_LABEL, liquidityRuleText,
  matchesLaunchSearch, radarViewState, summarizeRule,
  type RuleConfig, type RulePreset,
} from "../shared/monitor";

const FIELDS = actionFields<Actions>();

/* Alerts kit (2026-12-24) reversible flag: false restores the previous
   single-column feed layout. Data, rules and read state are unaffected. */
const ALERTS_KIT = true;

type Alerts = ApiResponse<typeof api, "getAlerts">;
type GroupedEvent = Alerts["alerts"][number];
type MonitorEvent = GroupedEvent["reasons"][number];
type SnapshotMeta = Alerts["snapshot"];
type Detail = ApiResponse<typeof api, "getLaunch">;

const btnBase = "inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-lg px-4 py-2 text-sm font-medium tracking-[-0.01em] transition-[background-color,color,border-color] duration-150 ease-out disabled:pointer-events-none disabled:opacity-50";
const btnDark = `${btnBase} bg-[var(--solid-bg)] text-[var(--solid-fg)] hover:bg-[var(--solid-hover)]`;
const btnOutline = `${btnBase} border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] hover:border-[var(--text)] hover:bg-[var(--surface-2)]`;
const btnGhost = `${btnBase} text-[var(--dim)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]`;

export function usd(n: number): string {
  if (!Number.isFinite(n)) return "unknown";
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `$${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(2)}k`;
  return `$${n.toFixed(0)}`;
}

export function shortAddr(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function fmtTime(unixSec: number): string {
  if (!unixSec || !Number.isFinite(unixSec)) return "-";
  const d = new Date(unixSec * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${hh}:${mm} UTC`;
}

// Owner removed the always-on internal status line. Past the
// published 45-minute healthy band a snapshot's age is product
// information, not status: label it on every data surface with
// the same 45/60/90 bands as the board stamp and /status, so
// frozen numbers never read as live and surfaces never disagree.
export function SnapshotLine({ snapshot }: { snapshot: SnapshotMeta | undefined }) {
  const capturedAt = snapshot?.lastCapturedAt ?? 0;
  if (!capturedAt) return null;
  const ageSec = Math.floor(serverNow() / 1000) - capturedAt;
  if (ageSec <= 45 * 60) return null;
  const band = ageSec <= 60 * 60 ? "Delayed"
    : ageSec <= 90 * 60 ? "Stale" : "Critical";
  const age = ageSec >= 86400
    ? `${(ageSec / 86400).toFixed(1)} days`
    : ageSec >= 7200
      ? `${(ageSec / 3600).toFixed(1)} hours`
      : `${Math.round(ageSec / 60)} minutes`;
  return (
    <p role="status" className="text-xs text-[var(--amber)]">
      {band}: snapshot {fmtTime(capturedAt)} ({age} old). Numbers do not
      update until the next snapshot publishes.
    </p>
  );
}

const SEVERITY_COLOR: Record<MonitorEvent["severity"], string> = {
  info: "var(--purple-text)", warn: "var(--amber)", alert: "var(--red)",
};

export function EventList({ events, onOpen, emptyText }: {
  events: MonitorEvent[];
  onOpen: (address: string) => void;
  emptyText: string;
}) {
  if (events.length === 0) {
    return <p className="py-4 text-sm leading-relaxed text-[var(--dim)]">{emptyText}</p>;
  }
  return (
    <div className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
      {events.map((e, i) => (
        <button key={`${e.address}-${e.at}-${e.kind}-${i}`} type="button"
          onClick={() => onOpen(e.address)}
          aria-label={`${e.name}: ${e.title}. Open launch.`}
          className="flex min-h-11 w-full items-start gap-3 py-3 text-left transition-colors duration-150 hover:bg-[var(--bg-2)]">
          <span aria-hidden className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
            style={{ background: SEVERITY_COLOR[e.severity] }} />
          <TokenLogo address={e.address} ticker={e.ticker} size={30} />
          <span className="min-w-0 flex-1">
            <span className="block break-words text-sm font-medium [overflow-wrap:anywhere]">
              {e.name} <span className="font-mono text-xs text-[var(--dim)]">${e.ticker}</span>
              {": "}{e.title}
            </span>
            <span className="mt-0.5 block break-words text-[13px] leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">{e.detail}</span>
          </span>
          <span className="shrink-0 font-mono text-[11px] text-[var(--faint)]">{fmtTime(e.at)}</span>
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------ timeline (detail sheet) */

export function TimelineSection({ detail, onOpen }: {
  detail: Detail;
  onOpen: (address: string) => void;
}) {
  const points = detail.timeline;
  // Unverified liquidity-discontinuity points are evidence, not chart
  // data: null breaks both lines at that capture instead of drawing a
  // spike, and the ranges below use verified points only.
  const verified = points.filter((p) => p.verification !== "unverified");
  const unverified = points.filter((p) => p.verification === "unverified");
  // Trim unverified points at either end: the axis must start at
  // the first verified capture, not at an excluded print. Interior
  // unverified points stay as null breaks (no interpolation).
  const firstVerifiedIdx = points.findIndex((p) => p.verification !== "unverified");
  const lastVerifiedIdx = points.length - 1
    - [...points].reverse().findIndex((p) => p.verification !== "unverified");
  const chartPoints = firstVerifiedIdx >= 0
    ? points.slice(firstVerifiedIdx, lastVerifiedIdx + 1) : [];
  const data = chartPoints.map((p) => ({
    label: fmtTime(p.at),
    score: p.verification === "unverified" ? null : p.score,
    liquidity: p.verification === "unverified" ? null : p.liquidity,
  }));
  const first = verified[0];
  const last = verified[verified.length - 1];
  return (
    <section id="risk-timeline" className="scroll-mt-4 px-5 py-6 sm:px-8" aria-label="Hourly timeline">
      <h3 className="flex items-center gap-2 text-[15px] font-semibold tracking-[-0.015em]">
        <Activity className="h-4 w-4" aria-hidden /> Hourly timeline
      </h3>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        Risk index and liquidity from hourly snapshots
        {verified.length > 1 && first && last
          ? <> · {verified.length} verified captures, {fmtTime(first.at)} → {fmtTime(last.at)}</>
          : ""}.
      </p>
      {verified.length > 1 && first && last ? (
        <>
          <div className="mt-3" role="img"
            aria-label={`Risk index moved from ${first.score} (${first.coverage} coverage) to ${last.score} (${last.coverage} coverage) across ${verified.length} verified hourly snapshots; liquidity ${usd(first.liquidity)} to ${usd(last.liquidity)}.${unverified.length ? ` ${unverified.length} unverified discontinuity snapshot${unverified.length === 1 ? "" : "s"} excluded from the chart.` : ""}`}>
            <ResponsiveContainer width="100%" height={180}>
              <LineChart data={data} margin={{ top: 6, right: 6, bottom: 0, left: -18 }}>
                <CartesianGrid stroke="var(--border)" vertical={false} />
                <XAxis dataKey="label" tick={{ fill: "var(--faint)", fontSize: 10 }}
                  axisLine={{ stroke: "var(--border)" }} tickLine={false}
                  interval="preserveStartEnd" minTickGap={60} />
                <YAxis yAxisId="score" domain={[0, 100]}
                  tick={{ fill: "var(--faint)", fontSize: 11, fontFamily: "var(--font-mono)" }}
                  axisLine={false} tickLine={false} />
                <YAxis yAxisId="liq" orientation="right" hide />
                <Tooltip
                  contentStyle={{
                    background: "var(--surface)", border: "1px solid var(--border)",
                    borderRadius: 8, color: "var(--text)", fontSize: 12,
                  }}
                  formatter={(value: unknown, name: string) =>
                    typeof value !== "number" ? ["Unverified", name]
                      : name === "Risk index" ? [value, name] : [usd(value), name]} />
                <Line yAxisId="score" type="linear" dataKey="score" name="Risk index"
                  stroke="var(--purple-text)" strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line yAxisId="liq" type="linear" dataKey="liquidity" name="Liquidity"
                  stroke="var(--emerald)" strokeWidth={1.5} strokeDasharray="4 3"
                  dot={false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <p className="mt-1 flex flex-wrap gap-x-4 text-xs text-[var(--dim)]">
            <span><span aria-hidden className="mr-1 inline-block h-0.5 w-4 align-middle" style={{ background: "var(--purple-text)" }} />Risk index {first.score} ({first.coverage} coverage) → {last.score} ({last.coverage} coverage)</span>
            <span><span aria-hidden className="mr-1 inline-block h-0.5 w-4 align-middle" style={{ background: "var(--emerald)" }} />Liquidity (Hookit pool, USD converted) {usd(first.liquidity)} → {usd(last.liquidity)}</span>
          </p>
        </>
      ) : (
        <p className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--bg-2)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--dim)]">
          {last
            ? <>Only one verified capture so far ({fmtTime(last.at)}, index {last.score}, {last.coverage} coverage).</>
            : "No verified captures yet."}
          {" "}The timeline builds as hourly snapshots accumulate, nothing is backfilled or estimated.
        </p>
      )}
      {unverified.length > 0 && (
        <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--bg-2)] px-3.5 py-2.5">
          <p className="text-xs font-medium text-[var(--text)]">
            Unverified snapshot{unverified.length === 1 ? "" : "s"} excluded from the chart
          </p>
          <ul className="mt-1 space-y-1 text-xs leading-relaxed text-[var(--dim)]">
            {unverified.map((p) => (
              <li key={p.at}>
                {fmtTime(p.at)}, reported Hookit pool liquidity (USD converted) {usd(p.liquidity)}, index {p.score} ({p.coverage} coverage), marked unverified
                {p.unverifiedReason ? <>: {UNVERIFIED_REASON_LABEL[p.unverifiedReason]}</> : ""}.
              </li>
            ))}
          </ul>
        </div>
      )}
      {detail.launch?.liquidityBasis?.verificationState === "unverified" && (
        <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
          {detail.launch.liquidityBasis.ruleText}{" "}
          Observed {detail.launch.liquidityBasis.observedCount} of{" "}
          {detail.launch.liquidityBasis.requiredCount} required captures over{" "}
          {(detail.launch.liquidityBasis.elapsedSec / 3600).toFixed(1)}h
          {detail.launch.liquidityBasis.pending.length
            ? <>; pending: {detail.launch.liquidityBasis.pending.join(", ")}</>
            : null}.
        </p>
      )}
      {detail.events.length > 0 && (
        <div className="mt-4">
          <h4 className="text-sm font-medium">Detected changes</h4>
          <EventList events={detail.events} onOpen={onOpen}
            emptyText="No band, fee, hook or large liquidity changes detected yet." />
        </div>
      )}
      <div className="mt-3"><SnapshotLine snapshot={detail.snapshot} /></div>
    </section>
  );
}

/* ------------------------------------------------ share report buttons */

function downloadMarkdown(filename: string, markdown: string) {
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ReportButtons({ address, ticker, canSave, onToast, menu = false }: {
  address: string;
  ticker: string;
  canSave: boolean;
  onToast: (msg: string) => void;
  /** Stacked full-width items for the detail drawer's overflow menu. */
  menu?: boolean;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const filename = `inksentinel-${ticker.replace(/[^a-z0-9_-]/gi, "") || "launch"}-report.md`;
  const timedOut = (err: unknown) =>
    err instanceof Error && err.message.includes("timed out");
  const copy = useMutation({
    mutationFn: () => api.reportMarkdown({ address }),
    onSuccess: async (r) => {
      try {
        // Clipboard writes can hang when the tab loses focus; never
        // leave the menu pending on one.
        await Promise.race([
          navigator.clipboard.writeText(r.markdown),
          new Promise((_, reject) =>
            window.setTimeout(() => reject(new Error("clipboard timeout")), 5_000)),
        ]);
        setError("");
        onToast("Report copied: paste it anywhere.");
      } catch {
        setError("Copy was blocked here. Use Download instead.");
      }
    },
    onError: (err) => setError(timedOut(err)
      ? "Building the report timed out. Try again."
      : "Report could not be built. Try again."),
  });
  const download = useMutation({
    mutationFn: () => api.reportMarkdown({ address }),
    onSuccess: (r) => { setError(""); downloadMarkdown(filename, r.markdown); },
    onError: (err) => setError(timedOut(err)
      ? "Building the report timed out. Try again."
      : "Report could not be built. Try again."),
  });
  const save = useMutation({
    mutationFn: () => api.saveReport({ address }),
    onSuccess: () => {
      setError("");
      onToast("Report saved to Alerts & reports.");
      void queryClient.invalidateQueries({ queryKey: ["reports"] });
    },
    onError: (err) => setError(timedOut(err)
      ? "Save timed out. Check Alerts & reports before retrying, it may have saved."
      : "Report could not be saved. Try again."),
  });
  const busy = copy.isPending || download.isPending || save.isPending;
  const item = menu
    ? `${btnGhost} w-full justify-start px-3 text-[var(--text)]`
    : btnOutline;
  return (
    <div>
      <div className={menu ? "flex flex-col" : "flex flex-wrap gap-2"}>
        <button type="button" aria-disabled={busy || undefined} onClick={() => { if (!busy) copy.mutate(); }} className={item}>
          <Copy className="h-4 w-4" aria-hidden /> {copy.isPending ? "Building…" : "Copy report"}
        </button>
        <button type="button" aria-disabled={busy || undefined} onClick={() => { if (!busy) download.mutate(); }} className={item}>
          <Download className="h-4 w-4" aria-hidden /> {download.isPending ? "Building…" : "Download .md"}
        </button>
        {canSave && (
          <button type="button" aria-disabled={busy || undefined} onClick={() => { if (!busy) save.mutate(); }} className={item}>
            <FileText className="h-4 w-4" aria-hidden /> {save.isPending ? "Saving…" : "Save report"}
          </button>
        )}
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-[var(--red)]">{error}</p>}
    </div>
  );
}

/* ------------------------------------------------ hook monitor */

export function HookMonitorPanel({ onOpen }: { onOpen: (address: string) => void }) {
  const monitor = useQuery({
    queryKey: ["monitor"],
    queryFn: () => api.getMonitor({}), refetchInterval: 60_000,
    staleTime: 60_000,
  });
  const m = monitor.data;
  return (
    <section aria-label="Hook monitor" className="rounded-xl border border-[var(--border)] bg-[var(--surface)]">
      <div className="px-5 pt-5">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold tracking-[-0.015em]">
          <Activity className="h-4 w-4" aria-hidden /> Hook monitor
        </h2>
        <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]">
          Hook-setting and effective-fee changes between the two most recent hourly
          snapshots, across every tracked launch.
        </p>
        <div className="mt-2"><SnapshotLine snapshot={m?.snapshot} /></div>
      </div>
      <div className="px-5 pb-5 pt-3">
        {monitor.isPending && <p className="py-3 text-sm text-[var(--dim)]">Loading hook monitor…</p>}
        {monitor.error && !m && (
          <p className="py-3 text-sm text-[var(--dim)]">
            Hook monitor could not load.{" "}
            <button type="button" className="font-medium text-[var(--purple-deep)] underline"
              onClick={() => void monitor.refetch()}>Retry</button>
          </p>
        )}
        {m && (
          <>
            {m.comparedFrom && m.comparedTo ? (
              <>
                <p className="font-mono text-xs text-[var(--faint)]">
                  Comparing {fmtTime(m.comparedFrom)} → {fmtTime(m.comparedTo)}
                </p>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
                  {m.comparison.matched.toLocaleString()} addresses in both snapshots
                  {" "}· {m.comparison.newInLatest.toLocaleString()} new in the latest snapshot
                  {" "}· {m.comparison.missingFromLatest.toLocaleString()} no longer listed
                  {" "}· hook settings comparable across {(m.comparison.hookComparable ?? m.comparison.matched).toLocaleString()}
                  {" "}· fees comparable across {(m.comparison.feeComparable ?? m.comparison.matched - m.comparison.feeUnknown).toLocaleString()}
                  {m.comparison.feeUnknown > 0
                    ? <> · {m.comparison.feeUnknown.toLocaleString()} with an unknown fee in one snapshot (fee not comparable)</>
                    : null}.
                </p>
                <EventList events={m.changes} onOpen={onOpen}
                  emptyText={m.comparison.matched > 0
                    ? `No hook-setting changes among the ${(m.comparison.hookComparable ?? m.comparison.matched).toLocaleString()} comparable launches, and no fee changes among the ${(m.comparison.feeComparable ?? m.comparison.matched - m.comparison.feeUnknown).toLocaleString()} with a known fee in both snapshots${m.comparison.feeUnknown > 0 ? ` (${m.comparison.feeUnknown.toLocaleString()} fee comparisons unknown)` : ""}.`
                    : "No comparable data: no launches were present in both snapshots, so nothing could be compared yet."} />
                {m.totalChanges > m.changes.length && (
                  <p className="mt-2 text-xs text-[var(--faint)]">
                    Showing {m.changes.length} of {m.totalChanges.toLocaleString()} changes.
                  </p>
                )}
              </>
            ) : (
              <p className="py-3 text-sm leading-relaxed text-[var(--dim)]">
                {m.snapshot && m.snapshot.hoursTracked >= 2
                  ? "No hook-setting changes detected yet."
                  : "Waiting for a second snapshot before hook-setting changes can be compared."}
              </p>
            )}
            <h3 className="mt-5 text-sm font-medium">
              Hook distribution at latest snapshot · {m.totalLaunches.toLocaleString()} launches
            </h3>
            <div className="mt-2 grid gap-x-8 gap-y-1.5 sm:grid-cols-2">
              {m.distribution.map((d) => (
                <div key={d.key} className="flex items-center gap-3 text-[13px]">
                  <span className="w-36 shrink-0 truncate text-[var(--dim)]">{d.label}</span>
                  <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--surface-2)]">
                    <span className="block h-full rounded-full" style={{
                      width: `${d.total ? (d.on / d.total) * 100 : 0}%`,
                      background: "var(--purple-text)",
                    }} />
                  </span>
                  <span className="w-16 shrink-0 text-right font-mono text-xs text-[var(--dim)]">
                    {d.on.toLocaleString()} · {d.total ? Math.round((d.on / d.total) * 100) : 0}%
                  </span>
                </div>
              ))}
            </div>
            <p className="mt-3 font-mono text-xs text-[var(--dim)]">
              Evolve {m.evolveCount} · gated buys {m.gatedCount} · velocity fee {m.velocityCount}
            </p>
          </>
        )}
      </div>
    </section>
  );
}

/* ------------------------------------------------ creator passport */

export function CreatorPassport({ address, onClose, onOpen, onViewInScanner }: {
  address: string;
  onClose: () => void;
  onOpen: (address: string) => void;
  onViewInScanner: (creator: string) => void;
}) {
  const passport = useQuery({
    queryKey: ["creator", address],
    queryFn: () => api.getCreator({ address }),
    // Open passport converges like monitor/radar/detail instead of
    // holding its first snapshot until close/reopen.
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  const closeBtn = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement;
    closeBtn.current?.focus();
    const releaseModal = acquireModal("creator-passport");
    const esc = (e: KeyboardEvent) => {
      if (!isTopModal("creator-passport")) return;
      if (e.key === "Escape") { onCloseRef.current(); return; }
      if (e.key !== "Tab" || !sheetRef.current) return;
      const focusable = sheetRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href]:not([tabindex="-1"]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable.length) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (!sheetRef.current.contains(document.activeElement)) {
        e.preventDefault(); (e.shiftKey ? last : first).focus(); return;
      }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("keydown", esc);
      releaseModal();
      if (opener instanceof HTMLElement) opener.focus();
    };
    // Mount-only: depending on onClose re-ran this on every parent render,
    // stealing focus back to the close button while the sheet was open.
  }, []);
  const d = passport.data;
  const s = d?.stats;
  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true"
      aria-label={`Creator passport ${shortAddr(address)}`}>
      <button type="button" aria-hidden tabIndex={-1} onClick={onClose}
        className="detail-backdrop absolute inset-0 h-full w-full cursor-default" />
      <div ref={sheetRef}
        className="detail-sheet absolute bottom-0 right-0 flex h-full max-h-[100dvh] w-full flex-col overflow-hidden border-l border-[var(--border)] bg-[var(--surface)] shadow-[-24px_0_48px_rgba(13,13,16,0.12)] sm:w-[min(820px,72vw)] lg:w-[min(820px,52vw)]">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-5 pb-4 pt-safe-or-4 sm:px-8 sm:py-5">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold tracking-tight">Creator passport</h2>
            <p className="mt-1 break-all font-mono text-xs text-[var(--dim)]">{address}</p>
          </div>
          <button ref={closeBtn} type="button" onClick={onClose}
            aria-label="Close creator passport" className={`${btnGhost} min-h-11 shrink-0 px-2.5`}>
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pb-safe">
          {passport.isPending && <p className="px-5 py-10 text-center text-sm text-[var(--dim)] sm:px-8">Loading passport…</p>}
          {passport.error && !(d && s) && (
            <div className="px-5 py-10 text-center sm:px-8">
              <p className="text-sm">Could not load this creator.</p>
              <button type="button" onClick={() => void passport.refetch()} className={`${btnOutline} mt-4`}>Retry</button>
            </div>
          )}
          {d && s && (
            <div className="space-y-6 px-5 py-6 sm:px-8">
              <SnapshotLine snapshot={{ lastCapturedAt: d.snapshotAt }} />
              {s.launches === 0 ? (
                <p className="text-sm leading-relaxed text-[var(--dim)]">
                  No launches from this wallet in the current snapshot.
                </p>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--border)]">
                    {[
                      ["Launches", s.launches.toLocaleString()],
                      ["Average risk index", String(s.avgScore)],
                      ["24h volume (all, USD converted)", usd(s.totalVolume24h)],
                      ["Hookit pool liquidity (all, USD converted)", usd(s.totalLiquidity)],
                      ["First launch", fmtTime(s.firstAt)],
                      ["Latest launch", fmtTime(s.lastAt)],
                      ["Median effective fee", s.medianFeeBps == null ? "unknown" : `${(s.medianFeeBps / 100).toFixed(2)}%`],
                      ["Evolve launches", String(s.evolveCount)],
                    ].map(([label, value]) => (
                      <div key={label} className="bg-[var(--surface)] p-4">
                        <p className="text-xs font-medium text-[var(--dim)]">{label}</p>
                        <p className="mt-1 font-mono text-[15px] font-medium">{value}</p>
                      </div>
                    ))}
                  </div>
                  <div>
                    <h3 className="text-sm font-medium">Risk bands</h3>
                    <p className="mt-1.5 font-mono text-[13px] text-[var(--dim)]">
                      Lower {s.bandCounts.lower} · Caution {s.bandCounts.caution} ·{" "}
                      High {s.bandCounts.high} · Extreme {s.bandCounts.extreme}
                      {s.quoteAssets.length ? <> · quotes {s.quoteAssets.join(", ")}</> : null}
                    </p>
                    {s.coverageCounts && (
                      <p className="mt-1.5 font-mono text-[13px] text-[var(--dim)]">
                        Coverage across launches: {s.coverageCounts.complete} complete ·{" "}
                        {s.coverageCounts.partial} partial · {s.coverageCounts.insufficient} insufficient.
                        The average risk index mixes those coverage levels.
                      </p>
                    )}
                    <p className="mt-1.5 text-xs leading-relaxed text-[var(--faint)]">
                      Repeat launching is a signal to investigate, not proof of intent.
                    </p>
                  </div>
                  <div>
                    <h3 className="text-sm font-medium">Hook habits</h3>
                    <div className="mt-2 space-y-1.5">
                      {d.hookUsage.filter((h) => h.on > 0).map((h) => (
                        <div key={h.key} className="flex items-center gap-3 text-[13px]">
                          <span className="w-36 shrink-0 truncate text-[var(--dim)]">{h.label}</span>
                          <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--surface-2)]">
                            <span className="block h-full rounded-full" style={{
                              width: `${h.total ? (h.on / h.total) * 100 : 0}%`,
                              background: "var(--purple-text)",
                            }} />
                          </span>
                          <span className="w-14 shrink-0 text-right font-mono text-xs text-[var(--dim)]">
                            {h.on}/{h.total}
                          </span>
                        </div>
                      ))}
                      {d.hookUsage.every((h) => h.on === 0) && (
                        <p className="text-sm text-[var(--dim)]">No hook modules reported on any launch.</p>
                      )}
                    </div>
                  </div>
                  <div>
                    <h3 className="text-sm font-medium">
                      Launches, newest first
                      {s.launches > d.launches.length
                        ? <span className="font-normal text-[var(--faint)]"> · showing {d.launches.length} of {s.launches.toLocaleString()}</span>
                        : null}
                    </h3>
                    <div className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                      {d.launches.map((l) => (
                        <button key={l.address} type="button" onClick={() => onOpen(l.address)}
                          className="flex min-h-11 w-full items-center justify-between gap-3 py-2.5 text-left text-sm transition-colors duration-150 hover:bg-[var(--bg-2)]">
                          <TokenLogo address={l.address} ticker={l.ticker} size={28} />
                          <span className="min-w-0 flex-1 truncate">
                            {l.name} <span className="font-mono text-xs text-[var(--dim)]">${l.ticker}</span>
                            <span className="ml-2 text-xs text-[var(--faint)]">{ageLabel(l.launchedAt, d.snapshotAt)}</span>
                          </span>
                          <span className="shrink-0 font-mono text-xs text-[var(--dim)]">
                            risk {l.score} · {l.coverage ?? "unknown"} coverage · Hookit pool liq {usd(l.liquidity)} · vol {usd(l.volume24h)} (USD converted)
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
              <div className="flex flex-wrap gap-2">
                <button type="button" className={btnDark}
                  onClick={() => onViewInScanner(address)}>
                  View in scanner <ArrowRight className="h-4 w-4" aria-hidden />
                </button>
                <a className={btnOutline} target="_blank" rel="noreferrer"
                  href={`https://explorer.inkonchain.com/address/${address}`}>
                  Ink explorer
                </a>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------ alerts page */

function PrefsForm({ prefs }: { prefs: Alerts["prefs"] }) {
  const queryClient = useQueryClient();
  // String state so the field can be cleared while typing; Number("")
  // would snap it to 0 and make the input uneditable.
  const [scoreMove, setScoreMove] = useState(String(prefs.scoreMove));
  const [liquidityDropPct, setLiquidityDropPct] = useState(String(prefs.liquidityDropPct));
  const [formError, setFormError] = useState("");
  const [bandChange, setBandChange] = useState(prefs.bandChange);
  const [feeChange, setFeeChange] = useState(prefs.feeChange);
  const [hookChange, setHookChange] = useState(prefs.hookChange);
  const [newCreatorLaunch, setNewCreatorLaunch] = useState(prefs.newCreatorLaunch);
  const [saved, setSaved] = useState(false);
  // Edit-during-save guard (reaudit 13): "Saved." may only appear
  // when the form still holds exactly what was submitted. An edit
  // made while the save was in flight is not saved yet, and saying
  // otherwise would silently lose it.
  const formValues = {
    scoreMove, liquidityDropPct, bandChange, feeChange,
    hookChange, newCreatorLaunch,
  };
  const formValuesRef = useRef(formValues);
  formValuesRef.current = formValues;
  const saveSnapshotRef = useRef<string | null>(null);
  // No remount on prefs change (reaudit 14): the form used to be
  // keyed by the server prefs, so a refetch landing mid-edit (own
  // save, another tab) wiped unsaved typing. Identity is stable
  // now; server prefs sync in only while the form is clean.
  const dirtyRef = useRef(false);
  const lastPrefsRef = useRef(JSON.stringify(prefs));
  useEffect(() => {
    const next = JSON.stringify(prefs);
    if (next === lastPrefsRef.current) return;
    lastPrefsRef.current = next;
    if (dirtyRef.current) return; // keep in-flight edits
    setScoreMove(String(prefs.scoreMove));
    setLiquidityDropPct(String(prefs.liquidityDropPct));
    setBandChange(prefs.bandChange);
    setFeeChange(prefs.feeChange);
    setHookChange(prefs.hookChange);
    setNewCreatorLaunch(prefs.newCreatorLaunch);
    setSaved(false);
  }, [prefs]);
  const save = useMutation({
    mutationFn: (values: {
      scoreMove: number; liquidityDropPct: number;
      bandChange: boolean; feeChange: boolean;
      hookChange: boolean; newCreatorLaunch: boolean;
    }) => api.setAlertPrefs(values),
    onSuccess: () => {
      if (JSON.stringify(formValuesRef.current) === saveSnapshotRef.current) {
        dirtyRef.current = false;
        setSaved(true);
      }
      void queryClient.invalidateQueries({ queryKey: ["alerts"] });
    },
  });
  const toggles: [string, boolean, (v: boolean) => void][] = [
    ["Risk band changes", bandChange, setBandChange],
    ["Effective fee changes", feeChange, setFeeChange],
    ["Hook setting changes", hookChange, setHookChange],
    ["New launches from watched creators", newCreatorLaunch, setNewCreatorLaunch],
  ];
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (save.isPending) return;
        setSaved(false);
        // Digits only (reaudit 14): Number() accepted "1e1" and
        // "0x10" as thresholds the user never typed.
        const move = /^\d+$/.test(scoreMove.trim()) ? Number(scoreMove) : NaN;
        const drop = /^\d+$/.test(liquidityDropPct.trim()) ? Number(liquidityDropPct) : NaN;
        if (!Number.isInteger(move) || move < 3 || move > 50) {
          setFormError("Risk index move must be a whole number from 3 to 50 points.");
          return;
        }
        if (!Number.isInteger(drop) || drop < 5 || drop > 90) {
          setFormError("Liquidity drop must be a whole number from 5 to 90 percent.");
          return;
        }
        setFormError("");
        saveSnapshotRef.current = JSON.stringify(formValuesRef.current);
        save.mutate({
          scoreMove: move, liquidityDropPct: drop,
          bandChange, feeChange, hookChange, newCreatorLaunch,
        });
      }}
      className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
      <h2 className="text-[15px] font-semibold tracking-[-0.015em]">Global thresholds</h2>
      <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]">
        Applied to watched launches without their own rule, between hourly
        snapshots. Thresholds are inclusive: a 30% liquidity rule fires at
        exactly −30%. Alerts appear here only, InkSentinel sends no email
        or push notifications. A liquidity move that contradicts a stable
        market is held unverified instead of alerting until following
        snapshots confirm the new level. {liquidityRuleText(null)} It is
        labelled in the launch timeline.
        Editing thresholds never rewrites earlier events.
      </p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="block text-sm font-medium">
          Risk index move (points)
          <input {...FIELDS.setAlertPrefs.scoreMove} value={scoreMove}
            inputMode="numeric" maxLength={3} autoComplete="off"
            onChange={(e) => { dirtyRef.current = true; setScoreMove(e.target.value); setSaved(false); }}
            className="mt-1.5 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--field)] px-3 py-2 font-mono text-sm outline-none focus:border-[var(--purple)]" />
        </label>
        <label className="block text-sm font-medium">
          Liquidity drop (%)
          <input {...FIELDS.setAlertPrefs.liquidityDropPct} value={liquidityDropPct}
            inputMode="numeric" maxLength={3} autoComplete="off"
            onChange={(e) => { dirtyRef.current = true; setLiquidityDropPct(e.target.value); setSaved(false); }}
            className="mt-1.5 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--field)] px-3 py-2 font-mono text-sm outline-none focus:border-[var(--purple)]" />
        </label>
      </div>
      <div className="mt-4 space-y-1">
        {toggles.map(([label, value, set]) => (
          <label key={label} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
            <input type="checkbox" checked={value}
              onChange={(e) => { dirtyRef.current = true; set(e.target.checked); setSaved(false); }}
              className="h-4 w-4 accent-[var(--purple)]" />
            {label}
          </label>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="submit" className={btnDark} disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save thresholds"}
        </button>
        {saved && <span role="status" className="text-sm text-[var(--emerald)]">Saved.</span>}
        {formError && <span role="alert" className="text-sm text-[var(--red)]">{formError}</span>}
        {save.isError && (
          <span role="alert" className="text-sm text-[var(--red)]">
            Could not save thresholds. Check your settings and try again.
          </span>
        )}
      </div>
    </form>
  );
}

function SavedReports({ onOpen, onToast }: {
  onOpen: (address: string) => void;
  onToast: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const reports = useQuery({
    queryKey: ["reports"],
    queryFn: () => api.listReports({}),
    staleTime: 30_000,
  });
  const [error, setError] = useState("");
  const act = useMutation({
    mutationFn: async (args: { id: number; ticker: string; mode: "copy" | "download" }) => {
      const r = await api.getReport({ id: args.id });
      if (!r.report) throw new Error("That report no longer exists.");
      return { ...args, markdown: r.report.markdown };
    },
    onSuccess: async (r) => {
      setError("");
      if (r.mode === "download") {
        downloadMarkdown(
          `inksentinel-${r.ticker.replace(/[^a-z0-9_-]/gi, "") || "launch"}-report.md`,
          r.markdown,
        );
      } else {
        try {
          // Same 5s race as ReportButtons: a hung clipboard write
          // must not leave Copy pending forever.
          await Promise.race([
            navigator.clipboard.writeText(r.markdown),
            new Promise((_, reject) =>
              window.setTimeout(() => reject(new Error("clipboard timeout")), 5_000)),
          ]);
          onToast("Report copied: paste it anywhere.");
        } catch {
          setError("Copy was blocked here. Use Download instead.");
        }
      }
    },
    onError: () => setError("Report could not be loaded. Try again."),
  });
  const [confirmReportDelete, setConfirmReportDelete] = useState<number | null>(null);
  // Armed confirms expire (reaudit 15): an armed delete left
  // sitting indefinitely turned a later stray click into a
  // deletion the user no longer remembered arming.
  useEffect(() => {
    if (confirmReportDelete === null) return;
    const t = window.setTimeout(() => setConfirmReportDelete(null), 10_000);
    return () => window.clearTimeout(t);
  }, [confirmReportDelete]);
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteReport({ id }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["reports"] }),
    onError: () => setError("Report could not be deleted. Try again."),
  });
  const list = reports.data?.reports ?? [];
  return (
    <section aria-label="Saved reports" className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
      <h2 className="flex items-center gap-2 text-[15px] font-semibold tracking-[-0.015em]">
        <FileText className="h-4 w-4" aria-hidden /> Saved reports
      </h2>
      <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]">
        Frozen Markdown reports, private to you. Copy or download one to share it;
        InkSentinel does not publish report links.
      </p>
      {reports.isPending && <p className="py-3 text-sm text-[var(--dim)]">Loading reports…</p>}
      {reports.error && (
        <p className="py-3 text-sm text-[var(--dim)]" role="alert">
          Saved reports could not load.{" "}
          <button type="button" className="inline-flex min-h-11 items-center font-medium text-[var(--purple-deep)] underline"
            onClick={() => void reports.refetch()}>Retry</button>
        </p>
      )}
      {reports.data && list.length === 0 && (
        <p className="py-3 text-sm leading-relaxed text-[var(--dim)]">
          None yet. Open any launch and choose “Save report”.
        </p>
      )}
      {list.length > 0 && (
        <div className="mt-3 divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {list.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3">
              <TokenLogo address={r.address} ticker={r.ticker} size={32} />
              <button type="button" onClick={() => onOpen(r.address)}
                className="min-h-11 min-w-0 flex-1 text-left text-sm font-medium">
                {r.name} <span className="font-mono text-xs text-[var(--dim)]">${r.ticker}</span>
                <span className="block font-mono text-[11px] font-normal text-[var(--faint)]">
                  risk {r.score} at save · coverage in report · saved {fmtTime(r.createdAt)}
                </span>
              </button>
              <button type="button" className={btnGhost}
                aria-label={`Copy report for ${r.name}`}
                disabled={act.isPending}
                onClick={() => act.mutate({ id: r.id, ticker: r.ticker, mode: "copy" })}>
                <Copy className="h-4 w-4" aria-hidden /> Copy
              </button>
              <button type="button" className={btnGhost}
                aria-label={`Download report for ${r.name}`}
                disabled={act.isPending}
                onClick={() => act.mutate({ id: r.id, ticker: r.ticker, mode: "download" })}>
                <Download className="h-4 w-4" aria-hidden /> .md
              </button>
              <button type="button" className={btnGhost}
                aria-label={confirmReportDelete === r.id
                  ? `Confirm delete report for ${r.name}` : `Delete report for ${r.name}`}
                disabled={remove.isPending}
                onClick={() => {
                  if (confirmReportDelete !== r.id) {
                    setConfirmReportDelete(r.id); return;
                  }
                  setConfirmReportDelete(null); remove.mutate(r.id);
                }}>
                <Trash2 className="h-4 w-4" aria-hidden />
                {confirmReportDelete === r.id ? " Confirm" : ""}
              </button>
            </div>
          ))}
        </div>
      )}
      {list.length >= 50 && (
        <p className="mt-2 text-xs text-[var(--faint)]">
          Only the newest 50 saved reports are listed here.
        </p>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-[var(--red)]">{error}</p>}
    </section>
  );
}

/* ------------------------------------------------ alerts kit views */

const PRIORITY_LABEL: Record<GroupedEvent["priority"], string> = {
  critical: "Critical", high: "High", notice: "Notice",
};
const PRIORITY_COLOR: Record<GroupedEvent["priority"], string> = {
  critical: "var(--red)", high: "var(--amber)", notice: "var(--purple-text)",
};

function PriorityPill({ priority }: { priority: GroupedEvent["priority"] }) {
  return (
    <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold"
      style={{
        color: PRIORITY_COLOR[priority],
        background: `color-mix(in srgb, ${PRIORITY_COLOR[priority]} 10%, var(--surface))`,
      }}>
      {PRIORITY_LABEL[priority]}
    </span>
  );
}

function GroupedEventList({ events, onEvidence, empty }: {
  events: GroupedEvent[];
  onEvidence: (e: GroupedEvent) => void;
  empty: ReactNode;
}) {
  if (events.length === 0) return <>{empty}</>;
  return (
    <div className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
      {events.map((e) => {
        const first = e.reasons[0];
        return (
          <button key={e.key} type="button" onClick={() => onEvidence(e)}
            aria-label={`${e.name}: ${first?.title ?? "alert"}. ${PRIORITY_LABEL[e.priority]} priority${e.read ? "" : ", unread"}. View evidence.`}
            className="flex min-h-11 w-full items-start gap-3 px-1 py-3.5 text-left transition-colors duration-150 hover:bg-[var(--bg-2)]">
            <TokenLogo address={e.address} ticker={e.ticker} size={34} />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
                ${e.ticker}
                <PriorityPill priority={e.priority} />
                {!e.read && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--purple-text)]">
                    <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-[var(--purple)]" />
                    Unread
                  </span>
                )}
              </span>
              <span className="mt-0.5 block break-words text-[15px] font-semibold tracking-[-0.01em] [overflow-wrap:anywhere]">
                {first?.title}
              </span>
              <span className="mt-0.5 block break-words text-[13px] leading-relaxed text-[var(--dim)] [overflow-wrap:anywhere]">
                {first?.detail}
                {e.reasons.length > 1
                  ? <> {e.reasons.length} conditions matched in one snapshot.</>
                  : null}
              </span>
              <span className="mt-1 block text-[13px] font-medium text-[var(--purple-text)]">
                View evidence ↗
              </span>
            </span>
            <span className="shrink-0 font-mono text-[11px] text-[var(--faint)]">{fmtTime(e.at)}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Right-side sheet (full-height on mobile) with focus trap, Escape and
 *  focus return, shared by evidence, rule editor, test and delete. */
function AlertSheet({ title, onClose, children, footer, busy = false }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** While a save/delete is pending the sheet cannot close and
   *  its fields lock, so the result always lands somewhere
   *  visible instead of on an unmounted editor (reaudit 12). */
  busy?: boolean;
}) {
  const closeBtn = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const locked = busy;
  useEffect(() => {
    const opener = document.activeElement;
    closeBtn.current?.focus();
    const releaseModal = acquireModal("alert-sheet");
    const esc = (e: KeyboardEvent) => {
      if (!isTopModal("alert-sheet")) return;
      if (e.key === "Escape") {
        if (!busyRef.current) onCloseRef.current();
        return;
      }
      if (e.key !== "Tab" || !sheetRef.current) return;
      const focusable = sheetRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href]:not([tabindex="-1"]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable.length) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (!sheetRef.current.contains(document.activeElement)) {
        e.preventDefault(); (e.shiftKey ? last : first).focus(); return;
      }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("keydown", esc);
      releaseModal();
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={title}>
      <button type="button" aria-hidden tabIndex={-1} disabled={locked}
        onClick={() => { if (!locked) onClose(); }}
        className="detail-backdrop absolute inset-0 h-full w-full cursor-default" />
      <div ref={sheetRef}
        className="detail-sheet absolute bottom-0 right-0 flex h-full max-h-[100dvh] w-full flex-col overflow-hidden border-l border-[var(--border)] bg-[var(--surface)] shadow-[-24px_0_48px_rgba(13,13,16,0.12)] sm:w-[min(560px,92vw)]">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-5 pb-4 pt-safe-or-4 sm:px-6 sm:py-5">
          <h2 className="min-w-0 text-lg font-semibold tracking-tight">{title}</h2>
          <button ref={closeBtn} type="button" disabled={locked}
            onClick={() => { if (!locked) onClose(); }}
            aria-label={`Close ${title}`} className={`${btnGhost} min-h-11 shrink-0 px-2.5 disabled:opacity-50`}>
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <fieldset disabled={locked} className="contents">
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">{children}</div>
          {footer && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-5 py-3 pb-safe sm:px-6">
              {footer}
            </div>
          )}
        </fieldset>
      </div>
    </div>
  );
}

function EvidenceTable({ rows }: { rows: { label: string; before: string; after: string }[] }) {
  return (
    <div className="overflow-hidden rounded-lg border border-[var(--border)]">
      <div className="grid grid-cols-[1.4fr_1fr_1fr] gap-2 border-b border-[var(--border)] bg-[var(--bg-2)] px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-[var(--faint)]">
        <span>Setting</span><span>Previous</span><span className="text-right">Current</span>
      </div>
      {rows.map((r, i) => (
        <div key={`${r.label}-${i}`}
          className="grid grid-cols-[1.4fr_1fr_1fr] gap-2 border-b border-[var(--border)] px-3 py-2.5 text-sm last:border-b-0">
          <span className="text-[var(--dim)]">{r.label}</span>
          <span className="font-mono text-[13px]">{r.before}</span>
          <span className={`text-right font-mono text-[13px] ${r.before !== r.after ? "font-semibold text-[var(--purple-text)]" : ""}`}>
            {r.after}
          </span>
        </div>
      ))}
    </div>
  );
}

const PRESET_OPTIONS: { value: RulePreset; label: string }[] = [
  { value: "essential", label: "Essential" },
  { value: "strict", label: "Strict" },
  { value: "hook-watch", label: "Hook Watch" },
  { value: "creator-watch", label: "Creator Watch" },
  { value: "custom", label: "Custom" },
];

interface EditorTarget {
  address: string;
  name: string;
  ticker: string;
  preset: RulePreset;
  config: RuleConfig;
  isNew: boolean;
}

function RuleEditor({ target, onClose, onSaved }: {
  target: EditorTarget;
  onClose: () => void;
  onSaved: () => void;
}) {
  const queryClient = useQueryClient();
  const [preset, setPreset] = useState<RulePreset>(target.preset);
  const [config, setConfig] = useState<RuleConfig>(target.config);
  // String state for the numeric thresholds, mirroring PrefsForm
  // (reaudit 13): Number("") snapped a cleared field to 0, which
  // silently disabled the condition. Clearing now leaves the last
  // valid config untouched and blocks save with an inline error;
  // only an explicit 0 turns a condition off.
  const [scoreMoveText, setScoreMoveText] = useState(String(target.config.scoreMove));
  const [liquidityText, setLiquidityText] = useState(String(target.config.liquidityDropPct));
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: (snapshot: { preset: RulePreset; config: RuleConfig }) =>
      api.saveAlertRule({ address: target.address, ...snapshot }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["alerts"] });
      onSaved();
    },
    onError: () => setError("Rule could not be saved. Check the selected watch and thresholds."),
  });
  const applyPreset = (p: RulePreset) => {
    setPreset(p);
    if (p !== "custom") {
      const next = { ...RULE_PRESETS[p].config };
      setConfig(next);
      setScoreMoveText(String(next.scoreMove));
      setLiquidityText(String(next.liquidityDropPct));
      setError("");
    }
  };
  const parseThreshold = (text: string, min: number, max: number) => {
    // Digits only (reaudit 14): reject exponent/hex forms Number()
    // would otherwise accept as a threshold.
    const n = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
    return text.trim() !== "" && Number.isInteger(n)
      && (n === 0 || (n >= min && n <= max)) ? n : null;
  };
  const scoreMoveValue = parseThreshold(scoreMoveText, 3, 50);
  const liquidityValue = parseThreshold(liquidityText, 5, 90);
  const scoreMoveError = scoreMoveValue === null
    ? "Index rise must be 0 (off) or a whole number from 3 to 50 points."
    : "";
  const liquidityError = liquidityValue === null
    ? "Liquidity fall must be 0 (off) or a whole number from 5 to 90 percent."
    : "";
  const edit = (patch: Partial<RuleConfig>) => {
    setConfig((c) => ({ ...c, ...patch }));
    setPreset("custom");
  };
  const toggles: [keyof RuleConfig, string][] = [
    ["bandChange", "Risk band worsens"],
    ["feeChange", "Effective fee rises"],
    ["hookChange", "Hook setting changes"],
    ["coverageChange", "Coverage drops"],
    ["newCreatorLaunch", "New launch from creator"],
  ];
  return (
    <AlertSheet
      title={`${target.isNew ? "New alert" : "Edit alert"} · $${target.ticker}`}
      onClose={onClose}
      busy={save.isPending}
      footer={<>
        <button type="button" className={btnOutline} onClick={onClose} disabled={save.isPending}>Cancel</button>
        <button type="button" className={btnDark} disabled={save.isPending}
          onClick={() => {
            if (save.isPending) return;
            if (scoreMoveValue === null || liquidityValue === null) {
              setError(scoreMoveError || liquidityError);
              return;
            }
            const finalConfig = {
              ...config,
              scoreMove: scoreMoveValue,
              liquidityDropPct: liquidityValue,
            };
            if (summarizeRule(finalConfig).length === 0) {
              setError("Choose at least one condition.");
              return;
            }
            setError("");
            save.mutate({ preset, config: finalConfig });
          }}>
          {save.isPending ? "Saving…" : "Save rule"}
        </button>
      </>}>
      <form onSubmit={(e) => e.preventDefault()} className="space-y-5">
        <p className="text-sm leading-relaxed text-[var(--dim)]">
          {target.name} · <span className="font-mono text-xs">{shortAddr(target.address)}</span>.
          Each rule compares consecutive hourly snapshots. Changes apply to
          future checks only, earlier events keep the rule that produced them.
        </p>
        <label className="block text-sm font-medium">
          Preset
          <select value={preset} aria-label="Alert preset"
            onChange={(e) => applyPreset(e.target.value as RulePreset)}
            className="mt-1.5 min-h-11 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--field)] px-3 py-2 text-sm outline-none focus:border-[var(--purple)]">
            {PRESET_OPTIONS.map((p) => (
              <option key={p.value} value={p.value}>{p.label}</option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend className="text-sm font-medium">Trigger when</legend>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <label className="block text-sm">
              Index rises by (pts, 0 = off)
              <input {...FIELDS.saveAlertRule.config.scoreMove}
                inputMode="numeric" maxLength={3} autoComplete="off"
                value={scoreMoveText}
                aria-invalid={scoreMoveError !== ""}
                onChange={(e) => {
                  setScoreMoveText(e.target.value);
                  const n = parseThreshold(e.target.value, 3, 50);
                  if (n !== null) edit({ scoreMove: n, scoreRiseOnly: true });
                  else setPreset("custom");
                }}
                className="mt-1.5 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--field)] px-3 py-2 font-mono text-sm outline-none focus:border-[var(--purple)]" />
            </label>
            <label className="block text-sm">
              Liquidity falls by (%, 0 = off)
              <input {...FIELDS.saveAlertRule.config.liquidityDropPct}
                inputMode="numeric" maxLength={3} autoComplete="off"
                value={liquidityText}
                aria-invalid={liquidityError !== ""}
                onChange={(e) => {
                  setLiquidityText(e.target.value);
                  const n = parseThreshold(e.target.value, 5, 90);
                  if (n !== null) edit({ liquidityDropPct: n });
                  else setPreset("custom");
                }}
                className="mt-1.5 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--field)] px-3 py-2 font-mono text-sm outline-none focus:border-[var(--purple)]" />
            </label>
          </div>
          {(scoreMoveError || liquidityError) && (
            <p role="alert" className="mt-2 text-sm text-[var(--red)]">
              {scoreMoveError || liquidityError}
            </p>
          )}
          <div className="mt-2 space-y-1">
            {toggles.map(([key, label]) => (
              <label key={key} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <input type="checkbox" checked={config[key] === true}
                  onChange={(e) => edit({
                    [key]: e.target.checked,
                    ...(key === "bandChange" ? { bandWorsensOnly: true } : {}),
                    ...(key === "feeChange" ? { feeRiseOnly: true } : {}),
                  } as Partial<RuleConfig>)}
                  className="h-4 w-4 accent-[var(--purple)]" />
                {label}
              </label>
            ))}
            <label className="flex min-h-11 items-center gap-3 text-sm text-[var(--faint)]">
              <input type="checkbox" disabled aria-describedby="pending-note"
                className="h-4 w-4" />
              Pending decision
            </label>
            <p id="pending-note" className="pl-7 text-xs leading-relaxed text-[var(--faint)]">
              Unavailable: the Hookit feed does not report pending Evolve or
              DAO decisions, so InkSentinel cannot alert on them yet. A
              passed timer never confirms execution here.
            </p>
          </div>
        </fieldset>
        <p className="rounded-lg bg-[var(--purple-soft)] px-3.5 py-2.5 text-[13px] leading-relaxed">
          {summarizeRule(config).length
            ? <>Watches: {summarizeRule(config).join(" · ")}. Matching conditions
              group into one in-app alert. Thresholds are inclusive.</>
            : "Choose at least one condition."}
        </p>
        {error && <p role="alert" className="text-sm text-[var(--red)]">{error}</p>}
      </form>
    </AlertSheet>
  );
}


export function AlertsPage({ onOpen, onScan, onToast }: {
  onOpen: (address: string) => void;
  onScan: () => void;
  onToast: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const alerts = useQuery({
    queryKey: ["alerts"],
    queryFn: () => api.getAlerts({}), refetchInterval: 60_000,
    staleTime: 30_000,
  });
  const d = alerts.data;
  const [view, setView] = useState<"activity" | "hooks" | "rules" | "history">("activity");
  const [filter, setFilter] = useState<"today" | "unread" | "priority">("today");
  const [historyToken, setHistoryToken] = useState("");
  const [historyDays, setHistoryDays] = useState(7);
  const [hookToken, setHookToken] = useState("");
  const [evidence, setEvidence] = useState<GroupedEvent | null>(null);
  // Alert handoff from Radar/detail, retained across sign-in in
  // sessionStorage. Verified against the current snapshot before
  // anything is prefilled; saving still needs explicit confirmation
  // in the rule editor.
  const [intent, setIntent] = useState(() => readAlertIntent());
  const intentLaunch = useQuery({
    queryKey: ["launch", intent?.contract],
    queryFn: () => api.getLaunch({ address: intent!.contract }),
    enabled: intent != null,
    staleTime: 30_000,
  });
  const verifiedIntent = intentLaunch.data?.launch ?? null;
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Alerts["rules"][number] | null>(null);
  const [testTarget, setTestTarget] = useState<Alerts["rules"][number] | null>(null);

  const markRead = useMutation({
    mutationFn: (keys: string[]) => api.markAlertsRead({ keys }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["alerts"] }),
    // No silent failure (reaudit 15): a failed mark-read left the
    // alerts unread with no signal, so the next poll looked like
    // new alerts arriving.
    onError: () => onToast("Could not mark alerts read. They stay unread."),
  });
  const pauseRule = useMutation({
    mutationFn: (args: { address: string; paused: boolean }) =>
      api.setAlertRulePaused(args),
    onSuccess: (_r, args) => {
      void queryClient.invalidateQueries({ queryKey: ["alerts"] });
      onToast(args.paused ? "Rule paused." : "Rule resumed.");
    },
    onError: () => onToast("Rule could not be updated."),
  });
  const deleteRule = useMutation({
    mutationFn: (address: string) => api.deleteAlertRule({ address }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["alerts"] });
      setDeleteTarget(null);
      onToast("Rule deleted. Watchlist, notes and prior events stay intact.");
    },
    onError: () => onToast("Rule could not be deleted."),
  });
  const testRule = useQuery({
    queryKey: ["alert-test", testTarget?.address, testTarget?.updatedAt],
    queryFn: () => api.testAlertRule({
      address: testTarget!.address,
      preset: (testTarget!.preset as RulePreset) ?? "custom",
      config: testTarget!.config,
    }),
    enabled: testTarget != null,
    staleTime: 0,
  });

  const openEvidence = (e: GroupedEvent) => {
    setEvidence(e);
    if (!e.read) markRead.mutate([e.key]);
  };
  const editorFor = (address: string): EditorTarget | null => {
    if (!d) return null;
    const watched = d.watched.find((w) => w.address === address);
    const rule = d.rules.find((r) => r.address === address);
    if (!watched && !rule) return null;
    return {
      address,
      name: rule?.name ?? watched?.name ?? "Watched launch",
      ticker: rule?.ticker ?? watched?.ticker ?? "?",
      preset: (rule?.preset as RulePreset) ?? "essential",
      config: rule?.config ?? { ...RULE_PRESETS.essential.config },
      isNew: !rule,
    };
  };

  const header = (
    <header className="relative">
      <span aria-hidden="true" className="pv-alert-rings" />
      <h1 className="flex items-center gap-3 text-[32px] font-semibold leading-[1.06] tracking-[-0.03em] sm:text-[44px]">
        <Bell className="h-8 w-8 text-[var(--purple-text)]" aria-hidden />
        Sentinel Alerts
      </h1>
      <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-[var(--dim)]">
        Watched launches checked against hourly Hookit snapshots: risk-band
        and index moves, liquidity drops, fee and hook-setting changes, and
        new launches from creators you watch. In-app only.
      </p>
      <div className="mt-2"><SnapshotLine snapshot={d?.snapshot} /></div>
    </header>
  );

  if (!ALERTS_KIT && d?.hasAccount) {
    // Rollback layout: previous single-column feed over the same data.
    return (
      <div className="mx-auto max-w-[980px] space-y-6 py-4">
        {header}
        <section aria-label="Alert feed" className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <h2 className="text-[15px] font-semibold">Alert feed · {d.watchCount} watched</h2>
          <div className="mt-2">
            <EventList
              events={d.alerts.flatMap((g) => g.reasons)}
              onOpen={onOpen}
              emptyText="No alerts in the snapshots collected so far." />
          </div>
        </section>
        <PrefsForm key="alert-prefs" prefs={d.prefs} />
        <SavedReports onOpen={onOpen} onToast={onToast} />
        <HookMonitorPanel onOpen={onOpen} />
      </div>
    );
  }

  const stats = d?.stats;
  const dayStart = stats?.dayStartUtc ?? 0;
  const feed = (d?.alerts ?? []).filter((e) =>
    filter === "today" ? e.at >= dayStart
      : filter === "unread" ? !e.read
        : e.priority !== "notice" && e.at >= dayStart);
  const history = (d?.alerts ?? []).filter((e) =>
    (!historyToken || e.address === historyToken)
    && e.at >= Math.floor(serverNow() / 1000) - historyDays * 86400);
  const hookWatched = d?.watched.find((w) => w.address === hookToken)
    ?? d?.watched[0];
  const tabs: [typeof view, string][] = [
    ["activity", "Activity feed"],
    ["hooks", "Hook Monitor"],
    ["rules", "My alerts"],
    ["history", "History"],
  ];

  return (
    <div className="mx-auto max-w-[1160px] space-y-6 py-4">
      {header}

      {intent && (
        <section aria-label="Alert setup" className="rounded-xl border border-[var(--purple-line)] bg-[var(--purple-soft)] p-5">
          <h2 className="text-[15px] font-semibold">
            Alert for {verifiedIntent
              ? <>${verifiedIntent.ticker} · {verifiedIntent.name}</>
              : intent.ticker
                ? <>${intent.ticker}{intent.name ? <> · {intent.name}</> : null}</>
                : "selected launch"}
          </h2>
          <p className="mt-1 break-all font-mono text-xs text-[var(--dim)]">
            {intent.contract} · Ink (chain 57073)
          </p>
          {intentLaunch.isPending && (
            <p className="mt-2 text-sm text-[var(--dim)]">Verifying this launch against the current snapshot…</p>
          )}
          {intentLaunch.error && (
            <p className="mt-2 text-sm text-[var(--dim)]" role="alert">
              This launch could not be verified right now. Your selection is kept here.{" "}
              <button type="button" className="inline-flex min-h-11 items-center font-medium text-[var(--purple-deep)] underline"
                onClick={() => void intentLaunch.refetch()}>Retry</button>
            </p>
          )}
          {intentLaunch.data && !verifiedIntent && (
            <p className="mt-2 text-sm text-[var(--dim)]">
              {intentLaunch.data.indexing?.state === "awaiting-hookit-indexing"
                ? "Seen on Ink · awaiting Hookit indexing. An alert can be set once Hookit reports and scores it; your selection is kept here meanwhile."
                : "This contract is not in the current Hookit snapshot, so an alert cannot be set for it yet."}
            </p>
          )}
          {verifiedIntent && !d?.hasAccount && (
            <p className="mt-2 text-sm text-[var(--dim)]">
              Sign in from the account button at the top to set this alert.
              Your selection is kept on this tab through sign-in.
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {verifiedIntent && d?.hasAccount && (
              <button type="button" className={btnDark}
                onClick={() => setEditor(editorFor(intent.contract) ?? {
                  address: intent.contract,
                  name: verifiedIntent.name, ticker: verifiedIntent.ticker,
                  preset: "essential",
                  config: { ...RULE_PRESETS.essential.config },
                  isNew: true,
                })}>
                Set up alert
              </button>
            )}
            <button type="button" className={btnGhost}
              onClick={() => { clearAlertIntent(); setIntent(null); }}>
              Dismiss
            </button>
          </div>
        </section>
      )}

      {alerts.isPending && <p className="py-6 text-sm text-[var(--dim)]">Loading alerts…</p>}
      {alerts.error && !d && (
        <div className="py-6">
          <p className="text-sm">Alerts could not load. Your watchlist and rules are unchanged.</p>
          <button type="button" onClick={() => void alerts.refetch()} className={`${btnOutline} mt-3`}>
            Retry
          </button>
        </div>
      )}

      {d && !d.hasAccount && (
        <>
          <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
            <h2 className="text-[15px] font-semibold">
              Sign in for your alerts
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
              Create a free account, or sign in, from the account button
              at the top, and your watchlist, alert rules, thresholds,
              read state and saved reports stay private to you. The hook
              monitor below is public network data.
            </p>
            <button type="button" onClick={onScan} className={`${btnDark} mt-4`}>
              Open scanner <ArrowRight className="h-4 w-4" aria-hidden />
            </button>
          </section>
          <HookMonitorPanel onOpen={onOpen} />
        </>
      )}

      {d?.hasAccount && stats && (
        <>
          <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4"
            aria-label="Alert summary">
            {[
              ["Watching", stats.watching, "launches starred in the scanner"],
              ["Active rules", stats.activeRules, "per-token rules; the rest use global thresholds"],
              ["Events today", stats.eventsToday, "grouped alerts since 00:00 UTC"],
              ["High or critical today", stats.priorityToday, "alert urgency, not the risk index"],
            ].map(([label, value, note]) => (
              <div key={label as string} className="bg-[var(--surface)] p-4">
                <dt className="text-xs font-medium text-[var(--dim)]">{label}</dt>
                <dd className="mt-1 text-[28px] font-semibold leading-none tracking-[-0.03em]">{value}</dd>
                <dd className="mt-1.5 text-xs leading-relaxed text-[var(--faint)]">{note}</dd>
              </div>
            ))}
          </dl>

          <nav aria-label="Monitoring views"
            className="flex gap-1 overflow-x-auto border-b border-[var(--border)]">
            {tabs.map(([value, label]) => (
              <button key={value} type="button" aria-current={view === value ? "page" : undefined}
                onClick={() => setView(value)}
                className={`relative min-h-11 shrink-0 px-3 text-sm font-medium transition-colors duration-150 ${
                  view === value
                    ? "text-[var(--purple-text)] after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:bg-[var(--purple)]"
                    : "text-[var(--dim)] hover:text-[var(--text)]"}`}>
                {label}
                {value === "activity" && d.unreadCount > 0 && (
                  <span className="ml-1.5 rounded-full bg-[var(--purple-soft)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--purple-text)]">
                    {d.alerts.filter(e => !e.read).length || d.unreadCount} unread{d.alerts.filter(e => !e.read).length ? " loaded" : ""}
                  </span>
                )}
              </button>
            ))}
          </nav>

          <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
            <div className="min-w-0 space-y-6">
              {view === "activity" && (
                <section aria-label="Activity feed">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex rounded-full bg-[var(--switch-bg)] p-1" role="group" aria-label="Feed filter">
                      {(["today", "unread", "priority"] as const).map((f) => (
                        <button key={f} type="button" aria-pressed={filter === f}
                          onClick={() => setFilter(f)}
                          className={`min-h-11 rounded-full px-3.5 text-[13px] font-medium capitalize transition-colors duration-150 ${
                            filter === f
                              ? "bg-[var(--solid-bg)] text-[var(--solid-fg)]"
                              : "text-[var(--dim)] hover:text-[var(--text)]"}`}>
                          {f}
                        </button>
                      ))}
                    </div>
                    <button type="button" className={btnGhost}
                      disabled={!d.alerts.some(e => !e.read) || markRead.isPending}
                      onClick={() => markRead.mutate(
                        d.alerts.filter((e) => !e.read).map((e) => e.key))}>
                      Mark loaded alerts read
                    </button>
                  </div>
                  <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
                    {d.watchCount === 0
                      ? "Nothing watched yet."
                      : `Grouped alerts from hourly snapshots, newest first. Priority is alert urgency, Critical: band worsened or liquidity fell ≥60%; High: other warnings; Notice: information. It is not the risk index. A quiet feed cannot establish safety. Missing hours and insufficient evidence can suppress comparisons.`}
                  </p>
                  <div className="mt-3">
                    <GroupedEventList events={feed} onEvidence={openEvidence}
                      empty={d.watchCount === 0 ? (
                        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-5">
                          <h3 className="text-[15px] font-semibold">Choose a launch to watch</h3>
                          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                            Star one in the scanner. Its first alert can appear
                            after the next hourly snapshot is compared, nothing
                            is backfilled.
                          </p>
                          <button type="button" onClick={onScan} className={`${btnDark} mt-4`}>
                            Open scanner <ArrowRight className="h-4 w-4" aria-hidden />
                          </button>
                        </div>
                      ) : (
                        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-5">
                          <h3 className="text-[15px] font-semibold">
                            {filter === "unread" ? "You're caught up" : "No matching alerts"}
                          </h3>
                          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                            {filter === "today"
                              ? "No grouped alerts since 00:00 UTC in the snapshots collected so far."
                              : filter === "unread"
                                ? "No unread alerts. Earlier events stay in History."
                                : "No high or critical alerts today."}{" "}
                            A quiet feed does not establish safety.
                          </p>
                          <button type="button" className={`${btnGhost} mt-2 px-0 text-[var(--purple-text)]`}
                            onClick={() => setView("history")}>
                            Open history
                          </button>
                        </div>
                      )} />
                  </div>
                  {d.totalAlerts > d.alerts.length && (
                    <p className="mt-2 text-xs text-[var(--faint)]">
                      Showing the newest {d.alerts.length} of {d.totalAlerts.toLocaleString()} grouped alerts in retention.
                    </p>
                  )}
                </section>
              )}

              {view === "hooks" && (
                <div className="space-y-6">
                  <section aria-label="Watched launch hook comparison"
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <h2 className="text-[15px] font-semibold tracking-[-0.015em]">Hook comparison</h2>
                      {d.watched.length > 0 && (
                        <select aria-label="Watched launch"
                          value={hookWatched?.address ?? ""}
                          onChange={(e) => setHookToken(e.target.value)}
                          className="min-h-11 max-w-full rounded-lg border border-[var(--border-strong)] bg-[var(--field)] px-3 py-2 text-sm outline-none focus:border-[var(--purple)]">
                          {d.watched.map((w) => (
                            <option key={w.address} value={w.address}>
                              ${w.ticker} · {w.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                    {d.watched.length === 0 ? (
                      <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                        Star a launch in the scanner to compare its hook settings
                        between hourly snapshots. The network-wide monitor below
                        is public.
                      </p>
                    ) : hookWatched && (
                      <>
                        <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
                          {hookWatched.comparison.state === "compared"
                            ? <>Last relevant pair · {fmtTime(hookWatched.comparison.fromAt)} → {fmtTime(hookWatched.comparison.toAt)}. Unknown stays unknown, an unreported setting is never shown as off. Pending Evolve decisions are not reported by the Hookit feed, so no pending state is shown.</>
                            : hookWatched.comparison.state === "baseline"
                              ? <>Only one comparable observation ({fmtTime(hookWatched.comparison.toAt)}). Waiting for the next hourly snapshot, this capture is the baseline.</>
                              : "Missing hook settings: this launch has no snapshot in retention, so comparison is unavailable."}
                        </p>
                        {hookWatched.comparison.state === "compared" && (
                          <div className="mt-3">
                            <EvidenceTable rows={hookWatched.comparison.rows} />
                          </div>
                        )}
                      </>
                    )}
                  </section>
                  <HookMonitorPanel onOpen={onOpen} />
                </div>
              )}

              {view === "rules" && (
                <div className="space-y-6">
                  <section aria-label="Alert rules">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-[15px] font-semibold tracking-[-0.015em]">Alert rules</h2>
                      {d.watched.some((w) => !w.hasRule) && (
                        <button type="button" className={`${btnGhost} text-[var(--purple-text)]`}
                          onClick={() => {
                            const next = d.watched.find((w) => !w.hasRule);
                            if (next) setEditor(editorFor(next.address));
                          }}>
                          + Add rule
                        </button>
                      )}
                    </div>
                    <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
                      One rule per watched launch overrides the global thresholds
                      for that launch. Each rule compares consecutive hourly
                      samples; edits apply to future checks and never rewrite
                      earlier events. Deleting a rule keeps the watchlist,
                      notes, reports and prior events.
                    </p>
                    {d.rules.length === 0 ? (
                      <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-5">
                        <p className="text-sm leading-relaxed text-[var(--dim)]">
                          {d.watchCount === 0
                            ? "No watched launches yet. Star one in the scanner, then give it a rule here."
                            : "No per-token rules yet, every watched launch uses the global thresholds below. Set an alert from the watched list to override one."}
                        </p>
                      </div>
                    ) : (
                      <div className="mt-3 space-y-3">
                        {d.rules.map((r) => (
                          <article key={r.address}
                            className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <h3 className="flex items-center gap-2.5 text-[15px] font-semibold">
                                <TokenLogo address={r.address} ticker={r.ticker} size={28} />
                                ${r.ticker} · {PRESET_OPTIONS.find((p) => p.value === r.preset)?.label ?? "Custom"}
                              </h3>
                              <span className={`text-[13px] font-medium ${r.active ? "text-[var(--emerald)]" : "text-[var(--amber)]"}`}>
                                {r.active ? "Active" : "Paused"}
                              </span>
                            </div>
                            <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
                              {r.summary.join(" · ")}
                            </p>
                            <p className="mt-1 font-mono text-[11px] text-[var(--faint)]">
                              {shortAddr(r.address)} · edited {r.revisionCount} {r.revisionCount === 1 ? "time" : "times"} · updated {fmtTime(r.updatedAt)}
                            </p>
                            <div className="mt-3 flex flex-wrap gap-1">
                              <button type="button" className={btnGhost}
                                onClick={() => setEditor(editorFor(r.address))}>Edit</button>
                              <button type="button" className={btnGhost}
                                onClick={() => setTestTarget(r)}>Test rule</button>
                              <button type="button" className={btnGhost}
                                disabled={pauseRule.isPending}
                                onClick={() => pauseRule.mutate({ address: r.address, paused: r.active })}>
                                {r.active ? "Pause" : "Resume"}
                              </button>
                              <button type="button" className={btnGhost}
                                onClick={() => setDeleteTarget(r)}>Delete</button>
                            </div>
                          </article>
                        ))}
                      </div>
                    )}
                  </section>
                  <PrefsForm key="alert-prefs" prefs={d.prefs} />
                  <SavedReports onOpen={onOpen} onToast={onToast} />
                </div>
              )}

              {view === "history" && (
                <section aria-label="Alert history">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-[15px] font-semibold tracking-[-0.015em]">Alert history</h2>
                    <div className="flex flex-wrap gap-2">
                      <select aria-label="Filter history by token" value={historyToken}
                        onChange={(e) => setHistoryToken(e.target.value)}
                        className="min-h-11 max-w-full rounded-lg border border-[var(--border-strong)] bg-[var(--field)] px-3 py-2 text-sm outline-none focus:border-[var(--purple)]">
                        <option value="">All tokens</option>
                        {d.watched.map((w) => (
                          <option key={w.address} value={w.address}>${w.ticker} · {w.name}</option>
                        ))}
                      </select>
                      <select aria-label="History date range" value={historyDays}
                        onChange={(e) => setHistoryDays(Number(e.target.value))}
                        className="min-h-11 rounded-lg border border-[var(--border-strong)] bg-[var(--field)] px-3 py-2 text-sm outline-none focus:border-[var(--purple)]">
                        <option value={1}>Last 24 hours</option>
                        <option value={7}>7 days</option>
                        <option value={14}>14 days (retention)</option>
                      </select>
                    </div>
                  </div>
                  <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
                    Events keep the values and rule revision that produced them.
                    Earlier data is never inferred.
                    {d.totalAlerts > d.alerts.length && (
                      <> History filters the newest {d.alerts.length} of{" "}
                      {d.totalAlerts.toLocaleString()} grouped alerts in
                      retention, so older matches may not appear here.</>
                    )}
                  </p>
                  <div className="mt-3">
                    <GroupedEventList events={history} onEvidence={openEvidence}
                      empty={(
                        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-5">
                          <p className="text-sm leading-relaxed text-[var(--dim)]">
                            {d.watchCount === 0
                              ? "No watched launches, so no alert history. Star a launch in the scanner to begin."
                              : "No matching events in this window. A quiet feed does not establish safety."}
                          </p>
                        </div>
                      )} />
                  </div>
                </section>
              )}
            </div>

            <aside className="space-y-4">
              <section aria-label="Watched launches"
                className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[15px] font-semibold tracking-[-0.015em]">Watched launches</h3>
                  <button type="button" className={`${btnGhost} px-2 text-[var(--purple-text)]`}
                    onClick={() => setView("rules")}>Manage</button>
                </div>
                {d.watched.length === 0 ? (
                  <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                    None yet. Star a launch in the scanner to watch it.
                  </p>
                ) : (
                  // Every watched launch stays reachable (reaudit
                  // 15): the old 12-row cap left launches past it
                  // with no set-alert entry point. The list scrolls
                  // instead of truncating.
                  <ul className="mt-2 max-h-[560px] divide-y divide-[var(--border)] overflow-y-auto">
                    {d.watched.map((w) => (
                      <li key={w.address} className="flex items-center gap-2.5 py-2">
                        <TokenLogo address={w.address} ticker={w.ticker} size={26} />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium">
                          ${w.ticker}
                          {w.score != null && (
                            <span className="ml-1.5 font-mono text-[11px] font-normal text-[var(--faint)]">
                              risk {w.score}{w.coverage ? ` · ${w.coverage} coverage` : " · coverage unknown"}
                            </span>
                          )}
                        </span>
                        <button type="button"
                          className="min-h-11 shrink-0 px-1 text-[13px] font-medium text-[var(--purple-text)]"
                          aria-label={w.hasRule
                            ? `Edit ${w.ruleActive ? "" : "paused "}alert rule for ${w.name}`
                            : `Set alert for ${w.name}`}
                          onClick={() => setEditor(editorFor(w.address))}>
                          {w.hasRule
                            ? `${PRESET_OPTIONS.find((p) => p.value === w.rulePreset)?.label ?? "Custom"}${w.ruleActive ? "" : " · Paused"} ↗`
                            : "+ Set alert"}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {d.watched.length > 12 && (
                  <p className="mt-1 text-xs text-[var(--faint)]">
                    All {d.watched.length} watched launches; scroll the list.
                  </p>
                )}
              </section>
            </aside>
          </div>
        </>
      )}

      {evidence && (
        <AlertSheet title={`$${evidence.ticker} · Evidence`} onClose={() => setEvidence(null)}
          footer={<>
            <button type="button" className={btnOutline}
              onClick={() => {
                setHistoryToken(evidence.address);
                setHistoryDays(14);
                setView("history");
                setEvidence(null);
              }}>
              Token history
            </button>
            <button type="button" className={btnDark}
              onClick={() => { const a = evidence.address; setEvidence(null); onOpen(a); }}>
              Open token analysis
            </button>
          </>}>
          <div className="space-y-5">
            <div>
              <p className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--dim)]">
                {fmtTime(evidence.at)} <PriorityPill priority={evidence.priority} />
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">{evidence.name}</span>
              </p>
              <h3 className="mt-2 break-words text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
                {evidence.reasons[0]?.title}
              </h3>
              <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                {evidence.reasons.length > 1
                  ? `${evidence.reasons.length} conditions matched in one accepted hourly observation and were grouped into this single alert.`
                  : "One condition matched in an accepted hourly observation."}{" "}
                Priority is alert urgency, separate from the published risk index.
              </p>
            </div>
            {evidence.reasons.map((r, i) => (
              <section key={`${r.kind}-${i}`} aria-label={r.title}>
                <h4 className="text-sm font-semibold">{r.title}</h4>
                <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)]">{r.detail}</p>
                {r.evidence && r.evidence.length > 0 && (
                  <div className="mt-2"><EvidenceTable rows={r.evidence} /></div>
                )}
              </section>
            ))}
            <section aria-label="Source record"
              className="rounded-lg bg-[var(--purple-soft)] px-3.5 py-3 text-[13px] leading-relaxed">
              <h4 className="font-semibold">Source record</h4>
              <p className="mt-0.5">
                Hookit public launches feed · Ink (chain 57073) · hourly
                snapshots compared at {fmtTime(evidence.at)}. Contract{" "}
                <span className="font-mono text-xs">{shortAddr(evidence.address)}</span>.
                Values are Hookit-reported, not independently verified
                on-chain. The rule revision in force at that time produced
                this event; later edits do not change it.
              </p>
            </section>
            {d?.watched.some((w) => w.address === evidence.address) && (
              <button type="button" className={`${btnGhost} px-0 text-[var(--purple-text)]`}
                onClick={() => {
                  const target = editorFor(evidence.address);
                  setEvidence(null);
                  if (target) setEditor(target);
                }}>
                Manage rule for ${evidence.ticker} ↗
              </button>
            )}
          </div>
        </AlertSheet>
      )}

      {editor && (
        <RuleEditor target={editor} onClose={() => setEditor(null)}
          onSaved={() => {
            if (intent && editor.address === intent.contract) {
              clearAlertIntent();
              setIntent(null);
            }
            setEditor(null);
            setView("rules");
            onToast("Rule saved. It applies to future hourly checks.");
          }} />
      )}

      {deleteTarget && (
        <AlertSheet title="Delete rule?" onClose={() => setDeleteTarget(null)}
          busy={deleteRule.isPending}
          footer={<>
            <button type="button" className={btnOutline} onClick={() => setDeleteTarget(null)}>
              Cancel
            </button>
            <button type="button" className={btnDark} disabled={deleteRule.isPending}
              onClick={() => deleteRule.mutate(deleteTarget.address)}>
              {deleteRule.isPending ? "Deleting…" : "Delete rule"}
            </button>
          </>}>
          <p className="text-sm leading-relaxed text-[var(--dim)]">
            Remove the ${deleteTarget.ticker} rule? The launch returns to the
            global thresholds. Existing events, the watchlist entry, your
            private note and saved reports stay intact.
          </p>
        </AlertSheet>
      )}

      {testTarget && (
        <AlertSheet title={`Test · $${testTarget.ticker}`} onClose={() => setTestTarget(null)}
          footer={
            <button type="button" className={btnDark} onClick={() => setTestTarget(null)}>
              Done
            </button>
          }>
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-[var(--dim)]">
              Isolated dry run against this launch's two most recent real
              hourly snapshots. No alert is sent or saved.
            </p>
            <p className="text-sm">
              <span className="font-medium">Rule:</span>{" "}
              {testTarget.summary.join(" · ")}
            </p>
            {testRule.isPending && <p className="text-sm text-[var(--dim)]">Testing…</p>}
            {testRule.error && (
              <p role="alert" className="text-sm text-[var(--red)]">
                Test could not run. Nothing was written.
              </p>
            )}
            {testRule.data && (
              <>
                {testRule.data.fromAt > 0 && (
                  <p className="font-mono text-xs text-[var(--faint)]">
                    {fmtTime(testRule.data.fromAt)} → {fmtTime(testRule.data.toAt)}
                  </p>
                )}
                <h3 className="text-base font-semibold">
                  {testRule.data.paused
                    ? "Rule paused, delivery suppressed"
                    : testRule.data.state === "matched"
                      ? "One grouped alert would fire"
                      : testRule.data.state === "held"
                        ? "Held unverified, no alert yet"
                        : testRule.data.state === "baseline"
                          ? "Baseline only, waiting for the next snapshot"
                          : testRule.data.state === "missing"
                            ? "No snapshot in retention, comparison unavailable"
                            : "No matching conditions"}
                </h3>
                {testRule.data.delayed && (
                  <p className="text-sm leading-relaxed text-[var(--amber)]">
                    Monitoring update pending: data is over 45
                    minutes old, so newer changes may be missing.
                  </p>
                )}
                {testRule.data.state === "held" && (
                  <p className="text-sm leading-relaxed text-[var(--dim)]">
                    Reported liquidity moved sharply while the market stayed
                    broadly stable. InkSentinel holds this as unverified
                    until following snapshots confirm or reverse it.{" "}
                    {liquidityRuleText(null)}
                  </p>
                )}
                {testRule.data.matched.length > 0 && (
                  <div>
                    <h4 className="text-sm font-medium">Matching conditions in this test</h4>
                    <ul className="mt-1.5 space-y-1 text-sm text-[var(--dim)]">
                      {testRule.data.matched.map((m, i) => (
                        <li key={`${m.kind}-${i}`}>✓ {m.title}, {m.detail}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
          </div>
        </AlertSheet>
      )}
    </div>
  );
}

/* Sentinel Radar: same signals as feed; radial rank = recency, angle = spacing.
   Snapshot/API signals are labelled; chain signals link to Ink explorer.
   Look tightened 2026-12-27 (staging): legend, selected state in plot and
   feed, divide-list feed, responsive toolbar; data/behaviour unchanged. */
export function RadarPage({ onOpen }: { onOpen: (address: string) => void }) {
  const radar = useQuery({ queryKey: ["radar"], queryFn: () => api.getRadar({}), refetchInterval: 60_000, staleTime: 30_000 });
  const [filter, setFilter] = useState("all");
  const [minRisk, setMinRisk] = useState(0);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem("inksentinel-radar-preset");
      if (!raw) return;
      sessionStorage.removeItem("inksentinel-radar-preset");
      const preset = JSON.parse(raw);
      const map: Record<string, string> = { launches: "launch", warnings: "warning" };
      if (typeof preset.signal === "string") {
        // Land only on a filter with a visible button (reaudit
        // 13): "warnings" maps to the Warning filter below, and
        // an unknown stored signal falls back to All instead of
        // an invisible filter state no button shows as pressed.
        const mapped = map[preset.signal] ?? preset.signal;
        setFilter(["all", "launch", "warning", "critical", "reduced"].includes(mapped)
          ? mapped : "all");
      }
      if (Number.isInteger(preset.minRisk)) {
        setMinRisk(Math.min(100, Math.max(0, preset.minRisk)));
      }
    } catch { /* manual filtering stays free */ }
  }, []);
  const [search, setSearch] = useState("");
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  // Follow OS changes mid-session (reaudit 15): the sweep kept
  // rotating after reduced motion was switched on until reload.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReducedMotion(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [selected, setSelected] = useState<string | null>(null);
  const all = radar.data?.signals ?? [];
  const signals = all.filter((s: any) =>
    (filter === "all" || s.category === filter)
    && (minRisk <= 0 || (typeof s.score === "number" && s.score >= minRisk))
    && matchesLaunchSearch(s, search));
  const viewState = radarViewState({
    isPending: radar.isPending, hasData: radar.data != null,
    error: Boolean(radar.error), total: all.length,
    filtered: signals.length,
    filtering: filter !== "all" || search.trim() !== "" || minRisk > 0,
    indexerStale: radar.data?.indexerStatus === "stale",
  });
  const plotted = signals.slice(0, 16);
  const sel = signals.find((s: any) => s.id === selected) ?? signals[0];
  const color: Record<string, string> = { launch: "var(--purple-text)", warning: "var(--amber)", critical: "var(--red)", reduced: "var(--emerald)", info: "var(--dim)" };
  const label: Record<string, string> = { all: "All", launch: "Launches", warning: "Warnings", critical: "Critical", reduced: "Reduced", info: "Info" };
  const count = (f: string) => f === "all" ? all.length : all.filter((s: any) => s.category === f).length;
  const pill = (cat: string) => (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-wide" style={{ color: color[cat] ?? color.info }}>
      <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: color[cat] ?? color.info }} />
      {label[cat] ?? cat}
    </span>
  );
  return (
    <div className="space-y-4 sm:space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[clamp(24px,4vw,30px)] font-semibold leading-tight tracking-[-0.025em]">Hook Monitor & Sentinel Radar</h1>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-[var(--dim)]">
            Real launch and risk signals on Ink. Centre is newest; tap a signal to inspect it.
          </p>
          <div className="mt-2"><SnapshotLine snapshot={radar.data?.snapshot} /></div>
        </div>
        {radar.data && (
          <p className="shrink-0 rounded-full border border-[var(--purple-line)] bg-[var(--purple-soft)] px-3 py-1 text-[13px] font-medium text-[var(--purple-text)]">
            {signals.length} signal{signals.length === 1 ? "" : "s"} in view
            {" "}· most recent {radar.data.signalLimit ?? 100} signals
          </p>
        )}
      </header>
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Filter signals" className="flex flex-wrap gap-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] p-1">
          {["all", "launch", "warning", "critical", "reduced"].map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}
              className={`inline-flex min-h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors duration-150 ${filter === f ? "bg-[var(--solid-bg)] text-[var(--solid-fg)]" : "text-[var(--dim)] hover:bg-[var(--surface)] hover:text-[var(--text)]"}`}>
              {label[f]}
              <span className={`font-mono text-[11px] ${filter === f ? "opacity-70" : "text-[var(--faint)]"}`}>{radar.data ? count(f) : "…"}</span>
            </button>
          ))}
        </div>
        <input aria-label="Search signals" placeholder="Search ticker or address" value={search}
          maxLength={120} autoComplete="off" spellCheck={false}
          onChange={(e) => setSearch(e.target.value)}
          className="min-h-11 w-full min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm placeholder:text-[var(--faint)] focus:border-[var(--purple-line)] sm:w-auto sm:min-w-52" />
        {minRisk > 0 && (
          <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-[var(--purple-line)] bg-[var(--purple-soft)] px-3 text-sm font-medium text-[var(--purple-text)]">
            Risk ≥ {minRisk} (saved preset)
            <button type="button" aria-label="Clear minimum risk filter"
              onClick={() => setMinRisk(0)}
              className="inline-flex min-h-11 items-center font-semibold underline">
              Clear
            </button>
          </span>
        )}
      </div>
      {radar.isPending && (
        <div aria-label="Loading radar" className="grid gap-4 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
          <div className="radar-skeleton aspect-square max-h-[420px] w-full rounded-2xl border border-[var(--border)] bg-[var(--surface-2)]" />
          <div className="radar-skeleton min-h-64 rounded-2xl border border-[var(--border)] bg-[var(--surface-2)]" />
        </div>
      )}
      {viewState === "error" && (
        <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 text-sm text-[var(--dim)]">
          Radar could not load. <button type="button" className="inline-flex min-h-11 items-center font-medium text-[var(--purple-text)] underline" onClick={() => void radar.refetch()}>Retry</button>
        </div>
      )}
      {viewState === "stale" && (
        <p role="status" className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-5 py-3 text-sm text-[var(--dim)]">
          {radar.error
            ? "Showing the last loaded signals; the latest refresh failed."
            : "Some very recent launches may not be indexed yet; signals below are the latest available."}{" "}
          <button type="button" className="inline-flex min-h-11 items-center font-medium text-[var(--purple-text)] underline" onClick={() => void radar.refetch()}>Retry</button>
        </p>
      )}
      {radar.data && (
        <div className="grid items-start gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
          <section aria-label="Radar" className="radar-panel rounded-2xl border border-[var(--border)] p-4 sm:p-5">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[15px] font-semibold tracking-[-0.015em]">Sentinel Radar</h2>
              <ul aria-label="Signal legend" className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--dim)]">
                {["launch", "warning", "critical", "reduced"].map((c) => (
                  <li key={c} className="inline-flex items-center gap-1.5">
                    <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: color[c] }} />{label[c]}
                  </li>
                ))}
              </ul>
            </div>
            <svg viewBox="0 0 300 300" className="mx-auto w-full max-w-[340px] sm:max-w-[420px]" role="group" aria-label={`${plotted.length} plotted signals. The activity feed lists the same signals as buttons.`}>
              <defs>
                <linearGradient id="radar-sweep" x1="0" y1="1" x2="0" y2="0">
                  <stop offset="0%" stopColor="var(--purple-text)" stopOpacity="0" />
                  <stop offset="100%" stopColor="var(--purple-text)" stopOpacity="0.55" />
                </linearGradient>
              </defs>
              {[140, 105, 70, 35].map((r, i) => (
                <circle key={r} cx="150" cy="150" r={r} fill="none"
                  stroke={i === 0 ? "var(--border-strong)" : "var(--border)"}
                  strokeDasharray={i === 0 ? undefined : "3 5"} />
              ))}
              <line x1="10" y1="150" x2="290" y2="150" stroke="var(--border)" strokeDasharray="2 6" />
              <line x1="150" y1="10" x2="150" y2="290" stroke="var(--border)" strokeDasharray="2 6" />
              {!reducedMotion && (
                <g>
                  <path d="M150 150 L150 10 A140 140 0 0 1 219 29 Z" fill="var(--purple-text)" opacity="0.07" />
                  <line x1="150" y1="150" x2="150" y2="10" stroke="url(#radar-sweep)" strokeWidth="2" strokeLinecap="round" />
                  <animateTransform attributeName="transform" type="rotate" from="0 150 150" to="360 150 150" dur="8s" repeatCount="indefinite" />
                </g>
              )}
              <circle cx="150" cy="150" r="4" fill="var(--purple-text)" />
              <circle cx="150" cy="150" r="9" fill="none" stroke="var(--purple-line)" />
              {plotted.map((s: any, i: number) => {
                const angle = (i / Math.max(plotted.length, 1)) * Math.PI * 2 - Math.PI / 2;
                const radius = 35 + (i / 16) * 105;
                const cx = 150 + Math.cos(angle) * radius;
                const cy = 150 + Math.sin(angle) * radius;
                const isSel = sel?.id === s.id;
                return (
                  <g key={s.id} className="radar-dot" tabIndex={0} role="button" aria-label={s.title} aria-pressed={isSel}
                    opacity={sel && !isSel ? 0.55 : 1}
                    onClick={() => setSelected(s.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelected(s.id); } }}>
                    <circle cx={cx} cy={cy} r="22" fill="transparent" />
                    {isSel && <circle className="radar-halo" cx={cx} cy={cy} r="11" fill="none" stroke={color[s.category] ?? color.info} strokeWidth="1.5" />}
                    {isSel && <circle cx={cx} cy={cy} r="11.5" fill="none" stroke={color[s.category] ?? color.info} strokeWidth="1.5" />}
                    <circle className="radar-dot-core" cx={cx} cy={cy} r={isSel ? 8 : 6.5}
                      fill={color[s.category] ?? color.info} stroke="var(--surface)" strokeWidth="2" />
                  </g>
                );
              })}
            </svg>
            {viewState === "empty" && <p className="py-2 text-center text-sm text-[var(--dim)]">No genuine events in the most recent signals yet. New Ink launches and snapshot changes will appear here.</p>}
            {viewState === "filtered-empty" && <p className="py-2 text-center text-sm text-[var(--dim)]">No signals in this category match. A category can be empty simply because no event of that kind occurred in the most recent signals.</p>}
            {sel && (
              <div className="mt-3 border-t border-[var(--border)] pt-4 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  {pill(sel.category)}
                  <p className="min-w-0 break-words font-medium leading-snug [overflow-wrap:anywhere]">{sel.title}</p>
                </div>
                <p className="mt-1.5 leading-relaxed text-[var(--dim)]">{sel.detail}</p>
                <p className="mt-2 font-mono text-xs text-[var(--faint)]">
                  {sel.source} · {fmtTime(sel.at)}{sel.blockNumber ? ` · block ${sel.blockNumber}` : ""}
                </p>
                {sel.evidence?.length > 0 && (
                  <dl className="mt-3 space-y-1 rounded-lg bg-[var(--surface-2)] p-3 font-mono text-xs">
                    {sel.evidence.map((r: any) => (
                      <div key={r.label} className="flex flex-wrap justify-between gap-x-4 gap-y-0.5">
                        <dt className="text-[var(--faint)]">{r.label}</dt>
                        <dd className="break-all">{r.before} → {r.after}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  {sel.address && <button type="button" className={btnDark} onClick={() => onOpen(sel.address)}>View token</button>}
                  {sel.txHash && <a className={btnOutline} href={`https://explorer.inkonchain.com/tx/${sel.txHash}`} target="_blank" rel="noreferrer">Ink explorer</a>}
                  {sel.address && (
                    <a className={btnGhost} href="#alerts"
                      onClick={() => saveAlertIntent({
                        contract: sel.address,
                        eventId: String(sel.id),
                        ticker: sel.ticker || undefined,
                        name: sel.name && sel.name !== "On-chain launch" ? sel.name : undefined,
                      })}>
                      Create alert
                    </a>
                  )}
                </div>
              </div>
            )}
          </section>
          <section aria-label="Activity feed" className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-[15px] font-semibold tracking-[-0.015em]">Activity feed</h2>
              <span className="font-mono text-[11px] text-[var(--faint)]">{signals.length} shown · radar plots newest 16 in view</span>
            </div>
            <ul className="radar-feed-scroll mt-2 max-h-[560px] divide-y divide-[var(--border)] overflow-y-auto lg:max-h-[640px]">
              {signals.map((s: any) => {
                const isSel = sel?.id === s.id;
                return (
                  <li key={s.id}>
                    <button type="button" onClick={() => setSelected(s.id)} aria-pressed={isSel}
                      className={`relative flex min-h-11 w-full items-start gap-3 rounded-r-lg py-3 pl-3 pr-2 text-left text-sm transition-colors duration-150 hover:bg-[var(--surface-2)] ${isSel ? "bg-[var(--purple-soft)]" : ""}`}>
                      {isSel && <span aria-hidden className="absolute inset-y-2 left-0 w-[3px] rounded-full bg-[var(--purple-text)]" />}
                      <span aria-hidden className="mt-[7px] h-2 w-2 shrink-0 rounded-full" style={{ background: color[s.category] ?? color.info }} />
                      <span className="min-w-0 flex-1">
                        <span className="block break-words font-medium leading-snug [overflow-wrap:anywhere]">{s.title}</span>
                        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                          {pill(s.category)}
                          <span className="font-mono text-[11px] text-[var(--faint)]">{s.source}</span>
                        </span>
                      </span>
                      <span className="shrink-0 pt-0.5 font-mono text-[11px] text-[var(--faint)]">{fmtTime(s.at)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {viewState === "filtered-empty" && (
              <p className="py-4 text-sm text-[var(--dim)]">
                No events match this filter or search.{" "}
                <button type="button" className="inline-flex min-h-11 items-center font-medium text-[var(--purple-text)] underline"
                  onClick={() => { setFilter("all"); setSearch(""); setMinRisk(0); }}>
                  Clear filter and search
                </button>
              </p>
            )}
            {viewState === "empty" && <p className="py-4 text-sm text-[var(--dim)]">No events yet in the most recent signals.</p>}
          </section>
        </div>
      )}
      <HookMonitorPanel onOpen={onOpen} />
    </div>
  );
}
