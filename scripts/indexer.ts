// Bounded Ink indexer: eth_getLogs for verified Hookit factories, <=900-block
// ranges (public RPC limit), confirmation depth, dedupe, optional Supabase write.
// Usage: bun scripts/indexer.ts [--from N --to N] [--write] [--allow-gap]
// Without --write it only prints decoded events (dry-run). Checkpoint advances
// only after a successful write. Run from GitHub Actions/cron, never per visitor.
import { decodeLog, dedupeEvents, FACTORIES, INK_CHAIN_ID, INK_RPC, TOPIC, type RawLog } from "../shared/radar";
import {
  readCappedBody, validateSupabaseOrigin,
} from "../functions/_lib/supabase";
const RPC = process.env.INK_RPC_URL || INK_RPC;
const CONFIRMATIONS = Number(process.env.INDEXER_CONFIRMATIONS || 12);
if (!Number.isInteger(CONFIRMATIONS) || CONFIRMATIONS < 0)
  throw new Error("INDEXER_CONFIRMATIONS must be a non-negative integer");
// Deterministic failures (size cap, invalid JSON, JSON-RPC
// error, missing result) must not be retried (reaudit 15):
// re-downloading a >64MB getLogs body 3x per batch, every cron
// run, only amplifies a poison response. Network/timeout/HTTP
// failures stay retryable.
class FatalRpcError extends Error {}
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  // Bounded bodies (reaudit 13): getLogs ranges can be large
  // (64MB), every other call here is a short hex/block header
  // (64KB). Upstream error text is never propagated: fixed
  // reason plus numeric code/status only.
  const cap = method === "eth_getLogs" ? 64 * 1024 * 1024 : 64 * 1024;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(RPC, { method: "POST", signal: AbortSignal.timeout(20_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`RPC HTTP ${res.status}`);
      }
      const buf = await readCappedBody(res, cap);
      if (!buf) throw new FatalRpcError("RPC response exceeded size cap");
      let data: { result?: T; error?: { code?: unknown } };
      try {
        data = JSON.parse(new TextDecoder().decode(buf)) as typeof data;
      } catch { throw new FatalRpcError("RPC returned invalid JSON"); }
      if (data.error) {
        const code = typeof data.error.code === "number"
          ? ` ${data.error.code}` : "";
        throw new FatalRpcError(`RPC error${code}`);
      }
      if (data.result === undefined) throw new FatalRpcError("RPC returned no result");
      return data.result as T;
    } catch (e) {
      if (e instanceof FatalRpcError || attempt === 2) throw e;
      await Bun.sleep(500 * 2 ** attempt + Math.random() * 250);
    }
  }
  throw new Error("unreachable");
}
const arg = (n: string) => {
  const i = process.argv.indexOf(n);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  // Missing value is a usage error (reaudit 16): --from with no
  // value silently resumed from checkpoint in write mode.
  if (!v || v.startsWith("--")) throw new Error(`${n} requires a value`);
  return v;
};
for (const a of process.argv.slice(2)) {
  if (a.startsWith("--")
      && !["--from", "--to", "--write", "--allow-gap"].includes(a))
    throw new Error(`unknown flag ${a}`);
}

interface Checkpoint { block_number: number; block_hash: string }

/** Write-mode Supabase handle: origin validated before the
 *  service key is sent anywhere (reaudit 13). */
function supabaseWriteEnv(): { url: string; key: string } {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key)
    throw new Error("--write needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY");
  return { url: validateSupabaseOrigin(url.replace(/\/$/, "")), key };
}

