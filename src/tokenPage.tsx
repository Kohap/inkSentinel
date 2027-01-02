// InkSentinel token page. One backend-controlled launch config
// drives hero, utility, Pro workspace and footer. The client never
// invents a date or contract and never trusts the device clock
// alone: it syncs server time from getTokenLaunch, shows a neutral
// checking state while loading, and closes gates on failure.
import { useEffect, useId, useRef, useState } from "react";
import { CalendarPlus, Check, Copy, ExternalLink } from "lucide-react";

import {
  calendarLinks, deriveLaunchDisplay, feeDisclosureBlocksActivation,
  feeDisclosureLines, feeDisclosureSummary, formatBps, launchDateLabel,
  launchStatusCopy, tokenDisplayLabel, tokenDisplayName, tokenUnit,
  type LaunchConfig,
} from "../shared/tokenLaunch";
export { useLaunchSync } from "./launchSync";
import { useLaunchSync } from "./launchSync";
import { HeroMotion } from "./motion";
import { safeListingUrl } from "./tokenStatus";
import { api, getSessionToken, useSignedIn } from "./api";
import "./tokenPage.css";

const pad = (n: number) => String(n).padStart(2, "0");

/** Non-reversible session fingerprint for React keys: an account
 *  switch remounts private panels so the previous account's wallet
 *  and workspace can never render for the new identity. The token
 *  itself never enters the DOM. */
