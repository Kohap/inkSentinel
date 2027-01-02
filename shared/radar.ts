// Sentinel Radar: verified Hookit factory registry (hookit.fun/docs/integrations/ink.json,
// checked 2026-12-25), log decoding, deterministic severity, official-token registry.
// No synthetic events: signals come from chain logs or labelled snapshot/API readings.
export const INK_CHAIN_ID = 57073;
export const INK_RPC = "https://rpc-gel.inkonchain.com";
// QuickNode public endpoint disabled upstream (403 "endpoint
// is disabled", verified live 2027-01-02 reaudit 14), which
// failed every dual-RPC Pro check closed. Tenderly public
// endpoint from the official Ink RPC docs replaces it.
export const INK_RPC_SECONDARY = "https://rpc-ten.inkonchain.com";
export const INK_EXPLORER = "https://explorer.inkonchain.com";

export interface Factory { label: string; address: string; block: number; generation: "v3" | "older" | "classic" }
export const FACTORIES: Factory[] = [
  { label: "LaunchFactoryV3", address: "0x8098eD381d8145682618Eb2de779dB0d06d4050a", block: 64031759, generation: "v3" },
  { label: "LaunchFactoryVenueV3", address: "0xa770FDc230ac498563279D00d0519Ece7b04f109", block: 64031926, generation: "v3" },
  { label: "LaunchFactory404V3", address: "0xd05462D4824a7Dc6c7a31F13D6BABe84687461ce", block: 64031854, generation: "v3" },
  { label: "LaunchFactoryVenue404V3", address: "0xBaB638339A6793f8f7183bd70F7aB02ce825C01A", block: 64032036, generation: "v3" },
  { label: "LaunchFactoryOpenV3", address: "0x30889B9CFd9AdCDd1aF95EBA34EFce855ED55A97", block: 64032734, generation: "v3" },
  { label: "LaunchFactoryVenue404C", address: "0xBC12e28d34E9D7da1A11F10Ba98090fCFE7bD00F", block: 62806448, generation: "older" },
  { label: "LaunchFactoryVenueC", address: "0x4C19f35350beA820837f16A0fc6c595905582d9F", block: 62806035, generation: "older" },
  { label: "LaunchFactory404C", address: "0x670415F86826912e1dD167A41650DA1A02AAe7D6", block: 59883869, generation: "older" },
  { label: "LaunchFactoryC", address: "0x145c3F3560c23fDA93eA79f2EfeB7f33D8A9Ff3e", block: 57556967, generation: "older" },
  { label: "LaunchFactory (third)", address: "0x99C6f8921858660881186296c39a07d1B30Dc039", block: 56759993, generation: "older" },
  { label: "LaunchFactory (second)", address: "0x2851Cb70a6784ae69B45E6b7065908A00176322F", block: 56618519, generation: "older" },
  { label: "LaunchFactory (first)", address: "0xAB6eaE3092AE574BEF0A16505FDf137072DCafdd", block: 56517962, generation: "older" },
  { label: "BondingLaunchFactory", address: "0x34BD9dEC982167036a12DDf6ED2e7D71d5113dD6", block: 56517991, generation: "classic" },
];
export const TOPIC = {
  v3Launch: "0x26633ab9dab6121f715c8424a6748db67d0f0ef6454f2efac0cdf2571e4f3693",
  v3Market: "0x23a6d7626fb9a1ab50fe8b138e3f177ca3ecb1809ee5cf4e902826c9fd660e58",
  olderLaunch: "0x8f24f35f942374b51fbf3f59c02f60582a39d7754248887424b770d0113ce716",
  classicLaunch: "0x97594ef5a8d12cb83cb0eac6982834dbb6247609abd0efbb557b5545ccc03310",
} as const;
export const DECODER_VERSION = "radar-1";

