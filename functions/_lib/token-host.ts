// Server-only token host (staging gap fix). Unifies official_token_registry
// (shared/radar OfficialToken / its DB row) with token_utility_registry
// (functions/_lib/token-utility TokenRegistry / its DB row) into one canonical,
// fail-closed view, and enforces grants + the admin transition guard around
// the existing pure transition(). Defaults: master switch OFF, registries
// pending, no contract/minimum. No network/secrets; every source is an
// injected adapter. Existing features must not call this module.
import { OFFICIAL_TOKEN_DEFAULT, type OfficialToken, type TokenState } from "../../shared/radar";
import {
  ALLOWED_FEATURES, PENDING_REGISTRY, PRO_BENEFITS, csvCell, descriptor, grantValid,
  quotaAllows, tokenUtilityEnabled, transition, units,
  type TokenRegistry, type TransitionCtx,
} from "./token-utility";

export type CanonicalMode = "pending" | "review" | "active" | "suspended";
const lower = (x: unknown): string | null =>
  typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x) && !/^0x0+$/.test(x) ? x.toLowerCase() : null;
const str = (x: unknown): string | null => typeof x === "string" && x.length > 0 ? x : null;
const int = (x: unknown): number | null => Number.isSafeInteger(x) ? (x as number) : null;

/** Accept an OfficialToken or an official_token_registry row (snake_case). */
export function normalizeOfficial(input: OfficialToken | Record<string, unknown> | null | undefined): OfficialToken {
  if (!input) return structuredClone(OFFICIAL_TOKEN_DEFAULT);
  const r = input as Record<string, unknown>;
  const states: TokenState[] = ["not_launched", "candidate", "awaiting_verification", "awaiting_approval", "active", "suspended"];
  return {
    state: states.includes(r.state as TokenState) ? (r.state as TokenState) : "not_launched",
    chainId: int(r.chainId ?? r.chain_id) ?? OFFICIAL_TOKEN_DEFAULT.chainId,
    contract: lower(r.contract), creator: lower(r.creator), factory: lower(r.factory),
    launchTx: str(r.launchTx ?? r.launch_tx), decimals: int(r.decimals), symbol: str(r.symbol),
    thresholdRaw: str(r.thresholdRaw ?? r.threshold_raw),
    version: int(r.version) ?? 1,
    verifiedAt: typeof (r.verifiedAt ?? r.verified_at) === "number" ? (r.verifiedAt ?? r.verified_at) as number : null,
    affiliation: str(r.affiliation) ?? OFFICIAL_TOKEN_DEFAULT.affiliation,
  };
}
/** Accept a TokenRegistry or a token_utility_registry row (same field names). */
export function normalizeUtility(input: TokenRegistry | Record<string, unknown> | null | undefined): TokenRegistry {
  if (!input) return structuredClone(PENDING_REGISTRY);
  const r = input as Record<string, unknown>;
  const modes = ["pending", "review", "active", "suspended"];
  return {
    chain: int(r.chain) ?? PENDING_REGISTRY.chain,
    mode: modes.includes(r.mode as string) ? (r.mode as TokenRegistry["mode"]) : "pending",
    revision: int(r.revision) ?? 0,
    candidate: (r.candidate as TokenRegistry["candidate"]) ?? null,
    policy: (r.policy as TokenRegistry["policy"]) ?? null,
    approval: (r.approval as TokenRegistry["approval"]) ?? null,
  };
}
const officialMode = (s: TokenState): CanonicalMode =>
  s === "not_launched" ? "pending" : s === "active" ? "active" : s === "suspended" ? "suspended" : "review";

