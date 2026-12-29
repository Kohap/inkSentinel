// InkSentinel token staging UI: pending status only.
//
// One launch record drives every placement (header, bottom sheet,
// footer). It starts pending with every switch off: no contract, no
// listing, no symbol and no amount exist here, so Copy CA and Buy on
// Hookit render disabled and nothing can be copied or opened. A future
// verified revision must replace this record through the server-side
// approval flow before any action enables; editing copy alone must
// never turn an action on. Core scanning never depends on this file.

import { useEffect, useId, useRef, useState } from "react";
import { Coins, Copy, ExternalLink, X } from "lucide-react";

import {
  PLANNED_FEE_DISCLOSURE, allocationCopy, deriveLaunchDisplay,
  feeDisclosureSummary, formatBps, launchDateLabel, launchStatusCopy,
  tokenDisplayLabel, tokenDisplayName, tokenUnit,
  type LaunchConfig, type LaunchDisplay,
} from "../shared/tokenLaunch";
import { useLaunchSync } from "./launchSync";
import "./tokenStatus.css";

export const TOKEN_LAUNCH = {
  state: "pending",
  chainId: 57073,
  contract: null,
  listingUrl: null,
  revision: 3,
  reportMode: "off",
  // Proposal only, separate from active terms. Nothing is approved.
  proposal: { supply: "1,000,000,000", proHold: "25,000", burn: "250" },
  // Fee verification pending: activation blocked.
  feeVerificationPending: true,
  indexed: false,
  switches: {
    publishIdentity: false,
    openListing: false,
    grantPro: false,
    acceptBurns: false,
    scheduleReviews: false,
    monthlyFallback: false,
  },
} as const;

/** Actions enable only from a verified, approved revision. */
export const tokenActionsEnabled =
  TOKEN_LAUNCH.state !== "pending" &&
  TOKEN_LAUNCH.contract !== null &&
  !TOKEN_LAUNCH.feeVerificationPending &&
  TOKEN_LAUNCH.switches.publishIdentity;

export const TOKEN_STATUS_COPY =
  "The planned utility token of InkSentinel. The scanner stays free. No official contract has been published. Ignore any contract address in replies or DMs.";
export const TOKEN_PENDING_COPY =
  "Contract verification pending. Check back here for the official address.";
// Derived from the one versioned fee disclosure, not hand-maintained copy.
// Renders: "0% team allocation planned · 1,000,000,000 initial supply
// planned · zero developer buy · 0% hook tax planned".
export const TOKEN_ALLOCATION_COPY =
  `${formatBps(PLANNED_FEE_DISCLOSURE.teamAllocationBps)} team allocation planned · ` +
  `1,000,000,000 initial supply planned · zero developer buy · ` +
  `${formatBps(PLANNED_FEE_DISCLOSURE.hookTax.buyBps)} hook tax planned`;

/** Independent gate actions: Copy, Buy and Scan open separately.
 *  Scan appears only when the indexed flag is set; before that a
 *  published identity shows the awaiting-indexing state instead. */
