/** work.ts and the outsider's rules at their exact lines. The states are those of the real programs (one market, read by an outsider), with one thing changed at a time. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, core, mkt, test } from "../../rewrite/e2e/world.js";
import { holdSlots } from "../../rewrite/vendor/companions/feedrelay.js";
import { PUSH_LIFE, settleClose } from "../../rewrite/vendor/companions/orders.js";
import { Nodes } from "../nodes.js";
import { Outsider, TOLD } from "../outsider.js";
import { FUND_SLOTS, LATE, due, pastStop, standing, type Pool, type Seat } from "../work.js";
import { prime } from "./machine.js";
import { Sim } from "./sim.js";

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
  const { maxStaleness } = x.m, hold = holdSlots(maxStaleness), most = (maxStaleness * 3n) / 4n, line = hold < most ? hold : most; assert.deepEqual(age(x, line - 1n), []); assert.deepEqual(age(x, line), ["mark it"]);
  const short = M(x, { maxStaleness: 20n }), h2 = holdSlots(20n), l2 = h2 < 15n ? h2 : 15n; assert.deepEqual(age(short, l2 - 1n), []); assert.deepEqual(age(short, l2), ["mark it"]);
  const pays = M(x, { fundingCfg: 1n }); assert.deepEqual(age(pays, FUND_SLOTS - 1n), []); assert.deepEqual(age(pays, FUND_SLOTS), ["mark it"]); assert.deepEqual(age(x, FUND_SLOTS), []); assert.deepEqual(age(M(pays, { oiLong: 0n }), FUND_SLOTS), []); assert.deepEqual(age(M(pays, { oiShort: 0n }), FUND_SLOTS), []);
  const far = to(mark * 2n); assert.deepEqual(kinds({ ...far, feed: null }), []); assert.deepEqual(kinds(M(far, { status: core.STATUS.WINDDOWN })), []);
  assert.deepEqual(kinds(M(x, { markPrice: 0n })), ["mark it"], "a market without a price gets one");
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
test("WORK_STOP op 21 for who wins from a pool past its stop, op 16 for who is marked", T, async () => {
  const b = await base(0.3), { x, kinds, at } = b, calm = (await base(0.1)), wins = ["ask a", "ask b", "ask c"]; assert.ok(pastStop(x, at)); assert.ok(!pastStop(calm.x, calm.at)); assert.deepEqual(kinds(x), wins);
  const state = (y: Pool, key: string, st: number, since: bigint): Pool => ({ ...y, seats: y.seats.map((s): Seat => (s.p.key === key ? { ...s, state: st, since } : s)) }), a = idOf(b, "a"), fill = ["ask b", "ask c", "fill a"];
  assert.deepEqual(kinds(state(x, a, 2, at - 1n)), fill); assert.deepEqual(kinds(state(x, a, 2, at - PUSH_LIFE)), fill); assert.deepEqual(kinds(state(x, a, 2, at - PUSH_LIFE - 1n)), wins, "that one is over"); assert.deepEqual(kinds(state(x, a, 1, at)), wins, "a wish of his own");
  const ca = idOf(calm, "a"); assert.deepEqual(calm.kinds(state(calm.x, ca, 2, calm.at)), ["fill a"], "he stays marked when the pool is well again"); assert.deepEqual(calm.kinds(state(calm.x, ca, 2, calm.at - PUSH_LIFE - 1n)), []);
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
});

test("OUTSIDER_LINES it speaks exactly so many slots after the last change, and not before", T, async () => {
  const b = await base(0.3), c = await base(0.05), say = (from: Set, y: Pool, slots: number, then?: (n: number) => Pool): { code: number; text: string } => {
    const o = new Outsider({ nodes: new Nodes([from.s.node()], from.s.clock), pins: from.s.pins, log: () => undefined }), z = o as any, put = (n: number, p: Pool) => { z.slot = Number(from.at) + n; o.pools.set(p.m.key, { pool: p, slot: z.slot }); for (const s of [...p.seats, ...(p.lp ? [{ p: p.lp }] : [])]) o.rows.set(s.p.key, { p: s.p, slot: z.slot }); };
    z.lookMs = z.now; put(0, y); o.verdict(); put(slots, then?.(slots) ?? y); const v = o.verdict(); return { code: v.code, text: v.reasons.join("; ") };
  }, line = (from: Set, y: Pool, n: number, code: number, text: RegExp) => { assert.equal(say(from, y, n - 1).code, 0, `${text} too early`); const r = say(from, y, n); assert.equal(r.code, code, `${text}: ${r.text}`); assert.match(r.text, text); };
  assert.deepEqual(say(c, c.x, 1_000), { code: 0, text: "" }); line(b, b.x, TOLD.stop, 2, /pool of .* \(\$\d+\) is past its stop, 3 win from it/);
  const a = seat(b, b.x, "a"), st = (n: number): Pool => ({ ...b.x, seats: b.x.seats.map((s) => (s.p.key === a.p.key ? { ...s, state: 2 } : s)) }); assert.equal(say(b, b.x, TOLD.stop, st).code, 0, "one was marked"); assert.equal(say(b, { ...b.x, seats: b.x.seats.filter((s) => b.who[s.p.key] === "z") }, 500).code, 0, "nobody wins from it"); assert.equal(say(b, M(b.x, { status: core.STATUS.WINDDOWN }), 500).code, 0);
  const m = c.x.m.markPrice, far = (d: bigint) => ({ ...c.x, feed: { ...c.x.feed!, target: m + d } }); line(c, far(m / 100n + 1n), TOLD.mark, 2, /the mark of .* stands 1\.0 % from its price for 100 slots/); line(c, far(-m / 100n - 1n), TOLD.mark, 2, /stands 1\.0 %/); assert.equal(say(c, far(m / 100n - 2n), 500).code, 0); assert.equal(say(c, far(m / 50n), TOLD.mark, (n) => M(far(m / 50n), { lastOracleSlot: BigInt(n) })).code, 0, "it moves");
  line(c, { ...c.x, feed: null }, TOLD.price, 1, /has positions and no price that its relay takes, for 150 slots/);
  const k = seat(c, c.x, "a"), had = k.p.capital + k.p.totalLockedMm, broke = owes(c.x, k.p.key, 100n * U), under = money(c.x, k.p.key, -had + 100n * U); line(c, broke, TOLD.broke, 2, /is broke for 60 slots and owes \$\d+/); line(c, under, TOLD.under, 2, /is under his maintenance margin for 100 slots/);
  assert.equal(say(c, under, TOLD.under, () => money(under, k.p.key, 5n * U)).code, 0, "he paid something in"); const gain = say(c, M(broke, {}), TOLD.broke).text; assert.match(gain, /owes \$(9\d|1\d\d)$|owes \$(9\d|1\d\d);/);
  line(c, { ...c.x, lp: { ...c.x.lp!, capital: 9_000n * U - c.x.lp!.totalLockedMm }, seats: c.x.seats }, TOLD.stop, 2, /a side of .* is worth more than half of its pool|is past its stop/);
});
