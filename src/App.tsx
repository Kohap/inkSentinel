import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, useSpaceViewer } from "./spaceShim";
import { actionFields } from "./fieldsShim";
import {
  AlertTriangle, ArrowRight, ArrowUpRight, BadgeCheck, Bell, Check,
  CircleCheck, Copy, ExternalLink, Inbox, Maximize2, Minimize2, MoreHorizontal,
  ArrowUpDown, ChevronDown, OctagonAlert, RefreshCw, ShieldAlert, ShieldCheck, SlidersHorizontal, Star,
  TriangleAlert, X,
} from "lucide-react";
import type { Actions } from "./contract";
import { api, saveAlertIntent, serverNow, type ApiResponse } from "./api";
import { Drop, InkFooter, InkHeader, type Route } from "./InkShell";
import { HeroArt, ScannerArt } from "./artwork";
import { HeroMotion, MOTION_KIT } from "./motion";
import "./Preview.css";
// Monitor/alerts/radar/report UI (incl. recharts timelines) and the
// Pro panel load on demand: none of it is needed for first paint, and
// together they were most of the initial mobile bundle.
const AlertsPage = lazy(() => import("./monitor").then((m) => ({ default: m.AlertsPage })));
const RadarPage = lazy(() => import("./monitor").then((m) => ({ default: m.RadarPage })));
const CreatorPassport = lazy(() => import("./monitor").then((m) => ({ default: m.CreatorPassport })));
const HookMonitorPanel = lazy(() => import("./monitor").then((m) => ({ default: m.HookMonitorPanel })));
const ReportButtons = lazy(() => import("./monitor").then((m) => ({ default: m.ReportButtons })));
const TimelineSection = lazy(() => import("./monitor").then((m) => ({ default: m.TimelineSection })));
const RiskDistributionChart = lazy(() => import("./chart").then((m) => ({ default: m.RiskDistributionChart })));
const LazyFallback = ({ label }: { label: string }) => (
  <p role="status" className="py-6 text-center text-sm text-[var(--dim)]">{label}</p>
);
import { TokenLogo } from "./logo";
import { LazyBoundary } from "./lazyBoundary";
const TokenHero = lazy(() => import("./tokenPage").then((m) => ({ default: m.TokenHero })));
const TokenUtilitySections = lazy(() => import("./tokenPage").then((m) => ({ default: m.TokenUtilitySections })));
const TokenTransparency = lazy(() => import("./tokenPage").then((m) => ({ default: m.TokenTransparency })));
import { useLaunchSync, usePublicationSync } from "./launchSync";
import { deriveLaunchDisplay, feeDisclosureSummary, launchStatusCopy } from "../shared/tokenLaunch";
import { AccountMenu } from "./account";
import { acquireModal, isTopModal } from "./modalStack";
// Privy (wallet/email auth SDK) loads only when sign-in is requested;
// guests and session-token holders never download it. Once loaded it
// stays mounted so the Privy modal survives the dialog closing.
const SignInDialog = lazy(() => import("./privyBridge").then((m) => ({ default: m.SignInDialog })));
// Shared with the scorer so rows, drawer and breakdown floor age the
// same way against the same snapshot clock (predeploy review).
import { ageAtSnapshotLabel, ageLabel, ageShort } from "../shared/age";
import { feeBreakdown } from "../shared/fee";
import { estimateExit } from "./exit";

const FIELDS = actionFields<Actions>();

type Board = ApiResponse<typeof api, "getBoard">;
type Launch = Board["launches"][number];
type Detail = ApiResponse<typeof api, "getLaunch">;
type Band = "lower" | "caution" | "high" | "extreme";
type Coverage = "complete" | "partial" | "insufficient";
type Sort = "volume" | "newest" | "mcap" | "liquidity" | "riskLow" | "riskHigh" | "change" | "trades";
type View = "all" | "new" | "watchlist";
type Page = Route | "notfound";

const PAGE_SIZE = 25;

// Last-known-good homepage board (cycle 35): a reload during a
// transient board-read failure showed blank stats. The last
// successful default board is kept in local storage, stripped of
// account state, and shown labelled with its snapshot time while
// the fresh read retries. Public launch data only.
const LAST_GOOD_BOARD_KEY = "inksentinel-last-good-board";
function readLastGoodBoard(): Board | undefined {
  try {
    const raw = window.localStorage.getItem(LAST_GOOD_BOARD_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Board;
    return parsed && Array.isArray(parsed.launches)
      && parsed.stats?.fetchedAt ? parsed : undefined;
  } catch { return undefined; }
}
function saveLastGoodBoard(data: Board): void {
  try {
    const clean = {
      ...data,
      launches: data.launches.map((l: Launch) => ({ ...l, watched: false })),
      watchlist: [], hasAccount: false, canWrite: false,
    };
    window.localStorage.setItem(LAST_GOOD_BOARD_KEY, JSON.stringify(clean));
  } catch { /* storage full/private mode: cache is best-effort */ }
}
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

const BAND_LABEL: Record<Band, string> = {
  lower: "Lower risk", caution: "Caution", high: "High risk", extreme: "Extreme",
};
const BAND_COLOR: Record<Band, string> = {
  lower: "var(--emerald)", caution: "var(--amber)",
  high: "var(--orange)", extreme: "var(--red)",
};
const BAND_RANGE: Record<Band, string> = {
  lower: "0–34", caution: "35–59", high: "60–79", extreme: "80–100",
};
const BAND_ICON: Record<Band, ReactNode> = {
  lower: <ShieldCheck className="h-3.5 w-3.5" aria-hidden />,
  caution: <TriangleAlert className="h-3.5 w-3.5" aria-hidden />,
  high: <AlertTriangle className="h-3.5 w-3.5" aria-hidden />,
  extreme: <OctagonAlert className="h-3.5 w-3.5" aria-hidden />,
};
const COVERAGE_LABEL: Record<Coverage, string> = {
  complete: "All scored fields present",
  partial: "Partial assessment",
  insufficient: "Insufficient data",
};

const HOOK_LABELS: [string, string][] = [
  ["antiSnipe", "Anti-snipe"], ["antiMev", "Anti-MEV"], ["maxTx", "Max tx"],
  ["backedFloor", "Backed floor"], ["deepenLps", "Deepen LPs"],
  ["autoBurn", "Auto-burn"], ["holderAirdrop", "Holder airdrop"],
  ["buybackVesting", "Buyback vesting"], ["dynamicFees", "Dynamic fees"],
  ["hookToCreator", "Fees to creator"],
  ["creatorShareToHook", "Creator share to hook"], ["customHook", "Custom hook"],
];

const btnBase = "inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-lg px-4 py-2 text-sm font-medium tracking-[-0.01em] transition-[background-color,color,border-color] duration-150 ease-out disabled:pointer-events-none disabled:opacity-50";
const btnPrimary = `${btnBase} bg-[var(--purple)] text-white hover:bg-[var(--purple-hover)]`;
const btnDark = `${btnBase} bg-[var(--solid-bg)] text-[var(--solid-fg)] hover:bg-[var(--solid-hover)]`;
const btnOutline = `${btnBase} border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] hover:border-[var(--text)] hover:bg-[var(--surface-2)]`;
const btnGhost = `${btnBase} text-[var(--dim)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]`;

/* ------------------------------------------------ helpers */

function usd(n: number): string {
  if (!Number.isFinite(n)) return "unknown";
  // Sign before the dollar sign; band on the rounded value so
  // 999.6 does not print $1000 beside $1.00k (reaudit 16).
  if (n < 0) return `-${usd(-n)}`;
  const r = Math.round(n);
  if (r >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (r >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (r >= 10_000) return `$${(n / 1_000).toFixed(1)}k`;
  if (r >= 1_000) return `$${(n / 1_000).toFixed(2)}k`;
  return `$${r}`;
}

function safeHttpUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password) return null; // credential-bearing lookalike
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch { return null; }
}

// Reaudit 8: a button labelled X / Telegram must not point at an
// arbitrary self-reported host. https only, exact host allowlist.
function safeSocialUrl(raw: string, hosts: string[]): string | null {
  const href = safeHttpUrl(raw);
  if (!href) return null;
  const url = new URL(href);
  return url.protocol === "https:" && hosts.includes(url.hostname)
    ? href : null;
}

function shortAddr(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

function displayAmount(launch: Launch, key: "marketCap" | "liquidity" | "volume24h"): string {
  // Unknowns keys come from shared/scoring.ts ("market cap"), not the
  // FDV display label; mapping to "FDV" rendered unknown FDV as $0.
  const field = { marketCap: "market cap", liquidity: "liquidity", volume24h: "24h volume" }[key];
  return launch.unknowns.includes(field) ? "Unknown" : usd(launch[key]);
}

/** Fee components, never the extra alone as if it were the total:
 *  mandatory Hookit base plus hook tax / Evolve fee (shared/fee). */
function feeLabel(launch: Launch): string {
  return feeBreakdown({
    rail: launch.rail, evolve: launch.evolve,
    effectiveFeeBps: launch.effectiveFeeBps,
    dynamicFees: launch.hooks?.dynamicFees,
    antiSnipe: launch.hooks?.antiSnipe,
  }).shortText;
}
function feeDetail(launch: Launch): string {
  return feeBreakdown({
    rail: launch.rail, evolve: launch.evolve,
    effectiveFeeBps: launch.effectiveFeeBps,
    dynamicFees: launch.hooks?.dynamicFees,
    antiSnipe: launch.hooks?.antiSnipe,
  }).text;
}

function BandPill({ band, score, compact = false }: { band: Band; score?: number; compact?: boolean }) {
  return (
    <span className={`pv-badge pv-${band}${compact ? " pv-badge-sm" : ""}`}>
      {BAND_LABEL[band]}
      {score != null && <b>{score}</b>}
    </span>
  );
}

/* Freshness bands (48h stabilization): 0-45 healthy, 45-60
   delayed, 60-90 stale, over 90 critical. Refresh runs every
   30 minutes, so one missed slot is delayed, not yet stale. */
const STALE_MINUTES = 45;
function isStale(fetchedAt: number): boolean {
  return fetchedAt > 0 && Math.floor(serverNow() / 1000) - fetchedAt > STALE_MINUTES * 60;
}

function snapshotAgeLabel(fetchedAt: number): string {
  if (!fetchedAt) return "";
  const mins = Math.max(0, Math.floor((serverNow() / 1000 - fetchedAt) / 60));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min old`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ${mins % 60} min old`;
  return `${Math.floor(hours / 24)} d old`;
}

function snapshotLabel(fetchedAt: number): string {
  if (!fetchedAt) return "no successful update yet";
  const d = new Date(fetchedAt * 1000);
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} · ${hh}:${mm} UTC`;
}

function CoveragePill({ coverage }: { coverage: Coverage }) {
  return (
    <span className="inline-flex items-center whitespace-nowrap rounded-full border border-[var(--border-strong)] px-2 py-0.5 text-[11px] font-medium text-[var(--dim)]">
      {COVERAGE_LABEL[coverage]}
    </span>
  );
}

function Panel({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-[var(--border)] bg-[var(--surface)] ${className}`}>
      {children}
    </section>
  );
}

function PanelHeader({ title, description, action }: {
  title: string; description?: string; action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5">
      <div className="min-w-0">
        <h2 className="text-[15px] font-semibold tracking-[-0.015em]">{title}</h2>
        {description && <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]">{description}</p>}
      </div>
      {action}
    </div>
  );
}

/** Sentinel Risk Dial (Motion Kit): 101 fine radial ticks over a
 *  270° sweep, one per index point. Ticks up to the score take the
 *  band colour, the score tick itself is a longer needle, and the
 *  published band thresholds (35/60/80) are major ticks. The number
 *  is shown immediately; only the ticks reveal, in score order.
 *  Insufficient coverage greys every tick so missing evidence never
 *  reads as a calm colour, while a valid zero still shows its needle
 *  at 0. Coverage/version/freshness stay as text beside the dial. */
