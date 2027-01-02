// Accounts UI.
// Sign-in is Privy only: external wallet or email code. The server
// verifies the Privy token and returns an opaque InkSentinel session
// token (see api.ts) that sign-out revokes. Guests browse read-only.
// The account panel below also serves existing visitor accounts.

import { Suspense, lazy, useEffect, useRef, useState } from "react";

// Privy loads on demand (sign-in / sign-out only); see privyBridge.tsx.
const PrivyLogout = lazy(() => import("./privyBridge").then((m) => ({ default: m.PrivyLogout })));
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleUserRound, X } from "lucide-react";
import { api, setSessionToken } from "./api";
import { LazyBoundary } from "./lazyBoundary";
import { acquireModal, isTopModal } from "./modalStack";
import type { Navigate } from "./InkShell";

function downloadJson(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const itemCls =
  "flex min-h-11 w-full items-center rounded-lg px-3 text-left text-sm " +
  "text-[var(--text)] transition-colors duration-150 hover:bg-[var(--hover-bg)]";

export function usePrivateCacheReset() {
  const queryClient = useQueryClient();
  return () => {
    // Drop private responses outright, then refetch the shared views
    // under the new identity so nothing from the previous account
    // lingers on screen.
    for (const key of ["alerts", "reports", "launch", "alert-test", "account", "board", "creator"]) {
      queryClient.removeQueries({ queryKey: [key] });
    }
    for (const key of ["account", "board", "alerts", "reports", "launch"]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
}

export function AccountMenu({ go, onToast, onSignIn }: {
  go: Navigate;
  onToast: (msg: string) => void;
  onSignIn: () => void;
}) {
  const resetPrivate = usePrivateCacheReset();
  const [privyLogout, setPrivyLogout] = useState(false);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<"enable" | "disable" | "delete" | null>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const deletePendingRef = useRef(false);

  const account = useQuery({
    queryKey: ["account"],
    queryFn: () => api.getAccount({}),
    staleTime: 30_000,
  });
  const a = account.data;

  // An expired or revoked token clears itself and private views
  // refetch as guest; another tab signing in/out does the same.
  useEffect(() => {
    if (a?.sessionInvalid) {
      setSessionToken(null);
      resetPrivate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a?.sessionInvalid]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === "inksentinel-session") resetPrivate();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setEnabled = useMutation({
    mutationFn: (enabled: boolean) => api.setAccountsEnabled({ enabled }),
    onSuccess: (r) => {
      setConfirm(null);
      onToast(r.detail);
      resetPrivate();
    },
    onError: () => onToast("Account settings could not be changed. Try again."),
  });
  const exportData = useMutation({
    mutationFn: () => api.exportMyData({}),
    onSuccess: (r) => {
      downloadJson("inksentinel-my-data.json", r.json);
      onToast("Your data was downloaded as JSON.");
    },
    onError: (e) => onToast(e instanceof Error
      && e.message.includes("Sign in again")
      ? e.message : "Export failed. Try again."),
  });
  const deleteData = useMutation({
    mutationFn: () => api.deleteMyData({}),
    onSuccess: () => {
      setConfirm(null);
      setOpen(false);
      if (a?.state === "visitor") {
        setSessionToken(null);
        // End the Privy session too, or the next sign-in silently
        // re-authenticates the deleted identity (reaudit 5).
        setPrivyLogout(true);
      }
      onToast(a?.state === "visitor"
        ? "Your account and InkSentinel data were deleted, including any linked wallet and Pro workspace."
        : "Your InkSentinel data was deleted, including any linked wallet and Pro workspace.");
      resetPrivate();
    },
    onError: (e) => onToast(e instanceof Error
      && e.message.includes("Sign in again")
      ? e.message : "Delete failed. Your data is unchanged."),
  });
  const signOut = useMutation({
    mutationFn: () => api.signOut({}),
    onSuccess: () => onToast("Signed out."),
    onError: () => onToast("Signed out on this browser."),
    onSettled: () => {
      // Also end the Privy session (loaded on demand), or the next
      // sign-in silently re-authenticates the same wallet/email.
      setPrivyLogout(true);
      setSessionToken(null);
      setOpen(false);
      setConfirm(null);
      resetPrivate();
    },
  });

  deletePendingRef.current = deleteData.isPending;
  // Navigation closes the menu (reaudit 13): hash links and
  // Back/Forward must not leave it floating over the new route.
  // A pending delete locks it open (reaudit 14) so the result
  // always lands somewhere visible.
  useEffect(() => {
    const onHashChange = () => {
      if (deletePendingRef.current) return;
      setOpen(false); setConfirm(null);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (deletePendingRef.current) return;
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deletePendingRef.current) {
        setOpen(false); btnRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", esc);
    };
  }, [open ]);

  // Privy logout renders above every branch return: it previously
  // lived only in the signed-in branch, so the guest refetch
  // unmounted it before logout ran and the stale flag then logged
  // out the NEXT sign-in (reaudit 5).
  const logoutNode = privyLogout ? (
    <LazyBoundary label="Sign-out">
      <Suspense fallback={null}>
        <PrivyLogout onDone={() => setPrivyLogout(false)} />
      </Suspense>
    </LazyBoundary>
  ) : null;

  if (!a) {
    // Loading or failed account read must never leave the header
    // without a sign-in path.
    return (
      <span className="inline-flex items-center gap-1.5">
        {logoutNode}
        <button
          type="button"
          aria-label={account.error ? "Sign in" : "Checking account"}
          // While the account read is in flight this must not open
          // sign-in (reaudit 13): a signed-in user could land in a
          // fresh sign-in flow just for clicking during the check.
          disabled={!account.error}
          onClick={onSignIn}
          className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--line)] bg-[var(--field)] px-3.5 text-sm font-medium text-[var(--ink)] transition-colors duration-150 hover:border-[var(--purple-line)] hover:text-[var(--purple-text)] disabled:cursor-default disabled:opacity-70 max-[640px]:px-2.5"
        >
          <CircleUserRound className="h-[18px] w-[18px] shrink-0" aria-hidden />
          <span className="max-[640px]:hidden">
            {account.error ? "Sign in" : "Checking account…"}
          </span>
        </button>
        {account.error && (
          <button type="button" onClick={() => void account.refetch()}
            className="inline-flex min-h-11 items-center px-2 text-sm font-medium text-[var(--purple-text)] underline">
            Retry
          </button>
        )}
      </span>
    );
  }

  if (a.state === "guest" || a.state === "legacy-guest") {
    return (
      <>
      {logoutNode}
      <button
        type="button"
        aria-label="Sign in"
        onClick={onSignIn}
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--line)] bg-[var(--field)] px-3.5 text-sm font-medium text-[var(--ink)] transition-colors duration-150 hover:border-[var(--purple-line)] hover:text-[var(--purple-text)] max-[640px]:px-2.5"
      >
        <CircleUserRound className="h-[18px] w-[18px] shrink-0" aria-hidden />
        <span className="max-[640px]:hidden">Sign in</span>
      </button>
      </>
    );
  }

  const isVisitor = a.state === "visitor";
  const hasAccount = isVisitor || a.state === "signed-in"
    || a.state === "read-only" || a.state === "legacy-owner";
  const label = isVisitor ? "Account" : a.name || "Account";
  const statusLine = isVisitor
    ? "Your watchlist, notes, alerts and reports are private to this account."
    : a.state === "legacy-owner"
      ? "Owner of this Space. Personal accounts are off."
      : a.state === "read-only"
        ? "Signed in through Muse with view-only access."
        : a.kind === "owner"
          ? "Owner account, signed in through Muse."
          : "Signed in through Muse. Your data is yours alone.";

  return (
    <span ref={wrapRef} className="relative inline-flex">
      {logoutNode}
      <button
        ref={btnRef}
        type="button"
        aria-expanded={open}
        aria-label={`Account menu${label ? ` for ${label}` : ""}`}
        onClick={() => {
          if (deletePendingRef.current) return;
          setOpen(!open); setConfirm(null);
        }}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--field)] px-3 text-sm font-medium text-[var(--ink)] transition-colors duration-150 hover:border-[var(--purple-line)] hover:text-[var(--purple-text)] max-[560px]:px-2.5"
      >
        <CircleUserRound className="h-[18px] w-[18px] shrink-0" aria-hidden />
        <span className="max-w-36 truncate max-[560px]:hidden">{label}</span>
      </button>
      {open && (
        <span
          aria-label="Account"
          className="detail-panel absolute right-0 top-[calc(100%+8px)] z-50 block w-72 max-w-[92vw] rounded-xl border border-[var(--border)] bg-[var(--surface)] p-2 text-left shadow-[0_16px_40px_rgba(13,13,16,0.16)] max-[640px]:fixed max-[640px]:left-3 max-[640px]:right-3 max-[640px]:top-16 max-[640px]:w-auto max-[640px]:max-w-none"
        >
          <span className="block break-words px-3 pb-2 pt-1.5 text-[13px] leading-relaxed text-[var(--dim)]">
            {statusLine}
          </span>
          {hasAccount && (
            <>
              <button type="button" className={itemCls}
                onClick={() => { setOpen(false); go("scanner", "watchlist"); }}>
                My watchlist
              </button>
              <button type="button" className={itemCls}
                onClick={() => { setOpen(false); go("alerts"); }}>
                Alerts &amp; saved reports
              </button>
              <button type="button" className={itemCls}
                disabled={exportData.isPending}
                onClick={() => exportData.mutate()}>
                {exportData.isPending ? "Preparing export…" : "Export my data"}
              </button>
            </>
          )}
          {isVisitor && (
            <>
              <button type="button" className={itemCls}
                disabled={signOut.isPending}
                onClick={() => signOut.mutate()}>
                {signOut.isPending ? "Signing out…" : "Sign out"}
              </button>
            </>
          )}
          {!isVisitor && (
            <button type="button" className={itemCls}
              onClick={() => { setOpen(false); onSignIn(); }}>
              Sign in
            </button>
          )}
          {a.isOwner && a.kind === "owner" && (
            <span className="mt-1 block border-t border-[var(--border)] pt-1">
              {confirm === "enable" || confirm === "disable" ? (
                <span className="block px-3 py-2">
                  <span className="block text-[13px] leading-relaxed text-[var(--dim)]">
                    {confirm === "enable"
                      ? "Each person you share this Space with in Muse (Can Use) gets their own watchlist, notes, alerts and reports. Your existing data moves into your account. Privy accounts work either way."
                      : "Back to owner-only private data for Muse identities. Account data is kept untouched, but changes made while accounts were on will not appear in the owner-only view. Privy accounts keep working."}
                  </span>
                  <span className="mt-2 flex gap-2">
                    <button type="button" disabled={setEnabled.isPending}
                      onClick={() => setEnabled.mutate(confirm === "enable")}
                      className="min-h-11 rounded-full bg-[var(--solid-bg)] px-4 text-sm font-medium text-[var(--solid-fg)]">
                      {setEnabled.isPending ? "Working…" : confirm === "enable" ? "Turn on" : "Turn off"}
                    </button>
                    <button type="button" onClick={() => setConfirm(null)}
                      className="min-h-11 rounded-full px-3 text-sm text-[var(--dim)]">
                      Cancel
                    </button>
                  </span>
                </span>
              ) : (
                <button type="button" className={itemCls}
                  onClick={() => setConfirm(a.enabled ? "disable" : "enable")}>
                  Muse personal accounts: {a.enabled ? "on" : "off"}
                </button>
              )}
            </span>
          )}
          {hasAccount && a.canWrite && (
            <span className="mt-1 block border-t border-[var(--border)] pt-1">
              {confirm === "delete" ? (
                <span className="block px-3 py-2">
                  <span className="block text-[13px] leading-relaxed text-[var(--dim)]">
                    {isVisitor
                      ? "Delete your account, watchlist, notes, alert settings, saved reports, linked wallet and Pro workspace now? This cannot be undone."
                      : "Delete your watchlist, notes, alert settings, saved reports, linked wallet and Pro workspace now? This cannot be undone."}
                  </span>
                  <span className="mt-2 flex gap-2">
                    <button type="button" disabled={deleteData.isPending}
                      onClick={() => deleteData.mutate()}
                      className="min-h-11 rounded-full bg-[var(--red)] px-4 text-sm font-medium text-white">
                      {deleteData.isPending ? "Deleting…" : isVisitor ? "Delete account" : "Delete my data"}
                    </button>
                    <button type="button" disabled={deleteData.isPending}
                      onClick={() => { if (!deleteData.isPending) setConfirm(null); }}
                      className="min-h-11 rounded-full px-3 text-sm text-[var(--dim)]">
                      Cancel
                    </button>
                  </span>
                </span>
              ) : (
                <button type="button"
                  className={`${itemCls} text-[var(--red)]`}
                  onClick={() => setConfirm("delete")}>
                  {isVisitor ? "Delete account…" : "Delete my data…"}
                </button>
              )}
            </span>
          )}
          {!isVisitor && (
            <span className="block px-3 pb-1.5 pt-2 text-xs leading-relaxed text-[var(--faint)]">
              Muse sign-out is managed by Muse, not this page.
            </span>
          )}
        </span>
      )}
    </span>
  );
}

export function DialogShell({ title, onClose, children }: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // aria-modal must behave like one: focus moves in on open, Tab is
  // trapped inside, Escape closes, focus returns to the opener, and
  // the page behind cannot scroll.
  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    // Reaudit 9: join the shared modal stack so Escape/Tab only
    // act on the top modal and scroll-lock restore is refcounted.
    const releaseModal = acquireModal("sign-in");
    const key = (e: KeyboardEvent) => {
      if (!isTopModal("sign-in")) return;
      if (e.key === "Escape") { onCloseRef.current(); return; }
      if (e.key !== "Tab" || !panelRef.current) return;
      const focusable = panelRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href]:not([tabindex="-1"]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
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
    <div
      className="detail-backdrop fixed inset-0 z-[70] flex items-end justify-center overflow-y-auto p-4 pb-safe-or-4 sm:items-center"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="detail-panel w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[0_24px_64px_rgba(13,13,16,0.24)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 className="text-lg font-semibold tracking-[-0.02em]">{title}</h2>
          <button
            ref={closeRef}
            type="button"
            aria-label={`Close ${title.toLowerCase()}`}
            onClick={onClose}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--dim)] transition-colors duration-150 hover:bg-[var(--hover-bg)]"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
