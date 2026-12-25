/** many traders in one transaction (pack.ts): that they fit, that the arithmetic is the program's one after the other, and how long a large round takes to work out. No program; e2e/many.test.ts runs the same on the real ones */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { SLOT, account, bench, chainOf, keyOfAccount as K, payer, pins } from "./fixtures/fixture.js";
import { Batcher } from "./batch.js";
import { Bucket, MarketBudgets } from "./budget.js";
import { TX_MAX, keyOf, readMarket, readPortfolio, txSize, type Mkt, type Pfl } from "./core.js";
import { Liquidator } from "./liquidator.js";
import { CloseBatch, RefreshBatch, TakeBatch, costOf, cuLimit, type Env } from "./pack.js";
import { check, freeCapital, type Check, type Markets, type Want } from "./plan.js";
import { marketsOf, simulateRefresh } from "./vendor/core2/index.js";

const U = 1_000_000n, M0 = K("market").toBase58(), base = readMarket(M0, account("market").data), form = readPortfolio(K("long"), account("long").data), slot = BigInt(SLOT) + 1n, name = () => Keypair.generate().publicKey.toBase58();
const names = [M0, ...Array.from({ length: 199 }, name)], market = (i: number): Mkt => ({ ...base, key: names[i], marketId: base.marketId + BigInt(i), markPrice: 100n * U, status: 0, lastOracleSlot: BigInt(SLOT), oiLong: base.oiLong * 1_000_000n, rawBasisLong: base.rawBasisLong * 1_000_000n, oiShort: base.oiShort * 1_000_000n, rawBasisShort: base.rawBasisShort * 1_000_000n, buffer: 1_000_000n * U, insurance: base.insurance + 1_000_000n * U, activeLegs: 1_000_000n });
const all: Markets = new Map(names.map((k, i) => [k, market(i)])), units = (m: Mkt, usd: number) => (BigInt(Math.round(usd * 1e4)) * m.rawBasisLong) / m.oiLong;
/** a portfolio with so many dollars long on each of these markets, and `has` % of all that as money; below the margin when that is less than what the terms ask */
const trader = (on: number[], usd: number, has: number, key = name()): Pfl => { const ms = [...on].sort((a, b) => a - b).map((i) => all.get(names[i])! as Mkt); return { ...form, key, capital: BigInt(Math.round(usd * on.length * has * 1e4)), totalLockedMm: 0n, totalMm: 0n, totalIm: 0n, legs: ms.map((m, index) => ({ ...form.legs[0], index, side: 1, marketId: m.marketId, market: keyOf(m.key), rawBasis: units(m, usd), entryK: m.kLong, posPnl: 0n, lockedMm: 0n })) } as Pfl; };
const mm = Number(base.mmBps) / 100, short = mm * 0.8, env: Env = { pins: pins(), payer: payer.publicKey, slot }, ours = (usd = 1e6): Pfl => ({ ...form, key: name(), owner: payer.publicKey, capital: BigInt(usd) * U, totalLockedMm: 0n, totalMm: 0n, totalIm: 0n, legs: [] } as unknown as Pfl);
/** the same money, locked in equal parts for each position: every one of them is short */ const even = (p: Pfl): Pfl => { const n = BigInt(p.legs.length), part = p.capital / n; return { ...p, capital: 0n, totalLockedMm: part * n, legs: p.legs.map((l) => ({ ...l, lockedMm: part })) } as Pfl; };
const judged = (p: Pfl, m: Markets = all): Check => check(p, m, slot), wants = (c: Check): Want[] => c.risk.map((l) => ({ market: l.market }));
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

