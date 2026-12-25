/** which portfolio of ours takes which position (liquidator.ts: open, share, takers, positions). Every rule alone, no program: e2e/outsiders.test.ts shows what they are for */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { SLOT, account, bench, chainOf, keyOfAccount as K, payer, pins } from "./fixtures/fixture.js";
import { Batcher } from "./batch.js";
import { Bucket, MarketBudgets } from "./budget.js";
import { keyOf, readMarket, readPortfolio, type Mkt } from "./core.js";
import { Liquidator, Loads } from "./liquidator.js";
import { TakeBatch } from "./pack.js";

const U = 1_000_000n, LONG = 1, SHORT = 2, fresh = () => Keypair.generate().publicKey, base = readMarket(K("market").toBase58(), account("market").data), leg0 = readPortfolio(K("long"), account("long").data).legs[0];
/** three markets of ours, one of a user; the portfolios A, B, C for ours and D, E for users' markets */
const BTC = K("market").toBase58(), ETH = fresh().toBase58(), SOL = fresh().toBase58(), THEIRS = fresh().toBase58(), [A, B, C, D, E] = Array.from({ length: 5 }, () => fresh().toBase58()), HIM = fresh().toBase58();
type Side = 1 | 2; type Has = Record<string, Side>;
const markets = new Map<string, Mkt>([BTC, ETH, SOL, THEIRS].map((key, i) => [key, { ...base, key, marketId: base.marketId + BigInt(i), markPrice: 100n * U, status: 0, lastOracleSlot: BigInt(SLOT) }]));
const pfl = (key: string, has: Has) => ({ key, owner: payer.publicKey, dex: base.dex, capital: 1_000n * U, totalLockedMm: 0n, totalMm: 0n, totalIm: 0n, legs: Object.entries(has).map(([m, side], index) => ({ ...leg0, index, market: keyOf(m), marketId: markets.get(m)!.marketId, side })) }) as any;
/** the liquidator with these portfolios in the book; `poor`: those with no money; `flying`: what is on its way into them */
function setup(o: { book: Record<string, Has>; poor?: string[]; flying?: { into: string; market: string; side: Side; opens?: boolean }[] }) {
  const b = bench(), chain = chainOf({}, b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: b.now, log: b.log, name: "T", max: 6 }), ours = [BTC, ETH, SOL].map((m, i) => ({ symbol: ["BTC", "ETH", "SOL"][i], market: keyOf(m), cfg: fresh(), oracle: "relay" as const }));
  const q = new Liquidator({ pins: pins({ official: ours }), chain, batch, budgets: new MarketBudgets(b.now), payer: payer.publicKey, takers: Object.keys(o.book).map(keyOf), userTakers: new Set([D, E]), userPurse: new Bucket(60, 60, b.now), live: true, now: b.now, log: b.log, userCap: 1_000n * U } as any) as any;
  q.money = (_: unknown, p: { key: string }) => (o.poor?.includes(p.key) ? 0n : 1_000n * U); // (what it really has is worked out by plan.ts; PAPER_* in e2e/lost.test.ts)
  for (const f of o.flying ?? []) q.flights.list.push({ taker: f.into, own: true, state: "sent", landed: null, slot: SLOT, uses: 0n, opens: f.opens ?? true, members: [{ who: fresh().toBase58(), brings: [{ victim: "x", taker: f.into, market: f.market, side: f.side, units: 1n, fee: 0n, most: null, newLeg: true, had: 0n }] }] });
  const served = new Map([BTC, ETH, SOL, THEIRS].map((m) => [m, { name: m.slice(0, 4), official: m !== THEIRS, halted: false }])), r = { markets, served, feeds: new Map(), slot: SLOT, users: true, book: { rows: new Map(Object.entries(o.book).map(([k, has]) => [k, { p: pfl(k, has), slot: SLOT, readMs: 0 }])) } } as any;
  return { q, r };
}
/** a trader in trouble with these positions, $100 each; `short`: the part of the margin that is missing */
const him = (has: Has, o: { usd?: Record<string, number>; short?: Record<string, number>; mm?: Record<string, number> } = {}) => { const p = pfl(HIM, has); return { p, state: "takeover", risk: Object.keys(has).map((market, i) => ({ market, leg: p.legs[i], lock: 0n, mm: BigInt(o.mm?.[market] ?? 5) * U, short: BigInt(Math.round((o.short?.[market] ?? 1) * 1e6)), notional: BigInt(o.usd?.[market] ?? 100) * U, stale: false })) } as any; };
const wants = (has: Has) => Object.keys(has).map((market) => ({ market })), names = (l: { key: string }[]) => l.map((p) => ({ [A]: "A", [B]: "B", [C]: "C", [D]: "D", [E]: "E" })[p.key]).sort().join("");
const gets = (s: ReturnType<typeof setup>, own: boolean, who: string, has: Has, places: Record<string, string> = {}) => s.q.share(s.r, own, s.r.book.rows.get(who).p, him(has), wants(has), new Map(Object.entries(places))).length === Object.keys(has).length;
const list = (s: ReturnType<typeof setup>, own: boolean, has: Has, opening: string[] = []) => s.q.takers(s.r, own, him(has), wants(has), new Set(opening), 0, new Map()) as { list: { key: string }[]; no: string; busy: boolean };