async function readCheckpoint(
  url: string, key: string,
): Promise<Checkpoint | null> {
  const r = await fetch(`${url}/rest/v1/indexer_checkpoints?select=block_number,block_hash&name=eq.hookit-launches`,
    { headers: { apikey: key, authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000) });
  if (!r.ok) {
    await r.body?.cancel().catch(() => undefined);
    throw new Error(`checkpoint read ${r.status}`);
  }
  const buf = await readCappedBody(r, 64 * 1024);
  if (!buf) throw new Error("checkpoint read exceeded size cap");
  let rows: Checkpoint[];
  try {
    rows = JSON.parse(new TextDecoder().decode(buf)) as Checkpoint[];
  } catch { throw new Error("checkpoint read returned invalid JSON"); }
  if (!Array.isArray(rows)) throw new Error("checkpoint read malformed");
  if (!rows[0]) return null;
  const block = Number(rows[0].block_number);
  if (!Number.isSafeInteger(block) || block < 0
      || typeof rows[0].block_hash !== "string" || !rows[0].block_hash)
    throw new Error("checkpoint read malformed");
  return { block_number: block, block_hash: rows[0].block_hash };
}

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
  const allowGap = process.argv.includes("--allow-gap");
  let start: number | undefined = arg("--from") ? Number(arg("--from")) : undefined;
  if (start !== undefined && (!Number.isInteger(start) || start < 0))
    throw new Error("--from must be a non-negative integer block");
  const toArg = arg("--to") ? Number(arg("--to")) : undefined;
  if (toArg !== undefined && (!Number.isInteger(toArg) || toArg < 0))
    throw new Error("--to must be a non-negative integer block");
  const finalTo = Math.min(toArg ?? confirmed, confirmed);
  let db: { url: string; key: string } | null = null;
  if (write) {
    db = supabaseWriteEnv();
    // Always read the checkpoint in write mode (reaudit 13),
    // even with an explicit --from: resume position, gap and
    // reorg checks all depend on it. A failed read fails the
    // run: falling back to a recent window would silently skip
    // everything between the real checkpoint and that window.
    const checkpoint = await readCheckpoint(db.url, db.key);
    if (checkpoint) {
      // Reorg guard: the stored hash must still be the canonical
      // block at that height before resuming past it. Mismatch
      // or unavailable block fails closed; an operator decides.
      const stored = await rpc<{ hash: string } | null>(
        "eth_getBlockByNumber",
        ["0x" + checkpoint.block_number.toString(16), false]);
      if (!stored?.hash
          || stored.hash.toLowerCase() !== checkpoint.block_hash.toLowerCase())
        throw new Error(
          `checkpoint block ${checkpoint.block_number} hash mismatch; refusing to resume`);
      if (start === undefined) start = checkpoint.block_number + 1;
      else if (start > checkpoint.block_number + 1 && !allowGap)
        throw new Error(
          `--from ${start} leaves a gap after checkpoint ${checkpoint.block_number}; pass --allow-gap to accept`);
    } else if (start === undefined) {
      // Bootstrap must be explicit: guessing a start window for
      // a fresh checkpoint would silently skip history forever.
      throw new Error(
        "no indexer checkpoint; pass explicit --from to bootstrap");
    }
  }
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
  // Shape-check the result (reaudit 14): a non-array result
  // crashed on .map with an opaque TypeError, and an unbounded
  // array could exhaust memory before decodeLog's per-log
  // guards run. Fail the run without advancing the checkpoint
  // (never truncate: skipped logs would be lost forever).
  // 900 blocks of factory launches stay far below this bound.
  if (!Array.isArray(logs) || logs.length > 200_000)
    throw new Error("RPC eth_getLogs returned a malformed result");
  const decoded = logs.map(decodeLog);
  const droppedLogs = decoded.filter((e) => !e).length;
  // The getLogs filter already restricts to known factories and
  // topics, so undecodable logs are anomalous (reaudit 16): a
  // batch of malformed logs previously produced zero events, a
  // green run, and a checkpoint advanced past real launches.
  // Tolerate a stray poison log; fail past a small bound.
  if (droppedLogs > Math.max(2, Math.floor(logs.length * 0.01)))
    throw new Error(
      `RPC eth_getLogs returned ${droppedLogs} undecodable logs of ${logs.length}; refusing to advance checkpoint`);
  const removedIds = [...new Set(decoded
    .filter((e) => e?.removed).map((e) => e!.id))];
  const events = dedupeEvents(decoded.filter(Boolean) as never[]);
  // Range bound (reaudit 15): a broken/compromised RPC must not
  // inject events outside the requested window (future-dated
  // radar rows, or a replayed txHash:logIndex rewriting a stored
  // event). Fail the batch; the checkpoint does not advance.
  for (const e of events) {
    if (e.blockNumber < from || e.blockNumber > to)
      throw new Error(
        `RPC eth_getLogs returned event at block ${e.blockNumber} outside ${from}-${to}`);
  }
  console.log(JSON.stringify({ chainId, head, confirmed, from, to, rawLogs: logs.length, droppedLogs, removed: removedIds.length, events: events.length, sample: events.slice(0, 3) }, null, 2));
  // Dry-run scans the whole requested range (reaudit 16): it
  // previously exited after the first 900-block batch, reporting
  // a partial scan as complete.
  if (!write) continue;
  const { url, key } = db!;
  const headers = { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json", prefer: "resolution=merge-duplicates,return=minimal" };
  // Block timestamps, so radar signal times are event times, not
  // batch-observed times (live sample: +5 min, worse on catch-up).
  // Bounded: one read per distinct event block in this <=900 range.
  const blockTimes = new Map<number, string>();
  const blockHashes = new Map<number, string>();
  // Bounded concurrency (reaudit 16): sequential header reads
  // (up to 900 per batch, each retrying) could exceed the
  // workflow timeout before the checkpoint write, repeating the
  // same batch every run.
  const headerBlocks = [...new Set(events.map((e) => e.blockNumber))];
  for (let i = 0; i < headerBlocks.length; i += 8) {
    await Promise.all(headerBlocks.slice(i, i + 8).map(async (n) => {
      const b = await rpc<{ timestamp: string; hash?: string } | null>("eth_getBlockByNumber", ["0x" + n.toString(16), false]);
      if (b?.hash) blockHashes.set(n, b.hash.toLowerCase());
      const ts = b ? parseInt(b.timestamp, 16) : NaN;
      if (Number.isSafeInteger(ts) && ts > 0 && ts < 4102444800)
        blockTimes.set(n, new Date(ts * 1000).toISOString());
    }));
  }
  // Block-hash bound (reaudit 15): an event whose blockHash
  // disagrees with the canonical header for its block is forged
  // or reorged away; fail the batch instead of storing it and
  // advancing the checkpoint past it.
  for (const e of events) {
    const canonical = blockHashes.get(e.blockNumber);
    if (canonical && e.blockHash && e.blockHash.toLowerCase() !== canonical)
      throw new Error(
        `event ${e.id} blockHash does not match canonical block ${e.blockNumber}`);
  }
  const rows = events.map((e) => ({ id: e.id, chain_id: e.chainId, factory: e.factory, factory_label: e.factoryLabel,
    generation: e.generation, event_type: e.eventType, launch_id: e.launchId, token: e.token, creator: e.creator,
    pool_id: e.poolId, hook: e.hook, market_count: e.marketCount, tx_hash: e.txHash, block_number: e.blockNumber,
    block_hash: e.blockHash, block_timestamp: blockTimes.get(e.blockNumber) ?? null,
    log_index: e.logIndex, source: e.source, decoder_version: e.decoderVersion }));
  for (let i = 0; i < rows.length; i += 200) {
    const r = await fetch(`${url}/rest/v1/chain_events?on_conflict=id`, { method: "POST", headers, redirect: "error", body: JSON.stringify(rows.slice(i, i + 200)), signal: AbortSignal.timeout(30_000) });
    await r.body?.cancel().catch(() => undefined);
    if (!r.ok) throw new Error(`chain_events write ${r.status}`);
  }
  // Reorg removals delete stored rows (reaudit 16): a removed
  // log for an event stored in an earlier batch previously left
  // the reorged-out launch in Radar indefinitely.
  for (let i = 0; i < removedIds.length; i += 100) {
    const list = removedIds.slice(i, i + 100)
      .map((id) => `"${id.replace(/"/g, "")}"`).join(",");
    const r = await fetch(
      `${url}/rest/v1/chain_events?id=in.(${list})`,
      { method: "DELETE", headers, redirect: "error",
        signal: AbortSignal.timeout(30_000) });
    await r.body?.cancel().catch(() => undefined);
    if (!r.ok) throw new Error(`chain_events reorg delete ${r.status}`);
  }
  const block = await rpc<{ hash: string } | null>("eth_getBlockByNumber", ["0x" + to.toString(16), false]);
  if (!block?.hash) throw new Error(`checkpoint block ${to} unavailable`);
  // Checkpoint must never regress (reaudit 13): conditional
  // PATCH only advances a row still behind this batch, atomically
  // in the database. A backfill or slower concurrent run
  // finishing late updates no row instead of rewinding resume
  // position. Events above are idempotent upserts, so skipping
  // only the checkpoint write is safe.
  const patch = await fetch(
    `${url}/rest/v1/indexer_checkpoints?name=eq.hookit-launches&block_number=lt.${to}`,
    { method: "PATCH", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { ...headers, prefer: "return=representation" },
      body: JSON.stringify({ chain_id: INK_CHAIN_ID, block_number: to, block_hash: block.hash, updated_at: new Date().toISOString() }) });
  if (!patch.ok) {
    await patch.body?.cancel().catch(() => undefined);
    throw new Error(`checkpoint write ${patch.status}`);
  }
  const patchBuf = await readCappedBody(patch, 64 * 1024);
  if (!patchBuf) throw new Error("checkpoint write exceeded size cap");
  let patched: unknown[] = [];
  try {
    patched = JSON.parse(new TextDecoder().decode(patchBuf)) as unknown[];
  } catch { throw new Error("checkpoint write returned invalid JSON"); }
  if (Array.isArray(patched) && patched.length) {
    console.log(`wrote ${rows.length} events, checkpoint ${to}`);
    continue;
  }
  // No row advanced: either a checkpoint at/past this batch
  // already exists, or there is no row yet (bootstrap insert).
  const cur = await readCheckpoint(url, key);
  if (cur && cur.block_number >= to) {
    console.log(`wrote ${rows.length} events, checkpoint kept at ${cur.block_number} (run ended at ${to})`);
    continue;
  }
  if (cur) throw new Error("checkpoint write made no progress");
  const r2 = await fetch(`${url}/rest/v1/indexer_checkpoints`, { method: "POST", redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: { ...headers, prefer: "return=minimal" },
    body: JSON.stringify([{ name: "hookit-launches", chain_id: INK_CHAIN_ID, block_number: to, block_hash: block.hash, updated_at: new Date().toISOString() }]) });
  await r2.body?.cancel().catch(() => undefined);
  if (!r2.ok) {
    // A concurrent bootstrap may have inserted first; accept
    // only if its checkpoint is already at/past this batch.
    const raced = await readCheckpoint(url, key).catch(() => null);
    if (raced && raced.block_number >= to) {
      console.log(`wrote ${rows.length} events, checkpoint kept at ${raced.block_number} (run ended at ${to})`);
      continue;
    }
    throw new Error(`checkpoint write ${r2.status}`);
  }
  console.log(`wrote ${rows.length} events, checkpoint ${to}`);
  }
}
main().catch((e) => {
  console.error(e);
  // Workflow annotation, same rationale as refresh: run logs need
  // admin rights, annotations are public-API readable. Errors
  // above carry fixed reasons only (no upstream bodies); still
  // redact the service key if it ever appears, cap and escape.
  const message = e instanceof Error ? e.message : String(e);
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  const safe = (key ? message.split(key).join("[redacted]") : message)
    .slice(0, 400).replace(/%/g, "%25").replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  console.log(`::error title=indexer failed::${safe}`);
  process.exit(1);
});
