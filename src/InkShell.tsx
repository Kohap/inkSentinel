// InkSentinel shell: header + footer matching the approved responsive
// preview, adapted to the app's routes (token, privacy, terms and the
// owner watchlist stay reachable).
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Send } from "lucide-react";

import "./InkShell.css";
import { FooterArt } from "./artwork";
import { TokenFooterGroup, TokenHeaderControl, type TokenSection } from "./tokenStatus";
import { useLaunchSync } from "./launchSync";
import { deriveLaunchDisplay } from "../shared/tokenLaunch";


export type Route = "overview" | "scanner" | "monitor" | "alerts" | "methodology" | "token" | "privacy" | "terms";
export type Navigate = (route: Route, filter?: "all" | "new" | "watchlist") => void;

const nav = [
  ["overview", "Overview"],
  ["scanner", "Scanner"],
  ["monitor", "Monitor"],
  ["alerts", "Alerts"],
  ["token", "Token"],
  ["methodology", "Methodology"],
] as const;

export type Theme = "light" | "dark";

/** Go to the token page, then scroll to a section once its lazy chunk
 *  has mounted (retries briefly; gives up silently at page top). */
export function goTokenSection(go: Navigate, section: TokenSection) {
  go("token");
  let tries = 0;
  let cancelled = false;
  // A later navigation cancels pending retries so they cannot
  // hijack scroll/focus seconds after the user moved on.
  const cancel = () => { cancelled = true; };
  window.addEventListener("hashchange", cancel, { once: true });
  const attempt = () => {
    if (cancelled) return;
    const el = document.getElementById(section);
    if (el) {
      window.removeEventListener("hashchange", cancel);
      el.scrollIntoView({
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto" : "smooth",
        block: "start",
      });
      // Move keyboard/screen-reader focus with the viewport.
      if (el instanceof HTMLElement) {
        if (!el.hasAttribute("tabindex")) el.tabIndex = -1;
        el.focus({ preventScroll: true });
      }
    } else if (++tries < 20) {
      window.setTimeout(attempt, 100);
    } else {
      window.removeEventListener("hashchange", cancel);
    }
  };
  window.setTimeout(attempt, 50);
}

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

/** Light/dark toggle. Choice persists; first visit follows the system
 *  (set pre-paint in index.html). */
export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() => currentTheme());
  const flip = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("inksentinel-theme", next); } catch { /* private mode */ }
    setTheme(next);
  };
  return (
    <button
      type="button"
      className="is-theme"
      aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      aria-pressed={theme === "dark"}
      title={theme === "dark" ? "Light mode" : "Dark mode"}
      onClick={flip}
    >
      {theme === "dark" ? (
        <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      ) : (
        <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
        </svg>
      )}
    </button>
  );
}

/** Supplied mark geometry: violet ink drop, negative-space eye.
 *  The eye blinks: the almond cutout is a mask shape and the pupil a
 *  same-colour disc, both squeezed vertically by CSS (InkShell.css)
 *  on a slow, irregular cycle. Masking keeps the eye true negative
 *  space on any background (header, dark footer, 404), and with
 *  reduced motion the eye simply stays open. */
export function Drop({ size = 28 }: { size?: number }) {
  const maskId = useId().replace(/[^a-zA-Z0-9]/g, "");
  return (
    <svg aria-hidden="true" className="is-drop" width={size} height={size} viewBox="0 0 64 64" fill="currentColor">
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
          <path fill="#fff" d="M32 1C24 15 10 29 10 41A22 22 0 0 0 54 41C54 29 40 15 32 1Z" />
          <path className="is-eye-lid" fill="#000" d="M15.5 43Q32 27 48.5 43Q32 59 15.5 43Z" />
        </mask>
      </defs>
      <path mask={`url(#${maskId})`} d="M32 1C24 15 10 29 10 41A22 22 0 0 0 54 41C54 29 40 15 32 1Z" />
      <circle className="is-eye-pupil" cx="32" cy="43" r="5" />
    </svg>
  );
}

function External() {
  return (
    <svg width="12" height="12" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M2 14 14 2M3 2H14V13" />
    </svg>
  );
}

function Brand() {
  return (
    <span className="is-brand">
      <Drop />
      <span className="is-brand-word">InkSentinel</span>
    </span>
  );
}