function ScoreDial({ score, band, coverage, size = 76 }: {
  score: number; band: Band; coverage?: Coverage; size?: number;
}) {
  const insufficient = coverage === "insufficient";
  const color = insufficient ? "var(--ink-4)" : BAND_COLOR[band];
  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}
      role="img" aria-label={`Risk index ${score} of 100, ${BAND_LABEL[band]}${insufficient ? ", insufficient data" : ""}`}>
      <svg viewBox="0 0 200 200" width={size} height={size} aria-hidden="true">
        {Array.from({ length: 101 }, (_, i) => {
          const on = i <= clamped;
          const needle = i === clamped;
          const major = i === 35 || i === 60 || i === 80;
          return (
            <path key={i} className={on ? "mk-tick" : undefined}
              style={on ? { animationDelay: `${i * 3}ms` } : undefined}
              d={`M100 14V${needle ? 42 : major ? 34 : i % 10 === 0 ? 30 : 24}`}
              transform={`rotate(${-135 + i * 2.7} 100 100)`}
              stroke={on ? color : "var(--border-strong)"}
              strokeWidth={needle ? 4.4 : major ? 3.4 : 2.6}
              strokeLinecap="round"
              opacity={on ? (insufficient ? 0.75 : 1) : 0.7} />
          );
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-mono text-lg font-semibold leading-none" style={{ color }}>
          {score}
        </span>
        <span className={`mt-1 font-medium uppercase text-[var(--faint)] ${insufficient ? "text-[8px]" : "text-[9px] tracking-wide"}`}>
          {insufficient ? "Insufficient" : BAND_LABEL[band]}
        </span>
      </div>
    </div>
  );
}

function Change({ value }: { value: number }) {
  const up = value >= 0;
  return (
    <span className="font-mono text-[13px]" style={{ color: up ? "var(--emerald)" : "var(--red)" }}>
      {up ? "+" : ""}{value >= 1000 ? value.toFixed(0) : value.toFixed(1)}%
    </span>
  );
}

/* ------------------------------------------------ shared depth comparison */

function ExitEstimateView({ launch, compact = false }: { launch: Launch; compact?: boolean }) {
  const [position, setPosition] = useState(500);
  const liquidity = launch.unknowns.includes("liquidity") ? null : launch.liquidity;
  const input = { ...launch, liquidity };
  const est = estimateExit(input, position);
  const display = (value: ReturnType<typeof estimateExit>) =>
    value.status === "zero" ? "Zero reported liquidity" : value.share == null ? "Unavailable"
      : (value.share * 100).toFixed(2) + (launch.liquidityUnstable
        ? "% of last stable liquidity"
        : "% of reported liquidity");
  return (
    <div>
      <p className="text-sm">
        {launch.liquidityUnstable
          ? <>Last stable liquidity {liquidity == null ? "unknown" : usd(liquidity)}
              {" "}(reported {usd(launch.reportedLiquidity)} is unstable/unverified)</>
          : <>Reported Hookit pool liquidity {liquidity == null ? "unknown" : usd(liquidity)} (not an all-pool aggregate)</>}
      </p>
      {!compact && [100, 500, 1000, 5000].map(x => (
        <div key={x} className="flex flex-wrap justify-between gap-2 py-1 text-sm">
          <span>{usd(x)}</span><span>{display(estimateExit(input, x))}</span>
        </div>
      ))}
      <label className="mt-4 block text-sm font-medium" htmlFor={compact ? "landing-exit-position" : "exit-position"}>
        Your position {usd(position)} · {display(est)}
      </label>
      <input id={compact ? "landing-exit-position" : "exit-position"}
        type="range" min={10} max={10000} step={10} value={position}
        onChange={(e) => setPosition(Number(e.target.value))}
        aria-label="Position size in dollars"
        className="mt-2 w-full accent-[var(--purple)]" />
      <ul className="mt-3 space-y-1 text-xs leading-relaxed text-[var(--faint)]">
        {est.notes.map((n) => <li key={n}>· {n}</li>)}
      </ul>
    </div>
  );
}

/* ------------------------------------------------ launch row + detail */

function useStarAttach(watched: boolean) {
  const [attaching, setAttaching] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  const trigger = () => {
    if (watched) return;
    setAttaching(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setAttaching(false), 520);
  };
  return { attaching, trigger };
}

function LaunchRow({ launch, asOf, showWatch, selected = false, priority = false, watchBusy = false, onOpen, onToggleWatch }: {
  launch: Launch; asOf: number; rank?: number; showWatch: boolean; selected?: boolean; priority?: boolean; watchBusy?: boolean;
  onOpen: () => void; onToggleWatch: () => void;
}) {
  const changeUnknown = launch.unknowns.includes("24h change");
  const star = useStarAttach(launch.watched);
  return (
    <div className="pv-line" data-selected={selected || undefined}>
      <button type="button" onClick={onOpen}
        aria-label={`Open ${launch.name} (${launch.ticker}) risk detail, index ${launch.score}, ${COVERAGE_LABEL[launch.coverage]}`}
        className="pv-record pv-scgrid">
        <span className="pv-token">
          <TokenLogo address={launch.address} ticker={launch.ticker} size={39} priority={priority} />
          <b>
            <strong>{launch.name}</strong>
            <small>
              ${launch.ticker}
              {launch.affiliated && (
                <span className="pv-affiliated" title="InkSentinel's own token, scored by the same engine and weights">
                  {" "}· InkSentinel token
                </span>
              )}
              <span className="pv-mobileage"> · {ageShort(launch.launchedAt, asOf)} old</span>
              <em>{shortAddr(launch.address)}</em>
            </small>
          </b>
        </span>
        <span className="pv-age">{ageShort(launch.launchedAt, asOf)}</span>
        <span className="pv-mcap">{displayAmount(launch, "marketCap")}</span>
        <span>
          <em className="pv-lab">Liquidity (Hookit pool)</em>{displayAmount(launch, "liquidity")}
          {launch.liquidityUnstable && (
            <small className="block text-[11px] font-medium text-[var(--amber)]"
              title={launch.liquidityBasis?.ruleText}>
              unstable · reported {usd(launch.reportedLiquidity)} unverified · scoring last stable
            </small>
          )}
        </span>
        <span><em className="pv-lab">24h volume</em>{displayAmount(launch, "volume24h")}</span>
        <span className="pv-change">
          <em className="pv-lab">24h change</em>
          {changeUnknown ? "Unknown" : (
            <span className={launch.change24h >= 0 ? "pv-pos" : "pv-neg"}>
              {launch.change24h >= 0 ? "+" : ""}{launch.change24h >= 1000 || launch.change24h <= -1000
                ? launch.change24h.toFixed(0) : launch.change24h.toFixed(2)}%
            </span>
          )}
        </span>
        <span className="pv-risk">
          <BandPill band={launch.band} score={launch.score} />
          <span className="pv-coverage">{COVERAGE_LABEL[launch.coverage]}</span>
        </span>
        <span aria-hidden />
      </button>
      {showWatch && (
        <button type="button" aria-disabled={watchBusy || undefined} onClick={() => { if (watchBusy) return; star.trigger(); onToggleWatch(); }}
          aria-label={launch.watched ? `Remove ${launch.ticker} from watchlist (note is kept)` : `Add ${launch.ticker} to watchlist`}
          aria-pressed={launch.watched || star.attaching}
          data-attaching={star.attaching || undefined}
          className="pv-save watch-star">
          <span className="watch-star-icon">
            <svg className="pv-star" viewBox="0 0 24 24" aria-hidden="true">
              <path fill={launch.watched || star.attaching ? "var(--purple-text)" : "none"}
                d="m12 2 3.1 6.5 7.1 1-5.1 5 1.2 7-6.3-3.4-6.3 3.4 1.2-7-5.1-5 7.1-1Z" />
            </svg>
          </span>
        </button>
      )}
    </div>
  );
}

function SheetSection({ title, description, children }: {
  title: string; description?: string; children: ReactNode;
}) {
  return (
    <section className="border-t border-[var(--border)] px-5 py-6 sm:px-8">
      <h3 className="text-sm font-semibold tracking-tight">{title}</h3>
      {description && <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">{description}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

const REPAIR: Record<string, string> = {
  "Liquidity depth": "deeper, sustained pool liquidity would cut exit risk directly.",
  "FDV / liquidity": "liquidity growing toward FDV, or FDV cooling to what liquidity can support.",
  // Stored breakdowns from before the FDV rename keep the old label.
  "Market cap / liquidity": "liquidity growing toward FDV, or FDV cooling to what liquidity can support.",
  "24h volume": "sustained organic volume over days, not one spike.",
  "24h trades": "higher observed trade count. Distinct trader count is unknown.",
  Age: "time survived without a liquidity pull or creator exit.",
  "Hook protections": "protective modules are set at launch on standard rails, only a relaunch with anti-snipe, anti-MEV, max-tx or a backed floor repairs this.",
  "Effective fee": "a lower effective fee; on Evolve coins the decider can cut it immediately, on standard rails only a relaunch changes it.",
  "Fee alignment": "fee routing that stops feeding the creator; set at launch on standard rails.",
  "Creator history": "a track record of launches that did not strand holders; nothing else substitutes.",
  "Public footprint": "a real, accountable public presence, links alone do not verify identity.",
  Volatility: "price settling into a range liquidity can actually support.",
  "Quote asset": "a liquid ETH or stablecoin pair instead of an exotic quote.",
  "Bonding phase": "graduating off the bonding curve into a full pool.",
};

const HOOK_MEANING: Record<string, string> = {
  antiSnipe: "Early buys pay a decaying tax, blunting sniper bots in the first blocks.",
  antiMev: "Restricts same-block direction reversals by one origin (buy-then-sell patterns); same-direction repeats may still be allowed. Exact behaviour depends on deployment.",
  maxTx: "Caps single-transaction size relative to supply.",
  backedFloor: "A reserve vault backs a redeemable floor price that does not go down.",
  deepenLps: "Part of fees is recycled into deeper liquidity over time.",
  autoBurn: "Part of fees buys and burns supply.",
  holderAirdrop: "Part of fees is redistributed to holders in epochs.",
  buybackVesting: "Buyback value vests instead of dumping at once.",
  dynamicFees: "Trade fee can move with conditions; cost is less predictable.",
  hookToCreator: "Hook fees flow to the creator wallet. Alignment depends on the creator.",
  creatorShareToHook: "Creator's fee share feeds the hook instead of the creator.",
  customHook: "Builder-written hook code beyond Hookit's standard modules.",
};

type DetailTab = "overview" | "risk" | "hooks" | "timeline" | "creator";
const DETAIL_TABS: [DetailTab, string][] = [
  ["overview", "Overview"], ["risk", "Risk breakdown"], ["hooks", "Hooks"],
  ["timeline", "Timeline"], ["creator", "Creator"],
];

function LaunchDetail({ address, full, initial, snapshotAt, hasAccount, showWatch, watchBusy = false, onClose, onToggleFull, onToggleWatch, onOpen, onCreator, onAlerts, onToast }: {
  address: string;
  /** Full-page analysis mode (shareable via analysis=full); same mounted
   *  component, so tab, note draft and scroll survive the switch. */
  full: boolean;
  /** Board row for this token when known, so identity and headline
   *  metrics render immediately while the detail query loads. */
  initial?: Launch;
  snapshotAt: number;
  hasAccount: boolean;
  showWatch: boolean;
  onClose: () => void;
  onToggleFull: () => void;
  watchBusy?: boolean;
  onToggleWatch: (watch: boolean) => void;
  onOpen: (address: string) => void;
  onCreator: (creator: string) => void;
  onAlerts: () => void;
  onToast: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const detail = useQuery({
    queryKey: ["launch", address],
    queryFn: ({ signal }) => api.getLaunch({ address }, signal),
    // An open drawer must converge on a new publication even if the
    // revision check is failing; board/monitor/radar already poll.
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  // Awaiting Hookit indexing: bounded background recheck (8 x 15s),
  // cancelled on navigation/address change, resolves in place when
  // the launch is scored. Manual Retry restarts the bound.
  const [indexRechecks, setIndexRechecks] = useState(0);
  const awaitingIndexing = detail.data?.indexing?.state === "awaiting-hookit-indexing";
  useEffect(() => { setIndexRechecks(0); }, [address]);
  useEffect(() => {
    if (!awaitingIndexing || indexRechecks >= 8) return;
    const t = window.setTimeout(() => {
      setIndexRechecks((n) => n + 1);
      void detail.refetch();
    }, 15_000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awaitingIndexing, indexRechecks, address]);
  const [tab, setTab] = useState<DetailTab>("overview");
  const [noteDraft, setNoteDraft] = useState<string | null>(null);
  // Drafts stashed per address (reaudit 16): a hash edit or
  // Back/Forward token switch bypassed the discard confirmation
  // and silently destroyed an unsaved private note.
  const noteDrafts = useRef(new Map<string, string>());
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [pendingOpen, setPendingOpen] = useState<string | null>(null);
  const [pendingAlerts, setPendingAlerts] = useState(false);
  const [closing, setClosing] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [dragY, setDragY] = useState(0);
  const sheetRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const overflowBtn = useRef<HTMLButtonElement>(null);
  const overflowRef = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  const touchStart = useRef<{ y: number; active: boolean }>({ y: 0, active: false });
  const closeTimer = useRef<number | undefined>(undefined);

  const d: Detail | undefined = detail.data;
  // Identity immediately from the board row; a loaded detail that says
  // "not in snapshot" overrides it. Owner state likewise falls back to
  // the board's until the detail lands.
  const launch = d ? d.launch : (initial?.address === address ? initial : undefined);
  const detailStar = useStarAttach(launch?.watched ?? false);
  const footerStar = useStarAttach(launch?.watched ?? false);
  const owner = d ? d.hasAccount : hasAccount;
  const dirty = noteDraft !== null && d != null && noteDraft !== d.note;

  // Token switching without reopening: the drawer stays mounted, per-token
  // state resets, the tab is kept, content crossfades via key change.
  const prevAddress = useRef(address);
  useEffect(() => {
    if (prevAddress.current === address) return;
    if (noteDraft !== null) noteDrafts.current.set(prevAddress.current, noteDraft);
    prevAddress.current = address;
    window.clearTimeout(closeTimer.current);
    setNoteDraft(noteDrafts.current.get(address) ?? null);
    setCopied(false);
    setCopyFailed(false);
    setConfirmDiscard(false);
    setPendingOpen(null);
    setPendingAlerts(false);
    setOverflowOpen(false);
    setClosing(false);
    scrollRef.current?.scrollTo({ top: 0 });
  }, [address]);
  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  const saveNote = useMutation({
    mutationFn: (note: string) => api.setWatchNote({ address, note }),
    onSuccess: (_r, savedNote) => {
      // Only clear the draft this save actually sent; a newer edit
      // typed mid-save (if the field was re-enabled) stays dirty.
      setNoteDraft((draft) => (draft === savedNote ? null : draft));
      setConfirmDiscard(false);
      void queryClient.invalidateQueries({ queryKey: ["launch", address] });
      void queryClient.invalidateQueries({ queryKey: ["board"] });
      void queryClient.invalidateQueries({ queryKey: ["alerts"] });
      void queryClient.invalidateQueries({ queryKey: ["monitor"] });
    },
  });

  const finishClose = () => {
    if (closing) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { onClose(); return; }
    setClosing(true);
    closeTimer.current = window.setTimeout(onClose, 220);
  };
  const requestClose = () => {
    if (dirty) { setPendingOpen(null); setPendingAlerts(false); setConfirmDiscard(true); return; }
    finishClose();
  };
  const requestOpen = (target: string) => {
    if (dirty) { setPendingOpen(target); setPendingAlerts(false); setConfirmDiscard(true); return; }
    onOpen(target);
  };
  const requestAlerts = () => {
    if (dirty) { setPendingOpen(null); setPendingAlerts(true); setConfirmDiscard(true); return; }
    onAlerts();
  };

  useEffect(() => {
    opener.current = document.activeElement;
    closeBtn.current?.focus();
    const releaseModal = acquireModal("launch-detail");
    return () => {
      releaseModal();
      if (opener.current instanceof HTMLElement) opener.current.focus();
    };
  }, []);
  useEffect(() => {
    if (!overflowOpen) return;
    const outside = (e: Event) => {
      if (!overflowRef.current?.contains(e.target as Node)
        && !overflowBtn.current?.contains(e.target as Node)) setOverflowOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [overflowOpen]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      // A stacked modal (creator passport) owns keys while on top.
      if (!isTopModal("launch-detail")) return;
      if (e.key === "Escape") {
        if (overflowOpen) { setOverflowOpen(false); overflowBtn.current?.focus(); return; }
        requestClose(); return;
      }
      if (e.key !== "Tab" || !sheetRef.current) return;
      const focusable = sheetRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (!sheetRef.current.contains(document.activeElement)) {
        e.preventDefault(); (e.shiftKey ? last : first).focus(); return;
      }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  });

  const maxAbs = useMemo(
    () => Math.max(10, ...(d?.breakdown.map((f) => Math.abs(f.points)) ?? [10])),
    [d],
  );
  const repair = useMemo(() => {
    const excluded = new Set(["Launchpad baseline", "Mismatch floor", "Dead pool floor", "Missing-evidence floor", "Score range adjustment"]);
    return (d?.breakdown ?? [])
      .filter((f) => f.points > 0 && !excluded.has(f.label))
      .sort((a, b) => b.points - a.points)
      .slice(0, 4);
  }, [d]);
  const modules = d?.modules ?? {};
  const moduleFacts: [string, string][] = [];
  // Module parameters are only facts when the module is on: Hookit
  // reports defaults (e.g. hookToCreatorPct 100, anti-snipe tax)
  // for modules that are off.
  if (launch?.hooks.antiSnipe
      && typeof modules.antiSnipeDuration === "number" && modules.antiSnipeDuration > 0) {
    moduleFacts.push(["Anti-snipe duration", `${modules.antiSnipeDuration}s`]);
  }
  if (launch?.hooks.antiSnipe
      && typeof modules.antiSnipeInitialTax === "number" && modules.antiSnipeInitialTax > 0) {
    moduleFacts.push(["Anti-snipe initial tax", `${modules.antiSnipeInitialTax}% decaying over the anti-snipe window`]);
  }
  if (launch?.hooks.maxTx
      && typeof modules.maxTxBps === "number" && modules.maxTxBps > 0) {
    moduleFacts.push(["Max tx", `${(modules.maxTxBps / 100).toFixed(2)}% of supply`]);
  }
  if (launch?.hooks.dynamicFees
      && typeof modules.dynamicFeeMinBps === "number"
      && typeof modules.dynamicFeeMaxBps === "number") {
    moduleFacts.push(["Dynamic fee range",
      `${(modules.dynamicFeeMinBps / 100).toFixed(2)}% to ${(modules.dynamicFeeMaxBps / 100).toFixed(2)}% (headline hook tax is the current setting, not the cap)`]);
  }
  if (typeof modules.hookToCreatorPct === "number" && launch?.hooks.hookToCreator) {
    moduleFacts.push(["Fees to creator", `${modules.hookToCreatorPct}% of hook fees`]);
  }
  const historyAvg = d && d.creatorHistory.length > 0
    ? Math.round(d.creatorHistory.reduce((s, h) => s + h.score, 0) / d.creatorHistory.length)
    : null;

  const ratio = launch && !launch.unknowns.includes("market cap")
    && !launch.unknowns.includes("liquidity") && launch.liquidity > 0
    ? launch.marketCap / launch.liquidity : null;
  const inner = full ? "mx-auto w-full max-w-[1120px]" : "w-full";

  return (
    <div className="fixed inset-0 z-50" role="dialog"
      aria-modal={true}
      aria-label={launch ? `${launch.name} risk detail` : "Launch risk detail"}>
      {!full && (
        <button type="button" aria-hidden tabIndex={-1} onClick={requestClose}
          data-closing={closing || undefined}
          className="detail-backdrop absolute inset-0 h-full w-full cursor-default" />
      )}
      <div ref={sheetRef} data-closing={closing || undefined}
        style={dragY > 0 ? { transform: `translateY(${dragY}px)`, transition: "none" } : undefined}
        className={full
          ? "detail-sheet absolute inset-0 flex flex-col overflow-hidden bg-[var(--bg)]"
          : "detail-sheet absolute bottom-0 right-0 flex h-full max-h-[100dvh] w-full flex-col overflow-hidden border-l border-[var(--border)] bg-[var(--surface)] shadow-[-24px_0_48px_rgba(13,13,16,0.12)] sm:w-[min(820px,72vw)] lg:w-[min(820px,52vw)]"}>
        <div className="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 pb-4 pt-safe-or-4 sm:px-8 sm:py-5"
          onTouchStart={(e) => {
            touchStart.current = {
              y: e.touches[0]?.clientY ?? 0,
              active: !full && window.innerWidth < 640 && (scrollRef.current?.scrollTop ?? 0) <= 0,
            };
          }}
          onTouchMove={(e) => {
            if (!touchStart.current.active) return;
            const dy = (e.touches[0]?.clientY ?? 0) - touchStart.current.y;
            if (dy > 0) setDragY(Math.min(dy, 160));
          }}
          onTouchEnd={() => {
            const shouldClose = touchStart.current.active && dragY > 90;
            touchStart.current.active = false;
            setDragY(0);
            if (shouldClose) requestClose();
          }}>
          {!full && <div aria-hidden className="mx-auto mb-3 h-1 w-10 rounded-full bg-[var(--border-strong)] sm:hidden" />}
          <div className={`${inner} flex items-start gap-3`}>
            {launch && (
              <TokenLogo address={launch.address} ticker={launch.ticker} size={44} className="mt-0.5" priority />
            )}
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-xl font-semibold tracking-tight">
                {launch ? launch.name : "Loading…"}
                {launch && <span className="ml-2 font-mono text-sm font-medium text-[var(--dim)]">${launch.ticker}</span>}
              </h2>
              {launch && (
                <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-[var(--dim)]">
                  <button type="button" aria-label="Copy contract address"
                    className="inline-flex min-h-11 items-center gap-1 underline decoration-dotted"
                    onClick={() => {
                      void Promise.race([
                        navigator.clipboard?.writeText(launch.address) ?? Promise.reject(new Error("no clipboard")),
                        new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error("copy timeout")), 5_000)),
                      ]).then(() => { if (launch.address !== address) return; setCopied(true); setCopyFailed(false); window.setTimeout(() => setCopied(false), 4_000); }).catch(() => { if (launch.address !== address) return; setCopied(false); setCopyFailed(true); });
                    }}>
                    {shortAddr(launch.address)} <Copy className="h-3 w-3" aria-hidden />
                  </button>
                  {copied && <span className="text-[var(--emerald)]">copied</span>}
                  {copyFailed && <span role="status" className="text-[var(--red)]">Copy failed. Select the address to copy it manually.</span>}
                  <span>· Ink · {ageAtSnapshotLabel(launch.launchedAt, d?.snapshotAt ?? snapshotAt)}</span>
                  {isStale(d?.snapshotAt ?? snapshotAt) && (
                    <span role="status" className="text-[var(--amber)]">
                      · snapshot {snapshotAgeLabel(d?.snapshotAt ?? snapshotAt)}, figures may have moved
                    </span>
                  )}
                  <span className="max-sm:hidden">
                    · vs {launch.quoteAsset || "unknown quote"} · {launch.rail || "unknown"} rail
                    {" · "}{feeLabel(launch)}
                    {launch.marketCount > 1 ? ` · ${launch.marketCount} markets` : ""}
                  </span>
                </p>
              )}
            </div>
            {launch && showWatch && (
              <button type="button" aria-disabled={watchBusy || undefined} onClick={() => { if (watchBusy) return; detailStar.trigger(); onToggleWatch(!launch.watched); }}
                aria-pressed={launch.watched || detailStar.attaching}
                data-attaching={detailStar.attaching || undefined}
                aria-label={launch.watched ? `Remove ${launch.ticker} from watchlist (note is kept)` : `Watch ${launch.ticker}`}
                className={`${btnGhost} watch-star min-h-11 shrink-0 px-2.5 ${launch.watched || detailStar.attaching ? "text-[var(--purple-text)]" : ""}`}>
                <span className="watch-star-icon"><Star className="h-5 w-5" fill={launch.watched || detailStar.attaching ? "currentColor" : "none"} aria-hidden /></span>
              </button>
            )}
            <button type="button" onClick={onToggleFull}
              aria-label={full ? "Back to quick view" : "Expand to full analysis"}
              aria-pressed={full}
              className={`${btnGhost} min-h-11 shrink-0 px-2.5`}>
              {full ? <Minimize2 className="h-5 w-5" aria-hidden /> : <Maximize2 className="h-5 w-5" aria-hidden />}
            </button>
            <button ref={closeBtn} type="button" onClick={requestClose}
              aria-label={full ? "Close full analysis" : "Close detail"}
              className={`${btnGhost} min-h-11 shrink-0 px-2.5`}>
              <X className="h-5 w-5" aria-hidden />
            </button>
          </div>
        </div>

        {launch && (
          <div className="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 sm:px-8">
            <div className={`${inner} flex gap-1 overflow-x-auto`} role="tablist"
              aria-label="Token detail sections"
              onKeyDown={(e) => {
                const idx = DETAIL_TABS.findIndex(([t]) => t === tab);
                let next: number | null = null;
                if (e.key === "ArrowRight") next = (idx + 1) % DETAIL_TABS.length;
                else if (e.key === "ArrowLeft") next = (idx - 1 + DETAIL_TABS.length) % DETAIL_TABS.length;
                else if (e.key === "Home") next = 0;
                else if (e.key === "End") next = DETAIL_TABS.length - 1;
                if (next == null) return;
                e.preventDefault();
                const target = DETAIL_TABS[next]?.[0];
                if (!target) return;
                setTab(target);
                document.getElementById(`detail-tab-${target}`)?.focus();
              }}>
              {DETAIL_TABS.map(([value, label]) => (
                <button key={value} type="button" role="tab" id={`detail-tab-${value}`}
                  aria-selected={tab === value} aria-controls={`detail-panel-${value}`}
                  tabIndex={tab === value ? 0 : -1}
                  onClick={() => setTab(value)}
                  className={`relative min-h-11 shrink-0 whitespace-nowrap px-3 text-sm transition-colors duration-150 ${tab === value ? "font-semibold text-[var(--text)]" : "text-[var(--dim)] hover:text-[var(--text)]"}`}>
                  {label}
                  {tab === value && <span aria-hidden className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-[var(--purple-text)]" />}
                </button>
              ))}
            </div>
          </div>
        )}

        {confirmDiscard && (
          <div role="alert" className="shrink-0 border-b border-[var(--border)] bg-[var(--purple-soft)] px-5 py-3 text-sm sm:px-8">
            <div className={`${inner} flex flex-wrap items-center gap-3`}>
              <span className="min-w-0 flex-1">You have an unsaved note. Discard it?</span>
              <button type="button" className={btnOutline} onClick={() => setConfirmDiscard(false)}>Keep editing</button>
              <button type="button" className={btnDark} onClick={() => {
                setConfirmDiscard(false);
                if (pendingOpen) { const t = pendingOpen; setPendingOpen(null); onOpen(t); }
                else if (pendingAlerts) { setPendingAlerts(false); onAlerts(); }
                else finishClose();
              }}>Discard note</button>
            </div>
          </div>
        )}

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className={inner}>
          {detail.isPending && !launch && (
            <div aria-label="Loading breakdown" className="px-5 py-6 sm:px-8">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="skeleton mb-4">
                  <span className="block h-3.5 w-1/3 rounded bg-[var(--surface-2)]" />
                  <span className="mt-2 block h-3 w-full rounded bg-[var(--surface-2)]" />
                </div>
              ))}
              <p className="text-center text-sm text-[var(--dim)]">Loading breakdown…</p>
            </div>
          )}
          {detail.error && !d && (
            <div className="px-5 py-12 text-center sm:px-8">
              <OctagonAlert className="mx-auto h-6 w-6 text-[var(--red)]" aria-hidden />
              <p className="mt-3 text-sm font-medium">Could not load this launch.</p>
              <button type="button" onClick={() => void detail.refetch()} className={`${btnOutline} mt-4`}>Retry</button>
            </div>
          )}
          {d && !launch && d.indexing?.state === "awaiting-hookit-indexing" && (
            <div className="px-5 py-12 text-center sm:px-8" role="status">
              <p className="text-base font-semibold">Seen on Ink · awaiting Hookit indexing</p>
              <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[var(--dim)]">
                This launch is confirmed on Ink (chain 57073) but Hookit has
                not reported it yet, so there is no score to show. It will
                appear here once indexed.
              </p>
              <p className="mt-3 break-all font-mono text-xs text-[var(--faint)]">{address}</p>
              <p className="mt-1 font-mono text-xs text-[var(--faint)]">
                {d.indexing.seenAt ? `${new Date(d.indexing.seenAt * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC` : ""}
                {d.indexing.blockNumber ? ` · block ${d.indexing.blockNumber.toLocaleString()}` : ""}
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <button type="button" className={btnOutline}
                  onClick={() => { setIndexRechecks(0); void detail.refetch(); }}>
                  Retry
                </button>
                <a className={btnGhost} target="_blank" rel="noreferrer"
                  href={`https://explorer.inkonchain.com/address/${address}`}>
                  Ink explorer
                </a>
              </div>
              {indexRechecks >= 8 && (
                <p className="mt-3 text-xs text-[var(--faint)]">
                  Automatic rechecks paused after 2 minutes. Use Retry to check again.
                </p>
              )}
            </div>
          )}
          {d && !launch && d.indexing?.state !== "awaiting-hookit-indexing" && (
            <div className="px-5 py-12 text-center sm:px-8">
              <p className="text-sm text-[var(--dim)]">
                This contract is not in the current Hookit snapshot and no
                Ink launch event was found for it. Check the full contract
                address, or retry in case indexing is still catching up.
              </p>
              <button type="button" onClick={() => void detail.refetch()} className={`${btnOutline} mt-4`}>Retry</button>
            </div>
          )}

          {launch && tab === "overview" && (
            <div key={`overview-${address}`} role="tabpanel" id="detail-panel-overview"
              aria-labelledby="detail-tab-overview" className="detail-panel px-5 py-6 sm:px-8">
              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
                <div className="pv-rings col-span-2 flex items-center gap-3 p-4 lg:col-span-1">
                  <ScoreDial score={launch.score} band={launch.band} coverage={launch.coverage} size={88} />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-[var(--dim)]">Risk index</p>
                    <p className="mt-0.5 font-mono text-lg font-semibold leading-none">
                      {launch.score}<span className="text-sm text-[var(--faint)]">/100</span>
                    </p>
                  </div>
                </div>
                {([
                  [launch.liquidityUnstable ? "Liquidity (last stable, Hookit pool)" : "Liquidity (Hookit pool)",
                    displayAmount(launch, "liquidity")],
                  ["FDV (max supply)", displayAmount(launch, "marketCap")],
                  ["24h volume", displayAmount(launch, "volume24h")],
                ] as [string, string][]).map(([label, value]) => (
                  <div key={label} className="bg-[var(--surface)] p-4">
                    <p className="text-xs font-medium text-[var(--dim)]">{label}</p>
                    <p className="mt-1.5 font-mono text-lg font-semibold leading-none">{value}</p>
                  </div>
                ))}
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <BandPill band={launch.band} score={launch.score} />
                <CoveragePill coverage={launch.coverage} />
                <span className="text-xs text-[var(--faint)]">
                  Scoring v{launch.scoringVersion} · descriptive only, not a probability of loss
                </span>
              </div>
              {launch.liquidityUnstable && (
                <p className="mt-3 flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-2)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--amber)]" aria-hidden />
                  <span>Liquidity unstable/unverified: Hookit most recently reported{" "}
                  {usd(launch.reportedLiquidity)}, which is not treated as verified fact
                  and does not improve the score. Showing and scoring{" "}
                  {displayAmount(launch, "liquidity")}, the last stable verified level.{" "}
                  {launch.liquidityBasis
                    ? <>{launch.liquidityBasis.ruleText}{" "}
                        Observed {launch.liquidityBasis.observedCount} of{" "}
                        {launch.liquidityBasis.requiredCount} required captures over{" "}
                        {(launch.liquidityBasis.elapsedSec / 3600).toFixed(1)}h
                        {launch.liquidityBasis.pending.length
                          ? <>; pending: {launch.liquidityBasis.pending.join(", ")}</>
                          : null}.</>
                    : "A higher level needs at least 12 in-tolerance captures spanning 24h at dense cadence; a lower level needs 3 in-tolerance captures (dense over 90 minutes, or spanning 6 hours)."}</span>
                </p>
              )}
              {launch.quoteAsset === "HKT" && (
                <p className="mt-3 flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-2)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--amber)]" aria-hidden />
                  <span>HKT-quoted depth: liquidity, 24h volume and FDV above are denominated
                  in HKT and converted to USD at the HKT price. A sale exits into HKT first,
                  then HKT must be sold into its own pool, so this depth is not ETH/USD exit
                  depth. Scoring v{launch.scoringVersion} charges +3 for the HKT quote and
                  otherwise treats converted depth like USD depth.</span>
                </p>
              )}
              {ratio != null && ratio >= 20 && (
                <p className="mt-3 flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-2)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--amber)]" aria-hidden />
                  <span>FDV is {ratio >= 100 ? Math.round(ratio).toLocaleString() : ratio.toFixed(0)}× {launch.liquidityUnstable ? "last stable liquidity" : "reported liquidity"}, the headline value cannot be realised by sellers at anywhere near this price.</span>
                </p>
              )}
              <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
                {([
                  ["24h trades", launch.unknowns.includes("24h trades") ? "Unknown" : launch.trades24h.toLocaleString()],
                  ["Creator launches", launch.creator ? String(launch.creatorLaunches) : "unknown"],
                  ["Swap fees (scoring input is the extra)", feeDetail(launch)],
                  ["Quote asset", launch.quoteAsset || "unknown"],
                  ["Rail", launch.rail || "unknown"],
                  ["Markets", String(launch.marketCount)],
                ] as [string, string][]).map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-xs font-medium text-[var(--dim)]">{label}</dt>
                    <dd className="mt-0.5 font-mono text-[13px]">{value}</dd>
                  </div>
                ))}
                <div>
                  <dt className="text-xs font-medium text-[var(--dim)]">24h change</dt>
                  <dd className="mt-0.5 font-mono text-[13px]">
                    {launch.unknowns.includes("24h change") ? "Unknown" : <Change value={launch.change24h} />}
                  </dd>
                </div>
              </dl>
              {launch.unknowns.length > 0 && (
                <p className="mt-5 rounded-lg border border-[var(--border)] bg-[var(--bg-2)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--dim)]">
                  <span className="font-semibold text-[var(--text)]">{COVERAGE_LABEL[launch.coverage]}.</span>{" "}
                  Not reported: {launch.unknowns.join(", ")}. Missing evidence never
                  earns credit in the index.
                </p>
              )}
              {d?.description && (
                <div className="mt-5">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--faint)]">
                    Project description <span className="font-normal normal-case">(self-reported)</span>
                  </h3>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{d.description}</p>
                </div>
              )}
              {launch.flags.length > 0 && (
                <div className="mt-5 flex flex-wrap gap-2">
                  {launch.flags.map((f) => (
                    <span key={f} className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] px-2.5 py-1 text-xs font-medium text-[var(--amber)]">
                      <ShieldAlert className="h-3.5 w-3.5" aria-hidden /> {f}
                    </span>
                  ))}
                </div>
              )}
              {d && (
                <div className="mt-6 flex flex-wrap gap-2">
                  <a href={`https://explorer.inkonchain.com/address/${launch.address}`} target="_blank" rel="noreferrer" className={btnOutline}>
                    Ink explorer <ExternalLink className="h-4 w-4" aria-hidden />
                  </a>
                  {d.twitter && safeSocialUrl(d.twitter.startsWith("http") ? d.twitter : `https://x.com/${d.twitter.replace(/^@/, "")}`, ["x.com", "www.x.com", "twitter.com", "www.twitter.com"]) && (
                    <a href={safeSocialUrl(d.twitter.startsWith("http") ? d.twitter : `https://x.com/${d.twitter.replace(/^@/, "")}`, ["x.com", "www.x.com", "twitter.com", "www.twitter.com"]) ?? "#"}
                      target="_blank" rel="noreferrer" className={btnOutline}>
                      X / Twitter <ExternalLink className="h-4 w-4" aria-hidden />
                    </a>
                  )}
                  {d.website && safeHttpUrl(d.website) && (
                    <a href={safeHttpUrl(d.website) ?? "#"} target="_blank" rel="noreferrer" className={btnOutline}>
                      Website <ExternalLink className="h-4 w-4" aria-hidden />
                    </a>
                  )}
                  {d.telegram && safeSocialUrl(d.telegram, ["t.me", "www.t.me", "telegram.me", "www.telegram.me"]) && (
                    <a href={safeSocialUrl(d.telegram, ["t.me", "www.t.me", "telegram.me", "www.telegram.me"]) ?? "#"} target="_blank" rel="noreferrer" className={btnOutline}>
                      Telegram <ExternalLink className="h-4 w-4" aria-hidden />
                    </a>
                  )}
                  <button type="button" className={btnGhost} onClick={() => setTab("timeline")}>
                    Risk timeline ↓
                  </button>
                </div>
              )}
              {detail.isPending && (
                <p className="mt-5 text-sm text-[var(--dim)]" aria-live="polite">Loading breakdown…</p>
              )}
            </div>
          )}

          {launch && !d && tab !== "overview" && (
            <p className="px-5 py-10 text-center text-sm text-[var(--dim)] sm:px-8" aria-live="polite">
              {detail.error
                ? "This section could not load. Retry from the Overview tab."
                : "Loading this section…"}
            </p>
          )}
          {launch && d && (
            <>
              {tab === "risk" && (
              <div key={`risk-${address}`} role="tabpanel" id="detail-panel-risk"
                aria-labelledby="detail-tab-risk" className="detail-panel">
              <SheetSection title="Score breakdown"
                description="Every factor, its points, and why. Positive points add risk. Factors, floors and any range adjustment sum exactly to the index.">
                <div className={full ? "grid gap-x-10 gap-y-4 sm:grid-cols-2" : "space-y-4"}>
                  {d.breakdown.map((f) => (
                    <div key={f.label}>
                      <div className="flex items-baseline justify-between gap-3 text-sm">
                        <span className="font-medium">{f.label}</span>
                        <span className="font-mono font-semibold" style={{ color: f.points > 0 ? "var(--red)" : f.points < 0 ? "var(--emerald)" : "var(--dim)" }}>
                          {f.points > 0 ? `+${f.points}` : f.points}
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
                        <div className="h-full rounded-full transition-[width] duration-200 ease-out"
                          style={{
                            width: `${Math.min(100, (Math.abs(f.points) / maxAbs) * 100)}%`,
                            background: f.points > 0 ? "var(--red)" : "var(--emerald)",
                          }} />
                      </div>
                      <p className="mt-1 text-xs text-[var(--dim)]">{f.detail}</p>
                    </div>
                  ))}
                </div>
              </SheetSection>

              <SheetSection title="Failure case & repair"
                description="Observed pool fields only, not project claims. Repair levers exclude the universal baseline and are ranked by impact.">
                <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-4 text-sm leading-relaxed text-[var(--dim)]">
                  <p>
                    <span className="font-semibold text-[var(--text)]">Failure case:</span>{" "}
                    {launch.unknowns.some(k => ["market cap", "liquidity", "24h volume"].includes(k)) ? "Key market evidence is missing." : launch.liquidity < 3000
                      ? `exit liquidity is only ${displayAmount(launch, "liquidity")}, even a small sell moves the price hard, and a creator or whale exit can strand everyone else.`
                      : launch.marketCap / Math.max(1, launch.liquidity) > 20
                        ? `FDV is ${(launch.marketCap / Math.max(1, launch.liquidity)).toFixed(0)}x the ${displayAmount(launch, "liquidity")} of liquidity, the headline value cannot be realised by sellers at anywhere near this price.`
                        : launch.volume24h === 0
                          ? "no trades in 24h, this snapshot shows no demonstrated exit at any price."
                          : `a volatility or creator-exit shock against ${displayAmount(launch, "liquidity")} of liquidity; check the depth comparison below at your own position size before trusting depth.`}
                  </p>
                  {repair.length > 0 ? (
                    <>
                      <p className="mt-3 font-semibold text-[var(--text)]">Repair levers (largest actionable factors)</p>
                      <ul className="mt-1.5 space-y-1.5">
                        {repair.map((f) => (
                          <li key={f.label} className="flex gap-2">
                            <span aria-hidden>→</span>
                            <span>
                              <span className="font-medium text-[var(--text)]">{f.label} (+{f.points}):</span>{" "}
                              {REPAIR[f.label] ?? f.detail}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p className="mt-3">No single factor dominates; the index is the accumulation of small risks, so no one repair fixes it.</p>
                  )}
                </div>
              </SheetSection>

              </div>
              )}
              {tab === "timeline" && (
              <div key={`timeline-${address}`} role="tabpanel" id="detail-panel-timeline"
                aria-labelledby="detail-tab-timeline" className="detail-panel">
              <LazyBoundary><Suspense fallback={<LazyFallback label="Loading timeline…" />}><TimelineSection detail={d} onOpen={requestOpen} /></Suspense></LazyBoundary>
              </div>
              )}

              {tab === "hooks" && (
              <div key={`hooks-${address}`} role="tabpanel" id="detail-panel-hooks"
                aria-labelledby="detail-tab-hooks" className="detail-panel">
              <SheetSection title="Hookit-reported settings"
                description="Settings as Hookit reported them in the latest snapshot, not a verified launch-transaction decode. Standard modules are set at launch; Evolve, dynamic-fee and DAO-controlled settings can change, and pending changes are not shown here.">
                <div className="flex flex-wrap gap-2">
                  {HOOK_LABELS.map(([key, label]) => {
                    const on = Boolean(launch.hooks[key]);
                    return (
                      <span key={key}
                        className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-medium"
                        style={on
                          ? { color: "var(--purple-deep)", borderColor: "var(--purple-line)", background: "var(--purple-soft)" }
                          : { color: "var(--faint)", borderColor: "var(--border-strong)" }}>
                        {on ? "✓" : launch.hooks[key] === false ? "-" : "?"} {label}
                      </span>
                    );
                  })}
                  {launch.evolve && (
                    <span className="inline-flex items-center rounded-full border border-[var(--purple-line)] bg-[var(--purple-soft)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--purple-deep)]">
                      ✓ Evolve{launch.evolveDao ? " (DAO)" : ""}
                    </span>
                  )}
                  {launch.velocityFee && (
                    <span className="inline-flex items-center rounded-full border border-[var(--purple-line)] bg-[var(--purple-soft)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--purple-deep)]">✓ Velocity fee</span>
                  )}
                  {launch.gatedBuy && (
                    <span className="inline-flex items-center rounded-full border border-[var(--purple-line)] bg-[var(--purple-soft)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--purple-deep)]">✓ Gated buys</span>
                  )}
                </div>
                <ul className={full ? "mt-4 grid gap-x-10 gap-y-1.5 text-xs leading-relaxed text-[var(--dim)] sm:grid-cols-2" : "mt-4 space-y-1.5 text-xs leading-relaxed text-[var(--dim)]"}>
                  {HOOK_LABELS.filter(([key]) => launch.hooks[key]).map(([key, label]) => (
                    <li key={key}>
                      <span className="font-semibold text-[var(--text)]">{label}:</span> {HOOK_MEANING[key]}
                    </li>
                  ))}
                  {launch.evolve && (
                    <li><span className="font-semibold text-[var(--text)]">Evolve:</span> the decider{launch.evolveDao ? " (DAO-controlled)" : ""} can change the fee split and fee, cuts immediately, raises after notice, and plug or unplug hooks. Current effective fee is shown above; pending changes are unknown here.</li>
                  )}
                  {HOOK_LABELS.every(([key]) => launch.hooks[key] === false) && !launch.evolve && (
                    <li>No hook modules reported, a bare pool with no protections.</li>
                  )}
                </ul>
                {(moduleFacts.length > 0 || launch.factory || launch.poolId) && (
                  <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-t border-[var(--border)] pt-3 font-mono text-xs text-[var(--dim)]">
                    {moduleFacts.map(([k, v]) => (
                      <div key={k} className="contents"><dt>{k}</dt><dd className="text-[var(--text)]">{v}</dd></div>
                    ))}
                    {launch.factory && <div className="contents"><dt>Factory</dt><dd className="break-all">{launch.factory}</dd></div>}
                    {launch.poolId && <div className="contents"><dt>Pool ID</dt><dd className="break-all">{launch.poolId}</dd></div>}
                    <div className="contents"><dt>Markets</dt><dd>{launch.marketCount}</dd></div>
                  </dl>
                )}
              </SheetSection>

              </div>
              )}
              {tab === "overview" && (
              <div className="detail-panel">
              <SheetSection title="Depth comparison">
                <ExitEstimateView launch={launch} />
              </SheetSection>

              <SheetSection title="What remains unknown"
                description="Kept separate from the evidence above. Unknown is not the same as safe.">
                <ul className="space-y-1.5 text-sm leading-relaxed text-[var(--dim)]">
                  <li>· Holder concentration is not included in the score until its data and methodology are validated.</li>
                  <li>· Project description and social links are self-reported; linked accounts are not identity-verified.</li>
                  <li>· The logo is creator-supplied artwork, shown as reported. A familiar logo or ticker does not verify a project, copycats reuse both; the contract address is the identity.</li>
                  <li>· Pending Evolve or DAO setting changes, and the real outcome of a sale, need separate checks.</li>
                  {launch.hooks.customHook && <li>· Custom hook code is present; its behaviour beyond the standard modules is unaudited here.</li>}
                </ul>
              </SheetSection>

              {d.hasAccount && (
                <SheetSection title="Your note"
                  description="Only you can see this note. Saving it adds this launch to your watchlist; removing the star keeps the note.">
                  <label className="sr-only" htmlFor="watch-note">Your note</label>
                  <textarea
                    {...FIELDS.setWatchNote.note}
                    maxLength={2000}
                    id="watch-note"
                    value={noteDraft ?? d.note}
                    onChange={(e) => { setNoteDraft(e.target.value); setConfirmDiscard(false); }}
                    placeholder="Why are you watching this one? Entry idea, red flags to recheck…"
                    rows={3}
                    className="flex w-full resize-y rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] px-4 py-3 text-sm outline-none placeholder:text-[var(--faint)] focus:border-[var(--purple)]"
                  />
                  {(dirty || saveNote.isPending || saveNote.isSuccess) && (
                    <button type="button" aria-disabled={saveNote.isPending || !dirty || undefined}
                      onClick={() => { if (!saveNote.isPending && dirty) saveNote.mutate(noteDraft ?? ""); }}
                      className={`${btnDark} mt-3`}>
                      {saveNote.isPending ? "Saving…" : dirty ? "Save note" : "Note saved"}
                    </button>
                  )}
                  {saveNote.isError && <p role="alert" className="mt-2 text-sm text-[var(--red)]">Note could not be saved. Your draft is kept.</p>}
                </SheetSection>
              )}
              </div>
              )}
              {tab === "creator" && (
              <div key={`creator-${address}`} role="tabpanel" id="detail-panel-creator"
                aria-labelledby="detail-tab-creator" className="detail-panel">
              <SheetSection title="Creator history">
                <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-4">
                  <p className="text-sm leading-relaxed text-[var(--dim)]">
                    {launch.creator
                      ? <>
                          {launch.creatorLaunches} launch{launch.creatorLaunches === 1 ? "" : "es"} from this
                          wallet on Hookit
                          {historyAvg != null && d.creatorHistory.length > 0
                            ? <> · average risk index {historyAvg} (coverage varies across launches) across the {d.creatorHistory.length} other
                              launch{d.creatorHistory.length === 1 ? "" : "es"} shown below
                              {d.creatorHistoryTotal > d.creatorHistory.length
                                ? <> (sample of {d.creatorHistory.length} of {d.creatorHistoryTotal})</>
                                : null}</>
                            : <> · no other launches in this snapshot</>}.
                          History is evidence to investigate, not proof of intent.
                        </>
                      : "Creator wallet not reported, so history cannot be checked. That unknown is scored, not assumed clean."}
                  </p>
                  <div className="mt-3 space-y-1.5 font-mono text-xs text-[var(--dim)]">
                    <p className="break-all">
                      Contract{" "}
                      <button type="button"
                        className="inline-flex min-h-11 items-center gap-1 underline decoration-dotted"
                        aria-label="Copy contract address"
                        onClick={() => {
                          void Promise.race([
                            navigator.clipboard?.writeText(launch.address) ?? Promise.reject(new Error("no clipboard")),
                            new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error("copy timeout")), 5_000)),
                          ]).then(() => { if (launch.address !== address) return; setCopied(true); setCopyFailed(false); window.setTimeout(() => setCopied(false), 4_000); }).catch(() => { if (launch.address !== address) return; setCopied(false); setCopyFailed(true); });
                        }}>
                        {launch.address} <Copy className="h-3 w-3" aria-hidden />
                      </button>
                      {copied && <span className="ml-2 text-[var(--emerald)]">copied</span>}
                      {copyFailed && <span role="status" className="ml-2 text-[var(--red)]">Copy failed. Select the address to copy it manually.</span>}
                    </p>
                    {launch.creator && <p className="break-all">Creator {launch.creator}</p>}
                  </div>
                  {launch.creator && (
                    <button type="button" className={`${btnOutline} mt-3`}
                      onClick={() => onCreator(launch.creator)}>
                      Creator passport
                    </button>
                  )}
                </div>
                {d.creatorHistory.length > 0 && (
                  <div className="mt-4">
                    <h4 className="text-sm font-medium">Creator's other launches</h4>
                    <div className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                      {d.creatorHistory.map((h) => (
                        <button key={h.address} type="button" onClick={() => requestOpen(h.address)}
                          className="flex min-h-11 w-full items-center justify-between gap-3 py-2.5 text-left text-sm transition-colors duration-150 hover:bg-[var(--bg-2)]">
                          <TokenLogo address={h.address} ticker={h.ticker} size={28} />
                          <span className="min-w-0 flex-1 truncate">
                            {h.name} <span className="font-mono text-xs text-[var(--dim)]">${h.ticker}</span>
                            <span className="ml-2 text-xs text-[var(--faint)]">{ageLabel(h.launchedAt, d.snapshotAt)}</span>
                          </span>
                          <span className="shrink-0 font-mono text-xs" style={{ color: BAND_COLOR[h.band] }}>
                            risk {h.score} · {h.coverage ?? "unknown"} coverage · vol {usd(h.volume24h)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </SheetSection>

              </div>
              )}
            </>
          )}
          </div>
        </div>

        {launch && (
          <div className="relative shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-5 pt-3 pb-safe-or-3 sm:px-8">
            <div className={`${inner} flex items-center gap-2`}>
              <a href={`https://www.hookit.fun/token/${launch.address}`} target="_blank" rel="noreferrer"
                className={`${btnDark} flex-1 sm:flex-none sm:px-6`}>
                Open on Hookit <ExternalLink className="h-4 w-4" aria-hidden />
              </a>
              {showWatch && (
                <button type="button" aria-disabled={watchBusy || undefined} onClick={() => { if (watchBusy) return; footerStar.trigger(); onToggleWatch(!launch.watched); }}
                  aria-pressed={launch.watched || footerStar.attaching}
                  data-attaching={footerStar.attaching || undefined}
                  aria-label={launch.watched ? `Remove ${launch.ticker} from watchlist (note is kept)` : `Watch ${launch.ticker}`}
                  className={`${btnOutline} watch-star`}>
                  <span className="watch-star-icon"><Star className="h-4 w-4" fill={launch.watched || footerStar.attaching ? "currentColor" : "none"} aria-hidden /></span>
                  <span className="max-sm:hidden">{launch.watched || footerStar.attaching ? "Watching" : "Watch"}</span>
                </button>
              )}
              <button type="button" onClick={requestAlerts} className={btnOutline}
                aria-label="Open Sentinel alerts and hook monitor">
                <Bell className="h-4 w-4" aria-hidden />
                <span className="max-sm:hidden">Alerts</span>
              </button>
              <span className="relative shrink-0">
                <button ref={overflowBtn} type="button" onClick={() => setOverflowOpen(!overflowOpen)}
                  aria-expanded={overflowOpen} aria-label="More actions: share report"
                  className={`${btnOutline} px-3`}>
                  <MoreHorizontal className="h-5 w-5" aria-hidden />
                </button>
                {overflowOpen && (
                  <div ref={overflowRef} aria-label="Share report"
                    className="detail-panel absolute bottom-full right-0 z-10 mb-2 w-60 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-2 shadow-[0_16px_40px_rgba(13,13,16,0.16)] ">
                    <LazyBoundary><Suspense fallback={<LazyFallback label="Loading report actions…" />}>
                      <ReportButtons address={launch.address} ticker={launch.ticker}
                        canSave={owner} onToast={onToast} menu />
                    </Suspense></LazyBoundary>
                  </div>
                )}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------ landing */

function ScanForm({ initial, onScan, id }: {
  initial: string;
  onScan: (query: string) => void | Promise<void>;
  id: string;
}) {
  const [query, setQuery] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setQuery(initial); }, [initial]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const q = query.trim();
    if (!q) { setError("Enter a contract address, ticker or creator wallet."); return; }
    setError("");
    setBusy(true);
    void Promise.resolve(onScan(q)).finally(() => setBusy(false));
  };
  return (
    <form onSubmit={submit} noValidate>
      <div className="pv-form">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--ink-3)" strokeWidth="1.7" aria-hidden="true">
          <circle cx="10" cy="10" r="7" />
          <path d="m15 15 6 6" />
        </svg>
        <label className="sr-only" htmlFor={id}>Search launches or creator wallets</label>
        <input
          {...FIELDS.getBoard.search}
          maxLength={120}
          id={id}
          type="search"
          autoComplete="off"
          placeholder="Contract, ticker or wallet…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-invalid={error ? true : undefined}
        />
        <button type="submit" className="pv-solid" disabled={busy} aria-busy={busy || undefined}>
          {busy ? "Scanning…" : "Scan"}
          <svg className="pv-arrow" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 12h17m-7-7 7 7-7 7" stroke="currentColor" strokeWidth="1.8" fill="none" />
          </svg>
        </button>
      </div>
      {error && <p role="alert" className="mt-2 text-xs font-medium text-[var(--red)]">{error}</p>}
    </form>
  );
}

function Landing({ data, loading, error, selectedAddress, onRetry, onScanCoin, onBrowse, onOpenLaunch, onCreator, onNavigate }: {
  data: Board | undefined;
  loading: boolean;
  error: boolean;
  selectedAddress: string | null;
  onRetry: () => void;
  onScanCoin: (query: string) => void | Promise<void>;
  onBrowse: () => void;
  onOpenLaunch: (address: string) => void;
  onCreator: (wallet: string) => void;
  onNavigate: (route: Route) => void;
}) {
  const { config: launchConfig, serverNow: launchNow, status: launchStatus } = useLaunchSync();
  const launchDisplay = deriveLaunchDisplay(launchConfig, launchNow);
  const stats = data?.stats;
  const top = data?.launches[0];
  const stale = stats != null && isStale(stats.fetchedAt);
  const ageWarning = stats && Math.floor(serverNow()/1000) - stats.fetchedAt > 90 * 60 ? "critical" : stats && Math.floor(serverNow()/1000) - stats.fetchedAt > 60 * 60 ? "stale" : "delayed";
  const [evidence, setEvidence] = useState<"market" | "risk">("market");
  // Sentinel Eye (Motion Kit, client/src/motion.tsx): glass eye over
  // liquid contours, damped pupil tracking, one ripple per accepted
  // search. Navigation proceeds immediately; motion never gates it.
  const [eyeFocus, setEyeFocus] = useState(false);
  const [scanCount, setScanCount] = useState(0);
  const [scanning, setScanning] = useState(false);
  const submitScan = (query: string) => {
    setScanCount((n) => n + 1);
    setScanning(true);
    window.setTimeout(() => setScanning(false), 950);
    return onScanCoin(query);
  };
  const examples = (data?.launches ?? []).slice(0, 3);
  const tryLaunch = data?.launches.find((l) => l.ticker.toUpperCase() === "HKT") ?? top;
  const statStrip: [string, string, string][] = [
    ["Launches tracked", stats?.pools != null ? stats.pools.toLocaleString() : "Unknown", "Unique Hookit launches on Ink in the latest snapshot."],
    ["24h volume", stats?.volume24h != null ? usd(stats.volume24h) : "Unknown", "Quote-converted dollars traded across tracked launches in 24h; HKT-quoted volume is denominated in HKT."],
    ["New in 24h", stats?.new24h != null ? stats.new24h.toLocaleString() : "Unknown", "Launched in the last day, the least proven cohort."],
    ["Extreme band", stats?.bandCounts?.extreme != null ? stats.bandCounts.extreme.toLocaleString() : "Unknown", "Scoring 80+ in this snapshot. Review risk factors."],
  ];
  return (
    <div>
      <section className="pv-hero"
        data-focus={eyeFocus || undefined} data-scanning={scanning || undefined}>
        {MOTION_KIT
          ? <HeroMotion pulseKey={scanCount} focused={eyeFocus} />
          : <div className="pv-art" aria-hidden="true"><HeroArt /></div>}
        <div className="pv-copy">
          <h1 className="pv-h1">Look inside<br />a&nbsp;Hookit<br />launch.</h1>
          <p>One ticker can hide several contracts. Scan the contract, check liquidity, fees and creator history on Ink, and see what moved the risk score.</p>
          <div onFocus={() => setEyeFocus(true)} onBlur={() => setEyeFocus(false)}>
            <ScanForm id="landing-scan" initial="" onScan={submitScan} />
          </div>
          <div className="pv-sample">
            <span>Free · No wallet required</span>
            {tryLaunch && (
              <>
                <span aria-hidden="true">·</span>
                <button type="button" onClick={() => onOpenLaunch(tryLaunch.address)}
                  aria-label={`Try ${tryLaunch.ticker}, open its risk detail`}>
                  Try {tryLaunch.ticker.toUpperCase()}
                  <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path d="M2 14 14 2M3 2H14V13" />
                  </svg>
                </button>
              </>
            )}
          </div>
        </div>
      </section>

      <section className="pv-example" aria-label="Example launches">
        <div className="pv-sectionhead">
          <div>
            <h2 className="pv-h2">Market activity and risk.</h2>
            <p>Switch views to see what each price move leaves out.</p>
          </div>
          <div role="group" aria-label="Compare launch data" className="pv-switch">
            <button type="button" aria-pressed={evidence === "market"}
              onClick={() => setEvidence("market")}>Market</button>
            <button type="button" aria-pressed={evidence === "risk"}
              onClick={() => setEvidence("risk")}>Risk evidence</button>
          </div>
        </div>
        {stats?.fetchedAt ? (
          <p role="status" className="text-sm text-[var(--dim)]">
            Snapshot {new Date(stats.fetchedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC
            {stale ? ` (${ageWarning}: data may be behind the latest launches)` : ""}
            {error ? " Showing the last loaded data; refresh failed." : ""}
          </p>
        ) : null}
        <p role="status" className="pv-sr">
          {evidence === "market"
            ? "Showing FDV (price x max supply, not circulating market cap), 24h volume and 24h change."
            : "Showing liquidity, fee and risk index."}
        </p>
        {loading && (
          <div aria-label="Loading example launches">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="skeleton border-t border-[var(--line)] py-6">
                <span className="block h-5 w-2/5 rounded bg-[var(--surface-2)]" />
                <span className="mt-2 block h-3.5 w-3/5 rounded bg-[var(--surface-2)]" />
              </div>
            ))}
            <p className="py-2 text-center text-sm text-[var(--dim)]">Loading launches…</p>
          </div>
        )}
        {error && !loading && !data && (
          <div className="border-t border-[var(--line)] py-10 text-center">
            <OctagonAlert className="mx-auto h-6 w-6 text-[var(--red)]" aria-hidden />
            <p className="mt-3 text-sm font-medium">Could not load launch data.</p>
            <p className="mt-1 text-sm text-[var(--dim)]">Launch data unavailable. Retry the load.</p>
            <button type="button" onClick={onRetry} className={`${btnOutline} mt-4`}>Retry</button>
          </div>
        )}
        {data && examples.length === 0 && !loading && (
          <div className="border-t border-[var(--line)] py-10 text-center">
            <Inbox className="mx-auto h-6 w-6 text-[var(--faint)]" aria-hidden />
            <p className="mt-3 text-sm font-medium">No launch data yet.</p>
            <p className="mt-1 text-sm text-[var(--dim)]">The board refreshes on a schedule, every 30 minutes. See /status for freshness.</p>
          </div>
        )}
        <div className="pv-board">
          {examples.map((launch) => {
            // Shared fee label (reaudit 16): the landing examples
            // hard-assumed a 1% base and printed one total even
            // for anti-snipe/dynamic/unknown-rail launches, where
            // every other surface refuses a single total.
            const feeText = feeLabel(launch);
            return (
              <button key={launch.address} type="button" className="pv-row"
                data-selected={selectedAddress === launch.address || undefined}
                onClick={() => onOpenLaunch(launch.address)}
                aria-label={`Open ${launch.name} (${launch.ticker}) risk detail, index ${launch.score}, ${COVERAGE_LABEL[launch.coverage]}`}>
                <span className="flex min-w-0 items-center gap-3.5">
                  <TokenLogo address={launch.address} ticker={launch.ticker} size={44} />
                  <span className="min-w-0">
                    <strong className="truncate">{launch.name}</strong>
                    <small>${launch.ticker} · {shortAddr(launch.address)}
                      
                    </small>
                    <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: BAND_COLOR[launch.band] }} />
                      <span className="font-medium" style={{ color: BAND_COLOR[launch.band] }}>
                        {BAND_LABEL[launch.band]} · {launch.score}
                      </span>
                      <span className="text-[var(--ink-3)]">· {COVERAGE_LABEL[launch.coverage]}</span>
                    </span>
                  </span>
                </span>
                {evidence === "market" ? (
                  <span key="m1" className="pv-pop"><em>FDV (max supply)</em><b>{displayAmount(launch, "marketCap")}</b></span>
                ) : (
                  <span key="r1" className="pv-pop">
                    <em>{launch.liquidityUnstable ? "Liquidity (last stable)" : "Liquidity (Hookit pool)"}</em>
                    <b>{displayAmount(launch, "liquidity")}</b>
                    {launch.liquidityUnstable && (
                      <small className="block text-[11px] font-medium text-[var(--amber)]"
                        title={launch.liquidityBasis?.ruleText}>
                        reported {usd(launch.reportedLiquidity)} unverified
                      </small>
                    )}
                  </span>
                )}
                {evidence === "market" ? (
                  <span key="m2" className="pv-pop"><em>24h volume</em><b>{displayAmount(launch, "volume24h")}</b></span>
                ) : (
                  <span key="r2" className="pv-pop">
                    <em>{launch.evolve ? "Swap fee (Evolve, incl. base)" : "Swap fee (incl. 1% base)"}</em><b>{feeText}</b>
                  </span>
                )}
                {evidence === "market" ? (
                  <span key="m3" className="pv-pop">
                    <em>24h change</em>
                    <b className={launch.unknowns.includes("24h change") ? "" : launch.change24h >= 0 ? "pv-pos" : "pv-neg"}>
                      {launch.unknowns.includes("24h change") ? "Unknown"
                        : `${launch.change24h >= 0 ? "+" : ""}${launch.change24h.toFixed(2)}%`}
                    </b>
                    {!launch.unknowns.includes("24h change") && launch.change24h >= 50 && (
                      <span className="mt-1.5 block">
                        <BandPill band={launch.band} score={launch.score} compact />
                      </span>
                    )}
                  </span>
                ) : (
                  <span key="r3" className="pv-pop">
                    <em>Risk index</em>
                    <b className="pv-index">{BAND_LABEL[launch.band]} · {launch.score}</b>
                  </span>
                )}
                <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M3 12h17m-7-7 7 7-7 7" stroke="currentColor" strokeWidth="1.8" fill="none" />
                </svg>
              </button>
            );
          })}
        </div>
        <div className="pv-details">
          <button type="button" onClick={onBrowse}>View all launches →</button>
        </div>
      </section>

      <section className="pv-method" aria-label="How to read the score">
        <h2 className="pv-h2">How to read<br />the score.</h2>
        <div>
          <p>
            Higher scores mean more risk signals. A score of 38 does not mean a
            38% chance of loss. Open any example to see how each factor adds or
            subtracts points. Hook tax is only one part of the cost of a trade.
          </p>
          <button type="button" onClick={() => onNavigate("methodology")} className={`${btnOutline} mt-5`}>
            Published weights <ArrowUpRight className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </section>

      <div className="space-y-14 sm:space-y-16">
      <section aria-label="Chain stats">
        <div className="grid grid-cols-2 overflow-hidden rounded-xl border border-[var(--border)] lg:grid-cols-4">
        {statStrip.map(([label, value, def], i) => (
          <div key={label}
            className={`p-5 ${i > 0 ? "border-l border-[var(--border)]" : ""} ${i >= 2 ? "max-lg:border-t max-lg:border-[var(--border)]" : ""} ${i === 2 ? "max-lg:border-l-0" : ""}`}>
            <p className="text-[13px] font-medium text-[var(--dim)]">{label}</p>
            <p className="mt-1.5 font-mono text-[28px] font-medium leading-none tracking-[-0.02em]">{value}</p>
            <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">{def}</p>
          </div>
        ))}
        </div>
      </section>

      <section className="grid items-start gap-8 lg:grid-cols-2" aria-label="Hook settings">
        <div className="max-w-lg">
          <h2 className="text-[28px] font-semibold leading-[1.1] tracking-[-0.025em] sm:text-[34px]">
            What was enabled, and what can still change?
          </h2>
          <p className="mt-3 text-[15px] leading-relaxed text-[var(--dim)]">
            Hookit pools are Uniswap v4 hooks: anti-snipe taxes, anti-MEV limits,
            backed floors and fee routing chosen by the creator. Standard modules
            are set at launch, but Evolve, dynamic-fee and DAO-controlled settings
            can change afterwards. InkSentinel shows Hookit-reported settings,
            the current effective fee, and names what is unknown.
          </p>
          <button type="button" onClick={onBrowse} className={`${btnOutline} mt-5`}>
            Inspect a launch <ArrowUpRight className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <Panel>
          <PanelHeader title={top ? `Reported settings: $${top.ticker}` : "Reported settings"}
            description={top ? `${top.name} · ${shortAddr(top.address)} · as reported in the latest snapshot.`
              : loading ? "Loading launch data…"
              : error ? "Launch data unavailable."
              : "No launch data yet."} />
          {!top && loading ? (
            <p role="status" className="px-5 pb-5 pt-3 text-sm text-[var(--dim)]">
              Loading reported settings…
            </p>
          ) : (
          <div className="flex flex-wrap gap-2 px-5 pb-5 pt-3">
            {HOOK_LABELS.map(([key, label]) => {
              const on = Boolean(top?.hooks[key]);
              return (
                <span key={key}
                  className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-medium"
                  style={on
                    ? { color: "var(--purple-deep)", borderColor: "var(--purple-line)", background: "var(--purple-soft)" }
                    : { color: "var(--faint)", borderColor: "var(--border-strong)" }}>
                  {on ? "✓" : top?.hooks[key] === false ? "-" : "?"} {label}
                </span>
              );
            })}
          </div>
          )}
          {top && (
            <p className="border-t border-[var(--border)] px-5 py-4 text-sm text-[var(--dim)]">
              {HOOK_LABELS.filter(([key]) => top.hooks[key]).length} reported modules on
              {" · "}{feeLabel(top)}
              {" · "}risk index <span className="font-mono font-semibold" style={{ color: BAND_COLOR[top.band] }}>{top.score}</span>
              {" "}({BAND_LABEL[top.band].toLowerCase()}, {COVERAGE_LABEL[top.coverage].toLowerCase()}).
            </p>
          )}
        </Panel>
      </section>

      <section className="grid items-start gap-8 lg:grid-cols-2" aria-label="Depth comparison and creator history">
        <div>
          <h2 className="text-[28px] font-semibold leading-[1.1] tracking-[-0.025em] sm:text-[34px]">
            How large is your position?
          </h2>
          <p className="mt-3 max-w-lg text-[15px] leading-relaxed text-[var(--dim)]">
            {top?.liquidityUnstable
              ? "Compare a position size with last stable liquidity, the reported figure is unstable/unverified. Actual trade costs and execution are unknown."
              : "Compare a position size with reported liquidity. Actual trade costs and execution are unknown."}
          </p>
          <Panel className="mt-5">
            <div className="px-5 py-5">
              {top
                ? <ExitEstimateView launch={top} compact />
                : <p className="text-sm text-[var(--dim)]">Waiting for launch data.</p>}
            </div>
          </Panel>
        </div>
        <div>
          <h2 className="text-[28px] font-semibold leading-[1.1] tracking-[-0.025em] sm:text-[34px]">
            Creator history.
          </h2>
          <p className="mt-3 max-w-lg text-[15px] leading-relaxed text-[var(--dim)]">
            One wallet launching coin after coin, that pattern is visible
            before you buy the next one. Counts are over unique launches.
            Select a wallet for its creator passport.
          </p>
          <div className="mt-5 divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {(data?.creators ?? []).slice(0, 5).map((c) => (
              <button key={c.creator} type="button" onClick={() => onCreator(c.creator)}
                aria-label={`Open creator passport for ${shortAddr(c.creator)}`}
                className="flex min-h-12 w-full items-center gap-3 py-2.5 text-left transition-colors duration-150 hover:bg-[var(--purple-soft)]/60">
                <span className="min-w-0 flex-1">
                  <span className="block font-mono text-[13px]">{shortAddr(c.creator)}</span>
                  <span className="block truncate text-xs text-[var(--dim)]">
                    Top ${c.topTicker} · {usd(c.volume24h)} vol · avg risk {c.avgScore} · coverage varies
                  </span>
                </span>
                <span className="shrink-0 rounded-full border border-[var(--purple-line)] bg-[var(--purple-soft)] px-2 py-0.5 font-mono text-[11px] text-[var(--purple-deep)]">
                  {c.launches} launches
                </span>
              </button>
            ))}
            {data && data.creators.length === 0 && (
              <p className="py-6 text-center text-sm text-[var(--dim)]">Creator history unavailable.</p>
            )}
            {loading && <p className="py-6 text-center text-sm text-[var(--dim)]">Loading creator history…</p>}
          </div>
        </div>
      </section>

      <section className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]" aria-label="Methodology summary">
        <div className="max-w-lg">
          <h2 className="text-[28px] font-semibold leading-[1.1] tracking-[-0.025em] sm:text-[34px]">
            Published weights. No paid scores.
          </h2>
          <p className="mt-3 text-[15px] leading-relaxed text-[var(--dim)]">
            A higher number means more risk signals. It does not estimate the
            probability of losing money, and a low score can still miss
            concentrated ownership or a change in fees. Missing evidence is
            labelled and never earns credit.
          </p>
          <button type="button" onClick={() => onNavigate("methodology")} className={`${btnOutline} mt-5`}>
            How scores work <ArrowUpRight className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <div className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {([
            ["Baseline", "+30 for every coin, the same published starting point"],
            ["Liquidity & mismatch", "thin pools and FDV ≫ liquidity dominate; over 50x floors at 60"],
            ["Hook protections", "backed floor, anti-snipe, anti-MEV, max tx calm the index; none of the core four adds risk"],
            ["Effective fee", "the extra above Hookit's mandatory 1% base fee: hook tax, or the Evolve fee that replaces it; unknown fees are labelled and never read as zero"],
            ["Creator history", "first launch −2 … +10 at 16+ launches; unknown creator earns no credit"],
            ["Coverage", "all scored fields present, partial or insufficient data, shown beside every score"],
          ] as [string, string][]).map(([label, detail]) => (
            <div key={label} className="flex flex-col gap-0.5 py-3 sm:flex-row sm:items-baseline sm:gap-4">
              <span className="w-48 shrink-0 text-sm font-semibold">{label}</span>
              <span className="font-mono text-xs leading-relaxed text-[var(--dim)]">{detail}</span>
            </div>
          ))}
        </div>
      </section>

      <section aria-label="Token and pricing">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-2xl">
            <h2 className="text-[24px] font-semibold tracking-[-0.02em]">Token &amp; pricing</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-[var(--dim)]">
              {launchStatus === "loading"
                ? "Checking token status."
                : launchStatusCopy(launchConfig, launchDisplay)}{" "}
              {/* Fee terms only from a ready, available record: on
                  unavailable the config is the pending placeholder,
                  and its planned terms must not render as fact. */}
              {launchStatus === "ready" && launchDisplay.state !== "unavailable"
                && feeDisclosureSummary(launchConfig.feeDisclosure)}
              {launchStatus !== "loading" && (launchDisplay.gates.copy
                || launchDisplay.state === "unavailable"
                || launchDisplay.state === "live"
                || launchDisplay.state === "paused"
                ? " Ignore any contract address in replies or DMs."
                : " Anyone selling a token claiming to be ours today is not us. Ignore any contract address in replies or DMs.")}
            </p>
          </div>
          <button type="button" onClick={() => onNavigate("token")} className={btnOutline}>
            Token &amp; pricing in full <ArrowUpRight className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </section>
      </div>
    </div>
  );
}

