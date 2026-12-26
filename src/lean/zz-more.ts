import { BEGIN, play, type NodeOf, type PoolOf } from "./zz-scene.ts";
const F = BEGIN + 40_000, L = 50e9, wide = { lo: -443_584, hi: 443_584, l: L }, good: PoolOf = { every: 64, vault: L * 1.02, pos: () => [wide] }, two = { rtt: 120, ready: 100, late: 60 };
const words = async (what: string, nodes: NodeOf[]) => { let k = 0, after = 0; const x = await play({ secs: 100, nodes, markets: Array.from({ length: 20 }, () => [good]), order: (t) => (t > BEGIN + 15_000 && t % 485 === 0 ? [k++ % 20] : []), onTick: (_, t) => { if (t > F + 5_000) after++; } }); console.log(`${what.padEnd(80)} prices from 5 s after ${after} | orders ${x.orders}, without a price ${x.none} | longest gap ${Math.max(...x.gap.values())} ms | slot believed - true ${x.newest}`); };
const far = { ...two, tell: (s: number) => s + 5_000 };
await words("control: node 2's websocket is always 5,000 ahead, node 1 never quiet", [{}, far]);
for (const ms of [700, 1_000, 2_000]) await words(`the same, node 1's websocket quiet for ${ms} ms once`, [{ quiet: (t) => t > F && t < F + ms }, far]);
await words("control: node 2 good, node 1's websocket quiet for 2,000 ms once", [{ quiet: (t) => t > F && t < F + 2_000 }, two]);
const flip: PoolOf = { every: 1, vault: 0, pos: () => [], price: (s) => 1.1 ** (s % 10) };
for (const [n, his, jump] of [[10, 0, true], [10, 10, false], [10, 10, true], [30, 10, true]] as const) {
  let k = 0, q = 0; const x = await play({ secs: 60, markets: Array.from({ length: 83 }, (_, i) => (i < n ? (jump ? [flip, flip, flip] : [good]) : [good])), hot: (i) => i < n, order: (t) => [...(t > BEGIN + 20_000 && t % 485 === 0 ? [n + (k++ * 7) % (83 - n)] : []), ...(his && t > BEGIN + 20_000 && t % (1_000 / his) === 0 ? [q++ % n] : [])] });
  const g = [...x.gap].filter(([m]) => Number(m.slice(1)) >= n).map(([, y]) => y); console.log(`${n} markets of his, jumping empty pools ${jump}, ${his} orders a second on them`.padEnd(80), `longest gap of the others ${Math.max(...g)} ms, over 12 s ${g.filter((y) => y > 12_000).length} of ${g.length}; orders without a price, all ${x.none} of ${x.orders}; median wait ${x.wait} ms; calls ${x.calls}; longest block ${x.slowest} ms`);
}