function Link({
  to, label, go, current, filter, className,
}: {
  to: Route;
  label: string;
  go: Navigate;
  current?: Route;
  filter?: "all" | "new" | "watchlist";
  className?: string;
}) {
  const href = "#" + to + (filter === "new" ? "?view=new" : filter === "watchlist" ? "?view=watchlist" : "");
  return (
    <a
      href={href}
      className={className}
      aria-current={current === to && !filter ? "page" : undefined}
      onClick={(e) => {
        if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
          e.preventDefault();
          const same = current === to || window.location.hash === href || (to === "overview" && (window.location.hash === "" || window.location.hash === "#"));
          go(to, filter ?? "all");
          if (same) window.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
        }
      }}
    >
      {label}
    </a>
  );
}

export function InkHeader({ current, go, account }: { current: Route; go: Navigate; account?: ReactNode }) {
  const { config: launchConfig, serverNow: launchNow, status: launchStatus } = useLaunchSync();
  const launchDisplay = deriveLaunchDisplay(launchConfig, launchNow);
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLElement>(null);
  useEffect(() => { setOpen(false); }, [current]);
  // Same-route hash changes (view filters, Back/Forward) do not
  // change `current`, so the mobile menu survived them (reaudit 14).
  useEffect(() => {
    const onHashChange = () => setOpen(false);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!header.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); btn.current?.focus(); }
    };
    // Matches the 64em nav-collapse breakpoint in InkShell.css (em, so
    // zoom/text scaling count): above it the inline nav returns.
    const desktop = matchMedia("(min-width: 64.0625em)");
    const resize = () => { if (desktop.matches) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", esc);
    desktop.addEventListener("change", resize);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", esc);
      desktop.removeEventListener("change", resize);
    };
  }, [open ]);
  const visit: Navigate = (to, f) => { setOpen(false); go(to, f); };
  const onScanner = current === "scanner";
  return (
    <header ref={header} className="is-header">
      <a
        href="#overview"
        aria-label="InkSentinel home"
        onClick={(e) => {
          if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
            e.preventDefault();
            visit("overview");
            if (current === "overview") window.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
          }
        }}
      >
        <Brand />
      </a>
      <nav id="is-links" aria-label="Main" data-open={open}>
        {nav.map(([to, label]) => to === "token" ? (
          <a key={to} href="#token" className="is-token-link"
            aria-current={current === "token" ? "page" : undefined}
            onClick={(e) => {
              if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                e.preventDefault(); visit("token");
              }
            }}>
            Token <span className="is-soon">{launchStatus === "loading" ? "Loading" : launchDisplay.headerLabel}</span>
          </a>
        ) : (
          <Link key={to} to={to} label={label} go={visit} current={current} />
        ))}
      </nav>
      <div className="is-actions">
      {/* Token status stays visible outside the mobile menu, beside
          the account controls. Pending only: no contract or buy link. */}
      <TokenHeaderControl onSeeUtility={(s) => goTokenSection(visit, s)} />
      {account}
      <ThemeToggle />
      {onScanner ? (
        <span className="is-network">Ink <small>57073</small></span>
      ) : (
        <a
          href="#scanner"
          className="is-solid"
          onClick={(e) => {
            if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
              e.preventDefault();
              visit("scanner");
            }
          }}
        >
          Open scanner
          <svg className="is-arrow" aria-hidden="true" viewBox="0 0 24 24">
            <path d="M3 12h17m-7-7 7 7-7 7" stroke="currentColor" strokeWidth="1.8" fill="none" />
          </svg>
        </a>
      )}
      <button
        ref={btn}
        type="button"
        className="is-menu"
        aria-label={open ? "Close menu" : "Open menu"}
        aria-expanded={open}
        aria-controls="is-links"
        onClick={() => setOpen(!open)}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" stroke="currentColor" strokeWidth="1.8" fill="none">
          <path d={open ? "M5 5L19 19M5 19L19 5" : "M3 7H21M3 12H21M3 17H21"} />
        </svg>
      </button>
      </div>
    </header>
  );
}

type FooterLink =
  | { label: string; to: Route; filter?: "all" | "new" | "watchlist" }
  | { label: string; href: string };

