// The keeper on a Core with the portfolio health test (coreRules portfolio-v1): what it sends, in which order, and that a victim an unpaid gain keeps healthy is neither forced nor forgotten.
// The rule itself is checked against the real programs in ../portfolio-rule.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs"; import * as os from "node:os"; import * as path from "node:path";
import { PublicKey, Transaction } from "@solana/web3.js"; import bs58 from "bs58";
import { SIDE, STATUS, flat, mkMarket, mkState, move, openLeg, resetKeys, rng, shavedVictim, taker, type MktState, type State } from "./chain.js";
import { World, type Rev, type WorldOpt } from "./world.js";
import { cloneMkt, clonePfl, evaluatePortfolio, probeWouldPass, refreshLeg, simSettleLeg, unsettledPnl } from "../vendor/percolator-cli/lean/index.js";
import { LeanLiquidator } from "../liquidation.js";
import { txDefaults } from "../tx.js";
import { laneOf } from "../keepalive-fetch.js";

const rev: Rev = { name: "head", LeanLiquidator, txDefaults, laneOf }, NEW = { rules: "portfolio-v1" as const, keeper: { coreRules: "portfolio-v1" } };
const net = { latency: () => 40, land: () => 2 };
const run = (s: State, ms: number, o: Partial<WorldOpt> = {}) => { const p = taker(4_000_000_000_000n); s.p.set(p.key, p); return new World({ rev, st: s, takers: [p.key], net, ...o }).run(ms); };
const liqs = (w: World) => w.served.map((x) => [x.victim, x.market, x.mode]);
const Q = 1_000_000n;
/** A falls 9 % (the victim is long: under water there) and B falls 9 % (it is short: a gain). B's pool and insurance are empty and others are owed too (`owed`), so the gain is not paid. */
function hedged(o: { loserCapital?: bigint; loserQty?: bigint; buffer?: bigint; owed?: bigint } = {}) {
  resetKeys(); const none = { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: o.owed ?? 50_000_000_000_000n };
  const A = mkMarket(0), B = mkMarket(1, { ...none, buffer: o.buffer ?? 0n }), s = mkState([A, B]);
  const v = flat(1n << 50n); openLeg(s, v, A, SIDE.LONG, Q); openLeg(s, v, B, SIDE.SHORT, Q); s.p.set(v.key, v);
  const l = flat(o.loserCapital ?? 1n << 50n); openLeg(s, l, B, SIDE.LONG, o.loserQty ?? Q); s.p.set(l.key, l);
  for (let i = 0; i < 9; i++) { move(s, A.key, -100n); move(s, B.key, -100n); }
  // what is left after A's loss is 1.7 MM: under the two legs' MM without B's gain, and the A leg alone (0.7 MM, B locks one) is between half its MM and its MM
  const x = clonePfl(v), loss = -unsettledPnl(A, v.legs[0]); simSettleLeg(cloneMkt(A), x, x.legs[0], BigInt(s.slot), false); v.capital = loss + (x.legs[0].cachedMm * 17n) / 10n - v.totalLockedMm;
  return { s, A, B, v, l };
}

test("a victim held healthy by an unpaid gain: its bankrupt loser is closed first (mode 0 winds the market down), then the victim is taken over, nothing is refused", async () => {
  const { s, A, B, v, l } = hedged({ loserCapital: 0n }), w = await run(s, 30_000, NEW);
  assert.deepEqual(liqs(w).slice(0, 2), [[l.key, B.key, 0], [v.key, A.key, 1]]);
  assert.equal(w.c.st.m.get(B.key)!.status, STATUS.WINDDOWN); assert.deepEqual(w.cnt.refusedWhy, {});
  assert.ok(w.lines.some((x) => x.includes(`of ${v.key} is healthy only with unpaid gains`)), "it says why the victim waits");
});

test("the same on a keeper that still uses the leg rule: the program refuses it (116), which is why the rule is a setting", async () => {
  const { s, v } = hedged(), w = await run(s, 20_000, { rules: "portfolio-v1" });
  assert.ok((w.cnt.refusedWhy["sim: victim: positionHealthy"] ?? 0) > 0); assert.ok(w.lines.some((x) => x.includes("coreRules leg-v1 is not the health test"))); assert.equal(w.at(v.key), null);
});

test("a gain whose loser can pay: the loser is refreshed although its loss is dust, once, and the healthy victim is left alone", async () => {
  const { s, B, v, l } = hedged({ loserQty: 2n }), leg = l.legs[0];
  leg.lastRefreshSlot = 1n; assert.ok(unsettledPnl(B, leg) > -10_000n, "below the ordinary repay trigger");
  const w = await run(s, 60_000, NEW), r = w.lines.filter((x) => x.includes("REFRESHED") && x.includes(l.key.slice(0, 6)));
  assert.equal(r.length, 1, r.join("\n")); assert.deepEqual(liqs(w), []); assert.equal(w.cnt.simRefused, 0); assert.ok(w.c.st.m.get(B.key)!.realizedPool > 0n); assert.ok(w.open(v.key));
});

test("while the price keeps moving, the loser of a held victim's gain is refreshed at most once in 25 slots", async () => {
  const { s, B, v, l } = hedged({ loserQty: 2n }); l.legs[0].lastRefreshSlot = 1n; const p = taker(4_000_000_000_000n); s.p.set(p.key, p);
  const w = new World({ rev, st: s, takers: [p.key], net, ...NEW }); for (let t = 2_000; t < 60_000; t += 1_000) w.op(t, (x) => move(x, B.key, -1n)); await w.run(60_000);
  const n = w.lines.filter((x) => x.includes("REFRESHED") && x.includes(l.key.slice(0, 6))).length; assert.ok(n >= 2 && n <= 6, `${n} refreshes in 150 slots`); assert.ok(w.open(v.key));
});

test("held victims and their losers do not slow down other work: a leg at risk on a third market is served as fast as without them", async () => {
  const once = async (held: boolean) => {
    const { s, B, v, l } = hedged({ loserQty: 2n }), C = mkMarket(2); s.m.set(C.key, C);
    const more = Array.from({ length: 30 }, () => { const x = flat(1n << 50n); openLeg(s, x, B, SIDE.LONG, 20n); x.legs[0].entryK += 1_000_000_000n; x.legs[0].lastRefreshSlot = 1n; return x; }); for (const x of more) s.p.set(x.key, x);
    if (!held) { s.p.delete(v.key); s.p.delete(l.key); for (const x of more) s.p.delete(x.key); }
    const y = shavedVictim(s, C, SIDE.LONG, Q); s.p.set(y.key, y); const w = await run(s, 30_000, NEW);
    return { at: w.at(y.key), refreshed: w.l.stats.refreshLegs as number, perTick: w.lines.filter((x) => x.includes("REFRESHED")).length };
  };
  const a = await once(true), b = await once(false); assert.ok(a.at !== null && a.at === b.at, `${a.at} s with, ${b.at} s without`); assert.ok(a.refreshed >= 4, `${a.refreshed} losers refreshed meanwhile`);
});

for (const owed of [50_000_000_000_000n, 0n]) test(`thirty losers of a held victim's gain (${owed ? "others are owed too" : "no gain is booked in the market yet"}): never more than 4 extra refreshes in one tick, and all get their turn`, async (t) => {
  const { s, B } = hedged({ loserQty: 2n, owed }), keys = new Set<string>(); for (let i = 0; i < 30; i++) { const x = flat(1n << 50n); openLeg(s, x, B, SIDE.LONG, 20n); x.legs[0].entryK += 1_000_000_000n; x.legs[0].lastRefreshSlot = 1n; s.p.set(x.key, x); keys.add(x.key); }
  const P = LeanLiquidator.prototype as any, orig = P.settleLosers, per: number[] = [], seen = new Set<string>(); t.after(() => { P.settleLosers = orig; });
  P.settleLosers = function (...a: unknown[]) { const r = orig.apply(this, a); per.push(r.length); for (const x of r) seen.add(x.eval.portfolio); return r; };
  await run(s, 60_000, NEW); assert.equal(Math.max(...per), 4); assert.ok([...keys].every((k) => seen.has(k)), `${seen.size} of 30`);
});

