// Token logos, loaded safely: the server resolves each launch's
// creator-supplied IPFS logo into this Space's own blob storage
// (see server/src/logos.ts), so the browser only ever loads an
// own-origin image, never Hookit, IPFS gateways or creator URLs.
// Until a logo resolves (or when a launch has none), the deterministic
// monogram tile shows, so rows never shift or flash empty.
//
// Requests batch: every TokenLogo mounted in the same tick shares one
// getTokenLogos call, and results cache for the session.

import { useEffect, useState, type CSSProperties } from "react";
import { api } from "./api";

const cache = new Map<string, string | null>();
const waiters = new Map<string, Set<() => void>>();
const attempts = new Map<string, number>();
let pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

function notify(address: string) {
  const set = waiters.get(address);
  if (!set) return;
  waiters.delete(address);
  for (const fn of set) fn();
}

async function flush() {
  timer = null;
  const batch = [...pending];
  pending = new Set();
  for (let i = 0; i < batch.length; i += 60) {
    const chunk = batch.slice(i, i + 60);
    const retrying = new Set<string>();
    try {
      const { logos } = await api.getTokenLogos({ addresses: chunk });
      const seen = new Set<string>();
      for (const { address, url } of logos) {
        cache.set(address, url);
        seen.add(address);
      }
      for (const address of chunk) {
        if (!seen.has(address)) cache.set(address, null);
      }
    } catch {
      // Logo loading must never break the board: monograms stay. A
      // transport failure is not cached as "no logo" for the whole
      // session; retry a bounded number of times instead.
      for (const address of chunk) {
        const n = (attempts.get(address) ?? 0) + 1;
        attempts.set(address, n);
        if (n < 3) {
          retrying.add(address);
          window.setTimeout(() => requestLogo(address), 5_000 * n);
        } else {
          cache.set(address, null);
        }
      }
    }
    // Keep waiters registered for addresses that will retry, so the
    // eventual result still reaches mounted logos.
    for (const address of chunk) if (!retrying.has(address)) notify(address);
  }
}

function requestLogo(address: string) {
  if (cache.has(address) || pending.has(address)) return;
  pending.add(address);
  if (!timer) timer = setTimeout(() => void flush(), 40);
}

function useTokenLogo(address: string): string | null {
  const key = address.toLowerCase();
  const [, setTick] = useState(0);
  useEffect(() => {
    // The batch may have resolved between render and effect; without a
    // tick the monogram would stick despite the logo being cached.
    if (cache.has(key)) { setTick((t) => t + 1); return; }
    const fn = () => setTick((t) => t + 1);
    const set = waiters.get(key) ?? new Set();
    set.add(fn);
    waiters.set(key, set);
    requestLogo(key);
    return () => {
      set.delete(fn);
    };
  }, [key]);
  return cache.get(key) ?? null;
}

const MONOGRAM: [string, string][] = [
  ["#ede6fd", "#5831a9"], ["#e3ecfd", "#2c4f9e"], ["#dcf3e8", "#11664e"],
  ["#fdeeda", "#9a5a12"], ["#eceaf0", "#4c4658"], ["#fbe3ee", "#9c2b5e"],
  ["#e0f2f1", "#14665e"], ["#f3e8fd", "#6b21a8"],
];

function monogram(address: string): [string, string] {
  let h = 0;
  for (let i = 2; i < address.length; i++) h = (h * 31 + address.charCodeAt(i)) >>> 0;
  return MONOGRAM[h % MONOGRAM.length] ?? MONOGRAM[0]!;
}

export function TokenLogo({ address, ticker, size = 36, className = "" }: {
  address: string;
  ticker: string;
  size?: number;
  className?: string;
}) {
  const url = useTokenLogo(address);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [bg, fg] = monogram(address);
  const initials =
    ticker.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
  const showImg = url !== null && failedUrl !== url;
  return (
    <span
      aria-hidden
      className={`tok-logo relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full ${className}`}
      style={{
        // --tok-size lets Preview.css shrink scanner logos at its
        // breakpoints exactly as it did the monogram tile.
        "--tok-size": `${size}px`,
        width: "var(--tok-size)", height: "var(--tok-size)",
        background: bg, color: fg,
        fontFamily: "var(--font-display)", fontWeight: 600,
        fontSize: "max(10px, calc(var(--tok-size) * 0.38))",
        letterSpacing: "-0.06em",
      } as CSSProperties}
    >
      {initials}
      {showImg && (
        <img
          src={url}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onLoad={() => setLoadedUrl(url)}
          onError={() => setFailedUrl(url)}
          className="absolute inset-0 h-full w-full object-cover transition-opacity duration-150 ease-out"
          style={{ opacity: loadedUrl === url ? 1 : 0 }}
        />
      )}
    </span>
  );
}
