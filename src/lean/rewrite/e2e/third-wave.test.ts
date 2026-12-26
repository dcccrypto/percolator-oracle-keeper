/** What the third audit wave found (26 Dec), each as its own case on the real programs: every one of them failed on ce534c2c. */
import assert from "node:assert/strict";
import { Transaction, type PublicKey } from "@solana/web3.js";
import { moneyOf } from "../winners.js";
import { missingPush, type PushFeed } from "./pushworld.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import { FR, U, test } from "./world.js";

const T = { skip: missingPush, timeout: 600_000 };
const open = (w: SeatWorld, s: Seat): boolean => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n);
const tell = (w: SeatWorld, f: PushFeed, price: bigint): void => { w.post(f, price); void w.tell(f.key); };
const posts = (w: SeatWorld, f: PushFeed, ms: number, every = 8_000): void => { for (let at = every; at < ms; at += every) w.later.push({ ms: w.ms + at, f: () => { if (f.live) tell(w, f, f.price); } }); };
const sit = (w: SeatWorld, p: Pool, usd: bigint, bps: bigint, buys = true): Seat => { const s = w.sit(p, (usd * U * bps) / 10_000n), r = w.fill(s, buys, usd * U); assert.ok(r.ok, `fill ${r.code}`); return s; };
async function stage(pool: bigint) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 40_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); return { w, f, k, l, p: w.pool(l, pool * U) };
}
/** somebody else moves the mark too, so only the closes are the keeper's */
const cranks = (w: SeatWorld, f: PushFeed, l: { relay: PublicKey; market: PublicKey }, ms: number, on: () => boolean): void => { for (let at = 2_000; at < ms; at += 2_000) w.later.push({ ms: w.ms + at, f: () => { if (on()) w.send([FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator })]); } }); };
/** behind one address one node of five says a slot that is `by` ahead */
const oneOfFive = (k: ReturnType<SeatWorld["launchKeeper"]>, by: number, on: () => boolean): void => { const conn = k.chain.o.conn as any; let n = 0; (k.chain.o as any).conn = new Proxy(conn, { get: (t, x) => (x === "getMultipleAccountsInfoAndContext" ? async (keys: unknown, o: unknown) => { const r = await t[x](keys, o); return on() && ++n % 5 === 0 ? { context: { slot: r.context.slot + by }, value: r.value } : r; } : typeof t[x] === "function" ? t[x].bind(t) : t[x]) }); };

