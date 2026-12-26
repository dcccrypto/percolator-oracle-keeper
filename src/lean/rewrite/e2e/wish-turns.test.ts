/** Owners' own closes (op 15) with many seats: a wish ends 150 slots after it was made, so everybody's seat has to be read well inside that time (rewrite/wishes.ts). The scenes of the lane aw4-wish-0126.
 *  The websocket is off, or says nothing about seats, unless a case is about it. In each the owner asks once, at the worst moment: right after his seat was read. Slots of 216 ms are the fastest that devnet made (150 of them: 32 s), 400 ms is what the clock promises (60 s). */
import assert from "node:assert/strict";
import * as ord from "../vendor/companions/orders.js";
import { missingPush } from "./pushworld.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import { U, test } from "./world.js";

const T = { skip: missingPush, timeout: 900_000 }, LIFE = 150;
const open = (w: SeatWorld, s: Seat) => w.P(s).legs.some((l) => l.rawBasis > 0n), fills = (w: SeatWorld) => w.landed.filter((x) => x.ok && x.ops.includes("risk_controller:16")).length;
const posts = (w: SeatWorld, ms: number) => { for (let at = 10_000; at < ms; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) { w.post(f, f.price); void w.tell(f.key); } } }); };
const wish = (w: SeatWorld, p: Pool, s: Seat) => w.must([ord.askClose(p.keys, { seat: s.seat, signer: s.kp.publicKey, qty: ord.ALL })], [s.kp]);