export interface CanonicalTokenView {
  mode: CanonicalMode; enabled: boolean; chain: number; revision: number; version: number;
  /** Top-level contract/minimum are null unless both registries agree, so a
   * conflicted view can never be consumed as an active policy by accident. */
  contract: string | null; creator: string | null; factory: string | null;
  decimals: number | null; symbol: string | null; launchTx: string | null;
  minimum: string | null; thresholdRaw: string | null; features: string[];
  consistent: boolean; conflicts: string[]; grantsAllowed: boolean;
  official: OfficialToken; utility: TokenRegistry;
}
export function unifyRegistries(
  officialInput: OfficialToken | Record<string, unknown> | null | undefined,
  utilityInput: TokenRegistry | Record<string, unknown> | null | undefined,
  opts: { enabled?: boolean; env?: Record<string, unknown> } = {},
): CanonicalTokenView {
  const official = normalizeOfficial(officialInput), utility = normalizeUtility(utilityInput);
  const enabled = opts.enabled ?? (opts.env ? tokenUtilityEnabled(opts.env) : false);
  const conflicts: string[] = [], om = officialMode(official.state), um = utility.mode;
  // Pin the chain itself (reaudit 15): two registries agreeing
  // on a wrong chain (e.g. 999) previously unified as active.
  if (official.chainId !== 57073 || utility.chain !== 57073)
    conflicts.push("wrong-chain");
  if (official.chainId !== utility.chain) conflicts.push("chain-mismatch");
  if ((om === "active") !== (um === "active")) conflicts.push("active-mismatch");
  if (om === "suspended" || um === "suspended") { if (om === "active" || um === "active") conflicts.push("suspended-mismatch"); }
  const cand = utility.candidate, pol = utility.policy;
  const pairs: [string, string | null, string | null][] = [
    ["contract-mismatch", official.contract, lower(pol?.token ?? cand?.token)],
    ["creator-mismatch", official.creator, lower(pol?.creator ?? cand?.creator)],
    ["factory-mismatch", official.factory, lower(pol?.factory ?? cand?.factory)],
  ];
  for (const [code, a, b] of pairs) if (a && b && a !== b) conflicts.push(code);
  if (official.decimals !== null && pol && official.decimals !== pol.decimals) conflicts.push("decimals-mismatch");
  let thresholdRaw: string | null = official.thresholdRaw;
  if (pol) {
    try {
      const raw = units(pol.minimum, pol.decimals).toString();
      if (official.thresholdRaw && BigInt(official.thresholdRaw) !== BigInt(raw)) conflicts.push("threshold-mismatch");
      thresholdRaw = raw;
    } catch { conflicts.push("invalid-policy"); }
  }
  if (um === "active") {
    try {
      if (utility.approval?.revision !== utility.revision || utility.approval?.proof !== descriptor(utility))
        conflicts.push("invalid-approval");
    } catch { conflicts.push("invalid-approval"); }
  }
  const mode: CanonicalMode =
    om === "suspended" || um === "suspended" ? "suspended"
    : om === "active" && um === "active" ? "active"
    : om === "review" || um === "review" || om === "active" || um === "active" ? "review" : "pending";
  // Active agreement requires the official registry to actually
  // name the policy contract (reaudit 15): an active official
  // record with contract null previously agreed on the utility
  // policy alone.
  if (mode === "active" && (!official.contract || !pol?.token ||
      official.contract !== lower(pol.token)))
    conflicts.push("contract-missing");
  const consistent = conflicts.length === 0;
  const agreed = consistent && mode === "active";
  return {
    mode, enabled, chain: utility.chain, revision: utility.revision, version: official.version,
    contract: agreed ? lower(pol?.token) : null,
    creator: agreed ? lower(pol?.creator) : null, factory: agreed ? lower(pol?.factory) : null,
    decimals: agreed ? (pol?.decimals ?? null) : null,
    // Candidate symbol/launch tx are identity too: null until both
    // registries agree active, like contract/minimum above.
    symbol: agreed ? official.symbol : null,
    launchTx: agreed ? official.launchTx : null,
    minimum: agreed ? (pol?.minimum ?? null) : null,
    thresholdRaw: agreed ? thresholdRaw : null,
    features: agreed ? [...(pol?.features ?? [])] : [],
    consistent, conflicts, grantsAllowed: enabled && agreed,
    official, utility,
  };
}