export interface RawLog { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string; removed?: boolean }
export interface ChainEvent {
  id: string; chainId: number; factory: string; factoryLabel: string; generation: string;
  eventType: "launch" | "market"; launchId: string; token: string | null; creator: string | null;
  poolId: string | null; hook: string | null; marketCount: number | null;
  txHash: string; blockNumber: number; blockHash: string; logIndex: number;
  source: "ink-rpc"; decoderVersion: string; removed: boolean;
}
const word = (data: string, i: number) => data.replace(/^0x/, "").slice(i * 64, i * 64 + 64).padStart(64, "0");
const addr = (w: string) => "0x" + w.slice(-40).toLowerCase();
const topicAddr = (t?: string) => t ? addr(t.replace(/^0x/, "")) : null;

const HEX = /^0x[0-9a-fA-F]*$/;
export function decodeLog(log: RawLog): ChainEvent | null {
  // Poison-log guard (reaudit 5): malformed RPC logs return null
  // instead of throwing, so one bad log cannot stall the indexer
  // checkpoint forever. Shapes validated before any BigInt.
  // Reaudit 9: HEX allows empty hex, so topics[1]="0x" reached
  // BigInt and threw, stalling the checkpoint. Topics must be
  // full 32-byte words, hashes full, numeric fields finite hex.
  const HASH = /^0x[0-9a-fA-F]{64}$/;
  if (!log || typeof log.address !== "string"
      || !Array.isArray(log.topics)
      || log.topics.length === 0 || log.topics.length > 4
      || typeof log.data !== "string" || !HEX.test(log.data)
      || log.data.length % 2 !== 0
      || typeof log.transactionHash !== "string" || !HASH.test(log.transactionHash)
      || typeof log.blockHash !== "string" || !HASH.test(log.blockHash)
      || !/^0x[0-9a-fA-F]{1,13}$/.test(log.blockNumber ?? "")
      || !/^0x[0-9a-fA-F]{1,13}$/.test(log.logIndex ?? "")
      || (log.removed !== undefined && typeof log.removed !== "boolean")
      || log.topics.some((t) => typeof t !== "string" || !HASH.test(t)))
    return null;
  // log_index is a Postgres int (reaudit 14): the 13-hex-digit
  // shape alone admits ~2^52, which overflowed the upsert
  // chunk and stalled the checkpoint on a poison log.
  if (parseInt(log.logIndex, 16) > 2_147_483_647) return null;
  const factory = FACTORIES.find((f) => f.address.toLowerCase() === log.address.toLowerCase());
  if (!factory) return null;
  const topic0 = (log.topics[0] ?? "").toLowerCase();
  const base = {
    id: `${INK_CHAIN_ID}:${log.transactionHash.toLowerCase()}:${parseInt(log.logIndex, 16)}`,
    chainId: INK_CHAIN_ID, factory: factory.address.toLowerCase(), factoryLabel: factory.label,
    generation: factory.generation, launchId: log.topics[1] ? BigInt(log.topics[1]).toString() : "0",
    token: topicAddr(log.topics[2]), creator: topicAddr(log.topics[3]),
    txHash: log.transactionHash.toLowerCase(), blockNumber: parseInt(log.blockNumber, 16),
    blockHash: log.blockHash.toLowerCase(), logIndex: parseInt(log.logIndex, 16),
    source: "ink-rpc" as const, decoderVersion: DECODER_VERSION, removed: Boolean(log.removed),
  };
  // Per-event shape minimums (reaudit 14): topics/data the
  // decoder reads must actually be present. word() zero-pads
  // short data, so a truncated log previously decoded into a
  // fabricated pool/hook/marketCount instead of returning
  // null. Minimums follow the fields read below, nothing
  // stricter, so real logs with extra words still decode.
  const dataWords = (log.data.length - 2) / 64;
  if (factory.generation === "v3" && topic0 === TOPIC.v3Launch) {
    if (log.topics.length < 4 || dataWords < 4) return null;
    return { ...base, eventType: "launch", poolId: "0x" + word(log.data, 0), hook: addr(word(log.data, 1)), marketCount: (() => { const n = BigInt("0x" + word(log.data, 3));
      // Clamp to the int column: a huge word overflowed the whole
      // upsert chunk and stalled the checkpoint (reaudit 5).
      return n > 1_000_000n ? null : Number(n); })() };
  }
  if (factory.generation === "v3" && topic0 === TOPIC.v3Market) {
    if (log.topics.length < 2 || dataWords < 1) return null;
    return { ...base, eventType: "market", token: null, creator: null, poolId: "0x" + word(log.data, 0), hook: null, marketCount: null };
  }
  if (factory.generation === "older" && topic0 === TOPIC.olderLaunch) {
    if (log.topics.length < 4 || dataWords < 2) return null;
    return { ...base, eventType: "launch", poolId: "0x" + word(log.data, 0), hook: addr(word(log.data, 1)), marketCount: 1 };
  }
  if (factory.generation === "classic" && topic0 === TOPIC.classicLaunch) {
    if (log.topics.length < 2) return null;
    return { ...base, eventType: "launch", poolId: null, hook: null, marketCount: 0 };
  }
  return null;
}
export function dedupeEvents(events: ChainEvent[]): ChainEvent[] {
  // Removed wins regardless of order (reaudit 16): a reorg notice
  // arriving before the original in the same batch previously
  // kept the reorged-out event.
  const removed = new Set(events.filter((e) => e.removed).map((e) => e.id));
  const seen = new Map<string, ChainEvent>();
  for (const e of events) if (!e.removed && !removed.has(e.id)) seen.set(e.id, e);
  return [...seen.values()].sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
}

