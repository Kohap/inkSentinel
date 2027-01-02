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
const decoded = new Set<string>();
// Bounded in-memory stores (reaudit 13): a long session paging the
// board must not accumulate every logo data URL it ever saw.
// Oldest entries evict first; an evicted logo simply refetches.
const waiters = new Map<string, Set<() => void>>();
const CACHE_MAX = 300;
const DECODED_MAX = 300;
function setCache(address: string, url: string | null) {
  if (cache.has(address)) cache.delete(address);
  cache.set(address, url);
  while (cache.size > CACHE_MAX) {
    // Never evict a logo with a mounted waiter (reaudit 14): the
    // mounted row would fall back to its monogram and, with no
    // effect re-run, never refetch. If every entry is mounted the
    // cache simply runs over the cap until rows unmount.
    let evicted = false;
    for (const key of cache.keys()) {
      if (waiters.get(key)?.size) continue;
      cache.delete(key);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
}
function addDecoded(url: string) {
  if (decoded.has(url)) decoded.delete(url);
  decoded.add(url);
  while (decoded.size > DECODED_MAX) {
    const oldest = decoded.values().next().value;
    if (oldest === undefined) break;
    decoded.delete(oldest);
  }
}
const SESSION_KEY = "inksentinel-token-logos-v1";
const SESSION_MAX_BYTES = 1_500_000;
const DATA_URL_RE = /^data:image\/(webp|png|jpeg|gif);base64,[A-Za-z0-9+/=]+$/;

// Hydrate from the previous page in this tab so returning to the
// scanner paints logos immediately instead of refetching data URLs.
try {
  const raw = sessionStorage.getItem(SESSION_KEY);
  if (raw && raw.length <= SESSION_MAX_BYTES) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    // Persisted newest-first; hydrate oldest-first so Map order
    // keeps true recency for eviction.
    for (const [address, url] of Object.entries(parsed).reverse()) {
      if (/^0x[0-9a-f]{40}$/.test(address) && typeof url === "string" && DATA_URL_RE.test(url)) {
        setCache(address, url);
      }
    }
  }
} catch { /* storage unavailable: in-memory cache still works */ }

function persistCache() {
  try {
    const entries: Record<string, string> = {};
    let bytes = 2;
    // Newest first (reaudit 14): when the byte budget cuts the
    // list, the logos most recently seen are the ones kept.
    for (const [address, url] of [...cache].reverse()) {
      if (!url) continue;
      bytes += address.length + url.length + 6;
      if (bytes > SESSION_MAX_BYTES) break;
      entries[address] = url;
    }
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(entries));
  } catch { /* quota/private mode: ignore */ }
}

function preload(url: string) {
  if (decoded.has(url)) return;
  const img = new Image();
  img.decoding = "async";
  img.src = url;
  void img.decode().then(() => addDecoded(url)).catch(() => {});
}
const attempts = new Map<string, number>();
let pending = new Set<string>();
let scheduled = false;

function notify(address: string) {
  const set = waiters.get(address);
  if (!set) return;
  // Waiters stay registered for the component lifetime (reaudit
  // 14) so eviction can protect mounted logos; cleanup removes
  // them. Deleting here also leaked the set identity cleanup
  // later tried to prune.
  for (const fn of [...set]) fn();
}

async function flush() {
  scheduled = false;
  const batch = [...pending];
  pending = new Set();
  for (let i = 0; i < batch.length; i += 60) {
    const chunk = batch.slice(i, i + 60);
    const retrying = new Set<string>();
    try {
      const { logos } = await api.getTokenLogos({ addresses: chunk });
      const seen = new Set<string>();
      for (const { address: rawAddress, url } of logos) {
        // Cache keys are lowercase everywhere (reaudit 13): a
        // checksummed address in the response previously cached
        // under a key no lookup ever used, so the logo refetched
        // forever and the row stayed a monogram.
        const address = typeof rawAddress === "string"
          ? rawAddress.toLowerCase() : "";
        // Never trust an API-supplied URL blindly: data:image or a
        // same-origin path only, so a poisoned response cannot make
        // the browser contact a third party.
        // "/\evil.example" resolves cross-origin under WHATWG URL
        // parsing, so a prefix check is not enough: parse and
        // require same origin, reject backslashes outright.
        const sameOriginPath = typeof url === "string"
          && url.startsWith("/") && !url.includes("\\")
          && (() => {
            try {
              return new URL(url, window.location.origin).origin
                === window.location.origin;
            } catch { return false; }
          })();
        const safe = typeof url === "string"
          && (DATA_URL_RE.test(url) || sameOriginPath)
          ? url : null;
        if (!address) continue;
        setCache(address, safe);
        attempts.delete(address);
        if (safe) preload(safe);
        seen.add(address);
      }
      persistCache();
      for (const address of chunk) {
        if (!seen.has(address)) setCache(address, null);
        attempts.delete(address);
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
          setCache(address, null);
          attempts.delete(address);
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
  if (!scheduled) {
    scheduled = true;
    // Effects from one render commit run synchronously, so a
    // microtask still batches the whole visible page with no
    // artificial 40ms wait before the request starts.
    queueMicrotask(() => void flush());
  }
}

function useTokenLogo(address: string): string | null {
  const key = address.toLowerCase();
  const [, setTick] = useState(0);
  useEffect(() => {
    const fn = () => setTick((t) => t + 1);
    const set = waiters.get(key) ?? new Set();
    set.add(fn);
    waiters.set(key, set);
    // Register before the cache check (reaudit 15): a logo mounted
    // from cache (hydrated or fetched earlier) previously had no
    // waiter, so eviction could drop it under a mounted row, which
    // then fell back to the monogram and never refetched.
    if (cache.has(key)) {
      // The batch may have resolved between render and effect;
      // without a tick the monogram would stick despite the logo
      // being cached.
      setTick((t) => t + 1);
    } else {
      requestLogo(key);
    }
    return () => {
      set.delete(fn);
      if (set.size === 0 && waiters.get(key) === set) waiters.delete(key);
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

export function TokenLogo({ address, ticker, size = 36, className = "", priority = false }: {
  address: string;
  ticker: string;
  size?: number;
  className?: string;
  /** Above-the-fold rows and the detail header load eagerly. */
  priority?: boolean;
}) {
  const url = useTokenLogo(address);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [bg, fg] = monogram(address);
  const initials =
    ticker.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
  const showImg = url !== null && failedUrl !== url;
  const ready = url !== null && (loadedUrl === url || decoded.has(url));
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
          loading={priority ? "eager" : "lazy"}
          fetchPriority={priority ? "high" : "low"}
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onLoad={() => { addDecoded(url); setLoadedUrl(url); }}
          onError={() => setFailedUrl(url)}
          className="absolute inset-0 h-full w-full object-cover transition-opacity duration-150 ease-out"
          style={{ opacity: ready ? 1 : 0 }}
        />
      )}
    </span>
  );
}
