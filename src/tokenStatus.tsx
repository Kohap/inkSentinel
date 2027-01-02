// InkSentinel token status UI: one backend launch record drives
// every placement (header, bottom sheet, footer). Copy CA, Buy and
// Scan enable only from the verified gates on that record; editing
// copy here can never turn an action on. While the record is still
// loading, placements say so neutrally instead of flashing the
// pending/unavailable state. Core scanning never depends on this file.

import { useEffect, useId, useRef, useState } from "react";
import { Coins, Copy, ExternalLink, X } from "lucide-react";

import {
  allocationCopy, deriveLaunchDisplay,
  feeDisclosureSummary, launchDateLabel, launchStatusCopy,
  tokenDisplayLabel, tokenDisplayName, tokenUnit,
  type LaunchConfig, type LaunchDisplay,
} from "../shared/tokenLaunch";
import { useLaunchSync } from "./launchSync";
import { acquireModal, isTopModal } from "./modalStack";
import "./tokenStatus.css";

/** Clipboard with a hard timeout: a hung writeText must not leave
 *  copy state pending forever (2026-12-30 reaudit). */
async function copyText(text: string): Promise<boolean> {
  try {
    await Promise.race([
      navigator.clipboard.writeText(text),
      new Promise((_, reject) =>
        window.setTimeout(() => reject(new Error("clipboard timeout")), 5_000)),
    ]);
    return true;
  } catch { return false; }
}

/** Buy link target must be an https Hookit URL: config is
 *  server-controlled, but a bad record must never put a
 *  javascript: or lookalike URL behind Buy (reaudit 5). */
export function safeListingUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:"
      && (u.hostname === "hookit.fun" || u.hostname === "www.hookit.fun")
      && !u.username && !u.password ? u.toString() : null;
  } catch { return null; }
}

export const TOKEN_PENDING_COPY =
  "Contract verification pending. Check back here for the official address.";

/** Independent gate actions: Copy, Buy and Scan open separately.
 *  Scan appears only when the indexed flag is set; before that a
 *  published identity shows the awaiting-indexing state instead. */
export function GateActions({ variant, describedBy, config, display, copyState, onCopy, onNavigate }: {
  variant: "sheet" | "footer"; describedBy?: string;
  config: LaunchConfig; display: LaunchDisplay;
  copyState: "idle" | "copied" | "failed"; onCopy: () => void;
  /** Sheet only: close before the Scan link navigates, so the
   *  launch detail never opens underneath the sheet (reaudit 13),
   *  including when the hash is already the scan target. */
  onNavigate?: () => void;
}) {
  const g = display.gates;
  return (
    <div className={`tk-actions tk-actions-${variant}`}>
      {g.copy && config.contract ? (
        <button type="button" className="tk-btn tk-btn-copy tk-btn-live" onClick={onCopy}>
          <Copy aria-hidden size={16} /> {copyState === "copied" ? "Copied" : "Copy CA"}
        </button>
      ) : (
        <button type="button" className="tk-btn tk-btn-copy" disabled
          aria-describedby={describedBy}
          title="Available only after the official contract is verified here">
          <Copy aria-hidden size={16} /> Copy CA
        </button>
      )}
      {g.buy && safeListingUrl(config.listingUrl) ? (
        <a className="tk-btn tk-btn-buy tk-btn-live"
          href={safeListingUrl(config.listingUrl)!}
          target="_blank" rel="noopener noreferrer">
          Buy on Hookit
        </a>
      ) : (
        <button type="button" className="tk-btn tk-btn-buy" disabled
          aria-describedby={describedBy}
          title="Available only after the official Hookit listing is verified here">
          Buy on Hookit
        </button>
      )}
      {g.scan && config.contract && (
        <a className="tk-btn tk-btn-scan" onClick={onNavigate}
          href={`#scanner?token=${config.contract.toLowerCase()}`}>
          Scan {config.identity?.name ?? "token"}
        </a>
      )}
      {display.awaitingIndexing && (
        <p className="tk-pending" role="status">
          Awaiting first scanner snapshot.
        </p>
      )}
    </div>
  );
}

export type TokenSection = "token-utility" | "tokenomics";

