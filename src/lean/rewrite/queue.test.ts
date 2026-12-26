/** who comes first: the number that orders urgent work, and what a refusal costs (DESIGN: invariants 1, 2 and 4). Thousands of random queues, no program */
import test from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { SLOT, account, bench, chainOf, keyOfAccount as K, payer, pins } from "./fixtures/fixture.js";
import { Batcher } from "./batch.js";
import { Bucket, MarketBudgets } from "./budget.js";
import { keyOf, readMarket, readPortfolio, type Mkt } from "./core.js";
import { Keeper } from "./keeper.js";
import { Liquidator, walk, split } from "./liquidator.js";
import { FAR, atStake, check, inTime, roundsLeft, savedBy } from "./plan.js";

const rnd = (seed: number) => { let x = (seed * 2_654_435_761) >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4_294_967_296; }; };
const M = K("market").toBase58(), U = 1_000_000n, base = readMarket(M, account("market").data), theirs = Keypair.generate().publicKey.toBase58();
/** a market at $100 where a unit of basis is a contract, and a position that lost `loss` since it was booked */
const at = (key: string, o: Partial<Mkt> = {}): Mkt => ({ ...base, key, marketId: key === M ? base.marketId : base.marketId + 1n, markPrice: 100n * U, status: 0, ...o }), scale = (() => { const l = readPortfolio(K("long"), account("long").data).legs[0]; return l; })();
interface Pos { market: string; usd: number; lock?: number; loss?: number; gain?: number }
const book = (free: number, legs: Pos[]) => {
  const markets = new Map<string, Mkt>(), a = (x: number) => BigInt(Math.round(x * 1e6)); for (const l of legs) markets.set(l.market, at(l.market));
  return { markets, p: { key: "p", dex: base.dex, capital: a(free), legs: legs.map((l, index) => ({ ...scale, index, marketId: markets.get(l.market)!.marketId, market: keyOf(l.market), side: 1, entryK: markets.get(l.market)!.kLong, rawBasis: units(markets.get(l.market)!, l.usd), posPnl: a((l.gain ?? 0) - (l.loss ?? 0)), lockedMm: a(l.lock ?? 0) })) } as any };
};
/** units worth so many dollars at the mark */
function units(m: Mkt, usd: number): bigint { return m.oiLong === 0n ? 0n : (BigInt(Math.round(usd * 1e4)) * m.rawBasisLong) / m.oiLong; }
const ours = (k: string) => k === M, dollars = (free: number, legs: Pos[]) => { const { p, markets } = book(free, legs); return Number(atStake(p, markets, ours)) / 1e6; }, near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.5, `${a} is not ${b}`);

