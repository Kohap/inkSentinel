// Server-only token utility (prelaunch kit intent). NEVER import from client,
// never expose as a public route. Production master switch defaults OFF;
// registry initializes to pending with no contract/minimum/benefits.
// Existing features must not call this module.
export const TOKEN_CHAIN = 57073;
export const ALLOWED_FEATURES = new Set(["advanced-alerts", "extended-history", "bulk-export"]);
export interface TokenRegistry {
  chain: number; mode: "pending" | "review" | "active" | "suspended"; revision: number;
  candidate: null | { id: string; height: number; blockHash: string; token: string; creator: string; factory: string; decimals: number; confirmed: boolean; canonical: boolean; chain: number };
  policy: null | { token: string; creator: string; factory: string; decimals: number; minimum: string; features: string[] };
  approval: null | { revision: number; proof: string };
}
export const PENDING_REGISTRY: TokenRegistry = { chain: TOKEN_CHAIN, mode: "pending", revision: 0, candidate: null, policy: null, approval: null };
/** Independent kill switch: only exact "true" enables; unset = OFF. */
export function tokenUtilityEnabled(env: Record<string, unknown>): boolean {
  return env.TOKEN_UTILITY_ENABLED === "true";
}
const addr = (x: unknown): x is string => typeof x === "string" && /^0x[0-9a-f]{40}$/.test(x) && !/^0x0+$/.test(x);
const hash = (x: unknown): x is string => typeof x === "string" && /^0x[0-9a-f]{64}$/.test(x) && !/^0x0+$/.test(x);
const MAX = (1n << 256n) - 1n;
export function units(value: string, decimals: number): bigint {
  if (!(typeof value === "string" && value.length <= 335 && /^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value))) throw new Error("Inactive or invalid token policy");
  if (!(Number.isInteger(decimals) && decimals >= 0 && decimals <= 255)) throw new Error("Inactive or invalid token policy");
  const [whole, part = ""] = value.split(".");
  if (part.length > decimals) throw new Error("Inactive or invalid token policy");
  const n = BigInt(whole + part.padEnd(decimals, "0"));
  if (!(n > 0n && n <= MAX)) throw new Error("Inactive or invalid token policy");
  return n;
}
function evidence(e: TokenRegistry["candidate"], p: TokenRegistry["policy"]) {
  if (!(e && p && e.chain === TOKEN_CHAIN && e.confirmed && e.canonical)) throw new Error("Inactive or invalid token policy");
  for (const k of ["token", "creator", "factory"] as const) if (!(addr(e[k]) && e[k] === p[k])) throw new Error("Inactive or invalid token policy");
  if (!(hash(e.blockHash) && Number.isSafeInteger(e.height) && e.height > 0)) throw new Error("Inactive or invalid token policy");
  if (!/^57073\/0x[a-f0-9]{64}\/[0-9]+$/.test(e.id)) throw new Error("Inactive or invalid token policy");
  if (e.decimals !== p.decimals) throw new Error("Inactive or invalid token policy");
  units(p.minimum, e.decimals);
  if (!(Array.isArray(p.features) && p.features.length > 0 && p.features.every((f) => ALLOWED_FEATURES.has(f)))) throw new Error("Inactive or invalid token policy");
}
export function descriptor(s: TokenRegistry): string {
  const e = s.candidate!, p = s.policy!;
  evidence(e, p);
  return JSON.stringify([TOKEN_CHAIN, e.id, e.height, e.blockHash, e.token, e.creator, e.factory, e.decimals, p.minimum, [...p.features].sort()]);
}
export interface TransitionCtx {
  isAuthorizedAdmin: boolean; expectedRevision: number;
  indexedEvidence?: TokenRegistry["candidate"]; reviewedPolicy?: TokenRegistry["policy"];
  freshAdminConfirmation?: boolean; confirmedDescriptor?: string;
}
/** Pure transition; host persists with atomic expected-revision CAS + audit log. */
export function transition(s: TokenRegistry, action: "review" | "approve" | "suspend", ctx: TransitionCtx): TokenRegistry {
  if (!(ctx.isAuthorizedAdmin && s.chain === TOKEN_CHAIN && Number.isSafeInteger(s.revision) && s.revision >= 0 && ctx.expectedRevision === s.revision))
    throw new Error("Inactive or invalid token policy");
  const next: TokenRegistry = { ...structuredClone(s), revision: s.revision + 1, approval: null };
  if (action === "suspend") return { ...next, mode: "suspended" };
  if (action === "review") {
    const candidate = structuredClone(ctx.indexedEvidence ?? null), policy = structuredClone(ctx.reviewedPolicy ?? null);
    evidence(candidate, policy);
    return { ...next, mode: "review", candidate, policy };
  }
  if (!(action === "approve" && s.mode === "review" && ctx.freshAdminConfirmation)) throw new Error("Inactive or invalid token policy");
  const proof = descriptor(s);
  if (!(proof === descriptor({ ...s, candidate: ctx.indexedEvidence ?? null }) && proof === ctx.confirmedDescriptor))
    throw new Error("Inactive or invalid token policy");
  return { ...next, mode: "active", approval: { revision: next.revision, proof } };
}
export function reviewSummary(s: TokenRegistry): string {
  if (s.mode !== "review") throw new Error("Inactive or invalid token policy");
  return descriptor(s);
}
export interface UtilityHost {
  enabled(): boolean;
  registry(): Promise<TokenRegistry>;
  currentAccount(): Promise<{ id: string; session: string; verifiedWallet: string } | null>;
  rpc: {
    chainId(): Promise<number>; confirmedHeight(): Promise<number>;
    canonicalHash(height: number): Promise<string>; fresh(height: number): Promise<boolean>;
    balanceOf(token: string, wallet: string, height: number): Promise<bigint>;
  };
}
export type EligibilityResult = "eligible" | "below" | "disabled" | "unlinked" | "unknown" | "outside-policy";
/** Only optional new benefits may call this. Unknown grants nothing. Read-only balance check. */
export async function eligibility(feature: string, host: UtilityHost): Promise<EligibilityResult> {
  if (!ALLOWED_FEATURES.has(feature)) return "outside-policy";
  try {
    const s = await host.registry();
    if (!host.enabled() || s?.mode !== "active" || s.chain !== TOKEN_CHAIN || s.approval?.revision !== s.revision ||
      s.approval.proof !== descriptor(s) || !s.policy!.features.includes(feature)) return "disabled";
    const a = await host.currentAccount();
    if (!a?.id || !a.session || !addr(a.verifiedWallet)) return "unlinked";
    const e = s.candidate!;
    let result: EligibilityResult = "unknown";
    if (await host.rpc.chainId() === TOKEN_CHAIN &&
      await host.rpc.canonicalHash(e.height) === e.blockHash) {
      const h = await host.rpc.confirmedHeight();
      if (Number.isSafeInteger(h) && h >= e.height && await host.rpc.fresh(h)) {
        const balance = await host.rpc.balanceOf(s.policy!.token, a.verifiedWallet, h);
        if (typeof balance === "bigint" && balance >= 0n)
          result = balance >= units(s.policy!.minimum, e.decimals) ? "eligible" : "below";
      }
    }
    const current = await host.registry(), b = await host.currentAccount();
    if (!host.enabled() || current.mode !== "active" || current.revision !== s.revision ||
      current.approval?.revision !== s.revision || current.approval?.proof !== s.approval.proof ||
      descriptor(current) !== s.approval.proof || b?.id !== a.id || b?.session !== a.session ||
      b?.verifiedWallet !== a.verifiedWallet) return "unknown";
    return result;
  } catch { return "unknown"; }
}