/** `told`: the websocket lives (it passes on every price, and seats when a case says so) */
async function stage(markets: number, perMin: number, slotMs: number, told = false) {
  const w = new SeatWorld(); w.slotMs = slotMs; const feeds = Array.from({ length: markets }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.launchKeeper({ told, env: { LEAN_RPC_PER_MIN: String(perMin) } }); await w.run(k, 5_000); const l = feeds.map((f) => w.launchUser(f)); await w.run(k, 60_000, () => l.every((x) => w.M(x.market).markPrice > 0n));
  const pools = l.map((x) => { w.buffer(x.market, 5_000n * U); return w.pool(x, 130_000n * U); }); posts(w, 1_000_000);
  const sit = (p: Pool, size: bigint, bps = 2_050n) => { const s = w.sit(p, (size * U * (bps + 115n)) / 10_000n), r = w.fill(s, true, size * U); assert.ok(r.ok, `fill refused with ${r.code}`); return s; };
  return { w, k, feeds, pools, sit };
}
type Stage = Awaited<ReturnType<typeof stage>>;
/** when each seat was read, whoever read it */
const spy = (k: any): Map<string, number> => { const W = k.wishes, out = new Map<string, number>(), u = W.use.bind(W); W.use = (l: any[], read: Map<string, any>, slot: number) => { for (const x of l) if (read.get(x.seat.toBase58()) !== undefined) out.set(x.portfolio, (out.get(x.portfolio) ?? 0) + 1); return u(l, read, slot); }; return out; };
/** he asks once; the answer: after how many slots he was out, or null when his wish ended first */
async function asks(s: Stage, p: Pool, him: Seat, reads: Map<string, number> | null): Promise<number | null> {
  const { w, k } = s, key = him.pfl.toBase58(); if (reads) { const n = reads.get(key) ?? 0; await w.run(k, 120_000, () => (reads.get(key) ?? 0) > n); } const from = w.slot, n = fills(w); wish(w, p, him); let out: number | null = null; await w.run(k, (LIFE + 20) * w.slotMs, () => { if (out === null && !open(w, him)) out = w.slot - from; return out !== null; }); assert.equal(fills(w), out === null ? n : n + 1); return out;
}
/** the documented size: every market full, 20 seats of $490 with 5x; he has the smallest seat */
const full = async (markets: number, perMin: number, slotMs: number, bps?: bigint, told = false) => { const s = await stage(markets, perMin, slotMs, told), reads = spy(s.k), last: Seat[] = []; for (const p of s.pools) for (let i = p === s.pools[0] ? 1 : 0; i < 20; i++) { const x = s.sit(p, 490n); if (i === 19) last.push(x); } const him = s.sit(s.pools[0], 400n, bps); await s.w.run(s.k, 60_000); return { s, reads, him, /** of each market */ last }; };
const calm = (name: string, markets: number, perMin: number, slotMs: number) => test(`${name} ${markets} full markets, ${markets * 20} seats, ${perMin} requests a minute, slots of ${slotMs} ms: the smallest one asks once and is out before his wish ends`, T, async (c) => {
  const { s, reads, him } = await full(markets, perMin, slotMs), n = await asks(s, s.pools[0], him, reads); c.diagnostic(`out after ${n} slots`); assert.ok(n !== null && n <= 0.6 * LIFE, `${n}`); /* (well inside: 90 slots) */ assert.ok(!s.k.health().reasons.some((x) => /closes that owners ask for/.test(x)), s.k.health().reasons.join("; ")); assert.equal(s.k.stats.failed, 0);
});
calm("W_60", 10, 60, 216); calm("W_60_SLOW", 10, 60, 400); calm("W_240", 20, 240, 240); calm("W_600", 60, 600, 216);
test("W_DUST 50 traders of $30, 200 strangers of $20 and he with $25, 60 requests a minute, slots of 216 ms: out before his wish ends", T, async (c) => {
  const s = await stage(1, 60, 216), { w, k, pools: [p], sit } = s, reads = spy(k); for (let i = 0; i < 250; i++) sit(p, i < 50 ? 30n : 20n, 9_000n); const him = sit(p, 25n, 9_000n); await w.run(k, 60_000); const n = await asks(s, p, him, reads); c.diagnostic(`out after ${n} slots`); assert.ok(n !== null && n <= LIFE, `${n}`);
});
for (const slotMs of [216, 400]) test(`W_FALL_${slotMs} nine of ten full markets fall by 28 %, 60 requests a minute, slots of ${slotMs} ms: he is in the tenth, and out before his wish ends`, T, async (c) => {
  const { s, reads, him } = await full(10, 60, slotMs, 9_000n), { w, k, feeds, pools } = s; for (const f of feeds.slice(1)) { w.post(f, (U * 72n) / 100n); void w.tell(f.key); } await w.run(k, 3_000); const n = await asks(s, pools[0], him, reads); c.diagnostic(`out after ${n} slots`); assert.ok(n !== null && n <= LIFE, `${n}`);
});
test("W_FAIL the first read of his seat after he asked fails: it is made again at once", T, async (c) => {
  const s = await stage(1, 60, 216), { w, k, pools: [p], sit } = s, reads = spy(k), him = sit(p, 500n, 9_000n), key = him.pfl.toBase58(), seat = him.seat.toBase58(); await w.run(k, 60_000); const n0 = reads.get(key) ?? 0; await w.run(k, 60_000, () => (reads.get(key) ?? 0) > n0);
  let failed = 0; const part = k.chain.part.bind(k.chain); (k.chain as any).part = async (l: any[]) => { if (!failed && l.some((x) => x.toBase58() === seat) && l.length < 5) { failed++; throw new Error("503 Service Unavailable"); } return part(l); }; const n = await asks(s, p, him, null); c.diagnostic(`out after ${n} slots`); assert.equal(failed, 1); assert.ok(n !== null && n <= LIFE, `${n}`);
});
test("W_NEW he opens a seat and asks 2 s later; W_RESTART the keeper starts again 2 s after somebody asked: both are out before their wishes end", T, async (c) => {
  const s = await stage(1, 60, 240), { w, k, pools: [p], sit } = s; for (let i = 0; i < 100; i++) sit(p, 20n, 9_000n); const old = sit(p, 500n, 9_000n); await w.run(k, 60_000); const him = sit(p, 500n, 9_000n); await w.run(k, 2_000); const a = await asks(s, p, him, null);
  await w.run(k, 30_000); await k.quiet(); wish(w, p, old); w.pass(2_000); const from = w.slot, again = w.launchKeeper({ env: { LEAN_RPC_PER_MIN: "60" } }); await w.run(again, 40_000, () => !open(w, old)); const b = open(w, old) ? null : w.slot - from; c.diagnostic(`new ${a}, restart ${b}`); assert.ok(a !== null && a <= LIFE, `new ${a}`); assert.ok(b !== null, "after a restart");
});

const looks = (s: Stage) => s.k.wishes.stats.looks;
for (const falls of [false, true]) test(`W_TOLD_${falls ? "FALL" : "CALM"} 60 requests a minute, 200 seats, slots of 216 ms, and the websocket names the wish${falls ? ", while nine of ten markets fall" : ""}: he is out within 90 slots (a price comes every 46, and has to be 15 younger than the wish), with at most four reads in a minute`, T, async (c) => {
  const { s, him } = await full(10, 60, 216, 9_000n, true), { w, k, feeds, pools } = s; if (falls) { for (const f of feeds.slice(1)) { w.post(f, (U * 72n) / 100n); void w.tell(f.key); } await w.run(k, 3_000); } const n0 = looks(s), t0 = w.ms, key = him.pfl.toBase58(); wish(w, pools[0], him); const from = w.slot; await w.tell(him.seat); assert.equal(k.wishes.stats.told, 1); assert.ok(k.wishes.of.has(key));
  (k.wishes as any).readMs = Infinity; /* (no read finds it: the round fills what the websocket named) */ await w.run(k, 40_000, () => !open(w, him)); (k.wishes as any).readMs = t0; const n = w.slot - from; assert.ok(!open(w, him), "not filled"); await w.run(k, 60_000 - (w.ms - t0)); const x = looks(s) - n0; c.diagnostic(`out after ${n} slots, ${x} reads in a minute`); assert.ok(n <= 90, `${n}`); assert.ok(x <= (falls ? 2 : 4), `${x} reads`); assert.ok(!k.health().reasons.some((y) => /closes that owners ask for/.test(y)));
});
test("W_DEAF the socket passes on prices but no seats: a read finds the first wish, from then on everybody is read in time, and the next one is out before his wish ends; when it names one it is believed again; when it stops altogether everybody is read too", T, async (c) => {
  const { s, reads, him, last } = await full(10, 60, 216, undefined, true), { w, k, pools } = s, W = k.wishes as any, rate = async () => { const n = looks(s), t = w.ms; await w.run(k, 60_000); return ((looks(s) - n) * 60_000) / (w.ms - t); }; const slow = await rate(); assert.equal(W.hears, true);
  wish(w, pools[1], last[1]); await w.run(k, 60_000, () => !W.hears); assert.equal(W.hears, false, "nobody saw that it is deaf"); await w.run(k, 20_000); const fast = await rate(), n = await asks(s, pools[0], him, reads); c.diagnostic(`${slow.toFixed(1)} reads a minute, then ${fast.toFixed(1)}; out after ${n} slots`); assert.ok(slow <= 4 && fast >= 6, `${slow} ${fast}`); assert.ok(n !== null && n <= LIFE, `${n}`);
  wish(w, pools[2], last[2]); await w.tell(last[2].seat); assert.equal(W.hears, true); const again = await rate(); assert.ok(again <= 4.5, `${again}`); (k.watch as any).stats.lastMs = 0; w.listens.clear(); await w.run(k, 20_000); const silent = await rate(); assert.ok(silent >= 6, `${silent}`);
});
test("W_LIES what the websocket says about a seat costs nothing: a wish from the future, a forced close, another account, and one that a read does not show", T, async () => {
  const s = await stage(1, 60, 400, true), { w, k, pools: [p], sit } = s, him = sit(p, 500n, 9_000n), W = k.wishes, key = him.pfl.toBase58(); await w.run(k, 60_000); wish(w, p, him); const a = w.get(him.seat)!, say = (d: Buffer, slot = w.slot) => W.tell(him.seat, { data: d, owner: a.owner, lamports: 1, slot }), change = (f: (b: Buffer) => void) => { const b = Buffer.from(a.data); f(b); return b; };
  say(change((b) => b.writeBigUInt64LE(BigInt(w.slot + 1_000), 128))); say(change((b) => { b[6] = 2; })); say(change((b) => { b[0] ^= 1; })); assert.equal(W.of.size, 0); assert.equal(W.stats.told, 0); say(Buffer.from(a.data)); assert.equal(W.of.size, 1); const x = [{ portfolio: key, seat: him.seat }], read = (d: Buffer | null, slot: number) => W.use(x, new Map([[him.seat.toBase58(), d ? { data: d, owner: a.owner, lamports: 1, slot } : null]]), slot);
  const own = Number(W.of.get(key)!.own); read(null, own - 1); assert.equal(W.of.size, 1, "a read from before he asked"); read(null, own + 1); assert.equal(W.of.size, 0, "a read counts more"); assert.equal((W as any).hears, true); (W as any).from = BigInt(own); read(Buffer.from(a.data), own + 40); assert.equal((W as any).hears, true, "he asked before we began to listen"); read(null, own + 41); (W as any).from = 0n; read(Buffer.from(a.data), own + 42); assert.equal((W as any).hears, false);
  const none = () => W.wants(new Map(), k.markets, () => null); say(Buffer.from(a.data)); assert.equal((W as any).hears, true); none(); assert.equal(W.of.size, 1, "his account is not listed yet"); w.pass(70_000); none(); assert.equal(W.of.size, 0);
});