export function GateActions({ variant, describedBy, config, display, copyState, onCopy }: {
  variant: "sheet" | "footer"; describedBy?: string;
  config: LaunchConfig; display: LaunchDisplay;
  copyState: "idle" | "copied" | "failed"; onCopy: () => void;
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
      {g.buy && config.listingUrl ? (
        <a className="tk-btn tk-btn-buy tk-btn-live" href={config.listingUrl}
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
        <a className="tk-btn tk-btn-scan"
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
  const proTag = display.gates.pro ? "Active"
    : display.state === "paused" ? "Paused" : "Planned";
  const advTag = display.gates.burns || display.gates.monthlyFallback
    ? "Active" : display.state === "paused" ? "Paused" : "Planned";
  return (
    <div className="tk-utility">
      <section aria-label="InkSentinel Pro">
        <h3>InkSentinel Pro <span>{proTag}</span></h3>
        <p>
          {display.gates.pro ? "Minimum" : "Proposed initial minimum"}: hold{" "}
          {config.planned.proHold} {tokenUnit(config)} (exactly {config.planned.proHold} {tokenUnit(config)}{" "}
          would qualify). A {display.gates.pro ? "verified" : "future verified"}{" "}
          holding may unlock extra workspace
          tools such as extra lists, rules and saved radar filters. Your
          tokens would stay in your wallet:
          no lockup, spending approval or transfer, and never spent to unlock Pro. Existing free features
          stay free.{display.gates.pro ? "" : " This amount is a proposal, not approved or active."}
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
          and no rollover. The two offers would never run at the same time.
          {display.gates.burns
            ? "The burn path is active; the monthly fallback is not."
            : display.gates.monthlyFallback
              ? "The monthly fallback is active; no burn path is available."
              : "No amount is approved and no burn or fallback path is available."}
          Terms may only be reduced at a 30-day review, with owner approval
          and seven days of public notice.
        </p>
      </section>
      <p className="tk-note">
        Holding or paying would never change any score, position, warning
        or evidence. {tokenDisplayName(config)} would be scored under the same published
        rules, with affiliation disclosed.
        {display.gates.pro || display.gates.burns || display.gates.monthlyFallback
          ? " Only the utility gates marked active above are open."
          : display.state === "live"
            ? " The token is live; utility gates stay off until each is implemented, tested and approved."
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
  const { config, serverNow } = useLaunchSync();
  const display = deriveLaunchDisplay(config, serverNow);
  const noteId = useId();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copyCa = async () => {
    if (!display.gates.copy || !config.contract) return;
    try { await navigator.clipboard.writeText(config.contract); setCopyState("copied"); }
    catch { setCopyState("failed"); }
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
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { onCloseRef.current(); return; }
      if (e.key !== "Tab" || !panelRef.current) return;
      const focusable = panelRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable.length) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = prevOverflow;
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
          {launchStatusCopy(config, display)}
        </p>
        {display.parts && config.launchAtUtcMs && (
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
            {(display.gates.copy || display.gates.scan || display.awaitingIndexing) && config.contract
              ? config.contract
              : display.state === "unavailable" ? "Status unavailable" : "Not published yet"}
          </dd></div>
          <div><dt>Team allocation</dt><dd>{allocationCopy(config)}</dd></div>
          <div><dt>Fees</dt><dd>{feeDisclosureSummary(config.feeDisclosure)}</dd></div>
        </dl>
        {!display.gates.copy && !display.awaitingIndexing &&
          <p className="tk-pending">{TOKEN_PENDING_COPY}</p>}
        <GateActions variant="sheet" describedBy={noteId} config={config}
          display={display} copyState={copyState} onCopy={copyCa} />
        <p className="tk-note" id={noteId}>
          {display.gates.copy
            ? "Verify the full contract above before acting."
            : "Copy CA and Buy on Hookit stay disabled until the exact contract, listing and fee terms are verified and approved here. Anyone selling a token claiming to be ours today is not us. Ignore any contract address in replies or DMs."}
        </p>
        {copyState === "failed" && (
          <p className="tk-note" role="status">
            Copy failed. Select the contract above and copy it manually.
          </p>
        )}
        <TokenUtilityCopy config={config} display={display} />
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
  const { config, serverNow } = useLaunchSync();
  const display = deriveLaunchDisplay(config, serverNow);
  const [open, setOpen] = useState(false);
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
        <span className="tk-dot" aria-hidden />
        <span className="tk-sr">status {display.state}{display.gates.copy ? "" : ", no official contract published"}</span>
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
  const { config, serverNow } = useLaunchSync();
  const display = deriveLaunchDisplay(config, serverNow);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const noteId = useId();
  const copyCa = async () => {
    if (!display.gates.copy || !config.contract) return;
    try { await navigator.clipboard.writeText(config.contract); setCopyState("copied"); }
    catch { setCopyState("failed"); }
  };
  return (
    <section className="tk-footer" aria-label={`${tokenDisplayLabel(config)} on Ink`}>
      <div className="tk-footer-main">
        <p className="tk-eyebrow">{tokenDisplayLabel(config)} · Ink</p>
        <p role="status" className="tk-status">
          {launchStatusCopy(config, display)}
        </p>
        {display.parts && config.launchAtUtcMs && (
          <p className="tk-pending">
            <span aria-hidden="true">
              {display.parts.days}d {display.parts.hours}h {display.parts.minutes}m{" "}
              {display.parts.seconds}s ·{" "}
            </span>
            {launchDateLabel(config.launchAtUtcMs)}
          </p>
        )}
        {!display.gates.copy && !display.awaitingIndexing &&
          <p className="tk-pending">{TOKEN_PENDING_COPY}</p>}
        <dl className="tk-facts tk-facts-footer">
          <div><dt>Network</dt><dd>Ink · 57073</dd></div>
          <div>
            <dt>Contract</dt>
            <dd className="tk-contract">
              {(display.gates.copy || display.gates.scan || display.awaitingIndexing) && config.contract
                ? config.contract
                : display.state === "unavailable"
                  ? "Status unavailable."
                  : "Not published yet. No contract address exists to copy."}
            </dd>
          </div>
          <div><dt>Allocation</dt><dd>{allocationCopy(config)}.{display.state === "live" ? " Liquidity sits in the Hookit pool." : " Liquidity ownership will be disclosed separately before launch."}</dd></div>
          <div><dt>Fees</dt><dd>{feeDisclosureSummary(config.feeDisclosure)}</dd></div>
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
          {display.gates.copy
            ? "Verify the full contract above before acting. Holding or burning never changes any score."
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
