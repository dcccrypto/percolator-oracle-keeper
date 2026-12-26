/**
 * The launch keeper with real seats: positions opened by priced orders against the pool, and closed against it (op 22 of the RiskController) as soon as they are below their maintenance margin. Terms and caps of the
 * launch: 20 % initial and 10 % maintenance margin, a side of a fifth of the pool. The buffer has to pay nothing.
 */
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import * as ord from "../vendor/companions/orders.js";
import { deriveTakerRec, parseTakerRec } from "../vendor/companions/risk.js";
import { missingPush } from "./pushworld.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import { closeUnder } from "../seats.js";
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

test("U_ONE below his margin he is closed against the pool, keeps what is left and can trade again; one with margin stays", T, async (c) => {
  const s = await stage(1, [1_000n]), { w, k, all: [him], pools: [p] } = s, rich = s.sit(p, 1_000n, 6_000n); fall(s, 85n); await w.run(k, 120_000, () => !open(w, him)); const kept = dollars(money(w, him)); c.diagnostic(`he keeps $${kept} of $205; ${under(w)[0]?.cu} units; the buffer paid $${paid(s)}`);
  assert.ok(!open(w, him)); assert.ok(open(w, rich)); assert.ok(kept >= 50 && kept <= 60, `$${kept}`); assert.equal(paid(s), 0); assert.equal(broke(w), 0); assert.equal(k.stats.refreshed, 0); const lp = w.P(p.lp).legs[0]; assert.equal(lp.rawBasis, w.P(rich).legs[0].rawBasis, "the pool holds what is left"); fine(s);
  await w.run(k, 60_000); w.deposit(him.pfl, 100n * U); const r = w.fill(him, true, 100n * U); assert.ok(r.ok, `${r.code}`);
});

test("U_JUMP the price falls by 30 % at once: they are closed at the feed's price while the mark is on its way, and nobody owes anything", T, async (c) => {
  const s = await stage(1, Array(20).fill(400n)), { w, k, all } = s; fall(s, 70n); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); c.diagnostic(`${under(w).length} transactions, ${broke(w)} closed broke, the buffer paid $${paid(s)}`); assert.ok(!all.some((x) => open(w, x))); assert.equal(paid(s), 0); assert.equal(broke(w), 0); fine(s);
});

test("U_GIFT whoever gets money right before the closing lands is left alone, the others in the same transaction are closed", T, async () => {
  const s = await stage(1, Array(7).fill(100n)), { w, k, all } = s; let lucky: Seat | null = null; const send = w.accept.bind(w);
  w.accept = (raw: Buffer) => { const sig = send(raw), i = w.signed.get(sig)!.tx.instructions.find((x) => x.data[0] === 22 && x.programId.equals(w.ids.risk_controller)); if (i && !lucky) { lucky = all.find((x) => x.pfl.equals(i.keys[11].pubkey))!; w.deposit(lucky.pfl, 50n * U); } return sig; };
  fall(s, 86n); await w.run(k, 200_000, () => all.filter((x) => open(w, x)).length <= 1); assert.ok(lucky); assert.deepEqual(all.filter((x) => open(w, x)), [lucky]); assert.equal(under(w)[0].ops.length, 1); assert.equal(paid(s), 0); fine(s);
});

test("U_REST a $5 position with a lot of margin is all that is left of a full market: it goes on", T, async () => {
  const s = await stage(1, Array(9).fill(1_000n)), { w, k, all, pools: [p] } = s, small = s.sit(p, 5n, 10_000n); fall(s, 70n); await w.run(k, 400_000, () => !all.some((x) => open(w, x)) && mark(w, p) <= (U * 71n) / 100n); assert.ok(!all.some((x) => open(w, x))); assert.ok(open(w, small)); assert.equal(paid(s), 0); fine(s);
});

test("U_SHORT the price rises: shorts are closed the same way; the pool takes over those on its own side, so they do not have to be broke first", T, async () => {
  const s = await stage(1, [2_000n], { bps: 6_000n }), { w, k, all: [long], pools: [p] } = s, short = s.sit(p, 500n, 2_050n, false); await w.run(k, 20_000); // the pool is short, and so is he
  fall(s, 125n); await w.run(k, 400_000, () => !open(w, short)); assert.ok(!open(w, short)); assert.ok(open(w, long)); assert.ok(under(w).length > 0); assert.equal(broke(w), 0); assert.equal(paid(s), 0); fine(s);
});

