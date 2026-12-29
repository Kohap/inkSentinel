// InkSentinel Pro workspace (kit 2026-12-29): pure validation and
// state transitions for the three holder tools. Persistence is the
// existing preferences table (owner-scoped, cascades on delete, no
// migration). Server reauthorizes every mutation with a fresh
// on-chain balance read before calling applyProOp; this module never
// trusts client-supplied owner, balance or feature flags.
export const PRO_FEATURES = ["radar.preset", "alerts.compound", "watchlists.extra"] as const;
export const RADAR_SIGNALS = ["all", "launches", "warnings", "critical", "reduced"] as const;
export type RadarSignal = (typeof RADAR_SIGNALS)[number];

export interface RadarPreset { id: string; name: string; signal: RadarSignal; minRisk: number; createdAtMs: number }
export interface CompoundAlert { id: string; name: string; contract: string; dropPct: number; scoreAtLeast: number; createdAtMs: number }
export interface ExtraList { id: string; name: string; members: string[]; createdAtMs: number }
export interface ProEvent { key: string; ruleId: string; contract: string; atMs: number; evidence: string }
export interface ProWorkspace { presets: RadarPreset[]; alerts: CompoundAlert[]; lists: ExtraList[]; events: ProEvent[] }

export const EMPTY_WORKSPACE: ProWorkspace = { presets: [], alerts: [], lists: [], events: [] };
const CAPS = { presets: 20, alerts: 20, lists: 10, members: 100, events: 100 };

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
export function cleanName(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.trim().length > 48)
    throw new Error("Name must be 1 to 48 characters.");
  return v.trim();
}
export function cleanContract(v: unknown): string {
  const c = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!/^0x[0-9a-f]{40}$/.test(c) || /^0x0+$/.test(c))
    throw new Error("Enter a valid EVM contract address.");
  return c;
}
const intIn = (v: unknown, lo: number, hi: number, label: string): number => {
  if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi)
    throw new Error(`${label} must be a whole number from ${lo} to ${hi}.`);
  return v as number;
};
const idOf = (v: unknown): string => {
  if (typeof v !== "string" || !/^[a-z0-9-]{8,64}$/i.test(v)) throw new Error("Unknown item.");
  return v;
};

/** Sanitize stored JSON: foreign/extra fields never survive a read. */
export function parseWorkspace(raw: unknown): ProWorkspace {
  if (!isObj(raw)) return structuredClone(EMPTY_WORKSPACE);
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  const out = structuredClone(EMPTY_WORKSPACE);
  for (const p of arr(raw.presets).slice(0, CAPS.presets)) {
    if (!isObj(p)) continue;
    try {
      out.presets.push({ id: idOf(p.id), name: cleanName(p.name),
        signal: RADAR_SIGNALS.includes(p.signal as RadarSignal) ? p.signal as RadarSignal : "all",
        minRisk: intIn(p.minRisk, 0, 100, "Risk floor"),
        createdAtMs: Number(p.createdAtMs) || 0 });
    } catch { /* drop corrupt row */ }
  }
  for (const a of arr(raw.alerts).slice(0, CAPS.alerts)) {
    if (!isObj(a)) continue;
    try {
      out.alerts.push({ id: idOf(a.id), name: cleanName(a.name),
        contract: cleanContract(a.contract),
        dropPct: intIn(a.dropPct, 1, 100, "Liquidity drop"),
        scoreAtLeast: intIn(a.scoreAtLeast, 0, 100, "Risk floor"),
        createdAtMs: Number(a.createdAtMs) || 0 });
    } catch { /* drop */ }
  }
  for (const l of arr(raw.lists).slice(0, CAPS.lists)) {
    if (!isObj(l)) continue;
    try {
      const members = [...new Set(arr(l.members).map((m) => {
        try { return cleanContract(m); } catch { return ""; }
      }).filter(Boolean))].slice(0, CAPS.members);
      out.lists.push({ id: idOf(l.id), name: cleanName(l.name), members,
        createdAtMs: Number(l.createdAtMs) || 0 });
    } catch { /* drop */ }
  }
  for (const e of arr(raw.events).slice(0, CAPS.events)) {
    if (!isObj(e) || typeof e.key !== "string") continue;
    out.events.push({ key: e.key.slice(0, 160), ruleId: String(e.ruleId ?? "").slice(0, 64),
      contract: String(e.contract ?? "").slice(0, 42),
      atMs: Number(e.atMs) || 0, evidence: String(e.evidence ?? "").slice(0, 280) });
  }
  return out;
}

function uniqueName(items: { name: string }[], name: string, exceptId?: string,
  all: { id: string; name: string }[] = []) {
  const taken = (all.length ? all : items as { id?: string; name: string }[])
    .some((i) => i.name.toLowerCase() === name.toLowerCase() && i.id !== exceptId);
  if (taken) throw new Error("That name is already used here.");
}

