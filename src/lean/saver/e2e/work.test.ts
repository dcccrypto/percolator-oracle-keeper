/** work.ts and the outsider's rules at their exact lines. The states are those of the real programs (one market, read by an outsider), with one thing changed at a time. */
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, core, mkt, test } from "../../rewrite/e2e/world.js";
import { K_SCALE, POS_SCALE } from "../../rewrite/vendor/core2/index.js";
import { MARKET_RECORD_SIZE, ORACLE_CLASS, deriveSplitPda } from "../../rewrite/vendor/companions/launcher.js";
import { PUSH_AGE, PUSH_DELAY, PUSH_LIFE, settleClose, sideOver } from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Nodes } from "../nodes.js";
import { Bench, Outsider, TOLD } from "../outsider.js";
import { Saver } from "../saver.js";
import { FUND_SLOTS, LATE, due, moneyOf, pastStop, sizeOf, standing, type Pool, type Seat } from "../work.js";
import { prime } from "./machine.js";
import { Sim, crankOf } from "./sim.js";

const T = { skip: missingPush, timeout: 120_000 }, ACTIVE = core.STATUS.ACTIVE;
interface Set { x: Pool; o: Outsider; s: Sim; at: bigint; /** the seats by name */ who: Record<string, string>; kinds: (y: Pool, late?: (id: string) => number, at?: bigint) => string[] }
/** a pool of $50,000 against three longs of $3,000 (a, b, c) and a short of $500 (z); price and mark 1.00 */
async function base(lost = 0.1): Promise<Set> {
  const s = new Sim(2), p = await s.market("T0", 50_000), l = { a: s.sit(p, 3_100, true, 9_000), b: s.sit(p, 3_000, true, 9_000), c: s.sit(p, 2_900, true, 9_000), z: s.sit(p, 500, false, 5_000) }; prime(s, p, lost);
  const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal); await s.run(60); stop.abort(); await s.run(30); const { pool } = o.pools.get(p.l.market.toBase58())!, who = Object.fromEntries(Object.entries(l).map(([n, y]) => [y.pfl.toBase58(), n]));
  who[pool.lp!.key] = "pool"; who[pool.m.key] = "it"; const at = pool.m.lastOracleSlot + 1n; assert.equal(pool.seats.length, 4); assert.ok(pool.feed);
  return { x: { ...pool, feed: { target: pool.m.markPrice, price: pool.m.markPrice, age: 1n } }, o, s, at, who, kinds: (y, late = () => 0, t = at) => due(y, s.pins.percolator, s.pins.dex, t, late).map((j) => { const [k, ...ids] = j.id.split(":"); return [k, ...ids.map((i) => who[i] ?? i)].join(" "); }).sort() };
}
const M = (x: Pool, m: Partial<Pool["m"]>): Pool => ({ ...x, m: { ...x.m, ...m } });
/** the seat with so much more or less money */
const money = (x: Pool, key: string, d: bigint): Pool => ({ ...x, seats: x.seats.map((s) => (s.p.key === key ? { ...s, p: { ...s.p, capital: s.p.capital + d } } : s)) });
/** he has nothing left and owes `d` */
const owes = (x: Pool, key: string, d: bigint): Pool => ({ ...x, seats: x.seats.map((s) => (s.p.key === key ? { ...s, p: { ...s.p, capital: 0n, legs: s.p.legs.map((l) => (mkt(l) === x.m.key ? { ...l, posPnl: -s.p.totalLockedMm - d } : l)) } } : s)) });
const idOf = (b: Set, n: string) => Object.entries(b.who).find(([, y]) => y === n)![0], seat = (b: Set, x: Pool, n: string) => x.seats.find((y) => y.p.key === idOf(b, n))!;