for (const by of [0, 200]) test(`T_SLOT_FALL_${by} one node of five is ${by} slots ahead, and the price falls by 40 %: all five are closed in time, the buffer pays nothing`, T, async () => {
  const { w, f, k, l, p } = await stage(100_000n); let on = false; oneOfFive(k, by, () => on); const all = Array.from({ length: 5 }, () => sit(w, p, 1_500n, 2_200n)); posts(w, f, 400_000); cranks(w, f, l, 400_000, () => on); await w.run(k, 25_000);
  on = true; const had = w.M(l.market).buffer; tell(w, f, 600_000n); await w.run(k, 160_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.equal(had - w.M(l.market).buffer, 0n); assert.ok(w.landed.some((x) => x.ok && x.ops.includes("risk_controller:22"))); assert.ok(Math.abs(w.slot - k.chain.slot) < 40);
});
for (const by of [0, 200]) test(`T_SLOT_RISE_${by} the same with a price that goes to six times: the winners are closed, the pool keeps four fifths`, T, async () => {
  const { w, f, k, l, p } = await stage(50_000n); let on = false; oneOfFive(k, by, () => on); for (let i = 0; i < 5; i++) sit(w, p, 1_500n, 13_300n); posts(w, f, 1_500_000); cranks(w, f, l, 1_500_000, () => on); await w.run(k, 25_000);
  on = true; const money = () => moneyOf(w.P(p.lp), w.M(l.market)), had = money(); let least = had; tell(w, f, 6n * U); for (let i = 0; i < 200 && w.M(l.market).markPrice < (55n * U) / 10n; i++) { await w.run(k, 4_000); const x = money(); if (x < least) least = x; }
  assert.ok(least * 10n >= had * 8n, `${(least * 100n) / had} % left`); assert.equal(k.winners.stats.filled, 5);
});
test("T_FILL_OVER the first winner in a transaction has more than the pool holds: the others in it are not refused (Core 122), and all are free at once", T, async () => {
  const { w, f, k, p } = await stage(40_000n); sit(w, p, 1_500n, 60_000n, false); for (const n of [2_000n, 500n, 500n]) sit(w, p, n, 5_000n); posts(w, f, 2_500_000, 10_000); await w.run(k, 30_000); tell(w, f, 6n * U); await w.run(k, 2_000_000, () => k.winners.stats.filled >= 3);
  assert.equal(k.winners.stats.filled, 3); assert.deepEqual(w.lines.filter((x) => /REFUSED STOP.*122/.test(x)), []);
});
for (const pct of [95n, 105n]) test(`T_MARK_WAITS_${pct} the newest price is over 60 slots old and ${pct > 100n ? "against" : "for"} the pool: ${pct > 100n ? "the mark waits for the pushers on purpose, which is a warning and not work that nobody did" : "the mark follows"}`, T, async () => {
  const { w, f, k, l, p } = await stage(50_000n); sit(w, p, 1_000n, 5_000n); f.live = false; await w.run(k, 25_000); w.post(f, (U * pct) / 100n); w.pass(26_000); const was = w.M(l.market).markPrice; let worst = 0; for (let i = 0; i < 10; i++) { await w.run(k, 2_000); worst = Math.max(worst, k.health().code); }
  assert.equal(worst, pct > 100n ? 1 : 0); assert.equal(w.M(l.market).markPrice === was, pct > 100n); if (pct > 100n) assert.match([...k.prices.alarms.values()].join(), /waits for the price pushers/);
});
for (const leaves of [false, true]) test(`T_LOST_FEE_${leaves} a transaction for two seats is lost${leaves ? ", and the last of the two leaves before anybody looks" : ""}: the next one in this market offers more`, T, async () => {
  const { w, f, k, l, p } = await stage(50_000n); const conn = k.chain.o.conn as any; let armed = false, dropped = 0;
  (k.chain.o as any).conn = new Proxy(conn, { get: (t, x) => (x === "sendRawTransaction" ? async (raw: Uint8Array, o: unknown) => { if (armed && Buffer.from(raw).includes(w.ids.risk_controller.toBuffer())) { dropped++; armed = false; return `2${"1".repeat(86)}`; } return t[x](raw, o); } : typeof t[x] === "function" ? t[x].bind(t) : t[x]) });
  const both = [sit(w, p, 1_200n, 2_250n), sit(w, p, 1_000n, 2_250n)]; posts(w, f, 200_000); await w.run(k, 25_000); tell(w, f, 750_000n); armed = true; await w.run(k, 80_000, () => dropped > 0); assert.equal(dropped, 1); const asked = [...(k as any).asked.keys()]; assert.equal(asked.length, 2);
  if (leaves) { const him = both.find((x) => x.pfl.toBase58() === asked[1])!; w.deposit(him.pfl, 200n * U); assert.ok(w.fill(him, false, w.P(him).legs[0].rawBasis, true, w.M(l.market).markPrice).ok); }
  w.pass(5_000); await k.round(); await k.round(); assert.equal(k.chain.fees.lost, 1); assert.equal(k.chain.fees.tip([l.market.toBase58()]), 20_000);
});
test("T_OWN_WISH a wish of his own is left on the seat, the program refuses it (1052: too far from the mark in a rally), and his pool is past its stop again: he is marked all the same, his wish stays, and he is closed", T, async () => {
  const { w, f, k, p } = await stage(50_000n), him = sit(w, p, 1_500n, 13_300n), state = () => w.get(him.seat)!.data[6]; posts(w, f, 600_000); await w.run(k, 25_000);
  const a = w.get(him.seat)!, d = Buffer.from(a.data); d[6] = 1; d[7] = 1; d.writeBigUInt64LE(1_500n * U, 112); d.writeBigUInt64LE(0n, 120); d.writeBigUInt64LE(BigInt(w.slot), 128); d.writeBigUInt64LE(BigInt(Number(w.unix)), 136); w.set(him.seat, d, a.owner, a.lamports);
  (k.winners as any).marked.set(him.pfl.toBase58(), { cfg: p.cfg.toBase58(), seat: him.seat, since: BigInt(w.slot - 20), asked: w.slot - 20, seen: w.slot - 1, own: BigInt(w.slot) }); const b = w.get(p.cfg)!, book = Buffer.from(b.data); book.writeBigUInt64LE(15_000n * U, 392); w.set(p.cfg, book, b.owner, b.lamports);
  let refused = 0; w.fault = (m, x) => { if (m !== "sendTransaction" || state() !== 1) return undefined; const at = Transaction.from(x[0]).instructions.findIndex((i) => i.programId.equals(w.ids.risk_controller) && i.data[0] === 16); if (at < 0) return undefined; refused++; throw Object.assign(new Error(`Transaction simulation failed: Error processing Instruction ${at}: custom program error: 0x41c`), { logs: [] }); };
  const from = w.slot; await w.run(k, 40_000, () => state() === 2); assert.equal(state(), 2, `nobody marks him, his wish was refused ${refused} times`); assert.ok(w.slot - from <= 60, `${w.slot - from} slots`); assert.equal(w.get(him.seat)!.data.readBigUInt64LE(112), 1_500n * U); await w.run(k, 60_000, () => !open(w, him)); assert.ok(!open(w, him));
});
for (const lag of [0, 8, 35]) test(`T_LATE_FEED_${lag} one of three pushers is away, the others post in turn every 50 slots, and the node that shows the price is ${lag} slots late: the price goes to six times, and the mark never runs ahead of the closes`, T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: false, env: { LEAN_RPC_PER_MIN: "600" } }), was: { slot: number; a: NonNullable<ReturnType<SeatWorld["get"]>> }[] = [], keep = () => { const a = w.get(f.key)!; was.push({ slot: w.slot, a: { ...a, data: Buffer.from(a.data) } }); }; let on = false; const conn = k.chain.o.conn as any;
  (k.chain.o as any).conn = new Proxy(conn, { get: (t, x) => (x === "getMultipleAccountsInfoAndContext" ? async (keys: PublicKey[], o: unknown) => { const r = await t[x](keys, o); if (!on || !lag) return r; const slot = r.context.slot - lag, i = keys.findIndex((y) => y.equals(f.key)), old = was.filter((y) => y.slot <= slot).at(-1); k.chain.see(r.context.slot); return { context: { slot }, value: r.value.map((y: unknown, j: number) => (j === i && old ? old.a : y)) }; } : typeof t[x] === "function" ? t[x].bind(t) : t[x]) });
  await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 40_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 50_000n * U); for (let i = 0; i < 5; i++) sit(w, p, 1_500n, 13_300n); f.live = false; await w.run(k, 25_000); keep(); on = true;
  for (let i = 0; i < 300; i++) w.later.push({ ms: w.ms + i * 20_000, f: () => { f.each = [0, 1, 2].map((j) => (j === i % 2 ? 6n * U : null)); w.post(f, 6n * U); f.each = undefined; keep(); } });
  const money = () => moneyOf(w.P(p.lp), w.M(l.market)), had = money(); let least = had; for (let i = 0; i < 800 && w.M(l.market).markPrice < (58n * U) / 10n && k.winners.stats.filled < 5; i++) { await w.run(k, 5_000); const x = money(); if (x < least) least = x; } assert.ok(least * 10n >= had * 8n, `${(least * 100n) / had} % left, ${k.winners.stats.filled} of 5 closed`);
});
for (const cold of [false, true]) test(`T_FIRST_23_${cold} a token is at four and a half times its price, the shorts are below their line, and the pool could not carry the longs alone${cold ? "; the keeper has just started" : ""}: longs are closed against shorts first, the pool never holds more than half of its money`, T, async () => {
  const { w, f, k, l, p } = await stage(10_000n), rise = () => w.send([FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator })]); for (let i = 0; i < 8; i++) { sit(w, p, 240n, 208_000n); sit(w, p, 240n, 38_333n, false); } await w.run(k, 25_000);
  for (let i = 0; i < 400 && w.M(l.market).markPrice < (445n * U) / 100n; i++) { if (i % 5 === 0) w.post(f, (45n * U) / 10n); w.pass(12 * 400); rise(); } w.post(f, (45n * U) / 10n); posts(w, f, 100_000); assert.ok(w.M(l.market).markPrice >= (445n * U) / 100n, `the mark is ${w.M(l.market).markPrice}`);
  if (!cold) { /* (op 22 waits also while the seats of one side are not read, here the longs) */ const K = k as any, W = k.winners as any, key = l.market.toBase58(), first = (seat: (p: any) => unknown): boolean => { W.wideAt.clear(); k.winners.due(K.pooled(w.slot), k.markets, k.book.rows, seat as any, w.slot); return k.winners.first23(key, w.slot); }, long = (x: any): boolean => x.legs.some((y: any) => y.side === 1); K.under = () => []; K.stop = async () => {}; await w.run(k, 3_000); assert.ok(first((x) => K.seats.get(x))); assert.ok(first((x) => (long(x) ? null : K.seats.get(x)))); assert.ok(!first((x) => (long(x) ? { ...K.seats.get(x), cfg: "another pool" } : K.seats.get(x))), "nobody on that side"); delete K.under; delete K.stop; W.wideAt.clear(); }
  const now = cold ? w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "240" } }) : k, from = w.landed.length; let most = 0n; for (let i = 0; i < 40; i++) { await w.run(now, 1_000); const m = w.M(l.market), x = (w.P(p.lp).legs.reduce((n, y) => n + y.rawBasis, 0n) * m.markPrice) / U; if (x > most) most = x; }
  const ops = w.landed.slice(from).filter((x) => x.ok).flatMap((x) => x.ops), first = ops.findIndex((x) => x === "risk_controller:23"); assert.ok(first >= 0, "no pair was closed"); const at22 = ops.indexOf("risk_controller:22"); assert.ok(at22 < 0 || first < at22, "op 22 came first"); assert.ok(most <= 5_500n * U, `the pool held $${most / U}`);
});
test("T_NO_PRICE the pushers of the only market with positions are silent: after 10 s without a price that the program takes that is code 2, and over as soon as one posts", T, async () => {
  const { w, f, k, p } = await stage(50_000n); sit(w, p, 1_000n, 5_000n); posts(w, f, 60_000); await w.run(k, 60_000); assert.equal(k.health().code, 0); f.live = false; await w.run(k, 45_000); assert.ok(k.health().code < 2); await w.run(k, 45_000); assert.equal(k.health().code, 2); assert.match(k.health().reasons.join(), /no market with positions has a price of our pushers/); f.live = true; tell(w, f, U); await w.run(k, 10_000); assert.equal(k.health().code, 0, k.health().reasons.join());
});