/* ------------------------------------------------ token, methodology, legal */

function TokenPage({ onScan, section }: { onScan: () => void; section?: string }) {
  const { config, serverNow, status } = useLaunchSync();
  useEffect(() => {
    if (section !== "transparency" && section !== "pro") return;
    let tries = 0;
    const t = window.setInterval(() => {
      const el = document.getElementById(section === "pro" ? "token-pro" : "token-transparency");
      if (el || ++tries > 40) {
        window.clearInterval(t);
        el?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
        el?.focus({ preventScroll: true });
      }
    }, 100);
    return () => window.clearInterval(t);
  }, [section]);
  const display = deriveLaunchDisplay(config, serverNow);
  const explore = () => {
    document.getElementById("token-utility")?.scrollIntoView({
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };
  return (
    <>
      <LazyBoundary><Suspense fallback={<LazyFallback label="Loading token status…" />}>
        <TokenHero config={config} serverNow={serverNow} loading={status === "loading"} onExplore={explore} />
      </Suspense></LazyBoundary>
      <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-6">
        <p className="flex items-center gap-2 font-semibold">
          <BadgeCheck className="h-5 w-5" aria-hidden /> No paid scores. Ever.
        </p>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-[var(--dim)]">
          Nobody can pay to raise a score, remove a flag, or hide a launch, not
          projects, not badge holders, not us. The weights are published, the
          inputs are Hookit's public data, and every coin is scored by the same code.
        </p>
      </div>
      <LazyBoundary><Suspense fallback={<LazyFallback label="Loading token utility…" />}>
        <TokenUtilitySections config={config} serverNow={serverNow} loading={status === "loading"} />
        <TokenTransparency />
      </Suspense></LazyBoundary>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" onClick={onScan} className={`${btnPrimary} px-5`}>
          Use the free scanner
        </button>
        <p className="text-xs text-[var(--dim)]">
          <span className="font-medium text-[var(--text)]">Free today.</span>{" "}
          {status === "loading" ? "Checking token status." : launchStatusCopy(config, display)}
        </p>
      </div>
      <Panel>
        <PanelHeader title="Where the money goes" description="Three streams, none of them touching the scoring code." />
        <div className="space-y-3 px-5 pb-5 pt-3 text-sm leading-relaxed text-[var(--dim)]">
          <p>
            {status === "loading"
              ? "Checking token status."
              : display.state === "unavailable"
                ? "Token status is temporarily unavailable. The verified contract and fee terms return here when status does; ignore contract addresses in replies or DMs."
                : display.gates.pro || display.gates.burns || display.gates.monthlyFallback
                  ? "Only the token utility gates shown as active above are approved."
                  : display.state === "live"
                    ? "The token is live. InkSentinel Pro opens only while its gate above is active. Advanced Mode burns are not open."
                    : "No token economics are active or approved."}{" "}
            {status !== "loading" && display.state !== "unavailable"
              && feeDisclosureSummary(config.feeDisclosure)}{" "}
            {display.state === "live"
              ? "Liquidity sits in the Hookit pool. The verified contract and affiliation are published above, and the token is scored by the same published rules as every other launch."
              : status === "loading" || display.state === "unavailable"
                ? ""
                : "Liquidity ownership will be disclosed separately. If a token is ever verified and approved, its exact contract, distribution and affiliation will be published here first, and it will be scored by the same published rules as every other launch."}
          </p>
        </div>
      </Panel>
    </>
  );
}

function WeightsPage({ onScan, onToken, version }: {
  onScan: () => void; onToken: () => void; version: string;
}) {
  const weights: [string, string][] = [
    ["Launchpad baseline", "+30 for every coin, the same published starting point"],
    ["Liquidity depth", "−8 at $100k+ … 0 at $6k … +15 under $1k; not reported +15 and flagged unknown"],
    ["FDV / liquidity", "−2 at ≤1.2x … +12 over 5x … +26 over 100x; over 50x floors at 60; missing FDV +12, never calm. FDV is Hookit-reported on a launch/max-supply basis, not circulating market cap"],
    ["24h volume", "−6 at $100k+ … +9 at zero or not reported"],
    ["24h trades", "−3 at 500+ … +4 under 5 or not reported"],
    ["Age", "+9 under 1h … −3 over a week; launch time unknown +6"],
    ["Hook protections", "backed floor −6, anti-snipe −3, anti-MEV −3, max tx −2, deepen LPs −2, burn/airdrop/vesting −1 each; none of the core four +6; settings not reported +6"],
    ["Effective fee", "scored on the extra only, above the mandatory 1% base: −1 at 0% extra (1% total) … +4 at 3% extra (4% total) … +12 over 5% extra. Evolve coins use their Evolve fee, not the zero hook tax. Unknown fee +2 and labelled"],
    ["Fee alignment", "fees to creator +4, dynamic fees +2, custom hook +3, creator share to hook −2"],
    ["Creator history", "first launch −2 … +10 at 16+ launches from one launching wallet (the wallet that signed the launch; the on-chain creator parameter can be a fresh address and is only a fallback); unknown creator +4, no first-launch credit"],
    ["Public footprint", "valid X + website −3, one −1, none +4, no description +2. Invalid links score as absent"],
    ["Volatility", "+12 over +1000% in 24h, +9 over +300% or under −50%, plus 6h drawdown; change not reported +2"],
    ["Quote asset", "ETH 0, stablecoin +1, HKT +3, stock/other pairs +4. HKT-quoted liquidity, volume and FDV are denominated in HKT and converted to USD; depth tiers otherwise treat converted depth like USD depth, and those pools are flagged HKT-quoted depth (exit via HKT)"],
    ["Floors & range", "dead pool (under $250 liquidity, near-zero volume) floors at 70; missing critical evidence floors at 60; final index limited to 2–98 with the adjustment shown"],
  ];
  return (
    <>
      <div className="pv-gridbg max-w-3xl">
        <h1 className="text-[32px] font-semibold leading-[1.06] tracking-[-0.03em] sm:text-[44px]">
          How scores work
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-[var(--dim)]">
          Scoring version {version}. The index groups observations into four bands,
          lower under 35, caution 35–59, high 60–79, extreme 80+. It does not
          estimate the probability of losing money. Every coin starts at the
          baseline; each factor adds or subtracts the points below, and the
          detail view shows the exact arithmetic, including floors and the
          final range adjustment.
        </p>
      </div>
      <Panel>
        <PanelHeader title="Assessment coverage"
          description="Shown beside every score, separate from the number itself." />
        <div className="px-5 pb-5 pt-3 text-sm leading-relaxed text-[var(--dim)]">
          <ul className="space-y-2">
            <li><span className="font-semibold text-[var(--text)]">All scored fields present</span>, every scored field was reported.</li>
            <li><span className="font-semibold text-[var(--text)]">Partial assessment</span>, some non-critical fields are missing and listed.</li>
            <li><span className="font-semibold text-[var(--text)]">Insufficient data</span>, market cap, liquidity, hook settings or the effective fee could not be established. The index is floored at 60 so missing evidence never looks calm.</li>
            <li><span className="font-semibold text-[var(--text)]">Unverified liquidity moves</span>, if reported liquidity halves between snapshots while FDV and 24h activity stay broadly stable, or rises by half or more in one step (even during a price pump, because a scope flip can coincide with one), the move is labelled unverified in the timeline and its collapse alert and index jump are held until following snapshots confirm the new level. A lower level is accepted after 3 in-tolerance captures at dense cadence spanning at least 90 minutes, or 3 captures spanning at least 6 hours; a higher level needs at least 12 in-tolerance captures spanning 24 hours at dense cadence with no return to the prior level (both the count and the duration must be met), because reported liquidity scope can flip to an inflated aggregate and dense inflated prints must not confirm each other. Sparse prints never supersede a stable run, however many accumulate. While liquidity is unstable, board, detail, score breakdown and reports show and score the last stable verified level (or the conservative lower recent level), flag the reported figure as unverified, and exclude unverified points from the timeline chart and report ranges while keeping them listed as evidence. A level that holds for the required run with a stable market is treated as a data correction, not an exit; a level that holds while the market falls with it still alerts as a collapse.</li>
            <li><span className="font-semibold text-[var(--text)]">Liquidity scope</span>, liquidity is the Hookit-reported pool figure for the canonical pool, not an aggregate across every pool or venue. External aggregators that sum all pools will differ; that difference alone is not a verified change. Reported, last stable verified, and the actual scoring input are labelled separately, and a conservative scoring input is never written back as last verified. For HKT-quoted pools the figure is denominated in HKT and converted to USD at the HKT price: a sale exits into HKT first, so it is not ETH/USD exit depth, and summed HKT-quoted depth can exceed what HKT's own pool can absorb.</li>
          </ul>
        </div>
      </Panel>
      <Panel>
        <PanelHeader title="Score weights" description="Points added to (riskier) or subtracted from (calmer) the baseline." />
        <div className="px-5 pb-3 pt-2">
          {weights.map(([label, detail]) => (
            <div key={label} className="flex flex-col gap-0.5 border-b border-[var(--border)] py-3 last:border-b-0 sm:flex-row sm:items-baseline sm:gap-4">
              <span className="w-52 shrink-0 text-sm font-semibold">{label}</span>
              <span className="font-mono text-xs leading-relaxed text-[var(--dim)]">{detail}</span>
            </div>
          ))}
        </div>
      </Panel>
      <Panel>
        <PanelHeader title="What the score cannot see" />
        <div className="space-y-3 px-5 pb-5 pt-3 text-sm leading-relaxed text-[var(--dim)]">
          <p>
            Holder concentration is not included in the score until its data and
            methodology are validated. Insider wallets, whether socials are
            real, pending Evolve or DAO setting changes, and anything off Hookit
            are unknown, not assumed safe.
          </p>
          <p>
            Settings shown are Hookit-reported, not a verified launch-transaction
            decode. The depth comparison reports relative size only. No sale proceeds are estimated.
          </p>
          <p>
            Version 2.1.0 checks required settings, fee bounds, duplicate conflicts and missing drawdown. Version 2.0.0 kept the published weights and bands, and fixed how
            missing data, invalid social links, duplicate market rows and Evolve
            fees are handled. If a weight ever changes, it changes here with a
            new version.
          </p>
        </div>
      </Panel>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" onClick={onScan} className={`${btnOutline} px-5`}>
          Back to the scanner
        </button>
        <button type="button" onClick={onToken} className="min-h-11 text-sm font-medium text-[var(--purple-deep)] underline decoration-[var(--purple-line)] underline-offset-4 hover:decoration-[var(--purple)]">
          Token &amp; pricing
        </button>
        <p className="text-xs text-[var(--faint)]">Same weights, every coin. No paid scores.</p>
      </div>
    </>
  );
}

function CookieNotice({ onPrivacy, hidden = false }: { onPrivacy: () => void; hidden?: boolean }) {
  const [dismissed, setDismissed] = useState(true);
  // Never cover the hero search/Scan control on first view (mobile
  // especially): appear only after the reader scrolls past the hero
  // or has had time to use it.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let stored = false;
    try { stored = window.localStorage.getItem("inksentinel-cookie-notice") === "1"; }
    catch { stored = false; }
    setDismissed(stored);
    if (stored) return;
    const onScroll = () => {
      if (window.scrollY > Math.min(480, window.innerHeight * 0.6)) setReady(true);
    };
    const timer = window.setTimeout(() => setReady(true), 12_000);
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
    };
  }, []);
  if (dismissed || hidden || !ready) return null;
  const dismiss = () => {
    try { window.localStorage.setItem("inksentinel-cookie-notice", "1"); } catch { /* private mode */ }
    setDismissed(true);
  };
  return (
    <div role="region" aria-label="Cookie notice"
      className="toast-in fixed bottom-20 left-3 right-3 z-40 mx-auto flex max-w-xl sm:bottom-6 sm:left-6 sm:right-auto sm:max-w-md flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-[var(--purple-line)] bg-[var(--surface)] px-3.5 py-2.5 shadow-[0_12px_32px_rgba(76,29,149,0.14)] sm:mx-0 sm:gap-x-4 sm:px-4 sm:py-3">
      <p className="min-w-0 flex-1 text-xs leading-relaxed text-[var(--dim)] sm:text-[13px]">
        <span className="font-semibold text-[var(--text)]">No trackers.</span>{" "}
        InkSentinel sets no advertising or analytics cookies. Your watchlist and
        notes are private to your account.{" "}
        <button type="button" onClick={onPrivacy}
          className="min-h-11 font-medium text-[var(--purple-deep)] underline decoration-[var(--purple-line)] underline-offset-2 hover:decoration-[var(--purple)]">
          Privacy policy
        </button>
      </p>
      <button type="button" onClick={dismiss} className={`${btnDark} shrink-0 px-4`}>
        Got it
      </button>
    </div>
  );
}

