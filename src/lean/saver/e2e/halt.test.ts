/** A relay that the guardian has halted: ops 16, 22 and 23 of the saver, on the real programs */
import assert from "node:assert/strict";
import type { TransactionInstruction } from "@solana/web3.js";
import { readPortfolio } from "../../rewrite/core.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { setHalt } from "../../rewrite/vendor/companions/feedrelay.js";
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
  c.diagnostic(`open ${s.open(x.a)} after ${n} slots, op 16 ${ran(s, 16)}, op 21 ${ran(s, 21)}`); assert.ok(!s.open(x.a)); assert.equal(ran(s, 21), 1, "only the stranger's"); assert.deepEqual(x.others.map((y) => units(s, y)), had); assert.equal(s.w.conserved(), 0n);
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
