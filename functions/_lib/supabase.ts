// Server-side Supabase access for Pages Functions. The service-role
// key lives only in Cloudflare Pages secrets (and GitHub Actions
// secrets for refresh); it is never sent to the browser. Private
// rows are always filtered by the verified user id in handlers, and
// RLS (supabase/migrations) is the second wall.

export interface Env {
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  GITHUB_REFRESH_TOKEN?: string;
  GITHUB_REPO?: string;
  PRIVY_APP_ID?: string;
  /** Independent token kill switch; only exact "true" enables. Default OFF. */
  TOKEN_UTILITY_ENABLED?: string;
  /** Comma-separated admin user ids for token review; unset = no admin. */
  TOKEN_ADMIN_USER_IDS?: string;
  /** Alert outbox host switch; only exact "true" enables. Default OFF. */
  ALERT_OUTBOX_ENABLED?: string;
  /** Pro kill switch; "true" (any case, trimmed) pauses Pro. */
  INKSENTINEL_PRO_PAUSED?: string;
  /** Owner approvals for opening burns / monthly fallback /
   *  changing the official contract via launch admin. Exact
   *  "true" only; unset blocks (reaudit 5, self-asserted
   *  evidence must not open these alone). */
  INKSENTINEL_BURNS_APPROVED?: string;
  INKSENTINEL_FALLBACK_APPROVED?: string;
  INKSENTINEL_CONTRACT_CHANGE_APPROVED?: string;
}

export interface AuthUser {
  id: string;
  email: string;
}

/** Stream-read an upstream body with a hard byte cap (reaudit 13):
 *  abort as soon as the body passes the cap instead of buffering
 *  an unbounded text()/json(). Returns null on breach (body
 *  cancelled); a bodyless response reads as empty bytes so
 *  return=minimal writes stay distinguishable from a breach.
 *  Callers convert null to their existing generic error. */
export async function readCappedBody(
  res: Response, cap: number,
): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > cap) {
    await res.body.cancel().catch(() => undefined);
    return null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) { buf.set(chunk, off); off += chunk.length; }
  return buf;
}

/** Parse a capped body as JSON; null on breach, empty or invalid. */
export async function readCappedJson(
  res: Response, cap: number,
): Promise<unknown> {
  const buf = await readCappedBody(res, cap);
  if (!buf || buf.length === 0) return null;
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as unknown;
  } catch { return null; }
}

/** Validate a Supabase base URL before the service-role key is
 *  sent to it: https origin only (http for loopback dev), no
 *  credentials, path, query or hash. Shared by Db and the
 *  refresh/indexer scripts (reaudit 13). Returns the trimmed
 *  origin without a trailing slash. */
