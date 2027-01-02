/** A relay that the guardian has halted, on the real programs: what the saver sends then (Core's Op 12 for a broke seat) and what it does not (ops 16, 21, 22 and 23) */
import assert from "node:assert/strict";
import type { TransactionInstruction } from "@solana/web3.js";
import { readPortfolio } from "../../rewrite/core.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Nodes } from "../nodes.js";
import { Outsider } from "../outsider.js";
import { due, isHalted, wishGoes, type Pool as Read } from "../work.js";
import { setHalt } from "../../rewrite/vendor/companions/feedrelay.js";
import * as PF from "../../rewrite/vendor/companions/pushfeed.js";
import { prime } from "./machine.js";
import { Sim, crankOf } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 };
const stage = async (seed: number, money: number) => { const s = new Sim(seed); s.slotMs = [240, 240]; return { s, p: await s.market("T0", money) }; };
/** the mark goes to this price, by cranks of a stranger: no saver runs yet */
const move = async (s: Sim, p: Pool, x: number) => { const to = BigInt(Math.round(x * 1e6)); s.price(p, x); for (let i = 0; i < 600 && s.w.M(p.l.market).markPrice !== to; i++) { await s.run(14); s.w.send([crankOf(s.w, p.l)]); } assert.equal(s.w.M(p.l.market).markPrice, to, "the scene: the mark is at the price"); };
const halt = (s: Sim, p: Pool) => s.w.must([setHalt(s.w.ids.feed_relay, { cfg: p.l.relay, guardian: s.w.admin.publicKey, halt: true })]);
const of = (x: Seat) => ({ seat: x.seat, portfolio: x.pfl }), state = (s: Sim, x: Seat) => s.w.get(x.seat)!.data[6], units = (s: Sim, x: Seat) => s.w.P(x).legs[0]?.rawBasis ?? 0n;
/** the contracts that he would have left if this instruction landed now; the program says no error when it has nothing to do, so this is what the scene rests on */
const after = (s: Sim, ix: TransactionInstruction, x: Seat) => { const r = s.w.would([ix]); assert.ok(r, "the scene: the program takes it"); return readPortfolio(x.pfl, r.get(x.pfl.toBase58())!).legs[0]?.rawBasis ?? 0n; };
const ran = (s: Sim, n: number) => s.w.landed.filter((x) => x.ok && x.ops.includes(`risk_controller:${n}`)).length;
/** three longs win from a pool past its stop; the owner of the first one asks for a close, and somebody's op 21 marks his seat */
const marked = async (s: Sim, p: Pool) => { const [a, b, c] = [1, 2, 3].map(() => s.sit(p, 3_000, true, 9_000)); await move(s, p, 1.08); return { a, others: [b, c], mark: () => { prime(s, p, 0.3); s.w.must([ord.askClose(p.keys, { seat: a.seat, signer: a.kp.publicKey, qty: ord.ALL })], [a.kp]); s.w.must([ord.closeWinner(p.keys, of(a))]); assert.equal(state(s, a), 2, "the scene: the pool has marked him"); } }; };

/** what a close of ours would change: each of ops 16, 21, 22 and 23, and the seats */
const closes = (s: Sim) => [16, 21, 22, 23].map((n) => ran(s, n)), none = [0, 0, 0, 0];
/** where the pushers' price goes while the relay is halted: up, down, and away for a while and back */
const WAYS: readonly [string, (s: Sim, p: Pool) => Promise<void>][] = [["up 20 %", async (s, p) => { s.price(p, mark(s, p) * 1.2); await s.run(160); }], ["down 20 %", async (s, p) => { s.price(p, mark(s, p) * 0.8); await s.run(160); }], ["the same", async (s) => { await s.run(160); }],
  ["1 % down and back", async (s, p) => { const m = mark(s, p); s.price(p, m * 0.99); await s.run(100); s.price(p, m); await s.run(60); }], ["half and back", async (s, p) => { const m = mark(s, p); s.price(p, m * 0.5); await s.run(100); s.price(p, m); await s.run(60); }], ["double and back", async (s, p) => { const m = mark(s, p); s.price(p, m * 2); await s.run(100); s.price(p, m); await s.run(60); }]];
