/** Hundreds of seats: what a stranger can do with them, and how many a saver can serve. (The scripts of the review of 27 Dec that broke the promise, S1, S4 and S6, as fixed cases) */
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Transaction } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import type { Seat } from "../../rewrite/e2e/seatworld.js";
import { prime } from "./machine.js";
import { Sim, Watch, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 900_000 }, N = 75;
/** `n` seats of $5 on the pool's own side, one winner of $9,000; `every`: somebody opens a small seat in another market every so many slots */
const beside = async (c: any, n: number, every: number, seed: number, o: { savers: number; nodes: number; perMin: number }): Promise<Watch> => {
  const s = new Sim(seed); s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), him = s.sit(p, 9_000, true, 9_000); for (let i = 0; i < n; i++) s.sit(p, 5, false, 20_000); const other = await s.market("X", 50_000); s.sit(other, 100, true, 9_000); prime(s, p, 0.185); const see = new Watch(s, p, [him]);
  for (let i = 0; i < o.savers; i++) s.saver(Array.from({ length: o.nodes }, () => s.node()), { perMin: o.perMin }); await s.run(60); if (every) s.each.push((slot) => { if (slot % every === 0) s.sit(other, 5, slot % (2 * every) === 0, 9_000); });
  s.price(p, 3); await s.run(700, () => see.longest > 2 * N || (see.over.length > 0 && s.w.slot - see.lastOver > 40)); c.diagnostic(`served within ${see.longest} slots, ${see.over.length} past the stop, ${(see.left * 100).toFixed(1)} % left`); assert.ok(see.over.length > 0, "it never got to its stop"); assert.ok(see.longest <= N, `${see.longest} slots`); assert.ok(s.w.slot - see.lastOver > 40, "it is over"); assert.ok(see.left > 0.95); return see;
};
for (const seed of [8, 21]) test(`REVIEW_S1 400 small seats on the pool's own side, and one more elsewhere every 8 slots (seed ${seed}): two savers with three good nodes, 120 requests a minute`, T, async (c) => { await beside(c, 400, 8, seed, { savers: 2, nodes: 3, perMin: 120 }); });
test("REVIEW_S1 600 small seats, one saver, one node, 120 requests a minute", T, async (c) => { await beside(c, 600, 0, 8, { savers: 1, nodes: 1, perMin: 120 }); });
test("CROWD_WINS 400 small winners beside a large one, 120 requests a minute: the large one is marked at once and closed, and the pool is served all the time", T, async (c) => {
  const s = new Sim(1); s.slotMs = [240, 240]; const p = await s.market("T0", 200_000), big = s.sit(p, 5_000, true, 9_000), l: Seat[] = [big, ...Array.from({ length: 400 }, () => s.sit(p, 5, true, 9_000))], see = new Watch(s, p, l), k = s.saver([s.node({ perSec: 2 })], { perMin: 120 }); await s.run(60); prime(s, p, 0.3); s.price(p, 1.3); const at = s.w.slot; let marked = 0, out = 0;
  await s.run(300, () => { if (!marked && s.w.get(big.seat)?.data[6] === 2) marked = s.w.slot - at; if (!out && !s.open(big)) out = s.w.slot - at; return false; }); const n = l.filter((x) => !s.open(x)).length; c.diagnostic(`served within ${see.longest} slots, the large one marked after ${marked} and closed after ${out}, ${n} of 401 closed in 300 slots, ${JSON.stringify(k.sends)}`); assert.ok(see.longest <= N, `${see.longest}`); assert.ok(marked && marked <= N && out && out <= 2 * N, `${marked} ${out}`); assert.ok(n >= 40, `${n}`);
});
// The number of seats that a saver closes within 75 slots when they get under their line together (docs/lean-saver.md, "How many seats")
for (const [n, perMin] of [[180, 120], [400, 240]] as const) test(`CROWD_FALLS ${n} seats get under their line together, ${perMin} requests a minute: none is under it for more than 75 slots, nobody is broke`, T, async (c) => {
  const s = new Sim(1); s.slotMs = [240, 240]; const p = await s.market("T0", 200_000, 50_000), l = [s.sit(p, 5_000, true, 2_300), ...Array.from({ length: n - 1 }, () => s.sit(p, 5, true, 2_300))], see = new Watch(s, p, l), k = s.saver([s.node({ perSec: perMin / 60 })], { perMin }); await s.run(60); s.price(p, 0.8);
  await s.run(500, () => !l.some((x) => s.open(x))); c.diagnostic(`under their line for ${see.under} slots at most, ${JSON.stringify(k.sends)}`); assert.equal(l.filter((x) => s.open(x)).length, 0); assert.ok(see.under > 0 && see.under <= N, `${see.under}`); assert.equal(see.broke.size, 0); assert.ok(see.paid <= 0);
});
for (const delay of [null, 0, 2]) test(`REVIEW_S4 the winner closes until the pool holds a 200th of its money${delay === null ? "" : `, a saver runs since before, ${delay} slots`}: whatever it still holds is closed, and the mark goes on`, T, async (c) => {
  const s = new Sim(3), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), him = s.sit(p, 9_000, true, 9_000); for (let i = 0; i < 4; i++) s.sit(p, 1_000, false, 3_000); if (delay !== null) { s.saver([s.node()]); await s.run(60); } prime(s, p, 0.25); if (delay) await s.run(delay);
  const now = () => { const m = w.M(p.l.market), lp = w.P(p.lp), l = lp.legs.find((x) => x.rawBasis > 0n); return { mark: m.markPrice, held: ((l?.rawBasis ?? 0n) * m.markPrice) / 1_000_000n, line: (lp.capital + lp.totalLockedMm) / 200n }; };
  for (let i = 0; i < 12; i++) { const x = now(), d = x.held - x.line; let q = (d * 1_000_000n) / x.mark; if (!i) q -= q / 100n; if (q <= 0n || !w.fill(him, false, q, true).ok) break; } const small = now(); if (delay === null) { prime(s, p, 0.25); s.saver([s.node()]); }
  const see = new Watch(s, p, [him]); await s.run(30); s.price(p, 2); const from = w.M(p.l.market).markPrice; await s.run(300); c.diagnostic(`it held ${small.held} of ${small.line * 200n}, served within ${see.longest}, mark ${from} -> ${w.M(p.l.market).markPrice}`); assert.ok(see.longest <= 10, `${see.longest}`); assert.equal(s.open(him), false); assert.ok(w.M(p.l.market).markPrice > from);
});
for (const floor of [0, 1_000_000]) test(`REVIEW_S6 the chain takes nothing under a fee of ${floor}, and the only node is 35 slots late: the fee that the marks climbed to serves the stop as well`, T, async (c) => {
  const s = new Sim(3); s.slotMs = [240, 240]; const p = await s.market("B", 50_000), l = Array.from({ length: 5 }, () => s.sit(p, 1_800, true, 9_000)); prime(s, p, 0.185); const see = new Watch(s, p, l), dear: Habit = { lag: 35, also: (m, a) => { if (m !== "sendTransaction") return undefined; let fee = 0; for (const i of Transaction.from(a[0]).instructions) if (i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 3) fee = Number(i.data.readBigUInt64LE(1)); return fee < floor ? "lost" : undefined; } };
  s.saver([s.node(dear)], { perMin: 240 }); await s.run(60); s.price(p, 3); await s.run(600, () => !l.some((x) => s.open(x))); c.diagnostic(`served within ${see.longest} slots, ${see.over.length} past the stop, ${(see.left * 100).toFixed(1)} % left`); assert.ok(see.over.length > 0); assert.ok(see.longest <= 50, `${see.longest}`); assert.equal(l.filter((x) => s.open(x)).length, 0); assert.ok(see.paid <= 0);
});