/** B's losers owe the victim's gain exactly; A keeps falling at its real top speed. The refreshes per portfolio, and what became of the victim */
const paidInTime = async (o: { s: State; A: MktState; v: { key: string } }, t = taker(4_000_000_000_000n)) => {
  o.s.p.set(t.key, t); const w = new World({ rev, st: o.s, takers: [t.key], net, ...NEW });
  for (let i = 800; i < 60_000; i += 800) w.op(i, (x) => { const m = x.m.get(o.A.key)!; if (m.status === STATUS.ACTIVE) move(x, o.A.key, -m.maxMoveBps); });
  await w.run(60_000); return w;
};
/** `hedged` where B's single loser is replaced by losers of these sizes, which all entered at the victim's price */
const losersOf = (sizes: bigint[]) => { const h = hedged({ owed: 0n }), { s, B, v, l } = h; s.p.delete(l.key); const start = B.kLong + (B.kShort - v.legs[1].entryK);
  return { ...h, ls: sizes.map((q) => { const x = flat(1n << 50n); openLeg(s, x, B, SIDE.LONG, q); x.legs[0].entryK = start; x.legs[0].lastRefreshSlot = 1n; s.p.set(x.key, x); return x; }) }; };

test("one big loser and ten dust losers owe the victim's gain, which no refresh has booked yet: all are settled, the gain is paid, the victim is never liquidated", async () => {
  const h = losersOf([Q - 200n, ...Array<bigint>(10).fill(20n)]), w = await paidInTime(h);
  assert.deepEqual(liqs(w), []); assert.ok(w.open(h.v.key)); for (const x of h.ls) assert.ok(w.lines.some((y) => y.includes("REFRESHED") && y.includes(x.key.slice(0, 6))), `${x.key} settled`);
});

/** every extra refresh the keeper planned while `f` ran, by portfolio */
const extras = async (f: () => Promise<unknown>) => {
  const P = LeanLiquidator.prototype as any, orig = P.settleLosers, got: string[] = [];
  P.settleLosers = function (...a: unknown[]) { const r = orig.apply(this, a); got.push(...r.map((x: { eval: { portfolio: string } }) => x.eval.portfolio)); return r; };
  try { await f(); } finally { P.settleLosers = orig; } return got;
};

test("one ordinary refresh brings in more than the victim's gain: the ten dust losers there are left alone", async () => {
  const h = losersOf([2n * Q, ...Array<bigint>(10).fill(20n)]); let w!: World; const got = await extras(async () => { w = await run(h.s, 30_000, NEW); });
  assert.ok(w.lines.some((y) => y.includes("REFRESHED") && y.includes(h.ls[0].key.slice(0, 6))), "the big loser pays"); assert.deepEqual(got.filter((k) => k !== h.ls[0].key), []); assert.ok(w.open(h.v.key));
});

test("of ten dust losers the four largest go first", async () => {
  const h = losersOf(Array.from({ length: 10 }, (_, i) => 20n + 2n * BigInt(i))), got = await extras(() => run(h.s, 20_000, NEW));
  assert.deepEqual(new Set(got.slice(0, 4)), new Set(h.ls.slice(6).map((x) => x.key)));
});

test("a portfolio that is healthy without its unpaid gain: nobody is refreshed for it", async () => {
  const at = async (extra: bigint) => { const h = losersOf(Array<bigint>(3).fill(20n)); h.v.capital += extra; return (await extras(() => run(h.s, 20_000, NEW))).length; };
  assert.ok((await at(0n)) > 0, "held by the gain"); assert.equal(await at(1n << 40n), 0);
});

test("the loser's cash is a gain on a third market that is there to take: that leg is refreshed first, in the same transaction", async () => {
  const h = losersOf([Q]), D = mkMarket(2, { realizedPool: 1n << 50n, totalPosPnl: 0n }), l = h.ls[0]; h.s.m.set(D.key, D); openLeg(h.s, l, D, SIDE.SHORT, 3n * Q); l.capital = 0n; for (let i = 0; i < 9; i++) move(h.s, D.key, -100n);
  const e = evaluatePortfolio(l, h.s.m, BigInt(h.s.slot) + 1n, undefined, "portfolio-v1").find((x) => x.market === h.B.key)!; assert.equal(e.refreshOk, false); assert.equal(e.liq.err, "positionHealthy");
  const w = await paidInTime(h); assert.deepEqual(liqs(w), []); assert.ok(w.open(h.v.key)); assert.ok(w.c.st.m.get(h.B.key)!.realizedPool + w.c.st.p.get(h.v.key)!.capital > h.v.capital); assert.equal(w.cnt.simRefused, 0);
});

/** the loser of the victim's gain has no cash but a gain on D, whose leg is `tenths`/10 of its B leg: with 9 it can pay everything and is under its margin afterwards, with 30 it is healthy */
const paysFromD = (tenths: bigint, d: Partial<MktState> = {}) => { const h = losersOf([Q]), D = mkMarket(2, { realizedPool: 1n << 50n, totalPosPnl: 0n, ...d }), l = h.ls[0]; h.s.m.set(D.key, D); openLeg(h.s, l, D, SIDE.SHORT, (tenths * Q) / 10n); l.capital = 0n; for (let i = 0; i < 9; i++) move(h.s, D.key, -100n);
  const e = evaluatePortfolio(l, h.s.m, BigInt(h.s.slot) + 1n, undefined, "portfolio-v1").find((x) => x.market === h.B.key)!; assert.equal(e.refreshOk, false);  return { ...h, D, l }; };

test("the loser can pay, is under its margin afterwards, and nobody has the capital to take it over: it pays, and a later turn of its other market does not wind the gain's market down", async () => {
  const h = paysFromD(9n), t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW });
  for (let i = 0; i < 9; i++) w.op(20_000 + i * 1000, (x) => move(x, h.D.key, 100n)); await w.run(60_000);
  assert.ok(w.lines.some((x) => x.includes("REFRESHED") && x.includes(h.l.key.slice(0, 6)))); assert.equal(w.c.st.m.get(h.B.key)!.status, STATUS.ACTIVE); assert.equal(w.cnt.simRefused, 0);
});

test("the loser also has a leg on a market that is already resolved, which nobody can refresh: only its winning leg goes first, and it pays", async () => {
  const h = paysFromD(30n), E = mkMarket(3), l = h.l; h.s.m.set(E.key, E); l.capital = 1n << 50n; openLeg(h.s, l, E, SIDE.LONG, Q / 100n); l.capital = 0n; E.status = STATUS.RESOLVED;
  const t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW }); await w.run(20_000);
  assert.ok(w.lines.some((x) => x.includes("REFRESHED") && x.includes(l.key.slice(0, 6)))); assert.ok(w.c.st.m.get(h.B.key)!.realizedPool > 0n); assert.equal(w.cnt.simRefused, 0);
});

test("the loser can pay only out of two gains together: both winning legs go first; with only one of them backed it is bankrupt and closed (mode 0)", async () => {
  for (const both of [true, false]) {
    const h = paysFromD(6n), F = mkMarket(3, { realizedPool: both ? 1n << 50n : 0n, totalPosPnl: 0n, insurance: 0n, maxFrontBps: 0n }), l = h.l; h.s.m.set(F.key, F); l.capital = 1n << 50n; openLeg(h.s, l, F, SIDE.SHORT, (6n * Q) / 10n); l.capital = 0n; for (let i = 0; i < 9; i++) move(h.s, F.key, -100n);
    const t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW }); await w.run(20_000);
    assert.equal(w.lines.some((x) => x.includes("REFRESHED") && x.includes(l.key.slice(0, 6))), both); assert.deepEqual(liqs(w).slice(0, 1), both ? [] : [[l.key, h.B.key, 0]]); assert.ok(w.c.st.m.get(h.B.key)!.realizedPool > 0n); assert.equal(w.cnt.simRefused, 0);
  }
});