export function validateSupabaseOrigin(raw: string): string {
  const base = raw.replace(/\/$/, "");
  let parsed: URL;
  try { parsed = new URL(base); } catch {
    throw new Error("Server is not configured: SUPABASE_URL is not a valid URL.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if ((parsed.protocol !== "https:" && !(local && parsed.protocol === "http:"))
      || parsed.username || parsed.password || parsed.search || parsed.hash
      || (parsed.pathname !== "" && parsed.pathname !== "/")) {
    throw new Error("Server is not configured: SUPABASE_URL must be an https origin.");
  }
  return base;
}

const POSTGREST_CAP = 32 * 1024 * 1024;
const AUTH_CAP = 64 * 1024;

// Isolate-local 30s cache for heavy read RPCs: health_summary
// groups every snapshot bucket and was called 2-3x per request,
// intermittently timing out on launch night (2026-12-29).
const readRpcCache = new Map<string, { at: number; value: unknown }>();
const readRpcInflight = new Map<string, Promise<unknown>>();

export class Db {
  // ECMAScript #private, not TS-private: TS-private fields are
  // enumerable own properties and serialize with JSON.stringify,
  // which once put the service-role key in an API response.
  #base: string;
  #serviceKey: string;
  #anonKey: string;

  constructor(env: Env) {
    const rawBase = (env.SUPABASE_URL ?? "").replace(/\/$/, "");
    this.#serviceKey = env.SUPABASE_SERVICE_ROLE_KEY ?? "";
    this.#anonKey = env.SUPABASE_ANON_KEY ?? "";
    if (!rawBase || !this.#serviceKey || !this.#anonKey) {
      throw new Error(
        "Server is not configured: set SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY in Cloudflare Pages secrets.",
      );
    }
    // The service-role key is sent to this origin on every call:
    // refuse plaintext or credentialed URLs so a misconfigured env
    // cannot leak it over http or to a lookalike host shape.
    this.#base = validateSupabaseOrigin(rawBase);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      apikey: this.#serviceKey,
      authorization: `Bearer ${this.#serviceKey}`,
      "content-type": "application/json",
      ...extra,
    };
  }

  private async request(
    path: string,
    init: RequestInit = {},
    retryRead = false,
  ): Promise<unknown> {
    // Launch-night resilience (2026-12-29): heavy read RPCs
    // (health_summary/board_stats) intermittently timed out under
    // load and took Radar/monitor down with them. Retry only
    // idempotent reads (GET selects + named read RPCs), never
    // writes: a retried write could duplicate or double-apply.
    const attempts = retryRead ? 2 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(`${this.#base}${path}`, {
          ...init,
          // The service-role key rides a custom header fetch does
          // not strip on cross-origin redirect: never follow one.
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
          headers: { ...this.headers(), ...(init.headers ?? {}) },
        });
        // Bounded body (reaudit 13): a poisoned/huge PostgREST
        // response must not buffer without limit in the isolate.
        // Breach reads as the generic database error and, via the
        // catch below, is never retried.
        const buf = await readCappedBody(res, POSTGREST_CAP);
        if (!buf) throw new Error("Database request failed.");
        let data: unknown = null;
        try {
          data = buf.length
            ? JSON.parse(new TextDecoder().decode(buf)) : null;
        } catch {
          data = null;
        }
        if (!res.ok) {
          if (attempt < attempts && (res.status === 429 || res.status >= 500)) {
            await new Promise((r) => setTimeout(r, 300 * attempt));
            continue;
          }
          // Never forward the PostgREST message: it carries schema,
          // constraint and sometimes row detail to unauthenticated
          // callers of public actions.
          throw new Error("Database request failed.");
        }
        return data;
      } catch (err) {
        if (attempt >= attempts) throw err;
        if (err instanceof Error && err.message === "Database request failed.") throw err;
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
  }

  /** Paginated select; returns every matching row. Pages after a
   *  full first page fetch in parallel batches: sequential paging
   *  put Monitor/Radar at 8-16s live (9 snapshot pages + 5 launch
   *  pages), past the 15s client timeout, so scanner data read as
   *  not loading (2026-12-30). Small tables keep the single fetch;
   *  row order is preserved by offset assembly. */
  async selectAll<T = Record<string, unknown>>(
    table: string,
    query: string,
  ): Promise<T[]> {
    // Deterministic order is mandatory (reaudit 14): offset
    // pagination over an unordered query can duplicate or drop
    // rows between pages whenever Postgres picks a different
    // plan or rows move, silently corrupting every caller that
    // trusts the scan as complete. Callers order by a unique
    // key (primary key or a tie-broken sort). Fail generic,
    // like every other database failure here.
    if (!/(?:^|&)order=[^&]+/.test(query))
      throw new Error("Database request failed.");
    // Hard ceiling: 50 pages / 50,000 rows. Every legitimate caller
    // is far below this (board ~5k launches, snapshots bounded by
    // retention, private rows capped per account); past it the query
    // is a bug or an attack, and paging forever is the DoS.
    const MAX_PAGES = 50;
    const pageAt = (offset: number) => this.request(
      `/rest/v1/${table}?${query}&limit=1000&offset=${offset}`,
      {}, true,
    ) as Promise<T[]>;
    // Exact count on the first page: blind parallel batches fired
    // up to 8 empty-page probes past the end of every large table
    // (9k snapshots = a second batch of 8 empty pages), doubling
    // DB load on the exact requests that were already slowest.
    const firstPage = await this.selectPage<T>(
      table, `${query}&limit=1000&offset=0`);
    const first = firstPage.rows;
    const total = firstPage.total;
    // Truncation validation (reaudit 12, mirroring the refresh
    // job's expectPage): a short first page beside a larger exact
    // total, a short later page, or a collected count that does
    // not match the total is a truncated scan, never a result.
    if (!Number.isInteger(total) || total < 0
        || total > MAX_PAGES * 1000)
      throw new Error("Database request failed.");
    if (first.length < 1000) {
      if (first.length !== total)
        throw new Error("Database request failed.");
      return first;
    }
    const offsets: number[] = [];
    for (let o = 1000; o < total; o += 1000) offsets.push(o);
    const rows: T[] = [...first];
    for (let i = 0; i < offsets.length; i += 8) {
      const batch = offsets.slice(i, i + 8);
      const pages = await Promise.all(batch.map((o) => pageAt(o)));
      pages.forEach((page, j) => {
        const expected = Math.min(1000, total - batch[j]!);
        if (!Array.isArray(page) || page.length !== expected)
          throw new Error("Database request failed.");
        rows.push(...page);
      });
    }
    if (rows.length !== total)
      throw new Error("Database request failed.");
    return rows;
  }

  async select<T = Record<string, unknown>>(
    table: string,
    query: string,
  ): Promise<T[]> {
    const data = await this.request(`/rest/v1/${table}?${query}`, {}, true);
    // A 200 with invalid/empty JSON previously returned null and
    // crashed callers opaquely (reaudit 16).
    if (!Array.isArray(data)) throw new Error("Database request failed.");
    return data as T[];
  }

  /** One page plus the exact total (PostgREST count=exact). */
  async selectPage<T = Record<string, unknown>>(
    table: string,
    query: string,
  ): Promise<{ rows: T[]; total: number }> {
    let res: Response | null = null;
    let data: T[] | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        res = await fetch(`${this.#base}/rest/v1/${table}?${query}`, {
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
          headers: { ...this.headers(), prefer: "count=exact" },
        });
        const buf = await readCappedBody(res, POSTGREST_CAP);
        // Cap breach is deterministic: fail, never re-download.
        if (!buf) { data = null; break; }
        try {
          data = buf.length
            ? JSON.parse(new TextDecoder().decode(buf)) as T[] : null;
        } catch { data = null; }
        if (res.ok && Array.isArray(data)) break;
        if (attempt === 2 || !(res.status === 429 || res.status >= 500)) break;
      } catch { if (attempt === 2) break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!res?.ok || !Array.isArray(data)) {
      throw new Error("Database request failed.");
    }
    // count=exact was requested, so a missing or malformed
    // Content-Range total means the count is unknown. Falling
    // back to the page length silently truncated every caller
    // that trusted the total (reaudit 12); fail instead.
    const range = res.headers.get("content-range") ?? "";
    const totalText = range.split("/")[1] ?? "";
    const total = /^\d+$/.test(totalText) ? Number(totalText) : NaN;
    if (!Number.isInteger(total) || total < data.length) {
      throw new Error("Database request failed.");
    }
    return { rows: data, total };
  }

  async insert<T = Record<string, unknown>>(
    table: string,
    rows: Record<string, unknown> | Record<string, unknown>[],
  ): Promise<T[]> {
    const data = await this.request(`/rest/v1/${table}`, {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: JSON.stringify(rows),
    });
    if (!Array.isArray(data)) throw new Error("Database request failed.");
    return data as T[];
  }

  async upsert(
    table: string,
    rows: Record<string, unknown> | Record<string, unknown>[],
    onConflict: string,
  ): Promise<void> {
    await this.request(`/rest/v1/${table}?on_conflict=${onConflict}`, {
      method: "POST",
      headers: { prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(rows),
    });
  }

  async patch(
    table: string,
    query: string,
    values: Record<string, unknown>,
  ): Promise<void> {
    await this.request(`/rest/v1/${table}?${query}`, {
      method: "PATCH",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify(values),
    });
  }

  async delete(table: string, query: string): Promise<void> {
    await this.request(`/rest/v1/${table}?${query}`, {
      method: "DELETE",
      headers: { prefer: "return=minimal" },
    });
  }

  /** Delete and return the removed rows, so single-use records can
   *  prove this caller consumed the row (parallel replay loses). */
  async deleteReturning<T = Record<string, unknown>>(
    table: string, query: string,
  ): Promise<T[]> {
    const data = await this.request(`/rest/v1/${table}?${query}`, {
      method: "DELETE",
      headers: { prefer: "return=representation" },
    });
    if (!Array.isArray(data)) throw new Error("Database request failed.");
    return data as T[];
  }

  async rpc<T = unknown>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    const readRpc = fn === "board_stats" || fn === "health_summary";
    if (readRpc) {
      // Key by origin, function and arguments, and clone in and
      // out: callers mutate returned stats, and a shared cached
      // object let one request corrupt the next (reaudit 12).
      const key = `${this.#base}:${fn}:${JSON.stringify(args)}`;
      const hit = readRpcCache.get(key);
      if (hit && Date.now() - hit.at < 30_000)
        return structuredClone(hit.value) as T;
      const pending = readRpcInflight.get(key);
      if (pending)
        return pending.then((v) => structuredClone(v)) as Promise<T>;
      const promise = this.request(`/rest/v1/rpc/${fn}`, {
        method: "POST", body: JSON.stringify(args),
      }, true).then((value) => {
        readRpcCache.set(key, { at: Date.now(), value: structuredClone(value) });
        return value;
      }).finally(() => readRpcInflight.delete(key));
      readRpcInflight.set(key, promise);
      return promise.then((v) => structuredClone(v)) as Promise<T>;
    }
    return await this.request(`/rest/v1/rpc/${fn}`, {
      method: "POST", body: JSON.stringify(args),
    }, false) as T;
  }

  // ---------------------------------------------------------- Supabase Auth

  private async authRequest(
    path: string,
    init: RequestInit = {},
    bearer?: string,
  ): Promise<{ status: number; data: Record<string, unknown> | null }> {
    const res = await fetch(`${this.#base}/auth/v1${path}`, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      headers: {
        apikey: this.#anonKey,
        "content-type": "application/json",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(init.headers ?? {}),
      },
    });
    const data = await readCappedJson(res, AUTH_CAP) as
      | Record<string, unknown>
      | null;
    return { status: res.status, data };
  }

  async signIn(email: string, password: string): Promise<{
    accessToken: string;
    email: string;
  }> {
    const { status, data } = await this.authRequest(
      "/token?grant_type=password",
      { method: "POST", body: JSON.stringify({ email, password }) },
    );
    if (status >= 400 || !data || typeof data.access_token !== "string") {
      throw new Error("Account setup failed.");
    }
    const user = (data.user ?? {}) as Record<string, unknown>;
    return {
      accessToken: data.access_token,
      email: String(user.email ?? email),
    };
  }

  /** Verify an access token; null when invalid/expired. */
  async verifyUser(accessToken: string): Promise<AuthUser | null> {
    const { status, data } = await this.authRequest(
      "/user", { method: "GET" }, accessToken,
    );
    if (status >= 400 || !data || typeof data.id !== "string") return null;
    return { id: data.id, email: String(data.email ?? "") };
  }

  async adminCreateUser(email: string, password: string): Promise<string> {
    const res = await fetch(`${this.#base}/auth/v1/admin/users`, {method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),headers:this.headers(),body:JSON.stringify({email,password,email_confirm:true})});
    const data:any=await readCappedJson(res, AUTH_CAP);
    if(!res.ok||!data?.id) throw new Error("Account setup failed.");
    return String(data.id);
  }
  async adminSetPassword(userId: string, password: string): Promise<void> {
    const res = await fetch(`${this.#base}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {method:"PUT",redirect:"error",signal:AbortSignal.timeout(20000),headers:this.headers(),body:JSON.stringify({password})});
    await res.body?.cancel().catch(() => undefined);
    if(!res.ok) throw new Error("Account setup failed.");
  }
  async signOut(accessToken: string): Promise<void> {
    await this.authRequest("/logout", { method: "POST" }, accessToken)
      .catch(() => undefined);
  }

  /** Admin delete (service role): removes the Auth user; private
   *  rows cascade via foreign keys. */
  async deleteUser(userId: string): Promise<void> {
    const res = await fetch(`${this.#base}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: "DELETE",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      headers: {
        apikey: this.#serviceKey,
        authorization: `Bearer ${this.#serviceKey}`,
      },
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok && res.status !== 404) {
      throw new Error("Account deletion failed. Your data is unchanged.");
    }
  }
}

export function eq(column: string, value: string | number | boolean): string {
  return `${column}=eq.${encodeURIComponent(String(value))}`;
}

export function inList(column: string, values: string[]): string {
  const list = values.map((v) => `"${v.replace(/["\\]/g, "")}"`).join(",");
  return `${column}=in.(${encodeURIComponent(list)})`;
}
