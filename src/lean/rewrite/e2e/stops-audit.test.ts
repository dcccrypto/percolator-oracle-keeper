/** Attempts of an independent reader (25 Dec 2026) to delay or to stall the closing of winners. Each failed before its fix. The slots are counted from the round in which the keeper sees that the pool is over its line. */
import assert from "node:assert/strict";
import { Transaction } from "@solana/web3.js";
import { STATUS, startWindDown } from "../vendor/core2/index.js";
import { missingPush, type PushFeed } from "./pushworld.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import { U, core, test } from "./world.js";
import { gate } from "./limits.js";

const T = { skip: missingPush, timeout: 900_000 }, /** 15 until a mark may be filled, a post every 25, and the way there and back */ MOST = 60, open = (w: SeatWorld, s: Seat) => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n);
const count = (w: SeatWorld, op: number) => w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === `risk_controller:${op}`).length, 0), marked = (w: SeatWorld, s: Seat) => w.get(s.seat)!.data[6] === 2;
const has = (w: SeatWorld, raw: Buffer, op: number) => Transaction.from(raw).instructions.filter((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === op);
const seat = (w: SeatWorld, p: Pool, size: bigint, buys = true, bps = 9_000n) => { const s = w.sit(p, (size * U * bps) / 10_000n), r = w.fill(s, buys, size * U); assert.ok(r.ok, `fill ${r.code}`); return s; };
async function stage(usd: bigint[], o: { perMin?: number; post?: () => boolean } = {}) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: String(o.perMin ?? 600) } }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 50_000n * U), all = usd.map((x) => seat(w, p, x));
  for (let at = 10_000; at < 4_000_000; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { if (o.post?.() === false) return; for (const x of w.feeds) if (x.live) { w.post(x, x.price); void w.tell(x.key); } } });
  await w.run(k, 40_000); const to = (g: PushFeed, pct: bigint) => { w.post(g, (U * pct) / 100n); void w.tell(g.key); }; let at = 0; const name = l.market.toBase58();
  /** slots until nobody of `who` is open any more */ const until = async (who: readonly Seat[]) => { await w.run(k, 1_500_000, () => { if (!at && k.winners.over.has(name)) at = w.slot; return !who.some((x) => open(w, x)); }); assert.ok(at && !who.some((x) => open(w, x))); return w.slot - at; }; return { w, f, k, l, p, all, to, until };
}

for (const [pools, n] of [[4, 40], [8, 100]]) test(`B_POOLS_${pools}_${n} ${pools} larger pools of others with ${n} winners each cross the line in the same moment: ours does not wait behind them`, T, async (c) => {
  const s = await stage([2_250n, 2_250n]), { w, k, all, to } = s, feeds: PushFeed[] = []; for (let i = 0; i < pools; i++) { const f = w.pushFeed(`X${i}`, U), l = w.launchUser(f); feeds.push(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 57_300n * U); for (let j = 0; j < n; j++) seat(w, p, 5_200n / BigInt(n)); }
  await w.run(k, 60_000); to(s.f, 500n); for (const f of feeds) to(f, 500n); const slots = await s.until(all); c.diagnostic(`closed after ${slots} slots; ${count(w, 21)} marked, ${count(w, 16)} filled in all`); assert.ok(slots <= MOST, `${slots}`);
});

test("B_ORDER five pools over the line and places for two: each has its turn, not the two largest every time", T, async (c) => {
  const s = await stage([2_250n, 2_250n]), { w, k, to } = s, feeds: PushFeed[] = []; (k as any).stop = async () => {}; for (let i = 0; i < 4; i++) { const f = w.pushFeed(`X${i}`, U), l = w.launchUser(f); feeds.push(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 57_300n * U); for (let j = 0; j < 20; j++) seat(w, p, 260n); }
  await w.run(k, 60_000); for (const f of [s.f, ...feeds]) to(f, 500n); const sys = k as any, plan = () => k.winners.plan(sys.pooled(w.slot), k.markets, k.book.rows, (p) => k.seats.get(p), w.slot, 2); await w.run(k, 1_500_000, () => { plan(); return k.winners.over.size === 5; }); (k.winners as any).turn.clear();
  const served = [1, 2, 3].map((n) => { const l = k.winners.plan(sys.pooled(w.slot), k.markets, k.book.rows, (p) => k.seats.get(p), w.slot + n, 2); return new Set(l.map((x) => x.group)); }); c.diagnostic(`pools in each of three rounds: ${served.map((x) => x.size)}`); assert.equal(new Set(served.flatMap((x) => [...x])).size, 5);
});