test("what is at stake: 10 % of a position beyond its own lock and free money. Money locked for a position on a user's market covers nothing on ours", () => {
  near(dollars(520, [{ market: M, usd: 10_000, lock: 0 }]), 480); near(dollars(20, [{ market: M, usd: 10_000, lock: 500 }]), 480);
  const mixed: Pos[] = [{ market: M, usd: 10_000, lock: 0 }, { market: theirs, usd: 4_000, lock: 1_980 }]; near(dollars(520, mixed), 480); assert.ok(dollars(520, mixed) > dollars(0.1, [{ market: M, usd: 10, lock: 0.5 }]) * 100, "$10 of BTC stand behind him");
  near(dollars(520, [{ market: M, usd: 10_000 }, { market: theirs, usd: 4_000, lock: 100, loss: 300 }]), 680); assert.equal(dollars(5_000, [{ market: M, usd: 10_000 }]), 0); assert.equal(dollars(0, [{ market: theirs, usd: 1_000_000, loss: 500_000 }]), 0, "a market of a user is worth nothing in our queue");
});
type Job = { id: number; stake: bigint; left: number; kind: string }; const jobs = (r: () => number, n: number, kinds = ["a"], far = 12): Job[] => Array.from({ length: n }, (_, id) => ({ id, stake: BigInt(1 + Math.floor(r() ** 4 * 1e9)), left: Math.floor(r() * far), kind: kinds[Math.floor(r() * kinds.length)] }));
/** the last round in which he may be served: one is kept for a refusal */
const due = (x: Job) => Math.max(0, x.left - 1), inRoom = (x: Job, i: number, room: number) => i < room * (due(x) + 1), fits = (l: readonly Job[], room: number) => [...l].sort((a, b) => a.left - b.left).every((x, i) => inRoom(x, i, room)), sum = (l: readonly Job[]) => l.reduce((s, x) => s + x.stake, 0n);
/** how many wait for nobody: the last of them has as much at stake as all smaller ones together, and they are at most half of the places */
const few = (list: readonly Job[], places: number): number => { const l = [...list].sort((a, b) => (a.stake > b.stake ? -1 : 1)); let n = 0; for (let i = 0; i < Math.min(places >> 1, l.length); i++) if (l[i].stake >= sum(l.slice(i + 1))) n = i + 1; return n; };
test("the order, 3,000 random queues: those with more at stake than all smaller ones together come first; whoever else is not in time had only larger ones before him until it was too late; for each kind of work on its own; nobody is lost; how the list was sorted does not matter", () => {
  let some = 0; for (let seed = 1; seed <= 3_000; seed++) { const r = rnd(seed), room = 1 + Math.floor(r() * 7), at = (kind: string) => (kind === "a" ? room : 2), list = jobs(r, Math.floor(r() * 60), ["a", "b"]), out = inTime(list, at), back = inTime([...list].reverse(), at); assert.equal(new Set(out).size, list.length); assert.equal(out.length, list.length);
    for (const kind of ["a", "b"]) { const mine = out.filter((x) => x.kind === kind), n = few(mine, at(kind)), rest = mine.slice(n), left = at(kind) - n; some += n; mine.slice(0, n).forEach((x, i) => assert.ok(mine.slice(i + 1).every((y) => y.stake <= x.stake), `seed ${seed}: the ${n} largest`)); rest.forEach((x, i) => assert.ok(inRoom(x, i, left) || rest.slice(0, left * (due(x) + 1)).every((y) => y.stake >= x.stake), `seed ${seed}: ${x.id} at ${i}`)); assert.deepEqual(back.filter((x) => x.kind === kind).map((x) => `${x.stake} ${x.left}`), mine.map((x) => `${x.stake} ${x.left}`)); } }
  assert.ok(some > 500, `${some}`);
});
test("the order: when there are places enough for all, all are in time, and the places of this round that no deadline needs go to the largest", () => {
  let all = 0, early = 0; for (let seed = 1; seed <= 3_000; seed++) { const r = rnd(seed + 50_000), places = 1 + Math.floor(r() * 7), list = jobs(r, Math.floor(r() * 50)), n = few(list, places), rest = inTime(list, () => places).slice(n), room = places - n; if (!fits(rest, room)) continue; all++; rest.forEach((x, i) => assert.ok(inRoom(x, i, room), `seed ${seed}: ${x.id} at ${i}`));
    // instead of anybody of this round somebody larger who stands behind it: then not all would be in time
    const now = rest.slice(0, room), then = rest.slice(room), later = (l: Job[]) => [...l].sort((a, b) => a.left - b.left).every((x, i) => i < room * due(x)); for (const x of now) for (const y of then) if (y.stake > x.stake) { early++; assert.equal(later([...then.filter((q) => q !== y), x]), false, `seed ${seed}: ${y.id} is larger than ${x.id} and nobody would come too late`); } }
  assert.ok(all > 300 && early > 300, `${all} ${early}`);
});
test("the order: when there are not places enough for all, those who are served in time have as much at stake as the best choice of all 2^n", () => {
  let short = 0; for (let seed = 1; seed <= 1_500; seed++) {
    const r = rnd(seed + 90_000), places = 1 + Math.floor(r() * 3), list = jobs(r, 3 + Math.floor(r() * 7), ["a"], 5), n = few(list, places), rest = inTime(list, () => places).slice(n), room = places - n; let best = 0n; for (let m = 0; m < 1 << rest.length; m++) { const some = rest.filter((_, i) => m & (1 << i)), s = sum(some); if (s > best && fits(some, room)) best = s; }
    assert.equal(sum(rest.filter((x, i) => inRoom(x, i, room))), best, `seed ${seed}`); if (best < sum(rest)) short++;
  } assert.ok(short > 300, `${short}`);
});
test("the order: 1,000 accounts of $10 at the very edge do not delay a large trader, nor two or three; and none of twelve large ones who can wait keeps a small one waiting who can not", () => {
  const dust = Array.from({ length: 1_000 }, (_, id) => ({ id, stake: 1_000_000n, left: 0, kind: "a" })), big = (id: number, left: number, stake = 1_800_000_000n) => ({ id, stake, left, kind: "a" });
  for (const n of [1, 2, 3]) for (const left of [0, 5, 40]) assert.ok(inTime([...dust, ...Array.from({ length: n }, (_, i) => big(-1 - i, left))], () => 6).slice(0, n).every((x) => x.id < 0), `${n} ${left}`);
  assert.ok(inTime([...dust, big(-1, 5, 900_000_000n)], () => 6).findIndex((x) => x.id === -1) < 30, "less than all of them together: still in time"); assert.equal(inTime([...dust, big(-1, 1, 900_000_000n)], () => 6)[0].id, -1);
  const bigs = Array.from({ length: 12 }, (_, id) => big(id, 8)), small = { id: 99, stake: 400_000_000n, left: 1, kind: "a" }; assert.ok(inTime([...bigs, small], () => 6).findIndex((x) => x.id === 99) < 6);
});
test("rounds left: how often the price can go on against him as fast as now until his lock and free money are used up; the speed is that of each market", () => {
  const { p, markets } = book(100, [{ market: M, usd: 10_000, lock: 400 }]), left = (speed: number, of = p, mk = markets) => roundsLeft(of, mk, ours, (k) => (k === M ? speed : 1e6)); assert.equal(left(100), 5); assert.equal(left(101), 4); assert.equal(left(126), 3); assert.equal(left(1_000), 0); assert.equal(left(1), FAR); // $500 are 5 % of $10,000
  const both = book(100, [{ market: M, usd: 10_000, lock: 400 }, { market: theirs, usd: 50_000, lock: 1_000 }]); assert.equal(left(100, both.p, both.markets), 5, "the speed of a market of a user is nothing to ours"); const gone = book(0, [{ market: M, usd: 10_000, lock: 100, loss: 300 }]); assert.equal(left(25, gone.p, gone.markets), 0);
});
test("whatever somebody does on his own market, 10 % of his position on ours and its loss is all he can put at stake; a gift lowers it by the gift", () => {
  const r = rnd(7); for (let i = 0; i < 2_000; i++) {
    const usd = 1 + r() * 20_000, loss = r() * usd * 0.2, lock = r() * usd * 0.1, free = r() * 1_000, other = (): Pos => ({ market: theirs, usd: r() * 1e6, lock: r() * 1e4, loss: r() * 1e5, gain: r() * 1e4 }), mine: Pos = { market: M, usd, loss, lock }, x = dollars(free, [mine, other()]);
    assert.ok(x <= usd * 0.1 + loss + 0.01); const gift = r() * 50; assert.ok(x - dollars(free + gift, [mine]) <= gift + x + 0.01); const alone = dollars(free, [mine]), given = dollars(free + gift, [mine]); assert.ok(alone - given <= gift + 0.01 && given <= alone, `${alone} ${given} ${gift}`);
  }
});
test("whose gain is it? One on ours that keeps him counts, one on a user's market does not make the work ours", () => {
  const markets = new Map([[M, at(M, { lastOracleSlot: BigInt(SLOT) })]]), p = readPortfolio(K("long"), account("long").data), c = check(p, markets, BigInt(SLOT) + 1n); const v = { ...c, after: { ...p, legs: p.legs.map((l) => ({ ...l, posPnl: 5n * U })) }, gains: [M], money: 1n, mm: 4n * U } as any;
  assert.ok(savedBy(v, markets, ours) >= 5n * U); assert.equal(savedBy(v, markets, (k) => k !== M), 0n); assert.equal(savedBy({ ...v, mm: 9n * U }, markets, ours), 0n);
});