test("WORK_MARK when a mark is moved", T, async () => {
  const b = await base(), { x, at, kinds } = b, mark = x.m.markPrice, to = (target: bigint) => ({ ...x, feed: { ...x.feed!, target } }), age = (y: Pool, n: bigint) => kinds({ ...y, m: { ...y.m, lastOracleSlot: at - n } });
  assert.deepEqual(kinds(x), []); assert.deepEqual(kinds(to(mark + mark / 1_000n + 1n)), ["mark it"]); assert.deepEqual(kinds(to(mark - mark / 1_000n - 1n)), ["mark it"]); assert.deepEqual(kinds(to(mark + mark / 1_000n - 2n)), []); assert.deepEqual(kinds(to(mark - mark / 1_000n + 2n)), []);
  for (const [life, line] of [[4_500n, 563n], [600n, 75n], [20n, 3n]]) { const y = M(x, { maxStaleness: life }); assert.deepEqual(age(y, line - 1n), []); assert.deepEqual(age(y, line), ["mark it"], "an eighth of its life"); }
  const pays = M(x, { fundingCfg: 1n }); assert.deepEqual(age(pays, FUND_SLOTS - 1n), []); assert.deepEqual(age(pays, FUND_SLOTS), ["mark it"]); assert.deepEqual(age(x, FUND_SLOTS), []); assert.deepEqual(age(M(pays, { oiLong: 0n }), FUND_SLOTS), []); assert.deepEqual(age(M(pays, { oiShort: 0n }), FUND_SLOTS), []);
  const far = to(mark * 2n); assert.deepEqual(kinds({ ...far, feed: null }), []); assert.deepEqual(kinds(M(far, { status: core.STATUS.WINDDOWN })), []);
  assert.deepEqual(kinds(M(x, { markPrice: 0n })), ["mark it"], "a market without a price gets one");
  // the pool (short here) is at its stop: a mark that would go further against it waits in the program, so it is not asked for; the other way it is
  const past = await base(0.3), y = past.x, up = (n: bigint) => ({ ...y, feed: { ...y.feed!, target: (y.m.markPrice * n) / 100n } }), marks = (q: Pool, t = past.at) => past.kinds(q, () => 0, t).filter((l) => l.startsWith("mark")); assert.deepEqual(marks(up(110n)), []); assert.deepEqual(marks(up(90n)), ["mark it"]); assert.deepEqual(marks(y), []); assert.deepEqual(marks({ ...M(y, { lastOracleSlot: past.at - 5_000n }) }), ["mark it"], "only its age");
});
test("WORK_UNDER who is closed, and by which op", T, async () => {
  const b = await base(), { x, kinds, at } = b, a = seat(b, x, "a"), id = a.p.key, one = (y: Pool, f = y.feed) => standing(seat(b, y, "a").p, y.m, f)!, line = (y: Pool): bigint => { let lo = -a.p.capital - 3_000n * U, hi = 0n; while (hi - lo > 1n) { const c = (lo + hi) / 2n; if (one(money(y, id, c)) < 1_000) lo = c; else hi = c; } return hi; };
  const d = line(x), over = money(x, id, d), below = money(x, id, d - 5n); assert.deepEqual(kinds(over), []); assert.deepEqual(kinds(below), ["under a"]);
  // between the maintenance margin and the line the feed may save him, under the margin it may not; a feed against him changes nothing
  const feed = (n: bigint) => ({ ...x.feed!, price: (x.m.markPrice * n) / 100n }); assert.ok(one(below, feed(110n)) >= 1_000); assert.ok(one(below, feed(90n)) === one(below)); assert.ok(one(over, feed(90n)) >= 1_000); const size = one(x), deep = money(x, id, d - 200n * U); void size; assert.ok(one(deep) < 900); assert.equal(one(deep, feed(110n)), one(deep));
  const pub = M(x, { maxMoveBps: 77n }), dp = line(pub); assert.ok(dp < d, "a market that nobody launched closes at the margin itself"); assert.ok(one(money(pub, id, dp - 5n), feed(110n)) >= 1_000); assert.equal(one(M(x, { markPrice: 0n })), null);
  const z = seat(b, x, "z"), dz = money(x, z.p.key, -z.p.capital); assert.deepEqual(kinds(dz), ["under z"], "a short too");
  const broke = owes(x, id, 100n * U); assert.deepEqual(kinds(broke), ["under a"]); assert.deepEqual(kinds(broke, () => LATE - 1), ["under a"]); assert.deepEqual(kinds(broke, () => LATE), ["broke a", "under a"]);
  assert.deepEqual(kinds({ ...broke, feed: null }), ["broke a"]); assert.deepEqual(kinds({ ...broke, lp: null }), ["under a"].filter(() => false), "without a pool there is nobody to close him with"); const f = (age: bigint) => ({ ...broke, feed: { ...x.feed!, age } }); assert.deepEqual(kinds(f(PUSH_LIFE)), ["under a"]); assert.deepEqual(kinds(f(PUSH_LIFE + 1n)), ["broke a"]);
  assert.deepEqual(kinds(M(broke, { status: core.STATUS.WINDDOWN })), ["broke a"]); const lp = x.lp!, poor: Pool = { ...x, lp: { ...lp, capital: 0n, legs: lp.legs.map((l) => (mkt(l) === x.m.key ? { ...l, posPnl: -lp.totalLockedMm - 100n * U } : l)) } }; assert.ok(kinds(poor).includes("broke pool")); assert.ok(!kinds(poor).includes("under pool")); void at;
});
test("WATCH every seat of a pool past its stop is read in each look with its owner, elsewhere only who is near his line, and who is marked", T, async () => {
  const calm = await base(0.1), past = await base(0.3), near = async (b: Set, y: Pool, more: (z: any) => void = () => undefined): Promise<Record<string, number>> => {
    const k = new Saver({ nodes: new Nodes([b.s.node()], b.s.clock), pins: b.s.pins, payer: Keypair.generate(), live: false, perMin: 240, log: () => undefined }), z = k as any, out: Record<string, number> = {}; z.slot = Number(b.at); more(z); z.see = async (f: any) => { for (const q of y.seats) out[b.who[q.p.key]] = f({ p: q.p, slot: 1 }, y); out.new = f({ p: y.seats[0].p, slot: 1 }, undefined); }; await k.round(); return out; };
  assert.deepEqual(await near(past, past.x), { a: 2, b: 2, c: 2, z: 2, new: 2 }); assert.deepEqual(await near(calm, calm.x), { a: 0, b: 0, c: 0, z: 0, new: 2 });
  const a = idOf(calm, "a"), at = (n: number): Pool => { let lo = -20_000n * U, hi = 0n; while (hi - lo > 1n) { const c = (lo + hi) / 2n, y = money(calm.x, a, c); if (standing(seat(calm, y, "a").p, y.m, y.feed)! < n) lo = c; else hi = c; } return money(calm.x, a, hi); }; assert.equal((await near(calm, at(1_100))).a, 0); assert.equal((await near(calm, money(at(1_100), a, -20_000n))).a, 1);
  assert.equal((await near(calm, calm.x, (z) => z.marks.set(a, { state: 2, since: 0n, worst: 0n, slot: 1 }))).a, 2); assert.equal((await near(calm, calm.x, (z) => z.marks.set(a, { state: 1, since: 0n, worst: 0n, slot: 1 }))).a, 0);
});
test("WORK_STOP op 21 for who wins from a pool past its stop, op 16 for who is marked", T, async () => {
  const b = await base(0.3), { x, kinds, at } = b, calm = (await base(0.1)), wins = ["ask a", "ask b", "ask c"]; assert.ok(pastStop(x, at)); assert.ok(!pastStop(calm.x, calm.at)); assert.deepEqual(kinds(x), wins);
  const state = (y: Pool, key: string, st: number, since: bigint): Pool => ({ ...y, seats: y.seats.map((s): Seat => (s.p.key === key ? { ...s, state: st, since } : s)) }), a = idOf(b, "a"), fill = ["ask b", "ask c", "fill a"];
  assert.deepEqual(kinds(state(x, a, 2, at - 1n)), fill); assert.deepEqual(kinds(state(x, a, 2, at - PUSH_LIFE)), fill); assert.deepEqual(kinds(state(x, a, 2, at - PUSH_LIFE - 1n)), wins, "that one is over"); assert.deepEqual(kinds(state(x, a, 1, at)), wins, "a wish of his own");
  const ca = idOf(calm, "a"); assert.deepEqual(calm.kinds(state(calm.x, ca, 2, calm.at)), ["fill a"], "he stays marked when the pool is well again"); assert.deepEqual(calm.kinds(state(calm.x, ca, 2, calm.at - PUSH_LIFE)), ["fill a"]); assert.deepEqual(calm.kinds(state(calm.x, ca, 2, calm.at - PUSH_LIFE - 1n)), []);
  assert.deepEqual(kinds({ ...x, feed: null }), []); assert.deepEqual(kinds({ ...x, feed: { ...x.feed!, age: PUSH_LIFE + 1n } }), []); assert.deepEqual(kinds(M(x, { status: core.STATUS.WINDDOWN })), []); assert.equal(pastStop(M(x, { status: core.STATUS.WINDDOWN }), at), false); assert.equal(pastStop(M(x, { markPrice: 0n }), at), false); assert.equal(pastStop({ ...x, lp: null }, at), false);
  // a pool that holds nothing any more: no op 21, and no refresh of its account, which the Core refuses
  const jobs = (y: Pool, n: number) => due(y, b.s.pins.percolator, b.s.pins.dex, at, () => n).filter((j) => j.kind === "fill").map((j) => j.ixs()), marked = state(x, a, 2, at), empty: Pool = { ...marked, lp: { ...x.lp!, legs: [] } }; assert.deepEqual(kinds(empty), ["fill a"]); assert.equal(jobs(marked, 0)[0].length, 3); assert.equal(jobs(empty, 0)[0].length, 2);
  const part = (n: number) => jobs(marked, n)[0].at(-1)!.data.length; assert.deepEqual([0, LATE - 1, LATE, 2 * LATE - 1, 2 * LATE].map(part), [1, 1, 2, 2, 1]); void settleClose;
});
test("WORK_TWO a side worth too much: the largest against the largest, before op 22 of the other side, and then with somebody else", T, async () => {
  const b = await base(), { x } = b, big = { ...x, lp: { ...x.lp!, capital: 9_000n * U - x.lp!.totalLockedMm } }, two = b.kinds(big).filter((k) => !k.startsWith("ask")); assert.deepEqual(two, ["two a z"]); assert.deepEqual(b.kinds({ ...big, feed: null }), []);
  const longs = { ...big, seats: big.seats.filter((s) => s.p.key !== idOf(b, "z")) }; assert.deepEqual(b.kinds(longs).filter((k) => k.startsWith("two")), [], "nobody on the other side");
  const z = seat(b, big, "z"), poor = money(big, z.p.key, -z.p.capital - z.p.totalLockedMm + 20n * U), rest = (n: number) => b.kinds(poor, () => n).filter((k) => !k.startsWith("ask")); assert.deepEqual(rest(0), ["two a z"], "he waits: without him the pool holds still more"); assert.deepEqual(rest(3 * LATE - 1), ["two a z"]); assert.deepEqual(rest(3 * LATE), ["two a z", "under z"]);
  const a = seat(b, big, "a"), pa = money(big, a.p.key, -a.p.capital - a.p.totalLockedMm + 100n * U); assert.ok(b.kinds(pa).includes("under a"), "closing him makes the pool hold less");
  // while the price is more than a hundredth from the mark, op 23 closes only what is above all of the pool's money (c46): it is sent for that alone, and op 22 waits only then
  const off = (y: Pool, by: bigint): Pool => ({ ...y, feed: { ...y.feed!, price: y.m.markPrice + by } }), hundredth = big.m.markPrice / 100n, twos = (y: Pool) => b.kinds(y).filter((k) => k.startsWith("two")); for (const sign of [1n, -1n]) { assert.deepEqual(twos(off(big, sign * hundredth)), ["two a z"]); assert.deepEqual(twos(off(big, sign * (hundredth + 1n))), []); } assert.ok(b.kinds(off(poor, hundredth + 1n)).includes("under z"));
  const P = b.s.pins, side = ((x.m.oiLong > x.m.oiShort ? x.m.oiLong : x.m.oiShort) * x.m.markPrice) / U, holds = (y: Pool, part: bigint): Pool => ({ ...y, lp: { ...y.lp!, capital: (side * part) / 100n - y.lp!.totalLockedMm } }), sum = (y: Pool) => Number(due(y, P.percolator, P.dex, b.at, () => 0).filter((k) => k.kind === "two").reduce((n, k) => n + k.worth, 0n)) / Number(side), is = (n: number, m: number) => assert.ok(Math.abs(n - m) < 0.005, `${n} ${m}`), z0 = sum(holds(x, 80n)); assert.ok(z0 > 0.05, "all of z, who is the smaller one");
  for (const sign of [1n, -1n]) { const far = (part: bigint) => sum(off(holds(x, part), sign * (hundredth + 1n))); is(far(80n), z0); is(far(97n), 0.03); is(far(103n), 0); is(sum(holds(x, 103n)), z0); } const low = holds(poor, 80n); assert.ok(!b.kinds(off(low, hundredth + 1n)).includes("under z"), "op 23 does something here, so he waits for it");
});
test("WORK_WEIGHT what stands on a mark: the larger side, by how far the mark is from the price; all of it from 40 % on, or when only its age asks for it", T, async () => {
  const b = await base(), { x, at } = b, P = b.s.pins, mark = x.m.markPrice, of = (y: Pool, t = at) => due(y, P.percolator, P.dex, t, () => 0).find((j) => j.kind === "mark")!.worth, to = (pct: bigint, y = x): Pool => ({ ...y, feed: { ...y.feed!, target: mark + (mark * pct) / 100n } }), side = x.m.oiLong > x.m.oiShort ? x.m.oiLong : x.m.oiShort, all = (side * mark) / U + 1n;
  const near = (a: bigint, c: bigint) => assert.ok(a - c <= 2n && c - a <= 2n, `${a} ${c}`); near(of(to(10n)), all / 4n); near(of(to(20n)), all / 2n); near(of(to(39n)), (all * 39n) / 40n); near(of(to(41n)), all); near(of(to(-41n)), all); near(of(x, at + 10_000n), all);
  for (const more of [{ oiLong: side * 2n }, { oiShort: side * 2n }]) near(of(to(50n, M(x, more))), 2n * all); assert.equal(FUND_SLOTS, 150n);
});
test("WORK_SAVED a price in his favour helps him by exactly what he wins at it", T, async () => {
  const b = await base(), { x } = b; for (const [n, up] of [["a", 1n], ["z", -1n]] as const) { const id = idOf(b, n), at = (y: Pool, f = y.feed) => standing(seat(b, y, n).p, y.m, f)!; let lo = -20_000n * U, hi = 0n; while (hi - lo > 1n) { const c = (lo + hi) / 2n; if (at(money(x, id, c)) < 1_000) lo = c; else hi = c; }
    const size = sizeOf(seat(b, x, n).p, x.m), worth = ((size < 0n ? -size : size) * x.m.markPrice) / U, feed = { ...x.feed!, price: x.m.markPrice + (up * x.m.markPrice) / 100n }, wins = worth / 100n; assert.ok(at(money(x, id, hi - wins + 20n), feed) >= 1_000, n); assert.ok(at(money(x, id, hi - wins - worth / 1_000n), feed) < 1_000, n); assert.ok(at(money(x, id, hi - wins - worth / 1_000n), feed) > at(money(x, id, hi - wins - worth / 1_000n))); }
  const a = seat(b, x, "a").p; assert.equal(sizeOf(a, M(x, { key: idOf(b, "z") }).m), 0n, "his place in another market does not count here");
});
test("WORK_TWO_MORE two on the other side: one after the other; a trifle too much is left alone", T, async () => {
  const b = await base(), { x } = b, z = seat(b, x, "z"), z2: Seat = { ...z, p: { ...z.p, key: Keypair.generate().publicKey.toBase58(), owner: Keypair.generate().publicKey } }; b.who[z2.p.key] = "z2"; const rich = (c: bigint): Pool => ({ ...x, lp: { ...x.lp!, capital: c - x.lp!.totalLockedMm } }), twos = (y: Pool, n = 0) => b.kinds(y, () => n).filter((k) => k.startsWith("two"));
  const both = { ...rich(9_000n * U), seats: [...x.seats, z2] }; assert.deepEqual(twos(both), ["two a z", "two a z2"]);
  let lo = 9_000n * U, hi = 200_000n * U; assert.equal(twos(rich(hi)).length, 0); while (hi - lo > 1n) { const c = (lo + hi) / 2n; if (twos(rich(c)).length) lo = c; else hi = c; } const y = rich(hi), over = sideOver(y.cfg, { ...y.m, ...moneyOf(y.lp!, y.m), position: sizeOf(y.lp!, y.m) }); assert.ok(over > 0n, "there is something over, but less than half a percent of the pool's money");
});

