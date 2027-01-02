// Privy bridge: the ONLY module that imports @privy-io/react-auth.
// It is lazy-loaded when sign-in is requested or on sign-out, so the
// wallet/email auth SDK (the bulk of the old 2 MB entry chunk) never
// blocks first paint for guests. Session-token holders keep working
// (watch/save) without it; a returning Privy user in a fresh tab
// taps Sign in once and the authenticated exchange below completes.
import { useEffect, useRef, useState } from "react";
import { PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { DialogShell, usePrivateCacheReset } from "./account";
import { api, setSessionToken, useSignedIn } from "./api";

// InkSentinel is EVM-only (Ink 57073). Align the client config so
// Solana is never offered: the dashboard had Solana login enabled
// without connectors, which logged an error in the guest chooser
// (2026-12-28 audit). Dashboard side still needs the owner to
// disable Solana login / embedded Solana wallets there to match;
// linked identities are untouched by this client filter.
const PRIVY_CONFIG = {
  loginMethods: ["wallet", "email"] as ("wallet" | "email")[],
  appearance: { walletChainType: "ethereum-only" as const },
  embeddedWallets: {
    ethereum: { createOnLogin: "off" as const },
    solana: { createOnLogin: "off" as const },
  },
};

function SignInInner({ open, onClose, onToast }: {
  open: boolean;
  onClose: () => void;
  onToast: (msg: string) => void;
}) {
  const resetPrivate = usePrivateCacheReset();
  const privy = usePrivy();
  const [error, setError] = useState("");
  const signedIn = useSignedIn();
  const exchanged = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    if (open) setError("");
  }, [open]);

  useEffect(() => {
    if (!privy.authenticated) { exchanged.current = false; return; }
    // Re-exchange when Privy is authenticated but no InkSentinel
    // session exists (reaudit 14): a session cleared or expired
    // after a successful exchange previously made reopening this
    // dialog a silent no-op. The open gate keeps a closed dialog
    // from fighting sign-out, which clears the session while Privy
    // is still authenticated; the first exchange after Privy login
    // still runs closed because it has not happened yet. A failure
    // resets the flag but nothing re-triggers this effect until the
    // dialog reopens, so there is no retry loop.
    if (signedIn) return;
    if (exchanged.current && !open) return;
    if (exchanged.current && open && inFlight.current) return;
    exchanged.current = true;
    inFlight.current = true;
    Promise.race([
      privy.getAccessToken(),
      new Promise<never>((_, reject) => window.setTimeout(
        () => reject(new Error("token timeout")), 15_000)),
    ]).then(async (accessToken) => {
      if (!accessToken) throw new Error("no access token");
      const r = await api.privyLogin({ accessToken });
      inFlight.current = false;
      setSessionToken(r.sessionToken);
      resetPrivate();
      onToast("Signed in.");
      onClose();
    }).catch(() => {
      inFlight.current = false;
      exchanged.current = false;
      setError("Privy sign-in failed. Try again.");
      // The chooser dialog closed before Privy opened, so the
      // in-dialog error alone is invisible (2026-12-30 reaudit).
      onToast("Sign-in did not complete. Tap Sign in to retry.");
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, privy.authenticated, signedIn]);

  if (!open) return null;

  const startPrivy = (loginMethods: ("wallet" | "email")[]) => {
    // Buttons stay disabled until Privy is ready (reaudit 12):
    // login() before ready could no-op after the chooser had
    // already closed, leaving no dialog and no error. Open Privy
    // first, close the chooser only once it accepted, and keep
    // the error surface here if it throws.
    if (!privy.ready) return;
    try {
      privy.login({ loginMethods, walletChainType: "ethereum-only" });
    } catch {
      setError("Sign-in could not start. Try again.");
      return;
    }
    onClose();
  };

  return (
    <DialogShell title="Sign in" onClose={onClose}>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        Save a private watchlist with notes, alert rules and reports.
        The scanner stays free to browse without an account, no token,
        no card, and signing in never asks for a transaction.
      </p>
      <div className="mt-4 grid gap-2">
        <button
          type="button"
          disabled={!privy.ready}
          aria-busy={!privy.ready || undefined}
          className="min-h-11 w-full rounded-full bg-[var(--solid-bg)] px-5 text-sm font-medium text-[var(--solid-fg)] disabled:opacity-60"
          onClick={() => startPrivy(["wallet"])}
        >
          {privy.ready ? "Sign in with wallet" : "Loading sign-in…"}
        </button>
        <button
          type="button"
          disabled={!privy.ready}
          aria-busy={!privy.ready || undefined}
          className="min-h-11 w-full rounded-full border border-[var(--border)] px-5 text-sm font-medium disabled:opacity-60"
          onClick={() => startPrivy(["email"])}
        >
          {privy.ready ? "Email me a code" : "Loading sign-in…"}
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-sm font-medium text-[var(--red)]">
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={onClose}
        className="mt-3 min-h-11 w-full rounded-full px-5 text-sm font-medium text-[var(--dim)]"
      >
        Continue as guest
      </button>
    </DialogShell>
  );
}


export function SignInDialog(props: {
  open: boolean;
  onClose: () => void;
  onToast: (msg: string) => void;
}) {
  return (
    <PrivyProvider appId="cmy2swlfr00wy0gjs0oxfizzs" config={PRIVY_CONFIG}>
      <SignInInner {...props} />
    </PrivyProvider>
  );
}

function LogoutInner({ onDone }: { onDone: () => void }) {
  const privy = usePrivy();
  const done = useRef(false);
  // Ready timeout (reaudit 16): finishing the UI wait must not
  // abandon the logout itself. The previous code marked done on
  // timeout, so a Privy that became ready after 10s never logged
  // out and the next sign-in silently re-authenticated the same
  // wallet/email. Keep this mounted until logout has run (or a
  // hard 60s bound), and bound logout() itself so a hung call
  // cannot block a later sign-in forever.
  const notified = useRef(false);
  const notify = () => {
    if (!notified.current) { notified.current = true; onDone(); }
  };
  useEffect(() => {
    const t = window.setTimeout(notify, 10_000);
    const hard = window.setTimeout(() => { done.current = true; }, 60_000);
    return () => { window.clearTimeout(t); window.clearTimeout(hard); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!privy.ready || done.current) return;
    done.current = true;
    void Promise.race([
      privy.logout().catch(() => {}),
      new Promise((r) => window.setTimeout(r, 10_000)),
    ]).finally(notify);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privy.ready]);
  return null;
}

export function PrivyLogout({ onDone }: { onDone: () => void }) {
  return (
    <PrivyProvider appId="cmy2swlfr00wy0gjs0oxfizzs" config={PRIVY_CONFIG}>
      <LogoutInner onDone={onDone} />
    </PrivyProvider>
  );
}