test("a queue with places: whoever is refused gives his place to the next, twelve are asked at most, and nobody is asked before somebody larger", async () => {
  const r = rnd(3); for (let i = 0; i < 2_000; i++) {
    const n = Math.floor(r() * 30), bad = new Set(Array.from({ length: n }, (_, x) => x).filter(() => r() < 0.4)), asked: number[] = []; await walk(Array.from({ length: n }, (_, x) => x), 6, 12, async (x) => { asked.push(x); if (r() < 0.5) await null; return bad.has(x); });
    assert.deepEqual(asked, asked.map((_, x) => x)); const good = asked.filter((x) => !bad.has(x)).length; assert.ok(good <= 6 && asked.length <= 12); assert.ok(asked.length === Math.min(n, 12) || good === 6, "a place was left empty while somebody waited");
  }
});

const names = Array.from({ length: 30 }, () => Keypair.generate().publicKey.toBase58());
/** the walk of the takeovers with everything below it replaced: trader i is the i-th in the queue, `want` = the portfolio his plan uses */
function stand(want: (i: number) => string, refuse: (i: number, time: number) => boolean) {
  const b = bench(), chain = chainOf({}, b.now), l = new Liquidator({ pins: pins(), chain, outbox: { recs: [], open: () => [] } as any, batch: new Batcher({ chain, payer: payer.publicKey, live: true, now: b.now, log: b.log, name: "T", max: 6 }), budgets: new MarketBudgets(b.now), payer: payer.publicKey, takers: [], userTakers: new Set(), userPurse: new Bucket(60, 60, b.now), live: true, now: b.now, log: b.log, userCap: 0n }) as any;
  const log: { i: number; what: "asked" | "refused" | "sent"; on: string }[] = [], times = new Map<number, number>(); l.pending = () => ({}); l.take = (c: any) => ({ c, taker: { key: want(c.i) } });
  l.refuses = async (x: any) => { const i = x.c.i, t = (times.get(i) ?? 0) + 1; times.set(i, t); log.push({ i, what: "asked", on: x.taker.key }); const no = refuse(i, t); if (no) log.push({ i, what: "refused", on: x.taker.key }); return no; }; l.hand = async ([x]: any[]) => { log.push({ i: x.c.i, what: "sent", on: x.taker.key }); };
  const run = async (n: number, places = 6) => { await l.takeovers({ slot: SLOT, markets: new Map(), book: { rows: new Map() }, again: async () => {} }, true, Array.from({ length: n }, (_, i) => ({ c: { i, p: { key: names[i], legs: [] }, state: "takeover" } })), places, { all: new Map(), busy: new Set(), why: new Map() }); return log; }; return { run, log, times, l };
}
test("takeovers, 3,000 random queues and refusals: nobody gets the portfolio of somebody larger who was not served or refused twice in this very round; places and requests are bounded", async () => {
  for (let seed = 1; seed <= 3_000; seed++) {
    const r = rnd(seed), n = Math.floor(r() * 25), pools = 1 + Math.floor(r() * 4), of = Array.from({ length: n }, () => `T${Math.floor(r() * pools)}`), p = r(), log = await stand((i) => of[i], () => r() < p).run(n), sent = log.filter((x) => x.what === "sent"), asked = new Set(log.map((x) => x.i));
    assert.ok(sent.length <= 6 && new Set(sent.map((x) => x.i)).size === sent.length && asked.size <= 12, `seed ${seed}`); assert.ok(log.filter((x) => x.what === "asked").length <= 60);
    log.forEach((x, at) => { if (x.what === "sent") for (let y = 0; y < x.i; y++) if (of[y] === x.on) assert.ok(log.slice(0, at).some((q) => q.i === y && q.what === "sent") || log.slice(0, at).filter((q) => q.i === y && q.what === "refused").length === 2, `seed ${seed}: ${x.i} came before ${y}`); });
  }
});
test("up to eleven larger ones who are refused every time do not keep the next one out, whatever portfolio they want; with twelve he waits (the limit that DESIGN.md names)", async () => {
  for (let k = 0; k <= 11; k++) for (const pools of [1, 3]) { const log = await stand((i) => `T${i % pools}`, (i) => i < k).run(k + 1); assert.ok(log.some((x) => x.what === "sent" && x.i === k), `${k} refused, ${pools} portfolios`); } const log = await stand(() => "T", (i) => i < 12).run(13); assert.equal(log.some((x) => x.i === 12), false);
});
test("one refusal is nothing: he is asked again in the same round and served before anybody smaller on his portfolio", async () => {
  const log = await stand(() => "T", (i, time) => i === 0 && time === 1).run(20), sent = log.filter((x) => x.what === "sent").map((x) => x.i); assert.deepEqual(sent, [0, 1, 2, 3, 4, 5]); assert.equal(log.filter((x) => x.what === "refused").length, 1);
});

