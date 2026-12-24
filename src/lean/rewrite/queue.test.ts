/** who comes first: the number that orders urgent work, and what a refusal costs (DESIGN: invariants 1, 2 and 4). Thousands of random queues, no program */
import test from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { SLOT, account, bench, chainOf, keyOfAccount as K, payer, pins } from "./fixtures/fixture.js";
import { Batcher } from "./batch.js";
import { Bucket, MarketBudgets } from "./budget.js";
import { keyOf, readMarket, readPortfolio, type Mkt } from "./core.js";
import { Keeper } from "./keeper.js";
import { Liquidator, walk } from "./liquidator.js";
import { atStake, check, inTime, lasts, savedBy } from "./plan.js";

const rnd = (seed: number) => { let x = (seed * 2_654_435_761) >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4_294_967_296; }; };
const M = K("market").toBase58(), U = 1_000_000n, base = readMarket(M, account("market").data), theirs = Keypair.generate().publicKey.toBase58();
/** a market at $100 where a unit of basis is a contract, and a position that lost `loss` since it was booked */
const at = (key: string, o: Partial<Mkt> = {}): Mkt => ({ ...base, key, marketId: key === M ? base.marketId : base.marketId + 1n, markPrice: 100n * U, status: 0, ...o }), scale = (() => { const l = readPortfolio(K("long"), account("long").data).legs[0]; return l; })();
interface Pos { market: string; usd: number; lock?: number; loss?: number; gain?: number }
const book = (free: number, legs: Pos[]) => {
  const markets = new Map<string, Mkt>(), a = (x: number) => BigInt(Math.round(x * 1e6)); for (const l of legs) markets.set(l.market, at(l.market));
  return { markets, p: { key: "p", capital: a(free), legs: legs.map((l, index) => ({ ...scale, index, marketId: markets.get(l.market)!.marketId, market: keyOf(l.market), side: 1, entryK: markets.get(l.market)!.kLong, rawBasis: units(markets.get(l.market)!, l.usd), posPnl: a((l.gain ?? 0) - (l.loss ?? 0)), lockedMm: a(l.lock ?? 0) })) } as any };
};
/** units worth so many dollars at the mark */
function units(m: Mkt, usd: number): bigint { return m.oiLong === 0n ? 0n : (BigInt(Math.round(usd * 1e4)) * m.rawBasisLong) / m.oiLong; }
const ours = (k: string) => k === M, dollars = (free: number, legs: Pos[]) => { const { p, markets } = book(free, legs); return Number(atStake(p, markets, ours)) / 1e6; }, near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.5, `${a} is not ${b}`);

