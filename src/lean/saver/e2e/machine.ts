/**
 * saver/e2e/machine.ts — tries to break one sentence: "whatever nodes and strangers do within these limits, a pool past its stop is served within N slots".
 *
 * A seed makes a whole world: one to three pools close to their stop, some with a side that is too large, winners and losers in them, prices that run away, nodes that refuse, hang, lag, lie and lose, strangers
 * who trade all the time, stand under their line where nobody can close them, or mark seats themselves, slots of 200 to 400 ms, one or two savers, and restarts. What is measured is read from the chain after every slot.
 *
 *   served   the pool is past its stop, winners stand against it: slots without one of them being marked or closed
 *   out      slots until all of them are out
 *   left     what is left of the pool's money; paid = by the buffer
 *   stands   a mark half a percent or more away from its price: slots without a new one (while the pool is past its stop it has to wait)
 *
 * THE LIMITS (`LIMITS`): ONE node of each saver answers at least `perSec` requests a second when asked, is not further behind than `lag` slots, leaves nothing out, and has none of its other troubles for longer than `quiet` ms. The others may do whatever they like:
 * be dead, stand still, forge their clock, hide accounts, take transactions and lose them all.
 *   SEEDS=1-40 node --import tsx/esm src/lean/saver/e2e/machine.ts     prints one line a seed (LEAN_REAL_PROGRAMS=1)
 */
import { pathToFileURL } from "node:url";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { moneyOf } from "../work.js";
import { Sim, U, Watch, type Habit, type Process } from "./sim.js";

export const LIMITS = { perSec: 2, lag: 35, quiet: 4_000 } as const;
export interface Result { seed: number; what: string; served: number; out: number; left: number; paid: number; under: number; stands: number; wide: number; broke: number; slots: number; conserved: boolean; done: boolean; /** a mistake of our code that it caught */ slip?: string }

/** the pool's book says it lost `part` of its money already */
export function prime(s: Sim, p: Pool, part: number): void {
  const { w } = s, a = w.get(p.cfg)!, m = w.M(p.l.market), { equity } = moneyOf(w.P(p.lp), m), d = Buffer.from(a.data); d.writeBigUInt64LE((equity * BigInt(Math.round(part * 1e6))) / 1_000_000n, 392); d.writeBigUInt64LE(m.markPrice, 400); d.writeBigUInt64LE(BigInt(w.slot), 408); w.set(p.cfg, d, a.owner, a.lamports);
}
const pick = <T>(s: Sim, l: readonly T[]): T => l[Math.floor(s.dice() * l.length)];

