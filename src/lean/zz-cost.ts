// What reading the steps costs: some markets of a stranger whose pools (spacing 1, empty) change their price every few slots, beside 73 others.
import { BEGIN, play, type PoolOf } from "./zz-scene.ts";
const L = 50e9, wide = { lo: -443_584, hi: 443_584, l: L }, good: PoolOf = { every: 64, vault: L * 1.02, pos: () => [wide] };
const run = async (what: string, n: number, his: PoolOf[], orders = true) => {
  let k = 0; const total = 83, x = await play({ secs: 75, markets: Array.from({ length: total }, (_, i) => (i < n ? his : [good])), hot: (i) => i < n, order: (t) => (t > BEGIN + 20_000 && t % 485 === 0 && orders ? [n + (k++ * 7) % (total - n)] : []) });
  const others = [...x.gap].filter(([m]) => Number(m.slice(1)) >= n).map(([, g]) => g).sort((a, b) => a - b);
  console.log(`${what.padEnd(66)} the others: orders ${x.orders}, without a price in 2.5 s ${x.none}, median wait ${x.wait} ms, longest gap ${others.at(-1)} ms, over 12 s ${others.filter((g) => g > 12_000).length} of ${others.length} | calls ${x.calls}, longest block ${x.slowest} ms`);
};
const flip: PoolOf = { every: 1, vault: 0, pos: () => [], price: (s) => 1.1 ** (s % 10) }, still: PoolOf = { ...flip, price: () => 1 };
await run("control: no market of his", 0, []);
await run("control: 10 markets, 3 pools each, spacing 1, price stands", 10, [still, still, still]);
for (const [n, p] of [[1, 3], [3, 3], [10, 3]] as const) await run(`${n} markets, ${p} pools each, spacing 1, price jumps each slot`, n, Array.from({ length: p }, () => flip));
