/** Wallets that trade with the Core directly, not through a seat (floors.ts, percolator#457): what does the loss buffer of a launched market pay for them? On the next Core nothing; on today's as much as before. */
import assert from "node:assert/strict";
import { Keypair, Transaction } from "@solana/web3.js";
import { readPortfolio } from "../core.js";
import { check } from "../plan.js";
import { missingPush, type PushFeed } from "./pushworld.js";
import { SeatWorld } from "./seatworld.js";
import { NEXT, U, core, test, type Launched, type Trader } from "./world.js";

const T = { skip: missingPush, timeout: 600_000 }, usd = (x: bigint) => Number(x) / 1e6;
const open = (w: SeatWorld, t: Trader, m?: Launched) => w.P(t).legs.some((l) => l.rawBasis > 0n && (!m || l.market.equals(m.market))), ops = (w: SeatWorld, op: string) => w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === op).length, 0);
async function stage(o: { next: boolean; markets?: number; perMin?: number }) {
  const w = new SeatWorld(o.next ? NEXT : {}), feeds = Array.from({ length: o.markets ?? 1 }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: String(o.perMin ?? 600) } }); await w.run(k, 5_000);
  const l = feeds.map((f) => w.launchUser(f)); await w.run(k, 60_000, () => l.every((x) => w.M(x.market).markPrice > 0n)); for (const x of l) w.buffer(x.market, 5_000n * U);
  for (let at = 10_000; at < 1_500_000; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) if (f.live) { w.post(f, f.price); void w.tell(f.key); } } });
  const to = (f: PushFeed, pct: bigint) => { w.post(f, (U * pct) / 100n); void w.tell(f.key); }; return { w, k, feeds, l, to };
}

for (const [name, next] of [["NEXT", true], ["TODAY", false]] as const) for (const size of [2_000n, 5_500n, 8_000n]) test(`W_PAIR_${name}_${size} two wallets of one person against each other, $${size} at 5x, and the price falls by 30 %`, T, async (c) => {
  const { w, k, feeds: [f], l: [l], to } = await stage({ next }), a = w.trader((size * U * 21n) / 100n), b = w.trader(size * 2n * U); w.trade(l.market, a, b, size * U); await w.run(k, 60_000); const had = w.M(l.market).buffer;
  to(f, 70n); await w.run(k, 600_000, () => !open(w, a)); await w.run(k, 30_000); const paid = usd(had - w.M(l.market).buffer), left = usd(w.P(a).capital + w.P(a).totalLockedMm), no = k.floor.stats.refused;
  c.diagnostic(`the buffer paid $${paid}, the loser keeps $${left}; op 13 ${ops(w, "percolator:13")}, op 12 ${ops(w, "percolator:12")}, ${no} refused`);
  assert.ok(!open(w, a)); assert.equal(w.M(l.market).statusName, "Active"); assert.equal(w.conserved(), 0n);
  if (next) { assert.equal(paid, 0); assert.equal(ops(w, "percolator:12"), 0); assert.ok(left > 0); assert.equal(no, 0); assert.equal(k.stats.floored, 1); } else { assert.equal(k.stats.floored, 0); assert.ok(no >= 1 && no <= 6, `${no}`); assert.equal(ops(w, "percolator:12"), 1); }
});

// the ring of repin-latest-1223 (evade.ts): he brings a market of his own down first, which takes all of his free money, and then ours falls
for (const size of [2_000n, 5_500n, 8_000n]) test(`W_RING_${size} the loser's free money is gone in a market of his own before ours falls: $${size} at 5x`, T, async (c) => {
  const { w, k, feeds: [f, g], l: [ours, his], to } = await stage({ next: true, markets: 2 }), free = size / 5n, t = w.trader(((size * 21n) / 100n + free) * U), s = w.trader(size * 4n * U), s2 = w.trader(20_000n * U);
  w.trade(ours.market, t, s, size * U); w.trade(his.market, t, s2, free * 5n * U); await w.run(k, 60_000); const had = w.M(ours.market).buffer, own = w.M(his.market).buffer;
  to(g, 50n); await w.run(k, 600_000, () => !open(w, t, his)); assert.ok(open(w, t, ours)); await w.run(k, 30_000); const p = w.P(t), l = p.legs.find((x) => x.market.equals(ours.market))!; const lock = Number(l.lockedMm) / Number(l.cachedMm), rest = usd(p.capital);
  to(f, 70n); await w.run(k, 600_000, () => !open(w, t)); await w.run(k, 30_000); const paid = usd(had - w.M(ours.market).buffer);
  c.diagnostic(`before ours fell: ${lock.toFixed(2)} of the margin locked, $${rest} free; our buffer paid $${paid}, his own $${usd(own - w.M(his.market).buffer)}; op 13 ${ops(w, "percolator:13")}, op 12 ${ops(w, "percolator:12")}`);
  assert.ok(!open(w, t)); assert.equal(paid, 0); assert.equal(own - w.M(his.market).buffer, 0n); assert.equal(w.conserved(), 0n);
});