/** one node within the limits, and up to three that are not, in any order */
export function nodesOf(s: Sim): { habits: Habit[]; perMin: number } {
  const good: (() => Habit)[] = [
    () => ({}), () => ({ perSec: s.between(2, 5) }), () => ({ burst: { off: 2_000, every: 20_000 } }), () => ({ burst: { off: LIMITS.quiet, every: 60_000 } }), () => ({ hangs: s.between(0.02, 0.25) }), () => ({ fails: s.between(0.05, 0.4) }),
    () => ({ short: 0.5 }), () => ({ lag: Math.floor(s.between(2, LIMITS.lag)) }), () => ({ loses: s.between(0.1, 0.5) }), () => ({ takes: [300, 1_900] }),
  ], any: (() => Habit)[] = [...good, () => ({ nulls: s.between(0.01, 0.9) }), () => ({ stops: s.between(0, 60_000) }), () => ({ forges: pick(s, [-300, 30, 110, 200, 100_000]), nulls: pick(s, [0, 0.3]) }), () => ({ ahead: pick(s, [30, 200, 100_000]) }), () => ({ hangs: 1 }), () => ({ fails: 1 }), () => ({ loses: 1 }), () => ({ lag: 200, loses: 0.5 }), () => ({ short: 1, nulls: 0.2 })];
  const habits = Array.from({ length: Math.floor(s.dice() * 4) }, () => pick(s, any)()); habits.splice(Math.floor(s.dice() * (habits.length + 1)), 0, pick(s, good)()); return { habits, perMin: pick(s, [120, 240, 600]) };
}
/** those of the worlds below a million, which were found with the first version: two of them may be bad, and in small ways only */
function firstNodes(s: Sim): { habits: Habit[]; perMin: number } {
  const one = (): Habit => pick<() => Habit>(s, [
    () => ({}), () => ({ perSec: s.between(2, 5) }), () => ({ burst: { off: 2_000, every: 20_000 } }), () => ({ burst: { off: LIMITS.quiet, every: 60_000 } }), () => ({ hangs: s.between(0.02, 0.25) }), () => ({ fails: s.between(0.05, 0.4) }),
    () => ({ nulls: s.between(0.01, 0.2) }), () => ({ short: 0.5 }), () => ({ lag: Math.floor(s.between(2, LIMITS.lag)) }), () => ({ loses: s.between(0.1, 0.5) }), () => ({ takes: [300, 1_900] }), () => ({ ahead: pick(s, [30, 200, 100_000]), nulls: 0.3 }),
  ])();
  const n = 1 + Math.floor(s.dice() * 3), habits = Array.from({ length: n }, one); for (const [i, h] of habits.entries()) if (h.ahead && habits.slice(0, i).some((x) => x.ahead)) habits[i] = { perSec: LIMITS.perSec }; while (habits.some((h) => h.ahead) && habits.length < 3) habits.push({ perSec: LIMITS.perSec }); if (habits.every((h) => h.ahead || h.nulls || h.short)) habits.push({ perSec: LIMITS.perSec }); return { habits, perMin: pick(s, [120, 240, 600]) };
}

