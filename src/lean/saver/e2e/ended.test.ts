/**
 * Pools whose creator's lock has ended (docs/creator-lock.md of percolator-lean, rule 4; ../ended.ts). From a day after that end on, and once its node has shown the controller of the second update (next), the helper closes every seat that is
 * left, then the creator takes the pool's money. Before, and on the controller of the first update (today), it is a pool like any other. The saver runs beside it as on our machines: the same key, the same node; it knows of none of this.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { readPortfolio } from "../../rewrite/core.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { LAST, test } from "../../rewrite/e2e/world.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { setHalt } from "../../rewrite/vendor/companions/feedrelay.js";
import { ALL, askClose, closeUnder } from "../../rewrite/vendor/companions/orders.js";
import { deriveRcPda, lpWithdraw } from "../../rewrite/vendor/companions/risk.js";
import { deriveDexVault, refreshPortfolio } from "../../rewrite/vendor/core2/index.js";
import { endOf } from "../ended.js";
import { Helper } from "../helper.js";
import { Nodes } from "../nodes.js";
import { Outsider } from "../outsider.js";
import { Sim, U, Watch, crankOf, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 900_000 }, DAY = 86_400_000;
/** a market whose creator holds every key of its pool, as the site makes it */
async function locked(s: Sim, name: string, money: number, buffer = 5_000): Promise<Pool> {
  const { w } = s, f = w.pushFeed(name, U), l = w.launchUser(f), who = l.creator.publicKey; w.set(who, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000);
  for (let i = 0; i < 40 && w.M(l.market).markPrice === 0n; i++) { await s.run(5); w.send([crankOf(w, l)]); }
  w.buffer(l.market, BigInt(buffer) * U); const p = w.pool(l, BigInt(money) * U, { riskAuth: who, lpAuth: who }); assert.equal(endOf(w.get(p.cfg)!.data), null, "no notice yet"); return p;
}
/** the creator's notice (op 24): the lock ends seven days later */
const says = (s: Sim, p: Pool) => { s.w.must([new TransactionInstruction({ programId: s.w.ids.risk_controller, data: Buffer.from([24]), keys: [{ pubkey: p.cfg, isSigner: false, isWritable: true }, { pubkey: p.l.creator.publicKey, isSigner: true, isWritable: false }] })], [p.l.creator]); assert.ok(endOf(s.w.get(p.cfg)!.data)); };
/** time goes by without slots, as if nobody had looked; the servers agree again at once */
const later = async (s: Sim, days: number, post = true) => { s.w.ms += days * DAY; await s.run(1); if (post) for (const f of s.w.feeds) if (f.live) s.w.post(f, f.price); };
const left = (s: Sim, l: readonly Seat[]) => l.filter((x) => s.open(x)).length, asked = (s: Sim) => s.lines.filter((x) => /SENT end /.test(x)).length, mark = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).markPrice) / 1e6, buf = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).buffer) / 1e6, feed = (p: Pool) => p.l.feed as { live: boolean };
/** the creator takes everything; gives back the refusal */
function takes(s: Sim, p: Pool): number | string | null | undefined {
  const { w } = s, P = w.ids, to = Keypair.generate().publicKey, b = Buffer.alloc(165), lp = w.P(p.lp); w.mint.toBuffer().copy(b, 0); p.l.creator.publicKey.toBuffer().copy(b, 32); b[108] = 1; w.set(to, b, TOKEN_PROGRAM_ID);
  const r = w.send([...(lp.legs.length ? [refreshPortfolio(P.percolator, { dex: w.dex.publicKey, portfolio: p.lp.pfl, markets: [p.l.market] })] : []), lpWithdraw(P.risk_controller, { cfg: p.cfg, percolator: P.percolator, dex: w.dex.publicKey, lpPortfolio: p.lp.pfl, rcPda: deriveRcPda(P.risk_controller, p.cfg)[0], lpAuth: p.l.creator.publicKey, destTok: to, mint: w.mint, vault: deriveDexVault(P.percolator, w.dex.publicKey)[0], tokenProgram: TOKEN_PROGRAM_ID, market: p.l.market, amount: lp.capital })], [p.l.creator]);
  return r.ok ? "paid" : r.code;
}
/** longs and shorts of many sizes, more of the first */
const crowd = (s: Sim, p: Pool, n: number, usd = (i: number) => 20 + 37 * i) => Array.from({ length: n }, (_, i) => s.sit(p, usd(i), i % 3 !== 2, 5_000));
/** the two processes of one machine: one key, one node. `as`: another helper */
const both = (s: Sim, h: Habit | Habit[] = {}, as: typeof Helper = Helper, perMin = 120) => { const n = [h].flat().map((x) => s.node(x)), payer = s.w.keeperKey; return { saver: s.saver(n, { perMin: 120, payer }), helper: s.saver(n, { perMin, payer, as }) }; };
const programData = (s: Sim) => PublicKey.findProgramAddressSync([s.w.ids.risk_controller.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];
/** the helper of before: it knows no end */ class Off extends Helper {} Object.assign(Off.prototype, { closeNext: () => false, last: () => undefined });

test("ENDED_ALL nobody is closed before the end, nor on the day after it; from then on every seat is, and the creator gets the pool", T, async (c) => {
  const s = new Sim(5, LAST), p = await locked(s, "T0", 50_000), l = crowd(s, p, 12); both(s); says(s, p); await s.run(200); assert.equal(left(s, l), 12); await later(s, 6.99); await s.run(200); assert.equal(left(s, l), 12, "a quarter of an hour before the end"); assert.equal(takes(s, p), 1056);
  await later(s, 0.02); await s.run(200); assert.equal(left(s, l), 12, "the day after the end"); await later(s, 0.98); await s.run(200); assert.equal(left(s, l), 12, "a quarter of an hour before that day is over"); assert.equal(asked(s), 0);
  const was = l.map((x) => s.money(x)), b = buf(s, p); await later(s, 0.02); const n = await s.run(600, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots`); assert.equal(left(s, l), 0); assert.ok(n <= 150, `${n}`);
  l.forEach((x, i) => { const lost = was[i]! - s.money(x), size = 20 + 37 * i; assert.ok(lost <= size * 0.0115 + 0.01, `seat ${i} of $${size} lost $${lost}`); }); assert.equal(buf(s, p), b); assert.equal(takes(s, p), "paid");
});
test("ENDED_OTHERS a pool without a notice beside it, and one whose end was less than a day ago, keep their seats", T, async () => {
  const s = new Sim(6, LAST), p = await locked(s, "T0", 50_000), q = await locked(s, "T1", 50_000), r = await locked(s, "T2", 50_000), l = crowd(s, p, 4), o = [...crowd(s, q, 4), ...crowd(s, r, 4)]; both(s); says(s, p); await later(s, 0.5); says(s, r); await later(s, 7.52); await s.run(400); assert.equal(left(s, l), 0); assert.equal(left(s, o), 8);
});
for (const [v, program, days] of [["next, pools that run", LAST, 0], ["next, the day after the end", LAST, 7.01], ["next, ten minutes before that day is over", LAST, 7.992], ["today, pools that run", undefined, 0], ["today, the day after the end", undefined, 7.01]] as [string, Record<string, string> | undefined, number][]) test(`ENDED_SAME (${v}) every transaction of saver and helper is, byte for byte, the one that they sent before`, T, async (c) => {
  const run = async (as: typeof Helper) => { const s = new Sim(21, program), p = await locked(s, "T0", 20_000), q = await locked(s, "T1", 20_000), thin = Array.from({ length: 5 }, (_, i) => s.sit(q, 300, i !== 2, 2_300)), l = crowd(s, p, 12); for (const x of [p, q]) says(s, x); if (days) await later(s, days); const k = both(s, [{ fails: 0.05 }, { lag: 3 }], as); for (const [x, y] of [[1.03, 0.97], [1.2, 0.7], [0.9, 1.5], [1, 1]]) { s.price(p, x!); s.price(q, y!); await s.run(150); } return { sent: s.w.landed.map((x) => x.sig), lines: s.lines, all: [k.saver.sends, k.helper.sends], open: left(s, [...thin, ...l]) }; };
  const a = await run(Helper), b = await run(Off); c.diagnostic(`${a.sent.length} landed, ${JSON.stringify(a.all)}, ${a.open} open`); assert.ok(a.sent.length > 40, "the scene is not what it says"); assert.deepEqual(a, b);
});
for (const [floor, jump] of [[0, 1], [300_000, 1.2]] as const) test(`ENDED_300 three hundred seats${floor ? `, a price that jumps by a fifth in that moment, and a chain that takes nothing under ${floor}` : ""}: all are closed within ${floor ? "two and a half" : "three"} minutes, and the buffer pays nothing`, T, async (c) => {
  const s = new Sim(7, LAST); s.slotMs = [240, 240]; const p = await locked(s, "T0", 200_000), l = Array.from({ length: 300 }, (_, i) => s.sit(p, 30 + 10 * (i % 7), i % 2 === 0, 5_000)), b = buf(s, p), k = both(s); await s.run(60); says(s, p); await later(s, 8.02); s.floor = floor; s.price(p, jump); const n = await s.run(3_000, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots, ${JSON.stringify(k.helper.sends)}`); assert.equal(left(s, l), 0); assert.ok(n <= (floor ? 600 : 750), `${n}`); assert.equal(buf(s, p), b); await s.run(60); assert.equal(takes(s, p), "paid");
});
for (const [name, h] of [["a node that is 35 slots behind", { lag: 35 }], ["a node that refuses, one that is silent and one that loses", [{ fails: 0.4 }, { hangs: 1 }, { loses: 0.5 }]], ["a node that leaves seats out of its lists", { short: 0.5 }], ["a node that takes four requests a second of both together", { perSec: 4 }]] as [string, Habit | Habit[]][]) test(`ENDED_NODES ${name}`, T, async (c) => {
  const s = new Sim(8, LAST), p = await locked(s, "T0", 50_000), l = crowd(s, p, 20), k = both(s, h); await s.run(60); says(s, p); await later(s, 8.02); const n = await s.run(3_000, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots, ${JSON.stringify(k.helper.sends)}`); assert.equal(left(s, l), 0); await s.run(60); assert.equal(takes(s, p), "paid");
});
test("ENDED_HOMES the helpers of two homes beside each other, and one that starts with nothing when another was stopped in the middle", T, async (c) => {
  const s = new Sim(9, LAST), p = await locked(s, "T0", 100_000), l = crowd(s, p, 60, () => 20), a = both(s); s.saver([s.node()], { as: Helper }); await s.run(60); says(s, p); await later(s, 8.02); await s.run(1_500, () => left(s, l) < 40); for (const x of s.savers) s.kill(x.is); await s.run(10); /* (one that was on its way still lands) */ const at = left(s, l); assert.ok(at > 0 && at < 60, `${at}`); void a; await s.run(100); assert.equal(left(s, l), at);
  s.saver([s.node()], { as: Helper }); s.saver([s.node()], { as: Helper }); const n = await s.run(1_500, () => !left(s, l)); c.diagnostic(`${at} were left, closed ${n} slots later`); assert.equal(left(s, l), 0);
});
for (const how of ["both run", "one is stopped in the middle", "one sees the chain 35 slots late", "both are stopped in the middle"]) test(`ENDED_TWO the helpers of two places, each with its own key and node, on the same ended pools, ${how}`, T, async (c) => {
  const scene = async (two: boolean) => {
    const s = new Sim(25, LAST), ps = [await locked(s, "T0", 100_000), await locked(s, "T1", 50_000)], l = ps.flatMap((p, i) => crowd(s, p, i ? 20 : 60, (k) => 20 + 7 * (k % 9))), h = [s.saver([s.node()], { perMin: 120, as: Helper })]; if (two) h.push(s.saver([s.node(how.startsWith("one sees") ? { lag: 35 } : {})], { perMin: 120, as: Helper, payer: Keypair.generate() }));
    await s.run(60); for (const p of ps) says(s, p); await later(s, 8.02); const was = l.map((x) => s.money(x)), b = ps.map((p) => buf(s, p)), from = s.w.landed.length, sent = asked(s), sol = s.savers.map((x) => x.paid().sol); let n = 0;
    if (two && how.includes("stopped")) { n = await s.run(1_500, () => left(s, l) < 50); s.kill(h[0]!); if (how.startsWith("both")) s.kill(h[1]!); } const at = left(s, l);
    if (two && how.startsWith("both are")) { await s.run(60); const o = outsider(s), then = left(s, l); await later(s, 0.01); const x = await o(); await later(s, 0.04); const y = await o(); assert.equal(left(s, l), then); assert.ok(x.code >= 1 && x.x.length >= 1, "the alarm within a quarter of an hour"); assert.equal(y.code, 2); return { n, at, sent: 0, failed: 0, twice: 0, sol: 0 }; }
    n += await s.run(1_500, () => !left(s, l)); await s.run(40); assert.equal(left(s, l), 0); ps.forEach((p, i) => { assert.equal(buf(s, p), b[i]); assert.equal(takes(s, p), "paid"); });
    l.forEach((x, i) => { const usd = 20 + 7 * ((i < 60 ? i : i - 60) % 9), less = was[i]! - s.money(x); assert.ok(less <= usd * 0.0115 + 0.01, `seat ${i} of $${usd} lost $${less}`); });
    return { n, at, sent: asked(s) - sent, failed: s.w.landed.slice(from).filter((x) => !x.ok && x.ops.includes("risk_controller:22")).length, twice: s.w.landed.slice(from).filter((x) => !x.ok && x.ops.includes("launcher:2")).length, sol: s.savers.reduce((a, x, i) => a + x.paid().sol - sol[i]!, 0) };
  }, two = await scene(true); if (how.startsWith("both are")) return c.diagnostic(`${two.at} of 80 were open when both were stopped: the outsider said 1, then 2`);
  const one = await scene(false); c.diagnostic(`one alone: ${one.n} slots, ${one.sent} closes sent, ${one.failed} failed, ${one.sol.toFixed(6)} SOL; two: ${two.n} slots, ${two.sent} sent, ${two.failed} failed, ${two.sol.toFixed(6)} SOL, and ${two.twice} payouts of fees came second and were refused`);
  assert.ok(two.n <= one.n * 1.1 + 30, "two are no slower than one"); assert.equal(two.failed, 0, "a close that came second is no failure"); assert.ok(two.twice <= 2); assert.ok(two.sol <= one.sol * 2.5 + 0.0002, `${two.sol} SOL`);
});
test("ENDED_FAR the price stays 3 % from the mark, on one side and then on the other: every seat is closed all the same, near the mark", T, async (c) => {
  const s = new Sim(14, LAST), p = await locked(s, "T0", 50_000), l = crowd(s, p, 12); says(s, p); await later(s, 8.02); let i = 0; const wob = (x: number) => { if (x % 3 === 0) s.price(p, mark(s, p) * (i++ % 2 ? 1.03 : 0.97)); }; wob(0); await s.run(3); s.each.push(wob); const was = l.map((x) => s.money(x)), b = buf(s, p); both(s); const n = await s.run(600, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots`);
  assert.equal(left(s, l), 0); assert.ok(n <= 150, `${n}`); l.forEach((x, k) => { const size = 20 + 37 * k, lost = was[k]! - s.money(x); assert.ok(Math.abs(lost) <= size * 0.045 + 0.01, `$${size} lost $${lost}`); }); assert.equal(buf(s, p), b); assert.equal(takes(s, p), "paid");
});
test("ENDED_AGAIN nobody can open after the end, and what is closed stays closed", T, async () => {
  const s = new Sim(10, LAST), p = await locked(s, "T0", 50_000), l = crowd(s, p, 5); both(s); says(s, p); await later(s, 8.02); const r = s.w.fill(l[0]!, true, 10n * U); assert.equal(r.ok ? "opened" : r.code, 1057); await s.run(400, () => !left(s, l)); assert.equal(left(s, l), 0); for (const x of l) assert.equal(s.w.fill(x, true, 10n * U).code, 1057); assert.equal(takes(s, p), "paid");
});
test("ENDED_WINS the price has gone up by 40 %: who won has the run of its position more and who lost has it less, and the creator gets the pool", T, async (c) => {
  const s = new Sim(11, LAST), p = await locked(s, "T0", 20_000), l = [s.sit(p, 3_000, true, 9_000), s.sit(p, 2_000, false, 9_000), s.sit(p, 500, false, 9_000)]; both(s); says(s, p); const was = l.map((x) => s.money(x)); for (let x = 1.05; x < 1.41; x += 0.05) { s.price(p, x); await s.run(150); } await later(s, 8.02); const n = await s.run(1_500, () => !left(s, l)); c.diagnostic(`closed after ${n} slots: ${was.map((x) => x.toFixed(2)).join()} -> ${l.map((x) => s.money(x).toFixed(2)).join()}`);
  assert.equal(left(s, l), 0); [1_200, -800, -200].forEach((run, k) => assert.ok(Math.abs(s.money(l[k]!) - was[k]! - run) <= Math.abs(run) * 0.05, `seat ${k}: ${s.money(l[k]!) - was[k]!}, want ${run}`)); assert.equal(takes(s, p), "paid");
});
test("ENDED_UNPAID winners who are closed before the losses that pay them are booked get all of it, also when the creator takes the pool first", T, async (c) => {
  // longs and shorts are worth the same, so the pool holds next to nothing and has no loss of its own that could pay. Nobody looks while the price goes up by 45 %: only the mark is moved, so no loss of the shorts is booked
  const s = new Sim(13, LAST), p = await locked(s, "T0", 20_000), wins = [s.sit(p, 1_400, true, 9_000), s.sit(p, 1_300, true, 9_000)], lose = Array.from({ length: 12 }, () => s.sit(p, 225, false, 60_000)), l = [...wins, ...lose]; says(s, p); for (let x = 1.05; x < 1.46; x += 0.05) { s.price(p, x); for (let i = 0; i < 40; i++) { await s.run(5); s.w.send([crankOf(s.w, p.l)]); } }
  await later(s, 8.02); await s.run(2); s.w.send([crankOf(s.w, p.l)]); assert.equal(left(s, l), l.length); const owed = (x: Seat) => Number(s.w.P(x.pfl).legs.reduce((n, y) => n + y.posPnl, 0n)) / 1e6, fresh = (x: Seat) => s.w.send([refreshPortfolio(s.w.ids.percolator, { dex: s.w.dex.publicKey, portfolio: x.pfl, markets: [p.l.market] })]);
  s.w.send([closeUnder(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, seats: wins.map((x) => ({ seat: x.seat, portfolio: x.pfl })) })]); assert.ok(wins.some((x) => owed(x) > 100), "the scene is not what it says: they were paid at once");
  const all = wins.map((x) => s.money(x)); both(s); const n = await s.run(1_500, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots`); assert.equal(left(s, l), 0); assert.equal(takes(s, p), "paid"); wins.forEach((x, i) => { fresh(x); assert.equal(owed(x), 0); assert.ok(s.money(x) >= all[i]! - 0.01, `${s.money(x)} of ${all[i]}`); });
});
for (const halted of [false, true]) test(`ENDED_PAUSE ${halted ? "the relay is halted" : "no price comes"} when that day is over: nobody is closed and nobody asked for, the market stays as it is; when it is over all are closed, though the first price is a quarter away from the last, and the buffer pays nothing`, T, async (c) => {
  const s = new Sim(15, LAST), p = await locked(s, "T0", 50_000), l = crowd(s, p, 12), halt = (on: boolean) => s.w.must([setHalt(s.w.ids.feed_relay, { cfg: p.l.relay, guardian: s.w.admin.publicKey, halt: on })]); both(s); says(s, p); await s.run(60); if (halted) halt(true); else feed(p).live = false; await later(s, 8.02, halted); await s.run(5_500); assert.equal(left(s, l), 12); assert.equal(s.w.M(p.l.market).statusName, "Active", "whether that market is to end is for a person"); const vain = asked(s); if (!halted) assert.equal(vain, 0);
  if (halted) halt(false); else feed(p).live = true; s.price(p, halted ? 0.75 : 1.25); const b = buf(s, p), pool = s.money(p.lp), n = await s.run(900, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots, the pool has ${(s.money(p.lp) - pool).toFixed(2)} more; asked ${vain} times before`); assert.equal(left(s, l), 0); assert.equal(buf(s, p), b); assert.equal(takes(s, p), "paid");
});
for (const floor of [20_000, 300_000]) test(`ENDED_FEE the chain takes nothing under ${floor} micro-lamports a unit: they are closed all the same, for less than a hundredth of a SOL`, T, async (c) => {
  const s = new Sim(16, LAST), p = await locked(s, "T0", 50_000), l = crowd(s, p, 12); says(s, p); await later(s, 8.02); s.floor = floor; both(s); const n = await s.run(1_500, () => !left(s, l)), over = s.savers[1]!.paid().over; c.diagnostic(`all closed after ${n} slots, ${asked(s)} sent, ${over.toFixed(6)} SOL above the lowest fee`); assert.equal(left(s, l), 0); assert.ok(over < 0.01, `${over}`);
});
test("ENDED_RISE the chain takes the lowest fee at first, and from the moment in which a third is closed nothing under 300,000: the others are closed all the same", T, async (c) => {
  const s = new Sim(22, LAST), p = await locked(s, "T0", 100_000), l = crowd(s, p, 150, () => 30); both(s); says(s, p); await later(s, 8.02); await s.run(600, () => left(s, l) <= 100); const at = left(s, l); s.floor = 300_000; assert.ok(at > 40 && at <= 100, `${at}`); const n = await s.run(1_500, () => !left(s, l)); c.diagnostic(`${at} were left, closed ${n} slots after the fee rose`); assert.equal(left(s, l), 0);
});
test("ENDED_DEAD nothing at all lands for ten minutes, then the chain takes nothing under 300,000: what was in vain is not held against the seats, and all are closed within a minute and a half", T, async (c) => {
  const s = new Sim(23, LAST), p = await locked(s, "T0", 100_000), l = crowd(s, p, 60, () => 120); says(s, p); await later(s, 8.02); s.floor = 5_000_000; both(s); await s.run(2_500); assert.equal(left(s, l), 60); s.floor = 300_000; const n = await s.run(3_000, () => !left(s, l)); c.diagnostic(`closed ${n} slots after the chain took something again`); assert.equal(left(s, l), 0); assert.ok(n <= 375, `${n}`);
});
test("ENDED_OWN while the fee is sought somebody else closes a seat after each of our sends: that is not taken for the fee's doing", T, async (c) => {
  const s = new Sim(24, LAST), p = await locked(s, "T0", 100_000), l = crowd(s, p, 100, (i) => 30 + i); says(s, p); await later(s, 8.02); s.floor = 300_000; const k = both(s); let n0 = 0, own = 0;
  s.each.push(() => { const n = asked(s); if (n === n0 || own >= 20) return; n0 = n; const x = l.filter((y) => s.open(y)).at(-1); if (x && s.w.send([closeUnder(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, seats: [{ seat: x.seat, portfolio: x.pfl }] })]).ok) own++; });
  const n = await s.run(3_000, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots, ${own} by somebody else, ${asked(s)} sent, ${JSON.stringify(k.helper.sends)}`); assert.equal(left(s, l), 0); assert.ok(n <= 300, `${n}`);
});
test("ENDED_VAIN nothing lands for an hour: the helper asks less and less often, and closes all when the chain takes it again", T, async (c) => {
  const s = new Sim(17, LAST), p = await locked(s, "T0", 50_000), l = crowd(s, p, 12); says(s, p); await later(s, 8.02); s.floor = 5_000_000; both(s); await s.run(3_000); const first = asked(s); await s.run(6_000); const then = asked(s) - first; c.diagnostic(`${first} sent in the first 3,000 slots, ${then} in the next 6,000`); assert.equal(left(s, l), 12); assert.ok(then <= first, `${first} ${then}`); s.floor = 0; const n = await s.run(1_500, () => !left(s, l)); c.diagnostic(`all closed ${n} slots after that`); assert.equal(left(s, l), 0);
});
test("ENDED_PURSE a hundred seats that are asked for in vain all the time, each by itself: the sixth and later tries leave half of what the helper's purse keeps alone", T, async (c) => {
  const s = new Sim(20, LAST), ps: Pool[] = []; for (let i = 0; i < 4; i++) ps.push(await locked(s, `T${i}`, 50_000)); const l = ps.flatMap((p) => crowd(s, p, 25, () => 120)); for (const p of ps) says(s, p); await later(s, 8.02); s.floor = 5_000_000; const { o: { purse }, ends } = both(s).helper.is[0] as any, tries = () => Math.min(...[...ends.values()].map((x: any) => x.n)); await s.run(6_000, () => ends.size === 100 && tries() >= 5); assert.ok(tries() >= 5); await s.run(5); purse.day = 50_000_000; purse.any = 0; purse.kept = purse.half; const all = purse.half, before = asked(s); let least = all;
  s.each.push(() => { void purse.left; least = Math.min(least, purse.kept); }); await s.run(3_000); c.diagnostic(`kept: ${(all / 1e9).toFixed(4)} SOL, ${(least / 1e9).toFixed(4)} at the least while ${asked(s) - before} closes were sent, each at least the sixth for its seats`); assert.equal(left(s, l), 100); assert.ok(least >= all / 2, `${least}`); assert.ok(least < 0.6 * all, `the scene is not what it says: ${least}`);
});
test("ENDED_REST what is left of such a market when its last seat is closed: units worth no contract are cleared, and fees are paid from a cent on, not from a dollar", T, async (c) => {
  const s = new Sim(18, LAST), p = await locked(s, "T0", 50_000), q = await locked(s, "T1", 50_000), l = crowd(s, p, 4); crowd(s, q, 4); for (const { l: { creator } } of [p, q]) { const b = Buffer.alloc(165); s.w.mint.toBuffer().copy(b, 0); creator.publicKey.toBuffer().copy(b, 32); b[108] = 1; s.w.set(getAssociatedTokenAddressSync(s.w.mint, creator.publicKey, true), b, TOKEN_PROGRAM_ID); } both(s); says(s, p); await s.run(200); const fees = (x: Pool) => Number(s.w.M(x.l.market).rewardAccrued) / 1e6; assert.ok(fees(p) > 0.01 && fees(p) < 1 && fees(q) > 0.01 && fees(q) < 1, `the scene is not what it says: ${fees(p)} ${fees(q)}`);
  await later(s, 8.02); await s.run(600, () => !left(s, l)); await s.run(300); const m = s.w.M(p.l.market); c.diagnostic(`fees ${fees(p)} and ${fees(q)}`); assert.equal(left(s, l), 0); assert.ok(fees(p) < 0.01, `${fees(p)}`); assert.ok(fees(q) > 0.01, "the other market's wait for a dollar"); assert.equal(m.rawBasisLong + m.rawBasisShort, 0n); assert.equal(takes(s, p), "paid");
});
const outsider = (s: Sim, node = s.node()) => { const o = new Outsider({ nodes: new Nodes([node], s.clock), pins: s.pins, log: () => undefined }); void o.run(new AbortController().signal); return async () => { await s.run(60); const v = o.verdict(), x = v.reasons.filter((y) => /can be closed/.test(y)); return { code: v.code, x }; }; };
/** a node that does not show the program data */ const mute = (s: Sim) => { const pd = programData(s), n = s.node(), get = n.getMultipleAccountsInfoAndContext.bind(n); (n as any).getMultipleAccountsInfoAndContext = async (k: PublicKey[], o: any) => { const r = await get(k, o); return { ...r, value: r.value.map((x, i) => (k[i]!.equals(pd) ? null : x)) }; }; return n; };
test("ENDED_TOLD nobody closes: the outsider says 1 five minutes after they can be closed and 2 after an hour, of that pool alone, and nothing more once its seats are closed", T, async (c) => {
  const s = new Sim(16, LAST), p = await locked(s, "T0", 50_000), q = await locked(s, "T1", 50_000), l = crowd(s, p, 3); crowd(s, q, 3); const told = outsider(s); says(s, p); await later(s, 7.99); assert.deepEqual((await told()).x, []); await later(s, 0.0105); assert.deepEqual((await told()).x, [], "within the first five minutes");
  await later(s, 0.01); const a = await told(); c.diagnostic(`${a.code}: ${a.x[0]}`); assert.equal(a.x.length, 1); assert.match(a.x[0]!, /^3 seat/); assert.ok(a.x[0]!.includes(p.l.market.toBase58().slice(0, 6))); assert.ok(a.code >= 1); await later(s, 0.04); const b = await told(); c.diagnostic(`${b.code}: ${b.x[0]}`); assert.equal(b.code, 2); assert.equal(b.x.length, 1); both(s); await s.run(600, () => !left(s, l)); assert.equal(left(s, l), 0); assert.deepEqual((await told()).x, []);
});
test("ENDED_TOLD_TODAY on today's program nobody has to close them: the outsider says nothing of it; a node that does not show which program is live makes it a 1", T, async (c) => {
  const s = new Sim(16), p = await locked(s, "T0", 50_000); crowd(s, p, 3); const a = outsider(s), b = outsider(s, mute(s)); says(s, p); await later(s, 8.06); await s.run(120); assert.deepEqual((await a()).x, []); const x = (await b()).x; c.diagnostic(x[0] ?? "nothing"); assert.equal(x.length, 1); assert.match(x[0]!, /does not show which RiskController/);
});
test("ENDED_TODAY on today's program nobody is asked for; when it is updated under a running helper every seat is closed, and when it is put back the asking ends", T, async (c) => {
  const s = new Sim(17), p = await locked(s, "T0", 50_000), q = await locked(s, "T1", 50_000), l = crowd(s, p, 12), m = crowd(s, q, 6), live = (file: string) => (s.w as any).program(s.w.ids.risk_controller, fs.readFileSync(file)), today = fileURLToPath(new URL("../../rewrite/e2e/programs/risk_controller.so", import.meta.url)); both(s); says(s, p); await later(s, 1); says(s, q); await later(s, 7.02); await s.run(300); assert.equal(left(s, l), 12); assert.equal(asked(s), 0);
  live(LAST.risk_controller!); const n = await s.run(600, () => !left(s, l)); c.diagnostic(`all closed ${n} slots after the update`); assert.equal(left(s, l), 0); assert.equal(left(s, m), 6); assert.equal(takes(s, p), "paid");
  // the other pool: no price while its day goes by, so nobody is closed; then the program is put back and the price comes
  feed(q).live = false; await later(s, 1, false); await s.run(200); const was = asked(s); live(today); feed(q).live = true; s.price(q, 1); await s.run(200); const then = asked(s); await s.run(600); c.diagnostic(`asked for ${then - was} times in the first 200 slots after it was put back, ${asked(s) - then} in the next 600`); assert.equal(asked(s), then); assert.equal(left(s, m), 6);
});
for (const [how, perMin] of [["a node that shows no such account", 120], ["a node that gives no answer", 120], ["a node that gives no answer", 60]] as const) test(`ENDED_MUTE ${how} when it is asked which program is live, ${perMin} requests a minute: the rounds are as long as without the question, and owners of another market are served as soon`, T, async (c) => {
  const scene = async (as: typeof Helper) => {
    const s = new Sim(26, LAST); s.slotMs = [240, 240]; const p = await locked(s, "T0", 50_000), q = await locked(s, "Q", 50_000), own = Array.from({ length: 30 }, (_, i) => s.sit(q, 200, i % 2 === 0, 9_000)); s.sit(p, 50, true, 5_000); says(s, p); await later(s, 8.02);
    const pd = programData(s); let asks = 0; const node = s.node({ also: (m, a) => { if (m !== "getMultipleAccounts" || a[0].length !== 1 || !a[0][0].equals(pd)) return undefined; asks++; return how.includes("no such") ? { context: { slot: s.w.slot }, value: [null] } : new Promise(() => undefined); } });
    s.saver([node], { perMin: 120, payer: s.w.keeperKey }); const h = s.saver([node], { perMin, payer: s.w.keeperKey, as }).is[0] as any, round = h.round.bind(h), long: number[] = []; h.round = async () => { const t = s.t, wait = await round(); long.push(s.t - t + wait); return wait; }; await s.run(200); asks = 0; const t0 = s.t;
    const when = own.map((_, i) => 1 + i * 67 + ((i * i * 13) % 31)), at = own.map(() => -1), from = s.w.slot; s.each.push((x) => own.forEach((y, j) => { if (x - from === when[j]) s.w.must([askClose(q.keys, { seat: y.seat, signer: y.kp.publicKey, qty: ALL })], [y.kp]); if (x - from > when[j]! && at[j]! < 0 && !s.open(y)) at[j] = x - from - when[j]!; })); await s.run(when.at(-1)! + 200);
    const mean = (l: number[]) => l.reduce((a, b) => a + b, 0) / l.length; assert.ok(at.every((x) => x >= 0), "all are served"); return { mean: mean(at), most: Math.max(...at), round: mean(long) / 1_000, asks, per: (asks * 15_000) / (s.t - t0) };
  }, a = await scene(Helper), b = await scene(Off); c.diagnostic(`with: a round ${a.round.toFixed(1)} s, owners wait ${a.mean.toFixed(1)} slots (${a.most} at the most), asked ${a.asks} times, ${a.per.toFixed(1)} in 15 s; without: ${b.round.toFixed(1)} s, ${b.mean.toFixed(1)} (${b.most})`);
  assert.equal(b.asks, 0); assert.ok(a.asks > 0); assert.ok(a.per <= 1.1, `${a.per} requests in fifteen seconds`); assert.ok(a.round <= b.round * 1.05 + 0.3, `${a.round} ${b.round}`); assert.ok(a.mean <= b.mean * 1.1 + 2, `${a.mean} ${b.mean}`);
});
for (const [perMin, lost] of [[120, false], [60, false], [120, true]] as const) test(`ENDED_GAIN somebody leaves an ended pool with a gain while three hundred others are closed, ${perMin} requests a minute${lost ? ", and no op 22 ever lands" : ""}: it can be paid as soon as without the closes`, T, async (c) => {
  const scene = async (as: typeof Helper) => {
    const s = new Sim(9301, LAST); s.slotMs = [240, 240]; const p = await locked(s, "W0", 200_000), him = s.sit(p, 500, true, 9_000), l = Array.from({ length: 300 }, (_, i) => s.sit(p, 30 + 10 * (i % 7), i % 2 === 0, 9_000)); says(s, p); await later(s, 7.99);
    const node: any = s.node(), send = node.sendRawTransaction; node.sendRawTransaction = (raw: Buffer, o: unknown) => { const tx = Transaction.from(raw); return lost && tx.instructions.some((i) => i.programId.equals(s.w.ids.risk_controller) && i.data[0] === 22) ? Promise.resolve(bs58.encode(tx.signature!)) : send(raw, o); };
    s.saver([node], { perMin: 120, payer: s.w.keeperKey }); s.saver([node], { perMin, payer: s.w.keeperKey, as }); await s.run(200); await later(s, 0.02, false); s.price(p, 1.2); const t0 = s.w.slot, owed = (d?: Buffer) => (d ? readPortfolio(him.pfl, d) : s.w.P(him.pfl)).legs.reduce((a, y) => a + y.posPnl, 0n); let out = -1, paid = -1, gain = 0n;
    s.each.push((x) => {
      if (out < 0) { if (x - t0 >= 4 && s.open(him)) s.w.fill(him, false, 100_000_000_000n, true, 1_200_000n); if (!s.open(him)) { out = x; gain = owed(); } return; }
      if (paid < 0 && owed(s.w.would([refreshPortfolio(s.w.ids.percolator, { dex: s.w.dex.publicKey, portfolio: him.pfl, markets: [p.l.market] })])?.get(him.pfl.toBase58())) === 0n) paid = x;
    });
    await s.run(1_300, () => paid >= 0); assert.ok(gain > U, "the scene is not what it says"); return { wait: paid < 0 ? Infinity : paid - out, open: left(s, l) };
  }, a = await scene(Helper), b = await scene(Off); c.diagnostic(`payable after ${a.wait} slots with the closes (${a.open} of 300 open), ${b.wait} without`); assert.ok(a.wait <= b.wait + 5, `${a.wait} ${b.wait}`);
});
for (const floor of [0, 300_000]) test(`ENDED_BESIDE the chain takes nothing under ${floor}: four ended pools whose seats the helper closes do not slow the saver's closes of another pool, with one key and one node`, T, async (c) => {
  const scene = async (as: typeof Helper) => { const s = new Sim(121, LAST), ps: Pool[] = []; for (let i = 0; i < 4; i++) ps.push(await locked(s, `T${i}`, 1_000)); const q = await locked(s, "V", 20_000), thin = Array.from({ length: 5 }, () => s.sit(q, 300, true, 2_300)), l = ps.flatMap((p) => Array.from({ length: 10 }, (_, i) => s.sit(p, i % 2 ? 36 : 40, i % 2 === 0, i % 2 ? 90_000 : 20_000))); for (const p of ps) says(s, p); await later(s, 8.02, false);
    let i = 0; const wob = (x: number) => { if (x % 3 === 0) { i++; for (const p of ps) s.price(p, mark(s, p) * (i % 2 ? 1.03 : 0.97)); } }; wob(0); await s.run(6); s.each.push(wob); s.price(q, 1); s.w.send([crankOf(s.w, q.l)]); s.floor = floor; both(s, {}, as); await s.run(30); const b = buf(s, q); s.price(q, 0.6); const w = new Watch(s, q, thin), n = await s.run(1_500, () => !left(s, thin)); assert.equal(left(s, thin), 0); return { n, stood: w.stands, paid: b - buf(s, q), open: left(s, l) }; };
  const a = await scene(Helper), b = await scene(Off); c.diagnostic(`closed after ${a.n} slots, its mark stood ${a.stood}, ${a.open}/40 of the ended open; without the closes ${b.n}, ${b.stood}, ${b.open}`); assert.equal(b.open, 40, "the scene is not what it says"); assert.ok(a.n <= b.n * 1.1 + 12, `${a.n} ${b.n}`); assert.equal(a.paid, 0);
});
