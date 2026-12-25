/** whose work it is, what is at stake, how much time is left (plan.ts, liquidator.ts), and what a failed part of a read does to a round. No program */
import test from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { SLOT, account, bench, chainOf, keyOfAccount as K, payer, pins } from "./fixtures/fixture.js";
import { Batcher } from "./batch.js";
import { Bucket, MarketBudgets } from "./budget.js";
import { keyOf, readMarket, readPortfolio, type Mkt } from "./core.js";
import { Keeper } from "./keeper.js";
import { Liquidator } from "./liquidator.js";
import { FAR, atStake, check, savedBy, slotsLeft, weightOf } from "./plan.js";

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
const names = Array.from({ length: 4 }, () => Keypair.generate().publicKey.toBase58());
/** a liquidator on one trader with places on ours and on a user's market; `refuse`: a node that refuses everything */
function lone(o: { refuse?: boolean } = {}) {
  const b = bench(), no = () => { throw new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x7a"); }, chain = chainOf({ sendRawTransaction: () => (o.refuse ? no() : "sig") }, b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: b.now, log: b.log, name: "T", max: 6 });
  const l = new Liquidator({ pins: pins({ official: [{ symbol: "BTC", market: K("market"), cfg: K("relay"), oracle: "relay" }] }), chain, batch, budgets: new MarketBudgets(b.now), payer: payer.publicKey, takers: [], userTakers: new Set(), userPurse: new Bucket(60, 60, b.now), live: true, now: b.now, log: b.log, userCap: 0n }) as any;
  const { p, markets } = book(10, [{ market: M, usd: 100 }, { market: theirs, usd: 100 }]), q = { ...p, key: names[0] }, c = { p: q, state: "ok", losses: new Map(), risk: [], gains: [], after: q } as any, r = { markets, served: new Map(), slot: SLOT, book: { rows: new Map([[names[0], { p: q, slot: SLOT, readMs: 0 }]]), again: () => {} }, users: true } as any; return { b, l, batch, c, r, chain };
}
test("a refusal of work for a user's market pauses only that: the same kind of work on ours, and every other kind, goes on (the class is part of the key)", async () => {
  for (const kind of ["refresh", "cleanup"]) { const { l, c, r, batch } = lone({ refuse: true }), t = l.tidy; await t.send(r, [t.item(c, kind, false, [t.refresh(c.p)], "T")], 1, false); for (const [i, x] of ["refresh", "cleanup"].entries()) for (const own of [0, 1]) assert.equal(batch.ready(`${names[0]}:${x}:${own}`, SLOT), !(x === kind && own === 1), `${kind} of theirs and ${x} ${own} ${i}`); }
});
test("whose work: decided by dollars on ours, not by a place there", () => {
  const { l, c, r } = lone(), own = (o: object) => l.own(r, { ...c, ...o }) as boolean, loss = (ours: number, other: number) => new Map([[M, BigInt(ours * 1e6)], [theirs, BigInt(other * 1e6)]]);
  assert.equal(own({ state: "broke", losses: loss(0.5, 500) }), false); assert.equal(own({ state: "broke", losses: loss(1, 500) }), true); assert.equal(own({ state: "takeover", risk: [{ market: theirs }] }), false); assert.equal(own({ state: "takeover", risk: [{ market: theirs }, { market: M }] }), true);
  const only = { ...c.p, legs: c.p.legs.slice(0, 1) }; assert.equal(l.own(r, { ...c, p: only, state: "broke", losses: loss(0.1, 0) }), true, "he has nothing elsewhere");
});
test("the time he has: how far the price can go against him at its speed limit until his lock and free money are used up; his position on a user's market takes from his free money, never from his lock on ours", () => {
  const left = (free: number, legs: Pos[]) => { const { p, markets } = book(free, legs); return slotsLeft(p, markets, ours); }, bps = Number(base.maxMoveBps) / 2, want = (usd: number, has: number) => Math.min(FAR, Math.floor((has / usd) * 10_000 / bps));
  for (const [free, lock] of [[0, 500], [200, 300], [500, 0]]) assert.ok(Math.abs(left(free, [{ market: M, usd: 10_000, lock }]) - want(10_000, free + lock)) <= 2, `${free} ${lock}: ${left(free, [{ market: M, usd: 10_000, lock }])}`);
  assert.equal(left(0, [{ market: M, usd: 10_000, lock: 100, loss: 200 }]), 0); assert.equal(left(1e6, [{ market: M, usd: 10_000 }]), FAR); const mixed = left(500, [{ market: M, usd: 10_000 }, { market: theirs, usd: 10_000 }]), alone = left(500, [{ market: M, usd: 10_000 }]); assert.ok(mixed <= alone / 2 + 2 && mixed >= alone / 2 - 2, `${mixed} ${alone}`);
});
test("a loss that only a gain nobody has booked pays: the gain is booked before the price takes it away again; not for somebody whose own money pays, nor when the market would not pay him", () => {
  const of = (free: number, loss: number, gain: number, cash = 1e6) => { const { p, markets } = book(free, [{ market: M, usd: 100, lock: 5 }, { market: theirs, usd: 2_000, lock: 100 }]); const legs = p.legs.map((l: any, i: number) => ({ ...l, cachedMm: BigInt([5, 100][i]) * U, lockedMm: BigInt([5, 100][i]) * U }));
    const ms = new Map([...markets].map(([k, m], i) => { const by = (BigInt(Math.round([-loss, gain][i] * 1e6)) * 10n ** 10n) / legs[i].rawBasis /* (a contract is 10^6 units, and K counts in 1/10^4) */; return [k, { ...m, kLong: m.kLong + by, realizedPool: BigInt(cash) * U, insurance: 0n, totalPosPnl: 0n, lastOracleSlot: BigInt(SLOT) }]; })); return check({ ...p, legs, totalLockedMm: 105n * U, totalMm: 105n * U, totalIm: 210n * U }, ms, BigInt(SLOT) + 1n); };
  const near = of(1, 8, 20), far = of(1, 8, 300), own = of(30, 8, 20), none = of(1, 2, 0), unpaid = of(1, 5.5, 20, 0); assert.deepEqual([near.state, near.collects], ["ok", true], "$8 of loss, $6 of his own: he lives on the gain"); assert.ok(near.melts > 5 && near.melts < 40, `${near.melts}`);
  assert.deepEqual([far.state, far.collects], ["ok", false], "a gain that lasts is left alone"); assert.deepEqual([own.state, own.collects], ["ok", false], "his own money pays"); assert.equal(none.melts, FAR); assert.deepEqual([unpaid.state, unpaid.collects], ["takeover", false], "his own refresh would not pay him: he is served like anybody else");
});
test("what is lost without him: today's debt is lost anyway and does not count; gains do not hide it", () => {
  const w = (free: number, legs: Pos[]) => { const { p, markets } = book(free, legs); return Number(weightOf(p, markets, ours)) / 1e6; }; near(w(0, [{ market: M, usd: 10_000, loss: 700 }]), 1_000); near(w(0, [{ market: M, usd: 10_000, lock: 400 }]), 600); assert.equal(w(2_000, [{ market: M, usd: 10_000 }]), 0); assert.equal(w(0, [{ market: theirs, usd: 1e6 }]), 0);
});
test("a price of ours goes out with the fee of an urgent transaction, may share one, and is sent again after 8 slots; one of a user's market after 25, without the fee", async () => {
  for (const quick of [true, false]) { const x = lone(), raw: Buffer[] = [], chain = chainOf({ sendRawTransaction: (b: Buffer) => { raw.push(b); return "sig"; } }, x.b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: x.b.now, log: x.b.log, name: "C", max: 12 }), item = (key: string) => ({ key, group: "positions", ixs: [x.l.tidy.refresh(x.c.p)], text: key, maxPauseMs: 15_000, ...(quick ? { quick } : {}) });
    await batch.send([item("a"), item("b")], SLOT); assert.equal(raw.length, 1); const fees = Transaction.from(raw[0]).instructions.filter((i) => i.programId.equals(ComputeBudgetProgram.programId)); assert.equal(fees.length, quick ? 2 : 1); assert.equal(batch.ready("a", SLOT + 7), false); assert.equal(batch.ready("a", SLOT + 8), quick); assert.equal(batch.ready("b", SLOT + 25), true); }
});
test("a price of ours that is lost again and again goes again after 8 slots every time, or the mark would stand still; one of a user's market waits longer and longer", async () => {
  for (const quick of [true, false]) { const x = lone(), chain = chainOf({ sendRawTransaction: () => "sig", simulateTransaction: () => ({ context: { slot: 1 }, value: { err: null, logs: [] } }) }, x.b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: x.b.now, log: x.b.log, name: "C", max: 12 }), item = { key: "a", group: "positions", ixs: [x.l.tidy.refresh(x.c.p)], text: "a", maxPauseMs: 15_000, ...(quick ? { quick } : {}) }, step = quick ? 8 : 25; let slot = SLOT, times = 0;
    for (; times < 6 && batch.ready("a", slot); times++) { await batch.send([item], slot); assert.equal(batch.ready("a", slot + step - 1), false); slot += step; x.b.ms += step * 400; chain.see(slot); } assert.equal(times, quick ? 6 : 2); }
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

test("an answer about a market from an older bank than the one we have is not used", () => {
  const b = bench(), k = Object.assign(Object.create(Keeper.prototype), { now: b.now, o: { cfg: { pins: pins() } }, gone: new Map(), markets: new Map(), slots: new Map() }), data = account("market").data, a = (slot: number, price: bigint) => { const d = Buffer.from(data), at = data.indexOf((() => { const x = Buffer.alloc(8); x.writeBigUInt64LE(base.markPrice); return x; })()); d.writeBigUInt64LE(price, at); return new Map([[M, { ...account("market"), data: d, slot }]]); };
  for (const [slot, price, want] of [[100, 5n, 5n], [99, 6n, 5n], [101, 7n, 7n]] as const) { k.put(a(slot, price), [M]); assert.equal(k.markets.get(M).markPrice, want); }
});
