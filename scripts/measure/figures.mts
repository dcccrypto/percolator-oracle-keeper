// figures.mts ROOT PART : what a stop of the chain costs. `loss` is arithmetic on the program's own terms, held against what the program files did (lane feed-halt-1229, loss.log); `stops` and `starts` run the price package of ROOT in made-up time
import { pathToFileURL } from "node:url";
const [, , root, part, only] = process.argv, { Sim } = await import(pathToFileURL(`${root}/src/lean/price/corpus/sim.ts`).href);
const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
if (part === "loss") {
  // a pool of $10,000: a side of $1,900 (a fifth at the most, less what the order's own fee takes); an opening pays 1.8 % at a full side, a close nothing. On the right: what the program files gave
  const SIDE = 1_900, FEE = 0.018, seen: [number, number, number][] = [[0.2, 30.4, 3.8], [1, 15.2, 19], [2, -3.8, 38], [3, -22.8, 57], [5, -60.8, 95], [10, -155.8, 190], [20, -345.8, 380]];
  console.log("1. $10,000 pool, a full side of $1,900. The price moves by so much while the chain stands and is served as it was. What the pool loses: by one new order that knows better; by those on the losing side who close at the old price; both");
  for (const [m, order, close] of seen) { const a = (SIDE * m) / 100 - SIDE * FEE, b = (SIDE * m) / 100; console.log(`  ${m} %: order ${usd(Math.max(0, a))}, closes ${usd(b)}, together ${usd(Math.max(0, a) + b)}; the program files gave ${usd(-order)} and ${usd(close)}: ${Math.abs(a + order) < 0.01 && Math.abs(b - close) < 0.01 ? "the same" : "ANOTHER"}`); }
  for (const m of [1.3, 1.5]) console.log(`  still off by ${m} % after the minute (6 Feb 2024): order ${usd(Math.max(0, SIDE * (m / 100 - FEE)))}, closes ${usd((SIDE * m) / 100)}`);
}
async function scene(o: { stop: number; slotMs: number; robots?: boolean; away?: number; empty?: boolean; seed: number }) {
  const sim: any = await Sim.make({ markets: [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], seed: o.seed, slotMs: o.slotMs }), AT = 90, on = AT + o.stop, make = sim.make;
  let first = Infinity, old = 0, robot = Infinity, gap = 0, last = AT;
  sim.make = (...x: unknown[]) => { const p = make(...x); p.onReading = (_id: string, r: { px: number }) => { const s = sim.s; if (!o.stop) { if (s > AT) { gap = Math.max(gap, s - last); last = s; } return; } if (s <= on) return; first = Math.min(first, s - on); if (r.px < 1.19) old++; }; return p; };
  if (o.robots) sim.cfg.rooms = false;
  try {
    sim.start();
    if (o.stop) { sim.at(AT, () => { sim.chain.pace(0); sim.solPool.set(sim.slot + 40, { price: sim.solPool.last.price * 1.2 }); }); sim.at(on, () => sim.chain.pace(o.slotMs)); }
    if (o.away !== undefined) { sim.at(AT, () => sim.impl.stop()); sim.at(AT + o.away, () => sim.restart(o.empty && "all")); }
    if (!o.robots) sim.every(1, () => sim.impl.want("A"), 30.3);
    sim.every(1, () => { void sim.impl.robot("A", null).then((r: unknown) => { if (r && sim.s > on) robot = Math.min(robot, sim.s - on); }); }, 30.6);
    await sim.run(on + (o.away ?? 0) + 150); gap = Math.max(gap, sim.s - last);
  } finally { sim.close(); }
  return { first, old, robot, gap };
}
const med = (l: number[]) => [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)]!, S = [1, 2, 3, 4, 5], n1 = (x: number) => (Number.isFinite(x) ? x.toFixed(0) : "none");
if (part === "stops") for (const stop of [30, 61, 70, 90, 120, 600, 1500]) {
  const slotMs = Number(only), a = [], b = []; for (const seed of S) { a.push(await scene({ stop, slotMs, seed })); b.push(await scene({ stop, slotMs, seed, robots: true })); }
  const f = a.map((x) => x.first), r = b.map((x) => x.robot);
  console.log(`  slots ${slotMs} ms, stop ${stop} s: orders ${n1(med(f))} s (${n1(Math.max(...f))}), old prices ${a.reduce((s, x) => s + x.old, 0)}; robots ${n1(med(r))} s (${n1(Math.max(...r))}), old prices ${b.reduce((s, x) => s + x.old, 0)}`);
}
if (part === "starts") for (const empty of [false, true]) for (const away of [2, 10, 20, 30, 40, 45, 50, 60, 120]) {
  const g: number[] = []; for (const seed of S) g.push((await scene({ stop: 0, slotMs: 400, seed, away, empty })).gap); console.log(`  disk ${empty ? "empty" : "kept"}, away ${away} s: ${n1(med(g))} s (${n1(Math.max(...g))})`);
}