test("B_BEHIND a node that is behind shows a marked seat as not marked: the mark is not forgotten, and nobody is asked for twice", T, async () => {
  const s = await stage([2_250n]), { w, k, all: [him] } = s, sys = k as any; s.to(s.f, 500n); await w.run(k, 1_500_000, () => sys.winners.marked.get(him.pfl.toBase58())?.since != null);
  const a = w.get(him.seat)!, data = Buffer.from(a.data); data[6] = 1; const x = sys.winners.marked.get(him.pfl.toBase58()), filled = k.winners.stats.filled; k.winners.use(new Map([[him.seat.toBase58(), { ...a, data, slot: x.seen - 1 }]]) as any, [], w.slot); assert.ok(sys.winners.marked.has(him.pfl.toBase58())); assert.equal(k.winners.stats.filled, filled);
  await s.until([him]); assert.equal(count(w, 21), 1); assert.equal(k.winners.o.batch.stats.refused, 0);
});

test("B_LARGE after a restart the seats of a pool are looked up by size: a large winner does not wait behind 150 small ones, and one who has left is not asked for", T, async () => {
  const s = await stage(Array(150).fill(12n)), { w, k, p } = s, him = seat(w, p, 1_500n); await w.run(k, 60_000); const sys = k as any, rows = k.book.on(new Set(k.served.keys())); (k.seats.of as Map<string, unknown>).clear();
  const near = new Set(rows.filter((r) => (k.book.constructor as any).near(r.p, k.markets)).map((r) => r.p.key)); assert.ok(!near.has(him.pfl.toBase58())); const first = sys.wants(rows).owners.filter((x: { key: string }) => !near.has(x.key) && x.key !== p.lp.pfl.toBase58())[0]; assert.equal(first.key, him.pfl.toBase58());
  await w.run(k, 60_000); s.to(s.f, 500n); const plan = () => k.winners.plan(sys.pooled(w.slot), k.markets, k.book.rows, (x) => k.seats.get(x), w.slot).map((i) => i.key); sys.stop = async () => {}; await w.run(k, 1_500_000, () => { plan(); return k.winners.over.size > 0; }); assert.equal(plan()[0], `ask:${him.pfl.toBase58()}`); k.book.rows.get(him.pfl.toBase58())!.none = true; assert.ok(!plan().includes(`ask:${him.pfl.toBase58()}`)); assert.ok(plan().length > 0);
});

test("B_BUST the buffer of a market runs out while its winners are marked, so the program ends it at once: their marks are forgotten, and nothing keeps the keeper fast", T, async () => {
  const s = await stage([1_500n, 1_500n]), { w, k, all, l } = s, sys = k as any; s.to(s.f, 500n); await w.run(k, 1_500_000, () => all.every((x) => marked(w, x)) && sys.winners.marked.size === 2);
  const key = l.market.toBase58(), ended = new Map([...k.markets].map(([m, x]) => [m, m === key ? { ...x, status: STATUS.WINDDOWN } : x])), plan = (after: number) => k.winners.plan(sys.pooled(w.slot), ended as any, k.book.rows, (p) => k.seats.get(p), w.slot + after); assert.equal(plan(400).length, 0); assert.equal(sys.winners.marked.size, 0); assert.equal(k.winners.busy, false);
});