function FooterGroup({
  title, links, go, mobile,
}: {
  title: string;
  links: FooterLink[];
  go: Navigate;
  mobile: boolean;
}) {
  const items = links.map((link) => "href" in link ? (
    <a key={link.label} href={link.href} target="_blank" rel="noreferrer">
      {link.label} <External />
    </a>
  ) : (
    <Link key={link.label} to={link.to} label={link.label} go={go} filter={link.filter} />
  ));
  if (mobile) {
    return (
      <details className="is-group">
        <summary>{title}</summary>
        <div className="is-group-links">{items}</div>
      </details>
    );
  }
  return (
    <section className="is-group" aria-label={title}>
      <h2>{title}</h2>
      <div className="is-group-links">{items}</div>
    </section>
  );
}

export function InkFooter({
  go, showWatchlist = false,
}: {
  go: Navigate;
  scanner?: boolean;
  showWatchlist?: boolean;
}) {
  const [mobile, setMobile] = useState(
    () => typeof matchMedia !== "undefined" && matchMedia("(max-width: 680px)").matches,
  );
  const [suspended, setSuspended] = useState(false);
  const artRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mq = matchMedia("(max-width: 680px)");
    const onChange = () => setMobile(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Suspend the wave drift offscreen or in a hidden tab.
  useEffect(() => {
    const el = artRef.current;
    if (!el) return;
    let visible = true;
    const sync = () => setSuspended(!visible || document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? true;
      sync();
    });
    observer.observe(el);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  const groups: { title: string; links: FooterLink[] }[] = [
    {
      title: "Product",
      links: [
        { label: "Launch scanner", to: "scanner" },
        { label: "New in 24h", to: "scanner", filter: "new" },
        ...(showWatchlist
          ? [{ label: "Watchlist", to: "scanner", filter: "watchlist" } as FooterLink]
          : []),
        { label: "Token & pricing", to: "token" },
      ],
    },
    {
      title: "Intelligence",
      links: [
        { label: "Hook Monitor", to: "monitor" },
        { label: "Sentinel Alerts", to: "alerts" },
        { label: "Risk Timeline: pick a launch", to: "scanner" },
      ],
    },
    {
      title: "Resources",
      links: [
        { label: "Methodology & weights", to: "methodology" },
        { label: "Hookit docs", href: "https://www.hookit.fun/docs" },
        { label: "Ink explorer", href: "https://explorer.inkonchain.com/" },
      ],
    },
    {
      title: "Company",
      links: [
        { label: "Overview", to: "overview" },
        { label: "Privacy policy", to: "privacy" },
        { label: "Terms of use", to: "terms" },
      ],
    },
  ];

  return (
    <footer className="is-footer">
      <div className="is-footinner">
        <TokenFooterGroup onSeeUtility={(s) => goTokenSection(go, s)} />
        <div className="is-links">
          <div className="is-footbrand">
            <Brand />
            <p>Independent risk intelligence for Hookit launches on Ink.</p>
            <p className="is-footnote">Published weights. No paid scores.</p>
            <div className="is-socials" aria-label="InkSentinel socials">
              <a href="https://x.com/InkSentinel_" target="_blank" rel="noreferrer" aria-label="InkSentinel on X">
                <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M18.9 2H22l-6.8 7.8L23.2 22h-6.3l-4.9-6.4L6.4 22H3.3l7.3-8.3L1.2 2h6.4l4.4 5.9L18.9 2Zm-1.1 18h1.7L7 3.8H5.2L17.8 20Z"/></svg>
              </a>
              {/* No Telegram destination yet: inactive label, not a
                  homepage link pretending to be one. */}
              <span className="is-social-soon" role="img"
                aria-label="InkSentinel Telegram coming soon"
                title="Telegram coming soon">
                <Send aria-hidden size={19} />
              </span>
            </div>
          </div>
          <div className="is-groups">
            {groups.map((group) => (
              <FooterGroup key={group.title} {...group} go={go} mobile={mobile} />
            ))}
          </div>
        </div>
        <div className="is-end">
          <span>
            © {new Date().getFullYear()} InkSentinel
          </span>
          <button
            type="button"
            className="is-top"
            onClick={() => window.scrollTo({
              top: 0,
              behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
            })}
          >
            Back to top ↑
          </button>
        </div>
      </div>
      {/* Artwork layer sits outside the padded text grid and is clipped
          only by the footer panel, so contours fill the full width with
          no hard cutoff at any point in the loop (Status kit). */}
      <div
        ref={artRef}
        className="is-art"
        data-paused={suspended || undefined}
        aria-hidden="true"
      >
        <FooterArt />
      </div>
    </footer>
  );
}