for (const who of ["POOL", "SEAT", "SEAT_BY_OP22"] as const) test(`U_DEAD_${who} the ${who === "SEAT_BY_OP22" ? "RiskController" : "Core"} closes the last long, who is broke, so the ${who === "POOL" ? "pool" : "seat"} on the other side keeps units that are worth no contract${who === "POOL" ? "" : ", and every order in the running market is refused"}: the keeper clears them, orders work, and the record of the seat follows`, T, async (c) => {
  const s = await stage(1, [500n]), { w, k, all: [him], pools: [p] } = s, other = who !== "POOL" ? s.sit(p, 500n, 9_000n, false) : null, held = other ?? p.lp, units = () => w.P(held).legs.reduce((n, l) => n + l.rawBasis, 0n), next = w.sit(p, 200n * U), order = () => w.fill(next, true, 50n * U), rec = (x: Seat) => parseTakerRec(w.get(deriveTakerRec(w.ids.risk_controller, p.cfg, x.pfl)[0])!.data).mag;
  await w.run(k, 20_000); (k as any).under = () => []; (k as any).stop = async () => {}; /* (only the Core closes him) */ if (who === "SEAT_BY_OP22") (k as any).close = async () => {}; let code: number | null | undefined, from = 0; fall(s, 78n); /* (it stops where he is broke: nothing but the units is in the way of an order) */
  /** anybody sends op 22 for him once he owes more than he has */ const op22 = () => { const q = w.P(him), l = q.legs[0], m = w.M(p.l.market); if (from || q.capital + q.totalLockedMm + l.posPnl + core.unsettledPnl(m, l) >= 0n) return; const x = w.send([closeUnder(w.ids.risk_controller, { cfg: p.cfg, percolator: w.ids.percolator, dex: w.dex.publicKey, market: p.l.market, lp: p.lp.pfl, relayCfg: p.l.relay, source: s.feeds[0].key }, [{ portfolio: him.pfl, seat: him.seat }])]); assert.ok(x.ok, `op 22 ${x.code}`); };
  await w.run(k, 400_000, () => { if (who === "SEAT_BY_OP22") op22(); if (!from && !open(w, him)) { from = w.slot; assert.ok(units() > 0n, "nothing is left over"); if (who === "POOL") return false; /* (there an order clears them itself) */ const r = order(); assert.ok(!r.ok && r.code !== 1050, `an order works, or its price is too far away: ${r.code}`); code = r.code; } return from > 0 && units() === 0n; });
  assert.equal(w.M(p.l.market).statusName, "Active"); assert.equal(broke(w), who === "SEAT_BY_OP22" ? 0 : 1); assert.equal(units(), 0n); const slots = w.slot - from, r = order(); assert.ok(r.ok, `${r.code}`); const seats = [him, ...(other ? [other] : [])]; const t = w.ms; await w.run(k, 200_000, () => seats.every((x) => rec(x) === 0n));
  c.diagnostic(`${who === "POOL" ? "units without contracts" : `orders were refused (${code ?? "overflow"})`} for ${slots} slots; the records followed after ${(w.ms - t) / 1000} s`); assert.ok(slots <= 25, `${slots} slots`); assert.ok(seats.every((x) => rec(x) === 0n)); assert.equal(w.conserved(), 0n);
});

test("U_DEAD_ALARM nothing clears those units for more than 12 s: health and the log say that the market refuses every order, and stop when they are cleared", T, async () => {
  const s = await stage(1, [500n]), { w, k, all: [him] } = s, says = () => /refuses every order for \d+ s/.test(k.health().reasons.join()); (k as any).under = () => []; (k as any).stop = async () => {}; let on = true;
  w.fault = (m, a) => { if (on && m === "sendTransaction" && Transaction.from(a[0]).instructions.some((x) => x.programId.equals(w.ids.percolator) && x.data[0] === 13)) throw new Error("fetch failed"); return undefined; };
  fall(s, 78n); await w.run(k, 400_000, () => !open(w, him)); await w.run(k, 8_000); assert.equal(k.ice.size, 1); assert.ok(!says(), "too early"); await w.run(k, 12_000); assert.ok(says(), k.health().reasons.join()); assert.equal(k.health().code, 2); assert.ok(w.lines.some((x) => /ALARM \w+ refuses every order/.test(x)));
  on = false; await w.run(k, 20_000); assert.equal(k.ice.size, 0); assert.ok(!says()); assert.ok(w.P(s.pools[0].lp).legs.length === 0);
});

test("U_BOUNCE below the maintenance margin at the mark, and the feed jumps up so far that he would be above the line there: he is closed at once all the same, not when he is broke", T, async (c) => {
  const s = await stage(1, [1_000n]), { w, k, all: [him], pools: [p] } = s, under = (k as any).under; (k as any).under = () => []; fall(s, 80n); await w.run(k, 400_000, () => mark(w, p) <= (U * 85n) / 100n); assert.ok(open(w, him)); assert.ok(mark(w, p) > (U * 84n) / 100n); (k as any).under = under;
  fall(s, 95n); const from = w.slot; await w.run(k, 60_000, () => !open(w, him)); c.diagnostic(`closed ${w.slot - from} slots after the jump, the mark at ${mark(w, p)}, he keeps $${dollars(money(w, him))}, the buffer paid $${paid(s)}`); assert.ok(!open(w, him)); assert.ok(w.slot - from <= 15, `${w.slot - from} slots`); assert.equal(paid(s), 0); assert.equal(broke(w), 0); assert.equal(w.conserved(), 0n);
});