export function TokenUtilityCopy({ config, display }: {
  config: LaunchConfig; display: LaunchDisplay;
}) {
  const proTag = display.gates.pro ? "Live"
    : display.state === "live" ? "Wallet linking live"
    : display.state === "paused" ? "Paused" : "Planned";
  const advTag = display.gates.burns || display.gates.monthlyFallback
    ? "Active" : display.state === "live" ? "Burns not open yet"
    : display.state === "paused" ? "Paused" : "Planned";
  return (
    <div className="tk-utility">
      <section aria-label="InkSentinel Pro">
        <h3>InkSentinel Pro <span>{proTag}</span></h3>
        <p>
          {display.gates.pro ? "Minimum" : "Proposed initial minimum"}: hold{" "}
          {config.planned.proHold} {tokenUnit(config)} in one linked wallet
          (exactly {config.planned.proHold} {tokenUnit(config)}{" "}
          {display.gates.pro ? "qualifies" : "would qualify"}).{" "}
          {display.gates.pro
            ? "Pro is live: saved Radar presets, compound alerts and extra watchlists. Your tokens stay in your wallet: no lockup, spending approval or transfer, and never spent to unlock Pro."
            : "A future verified holding may unlock extra workspace tools such as extra lists, rules and saved radar filters. Your tokens would stay in your wallet: no lockup, spending approval or transfer. This amount is a proposal, not approved or active."}{" "}
          Existing free features stay free.
        </p>
      </section>
      <section aria-label="InkSentinel Advanced Mode">
        <h3>InkSentinel Advanced Mode <span>{advTag}</span></h3>
        <p>
          {display.gates.burns ? "Voluntary" : "Proposed: a voluntary"}{" "}
          {config.planned.burnPerReport} {tokenUnit(config)} burn for one
          nontransferable, nonexpiring report credit. At launch terms that would need at
          least {config.planned.firstReportMinimum} {tokenUnit(config)} before a first
          burn so {config.planned.proHold} {tokenUnit(config)} remain. A burn buys one report credit, not 30 days of Pro. Earned
          credits would stay usable below the Pro minimum, reopening a
          saved report would be free, and a burn provides no operating
          revenue. If a reviewed burn path is unavailable, a fallback of
          one included Advanced Mode report per eligible account and wallet
          per rolling 30 days is proposed instead, with no charge or burn
          and no rollover. The two offers would never run at the same time.{" "}
          {display.gates.burns
            ? "The burn path is active; the monthly fallback is not."
            : display.gates.monthlyFallback
              ? "The monthly fallback is active; no burn path is available."
              : display.state === "live"
                ? "Burns are not open yet and no fallback path is available."
                : "No amount is approved and no burn or fallback path is available."}{" "}
          Adaptive pricing reviews may only reduce the Pro minimum and
          burn amount, with owner approval and seven days of public notice.
        </p>
      </section>
      <p className="tk-note">
        Holding or paying never changes any score, position, warning
        or evidence. {tokenDisplayName(config)} is scored under the same published
        rules, with affiliation disclosed.
        {display.gates.pro || display.gates.burns || display.gates.monthlyFallback
          ? " Only the utility gates marked active above are open."
          : display.state === "live"
            ? " The token is live; burns and the monthly fallback are not open."
            : " Token utility stays off while fee verification is pending."}{" "}
        {config.feeDisclosure.status === "verified"
          ? "No additional hook tax is charged"
          : "No additional hook tax is planned"}; the Hookit base fee applies
        to swaps only, never to holdings, scans or report burns.
      </p>
    </div>
  );
}