/* ------------------------------------------------------------ grants */
export interface TokenGrant {
  userId: string; wallet: string; revision: number;
  checkedAt: number; expiresAt: number; paused?: boolean;
}
export interface TokenGrantStore {
  getByUser(userId: string): Promise<TokenGrant | null>;
  getByWallet(wallet: string): Promise<TokenGrant | null>;
  /** Atomic: one grant per account AND one account per wallet
   * (token_grants primary key user_id, unique wallet). */
  putIfWalletFree(grant: TokenGrant): Promise<{ ok: boolean; grant: TokenGrant | null; reason?: string }>;
}
export class InMemoryTokenGrantStore implements TokenGrantStore {
  private byUser = new Map<string, TokenGrant>();
  async getByUser(userId: string) { const g = this.byUser.get(userId); return g ? structuredClone(g) : null; }
  async getByWallet(wallet: string) {
    for (const g of this.byUser.values()) if (g.wallet === wallet) return structuredClone(g);
    return null;
  }
  async putIfWalletFree(grant: TokenGrant) {
    // Synchronous check-and-set (reaudit 16): awaiting getByWallet
    // let two concurrent puts for one wallet both pass.
    let owner: TokenGrant | null = null;
    for (const g of this.byUser.values())
      if (g.wallet === grant.wallet) { owner = structuredClone(g); break; }
    if (owner && owner.userId !== grant.userId) return { ok: false, grant: owner, reason: "wallet-in-use" };
    const mine = this.byUser.get(grant.userId);
    if (mine && mine.wallet !== grant.wallet) return { ok: false, grant: structuredClone(mine), reason: "account-has-wallet" };
    this.byUser.set(grant.userId, structuredClone(grant));
    return { ok: true, grant: structuredClone(grant) };
  }
}
export type GrantDeny =
  | "disabled" | "not-active" | "registry-conflict" | "outside-policy" | "unlinked"
  | "ineligible" | "wallet-in-use" | "account-has-wallet" | "no-grant" | "wallet-mismatch"
  | "expired-or-revision" | "paused" | "quota-exceeded" | "usage-unknown";
export type GrantResult = { allowed: true; grant: TokenGrant; view: CanonicalTokenView }
  | { allowed: false; reason: GrantDeny; view: CanonicalTokenView };

/* ------------------------------------------------- admin transition guard */
export interface GuardedTransitionCtx extends TransitionCtx {
  actorId?: string; confirmedAt?: number; now?: number; confirmationTtlMs?: number;
  official?: OfficialToken | Record<string, unknown> | null;
}
const INVALID = "Inactive or invalid token policy";
/** Wraps transition(): authorized actor, exact expected revision, and for
 * review/approve a fresh confirmation bound to the exact descriptor.
 * Suspend is the kill switch: authorized + expected revision only, so a
 * missing descriptor can never block it. Grants stay OFF until the master
 * switch is separately enabled, whatever this returns. */
export function guardedTransition(current: TokenRegistry, action: "review" | "approve" | "suspend", ctx: GuardedTransitionCtx) {
  const now = ctx.now ?? Date.now();
  const ttl = ctx.confirmationTtlMs ?? 300_000;
  if (!ctx.isAuthorizedAdmin || !str(ctx.actorId) || ctx.expectedRevision !== current.revision ||
    !Number.isFinite(now) || !Number.isFinite(ttl) || ttl <= 0 || ttl > 3_600_000) throw new Error(INVALID);
  if (ctx.official !== undefined && action !== "suspend") {
    const view = unifyRegistries(ctx.official, current);
    if (view.mode === "suspended" || view.conflicts.some((c) => c.endsWith("-mismatch") && c !== "active-mismatch"))
      throw new Error(INVALID);
  }
  if (action !== "suspend") {
    const fresh = ctx.freshAdminConfirmation === true && typeof ctx.confirmedAt === "number" &&
      ctx.confirmedAt <= now + 30_000 && now - ctx.confirmedAt <= ttl;
    if (!fresh) throw new Error(INVALID);
    // Descriptor the admin must have seen: the proposed candidate+policy for
    // review, the stored review registry for approve.
    const expected = action === "approve" ? descriptor(current)
      : descriptor({ ...current, candidate: ctx.indexedEvidence ?? null, policy: ctx.reviewedPolicy ?? null });
    if (ctx.confirmedDescriptor !== expected) throw new Error(INVALID);
  }
  const registry = transition(current, action, ctx);
  let proof: string | null = null;
  try { proof = descriptor(registry); } catch { proof = null; }
  return {
    registry,
    audit: { actorId: ctx.actorId!, action, priorRevision: current.revision, newRevision: registry.revision, descriptor: proof, at: now },
  };
}