test("U_BOUNCE_ASKED he was asked for in vain while the feed still saved him, so he waits longer each time; the moment he is below the maintenance margin at the mark he is asked for again", T, async () => {
  const s = await stage(1, [1_000n]), { w, k, all: [him], pools: [p] } = s; (k as any).asked.set(him.pfl.toBase58(), { slot: w.slot, n: 9, part: 0, at: (U * 95n) / 100n }); const under = (k as any).under; (k as any).under = () => []; const asked = (k as any).asked, keep = asked.get(him.pfl.toBase58());
  fall(s, 80n); await w.run(k, 400_000, () => mark(w, p) <= (U * 85n) / 100n); (k as any).under = under; fall(s, 95n); asked.set(him.pfl.toBase58(), { ...keep, slot: w.slot }); const from = w.slot; await w.run(k, 60_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.ok(w.slot - from <= 25, `${w.slot - from} slots: he waited as if nothing had changed`); assert.equal(broke(w), 0);
});

for (const others of [true, false]) test(`U_ALLY_${others} a short, a pool without the money to take him over, and the price rises by 25 %: ${others ? "he is closed against a long" : "nobody can be put against him, so he is closed once he is broke, by the Core"}`, T, async (c) => {
  const s = await stage(1, [2_000n], { bps: 6_000n }), { w, k, all: [long], pools: [p] } = s, short = s.sit(p, 500n, 2_050n, false); await w.run(k, 20_000); if (!others) (k as any).stop = async () => {}; // (op 23 is not asked for)
  const a = w.get(p.lp.pfl)!, d = Buffer.from(a.data); d.writeBigUInt64LE(150n * U, core.PflOff.capital); w.set(p.lp.pfl, d, a.owner, a.lamports); await w.run(k, 20_000); fall(s, 125n); await w.run(k, 600_000, () => !open(w, short));
  c.diagnostic(`the buffer paid $${paid(s)}, ${broke(w)} closed broke, op 22 ${under(w).length}, op 23 ${w.landed.filter((x) => x.ok && x.ops.includes("risk_controller:23")).length}; the long is ${open(w, long) ? "open" : "closed"}`); assert.ok(!open(w, short)); if (others) { assert.equal(paid(s), 0); assert.equal(broke(w), 0); } else assert.ok(paid(s) <= 25, `$${paid(s)}`);
});

test("U_OLD a program that does not know op 22: asked once in 10 minutes, and whoever is broke is closed by the Core", T, async () => {
  const s = await stage(1, Array(8).fill(200n)), { w, k, all } = s; let asked = 0; w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; if (Transaction.from(a[0]).instructions.some((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 22)) { asked++; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x7b"), { logs: [] }); } return undefined; };
  fall(s, 70n); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.ok(asked >= 1 && asked <= 2, `${asked}`); assert.equal(broke(w), 8); assert.ok(paid(s) <= 20, `$${paid(s)}`);
});

test("U_REUSED a seat is closed, and another wallet opens one with the same portfolio address: it is closed like any other", T, async () => {
  const s = await stage(1, [200n]), { w, k, all, pools: [p] } = s, P = w.ids, key = Keypair.generate(), sit = (usd: bigint, money: bigint): Seat => {
    const kp = Keypair.generate(), wallet = kp.publicKey; w.set(wallet, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000); w.must([...ord.prepareSeatIxs(p.keys, { wallet, payer: w.admin.publicKey, lamports: core.rentExempt(ord.SEAT_SIZE) }), core.createProgramAccount({ payer: w.admin.publicKey, account: key.publicKey, programId: P.percolator, space: core.PORTFOLIO_SIZE }), ord.openSeat(p.keys, { wallet, portfolio: key.publicKey }), ...(w.get(deriveTakerRec(P.risk_controller, p.cfg, key.publicKey)[0]) ? [] : [ord.seatRecord(p.keys, { payer: w.admin.publicKey, portfolio: key.publicKey })])], [kp, key]);
    w.deposit(key.publicKey, money); const x = { kp, pfl: key.publicKey, seat: ord.deriveSeat(P.risk_controller, p.cfg, wallet)[0], pool: p }, r = w.fill(x, true, usd * U); assert.ok(r.ok, `${r.code}`); return x; };
  const first = sit(20n, 50n * U); await w.run(k, 60_000); assert.ok(k.seats.get({ key: key.publicKey.toBase58(), owner: first.seat })); assert.ok(w.fill(first, false, 20n * U, true).ok); const purse = Keypair.generate().publicKey, b = Buffer.alloc(165); w.mint.toBuffer().copy(b, 0); w.admin.publicKey.toBuffer().copy(b, 32); b[108] = 1; const token = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"); w.set(purse, b, token);
  w.must([...ord.seatWithdraw(p.keys, { wallet: first.kp.publicKey, portfolio: key.publicKey, holds: false, dest: purse, mint: w.mint, vault: w.vault, tokenProgram: token, amount: w.P(key.publicKey).capital }), ord.closeSeat(p.keys, { wallet: first.kp.publicKey, portfolio: key.publicKey })], [first.kp]); const him = sit(1_000n, 216n * U); await w.run(k, 60_000); fall(s, 85n); await w.run(k, 200_000, () => !open(w, him) && !open(w, all[0])); assert.ok(!open(w, him)); assert.ok(!open(w, all[0])); assert.equal(paid(s), 0); fine(s);
});

test("U_RELAY the relay refuses the price for 10 s: true for every seat, so they still go together afterwards", T, async () => {
  const s = await stage(1, Array(28).fill(100n), { perMin: 60 }), { w, k, all } = s; let from = 0; w.fault = (m, a) => { if (m !== "sendTransaction" || !Transaction.from(a[0]).instructions.some((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 22)) return undefined; from ||= w.ms; if (w.ms - from > 10_000) return undefined; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x3c5"), { logs: [] }); };
  fall(s, 80n); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); assert.ok(from); assert.ok(!all.some((x) => open(w, x))); assert.equal(under(w).length, 4); assert.equal(paid(s), 0); assert.equal(w.conserved(), 0n);
});

test("U_BAD a seat that makes every transaction with it fail costs the others two rounds, and is closed by the Core when he is broke", T, async () => {
  const s = await stage(1, [1_000n, ...Array(13).fill(200n)]), { w, k, all } = s, bad = all[0], at = new Map<Seat, number>(); let from = 0; w.fault = (m, a) => { if (m !== "sendTransaction" || !Transaction.from(a[0]).instructions.some((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 22 && x.keys.some((y) => y.pubkey.equals(bad.pfl)))) return undefined; from ||= w.ms; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x411"), { logs: [] }); };
  fall(s, 70n); await w.run(k, 400_000, () => { for (const x of all) if (!open(w, x) && !at.has(x)) at.set(x, w.ms); return at.size === all.length; }); assert.equal(at.size, all.length); const last = Math.max(...all.slice(1).map((x) => at.get(x)!)); assert.ok(last - from <= 10_000, `${last - from} ms`); assert.equal(broke(w), 1); assert.equal(w.conserved(), 0n);
});

test("U_PLAN 5,000 seats below their margin: what is sent in this round is chosen in less than half a second", T, async (c) => {
  const s = await stage(1, [200n]), { w, k, all: [one], pools: [p] } = s, sys = k as any, row = k.book.rows.get(one.pfl.toBase58())!, mk = p.l.market.toBase58(), leg = row.p.legs[0]; k.markets.set(mk, { ...k.markets.get(mk)!, markPrice: (U * 88n) / 100n }); k.prices.feeds.set(mk, { ...k.prices.feeds.get(mk)!, price: (U * 88n) / 100n, limited: undefined }); k.book.rows.get(p.lp.pfl.toBase58())!.p.legs[0].rawBasis = 1n << 50n;
  for (let i = 0; i < 5_000; i++) { const key = Keypair.generate().publicKey.toBase58(); k.book.rows.set(key, { ...row, p: { ...row.p, key, capital: 0n, totalLockedMm: leg.cachedMm / 2n, legs: [{ ...leg, lockedMm: leg.cachedMm / 2n }] } }); k.seats.of.set(key, { owner: row.p.owner.toBase58(), is: { seat: Keypair.generate().publicKey, cfg: p.cfg.toBase58() } }); }
  const go = () => { const t = cpu(), l = sys.trouble(BigInt(w.slot + 1), k.book.on(new Set(k.served.keys()))), u = sys.under(l, w.slot, 40); return { l, u, ms: cpu() - t }; }, { l, u, ms } = [go(), go(), go()].sort((a, b) => a.ms - b.ms)[0]; /* (the best of three: a runner that is busy elsewhere says nothing about the keeper) */ c.diagnostic(`${l.length} found, ${u.length} transactions, ${Math.round(ms)} ms`); assert.ok(l.length >= 5_000); assert.equal(u.length, 40); assert.ok(u.every((x: any) => x.list.length === 7)); assert.ok(ms < 500, `${ms} ms`);
});

const has22 = (raw: Buffer, w: SeatWorld) => Transaction.from(raw).instructions.some((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 22);
test("U_ADL a small short went broke, so the longs have more units than contracts: the last long is closed against the pool all the same", T, async (c) => {
  const s = await stage(1, []), { w, k, pools: [p] } = s, him = s.sit(p, 5_000n, 4_600n), short = s.sit(p, 100n, 2_050n, false), under = (k as any).under; await w.run(k, 40_000); (k as any).under = () => []; fall(s, 125n); await w.run(k, 400_000, () => !open(w, short)); assert.ok(!open(w, short)); (k as any).under = under; await w.run(k, 60_000);
  const m = w.M(p.l.market), had = m.buffer; c.diagnostic(`units ${m.rawBasisLong}, contracts ${m.oiLong}`); assert.ok(m.rawBasisLong > m.oiLong); (k as any).stop = async () => {}; const a = w.get(p.lp.pfl)!, d = Buffer.from(a.data); d.writeBigUInt64LE(10n * U, core.PflOff.capital); w.set(p.lp.pfl, d, a.owner, a.lamports); const sum = w.conserved();
  /* (as if its margin were gone too: it can only give back what it holds, contract for contract) */ (k as any).under = (...x: unknown[]) => { const row = (k as any).book.rows.get(p.lp.pfl.toBase58()), was = row.p; row.p = { ...was, capital: 0n, totalLockedMm: 0n }; try { return under.apply(k, x); } finally { row.p = was; } }; fall(s, 40n); await w.run(k, 600_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.equal(broke(w), 1); assert.ok(w.M(p.l.market).buffer >= had); assert.equal(w.conserved(), sum);
});

test("U_LOST the first five transactions with him are lost on the way: he is sent again soon each time, not left alone for longer", T, async () => {
  const s = await stage(1, [5_000n]), { w, k, all: [him] } = s, send = w.accept.bind(w), at: number[] = []; w.accept = (raw: Buffer) => { if (has22(raw, w)) { at.push(w.slot); if (at.length <= 5) return `lost${at.length}`; } return send(raw); };
  fall(s, 70n); await w.run(k, 400_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.equal(at.length, 6); assert.ok(at.every((x, i) => !i || x - at[i - 1] <= 20), at.join(" ")); assert.equal(paid(s), 0); assert.equal(broke(w), 0);
});

test("U_ALONE a seat that the program leaves alone each time is asked less and less often", T, async () => {
  const s = await stage(1, [1_000n]), { w, k, all: [him] } = s, at: number[] = [], send = w.accept.bind(w); let on = true; w.accept = (raw: Buffer) => { if (!on || !has22(raw, w)) return send(raw); at.push(w.slot); return `ok${at.length}`; };
  w.fault = (m, a) => (on && m === "getSignatureStatuses" ? { context: { slot: w.slot }, value: a[0].map(() => ({ slot: w.slot, confirmations: 1, err: null, confirmationStatus: "confirmed" })) } : undefined);
  fall(s, 87n); await w.run(k, 250_000); const gaps = at.slice(1).map((x, i) => x - at[i]); assert.ok(gaps.length >= 4 && gaps.length <= 14, gaps.join(" ")); assert.ok(gaps.at(-1)! >= 80, gaps.join(" ")); on = false; await w.run(k, 100_000, () => !open(w, him)); assert.ok(!open(w, him)); fine(s);
});

test("U_ALONE_MOVES the same, and then the price goes 0.6 % further against him: he is asked for again after 10 slots, not after 80", T, async () => {
  const s = await stage(1, [1_000n]), { w, k, feeds } = s, at: number[] = [], send = w.accept.bind(w); w.accept = (raw: Buffer) => { if (!has22(raw, w)) return send(raw); at.push(w.slot); return `ok${at.length}`; };
  w.fault = (m, a) => (m === "getSignatureStatuses" ? { context: { slot: w.slot }, value: a[0].map(() => ({ slot: w.slot, confirmations: 1, err: null, confirmationStatus: "confirmed" })) } : undefined);
  fall(s, 87n); await w.run(k, 250_000); const n = at.length; await w.run(k, 60_000, () => at.length > n); await w.run(k, 8_000); /* (he was asked for just now: the next time would be in 80 slots) */ const m = at.length; let from = 0; for (const f of feeds) { w.post(f, (U * 865n) / 1_000n); void w.tell(f.key); } await w.run(k, 60_000, () => { if (!from && w.M(s.pools[0].l.market).markPrice <= 865_100n) from = w.slot; return at.length > m; }); assert.ok(at.length > m, "not asked for at all"); assert.ok(at[m] - (from || w.slot) <= 12, `${at[m] - from} slots after the mark`); assert.ok(at[m] - at[m - 1] < 80, `${at[m] - at[m - 1]} slots after the last time`);
});

test("U_SLOW the node takes 1.3 s for every closing: a round ends all the same, so that prices are looked at again", T, async (c) => {
  const s = await stage(1, Array(100).fill(100n), { perMin: 60 }), { w, k, all } = s; let longest = 0; const round = k.round.bind(k); k.round = async () => { const t = w.ms, x = await round(); longest = Math.max(longest, w.ms - t); return x; };
  w.fault = (m, a) => { if (m === "sendTransaction" && has22(a[0], w)) w.ms += 1_300; return undefined; }; fall(s, 70n); await w.run(k, 600_000, () => !all.some((x) => open(w, x))); c.diagnostic(`the longest round took ${longest} ms`); assert.ok(!all.some((x) => open(w, x))); assert.ok(longest <= 8_000, `${longest} ms`); assert.equal(broke(w), 0);
});

test("U_TINY 96 markets of a stranger with $2 positions, whose prices jump all the time, do not use up a budget of 60 requests a minute", T, async (c) => {
  const s = await stage(1, Array(100).fill(100n), { perMin: 60 }), { w, k, all } = s, feeds = Array.from({ length: 12 }, (_, i) => { const f = w.feed(`E${i}`, U); f.idx = w.feeds.filter((x) => !("push" in x)).length - 1; return f; }), m = feeds.flatMap((f) => Array.from({ length: 8 }, () => w.launch(f)));
  await w.run(k, 400_000, () => m.every((x) => w.M(x.market).markPrice > 0n)); for (let i = 0; i < 96; i += 8) { const a = w.trader(1_000n * U), b = w.trader(1_000n * U); for (const x of m.slice(i, i + 8)) w.trade(x.market, a, b, 2n * U); }
  let up = false; const jump = () => { up = !up; for (const f of feeds) { w.post(f, up ? (U * 104n) / 100n : U); void w.tell(f.key); } w.later.push({ ms: w.ms + 3_000, f: jump }); }; jump(); await w.run(k, 60_000); const no = gate(w, 60); fall(s, 70n); await w.run(k, 600_000, () => !all.some((x) => open(w, x)));
  c.diagnostic(`the buffer paid $${paid(s)}, ${broke(w)} closed broke, ${no()} requests refused`); assert.ok(!all.some((x) => open(w, x))); assert.equal(paid(s), 0); assert.equal(broke(w), 0);
});

test("U_LAST a crowded node takes one transaction in each round and refuses the last ones, and other prices move all the time: that one is his closing, not the next step of the price against him", T, async (c) => {
  const s = await stage(1, [5_000n]), { w, k, all: [him] } = s, round = k.round.bind(k); await jumping(s, 24, 500n); let n = 0, no = 0; k.round = () => { n = 0; return round(); }; Object.defineProperty(k.chain, "rate", { get: () => 1.2 }); Object.defineProperty(k.chain, "perRound", { get: () => 5 });
  w.fault = (m) => { if (m === "sendTransaction" && ++n > 1) { no++; throw new Error("429 Too Many Requests"); } return undefined; }; fall(s, 70n); await w.run(k, 600_000, () => !open(w, him));
  c.diagnostic(`the buffer paid $${paid(s)}, ${broke(w)} closed broke, the mark at ${mark(w, s.pools[0])}, ${no} refused`); assert.ok(!open(w, him)); assert.equal(paid(s), 0); assert.equal(broke(w), 0);
});

/** 12 public feeds whose prices jump by 4 % every 3 s, and `n` markets on them */
const jumping = async (s: Stage, n: number, usd = 2n) => {
  const { w, k } = s, feeds = Array.from({ length: 12 }, (_, i) => { const f = w.feed(`E${i}`, U); f.idx = w.feeds.filter((x) => !("push" in x)).length - 1; return f; }), m = feeds.flatMap((f) => Array.from({ length: n / 12 }, () => w.launch(f))); await w.run(k, 400_000, () => m.every((x) => w.M(x.market).markPrice > 0n));
  for (let i = 0; i < n; i += 8) { const a = w.trader(5_000n * U), b = w.trader(5_000n * U); for (const x of m.slice(i, i + 8)) w.trade(x.market, a, b, usd * U); } let up = false; const jump = () => { up = !up; for (const f of feeds) { w.post(f, up ? (U * 104n) / 100n : U); void w.tell(f.key); } w.later.push({ ms: w.ms + 3_000, f: jump }); }; jump();
};
for (const usd of [2n, 120n, 500n]) test(`U_DUST_${usd} five full markets fall together, 60 requests a minute, and a stranger has 96 markets with $${usd} positions whose prices jump all the time: the buffers pay nothing, as without him`, T, async (c) => {
  const s = await stage(5, Array(20).fill(500n), { perMin: 60 }), { w, k, all } = s; await jumping(s, 96, usd); await w.run(k, 30_000); let fill = 0; for (let i = 0; i < 30; i++) { await w.run(k, 2_000); fill += k.chain.bucket.fill / 30; } const no = gate(w, 60), t0 = w.ms; fall(s, 70n); await w.run(k, 600_000, () => !all.some((x) => open(w, x)));
  c.diagnostic(`${(100 * fill).toFixed(0)} % of the budget was there on average; after ${(w.ms - t0) / 1000} s, the buffers paid $${paid(s)}, ${broke(w)} closed broke, ${no()} requests refused`); assert.ok(!all.some((x) => open(w, x))); assert.equal(paid(s), 0); assert.equal(broke(w), 0); if (usd < 500n) assert.ok(fill >= 0.6, `${fill}`);
});
test("U_NEW six full markets fall together, 60 requests a minute, and a stranger launches a market every two seconds: the lists of launches wait, the buffers pay nothing", T, async (c) => {
  const s = await stage(6, Array(20).fill(500n), { perMin: 60 }), { w, k, all } = s, f = w.feed("E0", U); f.idx = 0; let n = 0, lists = 0; const go = () => { if (n++ < 150) { const x = w.launchIxs(f); w.must(x.first, x.signers); w.later.push({ ms: w.ms + 2_000, f: go }); } }; go(); await w.run(k, 90_000);
  const scan = k.registry.scanResult.bind(k.registry); k.registry.scanResult = (r) => { if ((k as any).hot) lists++; scan(r); }; const fill = k.chain.bucket.fill, no = gate(w, 60), t0 = w.ms; fall(s, 70n); await w.run(k, 600_000, () => !all.some((x) => open(w, x))); const min = (w.ms - t0) / 60_000;
  c.diagnostic(`${(100 * fill).toFixed(0)} % of the budget was there; ${lists} lists of launches while somebody had to be closed, in ${min.toFixed(1)} minutes, the buffers paid $${paid(s)}, ${broke(w)} closed broke, ${no()} requests refused`); assert.ok(!all.some((x) => open(w, x))); assert.equal(paid(s), 0); assert.equal(broke(w), 0); assert.ok(fill >= 0.5, `${fill}`); assert.ok(lists <= min * 1.5 /* one in 40 s */, `${lists}`);
});

test("U_HEDGE a trader who is short holds the other side of half of the longs, so the pool does not hold the other side of all of them: it takes the rest over, and nobody is closed broke", T, async (c) => {
  const s = await stage(1, Array(10).fill(1_000n)), { w, k, all, pools: [p] } = s; s.sit(p, 5_000n, 9_000n, false); await w.run(k, 40_000); fall(s, 70n); await w.run(k, 600_000, () => !all.some((x) => open(w, x)));
  c.diagnostic(`${under(w).length} op 22, ${broke(w)} closed broke, the buffer paid $${paid(s)}`); assert.ok(!all.some((x) => open(w, x))); assert.equal(broke(w), 0); assert.equal(paid(s), 0); assert.ok(w.P(p.lp).legs[0].side === 1, "the pool is long now"); assert.equal(w.M(p.l.market).statusName, "Active"); assert.equal(w.conserved(), 0n);
});

test("U_MANY 5,000 broke seats, the 200 largest refused before: only what one round can send is built, and the refused ones do not take the places", T, async (c) => {
  const s = await stage(1, [200n]), { w, k, all: [one], pools: [p] } = s, sys = k as any, row = k.book.rows.get(one.pfl.toBase58())!, mk = p.l.market.toBase58(), leg = row.p.legs[0]; k.markets.set(mk, { ...k.markets.get(mk)!, buffer: 1n << 50n }); const bad = new Set<string>();
  for (let i = 0; i < 5_000; i++) { const key = Keypair.generate().publicKey.toBase58(); if (i < 200) bad.add(key); k.book.rows.set(key, { ...row, readMs: w.ms + 1e6, p: { ...row.p, key, capital: 0n, totalLockedMm: 0n, legs: [{ ...leg, lockedMm: 0n, entryK: leg.entryK + leg.entryK / 10n + 10n ** (i < 200 ? 16n : 15n) }] } }); }
  let built = 0, refused = 0; const closing = sys.closing.bind(sys), had = k.closer.refusals.bind(k.closer), sent: string[] = []; (k.closer as any).refusals = (x: string) => (bad.has(x) ? 1 : had(x)); sys.closing = (x: any, at: bigint) => { built++; if (bad.has(x.p.key)) refused++; return closing(x, at); }; (k.closer as any).send = async (l: any[]) => { sent.push(...l.map((x) => x.key)); };
  const t = cpu(); await sys.close(w.slot, 0, 50, 40); const ms = cpu() - t; c.diagnostic(`${built} built, ${refused} of them refused before, ${sent.length} sent, ${Math.round(ms)} ms`); assert.ok(built <= 40 * 24 + 40, `${built}`); assert.ok(refused <= 40); assert.ok(sent.filter((x) => !bad.has(x)).length >= 19 * 24); assert.ok(ms < 1_500, `${ms} ms`);
});

// markets, dollars each, requests a minute, dollars that the buffers may pay in all
for (const [m, usd, perMin, most] of [[1, 1_000n, 60, 0], [3, 1_000n, 60, 0], [3, 200n, 60, 60], [1, 100n, 60, 30], [1, 100n, 600, 0], [3, 200n, 600, 0], [10, 200n, 600, 0]] as const) test(`U_CAPS_${m}_${usd}_${perMin} ${m} market(s) with $10,000 of longs each, $${usd} each, fall by 30 % together, and the node refuses everything above ${perMin} requests a minute`, T, async (c) => {
  const s = await stage(m, Array(Number(10_000n / usd)).fill(usd), { perMin }), { w, k, all } = s, no = gate(w, perMin), t0 = w.ms, c0 = w.calls.length; fall(s, 70n); await w.run(k, 900_000, () => !all.some((x) => open(w, x)));
  c.diagnostic(JSON.stringify({ seats: all.length, seconds: (w.ms - t0) / 1000, transactions: under(w).length, closedBroke: broke(w), bufferPaid: paid(s), keptEach: +(dollars(all.reduce((n, x) => n + money(w, x), 0n)) / all.length).toFixed(2), requestsAMinute: Math.round(((w.calls.length - c0) / (w.ms - t0)) * 60_000), refusedByNode: no() }));
  assert.ok(!all.some((x) => open(w, x))); assert.ok(paid(s) <= most, `$${paid(s)}`); assert.equal(w.conserved(), 0n);
});

// ---- the line of a pool on a market of a user: 12.5 % with margins of 10 and 20
const sent22 = (w: SeatWorld, who: Seat) => { const at: number[] = [], send = w.accept; w.accept = (raw: Buffer) => { if (Transaction.from(raw).instructions.some((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 22 && x.keys.some((y) => y.pubkey.equals(who.pfl)))) at.push(w.slot); return send.call(w, raw); }; return at; };

test("U_LINE he is closed between the line of his pool and his maintenance margin, before anybody could take his position over", T, async () => {
  const s = await stage(1, [1_000n]), { w, k, all: [him], pools: [p] } = s; fall(s, 90n); let last = 0n; await w.run(k, 120_000, () => { if (open(w, him)) last = mark(w, p); return !open(w, him); }); assert.ok(!open(w, him)); assert.ok(last > (U * 89n) / 100n, `${last}`); assert.equal(paid(s), 0); fine(s);
});

test("U_GAIN a gain that nobody has paid him yet counts: he is not asked for", T, async () => {
  const s = await stage(1, [1_000n]), { w, k, all: [him], pools: [p] } = s, at = sent22(w, him); (k as any).tidy = async () => {}; fall(s, 200n); await w.run(k, 400_000, () => mark(w, p) >= (U * 195n) / 100n); const x = w.P(him); assert.ok(x.capital + x.totalLockedMm < (195n * 1_000n * U * 125n) / 100_000n, "without the gain he would be below the line"); await w.run(k, 60_000); assert.ok(open(w, him)); assert.equal(at.length, 0); assert.equal((k as any).trouble(BigInt(w.slot), k.book.rows.values()).length, 0);
  const row = k.book.rows.get(him.pfl.toBase58())!.p, leg = row.legs.find((l) => l.rawBasis > 0n)!, m = k.markets.get(p.l.market.toBase58())!, as = (posPnl: bigint) => (k as any).under22({ p: row, state: "fine", after: { ...row, capital: 0n, totalLockedMm: 0n, legs: [{ ...leg, posPnl }] } }), line = (1_000n * m.markPrice * 125n) / 1_000n; assert.equal(as(line + 1n * U), null, "a gain above the line is enough"); assert.ok(as(line - 2n * U), "one below it is not");
});

test("U_POOR a pool whose money does not carry more contracts is not asked to take them over", T, async () => {
  const s = await stage(1, [2_000n], { bps: 6_000n }), { w, k, pools: [p] } = s, short = s.sit(p, 500n, 2_050n, false), at = sent22(w, short); (k as any).stop = async () => {}; /* (its winners would be closed first) */ await w.run(k, 20_000); const a = w.get(p.lp.pfl)!, d = Buffer.from(a.data); d.writeBigUInt64LE(150n * U, core.PflOff.capital); w.set(p.lp.pfl, d, a.owner, a.lamports); await w.run(k, 20_000);
  fall(s, 125n); await w.run(k, 200_000, () => mark(w, p) >= (U * 114n) / 100n); assert.ok(open(w, short)); assert.equal(at.length, 0);
});

test("U_THIN the program left him alone again and again while the price stood still; once it goes on against him he is asked for at once", T, async () => {
  const s = await stage(1, [1_000n]), { w, k, all: [him], pools: [p] } = s, at: number[] = [], send = w.accept.bind(w); let real = 0; w.accept = (raw: Buffer) => { if (!Transaction.from(raw).instructions.some((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 22) || (real && at.at(-1)! >= real)) return send(raw); at.push(w.slot); return real ? send(raw) : `ok${at.length}`; };
  w.fault = (m, a) => (m === "getSignatureStatuses" && !real ? { context: { slot: w.slot }, value: a[0].map(() => ({ slot: w.slot, confirmations: 1, err: null, confirmationStatus: "confirmed" })) } : undefined);
  for (const f of s.feeds) w.post(f, (U * 904n) / 1000n); void w.tell(s.feeds[0].key); await w.run(k, 200_000); assert.ok(at.length >= 4, `${at.length}`); assert.ok(at.at(-1)! - at.at(-2)! >= 80, at.join(" ")); fall(s, 85n);
  const below = () => { const x = w.P(him), l = x.legs[0]; if (!l) return true; const m = w.M(p.l.market), v = Number(l.rawBasis) * Number(m.markPrice) / 1e12, pnl = Number(l.rawBasis) * (Number(m.markPrice) - 1e6) / 1e12; return Number(x.capital + x.totalLockedMm) / 1e6 + (x.legs[0].entryK === m.kLong ? 0 : pnl) < 0.1 * v; };
  await w.run(k, 60_000, () => { if (!real && below()) real = w.slot; return !open(w, him); }); assert.ok(real); assert.ok(!open(w, him)); assert.ok(at.at(-1)! - real <= 10, `${at.at(-1)! - real} slots`); assert.equal(broke(w), 0);
});