function LegalPage({ kind, onScan }: { kind: "privacy" | "terms"; onScan: () => void }) {
  const sections: [string, string][] = kind === "privacy" ? [
    ["What we store", "Your watchlist (contract addresses you star), the private notes you write on them, your alert thresholds and per-token alert rules (including their edit history, so past alerts keep their meaning), which alerts you have read, and any reports you save. Removing a star keeps the note until you clear it. If you use InkSentinel Pro, we also store the wallet address you link to your account (and when you linked it), your saved Radar presets, compound alert rules and the in-app events they produce, and your extra watchlists. A short-lived signature challenge (wallet, nonce and expiry) is stored only while you are linking a wallet and is consumed on use. Hourly snapshots of public Hookit launch data are kept for 14 days to power timelines, alerts and the hook monitor. Sign-in uses Privy (external wallet or email code); we store only an opaque account identifier to scope your private data. No payment details are stored, and signing in or linking a wallet never requests a transaction, approval or transfer."],
    ["Where launch data comes from", "Hookit's public launches API (hookit.fun) for Ink chain 57073, plus Ink chain data for launch events and Pro balance checks. Creator wallets, pool figures and hook settings shown here are public launchpad data. Token logos are creator-supplied IPFS images that InkSentinel caches on its own server and serves from there, so your browser never contacts Hookit, IPFS gateways or creator websites to display them. Search filters appear in your browser history as part of the page link; note content never does."],
    ["Cookies and browser storage", "No advertising cookies, no analytics, no third-party trackers. Browser storage holds your light/dark mode choice, a flag remembering you dismissed the cookie notice, and the last loaded public launch board (no account data) so a reload during a data blip shows the last snapshot instead of blank stats. Session storage (cleared when the tab closes) holds, only while relevant: your sign-in session token, which signing out revokes on the server; a pending alert selection (public launch identity only) so it survives sign-in; a saved Radar preset you asked to restore; and cached token logo images so pages paint without refetching them. Fonts are served with the app itself."],
    ["Accounts and sharing", "Anyone can sign in free with a wallet or email code through Privy; the scanner itself needs no account and stays read-only for guests. Every account's watchlist, notes, alert settings, read state, saved reports, linked wallet and Pro workspace are scoped to that account on the server; no other visitor can read them. Your private records are never sold or sent anywhere; reports leave only when you copy or download and share them yourself. Outbound links (Hookit, Ink explorer, X, project websites) take you to those sites under their own policies."],
    ["Your control", "Remove a launch from your watchlist or clear its note at any time in the scanner, delete saved reports on the Alerts page, and unlink your Pro wallet or delete Pro presets, compound alerts and extra watchlists on the token page; deletion is immediate. From the account menu you can export everything stored for your account as JSON (including your linked wallet and Pro workspace), sign out, or delete your account and all its data at once, which also removes the linked wallet and Pro workspace."],
  ] : [
    ["What InkSentinel is", "A triage signal built from public Hookit data: a 0–100 descriptive risk index with published weights, Hookit-reported settings, illustrative depth comparisons and creator history. It is not financial advice, not a safety guarantee, not a probability of loss, and not an audit."],
    ["No paid scores", "Nobody can pay to raise a score, remove a flag, or hide a launch. A project badge, if offered, verifies identity only and never changes the score."],
    ["Token status", "The utility token of InkSentinel is live on Ink. The only official contract is the one published on the token page; ignore any contract address in replies or DMs. InkSentinel Pro is live for accounts holding at least 25,000 tokens in one linked wallet. Advanced Mode burns and the monthly fallback are not open. Holding or burning never changes any risk score, and Pro never requires a spending approval or transfer."],
    ["Your responsibility", "Verify contracts on the Ink explorer, check liquidity and holders yourself, and never risk money you cannot lose. Scores can be wrong, stale between refreshes, or blind to holder concentration and insider wallets. Depth comparisons are not quotes and do not prove a sale will fill."],
    ["Data accuracy", "Figures come from Hookit's public API and Ink chain data. Verify contracts and liquidity yourself before acting."],
  ];
  return (
    <>
      <div className="max-w-3xl">
        <h1 className="text-[32px] font-semibold leading-[1.06] tracking-[-0.03em] sm:text-[44px]">
          {kind === "privacy" ? "Privacy policy" : "Terms of use"}
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-[var(--dim)]">
          Last updated 30 December 2026.
        </p>
      </div>
      <Panel>
        <div className="px-5 pb-3 pt-2">
          {sections.map(([title, body]) => (
            <div key={title} className="border-b border-[var(--border)] py-4 last:border-b-0">
              <h2 className="text-sm font-semibold">{title}</h2>
              <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-[var(--dim)]">{body}</p>
            </div>
          ))}
        </div>
      </Panel>
      <button type="button" onClick={onScan} className={`${btnPrimary} px-5`}>
        Open the scanner <ArrowRight className="h-4 w-4" aria-hidden />
      </button>
    </>
  );
}