test("how many fit: 16 with one market, and never fewer than the share that the schedule counts for them says", (c) => {
  const said: string[] = [];
  for (const n of range(8).map((i) => i + 1)) {
    const t = new TakeBatch(env, all, 16, ours()); let k = 0; for (; k < 20; k++) { const x = judged(even(trader(range(n), 1_000, short))); assert.equal(x.state, "takeover"); assert.equal(x.risk.length, n); const p = t.plan(x, wants(x), 0n); if (typeof p === "string" || p.wants.length < n) break; t.add(p); }
    const cost = costOf("take", n, n); said.push(`${n}: ${k} (${t.parts.reduce((a, p) => a + p.service.takes.length, 0)})`); assert.ok(k >= Math.floor(1 / cost) || cost > 1, `${n} markets: ${k} fit, the share is ${cost}`); assert.ok(k === 0 || (txSize(t.ixs, payer.publicKey) <= TX_MAX && cuLimit(t.cu) < 1_400_000)); if (n === 1) assert.equal(k, 16);
    for (const kind of ["close", "refresh"] as const) { const b = kind === "close" ? new CloseBatch(env, all, 24) : new RefreshBatch(env, all, 24); let j = 0; for (; j < 30; j++) { const x = judged(trader(range(n), 1_000, kind === "close" ? 0 : 50)), r = kind === "close" ? (b as CloseBatch).add({ ...x, p: { ...x.p, legs: x.p.legs.map((l) => ({ ...l, posPnl: -U })) } as Pfl }, []) : (b as RefreshBatch).add(x); if (r !== true) { assert.equal(r, "full"); break; } } assert.ok(j >= Math.min(24, Math.floor(1 / costOf(kind, n))), `${kind} ${n}: ${j}`); }
  } c.diagnostic(`traders in one transaction (takeovers), by number of markets: ${said.join(", ")}`);
});
test("one after the other: every trader is back at his margin, our portfolio holds the sum, and what is left of its money is what the plan says", () => {
  const t = new TakeBatch(env, all, 16, ours(20_000)), people = range(9).map((i) => trader([i % 3], 500 + 300 * i, short)); let sum = 0n; for (const p of people) { const c = judged(p), x = t.plan(c, wants(c), 0n); assert.notEqual(typeof x, "string", String(x)); if (typeof x === "string") return; t.add(x); for (const y of x.service.takes) sum += y.contracts; const after = check(x.service.loser as Pfl, x.service.markets, slot); assert.equal(after.state, "ok", after.state); assert.ok(after.p.legs[0].rawBasis > 0n); }
  assert.ok(sum > 0n); assert.equal(t.taker.legs.length, 3); assert.equal(t.uses, freeCapital(t.before) - freeCapital(t.taker)); assert.ok(t.opens); assert.equal(check(t.taker, t.markets, slot).state, "ok"); assert.ok(simulateRefresh(t.taker, t.markets, slot).ok); assert.equal(marketsOf(t.taker).length, 3);
});
test("our money is a limit for the whole transaction: what does not fit any more is refused with a reason, and nothing before it changes", () => {
  const t = new TakeBatch(env, all, 16, ours(150)); let n = 0, why = ""; for (; n < 16; n++) { const c = judged(trader([0], 2_000, short)), p = t.plan(c, wants(c), 0n); if (typeof p === "string") { why = p; break; } t.add(p); } assert.ok(n > 0 && n < 16, `${n}`); assert.ok(why.length > 0); assert.equal(t.parts.length, n); assert.ok(freeCapital(t.taker) >= 0n);
});
test("a round with 5,000 portfolios in 200 markets and 1,500 of them in trouble is worked out in 0.3 s (1 s is allowed here: CI machines), and hands over what the budget allows", async (c) => {
  const b = bench(); let sims = 0, perRound: number[] = []; const chain = chainOf({ sendRawTransaction: () => { sims++; return "sig"; } }, b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: b.now, log: b.log, name: "T", max: 6 }), own = range(2).map(() => ({ ...trader([0, 1, 2], 100, 1e6), owner: payer.publicKey }) as Pfl), theirs = [ours(), ours()], key = (p: Pfl): PublicKey => keyOf(p.key);
  const l = new Liquidator({ pins: pins({ official: range(3).map((i) => ({ symbol: `M${i}`, market: keyOf(names[i]), cfg: K("relay"), oracle: "relay" as const })) }), chain, batch, budgets: new MarketBudgets(b.now), payer: payer.publicKey, takers: [...own, ...theirs].map(key), userTakers: new Set(theirs.map((x) => x.key)), userPurse: new Bucket(6_000, 6_000, b.now), live: true, now: b.now, log: b.log, userCap: 1_000n * U });
  const people = range(5_000).map((i) => trader(i % 2 ? [i % 3] : range(1 + (i % 4)).map((j) => (i * 7 + j * 31) % 200).filter((x, n, a) => a.indexOf(x) === n), 200 + (i * 37) % 5_000, i % 10 < 3 ? short : 40)), rows = new Map([...people, ...own, ...theirs].map((p) => [p.key, { p, slot: SLOT, readMs: 0 }]));
  const served = new Map(range(200).map((i) => [names[i], { key: names[i], market: keyOf(names[i]), name: `M${i}`, official: i < 3, halted: false, maxSourceAge: 60n, maxConfBps: 100n, push: false, sources: [] }])), book = { rows, again: () => {}, on: (s: ReadonlySet<string>) => [...rows.values()].filter((x) => x.p.legs.some((g) => s.has(g.market.toBase58()))) };
  const r = { markets: all, served, slot: SLOT, feeds: new Map(names.map((k) => [k, { price: 100n * U, ageS: 1n }])), book, users: true, most: 25, own: 25, slots: 5 } as any; chain.slot = SLOT; l.act(r); await l.quiet(); const times: number[] = []; for (let i = 0; i < 3; i++) { r.slot += 60; for (const x of rows.values()) x.slot = r.slot; chain.slot = r.slot; const mk = new Map([...all].map(([k, m]) => [k, { ...m, lastOracleSlot: BigInt(r.slot) }])); r.markets = mk; const t = performance.now(); l.act(r); times.push(performance.now() - t); const had = sims; await l.quiet(); perRound.push(sims - had); }
  c.diagnostic(`${times.map((x) => x.toFixed(0)).join(", ")} ms; ${l.stats.inTrouble} in trouble, ${l.stats.unserved} wait, ${perRound} transactions`); assert.ok(l.stats.inTrouble >= 1_400, `${l.stats.inTrouble}`); assert.ok(sims >= 25 && sims <= 4 * 25 + 24, `${sims}`); assert.ok(Math.min(...times) < 1_000, `${times}`);
});