const mark = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).markPrice) / 1e6;
/** the saver works through all of it; nothing of his is sent, each seat holds what it held, and the mark stands */
const quiet = async (s: Sim, p: Pool, l: readonly Seat[], way: (typeof WAYS)[number]) => { const had = l.map((x) => units(s, x)), at = mark(s, p), was = closes(s); s.saver([s.node()]); await way[1](s, p); assert.deepEqual(closes(s).map((n, i) => n - was[i]!), none, way[0]); assert.deepEqual(l.map((x) => units(s, x)), had, way[0]); assert.equal(mark(s, p), at); assert.equal(s.w.conserved(), 0n); };
const lift = (s: Sim, p: Pool) => s.w.must([setHalt(s.w.ids.feed_relay, { cfg: p.l.relay, guardian: s.w.admin.publicKey, halt: false })]);

for (const way of WAYS) {
  test(`HALT_16 halted relay, a seat that asked and that the pool marked, the price goes ${way[0]}: the saver sends nothing, and no seat is marked or closed`, T, async () => { const { s, p } = await stage(31, 50_000), x = await marked(s, p); x.mark(); halt(s, p); assert.ok(after(s, ord.settleClose(p.keys, { ...of(x.a), relayCfg: p.l.relay, price: p.l.feed.key }), x.a) < units(s, x.a), "the scene: op 16 would close him"); await quiet(s, p, [x.a, ...x.others], way); });
  test(`HALT_21 halted relay, a pool past its stop, the price goes ${way[0]}: the saver marks nobody`, T, async () => { const { s, p } = await stage(36, 50_000), x = await marked(s, p); prime(s, p, 0.3); halt(s, p); assert.equal(s.w.would([ord.closeWinner(p.keys, of(x.a))])?.get(x.a.seat.toBase58())?.[6], 2, "the scene: op 21 would mark him"); await quiet(s, p, [x.a, ...x.others], way); });
  for (const long of [true, false]) test(`HALT_22 halted relay, a ${long ? "long" : "short"} under the line of its pool, the price goes ${way[0]}: the saver leaves it as it is`, T, async () => {
    const { s, p } = await stage(33, 50_000), a = s.sit(p, 1_000, long, 2_400), b = s.sit(p, 500, long, 9_000); await move(s, p, long ? 0.856 : 1.144); halt(s, p); assert.ok(s.open(a)); assert.equal(after(s, ord.closeUnder(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, seats: [of(a)] }), a), 0n, "the scene: op 22 would close him"); await quiet(s, p, [a, b], way); });
  test(`HALT_23 halted relay, a side worth more than half of the pool's money, the price goes ${way[0]}: the saver closes nobody against another`, T, async () => {
    const { s, p } = await stage(34, 20_000), l = Array.from({ length: 8 }, () => [s.sit(p, 1_100, true, 9_000), s.sit(p, 1_100, false, 140_000)]); await move(s, p, 6); halt(s, p); assert.ok(after(s, ord.closeTwo(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, long: of(l[0]![0]!), short: of(l[0]![1]!) }), l[0]![0]!) < units(s, l[0]![0]!), "the scene: op 23 would close some of him"); await quiet(s, p, l.flat(), way); });
}
test("HALT_OVER the halt is over: a marked seat, one under its line and a side that is too large are closed again", T, async (c) => {
  { const { s, p } = await stage(33, 50_000), a = s.sit(p, 1_000, true, 2_400); await move(s, p, 0.856); halt(s, p); s.saver([s.node()]); await s.run(60); assert.ok(s.open(a)); lift(s, p); const n = await s.run(100, () => !s.open(a)); c.diagnostic(`op 22 after ${n} slots`); assert.ok(!s.open(a)); assert.ok(ran(s, 22) >= 1); }
  { const { s, p } = await stage(31, 50_000), x = await marked(s, p); x.mark(); halt(s, p); s.saver([s.node()]); await s.run(60); assert.ok(s.open(x.a)); lift(s, p); const n = await s.run(80, () => !s.open(x.a)); c.diagnostic(`op 16 after ${n} slots`); assert.ok(!s.open(x.a)); }
  { const { s, p } = await stage(34, 20_000); for (let i = 0; i < 8; i++) { s.sit(p, 1_100, true, 9_000); s.sit(p, 1_100, false, 70_000); } await move(s, p, 3); halt(s, p); s.saver([s.node()]); await s.run(60); assert.equal(ran(s, 23), 0); lift(s, p); const n = await s.run(100, () => ran(s, 23) > 0); c.diagnostic(`op 23 after ${n} slots`); assert.ok(ran(s, 23) >= 1); }
});
test("HALT_12 halted relay, a seat that owes more than it has: the saver sends Core's Op 12 for it, and nothing for the others", T, async (c) => {
  const { s, p } = await stage(37, 50_000), a = s.sit(p, 1_000, true, 2_400), b = s.sit(p, 1_000, true, 9_000); await move(s, p, 0.74); assert.ok(s.open(a)); halt(s, p); const had = units(s, b); s.saver([s.node()]); const n = await s.run(100, () => !s.open(a)); c.diagnostic(`open ${s.open(a)} after ${n} slots`); assert.ok(!s.open(a)); assert.deepEqual(closes(s), none); assert.equal(units(s, b), had); assert.equal(s.w.conserved(), 0n);
});