/* ------------------------------------------------ routing
   Hash routes with public filter state, so Back/Forward and deep links
   restore the board. Aliases from earlier versions keep working.
   Note content and private watchlist state never enter the URL. */

type RouteState = {
  page: Page;
  search: string;
  band: "all" | Band;
  view: View;
  sort: Sort;
  pageIndex: number;
  token: string | null;
  /** Dedicated full-page token analysis (analysis=full), shareable. */
  fullAnalysis: boolean;
  section: string;
};

const ALIASES: Record<string, Page> = {
  "": "overview", overview: "overview", landing: "overview",
  scanner: "scanner", board: "scanner",
  alerts: "alerts", monitor: "monitor", radar: "monitor",
  methodology: "methodology", weights: "methodology",
  status: "overview", "system-status": "overview", health: "overview",
  token: "token", "token-transparency": "token", privacy: "privacy", terms: "terms",
};
const SORTS: Sort[] = ["volume", "newest", "mcap", "liquidity", "riskLow", "riskHigh", "change", "trades"];
const BANDS: ("all" | Band)[] = ["all", "lower", "caution", "high", "extreme"];

function parseRoute(): RouteState {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [path = "", query = ""] = raw.split("?");
  const params = new URLSearchParams(query);
  const aliasKey = path.toLowerCase();
  const page = Object.hasOwn(ALIASES, aliasKey) ? ALIASES[aliasKey]! : "notfound";
  const bandParam = params.get("band") ?? "all";
  const viewParam = params.get("view") ?? (params.has("new") ? "new" : "all");
  const sortParam = params.get("sort") ?? "volume";
  const tokenParam = params.get("token") ?? "";
  return {
    page,
    search: (params.get("q") ?? "").slice(0, 120),
    band: BANDS.includes(bandParam as "all" | Band) ? (bandParam as "all" | Band) : "all",
    view: viewParam === "new" || viewParam === "watchlist" ? viewParam : "all",
    sort: SORTS.includes(sortParam as Sort) ? (sortParam as Sort) : "volume",
    pageIndex: Math.max(0, Math.min(4000, Math.floor(Number(params.get("page") ?? 0) || 0))),
    token: EVM_RE.test(tokenParam) ? tokenParam.toLowerCase() : null,
    fullAnalysis: params.get("analysis") === "full" && EVM_RE.test(tokenParam),
    section: aliasKey === "token-transparency" ? "transparency"
      : (params.get("section") ?? "").slice(0, 40),
  };
}

