/** A relay that the guardian has halted: ops 16, 22 and 23 of the saver, on the real programs */
import assert from "node:assert/strict";
import type { TransactionInstruction } from "@solana/web3.js";
import { readPortfolio } from "../../rewrite/core.js";
import { missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { PUSH_LIFE } from "../../rewrite/vendor/companions/orders.js";
import { Nodes } from "../nodes.js";
import { Outsider } from "../outsider.js";
import { due, type Pool as Read } from "../work.js";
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

test("HALT_16 halted relay, a seat that asked and that the pool marked: op 16 fills it; no other seat is marked or closed", T, async (c) => {
  const { s, p } = await stage(31, 50_000), x = await marked(s, p); x.mark(); halt(s, p); const had = x.others.map((y) => units(s, y)); s.saver([s.node()]); const n = await s.run(145, () => !s.open(x.a)); await s.run(60);
  c.diagnostic(`open ${s.open(x.a)} after ${n} slots, op 16 ${ran(s, 16)}, op 21 ${ran(s, 21)}`); assert.ok(!s.open(x.a)); assert.equal(ran(s, 21), 0, "the saver marks nobody: the one mark here is the stranger's, and `ran` does not count it"); assert.deepEqual(x.others.map((y) => units(s, y)), had); assert.equal(s.w.conserved(), 0n);
});
test("HALT_16_LONG halted for longer than the mark may be old, the price at the mark: op 16 still fills the marked seat", T, async (c) => {
  const { s, p } = await stage(32, 50_000), x = await marked(s, p); halt(s, p); await s.run(4_700); const m = s.w.M(p.l.market); assert.ok(BigInt(s.w.slot) - m.lastOracleSlot > m.maxStaleness, "the scene: the mark is too old");
  x.mark(); s.saver([s.node()]); const n = await s.run(145, () => !s.open(x.a)); c.diagnostic(`open ${s.open(x.a)} after ${n} slots, op 22 ${ran(s, 22)}, op 23 ${ran(s, 23)}`); assert.ok(!s.open(x.a)); assert.equal(ran(s, 22) + ran(s, 23), 0); assert.equal(s.w.conserved(), 0n);
});
test("HALT_22 halted relay, a seat under the line of its pool at the mark and at the price: op 22 closes it", T, async (c) => {
  const { s, p } = await stage(33, 50_000), a = s.sit(p, 1_000, true, 2_400), b = s.sit(p, 500, true, 9_000); await move(s, p, 0.856); halt(s, p); const had = units(s, b);
  assert.ok(s.open(a)); assert.equal(after(s, ord.closeUnder(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, seats: [of(a)] }), a), 0n, "the scene: op 22 would close him");
  s.saver([s.node()]); const n = await s.run(100, () => !s.open(a)); c.diagnostic(`open ${s.open(a)} after ${n} slots, op 22 ${ran(s, 22)}`); assert.ok(!s.open(a)); assert.ok(ran(s, 22) >= 1); assert.equal(units(s, b), had); assert.equal(s.w.conserved(), 0n);
});
test("HALT_23 halted relay, a side worth more than half of the pool's money: op 23 closes longs against shorts", T, async (c) => {
  const { s, p } = await stage(34, 20_000), l = Array.from({ length: 8 }, () => [s.sit(p, 1_100, true, 9_000), s.sit(p, 1_100, false, 70_000)]), longs = l.map((q) => q[0]!), shorts = l.map((q) => q[1]!), sum = (q: Seat[]) => q.reduce((n, x) => n + units(s, x), 0n); await move(s, p, 3); halt(s, p); const had = [sum(longs), sum(shorts)];
  assert.ok(after(s, ord.closeTwo(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, long: of(longs[0]!), short: of(shorts[0]!) }), longs[0]!) < units(s, longs[0]!), "the scene: op 23 would close some of him");
  s.saver([s.node()]); const n = await s.run(100, () => ran(s, 23) > 0); await s.run(30); c.diagnostic(`after ${n} slots: longs ${had[0]} to ${sum(longs)}, shorts ${had[1]} to ${sum(shorts)}, op 23 ${ran(s, 23)}`); assert.ok(ran(s, 23) >= 1); assert.ok(sum(longs) < had[0]!); assert.ok(sum(shorts) < had[1]!); assert.equal(s.w.conserved(), 0n);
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
test("HALT_OUTSIDER halted relay and a side that stays above half of its pool's money: the outsider says 2 and names it", T, async () => {
  const { s, p } = await stage(35, 20_000); for (let i = 0; i < 8; i++) { s.sit(p, 1_100, true, 9_000); s.sit(p, 1_100, false, 70_000); } await move(s, p, 3); halt(s, p);
  const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal);
  // (the outsider judges when it is asked for its verdict: asked all the time, as the process does)
  let v = o.verdict(); for (let i = 0; i < 40; i++) { await s.run(10); v = o.verdict(); } stop.abort(); await s.run(10);
  assert.ok(v.reasons.some((r) => /a side of .* is worth more than .* of its pool .*relay is halted/.test(r)), v.reasons.join("; ")); assert.equal(v.code, 2);
});