function TokenSheet({ onClose, onSeeUtility }: {
  onClose: () => void;
  onSeeUtility: (section: TokenSection) => void;
}) {
  const { config, serverNow, status } = useLaunchSync();
  const loading = status === "loading";
  const display = deriveLaunchDisplay(config, serverNow);
  const noteId = useId();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const copyCa = async () => {
    if (!display.gates.copy || !config.contract) return;
    setCopyState(await copyText(config.contract) ? "copied" : "failed");
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState("idle"), 4000);
  };
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Accessible bottom sheet: focus moves in, Tab stays inside, Escape
  // and backdrop close, focus returns to the Token button, and the
  // page behind cannot scroll while it is open.
  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    const releaseModal = acquireModal("token-sheet");
    const key = (e: KeyboardEvent) => {
      if (!isTopModal("token-sheet")) return;
      if (e.key === "Escape") { onCloseRef.current(); return; }
      if (e.key !== "Tab" || !panelRef.current) return;
      const focusable = panelRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable.length) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (!panelRef.current.contains(document.activeElement)) {
        e.preventDefault(); (e.shiftKey ? last : first).focus(); return;
      }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      releaseModal();
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);

  return (
    <div className="tk-backdrop" onClick={onClose}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="tk-sheet"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="tk-sheet-head">
          <div>
            <p className="tk-eyebrow">{tokenDisplayLabel(config)} · Ink</p>
            <h2 id={titleId}>{tokenDisplayLabel(config)}</h2>
          </div>
          <button ref={closeRef} type="button" className="tk-close"
            aria-label="Close token status" onClick={onClose}>
            <X aria-hidden size={20} />
          </button>
        </div>
        <p role="status" className="tk-status">
          {loading ? "Checking token status." : launchStatusCopy(config, display)}
        </p>
        {!loading && display.parts && config.launchAtUtcMs && (
          <p className="tk-pending">
            <span aria-hidden="true">
              {display.parts.days}d {display.parts.hours}h {display.parts.minutes}m{" "}
              {display.parts.seconds}s ·{" "}
            </span>
            {launchDateLabel(config.launchAtUtcMs)}
          </p>
        )}
        <dl className="tk-facts">
          <div><dt>Network</dt><dd>Ink · 57073</dd></div>
          <div><dt>Contract</dt><dd className="tk-contract">
            {loading ? "Checking token status."
              : (display.gates.copy || display.gates.scan || display.awaitingIndexing) && config.contract
                ? config.contract
                : display.state === "unavailable" ? "Status unavailable" : "Not published yet"}
          </dd></div>
          <div><dt>Team allocation</dt><dd>{loading ? "Checking token status." : display.state === "unavailable" ? "Status unavailable" : allocationCopy(config)}</dd></div>
          <div><dt>Fees</dt><dd>{loading ? "Checking token status." : display.state === "unavailable" ? "Status unavailable" : feeDisclosureSummary(config.feeDisclosure)}</dd></div>
        </dl>
        {!loading && !display.gates.copy && !display.awaitingIndexing &&
          ["pending", "scheduled", "verifying", "delayed"].includes(display.state) &&
          <p className="tk-pending">{TOKEN_PENDING_COPY}</p>}
        <GateActions variant="sheet" describedBy={noteId} config={config}
          display={display} copyState={copyState} onCopy={copyCa}
          onNavigate={onClose} />
        <p className="tk-note" id={noteId}>
          {loading
            ? "Checking token status."
            : display.state === "unavailable"
              ? "Token status is temporarily unavailable. Ignore any contract address in replies or DMs."
              : display.gates.copy
                ? "Verify the full contract above before acting. Ignore any contract address in replies or DMs."
                : "Copy CA and Buy on Hookit stay disabled until the exact contract, listing and fee terms are verified and approved here. Anyone selling a token claiming to be ours today is not us. Ignore any contract address in replies or DMs."}
        </p>
        {copyState === "failed" && (
          <p className="tk-note" role="status">
            Copy failed. Select the contract above and copy it manually.
          </p>
        )}
        {!loading && display.state !== "unavailable" &&
          <TokenUtilityCopy config={config} display={display} />}
        <button type="button" className="tk-see" onClick={() => onSeeUtility("token-utility")}>
          See utility
        </button>
      </div>
    </div>
  );
}

/** Header control. Stays visible outside the mobile menu; in the
 *  pending state it shows status only, never a contract or price. */