// (their loss books are written, so that all of them cross in the same moment)
for (const perMin of [600, 60]) test(`B_TINY_${perMin} 30 small pools of a stranger cross the line together with ours, which has 24 winners: ours does not wait for all of them`, T, async (c) => {
  const s = await stage(Array(24).fill(190n), { perMin }), { w, k, p, all } = s, pools: Pool[] = [p]; for (let i = 0; i < 30; i++) { const f = w.pushFeed(`X${i}`, U), l = w.launchUser(f); w.pass(400); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 100n * U); const q = w.pool(l, 1_000n * U); pools.push(q); for (let j = 0; j < 8; j++) seat(w, q, 11n); }
  const lost = (bps: bigint) => { for (const q of pools) { const a = w.get(q.cfg)!, d = Buffer.from(a.data), lp = w.P(q.lp); d.writeBigUInt64LE(((lp.capital + lp.totalLockedMm) * bps) / 10_000n, 392); w.set(q.cfg, d, a.owner, a.lamports); } }; lost(1_500n); await w.run(k, 120_000); assert.equal(k.winners.over.size, 0); lost(2_400n);
  const slots = await s.until(all); c.diagnostic(`closed after ${slots} slots`); assert.ok(slots <= MOST, `${slots}`);
});

test("B_PACE while a mark is on its way the rounds stay fast, also when no price moves", T, async () => {
  const s = await stage([1_000n]), { w, k } = s, rounds = async () => { const n = k.stats.rounds; await w.run(k, 60_000); return k.stats.rounds - n; }, calm = await rounds(); Object.defineProperty(k.winners, "busy", { get: () => true, set: () => {} }); const busy = await rounds(); assert.ok(busy >= 2 * calm, `${calm} rounds a minute, ${busy} while busy`);
});

test("B_MANY one pool with 100 winners: all are closed", T, async (c) => { const s = await stage(Array(100).fill(45n)); s.to(s.f, 500n); const slots = await s.until(s.all); c.diagnostic(`${slots} slots`); assert.ok(slots <= 60, `${slots}`); });

