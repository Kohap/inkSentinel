// Bounded Ink indexer: eth_getLogs for verified Hookit factories, <=900-block
// ranges (public RPC limit), confirmation depth, dedupe, optional Supabase write.
// Usage: bun scripts/indexer.ts [--from N --to N] [--write]
// Without --write it only prints decoded events (dry-run). Checkpoint advances
// only after a successful write. Run from GitHub Actions/cron, never per visitor.
import { decodeLog, dedupeEvents, FACTORIES, INK_CHAIN_ID, INK_RPC, TOPIC, type RawLog } from "../shared/radar";
const RPC = process.env.INK_RPC_URL || INK_RPC;
const CONFIRMATIONS = Number(process.env.INDEXER_CONFIRMATIONS || 12);
if (!Number.isInteger(CONFIRMATIONS) || CONFIRMATIONS < 0)
  throw new Error("INDEXER_CONFIRMATIONS must be a non-negative integer");
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(RPC, { method: "POST", signal: AbortSignal.timeout(20_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
      const data = await res.json() as { result?: T; error?: { message: string } };
      if (data.error) throw new Error(data.error.message);
      if (data.result === undefined) throw new Error("RPC returned no result");
      return data.result as T;
    } catch (e) { if (attempt === 2) throw e; await Bun.sleep(500 * 2 ** attempt + Math.random() * 250); }
  }
  throw new Error("unreachable");
}
const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
async function main() {
  const chainId = parseInt(await rpc<string>("eth_chainId", []), 16);
  if (chainId !== INK_CHAIN_ID) throw new Error(`wrong chain ${chainId}`);
  const head = parseInt(await rpc<string>("eth_blockNumber", []), 16);
  // Poison RPC head (NaN/Infinity) must fail the run, not exit as
  // already-at-checkpoint and silently stall indexing.
  if (!Number.isSafeInteger(head) || head < 0)
    throw new Error(`invalid chain head ${head}`);
  const confirmed = head - CONFIRMATIONS;
  const write = process.argv.includes("--write");
  const url0 = process.env.SUPABASE_URL, key0 = process.env.SUPABASE_SERVICE_ROLE_KEY;
  let start: number | undefined = arg("--from") ? Number(arg("--from")) : undefined;
  if (start !== undefined && (!Number.isInteger(start) || start < 0))
    throw new Error("--from must be a non-negative integer block");
  const toArg = arg("--to") ? Number(arg("--to")) : undefined;
  if (toArg !== undefined && (!Number.isInteger(toArg) || toArg < 0))
    throw new Error("--to must be a non-negative integer block");
  if (start === undefined && write) {
    if (!url0 || !key0)
      throw new Error("--write needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY");
    // Resume from persisted checkpoint so delayed cron runs leave no
    // gap. A failed checkpoint read must fail the run: falling back
    // to the last 900 blocks would silently skip everything between
    // the real checkpoint and that window, forever.
    const r = await fetch(`${url0}/rest/v1/indexer_checkpoints?select=block_number&name=eq.hookit-launches`,
      { headers: { apikey: key0, authorization: `Bearer ${key0}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`checkpoint read ${r.status}`);
    const rows = await r.json() as { block_number: number }[];
    if (rows[0]) start = Number(rows[0].block_number) + 1;
  }
  const finalTo = Math.min(toArg ?? confirmed, confirmed);
  let from = start ?? finalTo - 899;
  if (from > finalTo) { console.log(JSON.stringify({ chainId, head, confirmed, from, to: finalTo, note: "already at checkpoint" })); return; }
  // Catch up in <=900-block batches (bounded: 40 batches/run), checkpointing each.
  for (let batch = 0; from <= finalTo && batch < 40; batch++, from += 900) {
  const to = Math.min(from + 899, finalTo);
  const topics = [[TOPIC.v3Launch, TOPIC.v3Market, TOPIC.olderLaunch, TOPIC.classicLaunch]];
  const logs = await rpc<RawLog[]>("eth_getLogs", [{
    address: FACTORIES.map((f) => f.address), topics,
    fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16),
  }]);
  const events = dedupeEvents(logs.map(decodeLog).filter(Boolean) as never[]);
  console.log(JSON.stringify({ chainId, head, confirmed, from, to, rawLogs: logs.length, events: events.length, sample: events.slice(0, 3) }, null, 2));
  if (!write) return;
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("--write needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY");
  const headers = { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json", prefer: "resolution=merge-duplicates,return=minimal" };
  // Block timestamps, so radar signal times are event times, not
  // batch-observed times (live sample: +5 min, worse on catch-up).
  // Bounded: one read per distinct event block in this <=900 range.
  const blockTimes = new Map<number, string>();
  for (const n of [...new Set(events.map((e) => e.blockNumber))]) {
    const b = await rpc<{ timestamp: string } | null>("eth_getBlockByNumber", ["0x" + n.toString(16), false]);
    // Null/NaN block must not stall the checkpoint (reaudit 5):
    // the event row keeps a null timestamp instead of throwing.
    const ts = b ? parseInt(b.timestamp, 16) : NaN;
    // Absurd timestamps threw RangeError and stalled the checkpoint;
    // keep only sane epoch seconds, else null timestamp.
    if (Number.isSafeInteger(ts) && ts > 0 && ts < 4102444800)
      blockTimes.set(n, new Date(ts * 1000).toISOString());
  }
  const rows = events.map((e) => ({ id: e.id, chain_id: e.chainId, factory: e.factory, factory_label: e.factoryLabel,
    generation: e.generation, event_type: e.eventType, launch_id: e.launchId, token: e.token, creator: e.creator,
    pool_id: e.poolId, hook: e.hook, market_count: e.marketCount, tx_hash: e.txHash, block_number: e.blockNumber,
    block_hash: e.blockHash, block_timestamp: blockTimes.get(e.blockNumber) ?? null,
    log_index: e.logIndex, source: e.source, decoder_version: e.decoderVersion }));
  for (let i = 0; i < rows.length; i += 200) {
    const r = await fetch(`${url}/rest/v1/chain_events?on_conflict=id`, { method: "POST", headers, redirect: "error", body: JSON.stringify(rows.slice(i, i + 200)), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`chain_events write ${r.status}`);
  }
  const block = await rpc<{ hash: string } | null>("eth_getBlockByNumber", ["0x" + to.toString(16), false]);
  if (!block?.hash) throw new Error(`checkpoint block ${to} unavailable`);
  // Checkpoint must never regress: a backfill or slower concurrent
  // run finishing late would otherwise rewind resume position and
  // freshness (2026-12-30 reaudit). Events above are idempotent
  // upserts, so skipping only the checkpoint write is safe.
  const cur = await fetch(`${url}/rest/v1/indexer_checkpoints?select=block_number&name=eq.hookit-launches`,
    { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!cur.ok) throw new Error(`checkpoint read ${cur.status}`);
  const curRows = await cur.json() as { block_number: number }[];
  if (curRows[0] && Number(curRows[0].block_number) >= to) {
    console.log(`wrote ${rows.length} events, checkpoint kept at ${curRows[0].block_number} (run ended at ${to})`);
    continue;
  }
  const r2 = await fetch(`${url}/rest/v1/indexer_checkpoints?on_conflict=name`, { method: "POST", headers, redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify([{ name: "hookit-launches", chain_id: INK_CHAIN_ID, block_number: to, block_hash: block.hash, updated_at: new Date().toISOString() }]) });
  if (!r2.ok) throw new Error(`checkpoint write ${r2.status}`);
  console.log(`wrote ${rows.length} events, checkpoint ${to}`);
  }
}
main().catch((e) => {
  console.error(e);
  // Workflow annotation, same rationale as refresh: run logs need
  // admin rights, annotations are public-API readable. Redact the
  // service key if it ever appears; cap and escape metacharacters.
  const message = e instanceof Error ? e.message : String(e);
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  const safe = (key ? message.split(key).join("[redacted]") : message)
    .slice(0, 400).replace(/%/g, "%25").replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  console.log(`::error title=indexer failed::${safe}`);
  process.exit(1);
});