for (const tenths of [30n, 9n]) test(`insurance would have to front the loser's own gain (its leg there is ${tenths}/10): the keeper does not refresh that gain`, async () => {
  const h = paysFromD(tenths, { realizedPool: 0n, insurance: 1n << 50n, maxFrontBps: 10_000n, insFronted: 0n }), t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW }); await w.run(30_000);
  assert.equal(w.c.st.m.get(h.D.key)!.insFronted, 0n); assert.ok(!w.lines.some((x) => x.includes("REFRESHED") && x.includes(h.l.key.slice(0, 6))));
});

test("a victim under water even with its unpaid gain, and nobody has the capital to take it over: no loser is refreshed for its healthy hedge", async () => {
  resetKeys(); const A = mkMarket(0), B = mkMarket(1, { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: 0n }), s = mkState([A, B]), v = flat(1n << 50n); openLeg(s, v, A, SIDE.LONG, 5n * Q); openLeg(s, v, B, SIDE.SHORT, Q); s.p.set(v.key, v);
  const l = flat(1n << 50n); openLeg(s, l, B, SIDE.LONG, 2n); l.legs[0].lastRefreshSlot = 1n; s.p.set(l.key, l); for (let i = 0; i < 2; i++) { move(s, A.key, -100n); move(s, B.key, -100n); }
  const x = clonePfl(v), loss = -unsettledPnl(A, v.legs[0]); simSettleLeg(cloneMkt(A), x, x.legs[0], BigInt(s.slot), false); v.capital = loss + (x.legs[0].cachedMm * 6n) / 10n - v.legs[0].lockedMm; if (v.capital < 0n) { v.legs[0].lockedMm += v.capital; v.totalLockedMm += v.capital; v.capital = 0n; }
  const e = evaluatePortfolio(v, s.m, BigInt(s.slot) + 1n, undefined, "portfolio-v1").find((y) => y.market === B.key)!; assert.equal(e.liq.err, "positionHealthy"); assert.ok(e.liq.port!.eq < e.liq.port!.mm && e.liq.port!.gains.length > 0, "the healthy hedge of a portfolio under water");
  const t = taker(0n); s.p.set(t.key, t); assert.deepEqual(await extras(() => new World({ rev, st: s, takers: [t.key], net, ...NEW }).run(10_000)), []);
});

test("our own takeover portfolio owes the gain: it pays like anybody else before the victim is judged", async () => {
  const h = losersOf([]), t = taker(4_000_000_000_000n); openLeg(h.s, t, h.B, SIDE.LONG, Q); const g = t.legs.find((x) => x.market === h.B.key)!; g.entryK = h.B.kLong + (h.B.kShort - h.v.legs[1].entryK); g.lastRefreshSlot = 1n;
  const w = await paidInTime(h, t); assert.deepEqual(liqs(w), []); assert.ok(w.open(h.v.key)); assert.ok(w.lines.some((y) => y.includes("REFRESHED") && y.includes(t.key.slice(0, 6))));
});

test("two legs that share one deficit equally: the larger leg goes first, not the first slot", async () => {
  resetKeys(); const A = mkMarket(0), B = mkMarket(1), s = mkState([A, B]), v = flat(1n << 50n); openLeg(s, v, A, SIDE.LONG, Q); openLeg(s, v, B, SIDE.LONG, 3n * Q); s.p.set(v.key, v); move(s, A.key, -300n); move(s, B.key, -300n);
  const loss = -unsettledPnl(A, v.legs[0]) - unsettledPnl(B, v.legs[1]); v.capital = loss + v.legs[1].cachedMm + v.legs[0].cachedMm / 2n - v.totalLockedMm;
  const w = await run(s, 10_000, NEW); assert.deepEqual(liqs(w)[0], [v.key, B.key, 1], JSON.stringify(liqs(w))); assert.equal(w.cnt.simRefused, 0);
});

test("a closed leg with a pending gain on a market that is not served: its market goes into the transaction (122 without)", async () => {
  resetKeys(); const A = mkMarket(0), F = mkMarket(1, { totalPosPnl: 5_000_000n, realizedPool: 0n }), s = mkState([A, F]), v = shavedVictim(s, A, SIDE.LONG, Q);
  v.legs.push({ index: 1, side: SIDE.FLAT, market: F.key, marketId: F.marketId, rawBasis: 0n, entryK: 0n, posPnl: 1n, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 0n, lockedMm: 0n, bankruptMark: 0 }); s.p.set(v.key, v);
  const w = await run(s, 10_000, { ...NEW, served: [A.key] }); assert.deepEqual(liqs(w), [[v.key, A.key, 1]]); assert.deepEqual(w.cnt.refusedWhy, {});
});

test("a portfolio under water: the leg under its own margin is taken, never its healthy hedge", async () => {
  resetKeys(); const ms: MktState[] = [mkMarket(0), mkMarket(1)], s = mkState(ms), [A, B] = ms, im = openLeg(s, flat(0n), A, SIDE.LONG, Q).cachedIm, notional = (A.markPrice * Q) / 1_000_000n;
  const v = flat(notional / 20n + 2n * im); openLeg(s, v, A, SIDE.LONG, Q); openLeg(s, v, B, SIDE.SHORT, Q); s.p.set(v.key, v); const until = () => { for (let i = 0; i < 40; i++) move(s, B.key, 50n); }; until();
  const w = await run(s, 10_000, NEW); assert.ok(w.served.length > 0, w.lines.join("\n").slice(-600)); assert.ok(w.served.every((x) => x.victim === v.key && x.market === B.key)); assert.equal(w.cnt.simRefused, 0);
});

const paid = (w: World, k: string) => w.lines.filter((x) => x.includes("REFRESHED") && x.includes(k.slice(0, 6))).length;

// D is the loser's other leg. Its refresh pays no gain; it releases margin that is locked beyond what the leg needs now
for (const kind of ["a short after a fall, its gain unpaid", "a long that ADL cut in half"]) for (const cash of [1_000n, 4_000_000_000_000n]) test(`the loser can pay only from margin that a refresh of its other leg releases (${kind}; takeover capital ${cash}): it pays`, async () => {
  const none = { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n }, short = kind.startsWith("a short"), h = hedged({ owed: 0n }), D = mkMarket(2, { ...none, totalPosPnl: 50_000_000_000_000n }), { s, B, l } = h; s.m.set(D.key, D); h.B.buffer = 0n;
  openLeg(s, l, D, short ? SIDE.SHORT : SIDE.LONG, 12n * Q); l.legs[0].lastRefreshSlot = 1n;
  if (short) for (let i = 0; i < 9; i++) move(s, D.key, -100n); else { D.oiLong /= 2n; D.oiShort /= 2n; D.adlLong = (D.oiLong * 1_000_000_000n) / D.rawBasisLong; }
  const y = clonePfl(l), slot = BigInt(s.slot) + 1n; y.capital = 0n; const r = simSettleLeg(cloneMkt(D), y, y.legs[1], slot, false); assert.equal(r.realized, 0n); assert.ok(y.capital > 0n, "margin is released");
  l.capital = -unsettledPnl(B, l.legs[0]) - l.legs[0].lockedMm - y.capital / 10n; assert.ok(l.capital >= 0n); assert.equal(simSettleLeg(cloneMkt(B), clonePfl(l), clonePfl(l).legs[0], slot, false).ok, false, "not as it is");
  const t = taker(cash); s.p.set(t.key, t); const w = new World({ rev, st: s, takers: [t.key], net, ...NEW }); await w.run(30_000);
  assert.ok(paid(w, l.key) > 0, "it paid"); assert.ok(w.c.st.m.get(B.key)!.realizedPool + w.c.st.p.get(h.v.key)!.capital > h.v.capital); assert.equal(w.c.st.m.get(B.key)!.status, STATUS.ACTIVE); assert.equal(w.cnt.simRefused, 0);
});