test("when the gain of a trader goes out, the portfolio that was planned for his takeover is free: a smaller one who had to wait for it is planned again in the same round", async () => {
  const s = stand(() => "T", () => false), l = s.l; let first = true; l.saves = async () => true; l.take = (c: any, _r: any, _s: any, _p: any, takes: any[]) => (c.i === 1 && takes.length ? "waits for our own transaction into it" : { c, taker: { key: "T" } });
  await l.takeovers({ slot: SLOT, markets: new Map(), book: { rows: new Map() }, again: async () => {} }, true, [0, 1].map((i) => ({ c: { i, p: { key: names[i], legs: [] }, state: "takeover" }, ...(first && !(first = false) ? { save: [{}] } : {}) })), 6, { all: new Map(), busy: new Set(), why: new Map() }); assert.deepEqual(s.log.filter((x) => x.what === "sent").map((x) => x.i), [1]);
});
test("twelve refused at once are ALL read again before they are asked again: they come in two waves, so one request holds each", async () => {
  const b = bench(), l = new Liquidator({ pins: pins(), chain: chainOf({}, b.now), outbox: { recs: [], open: () => [] } as any, batch: null as any, budgets: new MarketBudgets(b.now), payer: payer.publicKey, takers: Array.from({ length: 16 }, () => Keypair.generate().publicKey), userTakers: new Set(), userPurse: new Bucket(60, 60, b.now), live: true, now: b.now, log: b.log, userCap: 0n }) as any, read: string[][] = [];
  l.pending = () => ({}); l.take = (c: any) => ({ c, taker: { key: "T" } }); l.refuses = async () => true; const legs = () => Array.from({ length: 8 }, () => ({ market: Keypair.generate().publicKey })), jobs = names.slice(0, 12).map((key) => ({ c: { p: { key, legs: legs() }, state: "takeover" } }));
  await l.takeovers({ slot: SLOT, markets: new Map(), book: { rows: new Map() }, again: async (k: PublicKey[]) => { read.push(k.map(String)); } }, true, jobs, 6, { all: new Map(), busy: new Set(), why: new Map() }); const got = new Set(read.flat()); assert.ok(read.every((x) => x.length <= 100)); for (const { c } of jobs) for (const k of [c.p.key, ...c.p.legs.map((x: any) => String(x.market))]) assert.ok(got.has(k), k);
});