function sessionFingerprint(): string {
  const token = getSessionToken();
  if (!token) return "guest";
  let hash = 5381;
  for (let i = 0; i < token.length; i++)
    hash = ((hash << 5) + hash + token.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

/** Large tabular numerals, subtle vertical digit transition, fine
 *  separators. Screen readers get the static date, not per-second noise. */
export function LaunchCountdown({ config, serverNow, loading }: {
  config: LaunchConfig; serverNow: number | null; loading?: boolean;
}) {
  if (loading) return <p className="tp-count-status" role="status">Loading token status…</p>;
  const display = deriveLaunchDisplay(config, serverNow);
  if (display.state === "unavailable") {
    return (
      <p className="tp-count-status" role="status" data-state="unavailable">
        Token status unavailable. Check back shortly.
      </p>
    );
  }
  if (!display.parts) {
    return (
      <p className="tp-count-status" role="status" data-state={display.state}>
        {display.headline}
      </p>
    );
  }
  const units: [string, number][] = [
    ["Days", display.parts.days], ["Hours", display.parts.hours],
    ["Minutes", display.parts.minutes], ["Seconds", display.parts.seconds],
  ];
  const links = calendarLinks(config, serverNow!);
  return (
    <div className="tp-count-wrap">
      <p className="tp-count-eyebrow">{display.headline}</p>
      <div className="tp-count" aria-hidden="true">
        {units.map(([label, value], i) => (
          <span key={label} className="tp-count-unit">
            {i > 0 && <span className="tp-count-sep" aria-hidden />}
            <span className="tp-count-col">
              <span className="tp-count-num" key={value}>{pad(value)}</span>
              <span className="tp-count-label">{label}</span>
            </span>
          </span>
        ))}
      </div>
      <p className="tp-count-date">
        {launchDateLabel(config.launchAtUtcMs!)}
      </p>
      {links && (
        <p className="tp-cal">
          <a href={links.google} target="_blank" rel="noopener noreferrer">
            <CalendarPlus aria-hidden size={15} /> Add to calendar
          </a>
          <a href={`data:text/calendar;charset=utf-8,${encodeURIComponent(links.ics)}`}
            download="inksentinel-token-launch.ics">
            Download .ics
          </a>
        </p>
      )}
    </div>
  );
}

const PLANNED_FACTS: [string, (c: LaunchConfig) => string][] = [
  ["Initial supply", (c) => c.planned.supply],
  ["Team allocation", (c) => c.planned.teamAllocation],
  ["Developer pre-buy", (c) => "None"],
  ["Additional hook tax", (c) =>
    `${formatBps(c.feeDisclosure.hookTax.buyBps)} buy · ${formatBps(c.feeDisclosure.hookTax.sellBps)} sell`],
  ["Hookit base fee", (c) => `${formatBps(c.feeDisclosure.baseFee.bps)} separate`],
  ["Total before other charges", (c) =>
    `${formatBps(c.feeDisclosure.totalBeforeOtherChargesBps.buy)} per swap`],
  ["Fee recipients and split", () => "Not applicable: no hook tax"],
  ["Network", (c) => c.planned.network],
  ["Launch platform", (c) => c.planned.launchPlatform],
];

export function TokenHero({ config, serverNow, loading, onExplore }: {
  config: LaunchConfig; serverNow: number | null; loading?: boolean; onExplore: () => void;
}) {
  const display = deriveLaunchDisplay(config, serverNow);
  // Fee verification pending blocks Copy CA / Buy even if identity is
  // otherwise live: fee terms must be verified first.
  const feeBlocked = feeDisclosureBlocksActivation(config.feeDisclosure);
  const gates = display.gates;
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const noteId = useId();
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const copyCa = async () => {
    if (!gates.copy || !config.contract) return;
    try {
      await Promise.race([
        navigator.clipboard.writeText(config.contract),
        new Promise<never>((_, reject) => window.setTimeout(
          () => reject(new Error("copy timeout")), 5_000)),
      ]);
      setCopyState("copied");
    } catch { setCopyState("failed"); }
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState("idle"), 4000);
  };
  return (
    <section className="tp-hero" aria-label={`${tokenDisplayLabel(config)}, the utility token of InkSentinel`}>
      <div className="tp-hero-art" aria-hidden="true">
        <HeroMotion pulseKey={0} />
      </div>
      <div className="tp-hero-copy">
        {/* No Coming soon pill here: the header already carries it
            (nav on desktop, Token pill on phones), so repeating it in
            the hero showed the same pill twice on one screen. */}
        <p className="tp-eyebrow">{tokenDisplayLabel(config)} · Ink</p>
        <h1>{display.state === "live"
          ? <>Hold for Pro.<br />{gates.burns ? "Burns open."
              : gates.monthlyFallback ? "Monthly report included."
              : "Burns not open yet."}</>
          : <>Utility, verified first.</>}</h1>
        <p className="tp-sub">
          {display.state === "live"
            ? "Live on Ink. The utility token of InkSentinel. Scored by the same published rules as every launch."
            : loading
              ? "Checking token status. The scanner stays free."
              : display.state === "unavailable"
              ? "Token status is temporarily unavailable. The scanner stays free."
              : "The planned utility token of InkSentinel. The scanner stays free. Its name and ticker are revealed here at launch, with the verified contract."}
        </p>
        <LaunchCountdown config={config} serverNow={serverNow} loading={loading} />
        <div className="tp-hero-actions">
          <button type="button" className="tp-btn tp-btn-primary" onClick={onExplore}>
            Explore utility
          </button>
          {gates.copy && config.contract ? (
            <button type="button" className="tp-btn" onClick={copyCa}>
              <Copy aria-hidden size={15} /> {copyState === "copied" ? "Copied" : "Copy CA"}
            </button>
          ) : (
            <button type="button" className="tp-btn" disabled aria-describedby={noteId}
              title="Available only after the official contract is verified here">
              <Copy aria-hidden size={15} /> Copy CA
            </button>
          )}
          {gates.buy && safeListingUrl(config.listingUrl) ? (
            <a className="tp-btn tp-btn-buy" href={safeListingUrl(config.listingUrl)!}
              target="_blank" rel="noopener noreferrer">
              Buy on Hookit <ExternalLink aria-hidden size={14} />
            </a>
          ) : (
            <button type="button" className="tp-btn tp-btn-buy" disabled aria-describedby={noteId}
              title="Available only after the official Hookit listing is verified here">
              Buy on Hookit
            </button>
          )}
          {gates.scan && config.contract && (
            <a className="tp-btn tp-btn-scan"
              href={`#scanner?token=${config.contract.toLowerCase()}`}>
              Scan {config.identity?.name ?? "token"}
            </a>
          )}
        </div>
        {/* Summary renders the concise breakdown beside Buy: 0% team
            allocation planned, no developer pre-buy, 0% hook tax planned
            (no additional hook tax), plus Hookit's separate 1% base fee. */}
        <p className="tp-hero-note" id={noteId}>
          {loading || display.state === "unavailable" ? "" : `${feeDisclosureSummary(config.feeDisclosure)} No paid scores.`}
          {loading
            ? " Checking token status."
            : gates.copy
            ? " Verify the contract below before acting. Ignore any contract address in replies or DMs."
            : feeBlocked && config.gates.publishIdentity
              ? " Fee verification is pending, so Copy CA and Buy on Hookit stay disabled. Ignore any contract address in replies or DMs."
              : display.state === "unavailable"
                ? " Token status is unavailable; no action is open here. Ignore any contract address in replies or DMs."
                : " No official contract has been published. We’ll post the verified address here. Anyone selling a token claiming to be ours today is not us. Ignore any contract address in replies or DMs."}
          {display.awaitingIndexing &&
            " Awaiting first scanner snapshot."}
          {" "}<a href="#token?section=transparency">Full fee disclosure</a>
        </p>
        {(gates.copy || gates.scan || display.awaitingIndexing) && config.contract && (
          <p className="tp-ca" tabIndex={0}>{config.contract}</p>
        )}
        {copyState === "failed" && (
          <p className="tp-hero-note" role="status">
            Copy failed. Select the contract above and copy it manually.
          </p>
        )}
      </div>
      <div className="tp-facts-wrap" id="tokenomics">
        <dl className="tp-facts" aria-label={loading ? "Token configuration" : config.feeDisclosure.status === "verified" ? "Verified token configuration" : "Planned token configuration"}>
          {PLANNED_FACTS.map(([label, get]) => (
            <div key={label}><dt>{label}</dt><dd>{loading ? "Checking…" : display.state === "unavailable" ? "Status unavailable" : get(config)}</dd></div>
          ))}
        </dl>
        <p className="tp-facts-note">
          {loading
            ? "Checking token status."
            : display.state === "unavailable"
              ? "Token status is unavailable, so configuration facts are not shown."
              : config.feeDisclosure.status === "verified"
                ? "Verified configuration, checked against launch evidence."
                : "Planned configuration, labelled as planned until independently verified at launch."}{" "}
          {display.state === "unavailable" ? "" : feeDisclosureLines(config.feeDisclosure)[3]}
        </p>
      </div>
    </section>
  );
}

export function TokenUtilitySections({ config, serverNow, loading }: {
  config: LaunchConfig; serverNow?: number | null; loading?: boolean;
}) {
  const [walletVersion, setWalletVersion] = useState(0);
  const display = deriveLaunchDisplay(config, serverNow ?? null);
  // Loading/unavailable must not render pre-launch "planned" tiers
  // for a live token (2026-12-30 reaudit).
  if (loading || display.state === "unavailable") {
    return (
      <section id="token-utility" aria-label="Token utility" className="tp-utility">
        <h2>Utility</h2>
        <p className="tp-section-sub" role="status">
          {loading ? "Checking token status."
            : "Token status is temporarily unavailable. Utility details return here when status does. The scanner stays free."}
        </p>
      </section>
    );
  }
  const live = display.state === "live";
  const proTag = display.gates.pro ? "Live"
    : live ? "Wallet linking live"
    : display.state === "paused" ? "Paused" : "Planned";
  const advTag = display.gates.burns || display.gates.monthlyFallback
    ? "Active" : live ? "Burns not open yet"
    : display.state === "paused" ? "Paused" : "Planned";
  const tiers = [
    {
      name: "Free access", tag: "Live today",
      body: "Existing scanner, public risk scores, published weights and " +
        "all existing free functionality. No token, no card, no wallet " +
        "transaction. Nothing free today moves behind a token.",
      points: ["Full risk board and search", "Hook Monitor and Sentinel Radar",
        "Alerts, watchlists and saved reports", "Published scoring methodology"],
    },
    {
      name: "InkSentinel Pro", tag: proTag,
      body: `${live ? "" : "Planned · "}Hold ${config.planned.proHold} ${tokenUnit(config)} for InkSentinel Pro to unlock additional ` +
        "workspace features, advanced alerts, saved radar filters and " +
        "expanded research tools. Tokens stay in your wallet: no lockup, " +
        "no staking, no spending approval, no transfer.",
      points: ["Extra watchlists", "Saved Radar presets",
        "Compound in-app alerts", "Wallet linking and balance check live"],
    },
    {
      name: "InkSentinel Advanced Mode", tag: advTag,
      body: `${display.gates.burns ? `Burn ${config.planned.burnPerReport} ${tokenUnit(config)}` : display.gates.monthlyFallback ? `Burns are not open. The monthly fallback below is the active offer; a voluntary burn of ${config.planned.burnPerReport} ${tokenUnit(config)}` : `Proposed, not open yet: voluntarily burn ${config.planned.burnPerReport} ${tokenUnit(config)}`} for one Advanced report credit (not 30 days of Pro). You must retain at least ` +
        `${config.planned.proHold} tokens after burning, so the first ` +
        `report needs ${config.planned.firstReportMinimum} ${tokenUnit(config)} before burning ${config.planned.burnPerReport} to keep ${config.planned.proHold} for Pro, at the proposed ` +
        "pricing. Reopening a saved report is free. When the monthly " +
        "fallback is enabled instead of burns, eligible Pro users get one " +
        "included Advanced report every 30 days, with no charge and no " +
        "rollover. The two offers never run at the same time.",
      points: ["Cross-launch investigation", "Historical liquidity, fee and hook changes",
        "Creator comparisons with linked evidence", "Unknowns stated, never hidden"],
    },
  ];
  return (
    <section id="token-utility" aria-label="Token utility" className="tp-utility">
      <h2>Utility</h2>
      <p className="tp-section-sub">
        {display.gates.pro
          ? `InkSentinel Pro is live for holders of 25,000 tokens in one linked wallet: saved Radar presets, compound alerts and extra watchlists below. ${display.gates.burns ? "Burns are open." : display.gates.monthlyFallback ? "The monthly fallback is active; burns are not open." : "Burns are not open."} Holding never requires a spending approval.`
          : display.gates.burns || display.gates.monthlyFallback
            ? "Only the utility gates marked active are open; the rest stays planned until implemented and verified."
            : live
              ? "Utility is launching in phases: the read-only Pro eligibility checker and signature-proved wallet linking below are live. Burns open only after independent testing, and holding never requires a spending approval."
              : "Future functionality is planned until implemented and verified."}{" "}
        {config.feeDisclosure.status === "verified"
          ? "No additional hook tax is charged"
          : "No additional hook tax is planned"}; the Hookit base fee applies to
        swaps only, never to holdings, scans or report burns. Adaptive pricing reviews may only reduce the Pro
        minimum and burn amount, with owner approval and seven days of
        public notice.
      </p>
      <div className="tp-tiers">
        {tiers.map((t) => (
          <article key={t.name} className="tp-tier">
            <p className="tp-tier-head">{t.name} <span>{t.tag}</span></p>
            <p>{t.body}</p>
            <ul>
              {t.points.map((p) => (
                <li key={p}><Check aria-hidden size={14} /> {p}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>
      {live && config.contract && <ProEligibilityChecker unit={tokenUnit(config)}
        burnsOpen={display.gates.burns} />}
      {live && config.contract && <ProWalletLink key={`wallet-${sessionFingerprint()}`} unit={tokenUnit(config)}
        burnsOpen={display.gates.burns}
        onWalletChange={() => setWalletVersion((v) => v + 1)} />}
      {live && config.contract && <ProWorkspacePanel key={`ws-${sessionFingerprint()}`} unit={tokenUnit(config)}
        burnsOpen={display.gates.burns}
        reloadKey={walletVersion} />}
    </section>
  );
}

/** Read-only balance checker: paste any wallet, no signature, no
 *  transaction, nothing granted by the check itself. Burns stay
 *  closed; Pro access needs the linked wallet below. */
function ProEligibilityChecker({ unit, burnsOpen = false }: {
  unit: string; burnsOpen?: boolean;
}) {
  const [wallet, setWallet] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<null | {
    wallet: string;
    balance: string; proEligible: boolean; burnReady: boolean;
    shortfallForPro: string; shortfallForBurn: string; block: number;
  }>(null);
  const [error, setError] = useState("");
  const checkSeq = useRef(0);
  const check = async () => {
    const checkedWallet = wallet.trim().toLowerCase();
    const seq = ++checkSeq.current;
    setBusy(true); setError(""); setResult(null);
    try {
      const r = await api.checkProEligibility({ wallet: checkedWallet });
      // Sequence guard: a slower earlier check never overwrites a
      // newer one, and the result stays bound to its wallet.
      if (seq !== checkSeq.current) return;
      setResult({ ...r, wallet: checkedWallet });
    } catch (e) {
      if (seq !== checkSeq.current) return;
      setError(e instanceof Error ? e.message : "Check failed. Try again.");
    } finally { if (seq === checkSeq.current) setBusy(false); }
  };
  return (
    <div className="tp-checker">
      <h3>Check Pro eligibility</h3>
      <p>
        Read-only. Paste a wallet to see its {unit} balance against the
        25,000 Pro minimum and the 25,250 needed before a first 250
        report burn. No signature or transaction is requested, and this
        check grants nothing by itself.
      </p>
      <div className="tp-checker-row">
        <label className="sr-only" htmlFor="pro-wallet">Wallet address</label>
        <input id="pro-wallet" value={wallet} spellCheck={false} maxLength={42}
          autoComplete="off" placeholder="0x wallet address"
          onChange={(e) => {
            setWallet(e.target.value);
            // Editing invalidates the shown result: it described the
            // previous wallet, not this one.
            setResult(null); setError("");
            checkSeq.current++;
            setBusy(false);
          }}
          onKeyDown={(e) => { if (e.key === "Enter" && !busy) void check(); }} />
        <button type="button" className="tp-btn tp-btn-primary"
          disabled={busy || wallet.trim().length < 42} onClick={() => void check()}>
          {busy ? "Checking…" : "Check balance"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {result && result.wallet === wallet.trim().toLowerCase() && (
        <p role="status">
          Balance {result.balance} {unit} for {result.wallet.slice(0, 6)}…{result.wallet.slice(-4)} at Ink block {result.block}.{" "}
          {result.proEligible
            ? "Meets the 25,000 Pro minimum."
            : `Below Pro by ${result.shortfallForPro} ${unit}.`}{" "}
          {result.burnReady
            ? burnsOpen
              ? "Also covers a first 250 burn while retaining Pro."
              : "Also covers a first 250 burn while retaining Pro, once burns open."
            : `Needs ${result.shortfallForBurn} more ${unit} to burn 250 and retain Pro.`}
        </p>
      )}
    </div>
  );
}

/** Link one wallet to the signed-in account by signature proof, so
 *  Pro eligibility belongs to the account, not a pasted address.
 *  Signing is free, is not a transaction, and grants no spending
 *  approval. Burns stay closed; the linked balance is shown live. */
function ProWalletLink({ unit, burnsOpen = false, onWalletChange }: {
  unit: string; burnsOpen?: boolean; onWalletChange?: () => void;
}) {
  const signedIn = useSignedIn();
  const [state, setState] = useState<null | {
    linked: boolean; wallet: string | null;
    eligibility: null | {
      balance: string; proEligible: boolean; burnReady: boolean;
      shortfallForPro: string; block: number;
    };
    eligibilityError?: string | null;
  }>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const [loadSeq, setLoadSeq] = useState(0);
  useEffect(() => {
    if (!signedIn) { setState(null); setError(""); setCheckedAt(null); return; }
    let alive = true;
    api.getProWallet().then((r) => {
      if (alive) { setState(r); setError(""); setCheckedAt(Date.now()); }
    }).catch(() => {
      // A failed background refresh keeps the last known balance
      // and its checked-at time instead of blanking the panel.
      if (alive && !stateRef.current)
        setError("Could not load your linked wallet.");
    });
    return () => { alive = false; };
  }, [signedIn, loadSeq]);
  // Balance and eligibility refresh (reaudit 14): focus and a
  // 60s tick while visible, never during a link/unlink signature.
  useEffect(() => {
    if (!signedIn || busy) return;
    const refresh = () => {
      if (!document.hidden) setLoadSeq((n) => n + 1);
    };
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [signedIn, busy]);

  const link = async () => {
    setBusy(true); setError("");
    try {
      const eth = (window as unknown as {
        ethereum?: { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> };
      }).ethereum;
      if (!eth) throw new Error(
        "No browser wallet found. Open this page in a wallet browser or install a wallet extension, then try again.");
      const withTimeout = <T,>(p: Promise<T>, label: string) => Promise.race([
        p, new Promise<never>((_, reject) => window.setTimeout(
          () => reject(new Error(label)), 120_000))]);
      const accounts = await withTimeout(
        eth.request({ method: "eth_requestAccounts" }), "Wallet request timed out. Nothing was linked.") as string[];
      const wallet = String(accounts?.[0] ?? "").toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(wallet))
        throw new Error("Wallet did not return an address.");
      const challenge = await api.requestProWalletChallenge({ wallet });
      const signature = await withTimeout(eth.request({
        method: "personal_sign", params: [challenge.message, wallet],
      }), "Signature request timed out. Nothing was linked.") as string;
      setState(await api.linkProWallet({ wallet, signature }));
      setCheckedAt(Date.now());
      onWalletChange?.();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      setError(/reject|denied|cancel/i.test(msg)
        ? "Signature cancelled. Nothing was linked."
        : msg || "Linking failed. Try again.");
    } finally { setBusy(false); }
  };

  const [confirmUnlink, setConfirmUnlink] = useState(false);
  // Armed confirms expire (reaudit 15), as in SavedReports.
  useEffect(() => {
    if (!confirmUnlink) return;
    const t = window.setTimeout(() => setConfirmUnlink(false), 10_000);
    return () => window.clearTimeout(t);
  }, [confirmUnlink]);
  const unlink = async () => {
    setBusy(true); setError("");
    try { setState(await api.unlinkProWallet()); setConfirmUnlink(false); setCheckedAt(Date.now()); onWalletChange?.(); }
    catch { setError("Unlink failed. Try again."); }
    finally { setBusy(false); }
  };

  return (
    <div className="tp-checker">
      <h3>Link your wallet for Pro</h3>
      <p>
        Live now: prove you own the wallet holding your {unit} and bind
        it to your account, so Pro eligibility is yours and cannot be
        claimed with a pasted address. Signing is free, is not a
        transaction, and grants no spending approval. One wallet per
        account. {burnsOpen ? "Burns are open." : "Burns are not open."}
      </p>
      {!signedIn ? (
        <p role="status">Sign in first, then link your wallet here.</p>
      ) : state?.linked && state.wallet ? (
        <>
          <p role="status">
            Linked wallet {state.wallet.slice(0, 6)}…{state.wallet.slice(-4)}.{" "}
            {state.eligibility
              ? <>Balance {state.eligibility.balance} {unit} at Ink block{" "}
                  {state.eligibility.block}.{" "}
                  {state.eligibility.proEligible
                    ? "Meets the 25,000 Pro minimum."
                    : `Below Pro by ${state.eligibility.shortfallForPro} ${unit}.`}</>
              : state.eligibilityError ?? "Balance check unavailable."}
            {checkedAt && <> Checked {new Date(checkedAt).toLocaleTimeString()}.</>}
          </p>
          <div className="tp-checker-row">
            <button type="button" className="tp-btn"
              disabled={busy}
              onClick={() => confirmUnlink ? void unlink() : setConfirmUnlink(true)}>
              {busy ? "Working…" : confirmUnlink ? "Confirm unlink" : "Unlink wallet"}
            </button>
            {confirmUnlink && !busy && (
              <button type="button" className="tp-btn"
                onClick={() => setConfirmUnlink(false)}>Keep linked</button>
            )}
          </div>
        </>
      ) : state === null && error ? (
        <div className="tp-checker-row">
          <button type="button" className="tp-btn tp-btn-primary"
            onClick={() => { setError(""); setLoadSeq((n) => n + 1); }}>
            Retry
          </button>
        </div>
      ) : (
        <div className="tp-checker-row">
          <button type="button" className="tp-btn tp-btn-primary"
            disabled={busy || state === null} onClick={() => void link()}>
            {busy ? "Waiting for signature…" : state === null ? "Checking link…" : "Link wallet"}
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}


/** Pro workspace: three holder tools. Server decides state and
 *  reauthorizes every edit; this panel only renders returned state.
 *  Stored records stay readable/deletable after downgrade. */
function ProWorkspacePanel({ unit, burnsOpen = false, reloadKey = 0 }: {
  unit: string; burnsOpen?: boolean; reloadKey?: number;
}) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  // Load generation (reaudit 12): a slow load that started before
  // a mutation must not land afterwards and overwrite the
  // mutation result with pre-edit workspace state.
  const loadSeq = useRef(0);
  const [presetName, setPresetName] = useState("");
  const [signal, setSignal] = useState("warnings");
  // String state for numeric inputs, mirroring PrefsForm
  // (reaudit 13): Number("") snapped a cleared field to 0, which
  // silently saved a preset or alert with a disabled-looking
  // threshold. Clearing now blocks the save with an inline error.
  const [minRisk, setMinRisk] = useState("60");
  const [alertName, setAlertName] = useState("");
  const [alertContract, setAlertContract] = useState("");
  const [dropPct, setDropPct] = useState("25");
  const [scoreAtLeast, setScoreAtLeast] = useState("60");
  const [listName, setListName] = useState("");
  const [member, setMember] = useState<Record<string, string>>({});
  const memberRef = useRef(member);
  memberRef.current = member;
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  useEffect(() => {
    if (confirmDelete === null) return;
    const t = window.setTimeout(() => setConfirmDelete(null), 10_000);
    return () => window.clearTimeout(t);
  }, [confirmDelete]);
  const [presetError, setPresetError] = useState("");
  const [alertError, setAlertError] = useState("");
  const signedIn = useSignedIn();
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const parseBounded = (text: string, min: number, max: number) => {
    // Digits only (reaudit 14): reject exponent/hex forms Number()
    // would otherwise accept as a threshold.
    const n = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
    return text.trim() !== "" && Number.isInteger(n) && n >= min && n <= max
      ? n : null;
  };
  const load = async (silent = false) => {
    const seq = ++loadSeq.current;
    if (!silent) setLoading(true);
    try {
      const next = await api.getProWorkspace();
      if (seq !== loadSeq.current) return; // superseded by a mutation or newer load
      setData(next); setError(""); setCheckedAt(Date.now());
    } catch (e) {
      if (seq !== loadSeq.current) return;
      // Background refresh failure keeps last known state and its
      // checked-at time; only a load with nothing to show errors.
      if (!silent || !dataRef.current)
        setError(e instanceof Error ? e.message : "Pro workspace unavailable.");
    } finally {
      if (!silent && seq === loadSeq.current) setLoading(false);
    }
  };
  // Reload after wallet link/unlink too (reaudit 9): the panel
  // otherwise kept pre-link state until a page reload.
  useEffect(() => {
    if (signedIn) void load();
    else { loadSeq.current++; setData(null); setError(""); setLoading(false); setCheckedAt(null); }
  }, [signedIn, reloadKey]);
  // Pro status and balance refresh (reaudit 14): focus and a 60s
  // tick while visible, never while a save or load is in flight,
  // so a refresh can never overwrite a mutation result.
  useEffect(() => {
    if (!signedIn || busy || loading) return;
    const refresh = () => { if (!document.hidden) void load(true); };
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
    // load is re-created each render; busy/loading gate registration.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, busy, loading, reloadKey]);
  const mutate = async (op: Record<string, unknown>) => {
    if (busy || loading) return;
    // Invalidate any in-flight load before editing.
    loadSeq.current++;
    // Snapshot create inputs at save start (reaudit 13): success
    // clears an input only when it still holds what was saved, so
    // text typed during the save is never wiped.
    const presetNameAtSave = presetName;
    const alertNameAtSave = alertName;
    const alertContractAtSave = alertContract;
    const listNameAtSave = listName;
    const memberAtSave = typeof op.id === "string"
      ? member[op.id] ?? "" : "";
    setBusy(true);
    try {
      const r = await api.mutateProWorkspace({ op });
      setData((d: any) => ({ ...d, workspace: r.workspace })); setError("");
      // Clear create inputs so a second click cannot duplicate,
      // unless the user already typed the next entry into them.
      if (op.kind === "preset.create")
        setPresetName((prev) => prev === presetNameAtSave ? "" : prev);
      if (op.kind === "alert.create") {
        setAlertName((prev) => prev === alertNameAtSave ? "" : prev);
        setAlertContract((prev) => prev === alertContractAtSave ? "" : prev);
      }
      if (op.kind === "list.create")
        setListName((prev) => prev === listNameAtSave ? "" : prev);
      if (op.kind === "list.add" && typeof op.id === "string"
          && (memberRef.current[op.id] ?? "") === memberAtSave)
        setMember((m) => ({ ...m, [op.id as string]: "" }));
    } catch (e) { setError(e instanceof Error ? e.message : "Save failed."); }
    finally { setBusy(false); }
  };
  const rename = (kind: string, id: string, current: string) => {
    const name = window.prompt("New name", current)?.trim();
    if (!name) return;
    // Prompt has no maxLength (reaudit 15): enforce the same
    // 48-character cap as the create inputs instead of sending a
    // name the server must reject.
    if (name.length > 48) {
      setError("Names are limited to 48 characters.");
      return;
    }
    void mutate({ kind: `${kind}.rename`, id, name });
  };
  const restore = (preset: any) => {
    if (busy || loading) return;
    try { sessionStorage.setItem("inksentinel-radar-preset",
      JSON.stringify({ signal: preset.signal, minRisk: preset.minRisk })); } catch { /* ignore */ }
    window.location.hash = "#radar";
  };
  const status = data?.status;
  const ws = data?.workspace ?? { presets: [], alerts: [], lists: [], events: [] };
  const active = status?.state === "active";
  return (
    <div className="tp-checker" id="token-pro">
      <h3>InkSentinel Pro workspace</h3>
      <p>
        Hold 25,000 {unit} in one linked wallet. Your tokens stay in
        your wallet. Saved Radar presets, compound alerts (in-app,
        hourly) and extra watchlists. {burnsOpen
          ? "Advanced Mode burns are open."
          : "Advanced Mode burns are not open."}
      </p>
      {!signedIn ? <p role="status">Sign in and link your wallet to use Pro.</p>
      : !data && !error ? <p role="status">Checking Pro access…</p>
      : !data && error ? (
        <p role="alert">
          {error}{" "}
          <button type="button" className="tp-btn" onClick={() => void load()}>
            Retry
          </button>
        </p>
      )
      : (
        <>
          <p role="status">
            {status?.state === "active" && (status.eligibility ? <>Pro active. Balance {status.eligibility.balance} {unit} at Ink block {status.eligibility.block}.</> : "Pro active. Balance check unavailable right now.")}
            {status?.state === "below" && <>Below Pro{status.eligibility ? <> by {status.eligibility.shortfallForPro} {unit}</> : ""}. Your saved records stay readable and deletable.</>}
            {status?.state === "link" && "Link your wallet above to activate Pro."}
            {status?.state === "paused" && "Pro is paused. Free tools are unaffected; saved records stay readable and deletable."}
            {status?.state === "unavailable" && "Pro check unavailable right now. Nothing was changed."}
            {status?.state === "guest" && "Sign in to use Pro."}
            {checkedAt && <> Checked {new Date(checkedAt).toLocaleTimeString()}.</>}
          </p>
          <h4>Saved Radar presets</h4>
          <ul>{ws.presets.map((p: any) => (
            <li key={p.id}>{p.name} · {p.signal} · risk ≥ {p.minRisk}{" "}
              <button type="button" className="tp-btn" disabled={busy || loading} onClick={() => restore(p)}>Restore</button>{" "}
              {active && <button type="button" className="tp-btn" disabled={busy || loading} onClick={() => rename("preset", p.id, p.name)}>Rename</button>}{" "}
              <button type="button" className="tp-btn" disabled={busy || loading} onClick={() => {
                const key = "preset:" + p.id;
                if (confirmDelete !== key) { setConfirmDelete(key); return; }
                setConfirmDelete(null); void mutate({ kind: "preset.delete", id: p.id });
              }}>{confirmDelete === "preset:" + p.id ? "Confirm delete" : "Delete"}</button>
            </li>))}</ul>
          {active && <div className="tp-checker-row">
            <input aria-label="Preset name" placeholder="Preset name" value={presetName} maxLength={48} onChange={(e) => setPresetName(e.target.value)} />
            <select aria-label="Signal" value={signal} onChange={(e) => setSignal(e.target.value)}>
              {["all", "launches", "warnings", "critical", "reduced"].map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            <input aria-label="Minimum risk" type="number" inputMode="numeric" maxLength={3} min={0} max={100} value={minRisk}
              aria-invalid={presetError !== ""}
              onChange={(e) => { setMinRisk(e.target.value); setPresetError(""); }} />
            <button type="button" className="tp-btn tp-btn-primary" disabled={busy || loading}
              onClick={() => {
                const value = parseBounded(minRisk, 0, 100);
                if (value === null) {
                  setPresetError("Minimum risk must be a whole number from 0 to 100.");
                  return;
                }
                setPresetError("");
                void mutate({ kind: "preset.create", name: presetName, signal, minRisk: value });
              }}>Save preset</button>
            {presetError && <p role="alert">{presetError}</p>}
          </div>}
          <h4>Compound alerts · In-app · hourly</h4>
          <ul>{ws.alerts.map((a: any) => (
            <li key={a.id}>{a.name} · {a.contract.slice(0, 6)}…{a.contract.slice(-4)} · liquidity drop ≥ {a.dropPct}% AND risk ≥ {a.scoreAtLeast}{" "}
              <button type="button" className="tp-btn" disabled={busy || loading} onClick={() => {
                const key = "alert:" + a.id;
                if (confirmDelete !== key) { setConfirmDelete(key); return; }
                setConfirmDelete(null); void mutate({ kind: "alert.delete", id: a.id });
              }}>{confirmDelete === "alert:" + a.id ? "Confirm delete" : "Delete"}</button>
            </li>))}</ul>
          {ws.events.length > 0 && <ul>{ws.events.map((e: any) => (
            <li key={e.key}>{new Date(e.atMs).toLocaleString()} · {e.evidence}</li>))}</ul>}
          {active && <div className="tp-checker-row">
            <input aria-label="Alert name" placeholder="Alert name" value={alertName} maxLength={48} onChange={(e) => setAlertName(e.target.value)} />
            <input aria-label="Contract" placeholder="0x contract" value={alertContract} maxLength={42} spellCheck={false} autoComplete="off" onChange={(e) => setAlertContract(e.target.value)} />
            <input aria-label="Liquidity drop percent" type="number" inputMode="numeric" maxLength={3} min={1} max={100} value={dropPct}
              aria-invalid={alertError !== ""}
              onChange={(e) => { setDropPct(e.target.value); setAlertError(""); }} />
            <input aria-label="Risk floor" type="number" inputMode="numeric" maxLength={3} min={0} max={100} value={scoreAtLeast}
              aria-invalid={alertError !== ""}
              onChange={(e) => { setScoreAtLeast(e.target.value); setAlertError(""); }} />
            <button type="button" className="tp-btn tp-btn-primary" disabled={busy || loading}
              onClick={() => {
                const drop = parseBounded(dropPct, 1, 100);
                if (drop === null) {
                  setAlertError("Liquidity drop must be a whole number from 1 to 100 percent.");
                  return;
                }
                const floor = parseBounded(scoreAtLeast, 0, 100);
                if (floor === null) {
                  setAlertError("Risk floor must be a whole number from 0 to 100.");
                  return;
                }
                setAlertError("");
                void mutate({ kind: "alert.create", name: alertName, contract: alertContract, dropPct: drop, scoreAtLeast: floor });
              }}>Save alert</button>
            {alertError && <p role="alert">{alertError}</p>}
          </div>}
          <h4>Extra watchlists</h4>
          <ul>{ws.lists.map((l: any) => (
            <li key={l.id}>{l.name} · {l.members.length} token{l.members.length === 1 ? "" : "s"}{" "}
              {active && <button type="button" className="tp-btn" disabled={busy || loading} onClick={() => rename("list", l.id, l.name)}>Rename</button>}{" "}
              <button type="button" className="tp-btn" disabled={busy || loading} onClick={() => {
                const key = "list:" + l.id;
                if (confirmDelete !== key) { setConfirmDelete(key); return; }
                setConfirmDelete(null); void mutate({ kind: "list.delete", id: l.id });
              }}>{confirmDelete === "list:" + l.id ? "Confirm delete" : "Delete"}</button>
              <ul>{l.members.map((m: string) => (
                <li key={m}>{m.slice(0, 6)}…{m.slice(-4)}{" "}
                  <button type="button" className="tp-btn" disabled={busy || loading} onClick={() => void mutate({ kind: "list.remove", id: l.id, contract: m })}>Remove</button>
                </li>))}</ul>
              {active && <span className="tp-checker-row">
                <input aria-label={`Add contract to ${l.name}`} placeholder="0x contract" maxLength={42} spellCheck={false} autoComplete="off"
                  value={member[l.id] ?? ""} onChange={(e) => setMember({ ...member, [l.id]: e.target.value })} />
                <button type="button" className="tp-btn" disabled={busy || loading}
                  onClick={() => void mutate({ kind: "list.add", id: l.id, contract: member[l.id] ?? "" })}>Add</button>
              </span>}
            </li>))}</ul>
          {active && <div className="tp-checker-row">
            <input aria-label="Watchlist name" placeholder="Watchlist name" value={listName} maxLength={48} onChange={(e) => setListName(e.target.value)} />
            <button type="button" className="tp-btn tp-btn-primary" disabled={busy || loading}
              onClick={() => void mutate({ kind: "list.create", name: listName })}>Create list</button>
          </div>}
        </>
      )}
      {error && data && <p role="alert">{error}</p>}
    </div>
  );
}

export function TokenTransparency() {
  // Same backend config as hero/footer: one versioned fee disclosure.
  const { config, serverNow, status } = useLaunchSync();
  const display = deriveLaunchDisplay(config, serverNow);
  if (status === "loading" || display.state === "unavailable") {
    return (
      <section aria-label="Transparency commitments" className="tp-transparency" id="token-transparency" tabIndex={-1}>
        <h2>Transparency</h2>
        <p role="status">
          {status === "loading" ? "Checking token status."
            : "Token status is temporarily unavailable. The verified fee disclosure returns here when status does."}
        </p>
      </section>
    );
  }
  const d = config.feeDisclosure;
  const commitments = [
    `${formatBps(d.teamAllocationBps)} ${d.status === "verified" ? "verified" : "planned"} team allocation`,
    "Zero developer pre-buy",
    "Published scoring methodology",
    "No paid risk scores",
    "No mandatory staking",
    "No automatic token spending",
    `${formatBps(d.hookTax.buyBps)} ${d.status === "verified" ? "verified" : "planned"} hook tax${d.status === "verified" ? ", checked against the live launch" : ", disclosed before launch"}`,
    "Independent creator fee disclosure",
    `No additional hook tax (${formatBps(d.hookTax.buyBps)} buys, ${formatBps(d.hookTax.sellBps)} sells); Hookit's ${formatBps(d.baseFee.bps)} base fee applies separately`,
    "No hook-tax recipients or split: not applicable at a zero rate",
    "No second fee collection by InkSentinel",
  ];
  return (
    <section aria-label="Transparency commitments" className="tp-transparency" id="token-transparency" tabIndex={-1}>
      <h2>Transparency</h2>
      <ul>
        {commitments.map((c) => (
          <li key={c}><Check aria-hidden size={15} /> {c}</li>
        ))}
      </ul>
      <h3>Fee disclosure</h3>
      {feeDisclosureLines(d).map((line) => <p key={line}>{line}</p>)}
      <p>
        Holding or burning tokens never influences a project's risk score,
        position, warning or evidence. {tokenDisplayName(config)}, InkSentinel's own token,
        is scored under the same published rules with affiliation disclosed,
        using its observed fees like any other launch. Liquidity sits in
        the Hookit pool; any separate liquidity-ownership disclosure will
        be published here when verified. No distribution percentages,
        valuations, holder counts or burned figures are shown until they
        are verified.
      </p>
    </section>
  );
}