test("the loser's cash is the pending gain of a leg it has already closed: that slot is refreshed first, and it pays", async () => {
  const h = losersOf([Q]), l = h.ls[0], G = 1n << 40n, D = mkMarket(2, { realizedPool: 1n << 50n, totalPosPnl: G }); h.s.m.set(D.key, D); l.capital = 0n;
  l.legs.push({ index: 1, side: SIDE.FLAT, market: D.key, marketId: D.marketId, rawBasis: 0n, entryK: 0n, posPnl: G, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: 0n, bankruptMark: 0 });
  const t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW }); await w.run(20_000);
  assert.ok(paid(w, l.key) > 0); assert.deepEqual(liqs(w), []); assert.ok(w.open(h.v.key)); assert.ok(w.c.st.m.get(h.B.key)!.realizedPool + w.c.st.p.get(h.v.key)!.capital > h.v.capital); assert.equal(w.cnt.simRefused, 0);
});

// a bankrupt leg next to the pending gain of a closed position. `pool`: whether the market has the money for it; `lose`: the refresh never lands
for (const [pool, lose] of [[true, false], [true, true], [false, false]]) test(`a bankrupt leg and the pending gain of a closed position (${pool ? "there to take" : "not paid in yet"}${lose ? ", but the refresh never lands" : ""}): ${pool && !lose ? "it is collected first and no liquidation follows" : "the liquidation is not held up"}`, async () => {
  resetKeys(); const G = 1n << 40n, A = mkMarket(0), D = mkMarket(1, { realizedPool: pool ? 1n << 50n : 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: G }), s = mkState([A, D]), v = flat(1n << 50n); openLeg(s, v, A, SIDE.LONG, Q); s.p.set(v.key, v);
  v.legs.push({ index: 1, side: SIDE.FLAT, market: D.key, marketId: D.marketId, rawBasis: 0n, entryK: 0n, posPnl: G, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: 0n, bankruptMark: 0 }); for (let i = 0; i < 9; i++) move(s, A.key, -100n); v.capital = 0n;
  const P = LeanLiquidator.prototype as any, orig = P.launch; let sent = 0;
  P.launch = function (j: { kind: string; plan: string }, b: unknown) { if (j.plan.includes("collects the pending gain")) { sent++; if (lose) return Promise.resolve(); } return orig.call(this, j, b); };
  let w!: World; try { w = await run(s, 15_000, NEW); } finally { P.launch = orig; }
  if (lose) assert.ok(sent >= 1 && sent <= 11, `tried ${sent} times, once a tick, and not past its 10 slots`); else assert.equal(sent, pool ? 1 : 0);
  if (pool && !lose) { assert.deepEqual(liqs(w), []); assert.ok(w.c.st.p.get(v.key)!.capital > 0n); } else { assert.equal(liqs(w).length, 1); assert.ok(w.at(v.key)! < (lose ? 12 : 6), `served after ${w.at(v.key)} s`); }
});

test("a leg that can pay its loss but is under half its margin, and the pending gain of a closed position: the gain is collected first and the healthy portfolio is not taken over", async () => {
  resetKeys(); const G = 1n << 40n, A = mkMarket(0), D = mkMarket(1, { realizedPool: 1n << 50n, totalPosPnl: G }), s = mkState([A, D]), v = flat(1n << 50n); openLeg(s, v, A, SIDE.LONG, Q); s.p.set(v.key, v); for (let i = 0; i < 9; i++) move(s, A.key, -100n);
  const x = clonePfl(v), loss = -unsettledPnl(A, v.legs[0]); simSettleLeg(cloneMkt(A), x, x.legs[0], BigInt(s.slot), false); v.capital = loss + x.legs[0].cachedMm / 4n - v.totalLockedMm;
  v.legs.push({ index: 1, side: SIDE.FLAT, market: D.key, marketId: D.marketId, rawBasis: 0n, entryK: 0n, posPnl: G, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: 0n, bankruptMark: 0 });
  const w = await run(s, 15_000, NEW); assert.ok(paid(w, v.key) > 0); assert.deepEqual(liqs(w), []); assert.ok(w.c.st.p.get(v.key)!.capital > G / 2n); assert.equal(w.cnt.simRefused, 0);
});

test("a stranger stamps the loser every 20 slots with a bankrupt probe, which settles nothing: the loser pays all the same, and when its other market turns there is no bad debt", async () => {
  const h = paysFromD(30n), t = taker(4_000_000_000_000n); h.s.p.set(t.key, t); let bad = 0n, probes = 0; const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW });
  const probe = (x: State) => { const p = clonePfl(x.p.get(h.l.key)!), l = p.legs.find((y) => y.market === h.B.key); if (l && l.side !== SIDE.FLAT && probeWouldPass(x.m.get(h.B.key)!, p, l)) { l.bankruptMark = 1; l.lastRefreshSlot = BigInt(x.slot); x.p.set(p.key, p); probes++; } };
  probe(h.s); for (let i = 20; i < 300; i += 20) w.op(i * 400, probe);
  const on = w.c.onLand; w.c.onLand = (r, b) => { on(r, b); if (!r.err) bad += r.badDebt; };
  for (let i = 0; i < 9; i++) w.op(20_000 + i * 1000, (x) => move(x, h.D.key, 100n)); await w.run(120_000);
  assert.ok(probes > 0); assert.ok(paid(w, h.l.key) > 0); assert.equal(bad, 0n); assert.equal(w.c.st.m.get(h.B.key)!.status, STATUS.ACTIVE);
});

test("the losing leg has a booked gain of its own that insurance would front: it is not refreshed for a held victim", async () => {
  const h = losersOf([]), { s, B, v } = h, W = flat(1n << 50n), G = 1_000_000_000n; openLeg(s, W, B, SIDE.LONG, 2n); const l = W.legs[0];
  l.entryK = B.kLong + (B.kShort - v.legs[1].entryK); l.lastRefreshSlot = 1n; l.posPnl = G; B.totalPosPnl = G; B.insurance = G + 10n; B.maxFrontBps = 10_000n; s.p.set(W.key, W);
  const e = evaluatePortfolio(W, s.m, BigInt(s.slot) + 1n, undefined, "portfolio-v1")[0]; assert.ok(e.pnl < 0n && e.refreshOk && e.refresh.fronted > 0n);
  let w!: World; const got = await extras(async () => { w = await run(s, 30_000, NEW); }); assert.ok(!got.includes(W.key)); assert.equal(w.c.st.m.get(B.key)!.insFronted, 0n);
  assert.ok(w.lines.some((x) => x.includes("cannot pay, whatever is refreshed first") && x.includes(W.key)), "the log names it"); assert.ok(w.l.stats.settleStuck > 0);
});