/** a liquidator on one trader with places on ours and on a user's market, and a node that refuses everything */
function lone(o: { refuse?: boolean } = {}) {
  const b = bench(), no = () => { throw new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x7a"); }, sent: string[] = [], chain = chainOf({ sendRawTransaction: () => (o.refuse ? no() : (sent.push("x"), "sig")) }, b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: b.now, log: b.log, name: "T", max: 6 });
  const l = new Liquidator({ pins: pins({ official: [{ symbol: "BTC", market: K("market"), cfg: K("relay"), oracle: "relay" }] }), chain, outbox: { recs: [], open: () => [], dropped: 0 } as any, batch, budgets: new MarketBudgets(b.now), payer: payer.publicKey, takers: [], userTakers: new Set(), userPurse: new Bucket(60, 60, b.now), live: true, now: b.now, log: b.log, userCap: 0n }) as any;
  const { p, markets } = book(10, [{ market: M, usd: 100 }, { market: theirs, usd: 100 }]), q = { ...p, key: names[0] }, c = { p: q, state: "ok", losses: new Map(), risk: [], gains: [], after: q } as any, r = { markets, served: new Map(), slot: SLOT, book: { rows: new Map([[names[0], { p: q, slot: SLOT, readMs: 0 }]]), again: () => {} }, users: true } as any; return { b, l, batch, c, r, sent, chain, free: (kind: string, own: boolean) => l.can(r, { hold: new Map(), holdUser: new Map() })(names[0], kind, own) as boolean };
}
test("a refusal of work for a user's market pauses only that: the same kind of work on ours, and every other kind, goes on (the class is part of the key)", async () => {
  for (const kind of ["refresh", "cleanup", "owes", "save", "close"]) { const { l, c, r, free } = lone({ refuse: true }); await l.send(r, [l.item(c, kind, false, [l.refresh(c.p)], "T")], 1, false); assert.equal(free(kind, false), false, `${kind}: theirs waits`); for (const x of ["refresh", "cleanup", "owes", "save", "close"]) { assert.equal(free(x, true), true, `${kind} of theirs held back ${x} of ours`); assert.equal(free(x, false), x !== kind, `${kind} held back ${x}`); } }
});
test("urgent work of ours has no pause after a refusal or a miss; a refresh that nobody waits for has", async () => {
  for (const kind of ["save", "owes", "close"]) { const { l, c, r, free } = lone({ refuse: true }); for (let i = 0; i < 5; i++) { await l.send(r, [l.item(c, kind, true, [l.refresh(c.p)], "T")], 1, true); assert.equal(free(kind, true), true, `${kind} after ${i + 1} refusals`); } }
  const x = lone({ refuse: true }); await x.l.send(x.r, [x.l.item(x.c, "refresh", true, [x.l.refresh(x.c.p)], "T")], 1, true); assert.equal(x.free("refresh", true), false);
  const y = lone(), close = () => y.l.send(y.r, [y.l.item(y.c, "close", true, [y.l.refresh(y.c.p)], "T")], 1, true); await close(); assert.equal(y.batch.ready(`${names[0]}:close:0`, SLOT + 7), false); for (let i = 1; i <= 6; i++) { assert.equal(y.batch.ready(`${names[0]}:close:0`, SLOT + 8 * i), true, `miss ${i}`); y.r.slot = SLOT + 8 * i; await close(); } assert.equal(y.sent.length, 7);
});
test("whose work: decided by dollars on ours, not by a place there; and it is paid by whose it is", async () => {
  const { l, c, r, chain } = lone(), own = (o: object) => l.own(r, { ...c, ...o }) as boolean, loss = (ours: number, other: number) => new Map([[M, BigInt(ours * 1e6)], [theirs, BigInt(other * 1e6)]]);
  assert.equal(own({ state: "broke", losses: loss(0.5, 500) }), false); assert.equal(own({ state: "broke", losses: loss(1, 500) }), true); assert.equal(own({ state: "takeover", risk: [{ market: theirs }] }), false); assert.equal(own({ state: "takeover", risk: [{ market: theirs }, { market: M }] }), true);
  const only = { ...c.p, legs: c.p.legs.slice(0, 1) }; assert.equal(l.own(r, { ...c, p: only, state: "broke", losses: loss(0.1, 0) }), true, "he has nothing elsewhere");
  chain.own.take(10); const a = chain.own.level; await l.send(r, [l.item(c, "save", false, [l.refresh(c.p)], "T")], 1, false); assert.ok(chain.own.level >= a - 1, "the send is not paid from ours"); // (the blockhash is)
});

test("100 random queues: the order is the time he has and what is at stake on ours, and nothing else: not who was refused before", async () => {
  for (let seed = 1; seed <= 100; seed++) {
    const r = rnd(seed + 9_000), x = lone({ refuse: true }), one = (i: number) => { const { p } = book(r() * 300, [{ market: M, usd: 10 + r() * 20_000, lock: r() * 900, loss: 1 + r() * 400 }, { market: theirs, usd: r() * 50_000, lock: r() * 900, loss: r() * 5_000 }]); return { ...x.c, p: { ...p, key: names[i] }, after: null, state: "broke", losses: new Map([[M, 2n * U]]) }; };
    const list = Array.from({ length: 2 + Math.floor(r() * 25) }, (_, i) => one(i)), stake = (c: any) => atStake(c.p, x.r.markets, ours), order = () => (x.l.queue(x.r, true, list) as any[]), before = order(); assert.equal(before.length, list.length); const rows = list.map((c: any) => ({ id: c.p.key, stake: stake(c), left: roundsLeft(c.p, x.r.markets, ours, x.l.speed), kind: "broke" })); assert.deepEqual(before.map((c) => rows.find((q) => q.id === c.p.key)!).map((q) => `${q.stake} ${q.left}`), inTime(rows, () => 6).map((q) => `${q.stake} ${q.left}`), `seed ${seed}: something else has a part in it`);
    for (const c of before.slice(0, 3)) for (let i = 0; i < 2; i++) await x.l.send(x.r, [x.l.item(c, "close", true, [x.l.refresh(c.p)], "T")], 1, true); assert.ok(x.batch.refusals(`${before[0].p.key}:close:0`) >= 2, "refused"); assert.deepEqual(order().map((c) => c.p.key), before.map((c) => c.p.key), `seed ${seed}: a refusal moved somebody`);
  }
});
test("users' work leaves alone whoever is in the queue of ours: no takeover, no closing and no refresh is prepared for him there", async () => {
  const work = () => ({ all: new Map(), busy: new Set<string>(), why: new Map<string, string>() }); for (const front of [true, false]) { const { l, c, r } = lone(), t = { ...c, state: "takeover", risk: [{ market: theirs }] }; l.front = new Set(front ? [names[0]] : []); r.book.rows.get(names[0]).slot = SLOT; assert.equal(l.sort(r, false, [t], work()).takes.length, front ? 0 : 1); }
  let asked = 0; const { l, c, r } = lone(), t = { ...c, state: "takeover" }; l.take = () => (asked++, "no"); l.front = new Set([names[0]]); await l.takeovers(r, false, [{ c: t }], 3, work()); assert.equal(asked, 0); l.front = new Set(); await l.takeovers(r, false, [{ c: t }], 3, work()); assert.equal(asked, 1);
});

test("the transactions for gains are given out in the order of the queue, to those in trouble first: nobody smaller, and nobody who is only kept by a gain, can use up what saves somebody larger", () => {
  const plan = (list: { state: string; needs: number }[]) => { const { l, c, r } = lone(), w = { all: new Map(), busy: new Set<string>(), why: new Map<string, string>(), saves: 12 }, of = new Map<string, number>(); l.close = () => ({ ixs: [], ends: [] }); l.saveItems = (x: any) => Array.from({ length: of.get(x.p.key)! }, () => l.item(x, "save", true, [l.refresh(x.p)], "T"));
    const queue = list.map((x, i) => { of.set(names[i], x.needs); return { ...c, p: { ...c.p, key: names[i], totalLockedMm: 0n, totalMm: 0n, totalIm: 0n }, state: x.state, collects: true, risk: [{ market: M, short: 1n }], losses: new Map([[M, 5n * U]]), loss: 5n * U }; }), s = l.sort(r, true, queue, w), has = (k: string) => [...s.closes, ...s.takes].some((x: any) => x.c.p.key === k && x.save) || s.saves.some((x: any) => x[0].who === k); return { got: list.map((_, i) => has(names[i])), left: w.saves }; };
  assert.deepEqual(plan([{ state: "broke", needs: 2 }, { state: "takeover", needs: 11 }]), { got: [true, false], left: 10 }); assert.deepEqual(plan([{ state: "held", needs: 11 }, { state: "broke", needs: 2 }, { state: "takeover", needs: 3 }]), { got: [true, true, true], left: 7 }); assert.deepEqual(plan([{ state: "takeover", needs: 13 }, { state: "broke", needs: 1 }]).got, [false, true]);
});

test("a price of ours goes out with the fee of an urgent transaction, may share one, and is sent again after 8 slots; one of a user's market after 25, without the fee", async () => {
  for (const quick of [true, false]) { const x = lone(), raw: Buffer[] = [], chain = chainOf({ sendRawTransaction: (b: Buffer) => { raw.push(b); return "sig"; } }, x.b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: x.b.now, log: x.b.log, name: "C", max: 12 }), item = (key: string) => ({ key, group: "positions", ixs: [x.l.refresh(x.c.p)], text: key, maxPauseMs: 15_000, ...(quick ? { quick } : {}) });
    await batch.send([item("a"), item("b")], SLOT); assert.equal(raw.length, 1); const fees = Transaction.from(raw[0]).instructions.filter((i) => i.programId.equals(ComputeBudgetProgram.programId)); assert.equal(fees.length, quick ? 2 : 1); assert.equal(batch.ready("a", SLOT + 7), false); assert.equal(batch.ready("a", SLOT + 8), quick); assert.equal(batch.ready("b", SLOT + 25), true); }
});