test("OUTSIDER_LINES it speaks exactly so many slots after the last change, and not before", T, async () => {
  const b = await base(0.3), c = await base(0.05), say = (from: Set, y: Pool, slots: number, then?: (n: number) => Pool): { code: number; text: string } => {
    const o = new Outsider({ nodes: new Nodes([from.s.node()], from.s.clock), pins: from.s.pins, log: () => undefined }), z = o as any, put = (n: number, p: Pool) => { z.slot = Number(from.at) + n; o.pools.set(p.m.key, { pool: p, slot: z.slot }); o.read.set(p.m.key, { slot: z.slot, ms: z.now }); for (const s of [...p.seats, ...(p.lp ? [{ p: p.lp }] : [])]) o.rows.set(s.p.key, { p: s.p, slot: z.slot }); };
    put(0, y); o.verdict(); put(slots, then?.(slots) ?? y); const v = o.verdict(); return { code: v.code, text: v.reasons.join("; ") };
  }, line = (from: Set, y: Pool, n: number, code: number, text: RegExp) => { assert.equal(say(from, y, n - 1).code, 0, `${text} too early`); const r = say(from, y, n); assert.equal(r.code, code, `${text}: ${r.text}`); assert.match(r.text, text); };
  assert.deepEqual(say(c, c.x, 1_000), { code: 0, text: "" }); line(b, b.x, TOLD.stop, 2, /pool of .* \(\$\d+\) is past its stop, 3 win from it/);
  const a = seat(b, b.x, "a"), st = (n: number): Pool => ({ ...b.x, seats: b.x.seats.map((s) => (s.p.key === a.p.key ? { ...s, state: 2 } : s)) }); assert.equal(say(b, b.x, TOLD.stop, st).code, 0, "one was marked"); assert.equal(say(b, { ...b.x, seats: b.x.seats.filter((s) => b.who[s.p.key] === "z") }, 200).code, 0, "nobody wins from it"); assert.equal(say(b, M(b.x, { status: core.STATUS.WINDDOWN }), 500).code, 0);
  const m = c.x.m.markPrice, far = (d: bigint) => ({ ...c.x, feed: { ...c.x.feed!, target: m + d } }); line(c, far(m / 100n + 1n), TOLD.mark, 2, /the mark of .* stands 1\.0 % from its price for 100 slots/); line(c, far(-m / 100n - 1n), TOLD.mark, 2, /stands 1\.0 %/); assert.equal(say(c, far(m / 100n - 2n), 500).code, 0); assert.equal(say(c, far(m / 50n), TOLD.mark, (n) => M(far(m / 50n), { lastOracleSlot: BigInt(n) })).code, 0, "it moves");
  line(c, { ...c.x, feed: null }, TOLD.price, 1, /has positions and no price that its relay takes, for 150 slots/);
  const k = seat(c, c.x, "a"), had = k.p.capital + k.p.totalLockedMm, broke = owes(c.x, k.p.key, 100n * U), under = money(c.x, k.p.key, -had + 100n * U); line(c, broke, TOLD.broke, 2, /is broke and owes \$\d+, under his margin for 60 slots/); line(c, under, TOLD.under, 2, /is under his maintenance margin for 100 slots/);
  assert.equal(say(c, under, TOLD.under, () => money(under, k.p.key, 5n * U)).code, 2, "he paid something in and is still under it"); assert.equal(say(c, under, TOLD.under, () => c.x).code, 0, "he paid enough"); const gain = say(c, M(broke, {}), TOLD.broke).text; assert.match(gain, /owes \$(9\d|1\d\d),/);
  // first under his margin, then broke: one time for both. In a market that winds down only who is broke counts
  assert.equal(say(c, under, TOLD.broke, () => broke).code, 2, "he was under it before"); const wind = (y: Pool) => M(y, { status: core.STATUS.WINDDOWN }); line(c, wind(broke), TOLD.broke, 2, /is broke and owes/); assert.equal(say(c, wind(under), 500).code, 0); assert.equal(say(c, M(broke, { status: core.STATUS.RESOLVED }), 500).code, 0);
  line(c, { ...c.x, lp: { ...c.x.lp!, capital: 9_000n * U - c.x.lp!.totalLockedMm }, seats: c.x.seats }, TOLD.stop, 2, /a side of .* is worth more than half of its pool|is past its stop/);
});
/** an outsider that shows `y`, `slots` slots and `ms` later than it first did; `between`: what it showed in the meantime */
const shows = (from: Set, y: Pool, slots: number, o: { ms?: number; between?: [number, Pool][]; keys?: Record<string, number>; before?: (z: any) => void } = {}): { code: number; text: string; list: string[] } => {
  let ms = 1_000; const x = new Outsider({ nodes: new Nodes([from.s.node()], { now: () => ms, sleep: async () => undefined }), pins: from.s.pins, log: () => undefined, warnLamports: 500, critLamports: 100 }), z = x as any, put = (n: number, p: Pool) => { z.slot = Number(from.at) + n; x.rows.clear(); x.pools.set(p.m.key, { pool: p, slot: z.slot }); x.read.set(p.m.key, { slot: z.slot, ms }); for (const q of [...p.seats, ...(p.lp ? [{ p: p.lp }] : [])]) x.rows.set(q.p.key, { p: q.p, slot: z.slot }); };
  put(0, y); x.verdict(); for (const [n, p] of o.between ?? []) { put(n, p); x.verdict(); } put(slots, y); ms += o.ms ?? 0; for (const [k, v] of Object.entries(o.keys ?? {})) z.sol.set(k, { x: v, ms }); o.before?.(z); const v = x.verdict(); return { code: v.code, text: v.reasons.join("; "), list: v.reasons };
};
test("OUTSIDER_SELF it says what it can not see and whose key runs low; the clock starts again when a thing was well in between", T, async () => {
  const c = await base(0.05), x = c.x;
  // seats that do not add up, for so long without a break
  const short: Pool = M(x, { rawBasisLong: x.m.rawBasisLong + 1n }), odd = (n: number, between: [number, Pool][] = []) => shows(c, short, n, { between }); assert.equal(odd(TOLD.odd - 1).code, 0); const o = odd(TOLD.odd); assert.equal(o.code, 1); assert.match(o.text, /do not add up on \S+$/); assert.ok(o.text.includes(x.m.key)); assert.equal(odd(TOLD.odd, [[100, x], [101, short]]).code, 0); assert.equal(odd(TOLD.odd + 101, [[100, x], [101, short]]).code, 1);
  assert.equal(shows(c, x, 1, { keys: { k: 500 } }).code, 0); const w = shows(c, x, 1, { keys: { k: 499 } }); assert.deepEqual([w.code, w.text], [1, "the key k has 0.000 SOL left"]); assert.equal(shows(c, x, 1, { keys: { k: 100 } }).code, 1); const q = shows(c, x, 1, { keys: { k: 99 } }); assert.deepEqual([q.code, q.text], [2, "the key k has only 0.000 SOL"]);
  const far = { ...x, feed: null }; assert.equal(shows(c, far, 200).code, 1); assert.equal(shows(c, far, 200, { between: [[100, x], [101, far]] }).code, 0); assert.equal(shows(c, far, 251, { between: [[100, x], [101, far]] }).code, 1);
  // half of its places are not for it to judge: a market that ended
  assert.equal(shows(c, M(far, { status: core.STATUS.RESOLVED }), 500).code, 0);
});
/** the pool's position has won or lost so much that is not in its money yet */
const won = (x: Pool, d: bigint): Pool => ({ ...x, lp: { ...x.lp!, legs: x.lp!.legs.map((l) => (mkt(l) === x.m.key ? { ...l, posPnl: d } : l)) } });
test("OUTSIDER_SIGHT each market has its own time, the lists have one with a minute on top; time stands still for one that is not read", T, async () => {
  let ms = 1_000; const c = await base(0.05), k = c.x.m.key, x = new Outsider({ nodes: new Nodes([{} as never], { now: () => ms, sleep: async () => undefined }), pins: c.s.pins, log: () => undefined }), z = x as any, at = () => Object.fromEntries(x.sight()); assert.deepEqual(at(), { "the lists": -Infinity }); z.listMs = 5_000; assert.equal(at()["the lists"], -Infinity); z.learntMs = 9_000; assert.equal(at()["the lists"], 65_000); z.learntMs = 2_000; assert.equal(at()["the lists"], 62_000);
  x.places.set("empty", {} as never); for (const s of c.x.seats) x.rows.set(s.p.key, { p: s.p, slot: 1 }); assert.deepEqual([at().empty, at()[k]], [-Infinity, -Infinity]); x.read.set(k, { slot: 7, ms: 3_000 }); assert.deepEqual([at().empty, at()[k]], [-Infinity, 3_000]);
  // a seat that was broke when it was read last: nothing is said of it later on, but by who reads it
  const broke = owes(c.x, idOf(c, "a"), 100n * U), show = (slot: number, t: number) => { x.pools.set(k, { pool: broke, slot }); x.read.set(k, { slot, ms: t }); z.slot = slot; }; show(100, ms); assert.equal(x.verdict().code, 0); z.slot = 500; assert.equal(x.verdict().code, 0, "other markets went on, this one was not read"); show(160, ms); assert.equal(x.verdict().code, 2); ms += 60_000; assert.equal(x.verdict().code, 2); ms++; assert.deepEqual(x.verdict(), { code: 0, reasons: [] });
});
test("OUTSIDER_BENCH the worst of what they say counts; a market is seen when one of them reads it; when nobody does it is 1 for a minute, then 2", {}, async () => {
  let ms = 100_000; const L = "the lists", one = (at: Record<string, number>, code: 0 | 1 | 2 = 0, reasons: string[] = []) => ({ sight: () => new Map(Object.entries(at)), verdict: () => ({ code, reasons }) }) as unknown as Outsider, no = -Infinity; let l: Outsider[] = []; let b = new Bench(() => l, () => ms); const is = (x: Outsider[], ...r: [number, ...string[]]) => { l = x; const v = b.verdict(); assert.deepEqual([v.code, ...v.reasons], r); };
  is([one({ [L]: ms, a: ms })], 0); is([one({ [L]: ms, a: ms - 60_000 })], 0); is([one({ [L]: ms, a: ms }, 1, ["x"])], 1, "x"); is([one({ [L]: ms, a: ms }, 1, ["x"]), one({ [L]: ms, a: ms }, 2, ["y"])], 2, "y (node 2)"); is([one({ [L]: ms, a: ms }, 1, ["x"]), one({ [L]: ms, a: ms }, 1, ["y"])], 1, "x (node 1)", "y (node 2)");
  // each half by another node: all of it is seen
  is([one({ [L]: ms, a: ms, b: no }), one({ [L]: ms, a: 0, b: ms })], 1, "node 1 does not show b", "node 2 does not show a"); is([one({ [L]: ms, a: ms, b: ms }), one({ [L]: no, a: no })], 1, "node 2 has not shown everything yet");
  // nobody reads a: since it was read last
  is([one({ [L]: ms })], 1, "nobody has seen everything for 0 s: a, b"); b = new Bench(() => l, () => ms); is([one({ [L]: ms, a: ms - 20_000 })], 0); ms += 40_000; is([one({ [L]: ms, a: ms - 60_000 })], 0); ms++; is([one({ [L]: ms, a: ms - 60_001 })], 2, "nobody has seen everything for 60 s: a"); is([one({ [L]: ms, a: ms })], 0);
  // what is new, and a worker that begins anew, have a minute from then on
  is([one({ [L]: ms, a: ms, c: no })], 1, "nobody has seen everything for 0 s: c"); ms += 60_000; is([one({ [L]: ms, a: ms, c: no })], 1, "nobody has seen everything for 60 s: c"); ms++; is([one({ [L]: ms, a: ms })], 2, "nobody has seen everything for 60 s: c"); is([one({ [L]: ms, a: ms, c: ms })], 0); is([one({ [L]: ms, a: ms })], 1, "nobody has seen everything for 0 s: c"); b = new Bench(() => l, () => ms); is([one({ [L]: ms, a: ms })], 0); is([one({ [L]: no, a: ms }), one({ [L]: no })], 1, "nobody has seen everything for 0 s: the lists", "node 1 does not show the lists", "node 2 has not shown everything yet");
  ms += 1_000; is([one({ [L]: ms, a: no, b: no, c: no, d: no, e: no })], 1, "nobody has seen everything for 1 s: a, b, c and 2 more");
});
test("BOOKS a loss of the pool that is not booked counts at once, a gain counts as owed; both in the saver and in the outsider", T, async () => {
  // lossBook: past its stop when more than a fifth is gone. 17 % are in the book: what else is needed?
  const b = await base(0.17), stop = (y: Pool) => pastStop(y, b.at), says = (y: Pool) => /past its stop/.test(shows(b, y, TOLD.stop).text), had = b.x.lp!.capital + b.x.lp!.totalLockedMm; assert.ok(!stop(b.x)); assert.ok(!says(b.x));
  let lo = 0n, hi = had; while (hi - lo > 1_000n) { const c = (lo + hi) / 2n; if (stop(won(b.x, -c))) hi = c; else lo = c; } assert.ok(hi > 0n && hi < had / 3n, `${hi} of ${had}`); assert.ok(says(won(b.x, -hi - 50n * U)), "(the book fades by a dollar in these 60 slots, and a fifth counts)"); assert.ok(!says(won(b.x, -lo)));
  const past = await base(0.21); let l2 = 0n, h2 = had; const s2 = (g: bigint) => pastStop(won(past.x, g), past.at); assert.ok(s2(0n)); while (h2 - l2 > 1_000n) { const c = (l2 + h2) / 2n; if (s2(c)) l2 = c; else h2 = c; } assert.ok(h2 < had, `${h2} of ${had}: what the market owes it is its money too`); assert.match(shows(past, won(past.x, l2 - 20n * U), TOLD.stop).text, /past its stop/); assert.equal(shows(past, won(past.x, h2), TOLD.stop).code, 0);
  // a pool that holds less than half a percent of its money: nothing to do for op 21, nothing to say
  const small = (part: bigint): Pool => { const y = past.x, want = (had * part) / 10_000n; let u = 0n, o = 10n * y.lp!.legs.find((l) => mkt(l) === y.m.key)!.rawBasis; const at = (n: bigint): Pool => ({ ...y, lp: { ...y.lp!, legs: y.lp!.legs.map((l) => (mkt(l) === y.m.key ? { ...l, rawBasis: n } : l)) } }), worth = (n: bigint) => { const z = at(n); return (sizeOf(z.lp!, z.m) < 0n ? -sizeOf(z.lp!, z.m) : sizeOf(z.lp!, z.m)) * z.m.markPrice / U; }; while (o - u > 1n) { const c = (u + o) / 2n; if (worth(c) <= want) u = c; else o = c; } return at(u); };
  assert.ok(pastStop(small(52n), past.at)); assert.ok(!pastStop(small(48n), past.at)); assert.match(shows(past, small(52n), TOLD.stop).text, /past its stop/); assert.equal(shows(past, small(48n), TOLD.stop).code, 0); assert.ok(past.kinds(small(52n)).some((k) => k.startsWith("ask"))); assert.ok(!past.kinds(small(48n)).some((k) => k.startsWith("ask")));
  // a side worth more than half of the pool's money, while somebody stands on the other one
  const c = await base(0.05), rich = (n: bigint): Pool => ({ ...c.x, lp: { ...c.x.lp!, capital: n * U - c.x.lp!.totalLockedMm } }), t = shows(c, rich(9_000n), TOLD.stop).text; assert.match(t, /a side of \S+ is worth more than half of its pool for 60 slots/); assert.doesNotMatch(shows(c, { ...rich(9_000n), seats: c.x.seats.filter((s) => c.who[s.p.key] !== "z") }, TOLD.stop).text, /a side of/); assert.doesNotMatch(shows(c, rich(9_000n), TOLD.stop - 1).text, /a side of/); { const y = rich(9_000n), f = y.feed!; assert.doesNotMatch(shows(c, { ...y, feed: { ...f, target: (y.m.markPrice * 1_011n) / 1_000n, still: true } }, TOLD.stop).text, /a side of/, "op 23 waits for the mark"); const all = (Number(c.x.m.oiLong > c.x.m.oiShort ? c.x.m.oiLong : c.x.m.oiShort) * Number(c.x.m.markPrice)) / 1e12, less = rich(BigInt(Math.round(all * 0.8))); assert.match(shows(c, { ...less, feed: { ...f, target: (y.m.markPrice * 1_011n) / 1_000n, still: true } }, TOLD.stop).text, /a side of/, "but not for what is above all of the money"); assert.match(shows(c, { ...y, feed: { ...f, target: (y.m.markPrice * 1_010n) / 1_000n, still: true } }, TOLD.stop).text, /a side of/); }
});
test("WORK_LOSERS the market can not pay the winners yet: the largest losers are settled, until it is enough, broke ones not", T, async () => {
  const b = await base(0.3), at = (d: bigint, more: (y: Pool) => Pool = (y) => y) => b.kinds(more(M(b.x, { kShort: b.x.m.kShort - d }))).filter((k) => k.startsWith("refresh")); assert.deepEqual(at(0n), []);
  // three more shorts beside z, of $100, $200 and $300: all of them lose and nobody was settled since
  const s = new Sim(4), p = await s.market("T0", 50_000), l: Record<string, any> = { w: s.sit(p, 4_000, true, 9_000), z1: s.sit(p, 100, false, 20_000), z2: s.sit(p, 200, false, 20_000), z3: s.sit(p, 300, false, 20_000), v: s.sit(p, 100, true, 9_000) }; const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), stop = new AbortController();
  s.price(p, 1.08); for (let i = 0; i < 60; i++) { await s.run(5); s.w.send([crankOf(s.w, p.l)]); } prime(s, p, 0.3); /* (only now: the relay of c40 does not move the mark of a pool past its stop) */ void o.run(stop.signal); await s.run(60); stop.abort(); await s.run(30); const { pool } = o.pools.get(p.l.market.toBase58())!, who = Object.fromEntries(Object.entries(l).map(([n, y]) => [y.pfl.toBase58(), n])), go = (y: Pool) => due(y, s.pins.percolator, s.pins.dex, BigInt(s.w.slot), () => 0).filter((j) => j.kind === "refresh").map((j) => who[j.who[0]]);
  assert.ok(pool.m.markPrice > 1_070_000n); const none = go({ ...pool, seats: pool.seats.filter((q) => who[q.p.key] !== "w" && who[q.p.key] !== "v") }); assert.deepEqual(none, [], "nobody is closed: nobody waits"); const all = go(M(pool, { realizedPool: 0n, maxFrontBps: 0n })); assert.deepEqual(all.slice(0, 1), ["z3"], `the largest first: ${all}`); assert.ok(!all.includes("w") && !all.includes("v"));
  const need = (n: bigint) => go(M(pool, { maxFrontBps: 0n, realizedPool: n })), l0 = need(0n).length; assert.ok(l0 >= 1); let lo = 0n, hi = 10_000n * U; while (hi - lo > 100n) { const c = (lo + hi) / 2n; if (need(c).length) lo = c; else hi = c; } assert.ok(hi < 10_000n * U); assert.deepEqual(need(lo), ["z3"], "one is enough for so little"); const three = need(lo > 40n * U ? lo - 40n * U : 0n); assert.deepEqual(three, ["z3", "z2", "z1"].slice(0, three.length)); assert.ok(three.length > 1, `${three}`);
  const z3 = pool.seats.find((q) => who[q.p.key] === "z3")!.p.key; assert.ok(!go(M({ ...pool, seats: pool.seats.map((q) => (q.p.key === z3 ? { ...q, p: { ...q.p, capital: 0n, legs: q.p.legs.map((y) => ({ ...y, posPnl: -q.p.totalLockedMm - U })) } } : q)) }, { maxFrontBps: 0n, realizedPool: 0n })).includes("z3"), "a broke one can not be settled");
});