// Launch-95 staging defaults (02): configurable, never enforced while pending/off.
export const PRO_BENEFITS = {
  extraLists: 5, tokensPerList: 50, extraActiveRules: 25,
  comparisonMax: 5, csvHistoryDays: 90, grantLifetimeMs: 300_000,
} as const;
export function quotaAllows(kind: keyof typeof PRO_BENEFITS, used: number, eligible: boolean): boolean {
  return eligible && Number.isSafeInteger(used) && used >= 0 && used < PRO_BENEFITS[kind];
}
/** Neutralize spreadsheet formula injection in Pro CSV export. */
export function csvCell(v: unknown): string {
  let s = String(v ?? "");
  // Leading whitespace/control chars are trimmed by some sheet
  // apps before formula parsing, so check past them too.
  if (/^[\s\u0000-\u001f]*[=+\-@|%]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}
/** Grant valid only inside lifetime, same revision, not paused; timeout never extends. */
export function grantValid(g: { revision: number; checkedAt: number; expiresAt: number } | null,
  revision: number, now: number, paused: boolean): boolean {
  return !!g && !paused && g.revision === revision &&
    Number.isSafeInteger(now) && g.checkedAt <= now && g.expiresAt > now &&
    g.expiresAt - g.checkedAt <= PRO_BENEFITS.grantLifetimeMs;
}