for (const [name, next] of [["NEXT", true], ["TODAY", false]] as const) test(`W_CROWD_${name} 80 wallets with $20 each fall under the floor together with a full market, 60 requests a minute: the seats are closed in time, and the wallets get no more than their allowance`, T, async (c) => {
  const { w, k, feeds: [f], l: [l], to } = await stage({ next, perMin: 60 }), p = w.pool(l, 130_000n * U), seats = Array.from({ length: 16 }, () => { const s = w.sit(p, (500n * U * 2_165n) / 10_000n), r = w.fill(s, true, 500n * U); assert.ok(r.ok, `fill ${r.code}`); return s; }), b = w.trader(10_000n * U);
  const many = Array.from({ length: 80 }, () => { const t = w.trader((20n * U * 21n) / 100n); w.trade(l.market, t, b, 20n * U); return t; }); await w.run(k, 90_000); const had = w.M(l.market).buffer, of = new Set(seats.map((s) => s.pfl.toBase58())), t0 = w.ms, n0 = w.landed.length, on = (t: { pfl: Trader["pfl"] }) => w.P(t as Trader).legs.some((x) => x.rawBasis > 0n);
  to(f, 70n); await w.run(k, 600_000, () => !seats.some(on)); const seconds = (w.ms - t0) / 1000; await w.run(k, 400_000, () => !many.some(on)); const s = k.floor.stats, asked = s.sent + s.refused + s.noVerdict, min = (w.ms - t0) / 60_000, paid = usd(had - w.M(l.market).buffer);
  const hit = (op: string) => w.landed.slice(n0).filter((x) => x.ok && x.ops.includes(op) && x.keys.some((y) => of.has(y))).length; c.diagnostic(`seats closed after ${seconds} s, all after ${(min * 60).toFixed(0)} s; ${asked} transactions for wallets, ${k.stats.floored} closed by op 13; the buffer paid $${paid}`);
  assert.ok(!seats.some(on)); assert.ok(!many.some(on)); assert.equal(hit("percolator:13"), 0, "a seat is closed against its pool"); assert.equal(hit("percolator:12"), 0); assert.ok(seconds <= 80, `${seconds}`); assert.ok(asked <= 6 * min + 4, `${asked} in ${min} minutes`); assert.ok(paid <= (next ? 5 : 10), `$${paid}`); if (next) assert.ok(k.stats.floored > 0);
});