/* Deterministic severity, separate from risk index. Reduced requires score
   improvement AND no liquidity collapse; never "safe". */
export type SignalCategory = "launch" | "warning" | "critical" | "reduced" | "info";
export function classifySignal(input: { kind: string; severity?: string; scoreDelta?: number; liquidityDeltaPct?: number }): SignalCategory {
  if (input.kind === "launch" || input.kind === "creator") return "launch";
  if (input.severity === "alert" || (input.liquidityDeltaPct ?? 0) <= -60) return "critical";
  if ((input.scoreDelta ?? 0) <= -10 && (input.liquidityDeltaPct ?? 0) > -25) return "reduced";
  if (input.severity === "warn" || (input.scoreDelta ?? 0) >= 10) return "warning";
  return "info";
}

/* Official token: default-off, unset until john supplies + approves. */
export type TokenState = "not_launched" | "candidate" | "awaiting_verification" | "awaiting_approval" | "active" | "suspended";
export interface OfficialToken {
  state: TokenState; chainId: number; contract: string | null; creator: string | null;
  factory: string | null; launchTx: string | null; decimals: number | null; symbol: string | null;
  thresholdRaw: string | null; version: number; verifiedAt: number | null; affiliation: string;
}
export const OFFICIAL_TOKEN_DEFAULT: OfficialToken = {
  state: "not_launched", chainId: INK_CHAIN_ID, contract: null, creator: null, factory: null,
  launchTx: null, decimals: null, symbol: null, thresholdRaw: null, version: 1, verifiedAt: null,
  affiliation: "InkSentinel official token (unlaunched). Same scoring weights as every launch; no preferential scoring.",
};
export type Eligibility = "eligible" | "below_threshold" | "pending" | "unavailable" | "token_inactive";
export function eligibility(token: OfficialToken, balanceRaw: bigint | null): Eligibility {
  if (token.state !== "active" || !token.contract || !token.thresholdRaw) return "token_inactive";
  if (balanceRaw === null) return "unavailable"; // RPC failure is never zero
  if (!/^\d+$/.test(token.thresholdRaw)) return "unavailable";
  return balanceRaw >= BigInt(token.thresholdRaw) ? "eligible" : "below_threshold";
}
export function isOfficialCandidate(token: OfficialToken, e: ChainEvent): boolean {
  return Boolean(token.creator && token.factory && e.creator === token.creator.toLowerCase()
    && e.factory === token.factory.toLowerCase() && e.chainId === INK_CHAIN_ID && e.eventType === "launch");
}