test("B_MANYBAD 100 larger winners whom the program refuses to mark, whatever the reason: the others are closed all the same", T, async (c) => {
  const s = await stage([...Array(100).fill(44n), ...Array(6).fill(30n)]), { w, all } = s, bad = new Set(all.slice(0, 100).map((x) => x.seat.toBase58())); let no = 0;
  w.fault = (m, a) => { if (m !== "sendTransaction" && m !== "simulateTransaction") return undefined; const t = a[0], tx = t instanceof Transaction ? t : Buffer.isBuffer(t) ? Transaction.from(t) : null, i = tx ? tx.instructions.findIndex((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 21 && x.keys.some((y) => bad.has(y.pubkey.toBase58()))) : -1; if (i < 0) return undefined; no++; throw Object.assign(new Error(`Transaction simulation failed: Error processing Instruction ${i}: custom program error: 0x41f`), { logs: [] }); };
  s.to(s.f, 500n); const slots = await s.until(all.slice(100)); c.diagnostic(`${slots} slots, ${no} refused`); assert.ok(no > 0); assert.ok(slots <= 100, `${slots}`);
});

test("B_MIXED the twelve largest winners were refused: the others share the first transactions with them, not the ones after them", T, async () => {
  const s = await stage([...Array(12).fill(300n), ...Array(12).fill(75n)]), { w, k, all } = s, its = k as any; its.stop = async () => []; s.to(s.f, 500n); await w.run(k, 1_500_000, () => k.winners.over.size > 0); const no = new Set(all.slice(0, 12).map((x) => `ask:${x.pfl.toBase58()}`)), batch = k.winners.o.batch, was = batch.refusals.bind(batch);
  const plan = () => k.winners.plan(its.pooled(w.slot), k.markets, k.book.rows, (p) => its.seats.get(p), w.slot, 1).filter((i) => i.key.startsWith("ask:")), n = plan().length; assert.ok(n > 1 && n < 24, `${n}`); assert.ok(plan().every((i) => no.has(i.key)) || n > 12, "the largest first"); (batch as any).refusals = (key: string) => (no.has(key) ? 1 : was(key)); const l = plan(); assert.ok(l.filter((i) => !no.has(i.key)).length > n / 2, `${l.filter((i) => !no.has(i.key)).length} of ${n}`); assert.ok(l.some((i) => no.has(i.key)));
});

test("B_GONE seats that the last list does not show are read again before they are asked for", T, async () => {
  const s = await stage(Array(20).fill(225n)), { w, k, all } = s; (k as any).stop = async () => []; s.to(s.f, 500n); await w.run(k, 1_500_000, () => k.winners.over.size > 0); assert.ok(k.winners.over.size); const its = k as any, pools = its.pooled(w.slot), asks = () => k.winners.plan(pools, k.markets, k.book.rows, (p) => its.seats.get(p), w.slot, 60).filter((i) => i.key.startsWith("ask:")).map((i) => i.key.slice(4));
  const gone = all.slice(0, 19).map((x) => x.pfl.toBase58()), last = all[19].pfl.toBase58(); assert.equal(asks().length, 20); for (const x of gone) k.book.rows.get(x)!.lost = true; assert.deepEqual(asks(), [last]); const must = new Set(k.winners.wants(pools, k.markets, k.book.rows, w.slot).must.map((x) => x.toBase58())); assert.ok(gone.every((x) => must.has(x))); assert.ok(!must.has(last)); await w.run(k, 3_000); assert.equal(asks().length, 20, "the list was short: they are there");
  // his seat already says that he is filled, and the read of his account is older than that: he is not asked for once more
  (k.winners as any).filled.set(last, k.book.rows.get(last)!.slot); assert.ok(!asks().includes(last)); assert.equal(asks().length, 19); k.book.rows.get(last)!.slot++; assert.equal(asks().length, 20);
});

test("B_FRONT somebody marks the smallest seat of each of our lists right before it lands, so the list fails", T, async (c) => {
  const s = await stage([1_000n, 1_000n, 1_000n, 1_000n, 100n, 90n, 80n, 70n]), { w, all } = s, send = w.accept.bind(w); let n = 0; w.accept = (raw: Buffer) => { const x = has(w, raw, 21); if (x.length > 1 && w.send([x.at(-1)!]).ok) n++; return send(raw); };
  s.to(s.f, 500n); const slots = await s.until(all.slice(0, 4)); c.diagnostic(`the four large ones closed after ${slots} slots; ${n} marked by the stranger`); assert.ok(n >= 3); assert.ok(slots <= 75, `${slots}`);
});

test("B_LOST the first two transactions with marks do not get through: they are sent again after 8 slots", T, async (c) => {
  const s = await stage([2_250n, 2_250n]), { w } = s; let n = 0; w.fault = (m, a) => { if (m !== "sendTransaction" || !has(w, a[0], 21).length || n >= 2) return undefined; n++; throw new Error("fetch failed"); }; s.to(s.f, 500n); const slots = await s.until(s.all); c.diagnostic(`${slots} slots`); assert.equal(n, 2); assert.ok(slots <= MOST, `${slots}`);
});

test("B_CALM the pool is well again in five moments, each time when we ask, and then over the line for good: the refusals make nobody wait", T, async (c) => {
  const s = await stage([2_250n, 2_250n]), { w } = s; let no = 0, at = 0; w.fault = (m, a) => { if (m === "sendTransaction" && has(w, a[0], 21).length && no < 5) { no++; at = w.slot; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x41f"), { logs: [] }); } return undefined; };
  s.to(s.f, 500n); await s.until(s.all); c.diagnostic(`${w.slot - at} slots after the last refusal`); assert.equal(no, 5); assert.ok(w.slot - at <= MOST, `${w.slot - at}`);
});

test("B_DEAD a pool is over its line and the pushers of its token stop for good: nobody new is marked, those who are stay marked until a price comes, and the pace is the normal one", T, async (c) => {
  let on = true; const s = await stage(Array(40).fill(112n), { post: () => on, perMin: 60 }), { w, k, all } = s; s.to(s.f, 500n); await w.run(k, 1_500_000, () => all.some((x) => marked(w, x))); on = s.f.live = false; const who = all.filter((x) => marked(w, x)).length; await w.run(k, 64_000); /* (160 slots: until 150 the next mark of a renewed close may still be due) */ assert.equal(k.winners.busy, false, "no price for 160 slots: nothing can fill the marks"); await w.run(k, 56_000); const a = count(w, 21), n = w.calls.length; await w.run(k, 600_000);
  c.diagnostic(`${count(w, 21) - a} marked, ${w.calls.length - n} requests in 10 minutes`); /* (a close that ends lets whoever holds the price choose when the pushers agree next: G_AGAIN_*. So it goes on, for the largest first, for a quarter of the requests at most, and only while half of the budget is left) */ assert.ok(who > 0); assert.ok(count(w, 21) - a <= 160 * 8, `${count(w, 21) - a} marks of ${who}`); assert.ok(w.calls.length - n <= 520, `${w.calls.length - n}`); assert.equal(k.winners.busy, false);
  /* and none of it when something else needs the budget */ const its = k as any, go = (room: boolean) => k.winners.plan(its.pooled(w.slot), k.markets, k.book.rows, (x) => k.seats.get(x), w.slot, 6, room).length; await w.run(k, 60_000, () => go(true) > 0); assert.equal(go(false), 0);
});

test("B_ENDED a market ends while 20 seats of it are marked: the keeper goes back to its normal pace, and the market is resolved", T, async (c) => {
  let on = true; const s = await stage(Array(20).fill(225n), { post: () => on, perMin: 60 }), { w, k, all, l } = s; s.to(s.f, 500n); await w.run(k, 1_500_000, () => all.some((x) => marked(w, x))); on = s.f.live = false; await w.run(k, 4_600 * 400); assert.ok(w.send([startWindDown(w.ids.percolator, { market: l.market })]).ok); await w.run(k, 300_000); const n = w.calls.length; await w.run(k, 300_000);
  c.diagnostic(`${w.M(l.market).statusName}, ${w.calls.length - n} requests in 5 minutes`); assert.equal(k.winners.busy, false); assert.equal((k.winners as any).marked.size, 0, "nothing is remembered of them"); assert.ok(w.calls.length - n <= 150); assert.equal(w.M(l.market).statusName, "Resolved");
});

test("B_OWED nine winners and one loser on the other side: he is settled before they are closed, for the market owes them his loss; and the last of them is closed too, when the pool holds nothing any more and can not be refreshed with that market", T, async (c) => {
  const s = await stage([]), { w, k, l, p, f } = s, wins = Array.from({ length: 9 }, () => seat(w, p, 1_000n)), loser = seat(w, p, 1_000n, false, 60_000n), owed = () => core.unsettledPnl(w.M(l.market), w.P(loser).legs[0]); await w.run(k, 20_000); s.to(f, 420n);
  await w.run(k, 600_000, () => wins.some((x) => marked(w, x))); assert.ok(wins.some((x) => marked(w, x))); const mark = w.M(l.market).markPrice; s.to(f, (mark * 90n) / U); let lost: bigint | null = null; await w.run(k, 200_000, () => { if (count(w, 16)) lost ??= -owed(); return !wins.some((x) => open(w, x)); });
  c.diagnostic(`mark ${mark}, then the price fell to ${f.price}; unsettled of the loser at the first close: ${lost}`); assert.ok(!wins.some((x) => open(w, x) && marked(w, x))); assert.ok(lost !== null && lost < 100n * U, `${lost}`); assert.ok(open(w, loser)); assert.equal(k.health().code, 0, k.health().reasons.join());
});
test("B_GATE a node that refuses more than 60 requests a minute, 60 seats that fall below their line, and one pool over the line", T, async (c) => {
  const s = await stage([2_250n, 2_250n], { perMin: 60 }), { w, k } = s, f = w.pushFeed("F", U), l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 130_000n * U); for (let i = 0; i < 60; i++) seat(w, p, 100n, true, 2_165n); await w.run(k, 60_000); s.to(s.f, 500n); gate(w, 60);
  await w.run(k, 1_500_000, () => w.M(s.l.market).markPrice >= (U * 165n) / 100n); s.to(f, 70n); const slots = await s.until(s.all); c.diagnostic(`${slots} slots`); assert.ok(slots <= 75, `${slots}`);
});