export type ProOp =
  | { kind: "preset.create"; name: unknown; signal: unknown; minRisk: unknown }
  | { kind: "preset.rename"; id: unknown; name: unknown }
  | { kind: "preset.delete"; id: unknown }
  | { kind: "alert.create"; name: unknown; contract: unknown; dropPct: unknown; scoreAtLeast: unknown }
  | { kind: "alert.delete"; id: unknown }
  | { kind: "list.create"; name: unknown }
  | { kind: "list.rename"; id: unknown; name: unknown }
  | { kind: "list.delete"; id: unknown }
  | { kind: "list.add"; id: unknown; contract: unknown }
  | { kind: "list.remove"; id: unknown; contract: unknown };

export const isDeleteOp = (op: ProOp) => op.kind.endsWith(".delete") || op.kind === "list.remove";

export function applyProOp(ws: ProWorkspace, op: ProOp, nowMs: number, newId: string): ProWorkspace {
  const next = structuredClone(ws);
  switch (op.kind) {
    case "preset.create": {
      if (next.presets.length >= CAPS.presets) throw new Error("Preset limit reached.");
      const name = cleanName(op.name); uniqueName(next.presets, name, undefined, next.presets);
      if (!RADAR_SIGNALS.includes(op.signal as RadarSignal)) throw new Error("Pick a signal filter.");
      next.presets.push({ id: newId, name, signal: op.signal as RadarSignal,
        minRisk: intIn(op.minRisk, 0, 100, "Risk floor"), createdAtMs: nowMs });
      break;
    }
    case "preset.rename": {
      const p = next.presets.find((x) => x.id === idOf(op.id));
      if (!p) throw new Error("Unknown preset.");
      p.name = cleanName(op.name); uniqueName(next.presets, p.name, p.id, next.presets);
      break;
    }
    case "preset.delete":
      next.presets = next.presets.filter((x) => x.id !== idOf(op.id)); break;
    case "alert.create": {
      if (next.alerts.length >= CAPS.alerts) throw new Error("Alert limit reached.");
      const name = cleanName(op.name); uniqueName(next.alerts, name, undefined, next.alerts);
      next.alerts.push({ id: newId, name, contract: cleanContract(op.contract),
        dropPct: intIn(op.dropPct, 1, 100, "Liquidity drop"),
        scoreAtLeast: intIn(op.scoreAtLeast, 0, 100, "Risk floor"), createdAtMs: nowMs });
      break;
    }
    case "alert.delete":
      next.alerts = next.alerts.filter((x) => x.id !== idOf(op.id)); break;
    case "list.create": {
      if (next.lists.length >= CAPS.lists) throw new Error("Watchlist limit reached.");
      const name = cleanName(op.name); uniqueName(next.lists, name, undefined, next.lists);
      next.lists.push({ id: newId, name, members: [], createdAtMs: nowMs });
      break;
    }
    case "list.rename": {
      const l = next.lists.find((x) => x.id === idOf(op.id));
      if (!l) throw new Error("Unknown watchlist.");
      l.name = cleanName(op.name); uniqueName(next.lists, l.name, l.id, next.lists);
      break;
    }
    case "list.delete":
      next.lists = next.lists.filter((x) => x.id !== idOf(op.id)); break;
    case "list.add": {
      const l = next.lists.find((x) => x.id === idOf(op.id));
      if (!l) throw new Error("Unknown watchlist.");
      const c = cleanContract(op.contract);
      if (!l.members.includes(c)) {
        if (l.members.length >= CAPS.members) throw new Error("Watchlist is full.");
        l.members.push(c);
      }
      break;
    }
    case "list.remove": {
      const l = next.lists.find((x) => x.id === idOf(op.id));
      if (!l) throw new Error("Unknown watchlist.");
      const c = cleanContract(op.contract);
      l.members = l.members.filter((m) => m !== c);
      break;
    }
    default: throw new Error("Unknown Pro action.");
  }
  return next;
}

/** Compound rule (kit tools.mjs): match only fresh, comparable,
 *  trusted hourly observations. Unknown never triggers or resets. */
export interface SnapshotObs {
  id: string; contract: string; chain: number; scope: string;
  atMs: number; score: number | null; liquidityCents: number; trusted: boolean;
}
export function compound(
  rule: { dropPct: number; scoreAtLeast: number },
  prev: SnapshotObs | null, next: SnapshotObs | null,
): "match" | "clear" | "unknown" {
  const valid = (x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 100;
  if (!valid(rule.scoreAtLeast) || !valid(rule.dropPct) || !rule.dropPct)
    throw new Error("Bad threshold");
  if (!prev?.id || !next?.id || prev.id === next.id || !prev.contract
    || prev.contract !== next.contract || prev.chain !== 57073 || next.chain !== 57073
    || !prev.scope || prev.scope !== next.scope
    || !Number.isSafeInteger(prev.atMs) || !Number.isSafeInteger(next.atMs)
    || next.atMs <= prev.atMs || !valid(next.score)
    || ![prev, next].every((r) => r.trusted === true
      && Number.isSafeInteger(r.liquidityCents) && r.liquidityCents >= 0)
    || prev.liquidityCents === 0) return "unknown";
  const drop = 100n * BigInt(next.liquidityCents)
    <= BigInt(100 - rule.dropPct) * BigInt(prev.liquidityCents);
  return drop && (next.score as number) >= rule.scoreAtLeast ? "match" : "clear";
}
