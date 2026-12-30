/**
 * What a stop of the chain can cost a pool of ours, and what the wait after it costs everybody else. Every figure on it in src/lean/price/README.md, "After a stop", is printed here (`halt.test.ts` holds the
 * dollars of the two together):
 *   node --import tsx/esm scripts/halt-figures.ts loss | stops SLOT_MS | starts | cost FIRST_SEED LAST_SEED        (no word: loss)
 * `loss` is arithmetic on the program's terms; the other three run the feed in made-up time and take minutes.
 */
import { pathToFileURL } from "node:url";
import { Sim } from "../src/lean/price/corpus/sim.ts";
import type { Prices } from "../src/lean/price/index.ts";

/** a pool of $10,000: at most $1,900 may be open on a side (a fifth, less what the order's own fee takes); an opening pays 1.8 % when the side is full, a close nothing */
const SIDE = 1_900, FEE = 0.018;
/** what the pool loses, for each `move` that the price made while the chain stood: by a new order at the old price, and by those on the losing side who close at the old price and so do not pay what they lost */
export const byOrder = (move: number, side = SIDE): number => Math.max(0, side * (move - FEE)), byCloses = (move: number, side = SIDE): number => side * move;
export const usd = (n: number): string => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** the same two, as the program files gave them for a pool of $10,000 on a local chain (29 Dec 2026) */
const SEEN = new Map([[0.02, [3.8, 38]], [0.03, [22.8, 57]], [0.05, [60.8, 95]], [0.1, [155.8, 190]], [0.2, [345.8, 380]]]);
/** what the README says */
export const said = (): Record<string, string> => ({ order: usd(byOrder(0.2)), closes: usd(byCloses(0.2)), together: usd(byOrder(0.2) + byCloses(0.2)), "still 1.5 % off": usd(byCloses(0.015)), "a move of 3 %": usd(byOrder(0.03) + byCloses(0.03)) });

function loss(): void {
  console.log("1. A pool of $10,000, $1,900 on a side. The price moves by so much while the chain stands, and the price of before is served. What the pool loses: by one new order; by closes of the losing side; both");
  for (const m of [0.005, 0.01, 0.013, 0.015, 0.02, 0.03, 0.05, 0.1, 0.2, 0.3, 0.5]) {
    const a = byOrder(m), b = byCloses(m), s = SEEN.get(m), same = s && Math.abs(a - s[0]!) < 0.01 && Math.abs(b - s[1]!) < 0.01;
    console.log(`  ${+(m * 100).toFixed(1)} %: ${usd(a)}, ${usd(b)}, together ${usd(a + b)} (${s ? (same ? "the program files gave the same" : `ANOTHER in the program files: ${s.join(", ")}`) : "arithmetic only"})`);
  }
  console.log(`  an order wins from ${+(FEE * 100).toFixed(1)} % on; ten markets priced in SOL with such a pool each, 20 %: ${usd(10 * (byOrder(0.2) + byCloses(0.2)))}`);
}

interface Seen { first: number; old: number; last: number; robot: number; gap: number }
interface Own { impl: { want(market: string): Promise<unknown> }; make(...a: unknown[]): Prices; world: { providers: { url: string; maxAccounts?: number; fault?: unknown }[]; fetch: typeof fetch }; cfg: { rooms?: boolean; providers: { callsPerSecond?: number; maxAccounts?: number }[] } }
/** seconds from the end of the stop to the first price of an order and of a robot, prices of before that were served after its end, how old the last price of before is at its end, and the longest time without one */
async function scene(o: { stop: number; slotMs: number; seed: number; robots?: boolean; away?: number; empty?: boolean }): Promise<Seen> {
  const sim = await Sim.make({ markets: [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], seed: o.seed, slotMs: o.slotMs }), own = sim as unknown as Own, AT = 90, on = AT + o.stop, make = own.make, x: Seen = { first: Infinity, old: 0, last: Infinity, robot: Infinity, gap: 0 };
  let before = AT;
  own.make = (...a) => { const p = make.apply(own, a); p.onReading = (_id, r) => {
    if (!o.stop) { if (sim.s > AT) { x.gap = Math.max(x.gap, sim.s - before); before = sim.s; } } else if (sim.s <= on) x.last = on - sim.s; else { x.first = Math.min(x.first, sim.s - on); if (r.px < 1.19) x.old++; }
  }; return p; };
  if (o.robots) own.cfg.rooms = false;
  try {
    sim.start();
    if (o.stop) { sim.at(AT, () => { sim.chain.pace(0); sim.solPool!.set(sim.slot + 40, { price: sim.solPool!.last.price * 1.2 }); }); sim.at(on, () => sim.chain.pace(o.slotMs)); }
    if (o.away !== undefined) { sim.at(AT, () => sim.impl.stop()); sim.at(AT + o.away, () => { void sim.restart(o.empty ? "all" : undefined); }); }
    if (!o.robots) sim.every(1, () => { void own.impl.want("A"); }, 30.3);
    sim.every(1, () => { const s = sim.s; void sim.impl.robot("A", null).then((r) => { if (r && s > on) { x.robot = Math.min(x.robot, s - on); if (o.robots && o.stop && r.px < 1.19) x.old++; } }); }, 30.6);
    await sim.run(on + (o.away ?? 0) + 150); x.gap = Math.max(x.gap, sim.s - before);
  } finally { sim.close(); }
  return x;
}
const middle = (l: number[]): number => [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)]!, s0 = (n: number): string => (Number.isFinite(n) ? n.toFixed(0) : "none"), both = (l: number[]): string => `${s0(middle(l))} s (${s0(Math.max(...l))})`, SEEDS = [1, 2, 3, 4, 5];

