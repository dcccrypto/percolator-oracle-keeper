/** Pools whose creator's lock has ended (docs/creator-lock.md of percolator-lean): the saver closes every seat that is left, then the creator takes the pool's money. On the programs of the first update (today) and with the controller of the second (next). */
import assert from "node:assert/strict";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { LAST, test } from "../../rewrite/e2e/world.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { deriveDexVault, refreshPortfolio } from "../../rewrite/vendor/core2/index.js";
import { deriveRcPda, lockEnded, lockOf, lpWithdraw, notice } from "../../rewrite/vendor/companions/risk.js";
import { closeUnder } from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Nodes } from "../nodes.js";
import { Outsider } from "../outsider.js";
import * as fs from "node:fs";
import { setHalt } from "../../rewrite/vendor/companions/feedrelay.js";
import { setPause } from "../../rewrite/vendor/companions/pushfeed.js";
import { Sim, U, Watch, crankOf, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 900_000 }, DAY = 86_400_000;
/** the controller of the first update, which is live, and that of the second. From a day after the end on they differ */ const BOTH: [string, Record<string, string> | undefined][] = [["today", undefined], ["next", LAST]];
/** a market whose creator holds every key of its pool, as the site makes it */
async function locked(s: Sim, name: string, money: number, buffer = 5_000): Promise<Pool> {
  const { w } = s, f = w.pushFeed(name, U), l = w.launchUser(f), who = l.creator.publicKey; w.set(who, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000);
  for (let i = 0; i < 40 && w.M(l.market).markPrice === 0n; i++) { await s.run(5); w.send([crankOf(w, l)]); }
  w.buffer(l.market, BigInt(buffer) * U); const p = w.pool(l, BigInt(money) * U, { riskAuth: who, lpAuth: who }); assert.deepEqual(lockOf(w.get(p.cfg)!.data), { end: null }, "born locked"); return p;
}
const says = (s: Sim, p: Pool) => s.w.must([notice(s.w.ids.risk_controller, { cfg: p.cfg, creator: p.l.creator.publicKey })], [p.l.creator]);
/** time goes by without slots, as if nobody had looked; the servers agree again at once */
const later = async (s: Sim, days: number, post = true) => { s.w.ms += days * DAY; await s.run(1); if (post) for (const f of s.w.feeds) if (f.live) s.w.post(f, f.price); };
const ended = (s: Sim, p: Pool) => lockEnded(s.w.get(p.cfg)!.data, s.w.unix), left = (s: Sim, l: readonly Seat[]) => l.filter((x) => s.open(x)).length;
/** the creator takes everything; gives back the refusal, or what is left */
function takes(s: Sim, p: Pool): number | string | null {
  const { w } = s, P = w.ids, to = Keypair.generate().publicKey, b = Buffer.alloc(165), lp = w.P(p.lp); w.mint.toBuffer().copy(b, 0); p.l.creator.publicKey.toBuffer().copy(b, 32); b[108] = 1; w.set(to, b, TOKEN_PROGRAM_ID);
  const r = w.send([...(lp.legs.length ? [refreshPortfolio(P.percolator, { dex: w.dex.publicKey, portfolio: p.lp.pfl, markets: [p.l.market] })] : []), lpWithdraw(P.risk_controller, { cfg: p.cfg, percolator: P.percolator, dex: w.dex.publicKey, lpPortfolio: p.lp.pfl, rcPda: deriveRcPda(P.risk_controller, p.cfg)[0], lpAuth: p.l.creator.publicKey, destTok: to, mint: w.mint, vault: deriveDexVault(P.percolator, w.dex.publicKey)[0], tokenProgram: TOKEN_PROGRAM_ID, market: p.l.market, amount: lp.capital })], [p.l.creator]);
  return r.ok ? "paid" : (r.code as any);
}
/** longs and shorts of many sizes, more of the first */
const crowd = (s: Sim, p: Pool, n: number, usd = (i: number) => 20 + 37 * i) => Array.from({ length: n }, (_, i) => s.sit(p, usd(i), i % 3 !== 2, 5_000));

