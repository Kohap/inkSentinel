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
}

export interface AuthUser {
  id: string;
  email: string;
}

export class Db {
  private base: string;
  private serviceKey: string;
  private anonKey: string;

  constructor(env: Env) {
    this.base = (env.SUPABASE_URL ?? "").replace(/\/$/, "");
    this.serviceKey = env.SUPABASE_SERVICE_ROLE_KEY ?? "";
    this.anonKey = env.SUPABASE_ANON_KEY ?? "";
    if (!this.base || !this.serviceKey || !this.anonKey) {
      throw new Error(
        "Server is not configured: set SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY in Cloudflare Pages secrets.",
      );
    }
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      apikey: this.serviceKey,
      authorization: `Bearer ${this.serviceKey}`,
      "content-type": "application/json",
      ...extra,
    };
  }

  private async request(
    path: string,
    init: RequestInit = {},
  ): Promise<unknown> {
    const res = await fetch(`${this.base}${path}`, {
      ...init,
      signal: AbortSignal.timeout(20_000),
      headers: { ...this.headers(), ...(init.headers ?? {}) },
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const message = data && typeof data === "object"
        && typeof (data as { message?: unknown }).message === "string"
        ? (data as { message: string }).message
        : `Database request failed (${res.status}).`;
      throw new Error(message);
    }
    return data;
  }

  /** Paginated select; returns every matching row. */
  async selectAll<T = Record<string, unknown>>(
    table: string,
    query: string,
  ): Promise<T[]> {
    const rows: T[] = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await this.request(
        `/rest/v1/${table}?${query}&limit=1000&offset=${offset}`,
      ) as T[];
      rows.push(...page);
      if (page.length < 1000) return rows;
    }
  }

  async select<T = Record<string, unknown>>(
    table: string,
    query: string,
  ): Promise<T[]> {
    return await this.request(`/rest/v1/${table}?${query}`) as T[];
  }

  /** One page plus the exact total (PostgREST count=exact). */
  async selectPage<T = Record<string, unknown>>(
    table: string,
    query: string,
  ): Promise<{ rows: T[]; total: number }> {
    const res = await fetch(`${this.base}/rest/v1/${table}?${query}`, {
      signal: AbortSignal.timeout(20_000),
      headers: { ...this.headers(), prefer: "count=exact" },
    });
    const data = await res.json().catch(() => null) as T[] | null;
    if (!res.ok || !Array.isArray(data)) {
      throw new Error(`Database request failed (${res.status}).`);
    }
    const range = res.headers.get("content-range") ?? "";
    const total = Number(range.split("/")[1] ?? data.length);
    return { rows: data, total: Number.isFinite(total) ? total : data.length };
  }

  async insert<T = Record<string, unknown>>(
    table: string,
    rows: Record<string, unknown> | Record<string, unknown>[],
  ): Promise<T[]> {
    return await this.request(`/rest/v1/${table}`, {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: JSON.stringify(rows),
    }) as T[];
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

  async rpc<T = unknown>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    return await this.request(`/rest/v1/rpc/${fn}`, {
      method: "POST",
      body: JSON.stringify(args),
    }) as T;
  }

  // ---------------------------------------------------------- Supabase Auth

  private async authRequest(
    path: string,
    init: RequestInit = {},
    bearer?: string,
  ): Promise<{ status: number; data: Record<string, unknown> | null }> {
    const res = await fetch(`${this.base}/auth/v1${path}`, {
      ...init,
      signal: AbortSignal.timeout(20_000),
      headers: {
        apikey: this.anonKey,
        "content-type": "application/json",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(init.headers ?? {}),
      },
    });
    const data = await res.json().catch(() => null) as
      | Record<string, unknown>
      | null;
    return { status: res.status, data };
  }

  async signUp(email: string, password: string): Promise<{
    accessToken: string | null;
    email: string;
  }> {
    const { status, data } = await this.authRequest("/signup", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    if (status >= 400 || !data) {
      const msg = String(data?.msg ?? data?.message ?? "");
      if (/already|exists|registered/i.test(msg)) {
        throw new Error("An account with this email already exists. Sign in instead.");
      }
      throw new Error(msg || "Sign-up failed. Try again.");
    }
    const user = (data.user ?? data) as Record<string, unknown>;
    return {
      accessToken: typeof data.access_token === "string" ? data.access_token : null,
      email: String(user.email ?? email),
    };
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
      throw new Error("Email or password is incorrect.");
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
    const res = await fetch(`${this.base}/auth/v1/admin/users`, {method:"POST",signal:AbortSignal.timeout(20000),headers:this.headers(),body:JSON.stringify({email,password,email_confirm:true})});
    const data:any=await res.json().catch(()=>null);
    if(!res.ok||!data?.id) throw new Error("Account setup failed.");
    return String(data.id);
  }
  async adminSetPassword(userId: string, password: string): Promise<void> {
    const res = await fetch(`${this.base}/auth/v1/admin/users/${userId}`, {method:"PUT",signal:AbortSignal.timeout(20000),headers:this.headers(),body:JSON.stringify({password})});
    if(!res.ok) throw new Error("Account setup failed.");
  }
  async recoverPassword(email: string): Promise<void> {
    await this.authRequest("/recover", {
      method: "POST",
      body: JSON.stringify({ email, redirect_to: "https://inksentinel.xyz/" }),
    });
  }

  async signOut(accessToken: string): Promise<void> {
    await this.authRequest("/logout", { method: "POST" }, accessToken)
      .catch(() => undefined);
  }

  async changePassword(accessToken: string, password: string): Promise<void> {
    const { status, data } = await this.authRequest("/user", {
      method: "PUT",
      body: JSON.stringify({ password }),
    }, accessToken);
    if (status >= 400) {
      throw new Error(String(data?.msg ?? data?.message ?? "Password change failed."));
    }
  }

  /** Admin delete (service role): removes the Auth user; private
   *  rows cascade via foreign keys. */
  async deleteUser(userId: string): Promise<void> {
    const res = await fetch(`${this.base}/auth/v1/admin/users/${userId}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(20_000),
      headers: {
        apikey: this.serviceKey,
        authorization: `Bearer ${this.serviceKey}`,
      },
    });
    if (!res.ok && res.status !== 404) {
      throw new Error("Account deletion failed. Your data is unchanged.");
    }
  }
}

export function eq(column: string, value: string | number | boolean): string {
  return `${column}=eq.${encodeURIComponent(String(value))}`;
}

export function inList(column: string, values: string[]): string {
  const list = values.map((v) => `"${v.replace(/"/g, "")}"`).join(",");
  return `${column}=in.(${encodeURIComponent(list)})`;
}