/** the read of a round, alone: `fail` says what a request with these keys does */
function reader(fail: (keys: string[], time: number) => "ok" | "fail" | "hang" | "late") {
  let free = () => {}; const later = new Promise<void>((r) => { free = r; });
  const b = bench(), times = new Map<string, number>(); let slot = 100; const calls: string[][] = [];
  const chain = chainOf({ getMultipleAccountsInfoAndContext: (l: PublicKey[]) => { const ks = l.map(String), t = (times.get(ks[0]) ?? 0) + 1; times.set(ks[0], t); calls.push(ks); const out = { context: { slot: slot++ }, value: ks.map(() => ({ data: Buffer.alloc(1), owner: PublicKey.default, lamports: 1 })) }, x = fail(ks, t); if (x === "fail") throw new Error("429"); return x === "hang" ? new Promise(() => {}) : x === "late" ? later.then(() => out) : out; } }, b.now);
  const k = Object.assign(Object.create(Keeper.prototype), { chain, late: new Map(), stats: { parts: 0 }, o: { log: b.log } }); return { k, calls, free: () => free(), read: (first: PublicKey[], more: PublicKey[]) => k.read(first, more) as Promise<{ read: Map<string, unknown>; slot: number }> };
}
const many = (n: number) => Array.from({ length: n }, () => Keypair.generate().publicKey);
test("one failed or late part of a read does not end the round: the first request is asked twice, the others are left out and used when they come", async () => {
  const mine = many(100), more = many(250), a = String(mine[0]), late = String(more[100]), bad = String(more[0]);
  const x = reader((k, t) => (k[0] === a ? (t === 1 ? "fail" : "ok") : k[0] === bad ? "fail" : k[0] === late ? "late" : "ok")), got = await x.read(mine, more); assert.equal(got.read.size, 150); assert.ok(mine.every((q) => got.read.has(String(q)))); assert.equal(x.calls.filter((q) => q[0] === a).length, 2); assert.deepEqual(x.calls.slice(0, 4).map((q) => q[0]), [a, bad, late, String(more[200])], "ours is asked first"); assert.equal(got.slot, 104, "the bank of the first request, not of the others");
  x.free(); await new Promise((r) => setTimeout(r, 20)); assert.equal(x.k.late.size, 100, "it came after the round"); const next = await x.read(mine, []); assert.ok(next.read.has(late)); assert.equal(x.k.late.size, 0);
  const t0 = performance.now(), y = reader((k, t) => (k[0] === a && t === 1 ? "hang" : "ok")); assert.equal((await y.read(mine, [])).read.size, 100); assert.ok(performance.now() - t0 < 3_000, "a hanging first copy costs a second and a half"); await assert.rejects(reader((k) => (k[0] === a ? "fail" : "ok")).read(mine, more), /429/);
});