/** a saver without a chain */
const lone = (perMin: number): { z: any } => { return { z: new Saver({ nodes: new Nodes([{} as never], { now: () => 0, sleep: () => new Promise(() => undefined) }), pins: {} as never, payer: Keypair.generate(), live: false, perMin, log: () => undefined }) as any }; };
test("SAVER_SHORT while more is due than fits, a look reads fewer of the seats", {}, async () => {
  const { z } = lone(240), job = (i: number) => ({ id: `fill:${i}`, kind: "fill", market: "m", who: [], worth: 1n, sure: true, text: "", ixs: () => [] }), jobs = [0, 1, 2, 3].map(job); z.pools.set("m", { pool: {}, slot: 100 }); for (const id of ["fill:m", ...jobs.map((j) => j.id)]) z.due.set(id, { since: 0, first: null, sent: -Infinity, tries: 0 }); assert.equal(z.most, 4); assert.equal(z.send(jobs, 3), 3); assert.equal(z.most, 1); assert.equal(z.send(jobs.slice(1), 3) <= 3, true); assert.equal(z.most, 4);
  assert.deepEqual([60, 120, 180, 240, 600].map((n) => lone(n).z.most), [1, 2, 3, 4, 4]);
});

// ---- the helper's duties, at their lines
const helper = (b: Set, y: Pool, o: { at?: bigint; marks?: Record<string, [number, bigint, bigint?]> } = {}): string[] => { const h = new Helper({ nodes: new Nodes([b.s.node()], b.s.clock), pins: b.s.pins, payer: b.s.w.keeperKey, live: false, perMin: 60, log: () => undefined }), z = h as any; for (const [n, [state, since, worst]] of Object.entries(o.marks ?? {})) h.marks.set(idOf(b, n), { state, since, worst: worst ?? 0n, slot: 1 }); return (z.ofMarket(y, o.at ?? b.at, [...y.seats.map((q) => q.p), ...(y.lp ? [y.lp] : [])]) as { id: string }[]).map((j) => { const [k, ...ids] = j.id.split(":"); return [k, ...ids.map((i) => b.who[i] ?? i)].join(" "); }).sort(); };
test("HELPER_MARK an empty market: its first price, steps of a quarter percent, and never too old", T, async () => {
  const b = await base(0.05), none = M({ ...b.x, seats: [], lp: null }, { oiLong: 0n, oiShort: 0n }), mark = b.x.m.markPrice, to = (t: bigint) => ({ ...none, feed: { ...b.x.feed!, target: t } }), age = (y: Pool, n: bigint) => helper(b, M(y, { lastOracleSlot: b.at - n })); assert.deepEqual(helper(b, none), []);
  const q = (mark * 25n) / 10_000n; for (const d of [q + 1n, -q - 1n]) assert.deepEqual(helper(b, to(mark + d)), ["mark it"]); for (const d of [q - 2n, 2n - q]) assert.deepEqual(helper(b, to(mark + d)), []); assert.deepEqual(helper(b, M(none, { markPrice: 0n })), ["mark it"]);
  for (const [life, line] of [[4_500n, 563n], [600n, 75n], [20n, 3n]]) { const y = M(none, { maxStaleness: life }); assert.deepEqual(age(y, line - 1n), []); assert.deepEqual(age(y, line), ["mark it"]); }
  assert.deepEqual(helper(b, { ...to(mark * 2n), feed: null }), []); assert.deepEqual(helper(b, M(to(mark * 2n), { status: core.STATUS.WINDDOWN })), []); assert.deepEqual(helper(b, M(to(mark * 2n), { oiLong: 1n })), [], "with positions the saver does it"); assert.deepEqual(helper(b, M(to(mark * 2n), { oiShort: 1n })), []);
});
test("HELPER_WISH a close that an owner asked for: when a price is young enough for it, holds his worst price, and before it ends", T, async () => {
  const b = await base(0.05), x = b.x, at = b.at + 1_000n, y = M(x, { lastOracleSlot: at }), go = (since: bigint, o: { state?: number; worst?: bigint; who?: string; price?: bigint; age?: bigint; y?: Pool } = {}) => helper(b, { ...(o.y ?? y), feed: o.y?.feed === null ? null : { ...x.feed!, price: o.price ?? x.feed!.price, age: o.age ?? 0n } }, { at, marks: { [o.who ?? "a"]: [o.state ?? 1, since, o.worst] } }), yes = ["wish a"], ok = at - 20n;
  assert.deepEqual(go(ok), yes); assert.deepEqual(go(ok, { state: 2 }), []); assert.deepEqual(go(ok, { state: 0 }), []); assert.deepEqual(go(at - PUSH_DELAY), yes); assert.deepEqual(go(at - PUSH_DELAY + 1n), []); assert.deepEqual(go(at - PUSH_DELAY - 3n, { age: 3n }), yes); assert.deepEqual(go(at - PUSH_DELAY - 2n, { age: 3n }), []); assert.deepEqual(go(at + 5n - PUSH_LIFE), yes); assert.deepEqual(go(at + 4n - PUSH_LIFE), []);
  const m = x.m.markPrice, up = m + 1_000n, low = m - 1_000n; // a long is closed at the lower of the two prices, a short at the higher
  assert.deepEqual(go(ok, { worst: m, price: up }), yes); assert.deepEqual(go(ok, { worst: m + 1n, price: up }), []); assert.deepEqual(go(ok, { worst: low, price: low }), yes); assert.deepEqual(go(ok, { worst: low + 1n, price: low }), []); const z = { who: "z" }, zs = ["wish z"]; assert.deepEqual(go(ok, z), zs); assert.deepEqual(go(ok, { ...z, worst: m, price: low }), zs); assert.deepEqual(go(ok, { ...z, worst: m - 1n, price: low }), []); assert.deepEqual(go(ok, { ...z, worst: up, price: up }), zs); assert.deepEqual(go(ok, { ...z, worst: up - 1n, price: up }), []);
  assert.deepEqual(go(ok, { age: PUSH_AGE + 1n }), []); assert.deepEqual(go(ok - PUSH_AGE, { age: PUSH_AGE }), yes); assert.deepEqual(go(ok, { y: { ...y, lp: null } }), []); assert.deepEqual(go(ok, { y: { ...y, feed: null } }), []); assert.deepEqual(go(ok, { y: M(y, { maxMoveBps: 77n }) }), []); assert.deepEqual(go(ok, { y: M(y, { status: core.STATUS.WINDDOWN }) }).filter((k) => k.startsWith("wish")), []);
});
test("HELPER_END places are cleared, the market resolved, gains paid out; losses are booked when somebody waits for them", T, async () => {
  const b = await base(0.05), x = b.x, W = core.STATUS.WINDDOWN, R = core.STATUS.RESOLVED, gone = M({ ...x, seats: [], lp: null }, { status: W, activeLegs: 0n as any, oiLong: 0n, oiShort: 0n, rawBasisLong: 0n, rawBasisShort: 0n, totalPosPnl: 5n, realizedPool: 5n }); assert.deepEqual(helper(b, gone), ["resolve it"]);
  for (const d of [{ activeLegs: 1n as any }, { oiLong: 1n }, { oiShort: 1n }, { rawBasisLong: 1n }, { rawBasisShort: 1n }, { status: ACTIVE }, { status: R }, { realizedPool: 4n }]) assert.deepEqual(helper(b, M(gone, d)).filter((k) => k.startsWith("resolve")), [], JSON.stringify(d, (_, v) => (typeof v === "bigint" ? `${v}` : v)));
  const paid: Pool = { ...x, m: { ...x.m, status: R }, seats: x.seats.map((q) => (b.who[q.p.key] === "a" ? { ...q, p: { ...q.p, legs: q.p.legs.map((l) => ({ ...l, side: 0, rawBasis: 0n })) } } : q)) }; assert.deepEqual(helper(b, paid), ["claim a"]); assert.deepEqual(helper(b, M(paid, { status: ACTIVE })).filter((k) => k.startsWith("claim")), []);
  // a side that is worth no contract any more: whoever stands there is cleared, on the side that is well nobody
  const dead = M(x, { oiShort: 0n }); assert.deepEqual(helper(b, dead).filter((k) => k.startsWith("clear")), ["clear pool", "clear z"], "the pool is short too"); assert.deepEqual(helper(b, M(x, { oiLong: 0n })).filter((k) => k.startsWith("clear")).map((k) => k.slice(6)).sort(), ["a", "b", "c"].filter((n) => seat(b, x, n))); assert.deepEqual(helper(b, x).filter((k) => k.startsWith("clear")), []); assert.deepEqual(helper(b, M(dead, { status: R })).filter((k) => k.startsWith("clear")), []);
});