test("eight large losers owe one victim, one small loser owes another on a different market: the small one is not kept waiting", async () => {
  const none = { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: 0n }, h = losersOf([]), s = h.s, A2 = mkMarket(3), C = mkMarket(4, { ...none, buffer: 0n }), v2 = flat(1n << 50n); s.m.set(A2.key, A2); s.m.set(C.key, C);
  openLeg(s, v2, A2, SIDE.LONG, Q); openLeg(s, v2, C, SIDE.SHORT, Q); s.p.set(v2.key, v2); const small = flat(1n << 50n); openLeg(s, small, C, SIDE.LONG, 2n); small.legs[0].lastRefreshSlot = 1n; s.p.set(small.key, small);
  for (let i = 0; i < 9; i++) { move(s, A2.key, -100n); move(s, C.key, -100n); }
  const x = clonePfl(v2), loss = -unsettledPnl(A2, v2.legs[0]); simSettleLeg(cloneMkt(A2), x, x.legs[0], BigInt(s.slot), false); v2.capital = loss + (x.legs[0].cachedMm * 17n) / 10n - v2.totalLockedMm;
  const start = h.B.kLong + (h.B.kShort - h.v.legs[1].entryK), big = Array.from({ length: 8 }, () => { const y = flat(1n << 50n); openLeg(s, y, h.B, SIDE.LONG, 20n); y.legs[0].entryK = start; y.legs[0].lastRefreshSlot = 1n; s.p.set(y.key, y); return y.key; });
  const P = LeanLiquidator.prototype as any, orig = P.settleLosers, ticks: string[][] = []; P.settleLosers = function (...a: unknown[]) { const r = orig.apply(this, a); if (r.length) ticks.push(r.map((y: { eval: { portfolio: string } }) => y.eval.portfolio)); return r; };
  try { await run(s, 10_000, NEW); } finally { P.settleLosers = orig; }
  assert.equal(ticks[0].length, 4); assert.ok(ticks[0].includes(small.key), "in the first tick"); assert.equal(ticks[0].filter((k) => big.includes(k)).length, 3);
});

// ---- several refreshes of ours in one tick
/** `n` losers of the victim's gain without cash; each has a gain on D, whose pool holds `tenths`/10 of one such gain and whose insurance would front the rest */
const sharedPool = (n: number, tenths: bigint) => {
  const h = losersOf(Array<bigint>(n).fill(Q / BigInt(n))), D = mkMarket(2, { realizedPool: 0n, totalPosPnl: 0n, insurance: 1n << 50n, insFronted: 0n, maxFrontBps: 10_000n }); h.s.m.set(D.key, D);
  for (const l of h.ls) { openLeg(h.s, l, D, SIDE.SHORT, (3n * Q) / BigInt(n)); l.capital = 0n; } for (let i = 0; i < 9; i++) move(h.s, D.key, -100n);
  D.realizedPool = (unsettledPnl(D, h.ls[0].legs[1]) * tenths) / 10n; return { ...h, D };
};
for (const [n, tenths, paid] of [[2, 10n, 1], [2, 15n, 1], [2, 20n, 2], [4, 15n, 1], [4, 30n, 3], [4, 40n, 4]] as const)
  test(`${n} losers whose cash is a gain on the same market, its pool holds ${tenths}/10 of one of them: ${paid} pay(s), insurance fronts nothing`, async () => {
    const h = sharedPool(n, tenths), t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW }); await w.run(30_000);
    assert.equal(w.c.st.m.get(h.D.key)!.insFronted, 0n); assert.equal(w.c.st.m.get(h.D.key)!.insurance, 1n << 50n); assert.equal(w.cnt.simRefused, 0);
    assert.equal(h.ls.filter((l) => w.lines.some((x) => x.includes("REFRESHED M1") && x.includes(l.key.slice(0, 6)))).length, paid);
  });

test("the first loser's transaction is still on its way: the second one, which needs the same pool, waits for it", async () => {
  const h = sharedPool(2, 15n), t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net: { latency: () => 40, land: () => 30 }, ...NEW }); await w.run(40_000);
  assert.equal(w.c.st.m.get(h.D.key)!.insFronted, 0n); assert.equal(h.ls.filter((l) => w.lines.some((x) => x.includes("REFRESHED M1") && x.includes(l.key.slice(0, 6)))).length, 1);
});

/** a held victim on `n` other markets with `per` losers each, all larger than the real loser, while the prices there keep moving */
const crowd = (n: number, per: number) => {
  const h = losersOf([2n]), { s, B } = h; B.totalPosPnl = 50_000_000_000_000n; const E = Array.from({ length: n }, (_, i) => mkMarket(3 + i, { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: 50_000_000_000_000n }));
  const G = mkMarket(30, { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n }), H = flat(1n << 50n); for (const m of [G, ...E]) s.m.set(m.key, m); openLeg(s, H, G, SIDE.LONG, Q * BigInt(n)); for (const m of E) openLeg(s, H, m, SIDE.SHORT, Q); s.p.set(H.key, H);
  for (const m of E) for (let j = 0; j < per; j++) { const b = flat(1n << 45n); openLeg(s, b, m, SIDE.LONG, 2_000n); b.legs[0].lastRefreshSlot = 1n; s.p.set(b.key, b); }
  for (let i = 0; i < 9; i++) for (const m of [G, ...E]) move(s, m.key, -100n);
  const x = clonePfl(H), loss = -unsettledPnl(G, H.legs[0]); simSettleLeg(cloneMkt(G), x, x.legs[0], BigInt(s.slot), false); H.capital = loss + (x.legs[0].cachedMm * 13n) / 10n - H.totalLockedMm; return { ...h, E };
};
for (const [n, per] of [[4, 30], [7, 18]] as const) test(`${n} other markets that always have ${per} larger losers: the real loser gets its place within ${Math.ceil((n + 1) / 4)} ticks`, async () => {
  const h = crowd(n, per), t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW }); for (let ms = 1_000; ms < 20_000; ms += 1_000) w.op(ms, (x) => { for (const m of h.E) move(x, m.key, -1n); });
  const P = LeanLiquidator.prototype as any, orig = P.settleLosers, ticks: string[][] = []; P.settleLosers = function (...a: unknown[]) { const r = orig.apply(this, a); ticks.push(r.map((x: { eval: { portfolio: string } }) => x.eval.portfolio)); return r; };
  try { await w.run(20_000); } finally { P.settleLosers = orig; }
  const first = ticks.filter((x) => x.length).findIndex((x) => x.includes(h.ls[0].key)); assert.ok(first >= 0 && first < Math.ceil((n + 1) / 4), `tick ${first + 1}`); assert.ok(ticks.filter((x) => x.length === 4).length >= 5, "the places are taken all the time");
});

test("forty bankrupt victims with a gain of their own to collect: at most 12 collects in one tick, all of them collect", async () => {
  resetKeys(); const G = 1n << 40n, A = mkMarket(0), D = mkMarket(1, { realizedPool: 1n << 50n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: 40n * G }), s = mkState([A, D]), keys: string[] = [];
  for (let i = 0; i < 40; i++) { const v = flat(1n << 50n); openLeg(s, v, A, SIDE.LONG, Q); v.legs.push({ index: 1, side: SIDE.FLAT, market: D.key, marketId: D.marketId, rawBasis: 0n, entryK: 0n, posPnl: G, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: 0n, bankruptMark: 0 }); s.p.set(v.key, v); keys.push(v.key); }
  for (let i = 0; i < 9; i++) move(s, A.key, -100n); for (const k of keys) s.p.get(k)!.capital = 0n;
  const P = LeanLiquidator.prototype as any, orig = P.plan, per: number[] = []; P.plan = function (...a: unknown[]) { const r = orig.apply(this, a); per.push(r.refs.filter((x: { plan: string }) => x.plan.includes("collects the pending gain")).length); return r; };
  let w!: World; try { w = await run(s, 30_000, NEW); } finally { P.plan = orig; }
  assert.equal(Math.max(...per), 12); assert.deepEqual(liqs(w), []); assert.ok(keys.every((k) => w.c.st.p.get(k)!.capital > 0n || w.c.st.p.get(k)!.legs.every((l) => l.posPnl === 0n)));
});

test("user markets: a held victim is left alone there, so no loser is refreshed for it", async () => {
  const h = losersOf(Array<bigint>(3).fill(20n)); assert.deepEqual(await extras(() => run(h.s, 20_000, { rules: "portfolio-v1", keeper: { coreRules: "portfolio-v1", userMarkets: true } } as never)), []);
});

