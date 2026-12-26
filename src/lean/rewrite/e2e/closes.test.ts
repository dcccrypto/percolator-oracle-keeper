/** What the pool does with a seat that it has to close: op 22 asks for money for what the pool holds AFTER it, on a price as old as the relay takes; and op 16 on a seat that the pool closes may leave a wish of its owner behind, which is ours to fill too */
import assert from "node:assert/strict";
import type { PublicKey } from "@solana/web3.js";
import { missingPush, USER_TERMS, type PushFeed } from "./pushworld.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import * as ord from "../vendor/companions/orders.js";
import { FR, U, test, type Launched } from "./world.js";

const T = { skip: missingPush, timeout: 600_000 };
const open = (w: SeatWorld, s: Seat) => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n), size = (w: SeatWorld, s: { pfl: PublicKey }) => w.P(s as any).legs.reduce((n, l) => n + l.rawBasis, 0n), usd = (x: bigint) => Number(x) / 1e6;
const count = (w: SeatWorld, op: string) => w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === op).length, 0);
const seat = (w: SeatWorld, p: Pool, x: bigint, bps = 2_165n, buys = true) => { const s = w.sit(p, (x * U * bps) / 10_000n), r = w.fill(s, buys, x * U); assert.ok(r.ok, `fill ${r.code}`); return s; };
const tell = (w: SeatWorld, f: PushFeed, price: bigint) => { w.post(f, price); void w.tell(f.key); };
/** somebody else moves the mark */
const crank = (w: SeatWorld, l: Launched, f: PushFeed) => w.send([FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator })]);
const posts = (w: SeatWorld, f: PushFeed, ms: number) => { for (let at = 10_000; at < ms; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { if (f.live) tell(w, f, f.price); } }); };

test("C_FLIP the pool holds 3,000 long, and the short of 4,500 is below his line: the pool has 1,500 short after it, its money carries that, and op 22 closes him before the buffer has to pay", T, async (c) => {
  const w = new SeatWorld(), f = w.pushFeed("FLIP", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "1500" } }); await w.run(k, 5_000);
  const l = w.launch(f, { terms: { ...USER_TERMS, imBps: 9_900n, mmBps: 4_950n }, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U);
  const p = w.pool(l, 25_000n * U, { lLaunch: 101n, lev: [101n, 101n, 101n] }); seat(w, p, 1_500n, 10_500n); const him = seat(w, p, 4_500n, 49_200n, false); posts(w, f, 6_000_000); await w.run(k, 40_000); const had = w.M(l.market).buffer; tell(w, f, 7n * U);
  let at = 0; await w.run(k, 4_000_000, () => { if (open(w, him)) at = usd(w.M(l.market).markPrice); return !open(w, him); }); c.diagnostic(`closed at ${at}, the buffer paid $${usd(had - w.M(l.market).buffer)}`);
  assert.ok(!open(w, him)); assert.equal(count(w, "percolator:12"), 0); assert.equal(w.M(l.market).buffer, had); assert.ok(count(w, "risk_controller:22") >= 1);
});

test("C_OLD_FEED the pushers have been silent for 60 slots and the mark is still behind their last price: it moves on for as long as the relay takes that price, and whoever passes his line then is closed", T, async (c) => {
  const w = new SeatWorld(), f = w.pushFeed("OLD", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "1500" } }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 1_500n * U);
  const p = w.pool(l, 50_000n * U), all = Array.from({ length: 10 }, () => seat(w, p, 500n)); f.live = false; await w.run(k, 30_000); const had = w.M(l.market).buffer; for (let s = 0; s < 180; s += 10) { w.pass(10_000); w.post(f, (U * 60n) / 100n); } const from = w.slot; while (w.M(l.market).markPrice > 925_000n) { crank(w, l, f); w.pass(400); }
  w.pass(22_000); const old = w.slot - from; assert.ok(old > 60, `${old}`); let last = 0; await w.run(k, 40_000, () => { if (!last && !all.some((x) => open(w, x))) last = w.slot; return last > 0; });
  c.diagnostic(`closed ${last - from} slots after the last price, mark ${usd(w.M(l.market).markPrice)}`); assert.ok(last > 0 && last - from <= 150, `${last - from}`); assert.equal(count(w, "percolator:12"), 0); assert.equal(w.M(l.market).buffer, had);
});

/** a pool that lost a fifth of its money, a winner whose owner asks for all of it a moment before he is marked, and nobody closes pairs or marks others */
async function wish(money: bigint, shorts: bigint, longs: bigint, to: bigint, worst?: bigint, /** others are marked too */ all = false) {
  const w = new SeatWorld(), f = w.pushFeed("WISH", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }), its = k as any; await w.run(k, 5_000);
  const l = w.launch(f, { terms: { ...USER_TERMS, imBps: 9_900n, mmBps: 4_950n }, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U);
  const p = w.pool(l, money * U, { lLaunch: 101n, lev: [101n, 101n, 101n] }); seat(w, p, shorts, 150_000n, false); const him = seat(w, p, longs, 10_500n); posts(w, f, 4_000_000); await w.run(k, 40_000);
  const plan = k.winners.plan.bind(k.winners), stop = its.stop; (k.winners as any).plan = (...a: Parameters<typeof plan>) => plan(...a).filter((i) => !i.key.startsWith("two:") && (all || !i.key.startsWith("ask:") || i.key.endsWith(him.pfl.toBase58()))); its.stop = async () => []; tell(w, f, to); await w.run(k, 1_500_000, () => k.winners.over.size > 0); assert.ok(k.winners.over.size);
  w.must([ord.askClose(p.keys, { seat: him.seat, signer: him.kp.publicKey, qty: longs * U, ...(worst ? { worst } : {}) })], [him.kp]); its.stop = stop; await w.run(k, 200_000, () => size(w, him) < longs * U); return { w, k, him, state: () => w.get(him.seat)!.data[6] };
}

test("C_WISH_PRICE the pool closes its part of a seat, and the owner's worst price for the rest is not there: his wish is settled too, so that he can trade again", T, async (c) => {
  const { w, k, him, state } = await wish(10_000n, 1_700n, 2_000n, 9n * U, 30n * U); assert.ok(size(w, him) > 0n, "the pool's part only"); assert.equal(state(), 1, "his own wish is left"); await w.run(k, 30_000, () => state() === 0); c.diagnostic(`left ${usd(size(w, him))}, state ${state()}`); assert.equal(state(), 0); assert.ok(open(w, him));
});

for (const room of [true, false]) test(`C_WISH_ROOM_${room} the pool has no money to take over all that the owner asked for: the rest is ${room ? "filled when it has" : "tried a few times while a price can fill it, and then left to him"}`, T, async (c) => {
  const { w, k, him, state } = await wish(10_000n, 1_700n, 2_000n, 9n * U, undefined, room), left = size(w, him), stats = k.winners.o.batch.stats, no = stats.refused, key = him.pfl.toBase58(); assert.ok(left > 0n); assert.equal(state(), 1); await w.run(k, 70_000, () => !open(w, him));
  const tried = stats.refused - no; c.diagnostic(`left ${usd(left)}, then ${usd(size(w, him))}; ${tried} refused`); assert.equal(open(w, him), !room); assert.ok(tried >= (room ? 0 : 1) && tried <= 8, `${tried}`); await w.run(k, 200_000); assert.equal(stats.refused - no, tried, "never again"); assert.ok(!(k.winners as any).marked.has(key));
});