export function TokenHeaderControl({ onSeeUtility }: {
  onSeeUtility: (section: TokenSection) => void;
}) {
  const { config, serverNow, status } = useLaunchSync();
  const display = deriveLaunchDisplay(config, serverNow);
  const [open, setOpen] = useState(false);
  // Navigation closes the sheet (reaudit 13): the Scan link and
  // any other hash change must not leave it over the new route.
  useEffect(() => {
    const onHashChange = () => setOpen(false);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  return (
    <span className="tk-header" role="group" aria-label={`${tokenDisplayLabel(config)} on Ink`}>
      <button
        type="button"
        className="tk-token-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Coins aria-hidden size={16} />
        <span className="tk-token-label">Token</span>
        <span className="tk-dot" aria-hidden
          data-live={display.state === "live" && display.gates.copy ? "true" : undefined} />
        <span className="tk-sr">{status === "loading" ? "checking token status" : `status ${display.state}${display.gates.copy ? "" : ", no official contract published"}`}</span>
      </button>
      {open && (
        <TokenSheet
          onClose={() => setOpen(false)}
          onSeeUtility={(section) => { setOpen(false); onSeeUtility(section); }}
        />
      )}
    </span>
  );
}

/** Compact footer token section: same backend config as header and
 *  token page. Pending shows status only; verified live replaces the
 *  countdown with full CA, Copy CA, Buy on Hookit and explorer link. */
export function TokenFooterGroup({ onSeeUtility }: {
  onSeeUtility: (section: TokenSection) => void;
}) {
  const { config, serverNow, status } = useLaunchSync();
  const display = deriveLaunchDisplay(config, serverNow);
  const loading = status === "loading";
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const noteId = useId();
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const copyCa = async () => {
    if (!display.gates.copy || !config.contract) return;
    setCopyState(await copyText(config.contract) ? "copied" : "failed");
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState("idle"), 4000);
  };
  return (
    <section className="tk-footer" aria-label={`${tokenDisplayLabel(config)} on Ink`}>
      <div className="tk-footer-main">
        <p className="tk-eyebrow">{tokenDisplayLabel(config)} · Ink</p>
        <p role="status" className="tk-status">
          {loading ? "Checking token status." : launchStatusCopy(config, display)}
        </p>
        {!loading && display.parts && config.launchAtUtcMs && (
          <p className="tk-pending">
            <span aria-hidden="true">
              {display.parts.days}d {display.parts.hours}h {display.parts.minutes}m{" "}
              {display.parts.seconds}s ·{" "}
            </span>
            {launchDateLabel(config.launchAtUtcMs)}
          </p>
        )}
        {!loading && !display.gates.copy && !display.awaitingIndexing &&
          ["pending", "scheduled", "verifying", "delayed"].includes(display.state) &&
          <p className="tk-pending">{TOKEN_PENDING_COPY}</p>}
        <dl className="tk-facts tk-facts-footer">
          <div><dt>Network</dt><dd>Ink · 57073</dd></div>
          <div>
            <dt>Contract</dt>
            <dd className="tk-contract">
              {loading ? "Checking token status."
                : (display.gates.copy || display.gates.scan || display.awaitingIndexing) && config.contract
                  ? config.contract
                  : display.state === "unavailable"
                    ? "Status unavailable."
                    : "Not published yet. No contract address exists to copy."}
            </dd>
          </div>
          <div><dt>Allocation</dt><dd>{loading ? "Checking token status." : display.state === "unavailable" ? "Status unavailable" : <>{allocationCopy(config)}.{display.state === "live" ? " Liquidity sits in the Hookit pool." : " Liquidity ownership will be disclosed separately before launch."}</>}</dd></div>
          <div><dt>Fees</dt><dd>{loading ? "Checking token status." : display.state === "unavailable" ? "Status unavailable" : feeDisclosureSummary(config.feeDisclosure)}</dd></div>
        </dl>
        <p className="tk-footer-links">
          <button type="button" className="tk-see tk-see-footer"
            onClick={() => onSeeUtility("token-utility")}>
            Token utility
          </button>
          <button type="button" className="tk-see tk-see-footer"
            onClick={() => onSeeUtility("tokenomics")}>
            Tokenomics
          </button>
          <a href={(display.gates.copy || display.gates.scan) && config.contract
              ? `https://explorer.inkonchain.com/address/${config.contract}`
              : "https://explorer.inkonchain.com/"}
            target="_blank" rel="noopener noreferrer">
            {display.gates.copy || display.gates.scan ? "View on Ink Explorer" : "Ink explorer"}{" "}
            <ExternalLink aria-hidden size={13} />
          </a>
        </p>
      </div>
      <div className="tk-footer-side">
        <GateActions variant="footer" describedBy={noteId} config={config}
          display={display} copyState={copyState} onCopy={copyCa} />
        <p className="tk-note" id={noteId}>
          {loading
            ? "Checking token status."
            : display.state === "unavailable"
              ? "Token status is temporarily unavailable. Ignore any contract address in replies or DMs."
              : display.gates.copy
                ? "Verify the full contract above before acting. Ignore any contract address in replies or DMs. Holding or burning never changes any score."
                : "Disabled until the exact contract, Hookit listing and fee terms are verified and approved here. Ignore any contract address in replies or DMs."}
        </p>
        {copyState === "failed" && (
          <p className="tk-note" role="status">
            Copy failed. Select the contract and copy it manually.
          </p>
        )}
      </div>
    </section>
  );
}