// ---- the outsider's verdict: who it judges, and by which money
/** the same pool with the two sides changed over: it is long, the seats that were long are short */
const mirrored = (y: Pool): Pool => { const turn = (p: Pool["m"] | any) => ({ ...p, legs: p.legs.map((l: any) => ({ ...l, side: 3 - l.side })) }), m = y.m as any; return { ...y, m: { ...m, kLong: m.kShort, kShort: m.kLong, oiLong: m.oiShort, oiShort: m.oiLong, rawBasisLong: m.rawBasisShort, rawBasisShort: m.rawBasisLong }, lp: turn(y.lp), seats: y.seats.map((q) => ({ ...q, p: turn(q.p) })) }; };
test("OUTSIDER_POOL a long pool is past its stop like a short one; a pool that owes more than it has is said to hold $0; without its account, or without a position, the seats are still judged", T, async () => {
  const b = await base(0.3), long = mirrored(b.x); assert.ok(pastStop(long, b.at)); const l = shows(b, long, TOLD.stop); assert.equal(l.code, 2); assert.match(l.text, /pool of .* is past its stop, 3 win from it/);
  const lp = b.x.lp!, gone: Pool = { ...b.x, lp: { ...lp, capital: 0n, legs: lp.legs.map((y) => ({ ...y, posPnl: -lp.totalLockedMm - 100n * U })) } }; assert.match(shows(b, gone, TOLD.stop).text, /the pool of \S+ \(\$0\) is past its stop/);
  const c = await base(0.05), broke = owes(c.x, idOf(c, "a"), 100n * U); for (const y of [{ ...broke, lp: null }, { ...broke, lp: { ...broke.lp!, legs: [] } }]) { const v = shows(c, y, TOLD.broke); assert.equal(v.code, 2); assert.match(v.text, /is broke and owes .* for 60 slots/); assert.doesNotMatch(v.text, /past its stop|a side of/); }
});
test("OUTSIDER_LEG a seat is judged by its open position in this market, whatever else its account lists before it", T, async () => {
  const c = await base(0.05), id = idOf(c, "a"), broke = owes(c.x, id, 100n * U), elsewhere = Keypair.generate().publicKey;
  const y: Pool = { ...broke, seats: broke.seats.map((q) => (q.p.key === id ? { ...q, p: { ...q.p, legs: [{ ...q.p.legs[0], market: elsewhere, posPnl: 1_000_000n * U }, ...q.p.legs] } } : q)) }; assert.match(shows(c, y, TOLD.broke).text, /is broke and owes .* for 60 slots/);
});
test("OUTSIDER_DRAINS money that leaves a loss buffer, or a position with nothing locked for it, is a warning", T, async () => {
  const c = await base(0.05), k = c.x.m.key; assert.ok(c.x.m.buffer > 0n);
  const fell = shows(c, c.x, 1, { before: (z) => { const had = z.pools.get(k); z.pools.set(k, { ...had, pool: M(had.pool, { buffer: 0n }) }); } }); assert.equal(fell.code, 1); assert.match(fell.text, /the loss buffer of \S+ fell from \$\d+\.\d\d to \$0\.00 within an hour/);
  const bare = (p: Pool["seats"][number]["p"]) => ({ ...p, legs: p.legs.map((l) => ({ ...l, lockedMm: 0n })) }), id = idOf(c, "a"), v = shows(c, { ...c.x, lp: bare(c.x.lp!), seats: c.x.seats.map((q) => (q.p.key === id ? { ...q, p: bare(q.p) } : q)) }, 1, { ms: 60_000 });
  assert.equal(v.code, 1); assert.equal(v.list.length, 1, "not for the pool's own account"); assert.ok(v.list[0].startsWith(id)); assert.match(v.list[0], /only \$0\.00 locked for it/);
});
test("OUTSIDER_ROUND while the seats that the nodes show add up, it says nothing about them however long it runs", T, async () => {
  const c = await base(0.05), o = new Outsider({ nodes: new Nodes([c.s.node()], c.s.clock), pins: c.s.pins, log: () => undefined }), stop = new AbortController(); void o.run(stop.signal); await c.s.run(300); const v = o.verdict(); stop.abort(); await c.s.run(30); assert.equal(o.pools.size, 1); assert.doesNotMatch(v.reasons.join("; "), /do not add up/);
});

