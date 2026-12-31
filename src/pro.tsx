// Sentinel Pro panel + private admin review panel.
//
// Props-driven panel: the host page owns all data fetching and
// passes the resolved state in as props; this file performs no
// network calls, holds no secrets, and never asks a wallet to sign
// or send anything. The live Pro workspace on the token page is the
// mounted surface; this panel remains for host-resolved states.
//
// Safe default: with no props the panel renders the checking state,
// never a claim that Pro is inactive. There is deliberately no
// token contract address, threshold, or ticker anywhere in this
// file; the host supplies display labels (minimumLabel /
// walletLabel) from the server record.

import { useEffect, useId, useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  Loader2,
  Lock,
  Pause,
  Wallet,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import "./pro.css";

export type SentinelProState =
  | "pending-launch"
  | "wallet-required"
  | "checking"
  | "eligible"
  | "below-minimum"
  | "unavailable"
  | "paused";

export interface SentinelProPanelProps {
  /** Resolved by the host from the server. Defaults to checking. */
  state?: SentinelProState;
  /** Host-supplied display label for the approved minimum, if any. */
  minimumLabel?: string;
  /** Host-supplied display label for the linked wallet, if any. */
  walletLabel?: string;
  /**
   * Optional benefit lines. Rendered only in the eligible state, so a
   * pending or paused panel can never promise benefits that are not live.
   */
  benefits?: readonly string[];
  /** Host opens its existing wallet sign-in / linking flow. */
  onConnectWallet?: () => void;
  /** Host re-runs the read-only eligibility check. */
  onRetry?: () => void;
}

interface StateCopy {
  badge: string;
  heading: string;
  icon: LucideIcon;
}

const STATE_COPY: Record<SentinelProState, StateCopy> = {
  "pending-launch": { badge: "Pro live", heading: "InkSentinel Pro is live", icon: Clock },
  "wallet-required": { badge: "Wallet required", heading: "Link a wallet to check eligibility", icon: Wallet },
  checking: { badge: "Checking", heading: "Checking eligibility", icon: Loader2 },
  eligible: { badge: "Eligible", heading: "You meet the minimum", icon: Check },
  "below-minimum": { badge: "Below minimum", heading: "Below the minimum", icon: AlertTriangle },
  unavailable: { badge: "Unavailable", heading: "Eligibility check unavailable", icon: WifiOff },
  paused: { badge: "Paused", heading: "Sentinel Pro is paused", icon: Pause },
};

function stateBody(
  state: SentinelProState,
  minimumLabel?: string,
  walletLabel?: string,
): string {
  const wallet = walletLabel ? ` (${walletLabel})` : "";
  const minimum = minimumLabel ? ` of ${minimumLabel}` : "";
  switch (state) {
    case "pending-launch":
      return (
        "The scanner is free. InkSentinel Pro is live for holders of " +
        (minimumLabel
          ? `${minimumLabel} in one linked wallet`
          : "the approved minimum in one linked wallet") +
        "; link your wallet on the token page to check eligibility. " +
        "Burns are not open. Verify the official contract on the " +
        "token page; ignore addresses in replies or DMs."
      );
    case "wallet-required":
      return (
        "Sentinel Pro checks the wallet linked to your account against " +
        "the approved minimum. Link a wallet to see where you stand. " +
        "Checking is read-only."
      );
    case "checking":
      return `Reading the linked wallet${wallet} balance. This can take a few seconds.`;
    case "eligible":
      return (
        `Your linked wallet${wallet} meets the current Sentinel Pro ` +
        `minimum${minimum}. Eligibility is rechecked over time, so it ` +
        "can change if the balance or the approved policy changes."
      );
    case "below-minimum":
      return (
        `Your linked wallet${wallet} is below the current Sentinel Pro ` +
        `minimum${minimum}. The scanner stays free either way, and ` +
        "nothing else about your account changes."
      );
    case "unavailable":
      return (
        "We could not verify eligibility right now. Nothing has changed " +
        "on your account, and the scanner stays free. Try again in a " +
        "little while."
      );
    case "paused":
      return (
        "Eligibility checks are temporarily paused, so no new Sentinel " +
        "Pro access is being granted. The scanner stays free, and " +
        "existing free features are unaffected."
      );
  }
}

export function SentinelProPanel({
  state = "checking",
  minimumLabel,
  walletLabel,
  benefits,
  onConnectWallet,
  onRetry,
}: SentinelProPanelProps) {
  const headingId = useId();
  const copy = STATE_COPY[state];
  const Icon = copy.icon;
  const showBenefits = state === "eligible" && benefits && benefits.length > 0;

  return (
    <section
      className="pro-panel"
      data-state={state}
      aria-labelledby={headingId}
      aria-busy={state === "checking" || undefined}
    >
      <p className="pro-badge">
        <Icon
          className={state === "checking" ? "pro-icon pro-icon-spin" : "pro-icon"}
          aria-hidden
        />
        <span>{copy.badge}</span>
      </p>
      <h2 id={headingId} className="pro-heading">
        {copy.heading}
      </h2>
      {/* One polite live region for every state, so a host-driven state
          change is announced without moving focus. */}
      <p className="pro-body" role="status" aria-live="polite">
        {stateBody(state, minimumLabel, walletLabel)}
      </p>

      {showBenefits && (
        <ul className="pro-benefits">
          {benefits.map((benefit, index) => (
            <li key={`${benefit}-${index}`}>
              <Check className="pro-icon" aria-hidden />
              <span>{benefit}</span>
            </li>
          ))}
        </ul>
      )}

      {(state === "wallet-required" && onConnectWallet) ||
      ((state === "eligible" || state === "below-minimum" || state === "unavailable") &&
        onRetry) ? (
        <div className="pro-actions">
          {state === "wallet-required" && onConnectWallet && (
            <button type="button" className="pro-button pro-button-primary" onClick={onConnectWallet}>
              Connect wallet
            </button>
          )}
          {(state === "eligible" || state === "below-minimum") && onRetry && (
            <button type="button" className="pro-button" onClick={onRetry}>
              Check again
            </button>
          )}
          {state === "unavailable" && onRetry && (
            <button type="button" className="pro-button pro-button-primary" onClick={onRetry}>
              Try again
            </button>
          )}
        </div>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------- admin review */

// Private, props-driven review panel. The host must mount this only
// behind its admin gate and must re-authorize every callback on the
// server; `isAdmin` here is display state, not a security boundary.
// Inputs are public facts only (deployment transaction, contract
// address, threshold). No secret is ever collected, and approving or
// pausing records a server-side decision; nothing is sent from a wallet.

export interface ProAdminReviewDraft {
  deploymentTx: string;
  contractAddress: string;
  threshold: string;
}

export interface ProAdminReviewPanelProps {
  isAdmin: boolean;
  /** Server-built descriptor for the reviewed draft, shown verbatim. */
  descriptor?: string | null;
  /** Host is persisting a review / approval / pause. */
  busy?: boolean;
  /** Server already recorded the one approval for this descriptor. */
  approved?: boolean;
  /** Server-side pause is currently in effect. */
  paused?: boolean;
  /** Host status line, announced politely when it changes. */
  statusMessage?: string;
  onReview?: (draft: ProAdminReviewDraft) => void;
  /** Called at most once per descriptor from this panel. */
  onApproveOnce?: (descriptor: string) => void;
  onPause?: () => void;
}

const TX_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const THRESHOLD_PATTERN = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

function draftErrors(draft: ProAdminReviewDraft): Partial<Record<keyof ProAdminReviewDraft, string>> {
  const errors: Partial<Record<keyof ProAdminReviewDraft, string>> = {};
  if (!TX_PATTERN.test(draft.deploymentTx.trim())) {
    errors.deploymentTx = "Enter the deployment transaction hash: 0x followed by 64 hex characters.";
  }
  if (!ADDRESS_PATTERN.test(draft.contractAddress.trim())) {
    errors.contractAddress = "Enter the contract address: 0x followed by 40 hex characters.";
  }
  const threshold = draft.threshold.trim();
  if (!THRESHOLD_PATTERN.test(threshold) || !/[1-9]/.test(threshold)) {
    errors.threshold = "Enter an exact decimal amount above zero, with no commas or ticker.";
  }
  return errors;
}

export function ProAdminReviewPanel({
  isAdmin,
  descriptor,
  busy = false,
  approved = false,
  paused = false,
  statusMessage,
  onReview,
  onApproveOnce,
  onPause,
}: ProAdminReviewPanelProps) {
  const uid = useId();
  const headingId = `${uid}-heading`;
  const [draft, setDraft] = useState<ProAdminReviewDraft>({
    deploymentTx: "",
    contractAddress: "",
    threshold: "",
  });
  const [attempted, setAttempted] = useState(false);
  const [reviewedDraft, setReviewedDraft] = useState<ProAdminReviewDraft | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  // Latch keyed to the exact descriptor, so one descriptor can be
  // approved at most once even before the host re-renders with
  // `approved`, while a genuinely new descriptor starts unapproved.
  const [approvedDescriptor, setApprovedDescriptor] = useState<string | null>(null);

  useEffect(() => {
    setConfirmed(false);
  }, [descriptor]);

  const errors = draftErrors(draft);
  const hasErrors = Object.keys(errors).length > 0;
  const trimmed: ProAdminReviewDraft = {
    deploymentTx: draft.deploymentTx.trim(),
    contractAddress: draft.contractAddress.trim(),
    threshold: draft.threshold.trim(),
  };
  // Editing any field after a review makes the shown descriptor stale
  // for this draft; approval waits for a fresh review. A descriptor the
  // host mounted with (no local review snapshot) is taken as reviewed.
  const descriptorStale =
    Boolean(descriptor) &&
    reviewedDraft !== null &&
    (reviewedDraft.deploymentTx !== trimmed.deploymentTx ||
      reviewedDraft.contractAddress !== trimmed.contractAddress ||
      reviewedDraft.threshold !== trimmed.threshold);
  const approvalDone = approved || (descriptor != null && approvedDescriptor === descriptor);
  const locked = !isAdmin || busy || approvalDone;
  const canApprove =
    isAdmin && !busy && !approvalDone && Boolean(descriptor) && !descriptorStale && confirmed;

  const setField = (field: keyof ProAdminReviewDraft) => (value: string) =>
    setDraft((prev) => ({ ...prev, [field]: value }));

  const submitReview = () => {
    setAttempted(true);
    if (!isAdmin || busy || approvalDone || hasErrors) return;
    setReviewedDraft(trimmed);
    onReview?.(trimmed);
  };

  const approveOnce = () => {
    if (!canApprove || !descriptor) return;
    setApprovedDescriptor(descriptor);
    onApproveOnce?.(descriptor);
  };

  const field = (
    name: keyof ProAdminReviewDraft,
    label: string,
    hint: string,
    inputMode?: "decimal",
  ) => {
    const inputId = `${uid}-${name}`;
    const hintId = `${inputId}-hint`;
    const errorId = `${inputId}-error`;
    const error = attempted ? errors[name] : undefined;
    return (
      <div className="pro-field">
        <label htmlFor={inputId}>{label}</label>
        <input
          id={inputId}
          name={name}
          type="text"
          value={draft[name]}
          onChange={(event) => setField(name)(event.target.value)}
          inputMode={inputMode}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
        />
        <p id={hintId} className="pro-hint">
          {hint}
        </p>
        {error && (
          <p id={errorId} className="pro-error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  };

  return (
    <section
      className="pro-panel pro-admin"
      aria-labelledby={headingId}
      aria-busy={busy || undefined}
    >
      <p className="pro-badge">
        <Lock className="pro-icon" aria-hidden />
        <span>Private, admin only</span>
      </p>
      <h2 id={headingId} className="pro-heading">
        Sentinel Pro admin review
      </h2>
      <p className="pro-body">
        Enter the public deployment facts, review the server-built
        descriptor exactly as shown, then approve once. Approving or
        pausing records a server-side decision only; it never asks a
        wallet to sign or send anything. Never enter a seed phrase,
        private key, or password here.
      </p>

      {!isAdmin && (
        <p className="pro-notice" role="status">
          You do not have admin access, so this panel is disabled.
        </p>
      )}
      {paused && (
        <p className="pro-notice" role="status">
          Sentinel Pro is currently paused.
        </p>
      )}
      {approvalDone && (
        <p className="pro-notice" role="status">
          This descriptor has been approved. Approval is one-time; pause
          remains available below.
        </p>
      )}

      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submitReview();
        }}
      >
        <fieldset className="pro-fieldset" disabled={locked}>
          <legend className="pro-legend">Deployment under review</legend>
          {field(
            "deploymentTx",
            "Deployment transaction hash",
            "The public transaction that deployed the contract.",
          )}
          {field(
            "contractAddress",
            "Contract address",
            "The deployed contract address, exactly as verified on Ink.",
          )}
          {field(
            "threshold",
            "Minimum threshold",
            "Exact decimal token amount a wallet must hold to qualify.",
            "decimal",
          )}
          <div className="pro-actions">
            <button
              type="submit"
              className="pro-button"
              disabled={locked || (attempted && hasErrors)}
            >
              Review descriptor
            </button>
          </div>
        </fieldset>
      </form>

      <div className="pro-descriptor-block">
        <h3 className="pro-subheading">Review descriptor</h3>
        {descriptor ? (
          <>
            <pre
              className="pro-descriptor"
              tabIndex={0}
              aria-label="Server-built review descriptor, shown verbatim"
            >
              {descriptor}
            </pre>
            {descriptorStale && (
              <p className="pro-error" role="alert">
                The fields above changed after this descriptor was built.
                Review again before approving.
              </p>
            )}
            <label className="pro-confirm">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={locked || descriptorStale}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              <span>I reviewed this descriptor exactly as shown.</span>
            </label>
          </>
        ) : (
          <p className="pro-body">
            Submit the three fields for review. The server-built
            descriptor will appear here for exact confirmation before
            approval is possible.
          </p>
        )}
      </div>

      <div className="pro-actions pro-admin-actions">
        <button
          type="button"
          className="pro-button pro-button-primary"
          disabled={!canApprove}
          onClick={approveOnce}
        >
          {approvalDone ? "Approved" : "Approve once"}
        </button>
        <button
          type="button"
          className="pro-button pro-button-danger"
          disabled={!isAdmin || busy || paused}
          onClick={() => onPause?.()}
        >
          {paused ? "Paused" : "Pause Sentinel Pro"}
        </button>
      </div>

      {statusMessage && (
        <p className="pro-status" role="status" aria-live="polite">
          {statusMessage}
        </p>
      )}
    </section>
  );
}
