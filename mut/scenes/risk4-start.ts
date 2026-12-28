/** Starts of the helper while owners wait. risk4-start.ts '<json>' <seed> <seed> ... One line a seed, then the sum.
 * N owners in M markets asked; the helper starts when the wishes have <left> slots left (a number, or [from, to]: spread evenly). S other seats a market.
 * kind: clean | launch (K markets are launched in the slot of the start, an owner opens and asks in each as soon as it has a pool) | none (no market of the dex exists for <lonely> slots after the start; then the markets come and the owners ask, all with 150 slots)
 *       slow (every answer takes 1.5 to 3.5 s for the first <sick> ms) | fails (that part of the first <sick> ms fails: <part>) | lists (only lists fail in the first <sick> ms) | reads (only accounts fail) */
import * as ord from "../../rewrite/vendor/companions/orders.js"; import type { Seat } from "../../rewrite/e2e/seatworld.js";
import { Helper } from "../helper.js"; import { Sim, type Habit } from "./sim.js";
const o = { N: 8, M: 8, S: 2, pm: 120, ms: 240, left: 45, kind: "clean", K: 3, lonely: 300, sick: 8_000, part: 0.6, ...JSON.parse(process.argv[2]!) } as any; let F = 0, A = 0, R = 0; const firsts: number[] = [], lates: number[] = [];
for (const seed of process.argv.slice(3).map(Number)) {
  const s = new Sim(seed), { w } = s; s.slotMs = Array.isArray(o.ms) ? o.ms : [o.ms, o.ms]; const l: any[] = [], us: Seat[] = [], at = new Map<Seat, number>(), done = new Map<Seat, number>(), due = new Map<number, Seat[]>();
  const ask = (x: Seat) => { const r = w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); if (!r.ok) throw new Error(`ask ${(r as any).code}`); at.set(x, w.slot); };
  const build = async () => { for (let i = 0; i < o.M; i++) l.push(await s.market(`T${i}`, 50_000)); for (let i = 0; i < o.M * o.S; i++) s.sit(l[i % o.M], 100, i % (2 * o.M) < o.M, 9_000); for (let i = 0; i < o.N; i++) us.push(s.sit(l[i % o.M], 60 + (i % 7) * 20, i % 2 === 0, 9_000)); };
  s.each.push((n) => { for (const x of due.get(n) ?? []) ask(x); for (const x of at.keys()) if (!done.has(x) && !s.open(x)) done.set(x, n); });
  s.saver([s.node()], { perMin: 240 }); if (o.kind !== "none") await build(); await s.run(60 + (seed % 23));
  const h: Habit = {}, born = { t: 0 }, sick = () => s.t - born.t < o.sick; if (["fails", "lists", "reads"].includes(o.kind)) h.also = (m) => { if (sick() && (o.kind === "fails" || (o.kind === "lists") === (m === "getProgramAccounts")) && s.dice() < o.part) throw new Error("503 Service Unavailable"); return undefined; };
  let start = w.slot; const go = () => { start = w.slot; born.t = s.t; if (o.kind === "slow") h.takes = [1_500, 3_500]; return s.saver([s.node(h)], { perMin: o.pm, as: Helper }); }; let k: any;
  if (o.kind === "none") { k = go(); await s.run(o.lonely); await build(); start = w.slot; for (const x of us) ask(x); }
  else { const [a, b] = Array.isArray(o.left) ? o.left : [o.left, o.left], begin = w.slot + 151, when = us.map((_, i) => begin - (150 - Math.round(us.length > 1 ? a + ((b - a) * i) / (us.length - 1) : a))); for (const [i, x] of us.entries()) { const n = when[i]!; due.set(n, [...(due.get(n) ?? []), x]); } await s.run(begin - w.slot); k = go(); }
  if (o.kind === "slow") void s.clock.sleep(o.sick).then(() => { h.takes = undefined; });
  const t0 = s.t, a0 = k.asked; if (o.kind === "launch") for (let i = 0; i < o.K; i++) { const p = await s.market(`N${i}`, 50_000), x = s.sit(p, 80, true, 9_000); us.push(x); ask(x); }
  await s.run(170, () => done.size === us.length); const took = [...done].map(([x, n]) => n - Math.max(start, at.get(x)!)).sort((x, y) => x - y), rate = Math.round(((k.asked - a0) * 60_000) / (s.t - t0)), c = k.facts().closes ?? {};
  F += done.size; A += us.length; R = Math.max(R, rate); if (took.length) firsts.push(took[0]!); lates.push(took.at(-1) ?? -1); const mine = us.map((x) => (done.has(x) ? "+" : "-")).join("");
  console.log(`seed ${seed}: ${done.size}/${us.length} first ${took[0]} last ${took.at(-1)} ${rate}/min closes ${JSON.stringify(c)} conserved ${w.conserved()} ${mine}`); for (const x of s.savers) s.kill(x.is);
}
console.log(`SUM ${process.argv[2]} ${F}/${A} first ${Math.min(...firsts)}-${Math.max(...firsts)} last ${Math.max(...lates)} most ${R}/min`); process.exit(0);
