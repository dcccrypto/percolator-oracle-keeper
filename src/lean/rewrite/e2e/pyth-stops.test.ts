/** Pools on Pyth markets in the closed dex: the same keeper marks, fills, pairs and closes there as on markets of users. Its prices have seconds, no slots: a mark is filled at the first price of the feed account that was published 12 s after it or later. */
import assert from "node:assert/strict";
import * as path from "node:path";
import * as ord from "../vendor/companions/orders.js";
import { missingPush } from "./pushworld.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import { U, test, type Feed } from "./world.js";

const T = { skip: missingPush, timeout: 600_000 }, open = (w: SeatWorld, s: Seat) => w.P(s).legs.some((l) => l.rawBasis > 0n), money = (w: SeatWorld, s: any) => { const p = w.P(s); return Number(p.capital + p.totalLockedMm + p.legs.reduce((n, l) => n + l.posPnl, 0n)) / 1e6; };
const count = (w: SeatWorld, op: number) => w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === `risk_controller:${op}`).length, 0), seat = (w: SeatWorld, s: Seat) => ord.seatFields(w.ids.risk_controller, w.get(s.seat)!), size = (w: SeatWorld, s: any) => w.P(s).legs.reduce((n, l) => n + (l.side === 1 ? l.rawBasis : -l.rawBasis), 0n);
/** a pool of $50,000 on a coin at $100; the price account gets a new price every `every` s, and tells the keeper nothing */
async function stage(usd: bigint[], o: { every?: number; terms?: any; old?: boolean; bps?: bigint; dials?: any } = {}) {
  const w = new SeatWorld(o.old ? { risk_controller: path.join(import.meta.dirname, "programs", "risk_controller_c33.so") } : {}), f = w.feed("BTC", 100n * U), k = w.launchKeeper({ env: { LEAN_RPC_PER_MIN: "600" } }), l = w.launch(f, { terms: { maxOi: 10_000n * U, tradeFeeBps: 10n, liqFeeBps: 50n, ...o.terms } }); f.live = false; w.buffer(l.market, 5_000n * U); const p = w.pool(l, 50_000n * U, o.dials);
  for (let at = 1_000; at < 3_000_000; at += (o.every ?? 20) * 1_000) w.later.push({ ms: w.ms + at, f: () => w.post(f, f.price) }); await w.run(k, 60_000, () => w.M(l.market).markPrice === 100n * U);
  const sit = (usd_: bigint, buys = true, bps = o.bps ?? 9_000n) => { const s = w.sit(p, (usd_ * U * bps) / 10_000n), r = w.fill(s, buys, (usd_ * U) / 100n); assert.ok(r.ok, `fill ${r.code}`); return s; }, all = usd.map((x) => sit(x)); await w.run(k, 40_000); return { w, f, k, l, p, all, sit };
}
/** the pool has lost so much on other days (its book, by hand) */
const lost = (w: SeatWorld, p: Pool, usd: bigint) => { const a = w.get(p.cfg)!, d = Buffer.from(a.data); d.writeBigUInt64LE(usd * U, 392); d.writeBigUInt64LE(w.M(p.l.market).markPrice, 400); d.writeBigUInt64LE(BigInt(w.slot), 408); w.set(p.cfg, d, a.owner, a.lamports); };
const fine = (w: SeatWorld, p: Pool) => { assert.equal(w.conserved(), 0n); assert.equal(w.M(p.l.market).statusName, "Active"); };

for (const every of [10, 20, 30]) test(`PY_STOP_${every} a pool that lost too much: its winners are marked and closed at a price made 12 s later, with a new price every ${every} s`, T, async (c) => {
  const s = await stage([3_000n, 3_000n, 3_000n], { every }), { w, k, p, all } = s; await w.run(k, 60_000); assert.equal(count(w, 21), 0, "a pool that is well marks nobody"); const had = all.map((x) => money(w, x)); lost(w, p, 11_000n); const at = w.slot, t = w.unix; let marked = 0n; await w.run(k, 240_000, () => { if (!marked && all.some((x) => w.get(x.seat)!.data[6] === 2)) marked = w.unix; return !all.some((x) => open(w, x)); });
  c.diagnostic(`marked after ${marked - t} s, all closed after ${w.unix - t} s (${w.slot - at} slots); ${count(w, 21)} marks, ${count(w, 16)} fills, ${k.winners.o.batch.stats.refused} refused`); assert.ok(!all.some((x) => open(w, x))); assert.ok(marked > 0n && w.unix - marked >= 12n); assert.ok(w.unix - t <= BigInt(35 + every)); assert.equal(count(w, 21), 3); assert.equal(k.winners.o.batch.stats.refused, 0);
  all.forEach((x, i) => assert.ok(Math.abs(money(w, x) - had[i]) < 1)); assert.equal(w.P(p.lp).legs.filter((x) => x.rawBasis > 0n).length, 0); fine(w, p); await w.run(k, 30_000); assert.equal(k.winners.busy, false);
});

test("PY_SILENT no new price for as long as a mark can be filled: marked again and closed when the prices are back", T, async (c) => {
  const s = await stage([5_000n]), { w, k, p, all: [him], f } = s; lost(w, p, 11_000n); await w.run(k, 60_000, () => w.get(him.seat)!.data[6] === 2); const post = w.post.bind(w); (w as any).post = (g: Feed, x: bigint) => { if (g !== f) post(g, x); }; await w.run(k, 75_000); assert.ok(open(w, him)); (w as any).post = post; await w.run(k, 200_000, () => !open(w, him)); c.diagnostic(`${count(w, 21)} marks`); assert.ok(!open(w, him)); assert.ok(count(w, 21) >= 2); fine(w, p);
});

