// Local load rehearsal over pure scoring/monitor paths (no network,
// no production). Reports p50/p95 for a synthetic 3600-launch board.
import { scorePool } from "../shared/scoring";

const N = 3600, ROUNDS = 5;
const times: number[] = [];
for (let r = 0; r < ROUNDS; r++) {
  const t0 = performance.now();
  let sum = 0;
  for (let i = 0; i < N; i++) {
    const s = scorePool({
      address: "0x" + i.toString(16).padStart(40, "0"),
      name: `Launch ${i}`, ticker: `L${i}`, creator: "0x" + "b".repeat(40),
      launchedAt: Math.floor(Date.now() / 1000) - i * 60,
      marketCap: 10_000 + i * 100, liquidity: 1_000 + (i % 500) * 200,
      volume24h: i * 10, trades24h: i % 300, change24h: (i % 40) - 20,
      hookTaxBps: 100, hooks: {}, creatorLaunches: i % 5,
      effectiveFeeBps: 100, evolve: false, evolveFeeBps: null,
      evolveDao: false, gatedBuy: false, velocityFee: false,
      coverage: "complete", unknowns: [], markets: [], modules: {},
      quoteAsset: "ETH", rail: "", factory: "", poolId: "",
      marketCount: 1, floorValue: 0, priceEth: 0, volume1h: 0,
      change1h: null, drawdown6h: null, fetchedAt: 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any, i % 5, Math.floor(Date.now() / 1000));
    sum += s.score;
  }
  times.push(performance.now() - t0);
  if (!Number.isFinite(sum)) throw new Error("non-finite score sum");
}
times.sort((a, b) => a - b);
const p = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))]!;
console.log(JSON.stringify({ launches: N, rounds: ROUNDS, p50ms: +p(0.5).toFixed(1), p95ms: +p(0.95).toFixed(1), network: false }));
