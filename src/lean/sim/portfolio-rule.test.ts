// The keeper on a Core with the portfolio health test (coreRules portfolio-v1): what it sends, in which order, and that a victim an unpaid gain keeps healthy is neither forced nor forgotten.
// The rule itself is checked against the real programs in ../portfolio-rule.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SIDE, STATUS, flat, mkMarket, mkState, move, openLeg, resetKeys, shavedVictim, taker, type MktState, type State } from "./chain.js";
import { World, type Rev, type WorldOpt } from "./world.js";
import { cloneMkt, clonePfl, simSettleLeg, unsettledPnl } from "../vendor/percolator-cli/lean/index.js";
import { LeanLiquidator } from "../liquidation.js";
import { txDefaults } from "../tx.js";
import { laneOf } from "../keepalive-fetch.js";

const rev: Rev = { name: "head", LeanLiquidator, txDefaults, laneOf }, NEW = { rules: "portfolio-v1" as const, keeper: { coreRules: "portfolio-v1" } };
const net = { latency: () => 40, land: () => 2 };
const run = (s: State, ms: number, o: Partial<WorldOpt> = {}) => { const p = taker(4_000_000_000_000n); s.p.set(p.key, p); return new World({ rev, st: s, takers: [p.key], net, ...o }).run(ms); };
const liqs = (w: World) => w.served.map((x) => [x.victim, x.market, x.mode]);
const Q = 1_000_000n;
/** A falls 9 % (the victim is long: under water there) and B falls 9 % (it is short: a gain). B's pool and insurance are empty and others are owed too, so the gain is not paid. */
function hedged(o: { loserCapital?: bigint; loserQty?: bigint; buffer?: bigint } = {}) {
  resetKeys(); const none = { realizedPool: 0n, insurance: 0n, insFronted: 0n, maxFrontBps: 0n, totalPosPnl: 50_000_000_000_000n };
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

test("thirty losers of a held victim's gain: never more than 4 extra refreshes in one tick, and all get their turn", async (t) => {
  const { s, B } = hedged({ loserQty: 2n }), keys = new Set<string>(); for (let i = 0; i < 30; i++) { const x = flat(1n << 50n); openLeg(s, x, B, SIDE.LONG, 20n); x.legs[0].entryK += 1_000_000_000n; x.legs[0].lastRefreshSlot = 1n; s.p.set(x.key, x); keys.add(x.key); }
  const P = LeanLiquidator.prototype as any, orig = P.settleLosers, per: number[] = [], seen = new Set<string>(); t.after(() => { P.settleLosers = orig; });
  P.settleLosers = function (...a: unknown[]) { const r = orig.apply(this, a); per.push(r.length); for (const x of r) seen.add(x.eval.portfolio); return r; };
  await run(s, 60_000, NEW); assert.equal(Math.max(...per), 4); assert.ok([...keys].every((k) => seen.has(k)), `${seen.size} of 30`);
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
