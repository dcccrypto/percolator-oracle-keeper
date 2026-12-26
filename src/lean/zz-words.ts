// What the words of ONE of two nodes about slots and time do. Node 1 is good and heard throughout.
import { BEGIN, play, type NodeOf } from "./zz-scene.ts";
const F = BEGIN + 40_000, L = 50e9, wide = { lo: -443_584, hi: 443_584, l: L }, two = { rtt: 120, ready: 100, late: 60 };
const once = (n: number, far: number, step = 1): NodeOf["say"] => { let done = false; return (s, t) => (t > F && !done ? ((done = true), Array.from({ length: n }, (_, i) => s + far + i * step)) : []); };
const run = async (what: string, more: NodeOf, nodes: NodeOf[] = [{}, { ...two, ...more }]) => {
  let before = 0, after = 0, k = 0; const x = await play({ secs: 120, nodes, markets: Array.from({ length: 20 }, () => [{ every: 64, vault: L * 1.02, pos: () => [wide] }]), order: (t) => (t > BEGIN + 15_000 && t % 485 === 0 ? [k++ % 20] : []), onTick: (_, t) => { if (t < F) before++; else if (t > F + 5_000) after++; } });
  console.log(`${what.padEnd(60)} prices in 40 s before ${before}, in 75 s from 5 s after ${after} | orders ${x.orders}, without a price ${x.none}, median wait ${x.wait} ms | longest gap ${Math.max(...x.gap.values())} ms | slot believed - true ${x.newest}`);
};
await run("control: both good", {});
for (const n of [1, 2, 3, 4]) await run(`node 2's websocket: ${n} slots in a row, 5,000 ahead, once`, { say: once(n, 5_000) });
await run("node 2's websocket: 40 words, each 4 further, once", { say: once(40, 4, 4) });
for (const c of [500, 1_000, 1_900, 2_500]) await run(`node 2's clock is ${c} ms slow`, { clock: c });