test("HALT_OUTSIDER_LONG once the mark is too old for op 23 that side is a 1, and a seat of another market that goes broke then is the first thing that the 2 says", T, async (c) => {
  const s = new Sim(35); s.slotMs = [240, 240]; const p = await s.market("T0", 20_000), q = await s.market("T1", 50_000); for (let i = 0; i < 8; i++) { s.sit(p, 1_100, true, 9_000); s.sit(p, 1_100, false, 70_000); } s.sit(q, 500, false, 9_000); const him = s.sit(q, 1_000, true, 2_500); await move(s, p, 3); halt(s, p); let keep = true; s.each.push((slot) => { if (keep && slot % 300 === 0) s.w.send([crankOf(s.w, q.l)]); });
  const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal); const said = async (slots: number) => { let v = o.verdict(); for (let i = 0; i < slots; i += 10) { await s.run(10); v = o.verdict(); } return v; }, age = () => s.w.slot - Number(s.w.M(p.l.market).lastOracleSlot), life = Number(s.w.M(p.l.market).maxStaleness), side = /a side of .* of its pool .*relay is halted/;
  let v = await said(400); assert.equal(v.code, 2); assert.match(v.reasons[0]!, side); v = await said(Math.max(10, life - age() - 100)); assert.ok(age() <= life, "the scene"); assert.equal(v.code, 2, "as long as op 23 can close it"); v = await said(300); c.diagnostic(`${age()} slots old, ${life} allowed: ${v.code} ${v.reasons.join("; ")}`); assert.ok(age() > life); assert.equal(v.code, 1); assert.ok(v.reasons.some((r) => side.test(r) && /too old/.test(r)), v.reasons.join("; "));
  keep = false; await move(s, q, 0.7); v = await said(200); stop.abort(); await s.run(10); c.diagnostic(`${v.code} ${v.reasons.join("; ")}`); assert.ok(s.open(him)); assert.equal(v.code, 2); assert.ok(v.reasons[0]!.includes(him.pfl.toBase58()), v.reasons.join("; "));
});

