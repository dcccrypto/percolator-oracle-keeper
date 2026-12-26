/** What the second audit wave found (25 Dec), each as its own case on the real programs: every one of them failed on 6671d973. */
import path from "node:path";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, Transaction } from "@solana/web3.js";
import { askClose, closeWinner } from "../vendor/companions/orders.js";
import { Prices } from "../prices.js";
import { missingPush, USER_TERMS } from "./pushworld.js";
import { SeatWorld, type Seat } from "./seatworld.js";
import { FR, U, core, test } from "./world.js";

const SLOT = Number(process.env.SLOT_MS ?? 400), T = { skip: missingPush, timeout: 600_000 }, PER_MIN = { LEAN_RPC_PER_MIN: "600" };
const open = (w: SeatWorld, s: Seat): boolean => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n);
const posts = (w: SeatWorld, ms = 1_500_000, every = 10_000): void => { for (let at = every; at < ms; at += every) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) if (f.live) { w.post(f, f.price); void w.tell(f.key); } } }); };
const move = (w: SeatWorld, pct: bigint): void => { for (const f of w.feeds) { w.post(f, (U * pct) / 100n); void w.tell(f.key); } };
const writes = (tx: Transaction, k: PublicKey): boolean => tx.instructions.some((i) => i.keys.some((x) => x.isWritable && x.pubkey.equals(k)));
const tipOf = (tx: Transaction): number => Math.max(0, ...tx.instructions.filter((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 3).map((i) => Number(i.data.readBigUInt64LE(1))));
const opAt = (w: SeatWorld, tx: Transaction, n: number, about?: Set<string>): number => tx.instructions.findIndex((i) => i.programId.equals(w.ids.risk_controller) && i.data[0] === n && (!about || i.keys.some((x) => about.has(x.pubkey.toBase58()))));
const refusal = (at: number, code: string): Error => Object.assign(new Error(`Transaction simulation failed: Error processing Instruction ${at}: custom program error: ${code}`), { logs: [] });
const lost = (w: SeatWorld, sig: string): void => { const x = w as any; x.queue = x.queue.filter((y: any) => y.sig !== sig); };
/** the pool has lost $15,000 according to its own book: its winners are marked */
const past = (w: SeatWorld, cfg: PublicKey, n = 15_000n): void => { const a = w.get(cfg)!, d = Buffer.from(a.data); d.writeBigUInt64LE(n * U, 392); w.set(cfg, d, a.owner, a.lamports); };

async function stage(n: number, usd: bigint, o: { bps?: bigint; pool?: bigint; perMin?: number; feeMax?: string; maxOi?: bigint; told?: boolean; every?: number } = {}) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U, (o.maxOi ?? 20_000n) * U), k = w.launchKeeper({ told: o.told ?? true, env: { LEAN_RPC_PER_MIN: String(o.perMin ?? 600), ...(o.feeMax ? { LEAN_FEE_MAX: o.feeMax } : {}) } }); await w.run(k, 5_000);
  const l = o.maxOi ? w.launch(f, { terms: { ...USER_TERMS, maxOi: o.maxOi * U }, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }) : w.launchUser(f);
  await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, (o.pool ?? 130_000n) * U);
  const sit = (size = usd, buys = true, bps = o.bps ?? 2_165n): Seat => { const s = w.sit(p, (size * U * bps) / 10_000n), r = w.fill(s, buys, size * U); assert.ok(r.ok, `fill ${r.code}`); return s; };
  const all = Array.from({ length: n }, () => sit()); posts(w, 1_500_000, o.every ?? 10_000); await w.run(k, 40_000); return { w, f, k, l, p, all, sit };
}
const ahead = (w: SeatWorld, keys: readonly PublicKey[], by = 5_000) => ({ context: { slot: w.slot + by }, value: keys.map((x) => w.get(x)) });