test("a journal entry whose bytes nobody can read does not stop the tick", async () => {
  const h = sharedPool(2, 15n), t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW });
  w.op(1_000, () => w.l.recs.push({ sig: "1".repeat(64), raw: Buffer.from([1, 2, 3]), blockhash: "x", lastValid: 1e12, sinceMs: 0, sentMs: 1e12, kind: "ref", plan: "?", keys: [`ref:${t.key}:0`], mode: null, market: h.D.key, victim: null, liqPfl: null, side: null, qty: null, slot: null, err: null, unjudged: false, atSlot: 0 }));
  await w.run(4_000); assert.equal(w.l.stats.tickErrors, 0);
});

// ---- a refresh of ours that has landed while the reads come from nodes behind it, and several losing legs of one portfolio (council round 5)
for (const restart of [false, true]) test(`our refresh has landed but the reads are 5 slots behind${restart ? ", and the keeper restarts in between" : ""}: the second loser does not draw on the same pool`, async () => {
  for (const land of [1, 2, 3]) {
    const h = sharedPool(2, 15n), t = taker(1_000n); h.s.p.set(t.key, t); const w: World = new World({ rev, st: h.s, takers: [t.key], net: { latency: () => 40, land: () => land, lag: (m) => (m === "read" ? 5 : 0) }, ...NEW });
    if (restart) { let done = false; for (let ms = 400; ms < 6_000; ms += 100) w.op(ms, () => { if (!done && w.l.recs.some((r: { slot: number | null }) => r.slot !== null)) { done = true; w.crash(); w.start(); } }); }
    await w.run(30_000); assert.equal(w.c.st.m.get(h.D.key)!.insFronted, 0n, `landing after ${land}`); assert.equal(w.lines.filter((x) => x.includes("REFRESHED M1")).length, 1);
  }
});

/** a held victim whose gains on B and C one portfolio X owes; X's cash is a gain on D and one on G, each enough for one of the two */
const twoOwed = () => {
  const h = losersOf([Q]), x = h.ls[0], none = { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: 0n }, C = mkMarket(4, none), D = mkMarket(2, { realizedPool: 1n << 50n, totalPosPnl: 0n }), G = mkMarket(3, { realizedPool: 1n << 50n, totalPosPnl: 0n });
  for (const m of [C, D, G]) h.s.m.set(m.key, m); openLeg(h.s, x, C, SIDE.LONG, Q); openLeg(h.s, h.v, C, SIDE.SHORT, Q / 100n); openLeg(h.s, x, D, SIDE.SHORT, (22n * Q) / 10n); openLeg(h.s, x, G, SIDE.SHORT, (22n * Q) / 10n); x.capital = 0n;
  for (let i = 0; i < 9; i++) for (const m of [C, D, G]) move(h.s, m.key, -100n);
  for (const l of x.legs) { x.totalLockedMm -= l.lockedMm; l.lockedMm = 0n; } return { ...h, x, C, D, G };
};
test("one portfolio owes on two markets and each leg could pay with the same cash: one goes at a time, none fails", async () => {
  const h = twoOwed(), t = taker(1_000n); h.s.p.set(t.key, t); const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW }); await w.run(40_000);
  assert.equal(w.l.stats.refreshFailed, 0); assert.ok(paid(w, h.x.key) > 0);
});

/** a bankrupt victim on A whose closed position on `m` has the gain `gain` to collect */
const collector = (s: State, A: MktState, m: MktState, gain: bigint, entryK?: bigint) => {
  const z = flat(1n << 50n); openLeg(s, z, A, SIDE.LONG, Q); if (entryK !== undefined) z.legs[0].entryK = entryK; z.capital = 0n; m.totalPosPnl += gain; s.p.set(z.key, z);
  z.legs.push({ index: 1, side: SIDE.FLAT, market: m.key, marketId: m.marketId, rawBasis: 0n, entryK: 0n, posPnl: gain, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: 0n, bankruptMark: 0 }); return z;
};
for (const [land, front] of [[2, 10_000n], [5, 10_000n], [2, 0n]] as const) test(`our own collect is on its way (landing after ${land}, insurance fronts ${front} bps): a loser with a booked gain on that market is not refreshed when insurance would front it`, async () => {
  const h = losersOf([]), { s, A, B, v } = h, G = 1_000_000_000n, X = flat(1n << 50n); openLeg(s, X, B, SIDE.LONG, 2n); const l = X.legs[0]; l.entryK = B.kLong + (B.kShort - v.legs[1].entryK); l.lastRefreshSlot = 1n; l.posPnl = G; s.p.set(X.key, X);
  B.totalPosPnl = G; const z = collector(s, A, B, (6n * G) / 10n, v.legs[0].entryK); B.realizedPool = G + G / 10n; B.insurance = G; B.insFronted = 0n; B.maxFrontBps = front;
  const t = taker(1_000n); s.p.set(t.key, t); const w = new World({ rev, st: s, takers: [t.key], net: { latency: () => 40, land: () => land }, ...NEW }); await w.run(15_000);
  assert.equal(w.c.st.m.get(B.key)!.insFronted, 0n); assert.equal(w.c.st.m.get(B.key)!.insurance, G); assert.equal(w.lines.some((x) => x.includes("collects the pending gain") && x.includes(z.key.slice(0, 6))), front > 0n, "the collect is sent when it is paid");
});
test("user markets: a bankrupt victim's own pending gain is collected there too, before it is judged", async () => {
  resetKeys(); const A = mkMarket(0), D = mkMarket(1, { realizedPool: 1n << 50n, totalPosPnl: 0n }), s = mkState([A, D]), G = 1n << 40n, z = collector(s, A, D, G); for (let i = 0; i < 9; i++) move(s, A.key, -100n);
  const w = await run(s, 15_000, { rules: "portfolio-v1", keeper: { coreRules: "portfolio-v1", userMarkets: true } } as never); assert.ok(w.lines.some((x) => x.includes("collects the pending gain"))); assert.equal(w.c.st.p.get(z.key)!.legs.find((y) => y.index === 1)?.posPnl ?? 0n, 0n);
});
test("a refresh that insurance may front is not sent again once it counts as lost (30 slots); any other is, for as long as its blockhash lives", async () => {
  const sends = async (front: bigint) => { // X's gain on B is unpaid because the gap is larger than what insurance has; its transaction does not land for 48 s
    const h = losersOf([]), { s, B, v } = h, G = 1_000_000_000n, X = flat(1n << 50n); openLeg(s, X, B, SIDE.LONG, 2n); const l = X.legs[0]; l.entryK = B.kLong + (B.kShort - v.legs[1].entryK); l.lastRefreshSlot = 1n; l.posPnl = G; s.p.set(X.key, X); B.totalPosPnl = G; B.insurance = G / 10n; B.maxFrontBps = front;
    const t = taker(1_000n); s.p.set(t.key, t); const w = new World({ rev, st: s, takers: [t.key], net: { latency: () => 40, land: () => 120 }, ...NEW }); await w.run(40_000);
    const x = [...w.c.txs.values()].filter((r) => !r.liq && r.raw.includes(new PublicKey(X.key).toBuffer())); assert.equal(x.length, 1); return x[0].sends;
  };
  const a = await sends(10_000n), b = await sends(0n); assert.ok(a >= 2 && a <= 5, `${a} sends in the first 30 slots`); assert.ok(b >= 8, `${b} sends in 100 slots`);
});