function routeHash(state: RouteState): string {
  const params = new URLSearchParams();
  if (state.page === "scanner") {
    if (state.search) params.set("q", state.search);
    if (state.band !== "all") params.set("band", state.band);
    if (state.view !== "all") params.set("view", state.view);
    if (state.sort !== "volume") params.set("sort", state.sort);
    if (state.pageIndex > 0) params.set("page", String(state.pageIndex));
  }
  if (state.token) params.set("token", state.token);
  if (state.token && state.fullAnalysis) params.set("analysis", "full");
  if (state.page === "token" && state.section) params.set("section", state.section);
  const qs = params.toString();
  return `#${state.page}${qs ? `?${qs}` : ""}`;
}

const PAGE_TITLES: Record<Page, string> = {
  overview: "InkSentinel: Check a Hookit launch on Ink",
  scanner: "Launch board · InkSentinel",
  alerts: "Sentinel alerts · InkSentinel",
  monitor: "Hook Monitor & Sentinel Radar · InkSentinel",
  methodology: "How scores work · InkSentinel",
  token: "Token & pricing · InkSentinel",
  privacy: "Privacy policy · InkSentinel",
  terms: "Terms of use · InkSentinel",
  notfound: "Not found · InkSentinel",
};

const PAGE_DESCRIPTIONS: Record<Page, string> = {
  overview: "Check a Hookit launch on Ink: liquidity, effective fees, reported hook settings, creator history and assessment coverage. Published weights, no paid scores.",
  scanner: "Compare Hookit launches on Ink by liquidity, fees, creator history and risk score. Published weights, no paid scores.",
  alerts: "Watch Hookit launches on Ink for risk, liquidity, fee and hook-setting changes between hourly snapshots.",
  monitor: "Track Hookit hook settings, fee changes and launch activity on Ink with Sentinel Radar.",
  methodology: "How InkSentinel scores Hookit launches on Ink: published weights, coverage rules and what the score cannot prove.",
  token: "The InkSentinel utility token is live on Ink. Verify the official contract here. Ignore any contract address in replies or DMs.",
  privacy: "InkSentinel privacy policy: what account, watchlist, alert and report data is stored, and how to export or delete it.",
  terms: "InkSentinel terms of use for the Hookit launch risk scanner on Ink.",
  notfound: "That page does not exist on InkSentinel. Check a Hookit launch on Ink from the overview or scanner.",
};

function setMeta(selector: string, content: string) {
  document.querySelector<HTMLMetaElement>(selector)?.setAttribute("content", content);
}

/** Sign-in chunk fallback: closable, Escape-aware, and honest if
 *  the chunk is taking too long instead of spinning forever. */
