/** Closes that the owners of seats asked for on the chain themselves (op 15), while our price servers are away: rewrite/wishes.ts */
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import * as ord from "../vendor/companions/orders.js";
import { deriveTakerRec, parseTakerRec } from "../vendor/companions/risk.js";
import { missingPush } from "./pushworld.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import { closeUnder } from "../seats.js";
import { Wishes } from "../wishes.js";
import { U, core, test } from "./world.js";
import { gate } from "./limits.js";

/** ms of work, not of waiting: other programs on the machine do not count */ const cpu = () => { const x = process.cpuUsage(); return (x.user + x.system) / 1_000; };
const skip = missingPush, T = { skip, timeout: 600_000 }, dollars = (x: bigint) => Number(x) / 1e6;
const open = (w: SeatWorld, s: Seat) => w.P(s).legs.some((l) => l.rawBasis > 0n), money = (w: SeatWorld, s: Seat) => { const p = w.P(s); return p.capital + p.totalLockedMm; }, mark = (w: SeatWorld, p: Pool) => w.M(p.l.market).markPrice;
const under = (w: SeatWorld) => w.landed.filter((x) => x.ok && x.ops.includes("risk_controller:22")), broke = (w: SeatWorld) => w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === "percolator:12").length, 0);
const posts = (w: SeatWorld, ms: number) => { for (let at = 10_000; at < ms; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) { w.post(f, f.price); void w.tell(f.key); } } }); };

/** `markets` with a pool of $130,000 each (from half of its limit on a pool asks for more margin: with less money not all of $10,000 could be at 5x), and in each a long of every size in `usd` with `bps` of margin after the costs of opening */
async function stage(markets: number, usd: bigint[], o: { perMin?: number; bps?: bigint } = {}) {
  const w = new SeatWorld(), feeds = Array.from({ length: markets }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: String(o.perMin ?? 600) } }); await w.run(k, 5_000); const l = feeds.map((f) => w.launchUser(f)); await w.run(k, 60_000, () => l.every((x) => w.M(x.market).markPrice > 0n));
  const pools = l.map((x) => { w.buffer(x.market, 5_000n * U); return w.pool(x, 130_000n * U); }), all: Seat[] = []; posts(w, 1_500_000);
  const sit = (p: Pool, size: bigint, bps = o.bps ?? 2_050n, buys = true) => { const s = w.sit(p, (size * U * (bps + 115n)) / 10_000n); const r = w.fill(s, buys, size * U); assert.ok(r.ok, `fill refused with ${r.code}\n${r.logs.slice(-4).join("\n")}`); return s; };
  for (const p of pools) for (const x of usd) all.push(sit(p, x)); await w.run(k, 40_000); return { w, k, feeds, pools, all, sit, had: l.reduce((n, x) => n + w.M(x.market).buffer, 0n) };
}
type Stage = Awaited<ReturnType<typeof stage>>;
const fall = (s: Stage, pct: bigint) => { for (const f of s.feeds) { s.w.post(f, (U * pct) / 100n); void s.w.tell(f.key); } }, paid = (s: Stage) => dollars(s.had - s.pools.reduce((n, p) => n + s.w.M(p.l.market).buffer, 0n));
const fine = (s: Stage) => { assert.equal(s.w.conserved(), 0n); assert.ok(s.pools.every((p) => s.w.M(p.l.market).statusName === "Active"), "a market ended"); assert.equal(s.w.landed.filter((x) => !x.ok).length, 0); assert.equal(s.k.stats.failed, 0); };