test("a refresh from the journal of an older keeper, which does not say what it does: with leg-v1 it is sent again as before, with portfolio-v1 it is treated as one that insurance may front", async () => {
  const P = LeanLiquidator.prototype as unknown as { settle: (...a: unknown[]) => unknown }, orig = P.settle, sends = async (rules: "leg-v1" | "portfolio-v1") => {
    resetKeys(); const A = mkMarket(0), s = mkState([A]), p = flat(1n << 50n); openLeg(s, p, A, SIDE.LONG, 1_000_000n); p.capital = p.totalMm * 50n; s.p.set(p.key, p); const t = taker(1n << 42n); s.p.set(t.key, t); move(s, A.key, -100n);
    P.settle = function (this: { recs: { kind: string; uses?: unknown }[] }, ...a: unknown[]) { for (const x of this.recs) if (x.kind === "ref") delete x.uses; return orig.apply(this, a); };
    try { const w = new World({ rev, st: s, takers: [t.key], rules, keeper: { coreRules: rules }, net: { latency: () => 40, land: () => null } } as never); await w.run(50_000); const x = [...w.c.txs.values()].filter((r) => !r.liq); assert.ok(x.length >= 1); return x[0].sends; } finally { P.settle = orig; }
  };
  const today = await sends("leg-v1"), next = await sends("portfolio-v1"); assert.ok(today >= 8, `${today} sends with leg-v1`); assert.ok(next >= 2 && next <= 5, `${next} sends with portfolio-v1`);
});
test("a collect and an ordinary refresh that are each paid from the pool alone but not together: the ordinary one waits a tick, and insurance fronts nothing", async () => {
  const plan = async (booked: bigint) => {
    resetKeys(); const usd = 1_000_000n, A = mkMarket(0), B = mkMarket(1, { realizedPool: 100n * usd, totalPosPnl: 60n * usd + booked, insurance: 100n * usd, insFronted: 0n, maxFrontBps: 10_000n }), s = mkState([A, B]);
    const z = flat(1n << 50n); openLeg(s, z, A, SIDE.LONG, 1_000_000n); s.p.set(z.key, z); const o = flat(1n << 45n); openLeg(s, o, B, SIDE.LONG, 5_000n); o.legs[0].posPnl = booked; o.legs[0].lastRefreshSlot = 1n; s.p.set(o.key, o);
    for (let i = 0; i < 9; i++) move(s, A.key, -100n); move(s, B.key, -100n);
    z.capital = 0n; z.legs.push({ index: 1, side: SIDE.FLAT, market: B.key, marketId: B.marketId, rawBasis: 0n, entryK: 0n, posPnl: 60n * usd, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: 0n, bankruptMark: 0 });
    const refs = (await planner(s)).plan(); return [refs.some((r) => r.keys[0]!.includes(z.key)), refs.some((r) => r.keys[0]!.includes(o.key))];
  };
  assert.deepEqual(await plan(80n * 1_000_000n), [true, false]); assert.deepEqual(await plan(30n * 1_000_000n), [true, true]); // 60 + 80 is more than the 100 in the pool, 60 + 30 is not
});

test("random groups through the keeper: losers that share pools and owe on one or two markets, every read up to 6 slots behind, landing after 1 to 4 slots: insurance fronts nothing and no refresh fails on chain", async () => {
  let two = 0, settled = 0; for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed), n = 2 + Math.floor(r() * 3), h = sharedPool(n, BigInt(5 + Math.floor(r() * 10 * n))), C = mkMarket(4, { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: 0n }), t = taker(1_000n); h.s.p.set(t.key, t); h.s.m.set(C.key, C); openLeg(h.s, h.v, C, SIDE.SHORT, Q / 100n);
    for (const l of h.ls) if (r() < 0.6) { openLeg(h.s, l, C, SIDE.LONG, Q / BigInt(n)); two++; l.legs[2].lockedMm = 0n; }
    for (const l of h.ls) l.totalLockedMm = l.legs.reduce((a, x) => a + x.lockedMm, 0n); for (let i = 0; i < 9; i++) move(h.s, C.key, -100n);
    const w = new World({ rev, st: h.s, takers: [t.key], net: { latency: () => 40 + r() * 300, land: () => 1 + Math.floor(r() * 4), lag: () => Math.floor(r() * 7) }, ...NEW, seed }); await w.run(20_000);
    assert.equal(w.c.st.m.get(h.D.key)!.insFronted, 0n, `seed ${seed}`); assert.deepEqual(w.lines.filter((x) => x.includes("FAILED on chain") && !x.includes("LIQUIDATE")), [], `seed ${seed}`); settled += h.ls.filter((l) => paid(w, l.key) > 0).length;
  }
  assert.ok(two > 40 && settled > 40, `${two} losers with two debts, ${settled} settled`);
});

test("a price that keeps moving gives the loser an ordinary refresh on another leg in every tick: the one the victim waits for goes first all the same", async () => {
  const h = paysFromD(30n), E = mkMarket(7, { realizedPool: 1n << 50n, totalPosPnl: 0n }), t = taker(1_000n); h.s.p.set(t.key, t); h.s.m.set(E.key, E); openLeg(h.s, h.l, E, SIDE.LONG, 20n); h.l.capital = 1_000_000n; move(h.s, E.key, -1n);
  const w = new World({ rev, st: h.s, takers: [t.key], net, ...NEW, keeper: { coreRules: "portfolio-v1", policy: { refreshMinLoss: 1n } } }); for (let ms = 100; ms < 20_000; ms += 400) w.op(ms, (x) => move(x, E.key, -1n));
  await w.run(20_000); assert.ok(paid(w, h.l.key) > 0); assert.ok(w.lines.filter((x) => x.includes("REFRESHED M3")).length > 2, "the ordinary ones go on");
});

for (const n of [13, 40]) test(`${n} bankrupt victims with a gain to collect and no collect ever lands: none is liquidated more than 10 slots and one tick later than without such gains`, async () => {
  const last = async (gain: boolean) => {
    resetKeys(); const G = 1n << 40n, A = mkMarket(0, { buffer: 1n << 55n, insurance: 1n << 55n }), D = mkMarket(1, { realizedPool: 1n << 50n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: BigInt(n) * G }), s = mkState([A, D]), keys: string[] = [];
    for (let i = 0; i < n; i++) { const v = flat(1n << 50n); openLeg(s, v, A, SIDE.LONG, Q); if (gain) v.legs.push({ index: 1, side: SIDE.FLAT, market: D.key, marketId: D.marketId, rawBasis: 0n, entryK: 0n, posPnl: G, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: 0n, bankruptMark: 0 }); s.p.set(v.key, v); keys.push(v.key); }
    for (let i = 0; i < 9; i++) move(s, A.key, -100n); for (const k of keys) s.p.get(k)!.capital = 0n;
    const w = await run(s, 60_000, { ...NEW, net: { latency: () => 40, land: (x) => (x.liq ? 2 : null) } }); return keys.map((k) => w.at(k) ?? Infinity).sort((a, b) => a - b);
  };
  const base = await last(false), got = await last(true); for (let i = 0; i < n; i++) assert.ok(got[i] - base[i] <= 4 + 1.2, `victim ${i + 1}: ${got[i]} s, ${base[i]} s without gains`);
});

// ---- the plan of one tick, asked directly: what our own transactions on their way, planned or lost change in it
type Refs = { keys: string[]; uses: Record<string, string[]>; ixs: unknown[] }[];
/** the first read of a keeper on `st`, planned again as often as wanted with other transactions of its own on their way */
async function planner(st: State, keeper: Record<string, unknown> = {}) {
  const P = LeanLiquidator.prototype as any, orig = P.plan; let got: { l: any; s: any; evals: any } | null = null; const t = taker(1_000n); st.p.set(t.key, t);
  P.plan = function (s: unknown, evals: unknown) { got ??= { l: this, s, evals }; return { liqs: [], refs: [] }; };
  const w = new World({ rev, st, takers: [t.key], net, ...NEW, keeper: { coreRules: "portfolio-v1", ...keeper } }); try { await w.run(3_000); } finally { P.plan = orig; }
  const { l, s, evals } = got!; return { l, slot: s.slot as number, plan: (recs: object[] = [], asking: string[] = []): Refs => { l.recs = recs; l.settledAt.clear(); l.asking.clear(); for (const k of asking) l.asking.add(k); try { return orig.call(l, s, evals).refs; } finally { l.recs = []; l.asking.clear(); } } };
}
const ref = (slot: number, o: object) => ({ sig: "s".repeat(64), raw: Buffer.alloc(0), blockhash: "x", lastValid: 1e12, sinceMs: 0, sentMs: 1e12, kind: "ref", plan: "", keys: [], mode: null, market: "", victim: null, liqPfl: null, side: null, qty: null, slot: null, err: null, unjudged: false, uses: {}, atSlot: slot, ...o });
const of = (r: Refs, p: string) => r.flatMap((x) => x.keys).filter((k) => k.split(":")[1] === p).map((k) => Number(k.split(":")[2]));