test("the last portfolio that can still take the other side of a market of ours is kept for it: what the others hold counts, what is on its way to them, and what is planned in this round", () => {
  const it: Has = { [BTC]: LONG }, busy: Has = { [ETH]: LONG }; // (B is not empty: another rule keeps the last empty one)
  assert.equal(gets(setup({ book: { [A]: {}, [B]: busy } }), true, B, it), true, "A can take the shorts"); assert.equal(gets(setup({ book: { [A]: it, [B]: busy } }), true, B, it), false, "A holds the longs"); assert.equal(gets(setup({ book: { [A]: it, [B]: busy } }), true, A, it), true);
  assert.equal(gets(setup({ book: { [A]: {}, [B]: busy }, flying: [{ into: A, market: BTC, side: LONG }] }), true, B, it), false, "longs are on their way to A"); assert.equal(gets(setup({ book: { [A]: {}, [B]: busy }, flying: [{ into: A, market: ETH, side: LONG }] }), true, B, it), true, "something else is on its way to A");
  assert.equal(gets(setup({ book: { [A]: {}, [B]: busy } }), true, B, it, { [`${BTC}:${LONG}:${A}`]: A }), false, "planned a moment ago"); assert.equal(gets(setup({ book: { [A]: it, [B]: busy, [C]: busy } }), true, B, it), true, "C is left for the shorts");
  assert.equal(gets(setup({ book: { [A]: it, [B]: busy }, poor: [A] }), true, B, it), true, "A has no money: a place kept for nobody helps nobody");
});
test("the last empty portfolio stays empty while another one can take him", () => {
  const it: Has = { [BTC]: LONG }; assert.equal(gets(setup({ book: { [A]: { [ETH]: LONG }, [B]: {} } }), true, B, it), false); assert.equal(gets(setup({ book: { [A]: { [ETH]: LONG }, [B]: {}, [C]: {} } }), true, B, it), true); assert.equal(gets(setup({ book: { [A]: { [BTC]: SHORT }, [B]: {} } }), true, B, it), true);
});
test("a user's market gets a second place only when the portfolio that holds that side has no money; one on its way or planned counts, too", () => {
  const it: Has = { [THEIRS]: LONG }; assert.equal(gets(setup({ book: { [D]: it, [E]: {} } }), false, E, it), false); assert.equal(gets(setup({ book: { [D]: it, [E]: {} }, poor: [D] }), false, E, it), true); assert.equal(gets(setup({ book: { [D]: {}, [E]: {} } }), false, E, it), true);
  assert.equal(gets(setup({ book: { [D]: {}, [E]: {} }, flying: [{ into: D, market: THEIRS, side: LONG }] }), false, E, it), false); assert.equal(gets(setup({ book: { [D]: {}, [E]: {} } }), false, E, it, { [`${THEIRS}:${LONG}`]: D }), false);
});
test("a portfolio that holds the other side of one of his positions still takes the others", () => {
  assert.equal(names(list(setup({ book: { [A]: { [BTC]: SHORT } } }), true, { [BTC]: LONG, [ETH]: LONG }).list), "A"); assert.equal(names(list(setup({ book: { [A]: { [BTC]: SHORT } } }), true, { [BTC]: LONG }).list), "");
});
test("a portfolio of ours without money is left out as long as another one with money can take him, and also while that one is in use: it waits for that one. Without another one it is asked all the same", () => {
  const it: Has = { [BTC]: LONG }; assert.equal(names(list(setup({ book: { [A]: it, [B]: {} }, poor: [A] }), true, it).list), "B"); assert.equal(names(list(setup({ book: { [A]: it, [B]: { [BTC]: SHORT } }, poor: [A] }), true, it).list), "A", "B cannot take him");
  const used = list(setup({ book: { [A]: it, [B]: {} }, poor: [A], flying: [{ into: B, market: ETH, side: LONG }] }), true, it); assert.deepEqual([names(used.list), used.busy], ["", true]); assert.match(used.no, /too little free money/);
});
test("the position with the largest part of its margin missing goes first, not the one that lacks the most dollars", () => {
  const s = setup({ book: { [A]: {} } }), has: Has = { [BTC]: LONG, [ETH]: LONG }, c = him(has, { mm: { [BTC]: 500, [ETH]: 5 }, short: { [BTC]: 50, [ETH]: 4 } }); assert.deepEqual(s.q.positions(s.r, true, c).wants.map((w: { market: string }) => w.market), [ETH, BTC]);
});
test("whoever gets only a part of what he needs, while the portfolio for the rest is in use, asks for that one: it is kept clear for him in the next round", (t) => {
  // (the program's arithmetic is not the point here: each portfolio takes all that it may) A holds his BTC side and gets something else just now, so it cannot open ETH; B can take only his ETH; C, which could take everything, gets its first position just now
  t.mock.method(TakeBatch.prototype, "plan", function (this: TakeBatch, c: any, w: { market: string }[]) { return { who: c.p.key, c, wants: w, ixs: [], cu: 1, service: { taker: this.before, markets, takes: w.map((x) => ({ market: x.market, side: LONG, units: 1n, contracts: 1n, ask: 1n, fee: 0n, full: true, newLeg: !this.before.legs.some((l) => l.market.toBase58() === x.market) })) } }; });
  const has: Has = { [BTC]: LONG, [ETH]: LONG }, asks = (inUse: boolean) => { const s = setup({ book: { [A]: { [BTC]: LONG }, [B]: { [ETH]: LONG, [BTC]: SHORT }, [C]: {} }, flying: [{ into: C, market: SOL, side: LONG }, ...(inUse ? [{ into: A, market: BTC, side: LONG as Side, opens: false }] : [])] }), c = him(has), why = new Map<string, string>(); s.r.book.rows.set(HIM, { p: c.p, slot: SLOT, readMs: 0 });
    const load = new Loads(s.q, s.q.o, { ...s.r, most: 6 }, BigInt(SLOT) + 1n, why); load.fill([{ k: HIM, c, kind: "take", weight: 1, left: 100, cost: 1, edge: false, own: true, refresh: [], early: false }], 6, 6); assert.equal(why.get(HIM), "is being taken over"); return { into: load.parcels().map((x) => names([{ key: x.taker! }])).join(), room: names([...s.q.room(s.r)].map((key) => ({ key }))) }; };
  assert.deepEqual(asks(true), { into: "B", room: "A" }); assert.equal(asks(false).into, "A", "not in use: it takes both at once"); assert.equal(asks(false).room, "");
});
