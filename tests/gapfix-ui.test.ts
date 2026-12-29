// Sentinel Pro panel + admin review panel (src/pro.tsx, src/pro.css).
// Source assertions only: the components are props-driven and not yet
// wired into App.tsx/account.tsx, so these tests pin the state set, the
// pending-launch copy, the no-purchase-prompt / no-hardcoded-contract /
// no-secrets / no-wallet-transaction rules, accessibility hooks, and the
// mobile-safe CSS contract without rendering.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const pro = read("src/pro.tsx");
const css = read("src/pro.css");

const STATES = [
  "pending-launch",
  "wallet-required",
  "checking",
  "eligible",
  "below-minimum",
  "unavailable",
  "paused",
] as const;

describe("sentinel pro panel states", () => {
  test("all seven states exist and checking is the safe default", () => {
    for (const state of STATES) {
      expect(pro).toContain(`"${state}"`);
      expect(pro).toContain(`data-state={state}`);
    }
    expect(pro).toContain('state = "checking"');
    expect(pro).not.toContain('state = "pending-launch"');
  });

  test("pending state carries live Pro copy, never inactive", () => {
    expect(pro).toContain("InkSentinel Pro is live for holders of");
    expect(pro).toContain("Burns are not open");
    expect(pro).not.toContain("not active yet, so no wallet check");
    expect(pro).toContain("The scanner is free.");
    expect(pro).toContain("ignore addresses ");
    expect(pro).not.toContain("no official token has launched");
  });

  test("each remaining state has its own badge, heading and body copy", () => {
    for (const copy of [
      "Wallet required",
      "Link a wallet to check eligibility",
      "Checking eligibility",
      "Eligible",
      "You meet the minimum",
      "Below minimum",
      "Below the minimum",
      "Unavailable",
      "Eligibility check unavailable",
      "Paused",
      "Sentinel Pro is paused",
      "The scanner stays free",
    ]) {
      expect(pro).toContain(copy);
    }
  });

  test("benefits render only when eligible, never as a pending promise", () => {
    expect(pro).toContain('state === "eligible" && benefits');
  });

  test("no purchase prompt anywhere in the panel", () => {
    expect(pro).not.toMatch(
      /\b(buy|purchase|checkout|swap|top up|add funds|get tokens|acquire)\b/i,
    );
    expect(pro).not.toMatch(/\b(price|pricing|for sale)\b/i);
  });

  test("no token contract, threshold or ticker is hardcoded", () => {
    // A literal address / transaction hash would match these; the
    // validation patterns in the admin panel (0x + character class) do not.
    expect(pro).not.toMatch(/0x[0-9a-fA-F]{40}\b/);
    expect(pro).not.toMatch(/0x[0-9a-fA-F]{64}\b/);
    expect(pro).not.toMatch(
      /(TOKEN_ADDRESS|CONTRACT_ADDRESS|(token|contract)Address\s*[:=]\s*"0x)/,
    );
    // Display values arrive via props from the host/server only.
    expect(pro).toContain("minimumLabel");
    expect(pro).toContain("walletLabel");
  });

  test("panel is self-contained: own CSS, no app/account/api wiring", () => {
    expect(pro).toContain('import "./pro.css"');
    expect(pro).not.toContain('from "./App"');
    expect(pro).not.toContain('from "./account"');
    expect(pro).not.toContain('from "./api"');
    expect(pro).not.toMatch(/privy/i);
    expect(pro).not.toMatch(/\bfetch\s*\(/);
  });
});

describe("pro admin review panel", () => {
  test("props-driven: deployment tx, contract and threshold are entered", () => {
    for (const field of ["deploymentTx", "contractAddress", "threshold"]) {
      expect(pro).toContain(field);
    }
    expect(pro).toContain("Deployment transaction hash");
    expect(pro).toContain("Contract address");
    expect(pro).toContain("Minimum threshold");
    expect(pro).toContain("onReview?.(trimmed)");
  });

  test("descriptor is reviewed verbatim before a one-time approval", () => {
    expect(pro).toContain("Review descriptor");
    expect(pro).toContain("Server-built review descriptor, shown verbatim");
    expect(pro).toContain("I reviewed this descriptor exactly as shown.");
    expect(pro).toContain("Approve once");
    expect(pro).toContain("onApproveOnce?.(descriptor)");
    // Approve-once latch keyed to the exact descriptor, plus a stale
    // guard if fields change after the descriptor was built.
    expect(pro).toContain("approvedDescriptor");
    expect(pro).toContain("setApprovedDescriptor(descriptor)");
    expect(pro).toContain("descriptorStale");
    expect(pro).toContain("Review again before approving.");
  });

  test("pause is available and non-admins get a disabled panel", () => {
    expect(pro).toContain("Pause Sentinel Pro");
    expect(pro).toContain("onPause?.()");
    expect(pro).toContain("isAdmin");
    expect(pro).toContain("Private, admin only");
    expect(pro).toContain("You do not have admin access, so this panel is disabled.");
    expect(pro).toContain("<fieldset");
    expect(pro).toContain("disabled={locked}");
    expect(pro).toContain("const locked = !isAdmin || busy || approvalDone");
  });

  test("no secrets collected and no wallet transaction is sent", () => {
    expect(pro).not.toMatch(
      /type="password"|privateKey|seedPhrase|mnemonic|keystore/i,
    );
    expect(pro).not.toMatch(
      /sendTransaction|signTransaction|signMessage|eth_send|walletClient|useSendTransaction|writeContract/,
    );
    expect(pro).toContain("never asks a");
    expect(pro).toContain("wallet to sign or send anything");
  });
});

describe("accessibility hooks", () => {
  test("live region, busy state, labels and described-by wiring", () => {
    expect(pro).toContain('role="status"');
    expect(pro).toContain('aria-live="polite"');
    expect(pro).toContain("aria-busy");
    expect(pro).toContain("aria-labelledby={headingId}");
    expect(pro).toContain("htmlFor={inputId}");
    expect(pro).toContain("aria-describedby");
    expect(pro).toContain("aria-invalid");
    expect(pro).toContain('role="alert"');
    expect(pro).toContain('type="button"');
    expect(pro).toContain("aria-hidden");
    // Long descriptor is keyboard-scrollable with its own label.
    expect(pro).toContain("tabIndex={0}");
  });
});

describe("pro css: mobile-safe 320-1440", () => {
  test("breakpoints cover small phones through wide desktop", () => {
    expect(css).toContain("@media (max-width: 360px)");
    expect(css).toContain("@media (min-width: 560px)");
    expect(css).toContain("@media (min-width: 1024px)");
    expect(css).toContain("@media (min-width: 1440px)");
    // Fluid base: full width up to a capped measure, never 100vw.
    expect(css).toContain("width: 100%");
    expect(css).toContain("max-width: 720px");
    expect(css).toContain("max-width: 760px");
    expect(css).not.toMatch(/:\s*100vw/);
    expect(css).toContain("box-sizing: border-box");
    expect(css).toContain("min-width: 0");
    expect(css).toContain("overflow-wrap: anywhere");
  });

  test("safe-area insets guard every edge the panel can touch", () => {
    expect(css).toContain("env(safe-area-inset-left)");
    expect(css).toContain("env(safe-area-inset-right)");
    expect(css).toContain("env(safe-area-inset-bottom)");
  });

  test("touch targets, input zoom guard and visible focus", () => {
    expect(css).toContain("min-height: 44px");
    expect(css).toContain("font-size: 16px");
    expect(css).toContain(":focus-visible");
    expect(css).toContain("outline: 3px solid");
    expect(css).toContain("outline-offset: 3px");
  });

  test("reduced motion and forced colours are honoured", () => {
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation: none !important");
    expect(css).toContain("transition: none !important");
    expect(css).toContain("@media (forced-colors: active)");
  });

  test("state colour is scoped per state and paired with text badges", () => {
    for (const state of ["eligible", "below-minimum", "unavailable", "paused"]) {
      expect(css).toContain(`[data-state="${state}"]`);
    }
    expect(css).toContain(".pro-badge");
    // Theme tokens, so dark mode follows the rest of the site.
    expect(css).toContain("var(--ink");
    expect(css).toContain("var(--surface");
  });
});