/** as `after`, but a refusal by the program is an answer too: he has what he had */
const left = (s: Sim, ix: TransactionInstruction, x: Seat) => { const r = s.w.would([ix]); return r ? readPortfolio(x.pfl, r.get(x.pfl.toBase58())!).legs[0]?.rawBasis ?? 0n : units(s, x); };
const pause = (s: Sim, p: Pool) => s.w.must([PF.setPause(s.w.pf, { signer: s.w.pfAdmin.publicKey, feeds: [p.l.feed.key], on: true })], [s.w.pfAdmin]);
test("HALT_PAUSED_22 halted relay and a paused feed: op 22 does nothing, whoever sends it, and the saver sends none", T, async () => {
  const { s, p } = await stage(33, 50_000), a = s.sit(p, 1_000, true, 2_400); s.sit(p, 500, true, 9_000); await move(s, p, 0.856); halt(s, p);
  const ix = ord.closeUnder(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, seats: [of(a)] }); assert.equal(left(s, ix, a), 0n, "the scene: without the pause op 22 closes him");
  pause(s, p); assert.equal(left(s, ix, a), units(s, a)); s.saver([s.node()]); await s.run(100); assert.ok(s.open(a)); assert.equal(ran(s, 22), 0);
});
test("HALT_PAUSED_23 halted relay and a paused feed: op 23 does nothing, whoever sends it, and the saver sends none", T, async () => {
  const { s, p } = await stage(34, 20_000), l = Array.from({ length: 8 }, () => [s.sit(p, 1_100, true, 9_000), s.sit(p, 1_100, false, 70_000)]), a = l[0]![0]!; await move(s, p, 3); halt(s, p);
  const ix = ord.closeTwo(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, long: of(a), short: of(l[0]![1]!) }); assert.ok(left(s, ix, a) < units(s, a), "the scene: without the pause op 23 closes some of him");
  pause(s, p); assert.equal(left(s, ix, a), units(s, a)); s.saver([s.node()]); await s.run(100); assert.equal(ran(s, 23), 0);
});
test("HALT_PAUSED_16 halted relay and a paused feed: op 16 does not fill a marked seat, whoever sends it, and the saver sends none", T, async () => {
  const { s, p } = await stage(31, 50_000), x = await marked(s, p); x.mark(); halt(s, p);
  const ix = ord.settleClose(p.keys, { ...of(x.a), relayCfg: p.l.relay, price: p.l.feed.key }); assert.ok(left(s, ix, x.a) < units(s, x.a), "the scene: without the pause op 16 fills him");
  pause(s, p); assert.equal(left(s, ix, x.a), units(s, x.a)); s.saver([s.node()]); await s.run(145); assert.ok(s.open(x.a)); assert.equal(ran(s, 16), 0);
});
test("HALT_OUTSIDER halted relay and a side that stays above half of its pool's money: the outsider says that the relay takes no price, and no more: nothing of ours closes that side now", T, async () => {
  const { s, p } = await stage(35, 20_000); for (let i = 0; i < 8; i++) { s.sit(p, 1_100, true, 9_000); s.sit(p, 1_100, false, 70_000); } await move(s, p, 3); halt(s, p);
  const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal);
  // (the outsider judges when it is asked for its verdict: asked all the time, as the process does)
  let v = o.verdict(); for (let i = 0; i < 40; i++) { await s.run(10); v = o.verdict(); } stop.abort(); await s.run(10);
  assert.ok(v.reasons.some((r) => /no price that its relay takes/.test(r)), v.reasons.join("; ")); assert.ok(!v.reasons.some((r) => /a side of/.test(r)), v.reasons.join("; ")); assert.equal(v.code, 1);
});