async function stops(slotMs: number): Promise<void> {
  for (const stop of [30, 61, 70, 80, 90, 120, 600, 1_500]) {
    const a: Seen[] = [], b: Seen[] = []; for (const seed of SEEDS) { a.push(await scene({ stop, slotMs, seed })); b.push(await scene({ stop, slotMs, seed, robots: true })); }
    const sum = (l: Seen[]): number => l.reduce((n, x) => n + x.old, 0), last = Math.min(...a.map((x) => x.last));
    console.log(`  slots of ${slotMs} ms, a stop of ${stop} s: orders ${both(a.map((x) => x.first))}, ${sum(a)} prices of before; robots ${both(b.map((x) => x.robot))}, ${sum(b)} of before; the last price from before its end is ${s0(last)} s old then: ${last <= 20 ? "the program still takes it" : "too old for the program"}`);
  }
}
async function starts(): Promise<void> {
  for (const empty of [false, true]) for (const away of [2, 10, 20, 30, 40, 45, 50, 60, 120]) { const g: number[] = []; for (const seed of SEEDS) g.push((await scene({ stop: 0, slotMs: 400, seed, away, empty })).gap); console.log(`  disk ${empty ? "empty" : "kept"}, away ${away} s: ${both(g)}`); }
}
/** nothing stops: provider 1 stands or is dead, the two others have few calls and refuse. An order every 2 s for 1,200 s */
async function cost(from: number, to: number): Promise<void> {
  for (let seed = from; seed <= to; seed++) for (const [what, share] of [["all well", 0], ["all well", 0.3], ["1 stands", 0], ["1 stands", 0.1], ["1 stands", 0.3], ["1 dead", 0.3]] as const) {
    const sim = await Sim.make({ markets: [{ id: "A", pools: [{ kind: "cp" }] }], seed }), own = sim as unknown as Own, P = own.world.providers, set = own.cfg.providers, real = own.world.fetch, make = own.make; let n = 0, last = 100, worst = 0;
    set[1]!.callsPerSecond = 0.6; P[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = 0.9;
    own.world.fetch = async (u, init) => { const i = P.findIndex((p) => String(u).startsWith(new URL(p.url).origin)); if (i > 0 && sim.random() < share) { await sim.clock.sleep(60); return new Response("no", { status: 429, headers: { "retry-after": "10" } }); } return real(u, init); };
    own.make = (...a) => { const p = make.apply(own, a); p.onReading = () => { if (sim.s < 100) return; n++; worst = Math.max(worst, sim.s - last); last = sim.s; }; return p; };
    try { sim.start(); sim.at(100, () => { if (what === "1 stands") P[0]!.fault = { frozen: sim.slot }; if (what === "1 dead") P[0]!.fault = { hang: true }; }); sim.every(2, () => { void own.impl.want("A"); }, 100); await sim.run(1_300); worst = Math.max(worst, sim.s - last); } finally { sim.close(); }
    console.log(`COST ${seed} ${what}, the others refuse ${share * 100} %: ${n} readings, longest without one ${worst.toFixed(0)} s`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [, , part = "loss", a, b] = process.argv;
  if (part === "stops") await stops(Number(a ?? 400)); else if (part === "starts") await starts(); else if (part === "cost") await cost(Number(a ?? 1), Number(b ?? 12)); else loss();
}
