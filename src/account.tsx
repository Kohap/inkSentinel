// Accounts UI (visitor accounts, 2026-12-24).
//
// Two genuine sign-ins share one private-data model:
// - Ordinary public visitors create a free email + password account
//   here. The password is hashed on the server; this browser holds an
//   opaque session token (see api.ts) that sign-out revokes.
// - The owner and connections this Space is shared with arrive with a
//   verified Muse identity when personal accounts are enabled.
// Guests browse the public scanner read-only. Email verification and
// password-reset email do not exist yet, and the forms say so plainly
// instead of pretending.

import { useEffect, useRef, useState, type FormEvent } from "react";
import { usePrivy } from "@privy-io/react-auth";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "./fieldsShim";
import { CircleUserRound, Eye, EyeOff, X } from "lucide-react";
import type { Actions } from "./contract";
import { api, setSessionToken } from "./api";
import type { Navigate } from "./InkShell";

const FIELDS = actionFields<Actions>();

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

const inputCls =
  "min-h-11 w-full rounded-lg border border-[var(--border-strong)] " +
  "bg-[var(--field)] px-3 text-[15px] text-[var(--text)] " +
  "placeholder:text-[var(--faint)]";

function usePrivateCacheReset() {
  const queryClient = useQueryClient();
  return () => {
    // Drop private responses outright, then refetch the shared views
    // under the new identity so nothing from the previous account
    // lingers on screen.
    for (const key of ["alerts", "reports", "launch"]) {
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
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<"enable" | "disable" | "delete" | null>(null);
  const [changingPassword, setChangingPassword] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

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
    onError: () => onToast("Export failed. Try again."),
  });
  const deleteData = useMutation({
    mutationFn: () => api.deleteMyData({}),
    onSuccess: () => {
      setConfirm(null);
      setOpen(false);
      if (a?.state === "visitor") setSessionToken(null);
      onToast(a?.state === "visitor"
        ? "Your account and InkSentinel data were deleted."
        : "Your InkSentinel data was deleted.");
      resetPrivate();
    },
    onError: () => onToast("Delete failed. Your data is unchanged."),
  });
  const signOut = useMutation({
    mutationFn: () => api.signOut({}),
    onSuccess: () => onToast("Signed out."),
    onError: () => onToast("Signed out on this browser."),
    onSettled: () => {
      setSessionToken(null);
      setOpen(false);
      setConfirm(null);
      resetPrivate();
    },
  });

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); btnRef.current?.focus(); }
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

  if (!a) return null;

  if (a.state === "guest" || a.state === "legacy-guest") {
    return (
      <button
        type="button"
        aria-label="Sign in"
        onClick={onSignIn}
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--line)] bg-[var(--field)] px-3.5 text-sm font-medium text-[var(--ink)] transition-colors duration-150 hover:border-[var(--purple-line)] hover:text-[var(--purple-text)] max-[640px]:px-2.5"
      >
        <CircleUserRound className="h-[18px] w-[18px] shrink-0" aria-hidden />
        <span className="max-[640px]:hidden">Sign in</span>
      </button>
    );
  }

  const isVisitor = a.state === "visitor";
  const hasAccount = isVisitor || a.state === "signed-in"
    || a.state === "read-only" || a.state === "legacy-owner";
  const label = isVisitor ? a.email : a.name || "Account";
  const statusLine = isVisitor
    ? `${a.email} — your watchlist, notes, alerts and reports are private to this account.`
    : a.state === "legacy-owner"
      ? "Owner of this Space. Personal accounts are off."
      : a.state === "read-only"
        ? "Signed in through Muse with view-only access."
        : a.kind === "owner"
          ? "Owner account, signed in through Muse."
          : "Signed in through Muse. Your data is yours alone.";

  return (
    <span ref={wrapRef} className="relative inline-flex">
      <button
        ref={btnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account menu${label ? ` for ${label}` : ""}`}
        onClick={() => { setOpen(!open); setConfirm(null); }}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--field)] px-3 text-sm font-medium text-[var(--ink)] transition-colors duration-150 hover:border-[var(--purple-line)] hover:text-[var(--purple-text)] max-[560px]:px-2.5"
      >
        <CircleUserRound className="h-[18px] w-[18px] shrink-0" aria-hidden />
        <span className="max-w-36 truncate max-[560px]:hidden">{label}</span>
      </button>
      {open && (
        <span
          role="menu"
          aria-label="Account"
          className="detail-panel absolute right-0 top-[calc(100%+8px)] z-50 block w-72 max-w-[92vw] rounded-xl border border-[var(--border)] bg-[var(--surface)] p-2 text-left shadow-[0_16px_40px_rgba(13,13,16,0.16)] max-[640px]:fixed max-[640px]:left-3 max-[640px]:right-3 max-[640px]:top-16 max-[640px]:w-auto max-[640px]:max-w-none"
        >
          <span className="block break-words px-3 pb-2 pt-1.5 text-[13px] leading-relaxed text-[var(--dim)]">
            {statusLine}
          </span>
          {hasAccount && (
            <>
              <button type="button" role="menuitem" className={itemCls}
                onClick={() => { setOpen(false); go("scanner", "watchlist"); }}>
                My watchlist
              </button>
              <button type="button" role="menuitem" className={itemCls}
                onClick={() => { setOpen(false); go("alerts"); }}>
                Alerts &amp; saved reports
              </button>
              <button type="button" role="menuitem" className={itemCls}
                disabled={exportData.isPending}
                onClick={() => exportData.mutate()}>
                {exportData.isPending ? "Preparing export…" : "Export my data"}
              </button>
            </>
          )}
          {isVisitor && (
            <>
              <button type="button" role="menuitem" className={itemCls}
                onClick={() => { setOpen(false); setChangingPassword(true); }}>
                Change password
              </button>
              <button type="button" role="menuitem" className={itemCls}
                disabled={signOut.isPending}
                onClick={() => signOut.mutate()}>
                {signOut.isPending ? "Signing out…" : "Sign out"}
              </button>
            </>
          )}
          {!isVisitor && (
            <button type="button" role="menuitem" className={itemCls}
              onClick={() => { setOpen(false); onSignIn(); }}>
              Sign in with email instead
            </button>
          )}
          {a.isOwner && a.kind === "owner" && (
            <span className="mt-1 block border-t border-[var(--border)] pt-1">
              {confirm === "enable" || confirm === "disable" ? (
                <span className="block px-3 py-2">
                  <span className="block text-[13px] leading-relaxed text-[var(--dim)]">
                    {confirm === "enable"
                      ? "Each person you share this Space with in Muse (Can Use) gets their own watchlist, notes, alerts and reports. Your existing data moves into your account. Visitor email accounts work either way."
                      : "Back to owner-only private data for Muse identities. Account data is kept untouched, but changes made while accounts were on will not appear in the owner-only view. Visitor email accounts keep working."}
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
                <button type="button" role="menuitem" className={itemCls}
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
                      ? "Delete your account, watchlist, notes, alert settings and saved reports now? This cannot be undone."
                      : "Delete your watchlist, notes, alert settings and saved reports now? This cannot be undone."}
                  </span>
                  <span className="mt-2 flex gap-2">
                    <button type="button" disabled={deleteData.isPending}
                      onClick={() => deleteData.mutate()}
                      className="min-h-11 rounded-full bg-[var(--red)] px-4 text-sm font-medium text-white">
                      {deleteData.isPending ? "Deleting…" : isVisitor ? "Delete account" : "Delete my data"}
                    </button>
                    <button type="button" onClick={() => setConfirm(null)}
                      className="min-h-11 rounded-full px-3 text-sm text-[var(--dim)]">
                      Cancel
                    </button>
                  </span>
                </span>
              ) : (
                <button type="button" role="menuitem"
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
      {changingPassword && (
        <ChangePasswordDialog
          onClose={() => setChangingPassword(false)}
          onToast={onToast}
        />
      )}
    </span>
  );
}

function DialogShell({ title, onClose, children }: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [onClose]);
  return (
    <div
      className="detail-backdrop fixed inset-0 z-[70] flex items-end justify-center overflow-y-auto p-4 pb-safe-or-4 sm:items-center"
      onClick={onClose}
    >
      <div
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

function PasswordField({ label, value, onChange, autoComplete, fieldProps }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: string;
  fieldProps: Record<string, unknown>;
}) {
  const [show, setShow] = useState(false);
  const id = `pw-${label.replace(/\s+/g, "-").toLowerCase()}`;
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium">
        {label}
      </label>
      <span className="relative block">
        <input
          {...fieldProps}
          id={id}
          aria-label={label}
          type={show ? "text" : "password"}
          autoComplete={autoComplete}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={`${inputCls} pr-12`}
        />
        <button
          type="button"
          aria-label={show ? "Hide password" : "Show password"}
          aria-pressed={show}
          onClick={() => setShow(!show)}
          className="absolute right-1 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-[var(--dim)] transition-colors duration-150 hover:bg-[var(--hover-bg)]"
        >
          {show
            ? <EyeOff className="h-[18px] w-[18px]" aria-hidden />
            : <Eye className="h-[18px] w-[18px]" aria-hidden />}
        </button>
      </span>
    </div>
  );
}

export function SignInDialog({ open, onClose, onToast }: {
  open: boolean;
  onClose: () => void;
  onToast: (msg: string) => void;
}) {
  const resetPrivate = usePrivateCacheReset();
  const privy = usePrivy();
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const emailRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setError("");
      setPassword("");
      window.setTimeout(() => emailRef.current?.focus(), 50);
    }
  }, [open ]);

  useEffect(() => {
    if (!privy.authenticated) return;
    privy.getAccessToken().then(async (accessToken) => {
      if (!accessToken) return;
      const r = await api.privyLogin({ accessToken });
      setSessionToken(r.sessionToken); resetPrivate(); onToast("Signed in."); onClose();
    }).catch(() => setError("Privy sign-in failed. Try existing sign-in."));
  }, [open, privy.authenticated]);
  const auth = useMutation({
    mutationFn: async () => (mode === "signup"
      ? await api.signUp({ email: email.trim(), password })
      : await api.signIn({ email: email.trim(), password })),
    onSuccess: (r) => {
      setSessionToken(r.sessionToken);
      setPassword("");
      setError("");
      resetPrivate();
      onToast(mode === "signup"
        ? "Account created. Your watchlist, notes and alerts are private to you."
        : "Signed in.");
      onClose();
    },
    onError: (e) => setError(
      e instanceof Error && e.message
        ? e.message
        : "Sign-in failed. Try again.",
    ),
  });

  if (!open) return null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (auth.isPending) return;
    if (!email.trim() || !email.includes("@")) {
      setError("Enter a valid email address.");
      return;
    }
    if (mode === "signup" && password.length < 10) {
      setError("Use at least 10 characters. A short phrase you can remember works well.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }
    setError("");
    auth.mutate();
  };

  const switchMode = (next: "signin" | "signup") => {
    setMode(next);
    setError("");
    setPassword("");
  };

  return (
    <DialogShell
      title={mode === "signup" ? "Create your account" : "Sign in"}
      onClose={onClose}
    >
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        Save a private watchlist with notes, alert rules and reports.
        The scanner stays free to browse without an account — no wallet,
        no token, no card.
      </p>
      <div className="mt-4 grid gap-2">
        <button type="button" className="min-h-11 w-full rounded-full bg-[var(--solid-bg)] px-5 text-sm font-medium text-[var(--solid-fg)]" onClick={() => {onClose(); setTimeout(()=>privy.login({loginMethods:["wallet"]}),50);}}>Sign in with wallet</button>
        <button type="button" className="min-h-11 w-full rounded-full border border-[var(--border)] px-5 text-sm font-medium" onClick={() => {onClose(); setTimeout(()=>privy.login({loginMethods:["email"]}),50);}}>Email me a code</button>
      </div>
      <div
        role="tablist"
        aria-label="Sign in or create account"
        className="mt-4 grid grid-cols-2 gap-1 rounded-full bg-[var(--switch-bg)] p-1"
      >
        {([["signin", "Sign in"], ["signup", "Create account"]] as const).map(
          ([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={mode === value}
              onClick={() => switchMode(value)}
              className={`min-h-11 rounded-full text-sm font-medium transition-colors duration-150 ${
                mode === value
                  ? "bg-[var(--surface)] text-[var(--text)] shadow-[0_1px_4px_rgba(13,13,16,0.12)]"
                  : "text-[var(--dim)]"
              }`}
            >
              {label}
            </button>
          ),
        )}
      </div>
      <form onSubmit={submit} className="mt-4 space-y-3" noValidate>
        <div>
          <label htmlFor="auth-email" className="mb-1.5 block text-sm font-medium">
            Email
          </label>
          <input
            {...FIELDS.signIn.email}
            ref={emailRef}
            id="auth-email"
            type="email"
            autoComplete="email"
            inputMode="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={inputCls}
          />
        </div>
        <PasswordField
          label="Password"
          value={password}
          onChange={setPassword}
          autoComplete={mode === "signup" ? "new-password" : "current-password"}
          fieldProps={mode === "signup"
            ? FIELDS.signUp.password : FIELDS.signIn.password}
        />
        {mode === "signup" ? (
          <p className="rounded-lg bg-[var(--purple-soft)] px-3 py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
            InkSentinel accounts use Supabase Auth: you may need to
            confirm your email before signing in. Use a password you do
            not use elsewhere — a password manager helps. You can change
            it later while signed in.
          </p>
        ) : (
          <p className="text-[13px] leading-relaxed text-[var(--dim)]">
            Forgot your password?{" "}
            <button type="button" className="font-medium underline underline-offset-2"
              onClick={async () => {
                if (!email.trim()) { setError("Enter your email first."); return; }
                await api.recoverPassword({ email: email.trim() }).catch(() => undefined);
                onToast("If that email has an account, a reset link is on its way.");
              }}>
              Email me a reset link
            </button>
            . Repeated failed attempts are rate-limited.
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm font-medium text-[var(--red)]">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={auth.isPending}
          className="min-h-11 w-full rounded-full bg-[var(--solid-bg)] px-5 text-sm font-medium text-[var(--solid-fg)] transition-colors duration-150 hover:bg-[var(--solid-hover)] disabled:opacity-60"
        >
          {auth.isPending
            ? mode === "signup" ? "Creating account…" : "Signing in…"
            : mode === "signup" ? "Create account" : "Sign in"}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="min-h-11 w-full rounded-full px-5 text-sm font-medium text-[var(--dim)] transition-colors duration-150 hover:bg-[var(--hover-bg)]"
        >
          Continue browsing
        </button>
      </form>
    </DialogShell>
  );
}

function ChangePasswordDialog({ onClose, onToast }: {
  onClose: () => void;
  onToast: (msg: string) => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState("");
  const change = useMutation({
    mutationFn: () => api.changePassword({
      currentPassword: current, newPassword: next,
    }),
    onSuccess: () => {
      onToast("Password changed. Your other browsers were signed out.");
      onClose();
    },
    onError: (e) => setError(
      e instanceof Error && e.message
        ? e.message
        : "Password change failed. Try again.",
    ),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (change.isPending) return;
    if (!current) { setError("Enter your current password."); return; }
    if (next.length < 10) {
      setError("Use at least 10 characters for the new password.");
      return;
    }
    setError("");
    change.mutate();
  };
  return (
    <DialogShell title="Change password" onClose={onClose}>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        Other browsers signed in to this account will be signed out.
        This browser stays signed in.
      </p>
      <form onSubmit={submit} className="mt-4 space-y-3" noValidate>
        <PasswordField
          label="Current password"
          value={current}
          onChange={setCurrent}
          autoComplete="current-password"
          fieldProps={FIELDS.changePassword.currentPassword}
        />
        <PasswordField
          label="New password"
          value={next}
          onChange={setNext}
          autoComplete="new-password"
          fieldProps={FIELDS.changePassword.newPassword}
        />
        {error && (
          <p role="alert" className="text-sm font-medium text-[var(--red)]">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={change.isPending}
          className="min-h-11 w-full rounded-full bg-[var(--solid-bg)] px-5 text-sm font-medium text-[var(--solid-fg)] transition-colors duration-150 hover:bg-[var(--solid-hover)] disabled:opacity-60"
        >
          {change.isPending ? "Changing…" : "Change password"}
        </button>
      </form>
    </DialogShell>
  );
}