/** the rows below are of due() alone: one market with three longs (a, b, c) and a short (z) against a pool past its stop, as read by an outsider, with one thing changed at a time */
const read = async () => {
  const s = new Sim(2), p = await s.market("T0", 50_000), l = { a: s.sit(p, 3_100, true, 9_000), b: s.sit(p, 3_000, true, 9_000), c: s.sit(p, 2_900, true, 9_000), z: s.sit(p, 500, false, 5_000) }; prime(s, p, 0.3);
  const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal); await s.run(60); stop.abort(); await s.run(30);
  const { pool } = o.pools.get(p.l.market.toBase58())!, who = Object.fromEntries(Object.entries(l).map(([n, y]) => [y.pfl.toBase58(), n])), at = pool.m.lastOracleSlot + 1n; who[pool.lp!.key] = "pool"; who[pool.m.key] = "it";
  const price = { target: pool.m.markPrice, price: pool.m.markPrice, age: 1n }, open: Read = { ...pool, feed: price, halt: false }, /** (with a price beside it, which the reader never gives: the halt alone decides) */ shut: Read = { ...pool, feed: price, halt: true };
  const owes = (x: Read, n: string): Read => ({ ...x, seats: x.seats.map((q) => (who[q.p.key] === n ? { ...q, p: { ...q.p, capital: 0n, legs: q.p.legs.map((y) => ({ ...y, posPnl: -q.p.totalLockedMm - 100_000_000n })) } } : q)) });
  const marked = (x: Read, n: string): Read => ({ ...x, seats: x.seats.map((q) => (who[q.p.key] === n ? { ...q, state: 2, since: at } : q)) });
  const jobs = (x: Read, t = at) => due(x, s.pins.percolator, s.pins.dex, t, () => 0).map((j) => { const [k, ...ids] = j.id.split(":"); return [k, ...ids.map((i) => who[i] ?? i)].join(" "); }).sort();
  return { s, p, pool, open, shut, owes, marked, jobs, at };
};
test("HALT_DUE what is due on a halted market: a broke seat is asked for (Core's Op 12), and nothing else, whoever is marked, under his line or wins from a pool past its stop, and however far the price is", T, async () => {
  const b = await read(), { open, shut, jobs, at } = b; assert.ok(jobs(open).some((j) => j.startsWith("ask ")), `the scene: the pool is past its stop: ${jobs(open)}`); assert.ok(jobs(b.marked(open, "a")).includes("fill a"), "the scene"); assert.ok(jobs(b.owes(open, "z")).includes("under z"), "the scene");
  for (const k of [1n, 2n, 4n]) for (const feed of [null, { ...shut.feed!, price: (shut.m.markPrice * k) / 2n, target: (shut.m.markPrice * k) / 2n }]) { const x = { ...shut, feed }; assert.deepEqual(jobs(x), []); assert.deepEqual(jobs(b.marked(x, "a")), []); assert.deepEqual(jobs(b.owes(x, "z")), ["broke z"]); }
  const old = at + shut.m.maxStaleness; assert.deepEqual(jobs(b.owes(shut, "z"), old), [], "Core takes no Op 12 at a mark that is older than the market allows");
});
test("HALT_READ the reader says that a relay is halted, also when its feed is paused or too old; it gives no price then, and what the pushers agree on beside it", T, async () => {
  const b = await read(), { s, p } = b, look = async (f?: () => void) => { f?.(); const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal); await s.run(30); stop.abort(); await s.run(10); const { feed, halt, agreed } = o.pools.get(p.l.market.toBase58())!.pool; return [!!feed, halt, !!agreed]; }, paused = (on: boolean) => s.w.must([PF.setPause(s.w.pf, { signer: s.w.pfAdmin.publicKey, feeds: [p.l.feed.key], on })], [s.w.pfAdmin]);
  assert.deepEqual(await look(), [true, false, true]); assert.deepEqual(await look(() => halt(s, p)), [false, true, true]); assert.deepEqual(await look(() => paused(true)), [false, true, false], "paused"); assert.deepEqual(await look(() => paused(false)), [false, true, true], "the scene: on again"); assert.deepEqual(await look(() => lift(s, p)), [true, false, true]);
});
test("HALT_WISH_GOES when a close that an owner asked for himself is sent: always while nothing is halted; in a halt at a price that is no better for him than the mark, a long at the mark or under it, a short at the mark or above", T, () => {
  for (const price of [1n, 99n, 100n, 101n, 999n]) { for (const long of [true, false]) assert.ok(wishGoes(false, long, 100n, price)); assert.equal(wishGoes(true, true, 100n, price), price <= 100n); assert.equal(wishGoes(true, false, 100n, price), price >= 100n); } assert.deepEqual([0, 1, 2].map((halt) => isHalted({ halt })), [false, true, true]);
});