test("what is at stake: 10 % of a position beyond its own lock and free money. Money locked for a position on a user's market covers nothing on ours", () => {
  near(dollars(520, [{ market: M, usd: 10_000, lock: 0 }]), 480); near(dollars(20, [{ market: M, usd: 10_000, lock: 500 }]), 480);
  const mixed: Pos[] = [{ market: M, usd: 10_000, lock: 0 }, { market: theirs, usd: 4_000, lock: 1_980 }]; near(dollars(520, mixed), 480); assert.ok(dollars(520, mixed) > dollars(0.1, [{ market: M, usd: 10, lock: 0.5 }]) * 100, "$10 of BTC stand behind him");
  near(dollars(520, [{ market: M, usd: 10_000 }, { market: theirs, usd: 4_000, lock: 100, loss: 300 }]), 680); assert.equal(dollars(5_000, [{ market: M, usd: 10_000 }]), 0); assert.equal(dollars(0, [{ market: theirs, usd: 1_000_000, loss: 500_000 }]), 0, "a market of a user is worth nothing in our queue");
});
type Job = { id: number; stake: bigint; lasts: number; kind: string }; const jobs = (r: () => number, n: number, kinds = ["a"]): Job[] => Array.from({ length: n }, (_, id) => ({ id, stake: BigInt(1 + Math.floor(r() ** 4 * 1e9)), lasts: Math.floor(r() * 1_200), kind: kinds[Math.floor(r() * kinds.length)] }));
/** how many wait for nobody: the last of them has as much at stake as all smaller ones together, and they are at most half of the places */
const few = (list: Job[], places: number): number => { const l = [...list].sort((a, b) => (a.stake > b.stake ? -1 : 1)); let n = 0; for (let i = 0; i < Math.min(places >> 1, l.length); i++) if (l[i].stake >= l.slice(i + 1).reduce((s, x) => s + x.stake, 0n)) n = i + 1; return n; };
/** he is in time at place `i` of the others, when each round has `room` for them */
const inRoom = (x: Job, i: number, room: number) => i < room * (Math.floor(x.lasts / 100) + 1);
test("the order, 3,000 random queues: those with more at stake than all smaller ones together come first; whoever else has somebody smaller before him is still in time; for each kind of work on its own; nobody is lost; how the list was sorted does not matter", () => {
  let some = 0; for (let seed = 1; seed <= 3_000; seed++) {
    const r = rnd(seed), places = 1 + Math.floor(r() * 7), list = jobs(r, Math.floor(r() * 60), ["a", "b"]), out = inTime(list, places), back = inTime([...list].reverse(), places); assert.equal(new Set(out).size, list.length);
    for (const kind of ["a", "b"]) { const mine = out.filter((x) => x.kind === kind), n = few(mine, places); some += n; mine.slice(0, n).forEach((x, i) => assert.ok(mine.slice(i + 1).every((y) => y.stake <= x.stake), `seed ${seed}: the ${n} largest`)); mine.slice(n).forEach((x, i, l) => assert.ok(inRoom(x, i, places - n) || l.slice(0, i).every((y) => y.stake >= x.stake), `seed ${seed}: ${x.id} at ${i}`)); assert.deepEqual(back.filter((x) => x.kind === kind).map((x) => `${x.stake} ${x.lasts}`), mine.map((x) => `${x.stake} ${x.lasts}`)); }
  } assert.ok(some > 500, `${some}`);
});
test("the order: when there are places enough for all, all are in time", () => {
  let all = 0; for (let seed = 1; seed <= 3_000; seed++) { const r = rnd(seed + 50_000), places = 1 + Math.floor(r() * 7), list = jobs(r, Math.floor(r() * 50)), out = inTime(list, places), n = few(list, places), rest = out.slice(n), room = places - n; if ([...rest].sort((a, b) => a.lasts - b.lasts).every((x, i) => inRoom(x, i, room))) { all++; rest.forEach((x, i) => assert.ok(inRoom(x, i, room), `seed ${seed}: ${x.id} at ${i}`)); } } assert.ok(all > 300, `${all}`);
});
test("the order: 1,000 accounts of $10 at the very edge do not delay a large trader, nor two or three; and none of twelve large ones keeps a small one waiting while he has time", () => {
  const dust = Array.from({ length: 1_000 }, (_, id) => ({ id, stake: 1_000_000n, lasts: 0, kind: "a" })), big = (id: number, stake = 1_800_000_000n) => ({ id, stake, lasts: 480, kind: "a" });
  for (const n of [1, 2, 3]) { const l = [...dust, ...Array.from({ length: n }, (_, i) => big(-1 - i))]; assert.ok(inTime(l, 6).slice(0, n).every((x) => x.id < 0), `${n}`); }
  assert.ok(inTime([...dust, big(-1, 900_000_000n)], 6).findIndex((x) => x.id === -1) < 30, "less than all of them together: still in time"); // (all of them are at the edge, he has four rounds)
  const bigs = Array.from({ length: 12 }, (_, id) => big(id)), small = { id: 99, stake: 400_000_000n, lasts: 50, kind: "a" }; assert.equal(inTime([...bigs, small], 6)[0].id, 99);
});
test("how long he lasts: the price goes on against him until his lock and free money are used up", () => {
  const of = (free: number, legs: Pos[]) => { const { p, markets } = book(free, legs); return lasts(p, markets, ours); }; assert.ok(Math.abs(of(0, [{ market: M, usd: 10_000, lock: 500 }]) - 500) <= 1); assert.ok(Math.abs(of(100, [{ market: M, usd: 10_000, lock: 500 }]) - 600) <= 1); assert.equal(of(0, [{ market: M, usd: 10_000, lock: 100, loss: 150 }]), 0); assert.equal(of(5_000, [{ market: M, usd: 10_000 }]), 1_199);
  assert.ok(Math.abs(of(100, [{ market: M, usd: 10_000, lock: 500 }, { market: theirs, usd: 1e6, lock: 9_000 }]) - 600) <= 1, "what he has elsewhere counts for nothing");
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
  l.refuses = async (x: any) => { const i = x.c.i, t = (times.get(i) ?? 0) + 1; times.set(i, t); log.push({ i, what: "asked", on: x.taker.key }); const no = refuse(i, t); if (no) log.push({ i, what: "refused", on: x.taker.key }); return no; }; l.hand = async (x: any) => { log.push({ i: x.c.i, what: "sent", on: x.taker.key }); };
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
    const list = Array.from({ length: 2 + Math.floor(r() * 25) }, (_, i) => one(i)), stake = (c: any) => atStake(c.p, x.r.markets, ours), order = () => (x.l.queue(x.r, true, list) as any[]), before = order(); assert.equal(before.length, list.length); before.forEach((c, i) => assert.ok(i < 6 * (Math.floor(lasts(c.p, x.r.markets, ours) / 100) + 1) || before.slice(0, i).every((y) => stake(y) >= stake(c)), `seed ${seed}: place ${i} is too late for him, and somebody smaller is before him`));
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
  const b = bench(), times = new Map<string, number>(); let slot = 100; const calls: string[][] = [];
  const chain = chainOf({ getMultipleAccountsInfoAndContext: (l: PublicKey[]) => { const ks = l.map(String), t = (times.get(ks[0]) ?? 0) + 1; times.set(ks[0], t); calls.push(ks); const out = { context: { slot: slot++ }, value: ks.map(() => ({ data: Buffer.alloc(1), owner: PublicKey.default, lamports: 1 })) }, x = fail(ks, t); if (x === "fail") throw new Error("429"); return x === "hang" ? new Promise(() => {}) : x === "late" ? new Promise((r) => setTimeout(() => r(out), 1_800)) : out; } }, b.now);
  const k = Object.assign(Object.create(Keeper.prototype), { chain, late: new Map(), stats: { parts: 0 }, o: { log: b.log } }); return { k, calls, read: (first: PublicKey[], more: PublicKey[]) => k.read(first, more) as Promise<{ read: Map<string, unknown>; slot: number }> };
}
const many = (n: number) => Array.from({ length: n }, () => Keypair.generate().publicKey);
test("one failed or late part of a read does not end the round: the first request is asked twice, the others are left out and used when they come", async () => {
  const mine = many(100), more = many(250), a = String(mine[0]), late = String(more[100]), bad = String(more[0]);
  const x = reader((k, t) => (k[0] === a ? (t === 1 ? "fail" : "ok") : k[0] === bad ? "fail" : k[0] === late ? "late" : "ok")), got = await x.read(mine, more); assert.equal(got.read.size, 150); assert.ok(mine.every((q) => got.read.has(String(q)))); assert.equal(x.calls.filter((q) => q[0] === a).length, 2); assert.deepEqual(x.calls.slice(0, 4).map((q) => q[0]), [a, bad, late, String(more[200])], "ours is asked first"); assert.equal(got.slot, 104, "the bank of the first request, not of the others");
  await new Promise((r) => setTimeout(r, 900)); assert.equal(x.k.late.size, 100, "it came after the round"); const next = await x.read(mine, []); assert.ok(next.read.has(late)); assert.equal(x.k.late.size, 0);
  const t0 = performance.now(), y = reader((k, t) => (k[0] === a && t === 1 ? "hang" : "ok")); assert.equal((await y.read(mine, [])).read.size, 100); assert.ok(performance.now() - t0 < 3_000, "a hanging first copy costs a second and a half"); await assert.rejects(reader((k) => (k[0] === a ? "fail" : "ok")).read(mine, more), /429/);
});