test("a read from before the newest forgotten takeover of ours decides nothing: it would show less than we know", async () => {
  for (const [dropped, n] of [[SLOT + 1, 0], [SLOT, 1]] as const) { const { l, r } = lone(); l.o.outbox.dropped = dropped; let lanes = 0; l.lane = async () => { lanes++; }; r.book.on = () => []; await l.act(r); assert.equal(lanes, n); }
});
test("an answer about a market from an older bank than the one we have is not used", () => {
  const b = bench(), k = Object.assign(Object.create(Keeper.prototype), { now: b.now, o: { cfg: { pins: pins() } }, gone: new Map(), markets: new Map(), slots: new Map() }), data = account("market").data, a = (slot: number, price: bigint) => { const d = Buffer.from(data), at = data.indexOf((() => { const x = Buffer.alloc(8); x.writeBigUInt64LE(base.markPrice); return x; })()); d.writeBigUInt64LE(price, at); return new Map([[M, { ...account("market"), data: d, slot }]]); };
  for (const [slot, price, want] of [[100, 5n, 5n], [99, 6n, 5n], [101, 7n, 7n]] as const) { k.put(a(slot, price), [M]); assert.equal(k.markets.get(M).markPrice, want); }
});
/** traders on ours who are to be taken over, `n` of them, into one portfolio with much money, by hand: what is asked and sent */
function crowd(n: number, o: { bad?: string[]; level?: number } = {}) {
  const x = lone(), taker = Keypair.generate().publicKey.toBase58(), asked: string[][] = [], sent: { victims: string[]; ixs: number; parts: unknown[] }[] = [], keysOf = (ixs: any[]) => [...new Set(ixs.flatMap((i) => i.keys.map((q: any) => q.pubkey.toBase58())))].filter((q) => names.includes(q)) as string[];
  const ix = (who: string) => new PublicKey(who), make = (k: string): any => ({ v: { official: true, name: "BTC" }, c: { p: { key: k } }, r: { market: M, leg: { side: 1 } }, taker: { key: taker }, newLeg: false, text: k, plan: { units: 1n, fee: 1n, ask: 1n }, ixs: ["a", "t", "z"].map((q) => ({ programId: PublicKey.default, keys: [{ pubkey: q === "t" ? new PublicKey(taker) : ix(k), isSigner: false, isWritable: true }], data: Buffer.from(q) })) });
  x.l.take = (c: any) => make(c.p.key); x.l.pending = () => ({ hold: new Map(), holdUser: new Map() }); x.l.o.chain = { own: { level: o.level ?? 0 }, slot: SLOT, simulate: async (ixs: any[]) => { asked.push(keysOf(ixs)); const at = ixs.findIndex((i) => i.data.toString() === "z" && o.bad?.includes(i.keys[0].pubkey.toBase58())); return at < 0 ? { ok: true, sig: "", logs: [] } : { ok: false, refused: true, index: at, code: 116, why: "healthy", logs: [] }; } };
  x.l.o.outbox = { recs: [], open: () => [], send: async (ixs: any[], list: any[]) => { sent.push({ victims: list.map((q) => q.victim), ixs: ixs.length, parts: list.map((q) => q.part) }); return true; } };
  const jobs = names.slice(0, n).map((key) => ({ c: { p: { key, legs: [] } } })), work = () => ({ all: new Map(), busy: new Set<string>(), why: new Map<string, string>() }); return { ...x, asked, sent, jobs, work, places: (slow = false) => x.l.places(true, slow, n) };
}
test("takeovers behind the first six share transactions: seven in one, the refreshes of our portfolio only once, two requests for each", async () => {
  const x = crowd(16), w = x.work(); await x.l.packs(x.r, true, x.jobs, 3, w); assert.deepEqual(x.sent.map((q) => q.victims.length), [7, 7, 2]); assert.equal(x.asked.length, 3); assert.equal(x.sent[0].ixs, 3 + 6 * 2); assert.deepEqual(x.sent[0].parts.slice(0, 3), [[0, 3], [3, 5], [5, 7]]); assert.equal(w.busy.size, 16); assert.equal(new Set(x.sent.flatMap((q) => q.victims)).size, 16); assert.deepEqual(x.sent[0].victims, names.slice(0, 7), "in the order of the queue");
  const y = crowd(16), v = y.work(); v.busy.add(names[3]); await y.l.packs(y.r, true, y.jobs, 1, v); assert.equal(y.sent.length, 1); assert.ok(!y.sent[0].victims.includes(names[3]), "whoever had a place of his own is not in it");
});
test("one who is refused in a shared transaction is left out, the others are sent at once; for a minute he shares only with others who were refused, and neither group takes everything", async () => {
  const x = crowd(7, { bad: [names[2], names[5]] }); await x.l.packs(x.r, true, x.jobs, 1, x.work()); assert.deepEqual(x.sent.map((q) => q.victims), [[0, 1, 3, 4, 6].map((i) => names[i])]); assert.equal(x.asked.length, 3); x.sent.length = x.asked.length = 0;
  await x.l.packs(x.r, true, x.jobs, 1, x.work()); const at = (l: { victims: string[] }[]) => l.map((q) => q.victims.map((k) => names.indexOf(k))); assert.deepEqual(x.asked.map((q) => q.map((k) => names.indexOf(k))), [[2, 5], [5]], "one transaction in a round: they have every other one"); assert.equal(x.sent.length, 0); await x.l.packs(x.r, true, x.jobs, 1, x.work()); assert.deepEqual(at(x.sent), [[0, 1, 3, 4, 6]]); x.b.ms += 60_001; x.asked.length = 0; await x.l.packs(x.r, true, x.jobs, 1, x.work()); assert.equal(x.asked[0].length, 7, "after a minute they may again");
  // twenty in the queue, the refused one is the last of all: with two transactions one is his; with nine refused ones before them the others have theirs
  const y = crowd(20); y.l.apart.set(names[19], 1e15); await y.l.packs(y.r, true, y.jobs, 3, y.work()); assert.deepEqual(at(y.sent), [[0, 1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12, 13], [19]]); for (const [n, want] of [[9, [[0, 1, 2, 3, 4, 5, 6], [9, 10, 11, 12, 13, 14, 15]]], [15, [[0, 1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12, 13]]]] as const) { const z = crowd(20); for (let i = 0; i < n; i++) z.l.apart.set(names[i], 1e15); await z.l.packs(z.r, true, z.jobs, 2, z.work()); assert.deepEqual(at(z.sent), want, "(fifteen: the others would have had no place in this round anyway)"); }
});
test("how many shared transactions there are follows the request budget as it is now; after a slow round there is one", () => {
  for (const [level, packs] of [[-60, 2], [0, 2], [20, 5], [600, 10]] as const) assert.deepEqual(crowd(1, { level }).places(), { alone: 6, packs }); assert.deepEqual(crowd(1, { level: 600 }).places(true), { alone: 2, packs: 1 });
  const { l } = lone(); assert.deepEqual(l.places(false, false, 3), { alone: 6, packs: 0 }); assert.deepEqual(l.places(false, false, 7), { alone: 2, packs: 4 });
});
test("how fast a price moves in a round: the fastest of the last ones, and it calms down; a first price is no move", () => {
  const { l, r } = lone(), m = r.markets.get(M), at = (price: bigint) => { r.markets.set(M, { ...m, markPrice: price }); l.watch(r.markets); return Math.round(l.speed(M)); }; assert.equal(at(0n), 25); assert.equal(at(100n * U), 25); assert.equal(at(99n * U), 100); assert.equal(at(99n * U), 80); assert.equal(at(101n * U), 202); for (let i = 0; i < 12; i++) at(101n * U); assert.equal(at(101n * U), 25);
});
test("after an error on chain more of our money is left out in the next plan for him; not for somebody who only shared the transaction with him", () => {
  const { l, r } = lone(), { p, markets } = book(300, [{ market: M, usd: 10_000 }]), slot = markets.get(M)!.lastOracleSlot, taker = { ...book(400, []).p, key: names[1], totalLockedMm: 0n, totalMm: 0n, totalIm: 0n }, him = { ...p, key: names[0], totalLockedMm: 0n, totalMm: 0n, totalIm: 0n }, c = check(him, markets, slot); assert.equal(c.state, "takeover");
  r.markets = markets; r.feeds = new Map(); r.served = new Map([[M, { official: true, halted: false, name: "BTC", key: M }]]); l.o.takers = [new PublicKey(names[1])]; const plan = (recs: object[]) => { l.o.outbox = { recs, open: () => [] }; const x = l.take(c, r, slot, { takers: new Map([[names[1], taker]]), shut: new Map(), coming: new Set() }, [], true, false); assert.notEqual(typeof x, "string", x); return Number(x.plan.contracts); };
  const err = (n: number) => `{"InstructionError":[${n},{"Custom":107}]}`, full = plan([]), less = plan([{ victim: names[0], err: err(2) }]); assert.ok(less < full * 0.95, `${less} against ${full}`); assert.equal(plan([{ victim: names[2], err: err(2) }]), full); assert.equal(plan([{ victim: names[0], err: null }]), full);
  assert.equal(plan([{ victim: names[0], err: err(2), part: [2, 4] }]), full, "another one of that transaction"); assert.equal(plan([{ victim: names[0], err: err(3), part: [2, 4] }]), less);
});
test("a crowded node: all takeovers of a round share transactions, as many as the requests that are left pay for; the first of all goes alone when he has a gain to try first", () => {
  const x = crowd(20), at = (left: number, own = true, first?: object) => { x.l.o.chain.left = left; return x.l.places(own, false, 20, first); }, job = { c: { p: { key: names[0] } } }; for (const [left, packs] of [[1, 1], [4, 1], [5, 2], [9, 4], [20, 9], [40, 10]] as const) assert.deepEqual(at(left, true, job), { alone: 0, packs });
  assert.deepEqual(at(5, true, { ...job, save: [] }), { alone: 1, packs: 1 }); assert.deepEqual(at(3, true, { ...job, save: [] }), { alone: 1, packs: 0 });
  assert.deepEqual(at(1, false, job), { alone: 0, packs: 0 }, "users' markets only from what ours left"); assert.deepEqual(at(2, false, job), { alone: 0, packs: 1 });
});
test("a crowded node, takeovers and closings: one shared transaction of each, then what has more at stake for a request (a takeover costs two)", () => {
  const l = (n: number, x: bigint) => Array<bigint>(n).fill(x); for (const [left, t, c, want] of [[8, l(70, 1n), l(70, 1n), { takes: 1, closes: 6 }], [8, l(70, 3n), l(70, 1n), { takes: 3, closes: 2 }], [0, l(9, 1n), l(9, 1n), { takes: 1, closes: 1 }], [20, l(9, 1n), l(9, 1n), { takes: 2, closes: 2 }], [5, l(9, 1n), [], { takes: 2, closes: 0 }], [9, l(70, 5n), l(3, 1n), { takes: 4, closes: 1 }]] as const) assert.deepEqual(split(left, t, c), want);
});
test("a round without a place (a crowded node, and ours used what there was) still has an order, that of one place", () => { const list = jobs(rnd(7), 30); assert.deepEqual(inTime(list, () => 0), inTime(list, () => 1)); });
test("closings share transactions too: the first six go alone, with a crowded node none does; whoever has a gain to try first always does", async () => {
  for (const [left, save, want] of [[Infinity, false, [[14, 2], ...Array(6).fill([1, 1])]], [9, false, [[20, 6]]], [4, false, [[20, 4]]], [9, true, [[19, 6], [1, 1]]]] as const) {
    const x = lone(), calls: number[][] = []; Object.defineProperty(x.l.o.chain, "left", { value: left }); Object.defineProperty(x.l.o.chain.own, "level", { value: 0 }); const closes = Array.from({ length: 20 }, (_, i) => ({ c: x.c, item: { key: `c${i}`, group: "close", ixs: [], text: "" }, ...(save && i === 3 ? { save: [] } : {}) }));
    Object.assign(x.l, { queue: () => [], sort: () => ({ closes, saves: [], takes: [] }), note: () => {}, rest: () => [], saves: async () => false, send: async (_: unknown, list: any[], most: number) => { if (!list.length) return false; calls.push([list.length, most]); assert.equal(list.every((i) => i.packs === true), list.length > 1); return false; } }); await x.l.lane(x.r, true, { all: new Map(), busy: new Set(), why: new Map(), saves: 0, going: new Set() }); assert.deepEqual(calls, want);
  }
});