test("one refresh transaction at a time per portfolio: none while another of its legs is on its way or being asked about; one that failed, or is probably lost, does not count", async () => {
  const h = twoOwed(), x = h.x.key, E = mkMarket(7, { realizedPool: 1n << 50n, totalPosPnl: 0n }); h.s.m.set(E.key, E); openLeg(h.s, h.x, E, SIDE.LONG, 20n); const p = await planner(h.s), other = (o: object) => p.plan([ref(p.slot, { keys: [`ref:${x}:3`], ...o })]);
  assert.equal(of(p.plan(), x).length, 1); assert.deepEqual(of(p.plan([], [`ref:${x}:3`]), x), []); assert.deepEqual(of(other({}), x), []); assert.deepEqual(of(other({ slot: p.slot + 1 }), x), [], "landed, but the read is older"); assert.equal(of(other({ slot: p.slot }), x).length, 1);
  assert.equal(of(other({ slot: p.slot - 1, err: "x" }), x).length, 1); assert.deepEqual(of(other({ atSlot: p.slot - 29 }), x), []); assert.equal(of(other({ atSlot: p.slot - 30 }), x).length, 1);
});
test("the refresh a victim waits for and an ordinary one of the same portfolio in one tick: only the first is sent, and it says what it does on each market", async () => {
  const h = paysFromD(30n), x = h.l.key, E = mkMarket(7, { realizedPool: 1n << 50n, totalPosPnl: 0n }); h.s.m.set(E.key, E); openLeg(h.s, h.l, E, SIDE.LONG, 20n); h.l.capital = 1_000_000n; move(h.s, E.key, -1n);
  const p = await planner(h.s, { policy: { refreshMinLoss: 1n } }), r = p.plan(); assert.deepEqual(of(r, x), [0]); assert.deepEqual(r.find((y) => y.keys[0] === `ref:${x}:0`)!.uses, { [h.D.key]: ["books", "draws"], [h.B.key]: ["pays"] });
  p.l.settledAt.set(`ref:${x}:0`, p.slot); const P = p.l; const set = P.settledAt.clear; P.settledAt.clear = () => {}; assert.deepEqual(of(p.plan(), x), [2], "once it is done, the ordinary one"); P.settledAt.clear = set;
});
test("two ordinary refreshes of one portfolio with cash for one of them: one goes, the other waits", async () => {
  resetKeys(); const A = mkMarket(0), B = mkMarket(1), D = mkMarket(2, { realizedPool: 1n << 50n }), s = mkState([A, B, D]), x = flat(1n << 50n); openLeg(s, x, A, SIDE.LONG, Q); openLeg(s, x, B, SIDE.LONG, Q); openLeg(s, x, D, SIDE.SHORT, 4n * Q); s.p.set(x.key, x); for (let i = 0; i < 9; i++) for (const m of [A, B, D]) move(s, m.key, -100n); // healthy: its gain on D is there to take
  for (const l of x.legs) { x.totalLockedMm -= l.lockedMm; l.lockedMm = 0n; } const loss = -unsettledPnl(A, x.legs[0]); x.capital = 1n << 50n; const rich = await planner(s); assert.equal(of(rich.plan(), x.key).length, 2);
  x.capital = loss + loss / 2n; const p = await planner(s); assert.equal(of(p.plan(), x.key).length, 1);
});
test("what a transaction on its way does on a market decides who may still go there", async () => {
  const h = losersOf([Q]), { B } = h, x = h.ls[0].key; B.insurance = 1n << 40n; B.maxFrontBps = 10_000n; const p = await planner(h.s), on = (uses: object | null, o: object = {}) => of(p.plan([ref(p.slot, { keys: [`ref:${"z"}:0`], uses, ...o })]), x).length;
  assert.equal(on({ [B.key]: ["pays"] }), 1); assert.equal(on({ [B.key]: ["books", "draws"] }), 1); assert.equal(on({ [B.key]: ["frontable"] }), 0, "a payment would let insurance front it"); assert.equal(on({ [B.key]: ["frontable"] }, { atSlot: p.slot - 30 }), 1, "probably lost"); assert.equal(on(null), 0, "nobody knows what it does");
  assert.equal(on({ [B.key]: ["frontable"] }, { slot: p.slot + 1 }), 0, "landed, not in the read"); assert.equal(on({ [B.key]: ["frontable"] }, { slot: p.slot }), 1, "in the read");
  const g = sharedPool(2, 20n), q = await planner(g.s), n = (recs: object[]) => q.plan(recs).filter((r) => g.ls.some((l) => r.keys[0].includes(l.key))).length;
  assert.equal(n([]), 2); assert.equal(n([ref(q.slot, { uses: { [g.D.key]: ["pays"] } })]), 2); assert.equal(n([ref(q.slot, { uses: { [g.D.key]: ["draws"] } })]), 0); assert.equal(n([ref(q.slot, { slot: q.slot + 1, uses: null })]), 0);
});
test("a restart keeps what each transaction does; a journal without it falls back to the accounts it names, and to every market once the bytes are gone", async () => {
  const h = losersOf([Q]), p = await planner(h.s), l = p.l, file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "uses-")), "j.json"), me = l.o.payer, A = h.A.key, tx = new Transaction({ feePayer: me.publicKey, recentBlockhash: h.B.key }).add(refreshLeg(l.o.percolator, { dex: l.o.dex, market: new PublicKey(A), portfolio: new PublicKey(h.v.key) })); tx.sign(me);
  const raw = tx.serialize().toString("base64"), sig = bs58.encode(tx.signature!), e = { ...ref(p.slot, { keys: [`ref:${h.v.key}:0`], sig, market: A }), raw }, back = (o: object) => { fs.writeFileSync(file, JSON.stringify({ v: 1, payer: me.publicKey.toBase58(), percolator: l.o.percolator.toBase58(), entries: [{ ...e, ...o }] })); l.recs = []; l.o.inflightFile = file; l.journalRestored = false; l.restoreJournal(); return l.recs[0].uses; };
  try { assert.deepEqual(back({ uses: { [A]: ["pays"] } }), { [A]: ["pays"] }); assert.deepEqual(back({ uses: undefined })[A], ["pays", "books", "draws", "short", "frontable"]); assert.equal(back({ uses: undefined, raw: "", slot: 5 }), null); } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});
test("fourteen bankrupt victims with a gain to collect: twelve collects go, each says it draws on the pool; the ones on their way take no place under the cap", async () => {
  resetKeys(); const G = 1n << 40n, A = mkMarket(0), D = mkMarket(1, { realizedPool: 1n << 50n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: 14n * G }), s = mkState([A, D]);
  for (let i = 0; i < 14; i++) { const v = flat(1n << 50n); openLeg(s, v, A, SIDE.LONG, Q); v.legs.push({ index: 1, side: SIDE.FLAT, market: D.key, marketId: D.marketId, rawBasis: 0n, entryK: 0n, posPnl: G, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: 0n, bankruptMark: 0 }); s.p.set(v.key, v); }
  for (let i = 0; i < 9; i++) move(s, A.key, -100n); for (const v of s.p.values()) v.capital = 0n;
  const p = await planner(s), first = p.plan(); assert.equal(first.length, 12); for (const r of first) assert.deepEqual(r.uses, { [D.key]: ["draws"] });
  const next = p.plan(first.map((r) => ref(p.slot, { keys: r.keys, uses: { [A.key]: ["pays"] } }))); assert.equal(next.length, 2, "the other two"); assert.ok(next.every((r) => !first.some((x) => x.keys[0] === r.keys[0])));
});