for (const [v, program] of BOTH) test(`ENDED_ALL (${v}) nobody is closed before the end; from it on every seat is, near the mark, and the creator gets the pool`, T, async (c) => {
  const s = new Sim(5, program), p = await locked(s, "T0", 50_000), l = crowd(s, p, 12); s.saver([s.node()]); says(s, p); await s.run(200); assert.equal(left(s, l), 12); await later(s, 6.99); await s.run(200); assert.equal(left(s, l), 12, "a quarter of an hour before the end"); assert.equal(takes(s, p), 1056);
  const was = l.map((x) => s.money(x)); await later(s, 0.02); assert.ok(ended(s, p)); const n = await s.run(400, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots`); assert.equal(left(s, l), 0); assert.ok(n <= 75, `${n}`);
  l.forEach((x, i) => { const lost = was[i] - s.money(x), size = 20 + 37 * i; assert.ok(lost <= size * 0.0115 + 0.01, `seat ${i} of $${size} lost $${lost}`); }); assert.equal(takes(s, p), "paid");
});
for (const [v, program] of BOTH) test(`ENDED_NOT_OTHERS (${v}) a pool without a notice beside it keeps its seats`, T, async () => {
  const s = new Sim(6, program), p = await locked(s, "T0", 50_000), q = await locked(s, "T1", 50_000), l = crowd(s, p, 4), o = crowd(s, q, 4); s.saver([s.node()]); says(s, p); await later(s, 7.01); await s.run(300); assert.equal(left(s, l), 0); assert.equal(left(s, o), 4);
});
for (const [v, program] of BOTH) test(`ENDED_300 (${v}) three hundred seats, 120 requests a minute`, T, async (c) => {
  const s = new Sim(7, program); s.slotMs = [240, 240]; const p = await locked(s, "T0", 200_000), l = crowd(s, p, 300, (i) => 5 + (i % 7)), k = s.saver([s.node({ perSec: 2 })], { perMin: 120 }); await s.run(60); says(s, p); await later(s, 7.01); const n = await s.run(3_000, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots, ${JSON.stringify(k.sends)}`); assert.equal(left(s, l), 0); assert.ok(n <= 1_500, `${n}`); assert.equal(takes(s, p), "paid");
});
const habits: [string, Habit[][]][] = [["two savers beside each other", [[{}], [{}]]], ["a node that is 35 slots behind", [[{ lag: 35 }]]], ["a node that refuses, one that is silent and one that loses", [[{ fails: 0.4 }, { hangs: 1 }, { loses: 0.5 }]]], ["a node that leaves seats out of its lists", [[{ short: 0.5 }]]]];
for (const [v, program] of BOTH) for (const [name, nodes] of habits) test(`ENDED_NODES (${v}) ${name}`, T, async (c) => {
  const s = new Sim(8, program), p = await locked(s, "T0", 50_000), l = crowd(s, p, 20), k = nodes.map((h) => s.saver(h.map((x) => s.node(x)))); await s.run(60); says(s, p); await later(s, 7.01); const n = await s.run(1_500, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots, ${k.map((x) => JSON.stringify(x.sends)).join(" ")}`); assert.equal(left(s, l), 0); await s.run(60); assert.equal(takes(s, p), "paid");
});
for (const [v, program] of BOTH) test(`ENDED_RESTART (${v}) the saver is stopped in the middle and another one starts with nothing`, T, async () => {
  const s = new Sim(9, program); s.slotMs = [240, 240]; const p = await locked(s, "T0", 100_000), l = crowd(s, p, 60, () => 20), a = s.saver([s.node({ perSec: 1 })], { perMin: 60 }); await s.run(60); says(s, p); await later(s, 7.01); await s.run(1_000, () => left(s, l) < 40); s.kill(a); const at = left(s, l); assert.ok(at > 0 && at < 60, `${at}`); await s.run(100); s.saver([s.node()]); await s.run(1_500, () => !left(s, l)); assert.equal(left(s, l), 0);
});
for (const [v, program] of BOTH) test(`ENDED_AGAIN (${v}) nobody can open after the end, and what is closed stays closed`, T, async () => {
  const s = new Sim(10, program), p = await locked(s, "T0", 50_000), l = crowd(s, p, 5); s.saver([s.node()]); says(s, p); await later(s, 7.01); const r = s.w.fill(l[0], true, 10n * U); assert.equal(r.ok ? "opened" : r.code, 1057); await s.run(300, () => !left(s, l)); assert.equal(left(s, l), 0); for (const x of l) assert.equal(s.w.fill(x, true, 10n * U).code, 1057); assert.equal(takes(s, p), "paid");
});
for (const [v, program] of BOTH) test(`ENDED_WINS (${v}) the price has gone up by 40 %: all are closed, who won has the run of its position more and who lost has it less, and the creator gets the pool`, T, async (c) => {
  const s = new Sim(11, program), p = await locked(s, "T0", 20_000), l = [s.sit(p, 3_000, true, 9_000), s.sit(p, 2_000, false, 9_000), s.sit(p, 500, false, 9_000)]; s.saver([s.node()]); says(s, p); for (let x = 1.05; x < 1.41; x += 0.05) { s.price(p, x); await s.run(150); } const was = l.map((x) => s.money(x)); await later(s, 7.01); const n = await s.run(1_500, () => !left(s, l)); c.diagnostic(`closed after ${n} slots: ${was.map((x) => x.toFixed(2)).join()} -> ${l.map((x) => s.money(x).toFixed(2)).join()}`); assert.equal(left(s, l), 0); [1_200, -800, -200].forEach((run, k) => assert.ok(Math.abs(s.money(l[k]) - was[k] - run) <= Math.abs(run) * 0.05, `seat ${k}: ${s.money(l[k]) - was[k]}, want ${run}`)); assert.equal(takes(s, p), "paid");
});
for (const [v, program] of BOTH) test(`ENDED_UNPAID (${v}) winners who are closed before the losses that pay them are booked get all of it, also when the creator takes the pool first`, T, async (c) => {
  // longs and shorts are worth the same, so the pool holds next to nothing and has no loss of its own that could pay. Nobody looks while the price goes up by 45 %: only the mark is moved, so no loss of the shorts is booked
  const s = new Sim(13, program), p = await locked(s, "T0", 20_000), wins = [s.sit(p, 1_400, true, 9_000), s.sit(p, 1_300, true, 9_000)], lose = Array.from({ length: 12 }, () => s.sit(p, 225, false, 60_000)), l = [...wins, ...lose]; says(s, p); for (let x = 1.05; x < 1.46; x += 0.05) { s.price(p, x); for (let i = 0; i < 40; i++) { await s.run(5); s.w.send([crankOf(s.w, p.l)]); } }
  await later(s, 7.01); await s.run(2); s.w.send([crankOf(s.w, p.l)]); assert.equal(left(s, l), l.length); const owed = (x: Seat) => Number(s.w.P(x.pfl).legs.reduce((n, y) => n + y.posPnl, 0n)) / 1e6, fresh = (x: Seat) => s.w.send([refreshPortfolio(s.w.ids.percolator, { dex: s.w.dex.publicKey, portfolio: x.pfl, markets: [p.l.market] })]);
  const r = s.w.send([closeUnder(p.keys, { relayCfg: p.l.relay, source: p.l.feed.key, seats: wins.map((x) => ({ seat: x.seat, portfolio: x.pfl })) })]); c.diagnostic(`op 22 for the winners alone: ${r.code ?? "no error"}, ${left(s, wins)} open, owed ${wins.map((x) => owed(x).toFixed(2)).join()} of ${wins.map((x) => s.money(x).toFixed(2)).join()}`); assert.ok(wins.some((x) => owed(x) > 100), "the scene is not what it says: they were paid at once");
  const all = wins.map((x) => s.money(x)), k = s.saver([s.node()]), n = await s.run(1_500, () => !left(s, l)); c.diagnostic(`all closed after ${n} slots, ${JSON.stringify(k.sends)}`); assert.equal(left(s, l), 0); assert.equal(takes(s, p), "paid");
  wins.forEach((x, i) => { fresh(x); c.diagnostic(`winner ${i}: ${s.money(x).toFixed(2)}, still owed ${owed(x).toFixed(2)}`); assert.equal(owed(x), 0); assert.ok(s.money(x) >= all[i] - 0.01, `${s.money(x)} of ${all[i]}`); });
});
test("ENDED_LAST the price stays 3 % from the mark, more than one mark of ours goes, on one side and then on the other: a day after the end every seat is closed all the same", T, async (c) => {
  const s = new Sim(14, LAST), p = await locked(s, "T0", 50_000), l = crowd(s, p, 12); s.saver([s.node()]); says(s, p); await s.run(60); let i = 0; const apart = async (n: number) => { let k = 0; for (; k < n && left(s, l); k++) { s.price(p, (Number(s.w.M(p.l.market).markPrice) / 1e6) * (i++ % 2 ? 1.03 : 0.97)); await s.run(3); } return k; };
  s.price(p, 0.97); await later(s, 7.01, false); s.price(p, 1.03); await apart(60); const open = l.filter((x) => s.open(x)); c.diagnostic(`on the first day ${open.length} of 12 are open after 60 such prices`); assert.ok(open.length, "the scene is not what it says"); const was = open.map((x) => s.money(x)), size = open.map((x) => 20 + 37 * l.indexOf(x));
  s.w.ms += DAY; const n = await apart(60); c.diagnostic(`a day later all are closed after ${n} such prices, 3 slots each`); assert.equal(left(s, l), 0); assert.ok(n <= 25, `${n}`); open.forEach((x, k) => { const lost = was[k] - s.money(x); assert.ok(lost <= size[k] * 0.045 + 0.01, `$${size[k]} lost $${lost}`); }); assert.equal(takes(s, p), "paid");
});
for (const to of [1.25, 0.75]) test(`ENDED_PAUSE no price around that day, and the first one is ${to} of the last: both sides are closed within 12 slots, and the pool has no less than before`, T, async (c) => {
  const s = new Sim(15, LAST), p = await locked(s, "T0", 50_000), l = Array.from({ length: 24 }, (_, i) => s.sit(p, 400, i % 2 === 0, 5_000)); s.saver([s.node()]); says(s, p); await s.run(60); (p.l.feed as any).live = false; await later(s, 8.02, false); await s.run(300); assert.equal(left(s, l), 24, "without a price nobody is closed"); const pool = s.money(p.lp as any);
  (p.l.feed as any).live = true; s.price(p, to); const n = await s.run(100, () => !left(s, l)), more = s.money(p.lp as any) - pool; c.diagnostic(`all closed after ${n} slots, the pool has $${more.toFixed(2)} more; the way was worth $${(24 * 400 * 0.25 * 0.5).toFixed(0)} to one side`); assert.equal(left(s, l), 0); assert.ok(n <= 12, `${n}`); assert.ok(more >= 0, `${more}`); assert.equal(takes(s, p), "paid");
});
for (const [v, program] of BOTH) test(`ENDED_DEAD (${v}) no price since the notice, for 7 days: the helper starts the wind-down, and the creator gets the pool`, T, async (c) => {
  const s = new Sim(12, program), p = await locked(s, "T0", 50_000), l = crowd(s, p, 5); s.saver([s.node()]); s.saver([s.node()], { as: Helper }); await s.run(60); says(s, p); (p.l.feed as any).live = false; await later(s, 7.01, false); const n = await s.run(6_000, () => s.w.M(p.l.market).statusName !== "Active"); c.diagnostic(`wound down after ${n} slots, ${left(s, l)} seats open`); assert.equal(s.w.M(p.l.market).statusName, "WindDown"); await s.run(400); assert.equal(takes(s, p), "paid");
});
test("ENDED_TOLD nobody closes: the outsider says 1 five minutes after the last day of a pool and 2 after an hour, of that pool alone, and nothing more once its seats are closed", T, async (c) => {
  const s = new Sim(16, LAST), p = await locked(s, "T0", 50_000), q = await locked(s, "T1", 50_000), l = crowd(s, p, 3); crowd(s, q, 3); const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }), told = async () => { await s.run(60); const v = o.verdict(), x = v.reasons.filter((y) => /last day/.test(y)); return { code: v.code, x }; };
  void o.run(new AbortController().signal); says(s, p); await later(s, 7.99); assert.deepEqual((await told()).x, []); await later(s, 0.0105); assert.deepEqual((await told()).x, [], "within the first five minutes"); await later(s, 0.01); const a = await told(); c.diagnostic(`${a.code}: ${a.x[0]}`); assert.equal(a.x.length, 1); assert.match(a.x[0], /^3 seat/); assert.ok(a.x[0].includes(p.l.market.toBase58().slice(0, 6))); assert.ok(a.code >= 1);
  await later(s, 0.04); const b = await told(); c.diagnostic(`${b.code}: ${b.x[0]}`); assert.equal(b.code, 2); assert.equal(b.x.length, 1); s.saver([s.node()]); await s.run(400, () => !left(s, l)); assert.equal(left(s, l), 0); assert.deepEqual((await told()).x, []);
});
test("ENDED_TODAY the program of the first update leaves healthy seats open while the price is far, a day after the end too: nobody is asked for in vain then, and when the program is updated under a running saver every seat is closed", T, async (c) => {
  const s = new Sim(17), p = await locked(s, "T0", 50_000), l = crowd(s, p, 12), a = s.saver([s.node()]), apart = async (n: number) => { let k = 0; for (; k < n && left(s, l); k++) { s.price(p, (Number(s.w.M(p.l.market).markPrice) / 1e6) * (k % 2 ? 1.03 : 0.97)); await s.run(3); } return k * 3; }, ends = () => s.lines.filter((x) => /SENT (end|two) /.test(x)).length;
  says(s, p); await s.run(60); s.price(p, 0.97); await later(s, 8.02, false); await apart(100); const pool = a.is[0].pools.get(p.l.market.toBase58())!.pool; c.diagnostic(`${left(s, l)} of 12 open, ${ends()} asked for in vain in 300 slots`); assert.equal(left(s, l), 12, "the scene is not what it says"); assert.deepEqual([pool.ended, pool.last], [true, false]); assert.equal(ends(), 0);
  (s.w as any).program(s.w.ids.risk_controller, fs.readFileSync(LAST.risk_controller)); const n = await apart(200); c.diagnostic(`all closed ${n} slots after the update`); assert.equal(left(s, l), 0); assert.ok(n <= 260, `${n}`); assert.equal(takes(s, p), "paid");
});
for (const [v, program] of BOTH) test(`ENDED_TEN (${v}) ten pools past their last day whose price somebody keeps 3 % from the mark do not hold up the closes of another pool`, T, async (c) => {
  // (the scene of a review. Without any of those pools the five are closed after about 210 slots: so long the mark takes)
  const s = new Sim(63, program), ps: Pool[] = []; for (let i = 0; i < 10; i++) ps.push(await locked(s, `T${i}`, 100_000)); const q = await locked(s, "V", 20_000), thin = Array.from({ length: 5 }, () => s.sit(q, 300, true, 2_300)), l = ps.flatMap((p) => crowd(s, p, 24, (i) => 200 + i * 20)); for (const p of ps) says(s, p); await s.run(60); await later(s, 8.02, false);
  let i = 0; const far = (x: number) => { if (x % 3 === 0) { i++; for (const p of ps) s.price(p, (Number(s.w.M(p.l.market).markPrice) / 1e6) * (i % 2 ? 1.03 : 0.97)); } }; far(0); await s.run(12); s.each.push(far); s.price(q, 1); const a = s.saver([s.node()], { perMin: 120 }), w = new Watch(s, q, thin); await s.run(150); const open = left(s, l); s.price(q, 0.6); const n = await s.run(2_000, () => !left(s, thin));
  c.diagnostic(`${open} of ${l.length} of the ten pools open, the five are closed after ${n} slots, their mark stood ${w.stands}, ${JSON.stringify(a.sends)}`); if (!program) assert.equal(open, l.length, "the scene is not what it says"); assert.equal(left(s, thin), 0); assert.ok(n <= 250, `${n}`);
});
for (const [v, program] of BOTH) test(`ENDED_HALT (${v}) the relay is halted and the pushers are silent too: the helper does not end that market, and when the halt is over its seats are closed`, T, async (c) => {
  const s = new Sim(18, program), p = await locked(s, "T0", 50_000), l = crowd(s, p, 5), halt = (on: boolean) => s.w.must([setHalt(s.w.ids.feed_relay, { cfg: p.l.relay, guardian: s.w.admin.publicKey, halt: on })]); s.saver([s.node()]); s.saver([s.node()], { as: Helper }); await s.run(60); says(s, p); halt(true); await later(s, 7.01); await s.run(5_000);
  (p.l.feed as any).live = false; await s.run(400); assert.equal(s.w.M(p.l.market).statusName, "Active", "that is somebody's decision"); assert.equal(left(s, l), 5); (p.l.feed as any).live = true; s.price(p, 1); halt(false); const n = await s.run(400, () => !left(s, l)); c.diagnostic(`all closed ${n} slots after the halt`); assert.equal(left(s, l), 0); assert.equal(takes(s, p), "paid");
});
const BLIND: [string, (s: Sim, p: Pool, on: boolean) => void, ((p: Pool) => string) | null][] = [["the relay is halted, and the helper's node leaves it out", (s, p, on) => s.w.must([setHalt(s.w.ids.feed_relay, { cfg: p.l.relay, guardian: s.w.admin.publicKey, halt: on })]), (p) => p.l.relay.toBase58()], ["the pushers go on and nobody moves the mark, and the helper's node leaves the price out", () => undefined, (p) => p.l.feed.key.toBase58()], ["the relay is halted, the pushers are silent, and the halt is over before they post", (s, p, on) => { s.w.must([setHalt(s.w.ids.feed_relay, { cfg: p.l.relay, guardian: s.w.admin.publicKey, halt: on })]); (p.l.feed as any).live = false; }, null], ["the price is paused", (s, p, on) => s.w.must([setPause(s.w.pf, { signer: s.w.pfAdmin.publicKey, feeds: [p.l.feed.key], on })], [s.w.pfAdmin]), null]];
for (const [name, stop, gone] of BLIND) test(`ENDED_BLIND ${name}: it does not end that market, whose mark is too old`, T, async (c) => {
  const s = new Sim(19), p = await locked(s, "T0", 50_000), l = crowd(s, p, 5), node: any = s.node(); let dark = false, left0 = 0; const get = node.getMultipleAccountsInfoAndContext; node.getMultipleAccountsInfoAndContext = async (keys: any[], o: any) => { const r = await get(keys, o); return { ...r, value: r.value.map((x: any, i: number) => (dark && gone && keys[i].toBase58() === gone(p) ? (left0++, null) : x)) }; };
  s.saver([node], { as: Helper }); await s.run(60); says(s, p); stop(s, p, true); await later(s, 7.01, false); dark = true; const age = () => s.w.slot - Number(s.w.M(p.l.market).lastOracleSlot); await s.run(6_000, () => age() > 5_200 || s.w.M(p.l.market).statusName !== "Active"); const m = s.w.M(p.l.market); c.diagnostic(`the mark is ${age()} slots old and lives ${m.maxStaleness}, ${left0} left out`);
  assert.equal(m.statusName, "Active"); assert.ok(age() > Number(m.maxStaleness) + 500, "the scene is not what it says"); if (gone) assert.ok(left0 > 10, `${left0}`); assert.equal(left(s, l), 5);
  dark = false; stop(s, p, false); await s.run(400); assert.equal(s.w.M(p.l.market).statusName, "Active", "the first price takes a moment"); (p.l.feed as any).live = true; s.price(p, 1); s.saver([s.node()]); const n = await s.run(400, () => !left(s, l)); c.diagnostic(`all closed ${n} slots after that`); assert.equal(left(s, l), 0); assert.equal(takes(s, p), "paid");
});