function SignInFallback({ onClose }: { onClose: () => void }) {
  const [slow, setSlow] = useState(false);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    // Real modal behaviour (reaudit 15): this fallback declares
    // aria-modal but never joined the modal stack, so Escape also
    // closed a launch detail underneath it and Tab walked the page
    // behind. Join the stack, take focus, trap Tab on the one
    // button, and return focus to the opener, like DialogShell.
    const opener = document.activeElement;
    closeBtn.current?.focus();
    const releaseModal = acquireModal("sign-in");
    const t = window.setTimeout(() => setSlow(true), 12_000);
    const key = (e: KeyboardEvent) => {
      if (!isTopModal("sign-in")) return;
      if (e.key === "Escape") { onCloseRef.current(); return; }
      if (e.key === "Tab") {
        e.preventDefault();
        closeBtn.current?.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("keydown", key);
      releaseModal();
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);
  return (
    <div role="dialog" aria-modal="true" aria-label="Sign in"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/30 p-4"
      onClick={onClose}>
      <div className="rounded-2xl bg-[var(--surface)] px-6 py-5 text-center"
        onClick={(e) => e.stopPropagation()}>
        <p role="status" className="text-sm text-[var(--dim)]">
          {slow
            ? "Sign-in is taking longer than usual. Check your connection, or close this and try again."
            : "Loading sign-in…"}
        </p>
        <button ref={closeBtn} type="button" onClick={onClose}
          className="mt-4 inline-flex min-h-11 items-center rounded-full border border-[var(--border-strong)] px-5 text-sm font-medium">
          Close
        </button>
      </div>
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const [route, setRoute] = useState<RouteState>(() => parseRoute());
  const [toast, setToast] = useState<string | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [signInLoaded, setSignInLoaded] = useState(false);
  const openSignIn = () => { setSignInLoaded(true); setSignInOpen(true); };
  const [passport, setPassport] = useState<string | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const toastTimer = useRef<number | undefined>(undefined);
  const tokenPushed = useRef(false);
  const expandedPushed = useRef(false);
  const prevPage = useRef(route.page);
  // Scroll discipline (predeploy review: methodology flashed the footer
  // before jumping to the heading). New-route navigation scrolls to top
  // before paint via useLayoutEffect; Back/Forward restore the saved
  // position for that hash; same-page filter changes never move scroll.
  const scrollByHash = useRef(new Map<string, number>());
  const pendingScroll = useRef<number | null>(null);
  const freshNav = useRef(false);
  const currentHash = useRef(window.location.hash);
  // Intentional pagination only: the target page index whose results
  // heading should take focus once its data lands. Back/Forward,
  // drawer close and silent refresh never set it, so they keep scroll.
  const pageIntent = useRef<number | null>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);

  const navigate = (patch: Partial<RouteState>, opts: { replace?: boolean } = {}) => {
    const next = { ...route, ...patch };
    const hash = routeHash(next);
    if (hash === window.location.hash) { setRoute(next); return; }
    scrollByHash.current.set(currentHash.current, window.scrollY);
    if (next.page !== route.page) freshNav.current = true;
    if (opts.replace) {
      window.history.replaceState(null, "", hash);
      currentHash.current = hash;
      if (freshNav.current) { pendingScroll.current = 0; freshNav.current = false; }
      prevPage.current = next.page;
      setRoute(next);
    } else {
      window.location.hash = hash; // hashchange syncs state + history
    }
  };

  useEffect(() => {
    if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
    const sync = () => {
      const next = parseRoute();
      const hash = window.location.hash;
      if (hash !== currentHash.current) {
        scrollByHash.current.set(currentHash.current, window.scrollY);
      }
      if (next.page !== prevPage.current) {
        pendingScroll.current = freshNav.current
          ? 0
          : (scrollByHash.current.get(hash) ?? 0);
      }
      freshNav.current = false;
      pageIntent.current = null; // Back/Forward/deep link: keep scroll
      if (!next.token) tokenPushed.current = false;
      if (!next.fullAnalysis) expandedPushed.current = false;
      prevPage.current = next.page;
      currentHash.current = hash;
      // Navigation closes transient overlays (reaudit 13): a
      // passport sheet or sign-in dialog left open over the new
      // route trapped the page behind a stale modal.
      setPassport(null);
      setSignInOpen(false);
      setRoute(next);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useLayoutEffect(() => {
    if (pendingScroll.current != null) {
      window.scrollTo({ top: pendingScroll.current });
      pendingScroll.current = null;
    }
  }, [route]);

  useEffect(() => {
    const title = route.token
      ? `Launch ${shortAddr(route.token)} · InkSentinel`
      : PAGE_TITLES[route.page];
    const description = route.token
      ? "Hookit launch risk report on Ink: liquidity, effective fees, reported hook settings, creator history and assessment coverage."
      : PAGE_DESCRIPTIONS[route.page];
    document.title = title;
    setMeta('meta[name="description"]', description);
    setMeta('meta[property="og:title"]', title);
    setMeta('meta[property="og:description"]', description);
    setMeta('meta[name="twitter:title"]', title);
    setMeta('meta[name="twitter:description"]', description);
    // Hash routes share the canonical root; they are views, not
    // separately indexable URLs, so canonical and og:url stay fixed.
  }, [route.page, route.token]);

  const boardParams = route.page === "scanner"
    ? {
        search: route.search, band: route.band, view: route.view,
        sort: route.sort, limit: PAGE_SIZE, offset: route.pageIndex * PAGE_SIZE,
      }
    : { search: "", band: "all" as const, view: "all" as const, sort: "volume" as const, limit: PAGE_SIZE, offset: 0 };
  const board = useQuery({
    queryKey: ["board", boardParams],
    queryFn: ({ signal }) => api.getBoard(boardParams, signal),
    enabled: true,
    // Board stats/account state feed every route (footer, detail
    // snapshot, watch state), so polling only on scanner/overview
    // left them stale on token/monitor/alerts/methodology pages
    // whenever the revision check could not run.
    refetchInterval: 60_000,
    staleTime: 30_000,
    // Keep previous results only for band/view/sort/page changes.
    // A new search must never present the old board (e.g. all
    // 4,432 launches) as matches for the new query.
    placeholderData: (prev, prevQuery) => {
      const prevParams = prevQuery?.queryKey?.[1] as { search?: string } | undefined;
      if (prevParams?.search === boardParams.search && prev) return prev;
      // Reload during a board-read blip: paint the last good
      // default board (labelled by snapshot time) instead of
      // blank stats, while the fresh read retries (cycle 35).
      const isDefault = !boardParams.search && boardParams.band === "all"
        && boardParams.view === "all" && boardParams.offset === 0
        && boardParams.sort === "volume";
      return isDefault ? readLastGoodBoard() : undefined;
    },
  });
  const data = board.data;
  const stats = data?.stats;
  useEffect(() => {
    if (board.isSuccess && data?.stats?.fetchedAt
      && !boardParams.search && boardParams.band === "all"
      && boardParams.view === "all" && boardParams.offset === 0
      && boardParams.sort === "volume") {
      saveLastGoodBoard(data);
    }
  }, [board.isSuccess, data, boardParams.search, boardParams.band,
    boardParams.view, boardParams.offset, boardParams.sort]);
  // Silent publication sync: when a new snapshot publishes, every
  // data surface invalidates together (board, detail, alerts,
  // monitor, radar, creator) instead of Scanner serving the old
  // board while Alerts advances. No status UI is rendered from
  // this; saved reports are immutable and are not invalidated.
  // The loaded board publication is passed so a publish that lands
  // between the board query and the first revision check still
  // invalidates instead of becoming a silent baseline.
  usePublicationSync(() => {
    for (const key of ["board", "launch", "alerts", "monitor", "radar", "creator", "data-health"]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  }, `${route.page}:${route.token ?? ""}`,
  data?.publication?.revision
    ? {
        revision: data.publication.revision,
        capturedAt: data.publication.capturedAt,
        fetchedAt: data.publication.fetchedAt,
        scoringVersion: stats?.scoringVersion,
      }
    : null);
  // Private overlays (stars, notes, alerts, reports) are cached per
  // identity: when the verified viewer changes, drop every private
  // query so one account's data can never render under another.
  const viewer = useSpaceViewer();
  const viewerId = viewer?.you.id ?? null;
  // Last-known account state for this viewer only (reaudit 13): a
  // new search drops the board payload while it loads, and deriving
  // hasAccount from that payload alone made watchlist UI flicker
  // away and back. The ref is keyed by viewerId and cleared the
  // moment the viewer changes, so sign-out can never inherit the
  // previous account's state. A present payload always wins.
  const lastKnownHasAccount = useRef<{ viewerId: string | null; value: boolean } | null>(null);
  if (lastKnownHasAccount.current
      && lastKnownHasAccount.current.viewerId !== viewerId) {
    lastKnownHasAccount.current = null;
  }
  if (data && typeof data.hasAccount === "boolean") {
    lastKnownHasAccount.current = { viewerId, value: data.hasAccount };
  }
  const hasAccount = data
    ? data.hasAccount === true
    : lastKnownHasAccount.current?.value === true;
  const prevViewerId = useRef<string | null>(null);
  useEffect(() => {
    if (prevViewerId.current !== null && prevViewerId.current !== viewerId) {
      for (const key of ["account", "board", "launch", "alerts", "reports", "alert-test"]) {
        queryClient.removeQueries({ queryKey: [key] });
      }
      setSignInOpen(false);
    }
    prevViewerId.current = viewerId;
  }, [viewerId, queryClient]);
  useEffect(() => {
    const recheck = () => {
      if (!document.hidden) {
        void queryClient.invalidateQueries({ queryKey: ["account"] });
      }
    };
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [queryClient]);
  const [, tick] = useState(0);
  useEffect(() => {
    const update = () => { if (!document.hidden) tick(t => t + 1); };
    const timer = window.setInterval(update, 30_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;
  useEffect(() => {
    if (route.page === "scanner" && data && data.total > 0 && route.pageIndex >= totalPages) {
      navigate({ pageIndex: totalPages - 1 }, { replace: true });
    }
    // navigate reads current route state; re-running on data/page change is enough.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, route.page, route.pageIndex, totalPages]);
  const stale = stats != null && isStale(stats.fetchedAt);
  const ageWarning = stats && Math.floor(serverNow()/1000) - stats.fetchedAt > 90 * 60 ? "critical" : stats && Math.floor(serverNow()/1000) - stats.fetchedAt > 60 * 60 ? "stale" : "delayed";
  const boardFetchedAt = stats?.fetchedAt ?? 0;
  const prevBoardFetchedAt = useRef(0);
  useEffect(() => {
    if (boardFetchedAt > 0) {
      void queryClient.invalidateQueries({ queryKey: ["data-health"] });
      // The board advancing on its own interval must pull the other
      // surfaces with it; otherwise an open detail/creator sheet
      // kept the previous publication while the board moved on.
      if (prevBoardFetchedAt.current > 0
          && boardFetchedAt > prevBoardFetchedAt.current) {
        for (const key of ["launch", "alerts", "monitor", "radar", "creator"]) {
          void queryClient.invalidateQueries({ queryKey: [key] });
        }
      }
      prevBoardFetchedAt.current = Math.max(
        prevBoardFetchedAt.current, boardFetchedAt,
      );
    }
  }, [boardFetchedAt, queryClient]);
  const goPage = (pageIndex: number) => {
    pageIntent.current = pageIndex;
    navigate({ pageIndex }, { replace: true });
  };
  // A filter/sort change supersedes any pending pagination intent.
  useEffect(() => { pageIntent.current = null; },
    [route.search, route.band, route.view, route.sort]);
  useEffect(() => {
    if (pageIntent.current !== route.pageIndex || board.isFetching) return;
    if (!data && !board.error) return;
    pageIntent.current = null;
    const heading = resultsHeading.current;
    if (!heading) return;
    heading.focus({ preventScroll: true });
    // Reveal the first new row below the sticky header (the heading
    // focus announces the range); empty/error pages reveal the heading.
    const row = heading.parentElement?.querySelector(".pv-line");
    const target = row ?? heading;
    const headerH = document.querySelector(".is-header")?.getBoundingClientRect().height ?? 80;
    window.scrollTo({
      top: Math.max(0, target.getBoundingClientRect().top + window.scrollY - headerH - 12),
    });
  }, [route.pageIndex, data, board.isFetching, board.error]);

  const showToast = (msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  };
  const invalidate = (skipBoard = false) => {
    if (!skipBoard) void queryClient.invalidateQueries({ queryKey: ["board"] });
    void queryClient.invalidateQueries({ queryKey: ["alerts"] });
    void queryClient.invalidateQueries({ queryKey: ["monitor"] });
    void queryClient.invalidateQueries({ queryKey: ["data-health"] });
    void queryClient.invalidateQueries({ queryKey: ["launch"] });
  };
  // Public refresh reloads the last published snapshot only.
  // Manual workflow dispatch is administrator-only on the server
  // (48h stabilization); scheduled refresh publishes every
  // 30 minutes and /status shows freshness honestly.
  const refresh = useMutation({
    // Reaudit 8: await the board refetch before claiming the
    // latest snapshot is showing; a failed refetch must say so.
    mutationFn: async () => {
      // Only the current variant (reaudit 16): refetching every
      // cached variant let an old variant's failure report the
      // whole refresh failed.
      await queryClient.refetchQueries(
        { queryKey: ["board", boardParams] }, { throwOnError: true });
      invalidate(true);
      // Read the stats back out of the cache (reaudit 15): the
      // render-scope stale/ageWarning/stats still describe the
      // pre-refresh board when onSuccess fires, so the toast could
      // call a just-published snapshot delayed, or a still-stale
      // one fresh.
      const current = queryClient.getQueryData<Board>(
        ["board", boardParams]);
      return current?.stats?.fetchedAt ?? 0;
    },
    onSuccess: (fetchedAt) => {
      const ageSec = fetchedAt
        ? Math.floor(serverNow() / 1000) - fetchedAt : 0;
      const band = ageSec > 90 * 60 ? "critical"
        : ageSec > 60 * 60 ? "stale" : "delayed";
      showToast(fetchedAt && ageSec > STALE_MINUTES * 60
        ? `Showing the latest published snapshot, which is ${band} (${snapshotAgeLabel(fetchedAt)}). Refresh runs every 30 minutes; see /status.`
        : "Showing the latest published snapshot. Refresh runs every 30 minutes; see /status.");
    },
    onError: () => showToast("Refresh failed. Showing the last loaded snapshot."),
  });
  // Per-address in-flight guard: a double-tap on a star must not fire
  // two toggles computed from the same stale watched value.
  const [watchPending, setWatchPending] = useState<ReadonlySet<string>>(new Set());
  const toggleWatch = useMutation({
    mutationFn: (args: { address: string; watch: boolean }) => api.toggleWatch(args),
    onSuccess: (r) => showToast(r.watched
      ? "Added to your watchlist."
      : "Removed from your watchlist. Your note is kept."),
    onError: () => showToast("Watchlist change failed. Try again."),
    onSettled: (_r, _e, args) => {
      setWatchPending((prev) => { const next = new Set(prev); next.delete(args.address); return next; });
      invalidate();
    },
  });
  const requestToggleWatch = (address: string, watch: boolean) => {
    if (!hasAccount) { openSignIn(); return; }
    if (watchPending.has(address)) return;
    setWatchPending((prev) => new Set(prev).add(address));
    toggleWatch.mutate({ address, watch });
  };

  const go = (target: Route, filter?: "all" | "new" | "watchlist") => {
    if (target === "scanner") {
      navigate({
        page: "scanner", token: null, fullAnalysis: false,
        view: filter ?? "all", search: "", band: "all", pageIndex: 0,
      });
    } else {
      navigate({ page: target, token: null, fullAnalysis: false });
    }
  };
  const openLaunch = (address: string) => {
    // Switching tokens inside the drawer/full analysis keeps the mode and
    // replaces the history entry, so Back still returns to the scanner
    // position the drawer was first opened from.
    if (route.token) {
      navigate({ token: address.toLowerCase() }, { replace: true });
    } else {
      tokenPushed.current = true;
      navigate({ token: address.toLowerCase() });
    }
  };
  const closeLaunch = () => {
    if (expandedPushed.current) {
      // Full analysis was pushed over the drawer: one Back returns to the
      // scanner position the drawer was opened from only after the drawer
      // entry too, so step back through both when both were pushed.
      expandedPushed.current = false;
      if (tokenPushed.current) {
        tokenPushed.current = false;
        window.history.go(-2);
      } else {
        navigate({ token: null, fullAnalysis: false }, { replace: true });
      }
    } else if (tokenPushed.current) {
      tokenPushed.current = false;
      window.history.back();
    } else {
      navigate({ token: null, fullAnalysis: false }, { replace: true });
    }
  };
  const toggleFullAnalysis = () => {
    if (route.fullAnalysis) {
      if (expandedPushed.current) {
        expandedPushed.current = false;
        window.history.back();
      } else {
        navigate({ fullAnalysis: false }, { replace: true });
      }
    } else {
      expandedPushed.current = true;
      navigate({ fullAnalysis: true });
    }
  };
  const openAlerts = () => {
    // Retain the intended launch across sign-in/back navigation
    // (sessionStorage, public identity only, never in the URL).
    if (route.token) {
      const known = data?.launches.find((l) => l.address === route.token);
      saveAlertIntent({
        contract: route.token,
        ticker: known?.ticker, name: known?.name,
      });
    }
    tokenPushed.current = false;
    expandedPushed.current = false;
    navigate({ page: "alerts", token: null, fullAnalysis: false });
  };
  const lookupId = useRef(0);
  const [choice, setChoice] = useState<string | null>(null);
  const choiceRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (choice) choiceRef.current?.querySelector("button")?.focus();
  }, [choice]);
  useEffect(() => {
    const cancel = () => { lookupId.current++; setChoice(null); };
    window.addEventListener("hashchange", cancel);
    return () => { window.removeEventListener("hashchange", cancel); lookupId.current++; };
  }, []);
  const openContract = (address: string) => {
    setChoice(null);
    tokenPushed.current = true;
    navigate({ page: "scanner", search: "", band: "all", view: "all", pageIndex: 0, token: address, fullAnalysis: false });
  };
  const creatorSearch = (search: string) => {
    setChoice(null);
    navigate({ page: "scanner", search, band: "all", view: "all", pageIndex: 0, token: null, fullAnalysis: false });
  };
  const [scanPulse, setScanPulse] = useState(0);
  useEffect(() => {
    if (!scanPulse) return;
    const t = window.setTimeout(() => setScanPulse(0), 950);
    return () => window.clearTimeout(t);
  }, [scanPulse]);
  const scanCoin = async (query: string) => {
    setScanPulse((n) => n + 1);
    const q = query.trim();
    const id = ++lookupId.current;
    const hash = window.location.hash;
    setChoice(null);
    const address = q.toLowerCase();
    if (!EVM_RE.test(address)) { creatorSearch(q); return; }
    try {
      const r = await api.resolveAddress({ address });
      if (id !== lookupId.current || hash !== window.location.hash) return;
      if (r.contract && r.creator) { setChoice(address); return; }
      if (r.contract) { openContract(address); return; }
      creatorSearch(address);
      if (!r.creator) showToast("No matching launch or creator.");
    } catch {
      if (id === lookupId.current && hash === window.location.hash) showToast("Address lookup failed. Try again.");
    }
  };
  const pickBand = (band: "all" | Band) =>
    navigate({ page: "scanner", band, pageIndex: 0 }, { replace: route.page === "scanner" });
  const pickView = (view: View) =>
    navigate({ page: "scanner", view, pageIndex: 0 }, { replace: route.page === "scanner" });

  // Same fetchedAt gate as the landing strip: stats with no
  // successful publish behind them are placeholders, not zeros.
  const kpis = [
    { label: "Launches tracked", value: stats?.pools != null ? stats.pools.toLocaleString() : "Unknown", def: "Unique Hookit launches on Ink in the latest snapshot." },
    { label: "24h volume", value: stats?.volume24h != null ? usd(stats.volume24h) : "Unknown", def: "Quote-converted dollars traded across tracked launches in 24 hours; HKT-quoted volume is denominated in HKT." },
    { label: "24h trades", value: stats?.trades24h != null ? stats.trades24h.toLocaleString() : "Unknown", def: stats?.pools && stats.trades24h != null ? `${Math.round(stats.trades24h / stats.pools).toLocaleString()} per launch on average.` : "Trades across tracked launches in 24 hours." },
    { label: "New in 24h", value: stats?.new24h != null ? stats.new24h.toLocaleString() : "Unknown", def: stats?.pools && stats.new24h != null ? `${((stats.new24h / stats.pools) * 100).toFixed(0)}% of launches are under a day old.` : "Launched in the last day." },
  ];

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <a href="#content"
        onClick={(e) => { e.preventDefault(); document.getElementById("content")?.focus(); }}
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-[80] focus:rounded-lg focus:bg-[var(--surface)] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:shadow">
        Skip to content
      </a>
      <InkHeader current={route.page === "notfound" ? "overview" : route.page} go={go}
        account={<AccountMenu go={go} onToast={showToast} onSignIn={openSignIn} />} />

      <main id="content" tabIndex={-1}
        className="mx-auto max-w-[1280px] space-y-6 px-4 pt-4 pb-4 outline-none sm:px-7">
        {choice && (
          <section role="region" aria-label="Choose address role" className="flex flex-wrap items-center gap-3"
            ref={choiceRef}>
            <p role="status">{shortAddr(choice)} matches both a launch and a creator.</p>
            <button type="button" className={btnOutline} onClick={() => openContract(choice)}>Open launch</button>
            <button type="button" className={btnOutline} onClick={() => creatorSearch(choice)}>Show creator launches</button>
            <button type="button" className={btnGhost} onClick={() => setChoice(null)}>Cancel</button>
          </section>
        )}
        <div key={route.page} className="page-enter space-y-6">
          {route.page === "overview" && (
            <Landing
              data={data}
              loading={board.isPending}
              error={Boolean(board.error)}
              selectedAddress={route.token}
              onRetry={() => void board.refetch()}
              onScanCoin={scanCoin}
              onBrowse={() => go("scanner")}
              onOpenLaunch={openLaunch}
              onCreator={(wallet) => setPassport(wallet)}
              onNavigate={(r) => go(r)}
            />
          )}
          {route.page === "privacy" && <LegalPage kind="privacy" onScan={() => go("scanner")} />}
          {route.page === "terms" && <LegalPage kind="terms" onScan={() => go("scanner")} />}
          {route.page === "token" && <TokenPage section={route.section} onScan={() => go("scanner")} />}
              {route.page === "methodology" && (
            <WeightsPage onScan={() => go("scanner")} onToken={() => go("token")}
              version={stats?.scoringVersion ?? "2.1.0"} />
          )}
          {route.page === "monitor" && (<LazyBoundary><Suspense fallback={<LazyFallback label="Loading monitor…" />}><RadarPage onOpen={openLaunch} /></Suspense></LazyBoundary>)}
          {route.page === "alerts" && (
            <LazyBoundary><Suspense fallback={<LazyFallback label="Loading alerts…" />}>
              <AlertsPage key={viewerId ?? "guest"} onOpen={openLaunch} onScan={() => go("scanner")} onToast={showToast} />
            </Suspense></LazyBoundary>
          )}
          {route.page === "notfound" && (
            <div className="mx-auto max-w-lg py-16 text-center">
              <span className="inline-block text-[var(--purple)]"><Drop size={44} /></span>
              <p className="mt-5 font-mono text-sm text-[var(--faint)]">404</p>
              <h1 className="mt-2 text-[32px] font-semibold tracking-[-0.025em]">This page dried up.</h1>
              <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
                That link does not exist on InkSentinel. Overview, Scanner and Methodology do.
              </p>
              <button type="button" onClick={() => go("scanner")} className={`${btnPrimary} mt-6 px-5`}>
                Open scanner <ArrowRight className="h-4 w-4" aria-hidden />
              </button>
            </div>
          )}

          {route.page === "scanner" && (
            <div>
              <section className="pv-scanhero" data-scanning={scanPulse > 0 || undefined}>
                <ScannerArt />
                <div className="pv-scancopy">
                  <h1>Launch scanner</h1>
                  <p>Compare risk signals across Hookit launches on Ink.</p>
                  <ScanForm id="scanner-scan" initial={route.search} onScan={scanCoin} />
                </div>
              </section>

              <div className="pv-launches">
                <div className="pv-stamp">
                  {stats?.fetchedAt ? (
                    <span className="text-xs text-[var(--dim)]" role={stale ? "status" : undefined}>
                      Snapshot {snapshotLabel(stats.fetchedAt)} · {snapshotAgeLabel(stats.fetchedAt)}
                      {stale ? ` · ${ageWarning}, figures may have moved` : ""}
                    </span>
                  ) : null}
                  <span className="pv-stamp-right">
                    <button type="button" onClick={() => refresh.mutate()} disabled={refresh.isPending}
                      aria-label="Reload the latest published snapshot">
                      <RefreshCw className={`h-3.5 w-3.5 ${refresh.isPending ? "animate-spin" : ""}`} aria-hidden />
                      {refresh.isPending ? "Refreshing…" : "Refresh"}
                    </button>
                    <button type="button" className="pv-how" onClick={() => go("methodology")}>
                      How scores work
                      <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
                        <path d="M2 14 14 2M3 2H14V13" />
                      </svg>
                    </button>
                  </span>
                </div>

                <div className="pv-bar">
                  <div className="pv-views" role="group" aria-label="Show launches">
                    <button type="button" className="pv-viewbtn" aria-pressed={route.view === "all"}
                      onClick={() => pickView("all")}>
                      All launches {stats?.pools != null ? <small>{stats.pools.toLocaleString()}</small> : null}
                    </button>
                    <button type="button" className="pv-viewbtn" aria-pressed={route.view === "new"}
                      onClick={() => pickView("new")}>
                      New in 24h {stats?.new24h != null ? <small>{stats.new24h.toLocaleString()}</small> : null}
                    </button>
                    {hasAccount && (
                      <button type="button" className="pv-viewbtn" aria-pressed={route.view === "watchlist"}
                        onClick={() => pickView("watchlist")}>
                        <svg className="pv-star" viewBox="0 0 24 24" aria-hidden="true">
                          <path d="m12 2 3.1 6.5 7.1 1-5.1 5 1.2 7-6.3-3.4-6.3 3.4 1.2-7-5.1-5 7.1-1Z" />
                        </svg>
                        Watchlist {data && data.watchlist.length > 0 && <small>{data.watchlist.length}</small>}
                      </button>
                    )}
                  </div>
                  <div className="pv-options">
                    <label className="pv-select">
                      <SlidersHorizontal className="h-[17px] w-[17px]" aria-hidden />
                      <select aria-label="Filter by risk band" value={route.band}
                        onChange={(e) => pickBand(e.target.value as "all" | Band)}>
                        <option value="all">All risk bands</option>
                        <option value="lower">Lower risk</option>
                        <option value="caution">Caution</option>
                        <option value="high">High risk</option>
                        <option value="extreme">Extreme</option>
                      </select>
                    </label>
                    <label className="pv-select">
                      <ArrowUpDown className="h-[17px] w-[17px]" aria-hidden />
                      <select aria-label="Sort by" value={route.sort}
                        onChange={(e) => navigate({ sort: e.target.value as Sort, pageIndex: 0 }, { replace: true })}>
                        <option value="volume">24h volume</option>
                        <option value="liquidity">Liquidity</option>
                        <option value="mcap">FDV</option>
                        <option value="newest">Newest</option>
                        <option value="riskHigh">Highest risk</option>
                        <option value="riskLow">Lowest risk</option>
                        <option value="change">24h change</option>
                        <option value="trades">24h trades</option>
                      </select>
                    </label>
                  </div>
                </div>

                {(route.search || route.band !== "all") && (
                  <p role="status" className="mb-3 flex flex-wrap items-center gap-3 text-sm text-[var(--dim)]">
                    <span>
                      {data && !board.isPlaceholderData ? `${data.total.toLocaleString()} launch${data.total === 1 ? "" : "es"} match${data.total === 1 ? "es" : ""}` : "Filtering"}
                      {route.search ? <> for “{route.search}”</> : ""}
                      {route.band !== "all" ? <> in {BAND_LABEL[route.band]}</> : ""}.
                    </span>
                    <button type="button" className="min-h-11 font-medium text-[var(--purple-deep)]"
                      onClick={() => navigate({ search: "", band: "all", view: "all", pageIndex: 0 }, { replace: true })}>
                      Clear filters
                    </button>
                  </p>
                )}

                {route.search && data && (() => {
                  const groups = new Map<string, number>();
                  for (const l of data.launches) groups.set(l.ticker.toLowerCase(), (groups.get(l.ticker.toLowerCase()) ?? 0) + 1);
                  const dup = [...groups.values()].some((n) => n > 1);
                  return dup ? (
                    <p role="alert" className="mb-3 rounded-lg border border-[var(--amber)] px-3 py-2 text-sm">
                      Multiple contracts share a ticker or name in these results. Check the full contract address, age and creator before selecting. Exact contract search wins.
                    </p>
                  ) : null;
                })()}

                <h2 ref={resultsHeading} tabIndex={-1} className="sr-only outline-none">
                  {data && data.total > 0
                    ? `Results ${(route.pageIndex * PAGE_SIZE + 1).toLocaleString()} to ${Math.min(data.total, route.pageIndex * PAGE_SIZE + data.launches.length).toLocaleString()} of ${data.total.toLocaleString()}, page ${route.pageIndex + 1} of ${totalPages}`
                    : "Results"}
                </h2>
                {board.isPlaceholderData && (
                  <p role="status" className="mb-2 text-xs text-[var(--dim)]">
                    Updating results for the new filter; showing the previous results until they arrive.
                  </p>
                )}
                <div className="pv-columns pv-scgrid" aria-hidden="true">
                  <span>Launch</span>
                  <span className={route.sort === "newest" ? "pv-chosen" : ""}>Age</span>
                  <span className={route.sort === "mcap" ? "pv-chosen" : ""}>FDV (max supply)</span>
                  <span className={route.sort === "liquidity" ? "pv-chosen" : ""}>Liquidity (Hookit pool)</span>
                  <span className={route.sort === "volume" ? "pv-chosen" : ""}>24h volume</span>
                  <span className={route.sort === "change" ? "pv-chosen" : ""}>24h change</span>
                  <span className={route.sort === "riskHigh" || route.sort === "riskLow" ? "pv-chosen" : ""}>Risk index</span>
                  <span />
                </div>

                {board.isPending && (
                  <div aria-label="Loading launches">
                    {Array.from({ length: 8 }).map((_, i) => (
                      <div key={i} className="skeleton flex items-center gap-3 border-b border-[var(--line-2)] py-4">
                        <span className="h-[39px] w-[39px] shrink-0 rounded-full bg-[var(--surface-2)]" />
                        <span className="min-w-0 flex-1">
                          <span className="block h-3.5 w-2/5 rounded bg-[var(--surface-2)]" />
                          <span className="mt-2 block h-3 w-3/5 rounded bg-[var(--surface-2)]" />
                        </span>
                        <span className="h-6 w-24 shrink-0 rounded-full bg-[var(--surface-2)]" />
                      </div>
                    ))}
                    <p className="py-3 text-center text-sm text-[var(--dim)]">Loading launches…</p>
                  </div>
                )}
                {board.error && data && (
                  <p role="status" className="px-4 py-3 text-sm text-[var(--amber)]">
                    Refresh failed. Showing the last loaded snapshot.
                  </p>
                )}
                {board.error && !data && (
                  <div className="px-4 py-12 text-center">
                    <OctagonAlert className="mx-auto h-6 w-6 text-[var(--red)]" aria-hidden />
                    <p className="mt-3 text-sm font-medium">Could not load the board.</p>
                    <p className="mt-1 text-sm text-[var(--dim)]">Launch data unavailable. Retry the load.</p>
                    <button type="button" onClick={() => void board.refetch()} className={`${btnOutline} mt-4`}>
                      Retry
                    </button>
                  </div>
                )}
                {data && data.launches.length === 0 && !board.isPending && (
                  <div className="px-4 py-12 text-center">
                    <Inbox className="mx-auto h-6 w-6 text-[var(--faint)]" aria-hidden />
                    <p className="mt-3 text-sm font-medium">
                      {route.view === "watchlist" && !route.search && !hasAccount
                        ? "Sign in to see your watchlist."
                        : route.view === "watchlist" && !route.search
                          ? "Your watchlist is empty."
                          : data.stats.pools === 0
                            ? "No launch data yet."
                            : "No launches match these filters."}
                    </p>
                    <p className="mx-auto mt-1 max-w-sm text-sm text-[var(--dim)]">
                      {route.view === "watchlist" && !route.search && !hasAccount
                        ? "Watchlists are private to your account. Sign in free with a wallet or email code, then star launches to track them here with private notes."
                        : route.view === "watchlist" && !route.search
                          ? "Tap the star on any launch to track it here, with private notes."
                          : data.stats.pools === 0
                            ? "The board refreshes on a schedule, every 30 minutes. See /status for freshness."
                            : "Clear the search or pick another band to widen the board."}
                    </p>
                    {route.view === "watchlist" && !route.search && !hasAccount && (
                      <button type="button" onClick={openSignIn}
                        className={`${btnPrimary} mt-4 px-5`}>
                        Sign in
                      </button>
                    )}
                    {(route.search || route.band !== "all" || route.view !== "all") && (
                      <button type="button"
                        onClick={() => navigate({ search: "", band: "all", view: "all", pageIndex: 0 }, { replace: true })}
                        className={`${btnOutline} mt-4`}>
                        Clear all filters
                      </button>
                    )}
                  </div>
                )}
                <div aria-busy={board.isFetching}>
                  {data?.launches.map((launch, index) => (
                    <LaunchRow key={launch.address} launch={launch} asOf={stats?.fetchedAt ?? 0}
                      showWatch priority={index < 8} selected={route.token === launch.address} watchBusy={watchPending.has(launch.address)}
                      onOpen={() => openLaunch(launch.address)}
                      onToggleWatch={() => requestToggleWatch(launch.address, !launch.watched)} />
                  ))}
                </div>

                {data && data.total > 0 && (
                  <div className="pv-pagenav">
                    <span aria-live="polite">
                      {(route.pageIndex * PAGE_SIZE + 1).toLocaleString()}–
                      {Math.min(data.total, route.pageIndex * PAGE_SIZE + data.launches.length).toLocaleString()}
                      {" "}of {data.total.toLocaleString()} · Page {route.pageIndex + 1} of {totalPages}
                    </span>
                    <button type="button" disabled={route.pageIndex === 0}
                      onClick={() => goPage(Math.max(0, route.pageIndex - 1))}>
                      ← Previous
                    </button>
                    <button type="button" disabled={route.pageIndex + 1 >= totalPages}
                      onClick={() => goPage(Math.min(totalPages - 1, route.pageIndex + 1))}>
                      Next →
                    </button>
                  </div>
                )}
                <p className="pv-disclaimer">
                  Scores describe risk signals. Higher scores indicate more signals.
                  {hasAccount ? " Watchlist stars and notes are private to your account." : ""}
                </p>

                <details className="group mt-10 border-t border-[var(--border)] pt-2" onToggle={(e) => { if ((e.target as HTMLDetailsElement).open) setStatsOpen(true); }}>
                  <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 text-[15px] font-semibold [&::-webkit-details-marker]:hidden">
                    Chain stats, risk distribution and serial creators
                    <ChevronDown className="h-4 w-4 shrink-0 text-[var(--dim)] transition-transform duration-150 group-open:rotate-180" aria-hidden />
                  </summary>
                  {statsOpen && (
                  <div className="space-y-6 pb-4 pt-3">
                    <section aria-label="Chain stats"
                      className="grid grid-cols-2 overflow-hidden rounded-xl border border-[var(--border)] lg:grid-cols-4">
                      {kpis.map((kpi, i) => (
                        <div key={kpi.label}
                          className={`p-5 ${i > 0 ? "border-l border-[var(--border)]" : ""} ${i >= 2 ? "max-lg:border-t max-lg:border-[var(--border)]" : ""} ${i === 2 ? "max-lg:border-l-0" : ""}`}>
                          <p className="text-[13px] font-medium text-[var(--dim)]">{kpi.label}</p>
                          <p className="mt-1.5 font-mono text-[28px] font-medium leading-none tracking-[-0.02em]">{kpi.value}</p>
                          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">{kpi.def}</p>
                        </div>
                      ))}
                    </section>
                    {stats?.coverageCounts ? (
                      <p className="font-mono text-xs text-[var(--dim)]">
                        Coverage {stats.coverageCounts.complete.toLocaleString()} complete /{" "}
                        {stats.coverageCounts.partial.toLocaleString()} partial /{" "}
                        {stats.coverageCounts.insufficient.toLocaleString()} insufficient
                        {stats.ethUsd != null ? ` · ETH ${usd(stats.ethUsd)}` : ""}
                      </p>
                    ) : null}
                    <div className="grid items-start gap-6 lg:grid-cols-2">
                      <Panel>
                        <PanelHeader title="Risk distribution"
                          description="Where every tracked launch sits in the latest snapshot. Select a bar to filter."
                          action={route.band !== "all" ? (
                            <button type="button" onClick={() => pickBand("all")}
                              aria-label="Clear band filter"
                              className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--purple)] bg-[var(--purple-soft)] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[var(--purple-deep)]">
                              {BAND_LABEL[route.band]} <X className="h-3.5 w-3.5" aria-hidden />
                            </button>
                          ) : undefined} />
                        <LazyBoundary><Suspense fallback={<div className="px-5 py-10 text-center text-sm text-[var(--dim)]" role="status">Loading chart…</div>}><RiskDistributionChart stats={stats} band={route.band} onPick={pickBand} /></Suspense></LazyBoundary>
                      </Panel>
                      <div className="space-y-6">
                        <div>
                          <h2 className="text-sm font-semibold">Filter by risk band</h2>
                          <div className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                            {(Object.keys(BAND_LABEL) as Band[]).map((b) => (
                              <button key={b} type="button" aria-pressed={route.band === b}
                                aria-label={`Filter by ${BAND_LABEL[b]}, index ${BAND_RANGE[b]}`}
                                onClick={() => pickBand(route.band === b ? "all" : b)}
                                className={`flex min-h-11 w-full items-center gap-2.5 py-2 text-left text-sm transition-colors duration-150 ${route.band === b ? "font-semibold" : "text-[var(--dim)] hover:text-[var(--text)]"}`}>
                                <span style={{ color: BAND_COLOR[b] }}>{BAND_ICON[b]}</span>
                                {BAND_LABEL[b]}
                                <span className="font-mono text-[11px] text-[var(--faint)]">{BAND_RANGE[b]}</span>
                                <span className="ml-auto font-mono text-xs text-[var(--faint)]">
                                  {stats?.bandCounts?.[b] != null ? stats.bandCounts[b].toLocaleString() : "Unknown"}
                                </span>
                              </button>
                            ))}
                          </div>
                          <p className="mt-2.5 text-xs leading-relaxed text-[var(--dim)]">
                            FDV over 50x liquidity floors the index at 60; missing
                            critical evidence does too.
                          </p>
                        </div>
                        {data && data.creators.length > 0 && (
                          <div>
                            <h2 className="text-sm font-semibold">Serial creators</h2>
                            <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
                              Repeat launching is a signal to investigate, not proof of a
                              rug. Select a wallet for its creator passport.
                            </p>
                            <div className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                              {data.creators.map((c) => (
                                <button key={c.creator} type="button"
                                  onClick={() => setPassport(c.creator)}
                                  aria-label={`Open creator passport for ${shortAddr(c.creator)}`}
                                  className="flex min-h-11 w-full items-center gap-3 py-2 text-left transition-colors duration-150 hover:bg-[var(--bg-2)]">
                                  <span className="min-w-0 flex-1">
                                    <span className="block font-mono text-[13px]">{shortAddr(c.creator)}</span>
                                    <span className="block truncate text-xs text-[var(--dim)]">
                                      Top ${c.topTicker} · {usd(c.volume24h)} vol · avg risk {c.avgScore} · coverage varies
                                    </span>
                                  </span>
                                  <span className="shrink-0 rounded-full border border-[var(--border-strong)] px-2 py-0.5 font-mono text-[11px]">
                                    {c.launches} launches
                                  </span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-2)] p-5">
                          <p className="flex items-center gap-1.5 text-sm font-semibold">
                            <BadgeCheck className="h-4 w-4" aria-hidden /> No paid scores. Ever.
                          </p>
                          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--dim)]">
                            Nobody can pay to raise a score or hide a launch. Same code,
                            same weights, every coin, the methodology is published in full.
                          </p>
                          <button type="button" onClick={() => go("methodology")} className={`${btnOutline} mt-3`}>
                            Methodology <ArrowUpRight className="h-4 w-4" aria-hidden />
                          </button>
                        </div>
                      </div>
                    </div>
                    <LazyBoundary><Suspense fallback={<LazyFallback label="Loading hook monitor…" />}><HookMonitorPanel onOpen={openLaunch} /></Suspense></LazyBoundary>
                  </div>
                  )}
                </details>
              </div>
            </div>
          )}
        </div>

        <InkFooter go={go} scanner={route.page === "scanner"} showWatchlist={hasAccount} />
      </main>

      {route.token && (
        <LaunchDetail
          key={viewerId ?? "guest"}
          address={route.token}
          full={route.fullAnalysis}
          initial={data?.launches.find((l) => l.address === route.token)}
          snapshotAt={stats?.fetchedAt ?? 0}
          hasAccount={hasAccount}
          showWatch
          watchBusy={watchPending.has(route.token)}
          onClose={closeLaunch}
          onToggleFull={toggleFullAnalysis}
          onToggleWatch={(watch) => requestToggleWatch(route.token ?? "", watch)}
          onOpen={openLaunch}
          onCreator={(creator) => setPassport(creator)}
          onAlerts={openAlerts}
          onToast={showToast}
        />
      )}

      {passport && (
        <LazyBoundary><Suspense fallback={<LazyFallback label="Loading creator passport…" />}>
        <CreatorPassport
          address={passport}
          onClose={() => setPassport(null)}
          onOpen={(address) => { setPassport(null); openLaunch(address); }}
          onViewInScanner={(creator) => {
            setPassport(null);
            navigate({ page: "scanner", search: creator, band: "all", view: "all", pageIndex: 0, token: null, fullAnalysis: false });
          }}
        />
        </Suspense></LazyBoundary>
      )}

      <CookieNotice hidden={Boolean(route.token) || Boolean(passport)} onPrivacy={() => go("privacy")} />
      {signInLoaded && (
        <LazyBoundary><Suspense fallback={signInOpen ? (
          <SignInFallback onClose={() => setSignInOpen(false)} />
        ) : null}>
          <SignInDialog open={signInOpen} onClose={() => setSignInOpen(false)} onToast={showToast} />
        </Suspense></LazyBoundary>
      )}

      {toast && (
        <div role="status" className="toast-in fixed bottom-safe-offset-6 left-1/2 z-[60] flex max-w-[92vw] -translate-x-1/2 items-center gap-2 rounded-full bg-[var(--solid-bg)] px-4 py-2.5 text-sm font-medium text-[var(--solid-fg)] shadow-[0_12px_32px_rgba(0,0,0,0.18)]">
          {/failed|no matching|could not|did not complete|unavailable/i.test(toast)
            ? <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
            : <CircleCheck className="h-4 w-4 shrink-0" aria-hidden />}
          <span className="min-w-0">{toast}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setToast(null)}
            className="ml-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full opacity-70 transition-opacity duration-150 hover:opacity-100">
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      )}
    </div>
  );
}
