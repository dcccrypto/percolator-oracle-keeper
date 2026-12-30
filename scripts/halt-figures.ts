/**
 * Worked examples of what a stop of the chain can cost a pool of ours, and measurements of what the wait after it costs. Examples, not bounds.
 *   node --import tsx/esm scripts/halt-figures.ts > scripts/halt-examples.md           (`halt.test.ts` compares that file with this, whole)
 *   node --import tsx/esm scripts/halt-figures.ts loss | stops SLOT_MS | starts | cost FIRST_SEED LAST_SEED        (loss: arithmetic; the others run the feed in made-up time and take minutes: halt-measured.json is what they gave)
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Sim } from "../src/lean/price/corpus/sim.ts";
import { Node } from "../src/lean/price/nodes.ts";
import type { Prices } from "../src/lean/price/index.ts";

/** a pool of $10,000: $1,900 is opened on a side (a fifth, less what the order's own fee takes); an opening pays 1.8 % when the side is full, a close nothing */
const SIDE = 1_900, FEE = 0.018;
/** what the pool loses, for each `move` that the price made while the chain stood: by a new order at the old price, and by those on the losing side who close at the old price and so do not pay what they lost */
export const byOrder = (move: number, side = SIDE): number => Math.max(0, side * (move - FEE)), byCloses = (move: number, side = SIDE): number => side * move;
export const usd = (n: number): string => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** the same two, as the program files gave them for a pool of $10,000 on a local chain (29 Dec 2026) */
const SEEN = new Map([[0.02, [3.8, 38]], [0.03, [22.8, 57]], [0.05, [60.8, 95]], [0.1, [155.8, 190]], [0.2, [345.8, 380]]]);
const table = (head: string[], rows: (string | number)[][]): string => [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
interface Measured { head: string; run: string; stops: number[][]; stopsBefore: number[][]; starts: [string, number, number, number][]; startsBefore: [string, number, number, number][]; faults: [string, number, ...number[]][] }
/** the whole of scripts/halt-examples.md */
export function examples(): string {
  const m = JSON.parse(readFileSync(new URL("./halt-measured.json", import.meta.url), "utf8")) as Measured, MOVES = [0.005, 0.01, 0.013, 0.015, 0.018, 0.02, 0.03, 0.05, 0.1, 0.2, 0.3, 0.5];
  return `# Examples and measurements, not bounds
Printed by \`scripts/halt-figures.ts\`; \`halt.test.ts\` compares this file with it, whole.

**No sum and no time here is a limit of anything.** A larger move, positions from before that are worth more by now, several markets or another failure of the providers bring other ones, larger ones too.

## 1. The price of before is served after a stop: what a pool of ours loses
**Assumed.** A pool of $10,000. $1,900 is opened on a side, for 1.8 %; a close is free. The price of the token has moved while the chain stood, and nobody has traded in its pools yet. One new order at the old price; and the losing side, opened at the old price, closes at it and does not pay what it lost.

${table(["the price moved by", "one new order", "closes of the losing side", "together", "run on the program files, 29 Dec 2026"], MOVES.map((x) => { const a = byOrder(x), b = byCloses(x), s = SEEN.get(x); return [`${+(x * 100).toFixed(1)} %`, usd(a), usd(b), usd(a + b), s ? (Math.abs(a - s[0]!) < 0.01 && Math.abs(b - s[1]!) < 0.01 ? "the same" : `ANOTHER: ${s.join(", ")}`) : "no"]; }))}

The same with a losing side from before: longs that were opened at a lower price, the token has risen to m times that before the stop, and falls by 20 % in it. They are worth m times what was opened, and the limit on openings does not bind them (arithmetic only):

${table(["m", "the losing side is worth", "its closes", "with one new order"], [1, 1.5, 2.5, 5, 10].map((x) => [x, usd(SIDE * x), usd(byCloses(0.2, SIDE * x)), usd(byOrder(0.2) + byCloses(0.2, SIDE * x))]))}

Ten markets priced in SOL, a pool of $10,000 each, SOL 20 % up, all opened at the old price: ${usd(10 * (byOrder(0.2) + byCloses(0.2)))}.

## 2. What the wait costs, measured in made-up time
From which length on a stop counts, for a provider that is asked for its slot every 3 s (a look) or every 15 s (nothing else is wanted of it): the shortest that can, and the shortest that does whenever it begins (6 beginnings tried):

${table(["slots of", "asked every 3 s: can", "does", "asked every 15 s: can", "does"], [220, 400, 600, 1000, 1500, 2000].map((ms) => { const [a, b] = countsFrom(3, ms), [c, d] = countsFrom(15, ms); return [`${ms} ms`, `${a} s`, `${b} s`, `${c} s`, `${d} s`]; }))}

The chain stands for ten minutes and goes on from a slot that lies before the newest one that was named. Nobody has a price until two providers have a word, and that is a minute after the chain has passed that one: there is no shorter way by itself, because nodes that start again in a stop show the same numbers. Slots of 400 ms, asked every 3 s. The program lets anybody end a market whose mark is more than ${STALE.toLocaleString("en-US")} slots old, and the robot posts a new one at ${RENEWED.toLocaleString("en-US")} at the latest while it has a price. So by this wait alone those can be ended whose mark was already so old when the chain went on (arithmetic, not run):

${table(["it goes on so many slots before", "two have a word after", "slots made until then", "can be ended: marks older than"], [0, 100, 1_000, 3_000, 5_000].map((n) => { const w = goneBack(n), made = Math.round(w * 2.5); return [n.toLocaleString("en-US"), `${w} s`, made.toLocaleString("en-US"), made > STALE ? "every market" : STALE - made >= RENEWED ? "none" : `${(STALE - made).toLocaleString("en-US")} slots`]; }))}

No stop, but one provider names slots that are 100,000 too high for 90 s and is right again: ${leapt(false)} s without a word after that. When it leaps by 100,000 once more before it is right again: ${leapt(true).toLocaleString("en-US")} s. The two others are right all the time.

The feed and the robots with the code of ${m.head.slice(0, 8)} (GitHub ${m.run}) in a made-up world: three providers, one market priced in SOL. SOL is 20 % up when the chain goes on, and the pools hear of it 40 slots later. Seconds from the end of the stop to the first price: the middle one of 5 seeds, the longest in brackets. "Old": prices of before that were served after the end.

${table(["slots of", "a stop of", "orders", "old", "robots", "old", "orders before #661", "old", "robots before #661", "old"], m.stops.map((x, i) => { const b = m.stopsBefore[i]!; return [`${x[0]} ms`, `${x[1]} s`, `${x[2]} s (${x[3]})`, x[4]!, `${x[5]} s (${x[6]})`, x[7]!, `${b[2]} s (${b[3]})`, b[4]!, `${b[5]} s (${b[6]})`, b[7]!]; }))}

The chain goes on all the time; ours is away and starts again. The longest time without a price for an order, the absence included:

${table(["away for", "disk kept", "disk empty", "before #661"], m.starts.filter((x) => x[0] === "kept").map((x) => { const e = m.starts.find((y) => y[0] === "empty" && y[1] === x[1])!, b = m.startsBefore.find((y) => y[0] === "kept" && y[1] === x[1])!; return [`${x[1]} s`, `${x[2]} s (${x[3]})`, `${e[2]} s (${e[3]})`, `${b[2]} s (${b[3]})`]; }))}

Nothing stops, but providers are at fault. Provider 1 does what is said, the two others have few calls (0.6 and 0.9 a second) and refuse a part of them. An order every 2 s. The longest time without a price in 1,200 s: the middle one of 12 seeds, the least and the most in brackets:

${table(["provider 1", "the others refuse", "now", "readings", "before #661", "readings"], m.faults.map((x) => [x[0], `${x[1]} %`, `${x[2]} s (${x[3]} to ${x[4]})`, x[5]!, `${x[6]} s (${x[7]} to ${x[8]})`, x[9]!]))}
`;
}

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
/** from which length on does a stop count as one, for a provider that is asked for its slot every `ask` s: the shortest that can, and the shortest that does whenever it begins */
export function countsFrom(ask: number, slotMs: number): [can: number, does: number] {
  let can = 0;
  for (let len = 1; ; len++) {
    let hits = 0; const N = 6;
    for (let k = 0; k < N; k++) {
      const T = 1.8e12, at = 300 + (k * ask) / N, slot = (s: number) => 1e6 + Math.floor(((Math.min(s, at) + Math.max(0, s - at - len)) * 1000) / slotMs); let t = T, stood = false;
      const node = new Node("x", { now: () => t } as never, { url: "https://x/" } as never), hear = (n: number) => (node as unknown as { hear(n: number): number }).hear(n);
      for (let s = 0; s < at + len + 70; s += ask) { t = T + s * 1000; hear(slot(s)); if (s > 130 && node.stood) stood = true; }
      if (stood) hits++;
    }
    if (hits && !can) can = len; if (hits === N) return [can, len]; if (len > 600) throw new Error("it never counts");
  }
}
/** in slots: a market whose mark is older may be ended by anybody (`maxStaleness` of our markets); the robot renews one that is so old (README "Helius away") */
const STALE = 4_500, RENEWED = 3_375;
/** for how long after `from` s are there fewer than `need` providers with a word, asked every 3 s, slots of 400 ms: the first names `slot`, the two others `rest` */
function silent(slot: (s: number) => number, rest: (s: number) => number, need: (goes: boolean[]) => boolean, from: number): number {
  const T = 1.8e12; let t = T, last = from; const l: Node[] = [0, 1, 2].map((i) => new Node("x", { now: () => t } as never, { url: "https://x/" } as never, () => l.filter((_, k) => k !== i)));
  for (let s = 0; s < from + 4_000; s += 3) { t = T + s * 1000; l.forEach((n, i) => (n as unknown as { hear(n: number): number }).hear(Math.floor((i ? rest : slot)(s)))); if (s >= from && !need(l.map((n) => n.goes))) last = s + 3; }
  return last - from;
}
/** the chain stands for ten minutes and goes on from a slot that lies `back` before the newest one that was named: until two have a word */
export const goneBack = (back: number): number => { const says = (s: number): number => 1e6 + 2.5 * Math.min(s, 300) + (s > 900 ? 2.5 * (s - 900) - back : 0); return silent(says, says, (g) => g.filter(Boolean).length >= 2, 900); };
/** no stop: the first names slots that are 100,000 too high, then 200,000 when `twice`, 90 s each, and is right again: until it has a word */
export const leapt = (twice: boolean): number => { const says = (s: number): number => 1e6 + 2.5 * s; return silent((s) => says(s) + (s < 300 ? 0 : s < 390 ? 1e5 : s < 480 && twice ? 2e5 : 0), says, (g) => g[0]!, twice ? 480 : 390); };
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
  const [, , part, a, b] = process.argv;
  if (part === "stops") await stops(Number(a ?? 400)); else if (part === "starts") await starts(); else if (part === "cost") await cost(Number(a ?? 1), Number(b ?? 12)); else if (part === "loss") loss(); else process.stdout.write(examples());
}