test("PY_OWN he asks for all himself beside the pool's close: the pool's part goes by the keeper, his wish is left to him, and nothing is refused", T, async () => {
  const s = await stage([5_000n]), { w, k, p, all: [him] } = s, y = s.sit(2_000n, false); await w.run(k, 30_000); lost(w, p, 11_000n); await w.run(k, 60_000, () => w.get(him.seat)!.data[6] === 2); assert.ok(w.send([ord.askClose(p.keys, { seat: him.seat, signer: him.kp.publicKey, qty: ord.ALL })], [him.kp]).ok); await w.run(k, 90_000, () => w.get(him.seat)!.data[6] !== 2);
  assert.equal(size(w, him), 20n * U, "as much as the pool held of the other side"); assert.equal(size(w, p.lp), 0n); assert.ok(seat(w, him).askQty > 0n); assert.ok(open(w, y)); const n = w.landed.length; await w.run(k, 60_000); assert.equal(w.landed.slice(n).filter((x) => !x.ok).length, 0); assert.equal(k.winners.o.batch.stats.refused, 0); fine(w, p);
});

test("PY_FIRST he asked himself just before the pool marks him: the keeper reads the time of the pool's mark, not his, and closes the pool's part at the first price that fits", T, async (c) => {
  const s = await stage([5_000n], { every: 5 }), { w, k, p, all: [him] } = s; assert.ok(w.send([ord.askClose(p.keys, { seat: him.seat, signer: him.kp.publicKey, qty: U })], [him.kp]).ok); const his = w.unix; await w.run(k, 4_000); lost(w, p, 11_000n); let at = 0n, late = 0; await w.run(k, 60_000, () => { const d = w.get(him.seat)!.data; if (!at && d[6] === 2) { at = w.unix; late = d[7]; } return !open(w, him); });
  c.diagnostic(`asked himself, marked ${at - his} s later (byte 7: ${late}), closed ${w.unix - at} s after that; ${k.winners.o.batch.stats.refused} refused`); assert.ok(at > his && late > 150); assert.ok(!open(w, him)); assert.ok(w.unix - at >= 12n && w.unix - at <= 25n); assert.equal(k.winners.o.batch.stats.refused, 0); fine(w, p);
});

test("PY_THIN a seat against a seat, the pool holds nothing: at a jump of 8 % the thin one is closed in time and the pool takes its contracts", T, async (c) => {
  const s = await stage([], { bps: 1_300n, dials: { lLaunch: 900n, lev: [900n, 950n, 1_000n] } }), { w, k, p, f, l } = s, thin = s.sit(4_500n), rich = s.sit(4_500n, false, 9_000n), buffer = w.M(l.market).buffer; await w.run(k, 30_000); assert.equal(w.P(p.lp).legs.filter((x) => x.rawBasis > 0n).length, 0); f.price = 92n * U; w.post(f, f.price); await w.run(k, 400_000, () => !open(w, thin));
  c.diagnostic(`closed at a mark of ${Number(w.M(l.market).markPrice) / 1e6}, keeps $${money(w, thin)}; ${count(w, 22)} op 22`); assert.ok(!open(w, thin)); assert.ok(money(w, thin) > 0); assert.ok(open(w, rich)); assert.equal(size(w, p.lp), 45n * U); assert.equal(w.M(l.market).buffer, buffer); fine(w, p);
});

test("PY_TWO as many longs as shorts, and the coin goes to the threefold: no side stays worth more than half of the pool's money", T, async (c) => {
  const s = await stage([4_700n, 4_700n], { bps: 60_000n, terms: { imBps: 2_000n, mmBps: 1_000n, maxMoveBps: 40n } }), { w, k, p, l, f, all } = s; for (const x of [4_700n, 4_700n]) s.sit(x, false, 60_000n); await w.run(k, 40_000); const had = money(w, p.lp); f.price = 300n * U; await w.run(k, 2_000_000, () => w.M(l.market).markPrice >= 299n * U); await w.run(k, 40_000);
  const share = (Number(all.reduce((n, x) => n + size(w, x), 0n)) / 1e6) * (Number(w.M(l.market).markPrice) / 1e6) / money(w, p.lp); c.diagnostic(`${count(w, 23)} op 23, a side is worth ${(100 * share).toFixed(1)} % of the pool, which has ${((100 * money(w, p.lp)) / had).toFixed(1)} %`); assert.ok(count(w, 23) >= 1); assert.ok(share > 0.3 && share <= 0.52, `${share}`); fine(w, p);
});

test("PY_OLD a pool that the controller of before made has no book, and the keeper leaves it alone", T, async () => {
  const s = await stage([3_000n], { old: true }), { w, k, p, all: [him] } = s; assert.equal(w.get(p.cfg)!.data[5], 0); lost(w, p, 1_000_000n); const n = w.landed.length; await w.run(k, 60_000); assert.ok(open(w, him)); assert.equal(count(w, 21), 0); assert.equal(w.landed.slice(n).filter((x) => !x.ok).length, 0); assert.equal(k.winners.over.size, 0);
});