/** the rows below are of due() alone: one market with three longs (a, b, c) and a short (z) against a pool past its stop, as read by an outsider, with one thing changed at a time */
const read = async () => {
  const s = new Sim(2), p = await s.market("T0", 50_000), l = { a: s.sit(p, 3_100, true, 9_000), b: s.sit(p, 3_000, true, 9_000), c: s.sit(p, 2_900, true, 9_000), z: s.sit(p, 500, false, 5_000) }; prime(s, p, 0.3);
  const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal); await s.run(60); stop.abort(); await s.run(30);
  const { pool } = o.pools.get(p.l.market.toBase58())!, who = Object.fromEntries(Object.entries(l).map(([n, y]) => [y.pfl.toBase58(), n])), at = pool.m.lastOracleSlot + 1n; who[pool.lp!.key] = "pool"; who[pool.m.key] = "it";
  const price = { target: pool.m.markPrice, price: pool.m.markPrice, age: 1n }, open: Read = { ...pool, feed: price, halted: null }, shut: Read = { ...pool, feed: null, halted: price };
  const owes = (x: Read, n: string): Read => ({ ...x, seats: x.seats.map((q) => (who[q.p.key] === n ? { ...q, p: { ...q.p, capital: 0n, legs: q.p.legs.map((y) => ({ ...y, posPnl: -q.p.totalLockedMm - 100_000_000n })) } } : q)) });
  const marked = (x: Read, n: string): Read => ({ ...x, seats: x.seats.map((q) => (who[q.p.key] === n ? { ...q, state: 2, since: at } : q)) });
  const jobs = (x: Read, t = at) => due(x, s.pins.percolator, s.pins.dex, t, () => 0).map((j) => { const [k, ...ids] = j.id.split(":"); return [k, ...ids.map((i) => who[i] ?? i)].join(" "); }).sort();
  return { s, p, pool, open, shut, owes, marked, jobs, at };
};
test("HALT_DUE what is due on a halted market: what was marked is filled and a broke seat asked for; nobody new is marked and no mark is moved; op 22 only while the mark is young", T, async () => {
  const b = await read(), { open, shut, jobs, at } = b;
  assert.ok(jobs(open).some((j) => j.startsWith("ask ")), `the scene: the pool is past its stop: ${jobs(open)}`);
  assert.deepEqual(jobs(shut), [], "nobody is marked for it, and no crank"); const one = jobs(b.marked(shut, "a")); assert.ok(one.includes("fill a"), `${one}`); assert.ok(!one.some((j) => /^(ask|mark|clear) /.test(j)), `${one}`);
  assert.deepEqual(jobs({ ...shut, feed: null, halted: { ...shut.halted!, target: shut.m.markPrice * 2n } }).filter((j) => j.startsWith("mark")), [], "however far the price is");
  const broke = jobs(b.owes(shut, "z")); assert.ok(broke.includes("under z"), `${broke}`);
  // the mark is older than the market allows: the program refuses ops 22 and 23 then, and Core takes no Op 12 at such a mark; op 16 is still sent
  const old = at + shut.m.maxStaleness, late = jobs(b.owes(shut, "z"), old); assert.ok(!late.some((j) => /^(under|two|broke) /.test(j)), `${late}`);
  const fills = jobs({ ...b.marked(shut, "a"), seats: b.marked(shut, "a").seats.map((q) => (q.state === 2 ? { ...q, since: old } : q)) }, old); assert.ok(fills.includes("fill a"), `${fills}`);
  // no price at all, and one that is older than a user's market takes: as before
  for (const none of [{ ...shut, halted: null }, { ...shut, halted: { ...shut.halted!, age: PUSH_LIFE + 1n } }]) { assert.deepEqual(jobs(b.marked(none, "a")), []); assert.deepEqual(jobs(b.owes(none, "z")), ["broke z"]); }
});
test("HALT_READ which price a halted relay leaves for a close: the one that it would take otherwise; none that is too old or paused, and none while it is not halted", T, async () => {
  const b = await read(), { s, p } = b, look = async (f?: () => void) => { f?.(); const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal); await s.run(30); stop.abort(); await s.run(10); const { feed, halted } = o.pools.get(p.l.market.toBase58())!.pool; return [!!feed, !!halted]; };
  assert.deepEqual(await look(), [true, false]); assert.deepEqual(await look(() => halt(s, p)), [false, true]);
  assert.deepEqual(await look(() => s.w.must([PF.setPause(s.w.pf, { signer: s.w.pfAdmin.publicKey, feeds: [p.l.feed.key], on: true })], [s.w.pfAdmin])), [false, false], "paused");
  assert.deepEqual(await look(() => s.w.must([PF.setPause(s.w.pf, { signer: s.w.pfAdmin.publicKey, feeds: [p.l.feed.key], on: false })], [s.w.pfAdmin])), [false, true], "the scene: on again");
  (p.l.feed as PushFeed).live = false; await s.run(200); assert.deepEqual(await look(), [false, false], "older than the relay takes it");
});