const wish = (w: SeatWorld, p: Pool, s: Seat, worst?: bigint) => w.must([ord.askClose(p.keys, { seat: s.seat, signer: s.kp.publicKey, qty: ord.ALL, ...(worst ? { worst } : {}) })], [s.kp]), fills = (w: SeatWorld) => w.landed.filter((x) => x.ops.includes("risk_controller:16"));
test("O_WISH an owner asks for a close on the chain, the pool is calm and the price servers are away: the keeper fills it within a minute", T, async () => {
  const s = await stage(1, [1_000n]), { w, k, all: [him], pools: [p] } = s; wish(w, p, him); await w.run(k, 60_000, () => !open(w, him)); assert.ok(!open(w, him), "nobody filled it"); await w.run(k, 30_000); assert.equal(k.wishes.stats.filled, 1); assert.equal(fills(w).length, 1); assert.equal(k.wishes.of.size, 0); fine(s);
});
test("O_WISH_60 the same with 60 requests a minute", T, async () => {
  const s = await stage(1, [1_000n], { perMin: 60 }), { w, k, all: [him], pools: [p] } = s; wish(w, p, him); await w.run(k, 60_000, () => !open(w, him)); assert.ok(!open(w, him), "nobody filled it"); fine(s);
});
test("O_WORST his worst price does not hold: the wish ends, and his position stays", T, async () => {
  const s = await stage(1, [1_000n]), { w, k, all: [him], pools: [p] } = s; wish(w, p, him, 2n * U); await w.run(k, 60_000, () => w.get(him.seat)!.data[6] === 0); assert.equal(w.get(him.seat)!.data[6], 0); assert.ok(open(w, him)); fine(s);
});
test("O_CROWD forty strangers with seats of $20 ask for a close again and again while a market falls: those who are below their margin there are closed as if nobody had, the buffer pays nothing, and somebody with $3,000 who asked too is out within a minute", T, async (c) => {
  const run = async (crowd: boolean) => {
    const s = await stage(2, [], { perMin: 240 }), { w, k, feeds, pools: [p, q], sit } = s, few = Array.from({ length: 40 }, () => sit(q, 20n, 9_000n)), big = sit(q, 3_000n, 9_000n), them = Array.from({ length: 21 }, () => sit(p, 450n)); await w.run(k, 45_000); const from = w.slot;
    if (crowd) { for (let ms = 0; ms < 150_000; ms += 5_000) w.later.push({ ms: w.ms + ms, f: () => { for (const x of few) if (open(w, x) && w.get(x.seat)!.data[6] === 0) wish(w, q, x); } }); wish(w, q, big); }
    w.post(feeds[0], (U * 85n) / 100n); void w.tell(feeds[0].key); let out = -1; await w.run(k, 150_000, () => { if (out < 0 && !open(w, big)) out = w.slot - from; return !them.some((x) => open(w, x)) && (!crowd || out >= 0); });
    const slots = w.slot - from, pay = paid(s), near = broke(w); assert.ok(!them.some((x) => open(w, x))); return { slots, pay, near, out, asks: k.wishes.stats.filled, fills: fills(w).length };
  }, a = await run(false), b = await run(true); c.diagnostic(JSON.stringify({ a, b })); assert.equal(a.pay, 0); assert.equal(b.pay, 0); assert.equal(b.near, 0); assert.ok(b.out >= 0 && b.out <= 150, `${b.out} slots`); assert.ok(b.slots <= Math.max(a.slots, b.out) + 25, `${b.slots} slots, ${a.slots} without them`);
});
test("O_BUSY with 60 requests a minute the seats are read for wishes at most four times in a minute, also while a market falls and seats have to be closed: it takes nothing from them", T, async (c) => {
  const s = await stage(2, [], { perMin: 60 }), { w, k, feeds, pools: [p, q], sit } = s, him = sit(q, 3_000n, 9_000n), them = Array.from({ length: 21 }, () => sit(p, 450n)), looks = () => k.wishes.stats.looks; await w.run(k, 20_000); let n = looks(); await w.run(k, 60_000); n = looks() - n; assert.ok(n >= 2 && n <= 4, `${n} in a calm minute`);
  w.post(feeds[0], (U * 72n) / 100n); void w.tell(feeds[0].key); await w.run(k, 5_000); n = looks(); await w.run(k, 120_000, () => !them.some((x) => open(w, x))); n = looks() - n; c.diagnostic(`${n} reads in the fall`); assert.ok(!them.some((x) => open(w, x))); assert.ok(n <= 4, `${n} in the fall`); assert.equal(paid(s), 0); await w.run(k, 20_000); wish(w, q, him); await w.run(k, 60_000, () => !open(w, him)); assert.ok(!open(w, him), "after it he is out within a minute");
  const K = k as any; sit(q, 100n, 9_000n); await w.run(k, 60_000); await k.quiet(); const asks = async (hot: boolean, ms: number) => { K.hot = hot; K.falls = false; K.wishes.lookMs = w.ms; for (const y of K.wishes.seen.values()) y.ms = w.ms; w.pass(ms); k.chain.bucket.take(-1_000); K.scans(); const x = K.busy.has("wishes"); await k.quiet(); return x; }; /* (it was once in a minute while others were closed; but a wish lives for 32 to 60 s, so whoever asked then was not seen in time: aw4-wish-0126-01) */ for (const x of [true, false]) { assert.equal(await asks(x, 1_000), false, "he was read a moment ago"); assert.equal(await asks(x, x ? 20_000 : 16_000), true); }
});
/** The rule was "at most 100 seats in a read, half of them the largest, and everybody within five reads". With 200 seats and a read every 20 s that was 63 s for most of them, and a wish lives for 32 to 60 s (aw4-wish-0126-01). Now time counts and not the number of reads: everybody within 16 s
 *  (20 s while others are closed), in as many requests as that takes; the largest come first only when a fifth of the budget is not enough for that, and then health says so */