export async function world(seed: number): Promise<Result> {
  const s = new Sim(seed), { w } = s, fast = s.between(200, 400); s.slotMs = [fast, Math.min(400, fast + s.between(0, 100))]; const early = seed % 5 === 0, what: string[] = [`${Math.round(fast)}ms${early ? " early" : ""}`], savers: Process[] = [], pools: { p: Pool; seats: Seat[]; see: Watch; up: boolean }[] = [];
  let start = (): Process => { throw new Error(); }; const begin = (): string => { const { habits, perMin } = (seed < 1e6 ? firstNodes : nodesOf)(s), two = s.dice() < 0.4; start = () => s.saver(habits.map((h) => s.node(h)), { perMin }); savers.push(start()); if (two) savers.push(start()); return [habits.map((h) => JSON.stringify(h)).join(" "), `${perMin}/min`, ...(two ? ["two"] : [])].join(" "); };
  // (in every fifth world the savers run before there is a market: first one with a pool and no position, as on the first day)
  const begun = early ? begin() : ""; for (let i = 0, n = 1 + Math.floor(s.dice() * 3); i < n; i++) {
    const p = await s.market(`T${i}`, 50_000); if (early && !i) await s.run(80); const up = s.dice() < 0.7, many = 1 + Math.floor(s.dice() * 11), size = s.between(4_000, 9_000) / many, seats = Array.from({ length: many }, () => s.sit(p, size, up, s.between(5_000, 9_000)));
    const others = Math.floor(s.dice() * 6); for (let j = 0; j < others; j++) seats.push(s.sit(p, s.between(50, 500), !up, s.between(3_000, 9_000))); prime(s, p, s.between(0.16, 0.19)); pools.push({ p, seats, up, see: new Watch(s, p, seats) }); what.push(`${many}/${others}${up ? "+" : "-"}`);
  }
  // strangers: some trade all the time on a market of their own or on that of a pool, some mark seats before we do
  const crowd = Math.floor(s.dice() * 3) * 10; if (crowd) { const p = await s.market("CROWD", 50_000), all = Array.from({ length: crowd }, () => s.sit(p, 100, s.dice() < 0.5, 4_000)), here = pools[0].p, him = s.sit(here, 20, pools[0].up, 9_000); what.push(`crowd ${crowd}`); s.each.push((slot) => { if (slot % 2 === 0) w.fill(pick(s, all), s.dice() < 0.5, BigInt(Math.floor(s.between(1, 20))) * U); if (slot % 7 === 0) w.fill(him, slot % 14 === 0, U); }); }
  if (s.dice() < 0.3) { what.push("marks"); s.each.push((slot) => { if (slot % 3) return; const x = pick(s, pools), y = pick(s, x.seats); if (s.open(y)) w.send([ord.closeWinner(x.p.keys, { seat: y.seat, portfolio: y.pfl })]); }); }
  if (s.dice() < 0.3) { what.push("lands late"); w.lag = 1 + Math.floor(s.between(1, 8)); }
  what.push(begun || begin());
  if (s.dice() < 0.4) { what.push("restarts"); let at = w.slot + 60 + Math.floor(s.between(0, 200)), back = 0; s.each.push((slot) => { if (slot === at) { s.kill(savers[0]); back = slot + Math.floor(s.between(2, 15)); } if (slot === back) { savers[0] = start(); at = slot + 60 + Math.floor(s.between(0, 200)); } }); }
  await s.run(40); for (const x of pools) s.price(x.p, x.up ? s.between(1.6, 5) : s.between(0.2, 0.6)); const from = w.slot, winners = () => pools.every((x) => !x.seats.some((y) => s.open(y) && (Number(w.P(y).legs[0].side) === 1) === x.up)); await s.run(700, () => pools.every((x) => x.see.over.length > 0 && w.slot - x.see.lastOver > 60) || pools.some((x) => x.see.over.length > 200)); const done = winners();
  const r: Result = { seed, what: what.join(" "), served: Math.max(...pools.map((x) => x.see.longest)), out: Math.max(...pools.map((x) => x.see.over.length)), left: Math.min(...pools.map((x) => x.see.left)), paid: Math.max(...pools.map((x) => x.see.paid)), under: Math.max(...pools.map((x) => x.see.under)), stands: Math.max(...pools.map((x) => x.see.stands)), wide: Math.max(...pools.map((x) => x.see.wide)), broke: pools.reduce((n, x) => n + x.see.broke.size, 0), slots: w.slot - from, conserved: w.conserved() === 0n, done, slip: s.lines.find((l) => /SENDING failed|(ROUND|DUE).*(Cannot |undefined|is not )/.test(l)) };
  for (const k of s.savers) k.stop.abort(); if (process.env.TELL) console.log(s.lines.slice(-Number(process.env.TELL)).join("\n"), "\n", JSON.stringify(s.savers.map((k) => k.is.facts()))); return r;
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let bad = 0; const most = Number(process.env.MOST ?? 75); const [a, b] = (process.env.SEEDS ?? "1-10").split("-").map(Number), until = performance.now() + 1_000 * Number(process.env.SECS ?? 1e6); for (let i = a; i <= (b ?? a) && performance.now() < until; i += Number(process.env.STEP ?? 1)) { const t = performance.now(); try { const r = await world(i), fail = r.served > most || r.stands > most || r.paid > 0.01 || r.broke > 0 || !r.conserved || r.left < 0.75 || !!r.slip; if (fail) bad++; console.log(`${String(i).padStart(4)} served ${String(r.served).padStart(3)} out ${String(r.out).padStart(3)} left ${(r.left * 100).toFixed(1)} paid ${r.paid.toFixed(2)} under ${r.under} stands ${r.stands} wide ${r.wide} broke ${r.broke} ${r.done ? "" : "(some stay) "}${r.conserved ? "" : "NOT CONSERVED "}${r.slots} slots ${((performance.now() - t) / 1000).toFixed(0)}s | ${r.what}${r.slip ? ` ${r.slip}` : ""}${fail ? " <- BROKEN" : ""}`); } catch (e) { bad++; console.log(`${i} ERROR ${(e as Error).stack?.split("\n").slice(0, 3).join(" ")}`); } } process.exit(bad ? 1 : 0);
}