/* ------------------------------------------------------------ host */
export interface TokenHostAdapters {
  enabled?: boolean; env?: Record<string, unknown>;
  official?: () => Promise<OfficialToken | Record<string, unknown> | null>;
  utility?: () => Promise<TokenRegistry | Record<string, unknown> | null>;
  grants?: TokenGrantStore;
  /** Server-side eligibility verdict (e.g. token-utility eligibility());
   * anything but "eligible" issues no grant. Absent = never eligible. */
  checkEligibility?: (q: { userId: string; wallet: string; feature: string; view: CanonicalTokenView }) => Promise<string>;
  /** Server-side usage count; client-supplied counts are never accepted. */
  countUsage?: (q: { userId: string; kind: keyof typeof PRO_BENEFITS }) => Promise<number>;
  paused?: boolean | (() => boolean | Promise<boolean>);
  now?: () => number;
  /** Atomic expected-revision CAS + audit insert (token_utility_transition). */
  persistTransition?: (next: TokenRegistry, expectedRevision: number, audit: ReturnType<typeof guardedTransition>["audit"]) => Promise<boolean>;
}
export function createTokenHost(a: TokenHostAdapters) {
  const enabled = a.enabled ?? (a.env ? tokenUtilityEnabled(a.env) : false);
  const now = a.now ?? Date.now;
  const grants = a.grants ?? new InMemoryTokenGrantStore();
  async function canonical(): Promise<CanonicalTokenView> {
    let official: OfficialToken | Record<string, unknown> | null = null;
    let utility: TokenRegistry | Record<string, unknown> | null = null;
    try { official = a.official ? await a.official() : null; } catch { official = null; }
    try { utility = a.utility ? await a.utility() : null; }
    catch { return { ...unifyRegistries(official, null, { enabled }), consistent: false, conflicts: ["registry-unavailable"], grantsAllowed: false, contract: null, minimum: null, thresholdRaw: null, features: [] }; }
    return unifyRegistries(official, utility, { enabled });
  }
  const deny = (reason: GrantDeny, view: CanonicalTokenView): GrantResult => ({ allowed: false, reason, view });
  async function isPaused(grant?: TokenGrant | null) {
    if (grant?.paused) return true;
    try { return typeof a.paused === "function" ? await a.paused() : a.paused === true; } catch { return true; }
  }
  /** Issue/refresh a grant only from a server-side eligible verdict, inside
   * the bounded grant lifetime, at the canonical revision. */
  async function issueGrant(q: { userId: string; wallet: string; feature: string }): Promise<GrantResult> {
    const view = await canonical(), wallet = lower(q.wallet);
    if (!enabled) return deny("disabled", view);
    if (!view.consistent) return deny("registry-conflict", view);
    if (view.mode !== "active" || !view.grantsAllowed) return deny("not-active", view);
    if (!ALLOWED_FEATURES.has(q.feature) || !view.features.includes(q.feature)) return deny("outside-policy", view);
    if (!str(q.userId) || !wallet) return deny("unlinked", view);
    if (await isPaused()) return deny("paused", view);
    let verdict = "unknown";
    try { verdict = a.checkEligibility ? await a.checkEligibility({ userId: q.userId, wallet, feature: q.feature, view }) : "unknown"; } catch { verdict = "unknown"; }
    if (verdict !== "eligible") return deny("ineligible", view);
    // Suspension landing during the eligibility await must not
    // still issue (reaudit 15); checkGrant revalidates on use,
    // but the issued grant itself should not exist.
    if (await isPaused()) return deny("paused", view);
    const at = now();
    const grant: TokenGrant = { userId: q.userId, wallet, revision: view.revision, checkedAt: at, expiresAt: at + PRO_BENEFITS.grantLifetimeMs };
    const put = await grants.putIfWalletFree(grant);
    if (!put.ok || !put.grant) return deny(put.reason === "account-has-wallet" ? "account-has-wallet" : "wallet-in-use", view);
    return { allowed: true, grant: put.grant, view };
  }
  /** Recheck a stored grant: expiry, revision, pause and wallet ownership are
   * revalidated on every use; a timeout or revision bump revokes it. */
  async function checkGrant(q: { userId: string; wallet: string; feature?: string }): Promise<GrantResult> {
    const view = await canonical(), wallet = lower(q.wallet);
    if (!enabled) return deny("disabled", view);
    if (!view.consistent) return deny("registry-conflict", view);
    if (view.mode !== "active" || !view.grantsAllowed) return deny("not-active", view);
    if (q.feature !== undefined && (!ALLOWED_FEATURES.has(q.feature) || !view.features.includes(q.feature))) return deny("outside-policy", view);
    if (!str(q.userId) || !wallet) return deny("unlinked", view);
    const grant = await grants.getByUser(q.userId);
    if (!grant) return deny("no-grant", view);
    if (grant.wallet !== wallet) return deny("wallet-mismatch", view);
    const owner = await grants.getByWallet(wallet);
    if (!owner || owner.userId !== q.userId) return deny("wallet-in-use", view);
    if (await isPaused(grant)) return deny("paused", view);
    if (!grantValid(grant, view.revision, now(), false)) return deny("expired-or-revision", view);
    return { allowed: true, grant, view };
  }
  /** Server-side quota: usage comes only from the injected counter. */
  async function authorizeQuota(q: { userId: string; wallet: string; kind: keyof typeof PRO_BENEFITS; feature?: string }): Promise<GrantResult> {
    const checked = await checkGrant(q);
    if (!checked.allowed) return checked;
    if (!Object.hasOwn(PRO_BENEFITS, q.kind)) return deny("outside-policy", checked.view);
    let used: number;
    try { used = a.countUsage ? await a.countUsage({ userId: q.userId, kind: q.kind }) : NaN; } catch { used = NaN; }
    if (!Number.isSafeInteger(used) || used < 0) return deny("usage-unknown", checked.view);
    return quotaAllows(q.kind, used, true) ? checked : deny("quota-exceeded", checked.view);
  }
  /** Pro CSV: grant-gated, history window enforced server-side, formula
   * injection neutralized per cell, row count bounded. */
  async function exportHistoryCsv(q: {
    userId: string; wallet: string; columns: string[];
    rows: { at: number; values: Record<string, unknown> }[]; maxRows?: number;
  }): Promise<{ allowed: boolean; reason?: GrantDeny; csv: string | null; rows: number }> {
    const checked = await checkGrant({ userId: q.userId, wallet: q.wallet, feature: "bulk-export" });
    if (!checked.allowed) return { allowed: false, reason: checked.reason, csv: null, rows: 0 };
    const cutoff = now() - PRO_BENEFITS.csvHistoryDays * 86_400_000;
    const cap = Math.min(10_000, Math.max(0, Number.isSafeInteger(q.maxRows) ? q.maxRows! : 10_000));
    const rows = q.rows.filter((r) => Number.isFinite(r.at) && r.at >= cutoff && r.at <= now())
      .sort((x, y) => x.at - y.at).slice(0, cap);
    const lines = [q.columns.map(csvCell).join(","),
      ...rows.map((r) => q.columns.map((c) =>
        csvCell(Object.hasOwn(r.values, c) ? r.values[c] : "")).join(","))];
    return { allowed: true, csv: lines.join("\r\n") + "\r\n", rows: rows.length };
  }
  /** Load, guard, then persist with expected-revision CAS. A lost CAS is a
   * conflict, never a silent overwrite or retry. */
  async function adminTransition(action: "review" | "approve" | "suspend", ctx: GuardedTransitionCtx) {
    const current = normalizeUtility(a.utility ? await a.utility() : null);
    // Adapter failure must fail closed (reaudit 16), not degrade
    // to no official registry and skip the conflict guard.
    const official = ctx.official !== undefined ? ctx.official
      : a.official ? await a.official() : undefined;
    const { registry, audit } = guardedTransition(current, action, { ...ctx, official, now: ctx.now ?? now() });
    if (a.persistTransition && !await a.persistTransition(registry, current.revision, audit))
      throw new Error("Token registry revision conflict");
    return { registry, audit, view: unifyRegistries(official ?? null, registry, { enabled }) };
  }
  return { enabled, canonical, issueGrant, checkGrant, authorizeQuota, exportHistoryCsv, adminTransition };
}
export type TokenHost = ReturnType<typeof createTokenHost>;
export { buildCsv };
function buildCsv(columns: string[], rows: Record<string, unknown>[]): string {
  // Own properties only: a column named "constructor" must not
  // serialize Object.prototype members into the export.
  return [columns.map(csvCell).join(","), ...rows.map((r) => columns.map((c) => csvCell(Object.hasOwn(r, c) ? r[c] : "")).join(","))].join("\r\n") + "\r\n";
}