test("G_RESET_PAUSE the first answer names a slot far ahead: a pause that ends after that is seen, and the market gets its price", T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), l = w.launchUser(f), halt = (on: boolean) => w.must([FR.setHalt(w.ids.feed_relay, { cfg: l.relay, guardian: w.admin.publicKey, halt: on })], [w.admin]); halt(true);
  const k = w.launchKeeper({ official: { T0: l }, told: true, env: PER_MIN }), key = l.market.toBase58(); let hit = 0; w.fault = (m, a) => (m === "getMultipleAccounts" && hit++ < 1 ? ahead(w, a[0]) : undefined);
  await w.run(k, 5_000, () => k.served.has(key)); await w.run(k, 25_000, () => k.chain.resets > 0); assert.ok(k.chain.resets > 0); halt(false); posts(w);
  await w.run(k, 40_000, () => !k.served.get(key)?.halted && w.M(l.market).markPrice > 0n); assert.equal(k.served.get(key)?.halted, false); assert.ok(w.M(l.market).markPrice > 0n);
});
test("G_RESET_MARKED a restart whose first answers name a slot far ahead: the winner that was marked before it is closed", T, async () => {
  const { w, k, p, all: [him] } = await stage(1, 1_500n, { bps: 9_000n, pool: 50_000n }); past(w, p.cfg); await w.run(k, 60_000, () => w.get(him.seat)!.data[6] === 2); assert.equal(w.get(him.seat)!.data[6], 2); past(w, p.cfg, 0n);
  const k2 = w.launchKeeper({ told: true, env: PER_MIN }), until = w.ms + 4_000; w.fault = (m, a) => (m === "getMultipleAccounts" && w.ms <= until ? ahead(w, a[0]) : undefined);
  await w.run(k2, 60_000, () => !open(w, him) && k2.chain.resets > 0); assert.ok(k2.chain.resets > 0); assert.ok(!open(w, him), `seat state ${w.get(him.seat)!.data[6]}`);
});
test("G_TWO_NODES behind one address a node that is 80 slots late answers in turn with a good one: the keeper goes by the good one, and when the price falls by 30 % all are closed", T, async (c) => {
  const { w, f, l, all } = await stage(3, 1_000n, { told: false }), before = w.get(f.key)!, k = w.launchKeeper({ told: false, env: PER_MIN }); let n = 0, fell = Infinity;
  w.fault = (m, a) => (m === "getMultipleAccounts" && (++n <= 4 || n % 2 === 1) ? { context: { slot: w.slot - 80 }, value: (a[0] as PublicKey[]).map((x) => (x.equals(f.key) && w.slot - 80 < fell ? before : w.get(x))) } : undefined);
  await w.run(k, 10_000, () => k.served.has(l.market.toBase58()) && k.book.rows.size >= 4); await w.run(k, 5_000); assert.ok(w.slot - k.chain.slot < 40, `its clock is ${w.slot - k.chain.slot} slots late`); w.post(f, (U * 70n) / 100n); fell = w.slot; const t = w.ms; await w.run(k, 140_000, () => !all.some((x) => open(w, x)));
  c.diagnostic(`${(w.ms - t) / 1000} s, mark ${w.M(l.market).markPrice}, ${all.filter((x) => open(w, x)).length} open`); assert.equal(all.filter((x) => open(w, x)).length, 0); assert.equal(k.chain.resets, 0);
});
test("G_WS_AHEAD the websocket is 45 slots ahead of the answers: its prices are used at once, and it does not move the clock", T, async () => {
  const w = new SeatWorld(), f = w.feed("P0", U), k = w.launchKeeper({ told: true, env: PER_MIN }); await w.run(k, 5_000); const l = w.launch(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n);
  w.trade(l.market, w.trader(1_000n * U), w.trader(1_000n * U), 100n * U); await w.run(k, 10_000); const had = k.stats.told;
  for (let i = 1; i <= 5; i++) { w.pass(1_200); await k.round(); await k.quiet(); w.post(f, (U * BigInt(100 - i * 2)) / 100n); const a = w.get(f.key)!; for (const x of [...w.listens.values()]) if (!x.program && x.key === f.key.toBase58()) x.f(a, { slot: w.slot + 45 }); for (let j = 0; j < 20; j++) await new Promise((r) => setImmediate(r)); await k.quiet(); }
  assert.ok(k.stats.told > had); assert.ok(k.chain.slot <= w.slot); assert.equal(k.chain.resets, 0);
});
test("G_WS_KNOWN a price that the websocket told is not replaced by an older one from a node that lags", T, async () => {
  const { w, f, k, l } = await stage(1, 1_000n), slot = w.slot, before = w.get(f.key)!, price = () => k.prices.feeds.get(l.market.toBase58())?.price; w.pass(2_000); w.post(f, (U * 80n) / 100n); const a = w.get(f.key)!;
  await k.priced(new Map([[f.key.toBase58(), { data: Buffer.from(a.data), owner: a.owner, lamports: a.lamports, slot: w.slot }]])); await k.quiet(); assert.equal(price(), 800_000n);
  w.fault = (m, x) => (m === "getMultipleAccounts" && (x[0] as PublicKey[]).some((y) => y.equals(f.key)) ? { context: { slot: slot + 1 }, value: (x[0] as PublicKey[]).map((y) => (y.equals(f.key) ? before : w.get(y))) } : undefined); await k.round(); await k.quiet(); assert.equal(price(), 800_000n);
});
for (const old of [true, false]) for (const short of [10n, 5n]) test(`G_PART${old ? "_OLD" : ""}_${short} on a public feed the pool holds ${short === 5n ? "half of what" : "nothing that"} a long below his line would need: ${old ? "with the controller of before nobody can close him yet, and that is no code 2" : "he is closed in time, the pool takes his place, and nobody pays for him"}`, T, async () => {
  const w = new SeatWorld(old ? { risk_controller: path.join(import.meta.dirname, "programs", "risk_controller_c33.so") } : {}), f = w.feed("PART", 100n * U), l = w.launch(f, { terms: { maxMoveBps: 50n } }); w.buffer(l.market, 10_000n * U); const p = w.pool(l, 50_000n * U), k = w.launchKeeper({ env: PER_MIN }); await w.run(k, 4_000, () => w.M(l.market).markPrice === 100n * U);
  const long = w.sit(p, 215n * U), other = w.sit(p, 500n * U); assert.ok(w.fill(long, true, 10n * U).ok); assert.ok(w.fill(other, false, short * U).ok); await w.run(k, 10_000); const buffer = w.M(l.market).buffer; w.post(f, 82n * U); await w.run(k, 60_000, () => w.M(l.market).markPrice <= 82n * U); await w.run(k, 25_000);
  assert.equal(open(w, long), old); if (!old) { assert.ok(open(w, other)); assert.ok(w.M(l.market).buffer >= buffer); } const h = k.health(); assert.notEqual(h.code, 2, h.reasons.join(" | "));
});
test("G_DUST_REFUSED twelve seats of $12 that were refused once do not go before new transactions of $1,400", T, async (c) => {
  const s = await stage(0, 200n, { perMin: 60, pool: 200_000n, maxOi: 50_000n }), { w, k } = s, tiny = new Set(Array.from({ length: 12 }, () => s.sit(12n, true, 2_165n).pfl.toBase58())), all = Array.from({ length: 70 }, () => s.sit(200n, true, 2_400n)); posts(w); await w.run(k, 40_000); const order: string[] = []; let began = false;
  w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; const tx = Transaction.from(a[0]); if (opAt(w, tx, 22) < 0) return undefined; w.pass(1_400); const bad = opAt(w, tx, 22, tiny); if (bad >= 0) { order.push(began ? "tiny" : "before"); throw refusal(bad, "0x411"); } began = true; order.push("large"); return undefined; };
  move(w, 70n); await w.run(k, 260_000, () => !all.some((x) => open(w, x))); c.diagnostic(order.join(" ")); assert.ok(!all.some((x) => open(w, x))); assert.ok(order.filter((x) => x === "before").length <= 40, order.join(" ")); const last = order.lastIndexOf("large"); assert.ok(order.slice(0, last).filter((x) => x === "tiny").length <= 1, order.join(" "));
});
test("G_LATE_ONE one transaction lands late while others are lost: the fee that they raised stays, and other markets do not wait longer", T, async () => {
  const { w, k, l, p, all } = await stage(16, 500n), send = w.accept.bind(w), fees: number[] = []; let late = false, floor = 0;
  w.accept = (raw: Buffer) => { const tx = Transaction.from(raw), sig = send(raw); if (!writes(tx, p.cfg)) return sig; if (!late) { late = true; const q = (w as any).queue.find((x: any) => x.sig === sig); if (q) q.at = w.slot + 14; floor = 320_000; } else if (tipOf(tx) < floor) lost(w, sig); return sig; };
  move(w, 70n); const track = () => { const n = k.chain.fees.tip([l.market.toBase58()]); if (n !== fees.at(-1)) fees.push(n); return false; }; await w.run(k, 160_000, () => { track(); return !all.some((x) => open(w, x)); }); await w.run(k, 35_000, track);
  assert.ok(fees.length > 2); assert.ok(fees.every((n, i) => !i || n > fees[i - 1]), fees.join(" ")); assert.equal(k.chain.patience("another market"), 8); assert.ok(!all.some((x) => open(w, x)));
});
test("G_LATE_ALL what counted as lost landed after all: with the last of them the fee is the first one again", T, async () => {
  const { w, k, l } = await stage(1, 1_000n), m = l.market.toBase58(), c = k.chain, tip = () => c.fees.tip([m]); c.lost(m, 1_000, "a", 990); c.lost(m, 1_020, "b", 1_010); assert.equal(tip(), 80_000); c.landed(m, 12, true); assert.equal(tip(), 80_000); c.landed(m, 12, true); assert.equal(tip(), 5_000);
  c.lost(m, 1_100, "p", 1_090, true); assert.equal(c.doubt.get("p")!.more, false); c.lost(m, 1_130, "q", 1_120); c.landed(m, 5, c.doubt.get("p")!.more, true); assert.equal(tip(), 20_000, "a price update that raised nothing takes nothing back"); assert.ok(w.slot > 0);
});
test("G_HASH_SILENT the question for a new blockhash gets no answer and the old one is refused: the next question is asked at once", T, async () => {
  const w = new SeatWorld(), k = w.launchKeeper({ env: PER_MIN }); await k.chain.blockhash(); w.pass(25_000); let n = 0; w.fault = (m) => (m === "getLatestBlockhash" && ++n === 1 ? new Promise(() => undefined) : undefined);
  await k.chain.blockhash(); k.chain.dropBlockhash(); const t = Date.now(); const all = await Promise.all([k.chain.blockhash(), k.chain.blockhash()]); assert.ok(Date.now() - t < 1_000); assert.equal(n, 2, "and many at once share it"); assert.equal(all[0], all[1]);
});
test("G_STOP_FEE another one offers more for the pool in a rise of five times, price updates still land: each op 21 or 16 that is lost raises the fee at once", T, async () => {
  const { w, f, k, p, all: [him] } = await stage(1, 9_000n, { bps: 9_000n, pool: 50_000n, every: 4_000 }), send = w.accept.bind(w), tips: number[] = []; w.accept = (raw: Buffer) => { const tx = Transaction.from(raw), sig = send(raw); if (writes(tx, p.cfg)) { tips.push(tipOf(tx)); if (tipOf(tx) < 320_000) lost(w, sig); } return sig; };
  w.post(f, 5n * U); void w.tell(f.key); await w.run(k, 1_200_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.ok(tips.filter((x) => x === 5_000).length <= 1, tips.join(" "));
});
test("G_TWO_UNSENT the node takes no op 23 (503): op 22 goes on waiting for it, for as long as it may; when it was refused by the program it had its turn", T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("L23", 100n * U, 1_000_000n * U), l = w.launchUser(f), key = l.market.toBase58(); w.buffer(l.market, 10_000n * U); const p = w.pool(l, 50_000n * U), k = w.launchKeeper({ env: PER_MIN }); await w.run(k, 4_000, () => w.M(l.market).markPrice === 100n * U);
  const long = w.sit(p, 15_000n * U), short = w.sit(p, 40_000n * U); assert.ok(w.fill(long, true, 80n * U).ok); assert.ok(w.fill(short, false, 80n * U).ok); await w.run(k, 25_000); const cr = FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator });
  for (let i = 0; i < 45 && w.M(l.market).markPrice < 380n * U; i++) { w.pass(30_000); w.post(f, 400n * U); for (let j = 0; j < 15; j++) { w.pass(400); w.send([cr]); } }
  let n = 0, err: (at: number) => Error = () => new Error("503 Service Unavailable"); w.fault = (m, a) => { const at = m === "sendTransaction" ? opAt(w, Transaction.from(a[0]), 23) : -1; if (at < 0) return undefined; n++; throw err(at); }; const go = async (ms: number) => { w.pass(ms); w.post(f, 400n * U); await k.round(); await k.quiet(); }, first = () => k.winners.first23(key, w.slot);
  await go(400); assert.ok(n > 0); assert.ok(first()); await go(4_800); assert.ok(first(), "nothing was sent yet"); for (let i = 0; i < 14 && first(); i++) await go(4_800); assert.ok(!first(), "but not for good");
  (k.winners as any).wideAt.clear(); (k.winners.o.batch as any).marks.clear(); err = (at) => refusal(at, "0x411"); await go(400); assert.ok(first()); await go(4_800); assert.ok(!first(), "the program refused it: it had its turn");
});
for (const size of [98, 99, 100]) test(`G_SPARE_${size} a read of ${size} accounts that has to be, and a pool that always wants one more: resting seats still get their turn`, T, async () => {
  const { w, k } = await stage(1, 500n), mine = k as any, rest = Keypair.generate().publicKey, may = Keypair.generate().publicKey, wants = mine.wants.bind(mine), stop = k.winners.wants.bind(k.winners); let pad: PublicKey[] = [], n = 0, had = 0;
  mine.wants = (x: unknown) => ({ ...wants(x), rest: [rest.toBase58()] }); (k.winners as any).wants = (...a: Parameters<typeof stop>) => ({ must: [...stop(...a).must, ...pad, ...(size === 100 ? [may] : [])], may: [may] });
  w.fault = (m, a) => { if (m === "getMultipleAccounts") for (const x of a[0] as PublicKey[]) if (x.equals(rest)) had++; else if (size === 100 || !x.equals(may)) n++; return undefined; }; await k.round(); await k.quiet(); let full = 0, seen = 0;
  for (let i = 0; i < 40 && full < 8; i++) { pad = Array.from({ length: Math.max(0, pad.length + size - n) }, () => Keypair.generate().publicKey); n = had = 0; w.pass(1_000); await k.round(); await k.quiet(); if (n === size) { full++; seen += had; } } assert.equal(full, 8); assert.ok(seen >= 1 && (size !== 98 || seen === 8), `${seen} of ${full}`);
});
test("G_WISH_DONE the wish that a forced close left is settled: nothing of it is remembered, and he is not marked and filled in one round", T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("WISH", U), k = w.launchKeeper({ told: true, env: PER_MIN }); await w.run(k, 5_000); const l = w.launch(f, { terms: { ...USER_TERMS, imBps: 9_900n, mmBps: 4_950n }, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } });
  await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 10_000n * U, { lLaunch: 101n, lev: [101n, 101n, 101n] }), sh = w.sit(p, (1_700n * U * 150_000n) / 10_000n); assert.ok(w.fill(sh, false, 1_700n * U).ok); const him = w.sit(p, (2_000n * U * 10_500n) / 10_000n), key = him.pfl.toBase58(); assert.ok(w.fill(him, true, 2_000n * U).ok);
  posts(w, 4_000_000); await w.run(k, 40_000); const its = k as any, stop = its.stop; its.stop = async () => []; w.post(f, 9n * U); void w.tell(f.key); await w.run(k, 1_500_000, () => k.winners.over.size > 0); w.must([askClose(p.keys, { seat: him.seat, signer: him.kp.publicKey, qty: 2_000n * U, worst: 30n * U })], [him.kp]); its.stop = stop;
  const plan = k.winners.plan.bind(k.winners); let both = 0; k.winners.plan = (...a: Parameters<typeof plan>) => { const l2 = plan(...a); if (["ask", "fill"].every((x) => l2.some((i) => i.key === `${x}:${key}`))) both++; return l2; };
  await w.run(k, 200_000, () => w.get(him.seat)!.data[6] === 1); assert.equal(w.get(him.seat)!.data[6], 1); await w.run(k, 30_000, () => w.get(him.seat)!.data[6] === 0); await w.run(k, 2_000); assert.equal(w.get(him.seat)!.data[6], 0); assert.equal((k.winners.o.batch as any).marks.get(`fill:${key}`), undefined); assert.equal(both, 0);
});
test("G_FILL_TWO two marked winners in one transaction, and the first takes all that the pool holds: none is refused", T, async () => {
  const s = await stage(0, 1_000n, { bps: 9_000n, pool: 50_000n }), { w, k, p } = s, two = [s.sit(2_000n, true, 9_000n), s.sit(2_000n, true, 9_000n)]; s.sit(2_000n, false, 9_000n); posts(w); await w.run(k, 20_000); past(w, p.cfg); await w.run(k, 80_000, () => two.some((x) => !open(w, x)) && two.every((x) => w.get(x.seat)!.data[6] !== 2));
  assert.ok(two.some((x) => !open(w, x))); assert.ok(two.every((x) => w.get(x.seat)!.data[6] !== 2)); /* (one is enough: the pool holds nothing any more) */ const bad = w.lines.filter((x) => /REFUSED STOP/.test(x)); assert.deepEqual(bad, []);
});
test("G_REFRESH_OTHER a marked winner on one market does not spend what is kept for closings on losers of another one", T, async () => {
  const w = new SeatWorld(), [fA, fB] = ["A", "B"].map((n) => w.pushFeed(n, U)), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "60" } }); await w.run(k, 5_000); const lA = w.launchUser(fA), lB = w.launchUser(fB); await w.run(k, 60_000, () => [lA, lB].every((x) => w.M(x.market).markPrice > 0n)); w.buffer(lA.market, 5_000n * U);
  const pA = w.pool(lA, 50_000n * U), pB = w.pool(lB, 50_000n * U), him = w.sit(pA, 5_000n * U), long = w.sit(pB, 5_000n * U), short = w.sit(pB, 5_000n * U); assert.ok(w.fill(him, true, 1_500n * U).ok); assert.ok(w.fill(long, true, 1_000n * U).ok); assert.ok(w.fill(short, false, 1_000n * U).ok); posts(w); await w.run(k, 30_000);
  w.post(fB, (U * 102n) / 100n); void w.tell(fB.key); await w.run(k, 30_000, () => w.M(lB.market).markPrice >= (U * 1_018n) / 1_000n); past(w, pA.cfg); await w.run(k, 30_000, () => w.get(him.seat)!.data[6] === 2); (k as any).refreshMs.clear(); k.chain.bucket.empty(); k.chain.own.empty(); (k.chain as any).had.set("refresh", w.ms);
  const had = k.stats.refreshed; await k.round(); await k.quiet(); assert.ok(k.winners.forced(w.slot).size > 0); assert.equal(k.stats.refreshed, had);
});
test("G_QUOTE_AHEAD the second price of a pair is from ahead of the clock: the price that was known before is not used any more, as with the first", T, async () => {
  const w = new SeatWorld(), base = w.feed("SOL", 100n * U), quote = w.feed("USDC", U), key = Keypair.generate().publicKey, id = key.toBase58(), k = w.launchKeeper({ env: PER_MIN }), prices = new Prices({ pins: (k as any).o.cfg.pins, batch: k.cranks, now: () => w.ms }), served: any = [{ market: key, key: id, name: "PAIR", official: true, oracle: "adapter", cfg: Keypair.generate().publicKey, authority: key, maxConfBps: 10_000n, sources: [base.key, quote.key], maxSourceAge: 60n, halted: false }];
  const m: any = { key: id, status: 0, markPrice: 95n * U, lastOracleSlot: BigInt(w.slot), maxStaleness: 600n, maxMoveBps: 90n, oiLong: 10n * U, oiShort: 10n * U, rawBasisLong: 10n * U, rawBasisShort: 10n * U, fundingCfg: 0n }, acct = (f: typeof base, bad = false) => { const a = w.get(f.key)!, data = Buffer.from(a.data); if (bad) data.writeBigInt64LE(w.unix + 120n, 93); return { data, owner: a.owner, lamports: a.lamports, slot: w.slot }; };
  const go = (a: boolean, b: boolean) => { prices.plan(served, new Map([[id, m]]), new Map([[base.key.toBase58(), acct(base, a)], [quote.key.toBase58(), acct(quote, b)]]), w.unix, w.slot); return prices.feeds.has(id); }; assert.ok(go(false, false)); assert.ok(!go(true, false)); assert.ok(go(false, false)); assert.ok(!go(false, true));
});
for (const to of [500n, 50n]) test(`G_FLOOR_${to} a token falls by ${to === 50n ? "99.5 %, to where a mark can not move any more: no crank is sent for nothing, and that is code 1 and no code 2" : "95 %: its mark follows"}`, T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("RUG", 10_000n), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "240" } }); await w.run(k, 5_000); const l = w.launchUser(f), mark = () => w.M(l.market).markPrice; await w.run(k, 60_000, () => mark() > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 50_000n * U), s = w.sit(p, 500n * U); assert.ok(w.fill(s, true, 10_000n * U).ok); await w.run(k, 10_000);
  f.price = to; posts(w, 6_000_000); await w.run(k, 4_200_000, () => w.feedOf(f).limPrice <= to && mark() <= (to > 111n ? to : 111n)); await w.run(k, 120_000); assert.equal(mark(), to > 111n ? to : 111n); const h = k.health(); assert.ok(k.cranks.stats.refused <= 2, `${k.cranks.stats.refused} refused`); assert.equal(h.code, to > 111n ? 0 : 1, h.reasons.join(" | ")); if (to < 111n) assert.match(h.reasons.join(" "), /can not move any more/);
});
/** five winners of $1,500 on a pool of $50,000, and pushers that post one after the other; what the pool has left, in percent */
async function rise(times: bigint, everyMs: number, away: boolean, late = 0) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "240" } }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 10_000n * U); const p = w.pool(l, 50_000n * U);
  const all = Array.from({ length: 5 }, () => { const s = w.sit(p, 2_000n * U); assert.ok(w.fill(s, true, 1_500n * U).ok); return s; }); await w.run(k, 30_000); f.live = false; const was = new Map<number, ReturnType<typeof w.get>>(), snap = () => { was.set(w.slot, w.get(f.key)); };
  const one = (i: number) => { f.each = [0, 1, 2].map((j) => (j === i ? times * U : null)); w.post(f, times * U); f.each = undefined; snap(); }; snap(); for (let t = 0; t < 900_000; t += everyMs) for (const [i, at] of [[0, 0], [2, 0.25], [1, 0.5]]) if (i !== 2 || !away) w.later.push({ ms: w.ms + t + Math.floor(everyMs * at), f: () => one(i) });
  if (late) w.fault = (m, a) => { if (m !== "getMultipleAccounts") return undefined; const at = Math.max(...[...was.keys()].filter((x) => x <= w.slot - late)); return Number.isFinite(at) ? { context: { slot: w.slot - late }, value: (a[0] as PublicKey[]).map((x) => (x.equals(f.key) ? was.get(at)! : w.get(x))) } : undefined; };
  const wealth = () => { const x = w.P(p.lp); return x.capital + x.totalLockedMm + x.legs.reduce((n, y) => n + y.posPnl + core.unsettledPnl(w.M(l.market), y), 0n); }, had = wealth(), round = k.round.bind(k); let code = 0; k.round = async () => { if (late) k.chain.see(w.slot); /* (the websocket shows newer slots) */ const n = await round(); code = Math.max(code, k.health().code); return n; };
  await w.run(k, 850_000, () => !all.some((s) => open(w, s))); return { left: Number((wealth() * 1_000n) / had) / 10, open: all.filter((s) => open(w, s)).length, code, mark: Number(w.M(l.market).markPrice) / 1e6 };
}
for (const [name, times, every, away, late] of [["6X", 6n, 125, false, 0], ["6X_AWAY", 6n, 125, true, 0], ["4X_LATE", 4n, 50, true, 38]] as const) test(`G_OLD_${name} a token rises to ${times} times, posts every ${every} slots${away ? ", one of three pushers is away" : ""}${late ? `, the node is ${late} slots late` : ""}: the mark never runs ahead of the stops, the pool keeps three quarters of its money`, T, async (c) => {
  const x = await rise(times, every * SLOT, away, late); c.diagnostic(JSON.stringify(x)); assert.ok(x.left >= 75, `${x.left} % left`); if (name === "6X_AWAY") assert.ok(x.open === 0 || x.code === 2, "and when it has to wait it says so"); else assert.equal(x.open, 0, "their price is young enough: they are closed");
});
test("G_OLD_STOP a pool is past its stop and its price is too old to act on: that is code 2, for as long as it lasts", T, async () => {
  const { w, f, k, p, all: [him] } = await stage(1, 1_500n, { bps: 9_000n, pool: 50_000n }); f.live = false; w.later.length = 0; w.pass(30_000); past(w, p.cfg); await w.run(k, 20_000); assert.ok(open(w, him)); const h = k.health(); assert.equal(h.code, 2); assert.match(h.undone.work.map((x) => x.what).join(" "), /winner\//); assert.equal(k.winners.stats.asked, 0);
});
test("G_STATUS_429 the node refuses the question what became of our transactions once: it is asked again after 2 s, and the fees go on rising", T, async () => {
  const { w, k, p, all } = await stage(5, 1_000n), send = w.accept.bind(w); let n = 0, asked: number[] = []; w.accept = (raw: Buffer) => { const tx = Transaction.from(raw), sig = send(raw); if (writes(tx, p.cfg) && tipOf(tx) < 100_000) lost(w, sig); return sig; };
  w.fault = (m) => { if (m !== "getSignatureStatuses") return undefined; asked.push(w.ms); if (n++ === 0) throw new Error("429 Too Many Requests"); return undefined; }; move(w, 70n); await w.run(k, 160_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.ok(asked.length > 1 && asked[1] - asked[0] < 6_000, asked.join(" ")); assert.equal(k.closer.stats.sent, 0, "nobody went broke");
  w.fault = (m) => { if (m === "getSignatureStatuses") { asked.push(w.ms); throw new Error("-32601: Method not found"); } return undefined; }; asked = []; for (let i = 0; i < 20; i++) { k.chain.unsure.set(`s${i}`, { market: "m", slot: k.chain.slot - 20 }); await (k as any).lost(k.chain.slot); w.pass(1_000); } assert.equal(asked.length, 1, "a node that does not know the question is not asked all the time");
});
test("G_LAG_LOST a stranger has 110 empty markets, so the seats are read from another node that is 35 slots late, and another one offers more in a fall of 40 %: each op 22 that the chain does not know is sent again at once, and the buffer pays nothing", T, async (c) => {
  const { w, f, k, l, all } = await stage(7, 1_000n, { perMin: 240, feeMax: "20000000", every: 6_000 }), f0 = w.pushFeed("EMPTY", U), send = w.accept.bind(w); for (let i = 0; i < 110; i++) w.launchUser(f0); await w.run(k, 40_000, () => k.served.size >= 111);
  w.post(f, (U * 915n) / 1_000n); void w.tell(f.key); await w.run(k, 60_000, () => w.M(l.market).markPrice <= (U * 920n) / 1_000n); assert.ok(all.every((x) => open(w, x))); const had = w.M(l.market).buffer; let n = 0;
  w.accept = (raw: Buffer) => { const tx = Transaction.from(raw); return opAt(w, tx, 22) >= 0 && tipOf(tx) < 6_000_000 ? `low${++n}` : send(raw); };
  w.fault = (m, a) => (m === "getMultipleAccounts" && !(a[0] as PublicKey[]).some((x) => x.equals(SYSVAR_CLOCK_PUBKEY)) ? { context: { slot: Math.max(1, w.slot - 35) }, value: (a[0] as PublicKey[]).map((x) => w.get(x)) } : undefined);
  w.post(f, (U * 60n) / 100n); void w.tell(f.key); const from = w.slot; await w.run(k, 180_000, () => !all.some((x) => open(w, x))); const slots = w.slot - from, paid = Number(had - w.M(l.market).buffer) / 1e6;
  c.diagnostic(`${n} lost, all closed after ${slots} slots, the buffer paid $${paid}`); assert.ok(n >= 4); assert.ok(!all.some((x) => open(w, x))); assert.equal(paid, 0); assert.ok(slots <= 150, `${slots} slots`);
});
test("G_FILL_PART the program refuses to close all that a marked winner's seat asks for: the keeper asks for the pool's part only, and he is out", T, async () => {
  const { w, k, p, all: [him] } = await stage(1, 1_500n, { bps: 9_000n, pool: 50_000n }); let n = 0; w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; const tx = Transaction.from(a[0]), at = opAt(w, tx, 16); if (at >= 0 && tx.instructions[at].data.length === 1) { n++; throw refusal(at, "0x41c"); } return undefined; };
  past(w, p.cfg); await w.run(k, 60_000, () => !open(w, him)); assert.ok(n > 0); assert.ok(!open(w, him));
});
for (const usd of [300n, 12n]) test(`G_FORCED_REFRESH_${usd} a winner without other money is marked, the price falls a little, and those who owe him (${usd === 12n ? "less than a dollar each" : "one short"}) were settled 5 s before: they are settled again at once (else the program refuses to fill him, 108)`, T, async (c) => {
  const few = usd === 12n, { w, f, k, l, p, sit } = await stage(0, 1_000n, { pool: 50_000n }), him = sit(1_500n), others = Array.from({ length: few ? 8 : 1 }, () => sit(usd, false, 90_000n)), tidy = (k as any).tidy.bind(k), state = () => w.get(him.seat)!.data[6], owed = () => others.map((x) => -core.unsettledPnl(w.M(l.market), w.P(x).legs[0])), settle = (x: Seat) => w.must([core.refreshPortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: x.pfl, markets: [l.market] })]);
  const to = async (pct: bigint) => { w.post(f, (U * pct) / 100n); void w.tell(f.key); await w.run(k, 1_500_000, () => w.M(l.market).markPrice >= (U * (pct * 10n - 2n)) / 1_000n); }; let was = false; if (!few) (k as any).tidy = async () => {}; await to(420n); if (few) { for (const x of others) settle(x); (k as any).tidy = async () => {}; await to(424n); }
  settle(him); assert.ok(owed().every((x) => x > 0n && (!few || x < U)), owed().join(" ")); (k as any).tidy = tidy; past(w, p.cfg); w.later.length = 0; posts(w, 200_000, 4_000); for (const x of others) (k as any).refreshMs.set(x.pfl.toBase58(), w.ms - 5_000); w.post(f, U * 390n / 100n); void w.tell(f.key); const from = w.slot, had = k.stats.refreshed; await w.run(k, 60_000, () => { was ||= state() === 2; return was && state() !== 2; });
  c.diagnostic(`${was ? "marked" : "not marked"}, filled after ${w.slot - from} slots, ${k.stats.refreshed - had} settled`); assert.ok(k.stats.refreshed - had >= others.length, "all who owe him, also the small ones"); assert.ok(was && state() !== 2); assert.ok(w.slot - from <= 45, `${w.slot - from} slots`);
});
for (const seen of [true, false]) test(`G_FOREIGN_MARK_${seen} somebody else marks a winner in the moment in which his pool is over the line${seen ? "" : ", while we hear nothing from the node"}, and it is well again at once: the keeper sees the mark all the same, and fills it`, T, async () => {
  const { w, k, p, all: [him] } = await stage(1, 1_500n, { bps: 9_000n, pool: 50_000n }), state = () => w.get(him.seat)!.data[6]; if (seen) past(w, p.cfg, 9_000n); await w.run(k, 20_000); assert.equal(k.winners.over.size, 0); const asked = k.winners.stats.asked;
  past(w, p.cfg, 10_500n); const s = w.send([closeWinner(p.keys, { seat: him.seat, portfolio: him.pfl })]); assert.ok(s.ok, `op 21 ${s.code} ${s.logs?.slice(-3).join(" | ")}`); const a = w.get(p.cfg)!, d = Buffer.from(a.data); if (seen) d.writeBigUInt64LE(9_000n * U, 392); else d.writeBigUInt64LE((d.readBigUInt64LE(400) * 3n) / 2n, 400); /* (marked at the top of a jump, and the price came back: less than half way to the line, only the book tells) */ w.set(p.cfg, d, a.owner, a.lamports); if (!seen) w.deposit(p.lp.pfl, 52_000n * U); assert.equal(state(), 2);
  const from = w.slot; await w.run(k, 60_000, () => state() !== 2); assert.notEqual(state(), 2); assert.ok(w.slot - from <= 75, `${w.slot - from} slots`); assert.equal(k.winners.stats.asked, asked); assert.ok(k.winners.stats.filled > 0);
});
test("G_MARK_AGAIN his own wish was left after a forced close, and somebody else marks the seat again: that is a mark like any other", T, async () => {
  const { w, k, p, all: [him] } = await stage(1, 1_500n, { bps: 9_000n, pool: 50_000n }), W = k.winners as any, key = him.pfl.toBase58(), a = w.get(him.seat)!, data = Buffer.from(a.data); data[6] = 2; data.writeBigUInt64LE(BigInt(w.slot), 128);
  W.marked.set(key, { cfg: p.cfg.toBase58(), seat: him.seat, since: 1n, asked: 1, seen: 1, own: BigInt(w.slot - 40) }); assert.equal(k.winners.forced(w.slot).size, 0); k.winners.use(new Map([[him.seat.toBase58(), { data, owner: a.owner, lamports: a.lamports, slot: w.slot }]]), (k as any).pooled(w.slot), w.slot); assert.equal(k.winners.forced(w.slot).size, 1); assert.equal(W.marked.get(key).own, undefined);
});