test("O_TURNS everybody is read within 16 s while the budget allows it, nobody twice in 10 s; with too many seats the largest half of the places keep that time, the others go in turns, and health says so; an older answer changes nothing", T, async (c) => {
  const { w, k } = await stage(1, []), m = [...k.markets.values()].find((x) => x.activeLegs === 0n)!, program = w.ids.risk_controller, W = (perMin: number) => new Wishes({ perMin, program, percolator: w.ids.percolator, dex: w.dex.publicKey, batch: k.winners.o.batch, now: () => w.ms }), seat = (p: any) => ({ seat: new PublicKey(p.key), cfg: "" });
  const run = (n: number, perMin: number, busy: boolean, step: number, told = false) => {
    const x = W(perMin), keys = Array.from({ length: n }, () => Keypair.generate().publicKey.toBase58()), rows = new Map(keys.map((y, i) => [y, { p: { key: y, legs: [{ market: new PublicKey(m.key), side: 1, rawBasis: BigInt(10_000 - i) * U }] } as any }])), last = new Map(keys.map((y) => [y, w.ms])), from = w.ms; let requests = 0, most = 0, large = 0, soon = 0, said = 0;
    while (w.ms - from < 240_000) { const l = x.wants(rows, new Map([[m.key, m]]), seat, busy, told); requests += Math.ceil(l.length / 100); assert.equal(new Set(l.map((y) => y.portfolio)).size, l.length); for (const y of l) { const i = keys.indexOf(y.portfolio), gap = w.ms - last.get(y.portfolio)!; if (w.ms - from > 60_000) { most = Math.max(most, gap); if (i < 50) large = Math.max(large, gap); } if (gap < 10_000 && gap > 0 && w.ms - from > 30_000) soon++; last.set(y.portfolio, w.ms); } for (let i = 0; i < l.length; i += 100) x.use(l.slice(i, i + 100), new Map(l.slice(i, i + 100).map((y) => [y.portfolio, null])), 100); if (w.ms - from > 60_000 && x.late()) said++; w.pass(step); } for (const y of last.values()) most = Math.max(most, w.ms - y - step); /* (and those who were never read again) */
    const out = { n, perMin, busy, turn: most / 1_000, large: large / 1_000, perMinute: requests / 4, said }; c.diagnostic(JSON.stringify(out)); assert.equal(soon, 0); assert.ok(requests / 4 <= perMin / (busy ? 7.5 : 5) + 1, `${requests / 4} requests a minute`); return out;
  };
  for (const [n, perMin, busy, step, told] of [[22, 60, false, 4_000], [200, 60, false, 4_000], [200, 60, true, 8_000], [300, 60, false, 4_000], [400, 240, false, 3_000], [400, 240, true, 1_200], [1_200, 600, false, 3_000], [1_200, 600, true, 1_200], [400, 240, false, 3_000, true], [1_200, 600, true, 1_200, true]] as const) { const x = run(n, perMin, busy, step, told); assert.ok(x.turn <= (busy ? 20 : 16), `${n} seats: ${x.turn} s`); assert.equal(x.said, 0); }
  /* a websocket that lives is believed below 240 requests a minute: one read of 100 in 20 s, or in a minute */ for (const busy of [false, true]) { const x = run(200, 60, busy, 4_000, true); assert.ok(x.perMinute <= (busy ? 1.25 : 3.25), `${x.perMinute}`); assert.equal(x.said, 0); } /* and none when less than half of the budget is left and others are closed */ { const x = W(60); w.pass(60_000); const r = new Map([["1".repeat(32), { p: { key: "1".repeat(32), legs: [{ market: new PublicKey(m.key), side: 1, rawBasis: U }] } as any }]]), l = (tight: boolean) => x.wants(r, new Map([[m.key, m]]), seat, true, true, tight).length; assert.equal(l(true), 0); assert.equal(l(false), 1); }
  for (const busy of [false, true]) { const x = run(900, 60, busy, 4_000); assert.ok(x.large <= 24, `the largest: ${x.large} s`); assert.ok(x.turn > 25 && x.turn <= 200, `the others: ${x.turn} s`); assert.ok(x.said > 0, "health is silent"); }
  const K = k as any, key = Keypair.generate().publicKey, one = [{ portfolio: String(key), seat: key }], data = Buffer.alloc(320), X = W(600); data.writeUInt32LE(0x54534c50, 0); data[5] = 1; data[6] = 1; key.toBuffer().copy(data, 80); data.writeBigUInt64LE(77n, 128); const a = { data, owner: program, lamports: 1, slot: 200 }, read = (x: any, slot: number) => X.use(one, new Map([[String(key), x]]), slot);
  read(null, 100); read(a, 99); assert.equal(X.of.size, 0); read(a, 200); assert.equal(X.of.get(String(key))!.own, 77n); read(null, 199); assert.equal(X.of.size, 1); read(null, 201); assert.equal(X.of.size, 0);
  K.wishes.since.set("x", w.ms - 26_000); const h = k.health(); assert.ok(h.code >= 1 && h.reasons.some((x: string) => /closes that owners ask for on the chain can end before they are seen: 1 of 1 seats/.test(x)), h.reasons.join("; "));
});