// the second market is one that anybody made, or one of ours whose pushers are silent
for (const [name, ours] of [["THEIRS", false], ["OURS", true]] as const) test(`W_OLD_${name} he owes more than he has in a second market whose price is old, so neither the refresh nor Op 12 works on him, and then ours falls: ${ours ? "a market that we serve is not ended for that" : "that market is wound down first, and our buffer pays nothing"}`, T, async (c) => {
  const { w, k, feeds: [f, g], l: [a, b], to } = await stage({ next: true, markets: ours ? 2 : 1 }), P = w.ids.percolator, size = 2_000n, t = w.trader(((size * 21n) / 100n + 200n) * U), s = w.trader(20_000n * U), s2 = w.trader(20_000n * U), other = Keypair.generate(), key = ours ? b.market : other.publicKey; let p = 100n * U;
  const say = () => w.must([core.updateOracle(P, { market: key, oracle: w.owner.publicKey, price: p })], [w.owner]);
  if (!ours) { w.must(core.createMarketIxs(P, { dex: w.dex.publicKey, payer: w.admin.publicKey, market: key, mint: w.mint, oracleAuth: w.owner.publicKey, terms: { imBps: 1_000n, mmBps: 500n, liqFeeBps: 50n, tradeFeeBps: 0n, maxMoveBps: 80n, maxOi: 1_000_000n * U, maxStaleness: 100n, minMm: 1_000n, fundingCfg: 0n, maxFrontBps: 0n, rewardRecipient: w.admin.publicKey, insuranceAuth: null, bufferAuth: null, rentTo: w.admin.publicKey } }), [other]); w.pass(800); say(); }
  w.trade(a.market, t, s, size * U); if (ours) w.trade(key, t, s2, 900n * U); else w.trade(key, t, s2, 15n * U); await w.run(k, 60_000); const had = w.M(a.market).buffer;
  const state = () => check(readPortfolio(t.pfl, w.get(t.pfl)!.data), new Map([a.market, key].map((m) => [m.toBase58(), w.M(m)])), BigInt(w.slot)).state; // (just so much that his lock there covers it once that market has ended: then he is not broke any more, and Op 12 is refused)
  if (ours) {
    w.fault = (m, x) => { if (m === "sendTransaction" && Transaction.from(x[0]).instructions.some((i) => i.programId.equals(P) && (i.data[0] === 12 || i.data[0] === 13))) throw new Error("fetch failed"); return undefined; };
    to(g, 50n); await w.run(k, 400_000, () => w.M(key).markPrice <= (U * 51n) / 100n); g.live = false; w.pass(9_200 * 400) /* (twice the life of a price) */; w.fault = () => undefined; for (let at = 0; at < 600_000; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { w.post(f, f.price); void w.tell(f.key); } });
  } else { for (let i = 0; i < 60 && state() !== "broke"; i++) { w.pass(800); p -= p / 130n; say(); } w.pass(60_000); } // (in one go, so nobody closes him there while its price is young)
  const broke = state(); to(f, 70n); await w.run(k, ours ? 90_000 : 400_000, () => !open(w, t, a)); const paid = usd(had - w.M(a.market).buffer);
  c.diagnostic(`he is ${broke}; the buffer paid $${paid}; op 14 ${ops(w, "percolator:14")}, op 13 ${ops(w, "percolator:13")}, op 12 ${ops(w, "percolator:12")}; the second market is ${w.M(key).statusName}`);
  assert.equal(broke, "broke"); assert.equal(w.M(a.market).statusName, "Active"); assert.equal(w.conserved(), 0n); if (ours) { assert.equal(w.M(key).statusName, "Active"); assert.equal(ops(w, "percolator:14"), 0); } else { assert.ok(!open(w, t, a)); assert.equal(paid, 0); assert.equal(w.M(key).statusName, "WindDown"); }
});

test("W_LP a pool under the floor is not closed by Op 13: its winners are (ops 21 and 16)", T, async () => {
  const { w, k, l: [l], to, feeds: [f] } = await stage({ next: true }), a = w.trader(420n * U), b = w.trader(4_000n * U); w.trade(l.market, a, b, 2_000n * U); await w.run(k, 30_000);
  const rcs = k.controllers.rcs, list = rcs.values.bind(rcs); (rcs as any).values = () => [...list(), { lp: a.pfl }].values(); to(f, 70n); await w.run(k, 600_000, () => !open(w, a)); assert.equal(k.stats.floored, 0); assert.equal(ops(w, "percolator:12"), 1);
});

test("W_SEAT a short in a seat, a pool without the money to take him over, and the price rises by 25 %: Op 22 can not close him, so Op 13 does it under the floor, and the buffer pays nothing", T, async (c) => {
  const { w, k, feeds: [f], l: [l], to } = await stage({ next: true }), p = w.pool(l, 130_000n * U), sit = (size: bigint, bps: bigint, buys: boolean) => { const s = w.sit(p, (size * U * (bps + 115n)) / 10_000n), r = w.fill(s, buys, size * U); assert.ok(r.ok, `fill ${r.code}`); return s; };
  sit(2_000n, 6_000n, true); const him = sit(500n, 2_050n, false), key = him.pfl.toBase58(); (k as any).stop = async () => {}; /* (its winners would be closed first) */ await w.run(k, 20_000);
  const a = w.get(p.lp.pfl)!, d = Buffer.from(a.data); d.writeBigUInt64LE(150n * U, core.PflOff.capital); w.set(p.lp.pfl, d, a.owner, a.lamports); await w.run(k, 20_000); const had = w.M(l.market).buffer, n0 = w.landed.length;
  const on = () => w.P(him as any).legs.some((x) => x.rawBasis > 0n); to(f, 125n); await w.run(k, 400_000, () => !on()); const paid = usd(had - w.M(l.market).buffer), hit = (op: string) => w.landed.slice(n0).filter((x) => x.ok && x.ops.includes(op) && x.keys.includes(key)).length;
  c.diagnostic(`seat closed by: op 22 ${hit("risk_controller:22")}, op 13 ${hit("percolator:13")}, op 12 ${hit("percolator:12")}; the buffer paid $${paid}, he keeps $${usd(w.P(him as any).capital + w.P(him as any).totalLockedMm)}`);
  assert.ok(!on()); assert.equal(hit("percolator:13"), 1); assert.equal(paid, 0);
});
