// Owner launch admin panel, kept out of the shipped bundle
// (reaudit 13): nothing imports this module, so the panel and its
// gate controls never reach the token page chunk visitors
// download. It is preserved here for a future owner-only mount;
// mounting it requires server-side re-authorization of every
// change, and isAdmin is display state, not a security boundary.
import { useState } from "react";

import type { LaunchConfig, LaunchGates } from "../shared/tokenLaunch";

/* ------------------------------------------------ owner admin panel */
// Props-driven and display-gated: the host mounts this only for the owner
// and must re-authorize every change server-side (token-launch-admin).
// isAdmin here is display state, not a security boundary. Nothing in this
// panel can enable financial functionality; a timestamp never authorizes.
export interface LaunchAdminDraft {
  state: LaunchConfig["state"];
  launchAtUtc: string;
  countdownVisible: boolean;
  delayMessage: string;
  pauseMessage: string;
  contract: string;
  listingUrl: string;
  proMinimum: string;
  burnAmount: string;
  monthlyFallback: boolean;
  reportContractStatus: string;
  emergencyPause: boolean;
  /** Independent gates + indexing flag, approved separately. */
  gates: LaunchGates;
  indexed: boolean;
  verificationEvidenceDigest: string;
}
export function LaunchAdminPanel({ isAdmin, config, onSubmit }: {
  isAdmin: boolean;
  config: LaunchConfig;
  onSubmit?: (draft: LaunchAdminDraft) => void;
}) {
  const [draft, setDraft] = useState<LaunchAdminDraft>({
    state: config.state, launchAtUtc: "", countdownVisible: config.countdownVisible,
    delayMessage: config.delayMessage ?? "", pauseMessage: config.pauseMessage ?? "",
    contract: "", listingUrl: "", proMinimum: config.planned.proHold,
    burnAmount: config.planned.burnPerReport, monthlyFallback: false,
    reportContractStatus: "off", emergencyPause: false,
    gates: { ...config.gates }, indexed: config.indexed,
    verificationEvidenceDigest: "",
  });
  if (!isAdmin) return null;
  const set = <K extends keyof LaunchAdminDraft>(k: K, v: LaunchAdminDraft[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));
  return (
    <section aria-label="Token launch administration" className="tp-admin">
      <h2>Launch administration</h2>
      <p>
        Owner only. Revision {config.revision}. Every change is audited and
        revision-checked on the server; activation needs explicit approval
        of verified contract and listing evidence. Production token actions
        stay disabled by default.
      </p>
      <form onSubmit={(e) => { e.preventDefault(); onSubmit?.(draft); }}>
        <label>Launch status
          <select value={draft.state} onChange={(e) => set("state", e.target.value as LaunchConfig["state"])}>
            {["pending", "scheduled", "verifying", "live", "delayed", "paused"].map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>Launch timestamp (UTC)
          <input type="datetime-local" value={draft.launchAtUtc}
            onChange={(e) => set("launchAtUtc", e.target.value)} />
        </label>
        <label className="tp-admin-check">
          <input type="checkbox" checked={draft.countdownVisible}
            onChange={(e) => set("countdownVisible", e.target.checked)} />
          Countdown visible
        </label>
        <label>Delay announcement
          <input value={draft.delayMessage} maxLength={280}
            onChange={(e) => set("delayMessage", e.target.value)} />
        </label>
        <label>Pause message
          <input value={draft.pauseMessage} maxLength={280}
            onChange={(e) => set("pauseMessage", e.target.value)} />
        </label>
        <label>Official token contract (verified only)
          <input value={draft.contract} autoComplete="off" spellCheck={false}
            onChange={(e) => set("contract", e.target.value)} />
        </label>
        <label>Verified Hookit URL
          <input value={draft.listingUrl} autoComplete="off" spellCheck={false}
            onChange={(e) => set("listingUrl", e.target.value)} />
        </label>
        <label>Pro minimum balance (planned)
          <input value={draft.proMinimum} inputMode="numeric"
            onChange={(e) => set("proMinimum", e.target.value)} />
        </label>
        <label>Report burn amount (planned)
          <input value={draft.burnAmount} inputMode="numeric"
            onChange={(e) => set("burnAmount", e.target.value)} />
        </label>
        <label className="tp-admin-check">
          <input type="checkbox" checked={draft.monthlyFallback}
            onChange={(e) => set("monthlyFallback", e.target.checked)} />
          Monthly fallback instead of burns
        </label>
        <label>Report contract status
          <select value={draft.reportContractStatus}
            onChange={(e) => set("reportContractStatus", e.target.value)}>
            {["off", "paused", "hold", "fallback", "burn"].map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <label className="tp-admin-check">
          <input type="checkbox" checked={draft.emergencyPause}
            onChange={(e) => set("emergencyPause", e.target.checked)} />
          Emergency pause
        </label>
        <fieldset>
          <legend>Independent gates (each approved separately)</legend>
          {(["publishIdentity", "openListing", "grantPro", "acceptBurns",
            "monthlyFallback"] as const).map((gate) => (
            <label key={gate} className="tp-admin-check">
              <input type="checkbox" checked={draft.gates[gate]}
                onChange={(e) => set("gates", { ...draft.gates, [gate]: e.target.checked })} />
              {gate}
            </label>
          ))}
          <label className="tp-admin-check">
            <input type="checkbox" checked={draft.indexed}
              onChange={(e) => set("indexed", e.target.checked)} />
            Hookit indexed (enables the Scan button)
          </label>
          <label>Verification evidence digest (required to open any gate or go live)
            <input value={draft.verificationEvidenceDigest} autoComplete="off"
              spellCheck={false}
              onChange={(e) => set("verificationEvidenceDigest", e.target.value)} />
          </label>
          <p>
            Fee disclosure: {config.feeDisclosure.status}. A verified fee
            disclosure patch must accompany any live transition; the server
            rejects live while fee verification is pending.
          </p>
        </fieldset>
        <button type="submit" className="tp-btn tp-btn-primary" disabled={!onSubmit}>
          {onSubmit ? "Submit for server approval" : "Backend wiring pending"}
        </button>
      </form>
    </section>
  );
}