// ---- the helper: what it reads, how long it waits, what it pays
/** a helper with nothing behind it but what a test puts there; its clock moves only when it sleeps */
const bare = (b: Set, perMin = 60) => { let ms = 1_000_000, sleeps = 0; const nodes = new Nodes([b.s.node()], { now: () => ms, sleep: async (n) => { assert.ok(++sleeps < 100, "it never stops waiting"); ms += n; } }), h = new Helper({ nodes, pins: b.s.pins, payer: b.s.w.keeperKey, live: false, perMin, log: () => undefined }); return { h, z: h as any, nodes, now: () => ms }; };
test("HELPER_PACE the next round starts after 20 s, later when a round asked for much; a new market or a wish ends the wait, but never sooner than the requests allow", T, async () => {
  const b = await base(0.05), round = async (asks: number, grew: boolean) => { const { z, nodes, now } = bare(b); let places = 0; nodes.asked = 100; Object.assign(z, { sure: async () => undefined, launched: async () => undefined, see: async () => { nodes.asked += asks; }, recs: async () => undefined, fees: async () => undefined, plan: () => [], send: (_: unknown, n: number) => { places = n; }, grew: async () => grew }); const from = now(), pause = await z.round(); return { waited: now() - from, pause, places }; };
  assert.deepEqual(await round(4, false), { waited: 22_000, pause: 50, places: 16 }); assert.deepEqual(await round(4, true), { waited: 4_000, pause: 50, places: 16 }); assert.deepEqual(await round(6, true), { waited: 6_000, pause: 50, places: 14 }); assert.deepEqual(await round(30, false), { waited: 60_000, pause: 50, places: 30 });
});
test("HELPER_GREW what ends the wait: another market was launched, an owner's wish that still holds, a young market without a price", T, async () => {
  const b = await base(0.05), cfg = b.s.w.get(b.s.w.launcherCfg.publicKey)!.data, counted = (n: bigint) => { const d = Buffer.from(cfg); d.writeBigUInt64LE(n, 240); return { data: d, owner: b.s.pins.launcher }; };
  const { h, z } = bare(b); let shown: unknown[] = [counted(1n), null]; z.get = async () => ({ of: new Map(shown.map((a, i) => [String(i), a])) }); const grew = async (): Promise<boolean> => !!(await z.grew());
  assert.equal(await grew(), false, "the first look"); assert.equal(await grew(), false); shown = [counted(2n), null]; assert.equal(await grew(), true); assert.equal(await grew(), false);
  const wisher = b.x.seats[0].p, asks = async (state: number, slot: number, p = wisher) => { h.marks.clear(); h.marks.set(p.key, { state, since: 1_000n, worst: 0n, slot: 1 }); h.rows.set(p.key, { p, slot: 1 }); z.slot = slot; return grew(); }, last = 1_000 + Number(PUSH_LIFE);
  assert.equal(await asks(1, 1_001), true); assert.equal(await asks(1, last), true); assert.equal(await asks(1, last + 1), false, "it is over"); assert.equal(await asks(2, 1_001), false, "the pool's mark"); assert.equal(await asks(0, 1_001), false); assert.equal(await asks(1, 1_001, { ...wisher, legs: [] }), false, "nothing to close");
  h.marks.clear(); const young = async (age: number, markPrice: bigint) => { z.records = new Map([["k", { launchSlot: 5_000n }]]); z.pools.clear(); z.pools.set("k", { pool: { m: { markPrice } }, slot: 1 }); z.slot = 5_000 + age; return grew(); };
  assert.equal(await young(1, 0n), true); assert.equal(await young(299, 0n), true); assert.equal(await young(300, 0n), false); assert.equal(await young(1, 1n), false); z.pools.clear(); z.slot = 5_001; assert.equal(await grew(), true, "not even read as a market yet");
});
test("HELPER_RECORDS only our launcher's markets with our kind of price are taken; a short list takes none away and may bring a new one", T, async () => {
  const b = await base(0.05), { h, z } = bare(b), key = () => Keypair.generate().publicKey, ours = b.s.pins.launcherCfgs[0], rec = (cfg: PublicKey, market: PublicKey, kind: number = ORACLE_CLASS.feedRelay) => { const d = Buffer.alloc(MARKET_RECORD_SIZE); d.writeUInt32LE(0x524d4c50, 0); d[6] = kind; cfg.toBuffer().copy(d, 8); market.toBuffer().copy(d, 40); return { key: key().toBase58(), data: d }; };
  const [a, c, d, e, f] = [key(), key(), key(), key(), key()], look = async (rows: unknown[]) => { z.many = async () => ({ slot: 1, rows }); await z.launched(); return [...h.live()].sort(); }, all = (...l: PublicKey[]) => l.map((k) => k.toBase58()).sort();
  assert.deepEqual(await look([rec(ours, a), rec(ours, c), rec(key(), e), rec(ours, f, ORACLE_CLASS.oracleAdapter), { key: key().toBase58(), data: Buffer.alloc(3) }]), all(a, c)); assert.deepEqual(await look([rec(ours, d)]), all(a, c, d));
});
test("HELPER_FEES the largest 25 first; a creator's missing token account is made from $5 on; a token account that can not take the money holds up its market alone", T, async () => {
  const b = await base(0.05), cfg = b.s.w.get(b.s.w.launcherCfg.publicKey)!.data, mint = new PublicKey(cfg.subarray(72, 104)), protocol = new PublicKey(cfg.subarray(104, 136)), key = () => Keypair.generate().publicKey;
  type Bad = { owner?: PublicKey; size?: number; mint?: PublicKey; holder?: PublicKey; state?: number };
  const account = (holder: PublicKey, x: Bad = {}) => { const d = Buffer.alloc(x.size ?? 165); (x.mint ?? mint).toBuffer().copy(d, 0); (x.holder ?? holder).toBuffer().copy(d, 32); if (d.length > 108) d[108] = x.state ?? 1; return { owner: x.owner ?? TOKEN_PROGRAM_ID, data: d }; };
  const paid = async (markets: { usd: number; cfg?: PublicKey; bad?: Bad; at?: number; missing?: boolean }[]) => {
    const { z } = bare(b); z.records = new Map(); z.pools.clear();
    const list = markets.map((x, i) => { const k = `m${i}`, r = { key: key(), cfg: x.cfg ?? b.s.pins.launcherCfgs[0], creator: key(), market: key(), liquidityBps: 0n }; z.records.set(k, r); z.pools.set(k, { slot: 1, pool: { name: k, m: { rewardAccrued: BigInt(x.usd * 100) * (U / 100n), bufferAuth: key() } } }); return { ...x, r }; });
    z.get = async (keys: PublicKey[]) => { if (keys[0].equals(b.s.pins.launcherCfgs[0])) return { of: new Map([[keys[0].toBase58(), { data: cfg, owner: b.s.pins.launcher }]]) }; const of = new Map<string, unknown>(); for (const x of list) { const holders = [protocol, x.r.creator, deriveSplit(x.r.key)]; holders.forEach((h, j) => { const at = getAssociatedTokenAddressSync(mint, h, true); if (!(x.missing && j === 1) && !of.has(at.toBase58())) of.set(at.toBase58(), account(h, x.at === j ? x.bad : {})); }); } return { of }; };
    await z.fees(); return (z.pays as { id: string; text: string; ixs: () => unknown[] }[]).map((j) => `${j.id} ${j.text} ${j.ixs().length}`);
  };
  const deriveSplit = (record: PublicKey) => deriveSplitPda(b.s.pins.launcher, record)[0], ids = (l: string[]) => l.map((x) => x.split(" ")[0]);
  assert.deepEqual(await paid([{ usd: 1 }]), ["pay:m0 pay m0 $1.00 1"]); assert.deepEqual(await paid([{ usd: 0.99 }]), []); assert.deepEqual(await paid([{ usd: 4.99, missing: true }]), []); assert.deepEqual(await paid([{ usd: 5, missing: true }]), ["pay:m0 pay m0 $5.00 2"]);
  for (const bad of [{ owner: key() }, { size: 164 }, { mint: key() }, { holder: key() }, { state: 2 }]) for (const at of [0, 1, 2]) assert.deepEqual(ids(await paid([{ usd: 9, at, bad }, { usd: 2 }])), at ? ["pay:m1"] : [], `${at} ${Object.keys(bad)} (the protocol account is every market's)`);
  assert.deepEqual(ids(await paid([{ usd: 9, cfg: key() }, { usd: 2 }])), ["pay:m1"], "a config that is not ours");
  const many = ids(await paid(Array.from({ length: 27 }, (_, i) => ({ usd: 2 + i })))); assert.equal(many.length, 25); assert.equal(many[0], "pay:m26"); assert.ok(!many.includes("pay:m0") && !many.includes("pay:m1"));
});
test("HELPER_SIDES only a side with no contract left is cleared, not single seats whose units are worth none; a wish counts by the size of the position, long or short", T, async () => {
  const b = await base(0.05), x = b.x, clears = (y: Pool) => helper(b, y).filter((k) => k.startsWith("clear"));
  assert.deepEqual(clears(M(x, { oiLong: 1n })), [], "the long side still holds a contract");
  const { z } = bare(b), worth = (n: string) => { const h = z as Helper, y = M(x, { lastOracleSlot: b.at + 1_000n }); h.marks.clear(); h.marks.set(idOf(b, n), { state: 1, since: b.at + 980n, worst: 0n, slot: 1 }); return (z.ofMarket({ ...y, feed: { ...x.feed!, age: 0n } }, b.at + 1_000n, [...y.seats.map((q) => q.p), y.lp!]) as { kind: string; worth: bigint }[]).find((j) => j.kind === "wish")!.worth; };
  for (const n of ["a", "z"]) assert.equal(worth(n), ((sizeOf(seat(b, x, n).p, x.m) < 0n ? -1n : 1n) * sizeOf(seat(b, x, n).p, x.m) * x.m.markPrice) / U, n);
});
/** seats of which each has lost exactly so many millionths of a dollar that are not booked yet; the market owes `owed` and has no cash */
const losing = (x: Pool, lost: Record<string, bigint>, owed: bigint, gained: Record<string, bigint> = {}): Pool => { const m = x.m, den = POS_SCALE * K_SCALE; return { ...M(x, { totalPosPnl: owed, realizedPool: 0n, maxFrontBps: 0n }), seats: x.seats.map((q) => { const n = lost[q.p.key], g = gained[q.p.key]; return n === undefined && g === undefined ? q : { ...q, p: { ...q.p, legs: q.p.legs.map((l) => { const k = l.side === 1 ? m.kLong : m.kShort; return { ...l, rawBasis: n ?? g, entryK: n === undefined ? k - den : k + den }; }) } }; }) }; };
test("HELPER_LOSERS from $1 of gains on, losses of $1 and more are booked, the largest first, only until they are enough, and none of a broke seat", T, async () => {
  const b = await base(0.05), [a, c, d] = ["a", "b", "c"].map((n) => idOf(b, n)), { z } = bare(b), go = (y: Pool): string[] => (z.ofMarket(y, b.at, [...y.seats.map((q) => q.p), y.lp!]) as { kind: string; who: string[] }[]).filter((j) => j.kind === "refresh").map((j) => b.who[j.who[0]]);
  assert.deepEqual(go(losing(b.x, { [a]: 5n * U }, U)), ["a"]); assert.deepEqual(go(losing(b.x, { [a]: 5n * U }, U - 1n)), []); assert.deepEqual(go(losing(b.x, { [a]: U }, 2n * U)), ["a"]); assert.deepEqual(go(losing(b.x, { [a]: U - 1n }, 2n * U)), []);
  assert.deepEqual(go(losing(b.x, { [a]: 5n * U }, 0n, { [c]: 2n * U })), ["a"], "a gain that is not booked yet counts");
  const three = { [a]: 2n * U, [c]: 7n * U, [d]: 4n * U }, order = (owed: bigint) => { const y = losing(b.x, three, owed); return [go(y), go({ ...y, seats: [...y.seats].reverse() })]; };
  for (const [owed, want] of [[7n * U, ["b"]], [7n * U + 1n, ["b", "c"]], [20n * U, ["b", "c", "a"]]] as const) assert.deepEqual(order(owed), [want, want]);
  const y = losing(b.x, three, 20n * U); assert.deepEqual(go(owes(y, c, 100n * U)), ["c", "a"], "a broke one can not be settled");
});
/** its legs have lost exactly so much that is not booked yet */
const unbooked = (m: Pool["m"], p: Pool["seats"][number]["p"], loss: bigint) => ({ ...p, legs: p.legs.map((l) => ({ ...l, entryK: (l.side === 1 ? m.kLong : m.kShort) + (loss * POS_SCALE * K_SCALE + l.rawBasis - 1n) / l.rawBasis })) });
test("OUTSIDER_MONEY what a seat or the pool has lost and not booked counts, what the pool has won is its money too, and a seat with no whole contract is not the other side", T, async () => {
  const c = await base(0.05), id = idOf(c, "a"), a = seat(c, c.x, "a").p, has = a.capital + a.totalLockedMm + a.legs[0].posPnl;
  assert.match(shows(c, { ...c.x, seats: c.x.seats.map((q) => (q.p.key === id ? { ...q, p: unbooked(c.x.m, q.p, has + 100n * U) } : q)) }, TOLD.broke).text, /is broke and owes \$100, under his margin for 60 slots/);
  const b = await base(0.17), had = b.x.lp!.capital + b.x.lp!.totalLockedMm; assert.match(shows(b, { ...b.x, lp: unbooked(b.x.m, b.x.lp!, had / 4n) }, TOLD.stop).text, /is past its stop/);
  const past = await base(0.3), own = past.x.lp!.capital + past.x.lp!.totalLockedMm; assert.match(shows(past, won(past.x, 1_000n * U), TOLD.stop).text, new RegExp(`\\(\\$${(Number(own + 1_000n * U) / 1e6).toFixed(0)}\\) is past its stop`));
  const rich: Pool = { ...c.x, lp: { ...c.x.lp!, capital: 9_000n * U - c.x.lp!.totalLockedMm } }, z = idOf(c, "z"), dust = M({ ...rich, seats: rich.seats.map((q) => (q.p.key === z ? { ...q, p: { ...q.p, legs: q.p.legs.map((y) => ({ ...y, rawBasis: 1n })) } } : q)) }, { rawBasisShort: c.x.m.oiShort + 1_000_000n });
  assert.equal(sizeOf(seat(c, dust, "z").p, dust.m), 0n); assert.match(shows(c, rich, TOLD.stop).text, /a side of/); assert.doesNotMatch(shows(c, dust, TOLD.stop).text, /a side of/);
});
test("HELPER_CLAIM in a resolved market nothing is claimed for an emptied place of another market", T, async () => {
  const b = await base(0.05), other = Keypair.generate().publicKey, y: Pool = { ...M(b.x, { status: core.STATUS.RESOLVED }), seats: b.x.seats.map((q) => ({ ...q, p: { ...q.p, legs: q.p.legs.map((l) => ({ ...l, market: other, side: 0, rawBasis: 0n })) } })), lp: null };
  assert.deepEqual(helper(b, y).filter((k) => k.startsWith("claim")), []);
});
