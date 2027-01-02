/** The second process (helper.ts) on the real programs: each of its duties once, that nothing it does is refused, and that it and a saver do not get in each other's way */
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { FOUR, U, core, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { setHalt } from "../../rewrite/vendor/companions/feedrelay.js";
import { deriveTakerRec, parseRiskCfg, parseTakerRec } from "../../rewrite/vendor/companions/risk.js";
import { deriveSplitPda, parseMarketRecord } from "../../rewrite/vendor/companions/launcher.js";
import { Helper } from "../helper.js";
import { Nodes } from "../nodes.js";
import { Outsider } from "../outsider.js";
import { Sim, crankOf, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 };
const help = (s: Sim, habits: Habit[] = [{}], perMin = 60) => s.saver(habits.map((h) => s.node(h)), { perMin, as: Helper });
const ran = (s: Sim, op: string) => s.w.landed.filter((x) => x.ok && x.ops.includes(op)).length, fine = (s: Sim) => { assert.equal(s.w.landed.filter((x) => !x.ok).length, 0, JSON.stringify(s.w.landed.filter((x) => !x.ok)).slice(0, 600)); assert.deepEqual(s.lines.filter((l) => /REFUSED|failed/.test(l)), []); assert.equal(s.w.conserved(), 0n); };
const has = (s: Sim, owner: PublicKey) => s.w.get(getAssociatedTokenAddressSync(s.w.mint, owner, true))?.data.readBigUInt64LE(64) ?? null, M = (s: Sim, p: Pool) => s.w.M(p.l.market), wish = (s: Sim, x: Seat, worst?: bigint) => s.w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL, ...(worst ? { worst } : {}) })], [x.kp]);
/** two seats of a pool trade back and forth until so many dollars of fees wait */
const earn = (s: Sim, p: Pool, usd: number) => { const a = s.sit(p, 500, true, 9_000); for (let i = 0; M(s, p).rewardAccrued < BigInt(Math.round(usd * 1e6)); i++) { assert.ok(i < 400); const r = s.w.fill(a, i % 2 === 1, 500n * U); assert.ok(r.ok, `${r.code}`); } return a; };

test("HELP_FIRST a new market has its first price seconds after its creator is done, follows its feed, and its price never gets too old", T, async (c) => {
  const s = new Sim(3), { w } = s, f = w.pushFeed("NEW", U); help(s); await s.run(100); const l = w.launchUser(f), t0 = s.t; await s.run(200, () => w.M(l.market).markPrice > 0n); const first = (s.t - t0) / 1_000; assert.ok(first <= 8, `${first} s`); await s.run(60);
  w.post(f, (U * 104n) / 100n); const slots = await s.run(400, () => w.M(l.market).markPrice >= (U * 1_039n) / 1_000n); let old = 0; s.each.push(() => { const m = w.M(l.market); old = Math.max(old, (w.slot - Number(m.lastOracleSlot)) / Number(m.maxStaleness)); }); await s.run(3_000); c.diagnostic(`first price after ${first} s, 4 % within ${slots} slots, at most ${(old * 100).toFixed(0)} % of its life`); assert.ok(old < 0.95); assert.ok(slots < 400); fine(s);
});
test("HELP_PAY_CLOSES payouts are due while owners ask to close through the helper alone: no more of them run out than where the draw alone chooses what is sent", T, async (c) => {
  /** as the saver sends: whatever the draw puts first */ class Plain extends Helper { protected override pick(drawn: Parameters<Helper["pick"]>[0], places: number) { return drawn.slice(0, places); } }
  const more: string[] = [], beside: number[] = [];
  for (const [perMin, owners] of [[60, 20], [60, 40], [120, 20], [120, 40]] as const) {
    const left: number[] = [], paid: number[] = [];
    for (const as of [Plain, Helper]) {
      const s = new Sim(6), { w } = s, p = await s.market("T0", 50_000), all = Array.from({ length: owners }, (_, i) => s.sit(p, 200, i % 2 === 0, 9_000)), l: Pool[] = [];
      for (let i = 0; i < 25; i++) { const q = await s.market(`C${i}`, 20_000), b = Buffer.alloc(165); l.push(q); w.mint.toBuffer().copy(b, 0); q.l.creator.publicKey.toBuffer().copy(b, 32); b[108] = 1; w.set(getAssociatedTokenAddressSync(w.mint, q.l.creator.publicKey, true), b, TOKEN_PROGRAM_ID); }
      s.saver([s.node()], { perMin, as }); await s.run(100); for (const q of l) earn(s, q, 1.5); for (const x of all) wish(s, x); await s.run(150, () => !all.some((x) => s.open(x)));
      left.push(all.filter((x) => s.open(x)).length); paid.push(l.filter((q) => M(s, q).rewardAccrued === 0n).length);
    }
    c.diagnostic(`${perMin} a minute, ${owners} owners: still open ${left[0]} by the draw alone, ${left[1]} by the helper; markets paid ${paid}`); if (left[1]! > left[0]!) more.push(`${perMin}/${owners}: ${left}`);
    beside.push(paid[1]!);
  }
  assert.deepEqual(more, []); assert.ok(beside.some((n) => n > 0), "payouts go beside them");
});
// (found by live-test-1225 beside c51: since then the relay asks for the pool in each market that ever had a position, and the helper cranked without it. 984 for ever, and nobody could open there again)
test("HELP_EMPTY nine markets whose last position was closed: their marks follow the feeds and never get too old, and people can open there again; without a helper the outsider says it", T, async (c) => {
  const s = new Sim(13), { w } = s, l: Pool[] = []; s.slotMs = [240, 240]; for (let i = 0; i < 9; i++) { const p = await s.market(`T${i}`, 50_000), a = s.sit(p, 500, true, 9_000), b = s.sit(p, 400, false, 9_000); l.push(p); for (const [x, buys] of [[a, false], [b, true]] as const) { const r = w.fill(x, buys, 10_000n * U, true); assert.ok(r.ok, `${r.code}`); } } assert.ok(l.every((p) => M(s, p).oiLong === 0n && M(s, p).oiShort === 0n));
  const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }); void o.run(new AbortController().signal); const says: number[] = []; for (const p of l) s.price(p, 1.04); await s.run(300); says.push(o.verdict().code); for (const p of l) s.price(p, 1); await s.run(60); says.push(o.verdict().code); await s.run(4_600); const late = o.verdict(); c.diagnostic(`nobody works: ${says} and ${late.code}, ${late.reasons[0]}`); assert.deepEqual(says, [0, 0]); assert.equal(late.code, 1); assert.match(late.reasons[0], /nobody can open there/);
  const k = help(s); await s.run(100); for (const p of l) s.price(p, 1.04); const n = await s.run(400, () => l.every((p) => M(s, p).markPrice >= (U * 1_039n) / 1_000n)); let old = 0; s.each.push(() => { for (const p of l) { const m = M(s, p); old = Math.max(old, (w.slot - Number(m.lastOracleSlot)) / Number(m.maxStaleness)); } }); await s.run(3_000); c.diagnostic(`4 % within ${n} slots, at most ${(old * 100).toFixed(0)} % of its life, ${JSON.stringify(k.sends)}, fullest ${JSON.stringify(s.fullest())}`); assert.ok(n < 400); assert.ok(old < 0.5); assert.ok(s.fullest().part <= 0.5); assert.equal(o.verdict().code, 0, o.verdict().reasons.join()); for (const p of l) assert.ok(s.open(s.sit(p, 300, true, 9_000))); fine(s);
});
test("HELP_MANY 120 markets that strangers launched, 120 requests a minute: all have prices, and a new one gets its first soon", T, async (c) => {
  const s = new Sim(4), { w } = s, feeds = [1, 2, 3].map((i) => w.pushFeed(`F${i}`, U)), l = Array.from({ length: 120 }, (_, i) => w.launchUser(feeds[i % 3])); help(s, [{}], 120); const n = await s.run(600, () => l.every((x) => w.M(x.market).markPrice > 0n)); assert.ok(n < 600); const young = w.launchUser(feeds[0]), m = await s.run(300, () => w.M(young.market).markPrice > 0n); c.diagnostic(`${n} slots for all, ${m} for a new one, ${s.savers[0].is.asked} requests in ${(n + m) * 0.3} s`); assert.ok(m < 100, `${m}`); fine(s);
});
test("HELP_WISH the owner of a seat asks for a close on the chain: it is filled in time; not at a price that he does not want, and then his wish stands until it ends", T, async (c) => {
  const s = new Sim(5), p = await s.market("T0", 50_000), a = s.sit(p, 1_000, true, 9_000), b = s.sit(p, 1_000, true, 9_000); help(s); await s.run(100); wish(s, a); wish(s, b, 2n * U); const n = await s.run(145, () => !s.open(a)); c.diagnostic(`after ${n} slots`); assert.ok(!s.open(a)); await s.run(20); assert.ok(s.open(b)); assert.equal(s.w.get(b.seat)!.data[6], 1); assert.equal(ran(s, "risk_controller:16"), 1); fine(s);
});
test("HELP_WISH_PART the price is 12 % under the mark and the pool holds 600 of the 1,000 that an owner wants to close: he gets the 600, the rest of his wish is not ended by us and is filled when the price is back", T, async (c) => {
  const s = new Sim(21), p = await s.market("T0", 50_000), a = s.sit(p, 1_000, true, 9_000), b = s.sit(p, 400, false, 9_000), left = () => Number(s.w.P(a).legs[0]?.rawBasis ?? 0n) / 1e6; s.slotMs = [240, 240]; help(s, [{}], 120); await s.run(100); wish(s, a); s.price(p, 0.88); await s.run(80); const part = left(), asks = s.w.get(a.seat)!.data[6]; s.price(p, 0.97); await s.run(60, () => !s.open(a));
  const ended = s.w.landed.filter((x) => x.logs.some((l) => /^Program log: 0xab, 0x3, /.test(l))).map((x) => x.slot); c.diagnostic(`${part} left at 88 %, the wish ${asks === 1 ? "stands" : "is over"}, then ${left()} left; ended unfilled by op 16 in slots [${ended}]`); assert.ok(Math.abs(part - 400) < 1, `${part}`); assert.deepEqual(ended, []); assert.equal(asks, 1); assert.ok(!s.open(a) && s.open(b)); assert.equal(s.w.conserved(), 0n);
});
for (const long of [true, false]) test(`HELP_WISH_HALTED the guardian halts the relay and the pushers go on agreeing: the close that the owner of a ${long ? "long" : "short"} asks for is filled at a price that is no better for him than the mark; at a better one his wish stands, and is filled once the price is not better any more`, T, async (c) => {
  for (const [to, back] of [[1, null], [0.95, null], [0.8, null], [1.002, 0.99], [1.2, 0.95]] as const) {
    const s = new Sim(22), p = await s.market("T0", 50_000), a = s.sit(p, 1_000, long, 9_000), at = Number(M(s, p).markPrice) / 1e6, go = (x: number) => s.price(p, at * (long ? x : 2 - x)), asks = () => s.w.get(a.seat)!.data[6] === 1; help(s); await s.run(100); s.w.must([setHalt(s.w.ids.feed_relay, { cfg: p.l.relay, guardian: s.w.admin.publicKey, halt: true })]); go(to); await s.run(20); wish(s, a);
    if (back === null) { const n = await s.run(145, () => !s.open(a)); c.diagnostic(`x${to}: open ${s.open(a)} after ${n} slots`); } else { await s.run(70); assert.ok(s.open(a) && asks(), `x${to}: his wish stands`); assert.equal(ran(s, "risk_controller:16"), 0); go(back); const n = await s.run(75, () => !s.open(a)); c.diagnostic(`x${to}, then x${back}: open ${s.open(a)} after ${n} slots`); }
    assert.ok(!s.open(a), `x${to} ${back}`); assert.equal(ran(s, "risk_controller:16"), 1); assert.equal(s.w.conserved(), 0n); }
});
test("HELP_WISHES forty owners ask at once", T, async (c) => { const s = new Sim(6), p = await s.market("T0", 50_000), all = Array.from({ length: 40 }, (_, i) => s.sit(p, 200, i % 2 === 0, 9_000)); help(s, [{}], 120); await s.run(100); for (const x of all) wish(s, x); const n = await s.run(150, () => !all.some((x) => s.open(x))); c.diagnostic(`${all.filter((x) => s.open(x)).length} are open after ${n} slots`); assert.ok(!all.some((x) => s.open(x))); assert.equal(s.w.conserved(), 0n); });
test("HELP_PAY fees go to those they belong to once a dollar waits; a creator gets a token account from us only for five", T, async (c) => {
  const s = new Sim(7), p = await s.market("T0", 50_000), { w } = s, creator = p.l.creator.publicKey; earn(s, p, 1.5); help(s); await s.run(300); assert.equal(ran(s, "launcher:2"), 0); earn(s, p, 5.5); const all = M(s, p).rewardAccrued; await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n); assert.ok(has(s, creator)! > all / 3n); assert.equal(has(s, creator)! + has(s, w.owner.publicKey)!, all);
  earn(s, p, 1.2); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n, "he has an account now"); c.diagnostic(`${ran(s, "launcher:2")} payouts`); fine(s);
});
// A creator can hand his usual token account to another key: it is refused for good (908), and whoever leaves the buffer while the fees wait has no share of them
const ata = (s: Sim, owner: PublicKey) => getAssociatedTokenAddressSync(s.w.mint, owner, true), record = (s: Sim, p: Pool) => parseMarketRecord(s.w.get(p.l.record)!.data);
/** a token account as anybody makes it; state 2 = frozen */
const tokens = (s: Sim, at: PublicKey, owner: PublicKey, state = 1) => { const b = Buffer.alloc(165); s.w.mint.toBuffer().copy(b, 0); owner.toBuffer().copy(b, 32); b[108] = state; s.w.set(at, b, TOKEN_PROGRAM_ID); };
/** the i-th further account of the creator that the helper can make */
const further = (s: Sim, creator: PublicKey, i = 0) => PublicKey.createWithSeed(s.w.keeperKey.publicKey, `fees${i}:${creator.toBase58()}`.slice(0, 32), TOKEN_PROGRAM_ID);
const held = (s: Sim, at: PublicKey) => ({ owner: new PublicKey(s.w.get(at)!.data.subarray(32, 64)).toBase58(), amount: s.w.get(at)!.data.readBigUInt64LE(64) });
for (const [name, state] of [["belongs to somebody else", 1], ["is frozen", 2]] as const) test(`HELP_PAY_OTHER the creator's usual token account ${name}: the fees are paid all the same, into another account of his, made for five dollars and used from then on`, T, async (c) => {
  const s = new Sim(7, FOUR), { w } = s, p = await s.market("T0", 50_000), creator = p.l.creator.publicKey, other = await further(s, creator); tokens(s, ata(s, creator), state === 2 ? creator : w.owner.publicKey, state);
  earn(s, p, 1.5); help(s); await s.run(300); assert.equal(ran(s, "launcher:2"), 0, "so little does not buy him an account"); assert.equal(w.get(other), null); earn(s, p, 5.5); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n);
  assert.deepEqual(held(s, other), { owner: creator.toBase58(), amount: record(s, p).cumCreator }); assert.ok(record(s, p).cumCreator > 0n); assert.equal(held(s, ata(s, creator)).amount, 0n);
  earn(s, p, 1.2); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n, "into the same account"); assert.equal(held(s, other).amount, record(s, p).cumCreator); c.diagnostic(`${ran(s, "launcher:2")} payouts`); fine(s);
});
test("HELP_PAY_TWO two markets of one creator whose usual account is gone: one further account, both are paid into it, and nothing that is sent is refused", T, async () => {
  const s = new Sim(7), him = Keypair.generate(), p = await s.market("T0", 50_000, 5_000, undefined, him), q = await s.market("T1", 50_000, 5_000, undefined, him), creator = him.publicKey, other = await further(s, creator); tokens(s, ata(s, creator), s.w.owner.publicKey);
  earn(s, p, 6); earn(s, q, 5.5); help(s); await s.run(600, () => M(s, p).rewardAccrued === 0n && M(s, q).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued + M(s, q).rewardAccrued, 0n); assert.deepEqual(held(s, other), { owner: creator.toBase58(), amount: record(s, p).cumCreator + record(s, q).cumCreator }); fine(s);
});
test("HELP_PAY_SENT SOL that a stranger sent to the address of an account that is not there yet holds up nothing", T, async () => {
  const s = new Sim(7), { w } = s, p = await s.market("T0", 50_000), creator = p.l.creator.publicKey, split = deriveSplitPda(s.pins.launcher, p.l.record)[0], at = [ata(s, creator), ata(s, split)];
  for (const k of at) { assert.equal(w.get(k), null); w.set(k, Buffer.alloc(0), SystemProgram.programId, 1_000_000); } earn(s, p, 5.5); help(s); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n); assert.equal(held(s, ata(s, creator)).amount, record(s, p).cumCreator);
  const other = await further(s, creator); tokens(s, ata(s, creator), w.owner.publicKey); w.set(other, Buffer.alloc(0), SystemProgram.programId, 1_000_000); earn(s, p, 5.5); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n); assert.equal(held(s, other).owner, creator.toBase58()); fine(s);
});
test("HELP_PAY_CROWD twenty-six markets whose creators' usual accounts are all gone: the further accounts are more than one request holds, and every market is paid", T, async () => {
  const s = new Sim(7), { w } = s, l: Pool[] = []; for (let i = 0; i < 26; i++) { const p = await s.market(`C${i}`, 20_000); l.push(p); tokens(s, ata(s, p.l.creator.publicKey), w.owner.publicKey); } for (const p of l) earn(s, p, 5.5);
  help(s, [{}], 120); await s.run(1_500, () => l.every((p) => M(s, p).rewardAccrued === 0n)); assert.deepEqual(l.filter((p) => M(s, p).rewardAccrued > 0n).length, 0); for (const p of l) assert.equal(held(s, await further(s, p.l.creator.publicKey)).amount, record(s, p).cumCreator); fine(s);
});
test("HELP_PAY_NONE the creator has handed on every account that we can make for him: his market's fees wait, it is said, and nothing is sent", T, async () => {
  const s = new Sim(7), { w } = s, p = await s.market("T0", 50_000), creator = p.l.creator.publicKey; tokens(s, ata(s, creator), w.owner.publicKey); for (let i = 0; i < 4; i++) tokens(s, await further(s, creator, i), w.owner.publicKey);
  earn(s, p, 5.5); const all = M(s, p).rewardAccrued; help(s); await s.run(600); assert.equal(M(s, p).rewardAccrued, all); assert.equal(ran(s, "launcher:2"), 0); assert.ok(s.lines.some((x) => /FEES of .* wait: the token account of the creator/.test(x))); fine(s);
});
// 25 markets whose fees can not be paid and have more waiting than the one that can: by the accounts that the helper reads, or only by what the program says to the payout
for (const [name, how] of [["HELP_PAY_TURNS_LOOK the accounts say it", "handed on"], ["HELP_PAY_TURNS_SENT only the program says it", "refused"], ["HELP_PAY_TURNS_LOST a node takes the payout and it never lands", "lost"]] as const) test(`${name}: behind 25 markets that are not paid, each with more waiting, the next one is paid, and one of the 25 once its account serves again`, T, async (c) => {
  const s = new Sim(7), { w } = s, l: Pool[] = [], barred = new Set<string>();
  // the node answers a payout of a barred market with what a program says when it turns one down, or takes it and drops it
  const also = (m: string, a: any[]) => { if (m !== "sendTransaction") return undefined; const at = Transaction.from(a[0]).instructions.findIndex((x) => x.programId.equals(w.ids.launcher) && x.keys.some((k) => barred.has(k.pubkey.toBase58()))); if (at >= 0) { if (how === "lost") return "lost"; throw new Error(`Error processing Instruction ${at}: custom program error: 0x38c`); } return undefined; };
  for (let i = 0; i < 26; i++) { const p = await s.market(`C${i}`, 20_000), creator = p.l.creator.publicKey; l.push(p); if (i === 25 || how !== "handed on") { tokens(s, ata(s, creator), creator); if (i < 25) barred.add(p.l.market.toBase58()); } else { tokens(s, ata(s, creator), w.owner.publicKey); for (let j = 0; j < 4; j++) tokens(s, await further(s, creator, j), w.owner.publicKey); } }
  const last = l[25]!, stuck = l.slice(0, 25); for (const p of stuck) earn(s, p, 5.5); earn(s, last, 1.5); assert.ok(stuck.every((p) => M(s, p).rewardAccrued > M(s, last).rewardAccrued));
  const h = help(s, [{ also }], 120), n = await s.run(600, () => M(s, last).rewardAccrued === 0n); c.diagnostic(`paid after ${n}`); assert.equal(M(s, last).rewardAccrued, 0n); assert.ok(stuck.every((p) => M(s, p).rewardAccrued > 0n));
  // who can not be paid by what the helper reads takes no place: the one that can is paid from the first round of payouts
  if (how === "handed on") assert.equal((h.is[0] as any).payRounds, 1);
  assert.equal(s.lines.some((x) => /REFUSED pay/.test(x)), how === "refused");
  const back = stuck[13]!; barred.delete(back.l.market.toBase58()); tokens(s, ata(s, back.l.creator.publicKey), back.l.creator.publicKey); const m = await s.run(900, () => M(s, back).rewardAccrued === 0n); c.diagnostic(`one of the 25 paid after ${m}`); assert.equal(M(s, back).rewardAccrued, 0n);
});
test("HELP_PAY_TURNS_OTHER fifty-five markets wait and the first node turns every payout down: each is paid through the second", T, async (c) => {
  const s = new Sim(7), { w } = s, l: Pool[] = [];
  const also = (m: string, a: any[]) => { if (m !== "sendTransaction") return undefined; const at = Transaction.from(a[0]).instructions.findIndex((x) => x.programId.equals(w.ids.launcher)); if (at >= 0) throw new Error(`Error processing Instruction ${at}: custom program error: 0x38c`); return undefined; };
  for (let i = 0; i < 55; i++) { const p = await s.market(`C${i}`, 20_000), creator = p.l.creator.publicKey; l.push(p); tokens(s, ata(s, creator), creator); earn(s, p, 1.5); }
  s.saver([s.node({ also }), s.node()], { perMin: 120, as: Helper }); const n = await s.run(1_500, () => l.every((p) => M(s, p).rewardAccrued === 0n)); c.diagnostic(`all paid after ${n}`); assert.equal(l.filter((p) => M(s, p).rewardAccrued > 0n).length, 0);
});
test("HELP_PAY_GONE twenty-five markets whose fees waited are gone since the last look at them: another market is paid as often as it earns", T, async (c) => {
  const s = new Sim(7), { w } = s, l: Pool[] = []; for (let i = 0; i < 26; i++) l.push(await s.market(`C${i}`, 20_000)); const last = l[25]!, gone = l.slice(0, 25); for (const p of gone) earn(s, p, 1.5); tokens(s, ata(s, last.l.creator.publicKey), last.l.creator.publicKey); const seat = earn(s, last, 1.5);
  // (their creators have no token account yet and less than five dollars wait: they are not paid)
  const h = help(s, [{}], 120), paid = () => ran(s, "launcher:2"); await s.run(600, () => paid() === 1 && (h.is[0] as any).payRounds > 1); assert.equal(paid(), 1); assert.ok(gone.every((p) => M(s, p).rewardAccrued > 0n));
  for (const p of gone) { tokens(s, ata(s, p.l.creator.publicKey), p.l.creator.publicKey); w.set(p.l.market, Buffer.alloc(0), SystemProgram.programId, 0); } assert.equal(w.get(gone[0]!.l.market), null);
  const took: number[] = []; for (let k = 0; k < 4; k++) { for (let i = 0; M(s, last).rewardAccrued < 1_500_000n; i++) { assert.ok(i < 400); assert.ok(w.fill(seat, (i + k) % 2 === 1, 500n * U).ok); } took.push(await s.run(600, () => M(s, last).rewardAccrued === 0n)); assert.equal(M(s, last).rewardAccrued, 0n, `time ${k}`); } c.diagnostic(`paid after ${took.join(", ")} slots`);
});
test("HELP_FOUR the next Launcher: a config that gives a part of the fees to the pool", T, async (c) => {
  const s = new Sim(8, FOUR), { w } = s, p = await s.market("T0", 50_000); assert.equal(parseMarketRecord(w.get(p.l.record)!.data).liquidityBps, 4_800n); earn(s, p, 5.5); const all = M(s, p).rewardAccrued, had = w.P(p.lp).capital; help(s); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n); const got = w.P(p.lp).capital - had; c.diagnostic(`${got} of ${all} to the pool`); assert.ok(got * 10_000n >= all * 4_800n); fine(s);
});
test("HELP_DUTIES the controller sees that the buffer grew; a record that says more than its seat has is cut", T, async (c) => {
  const s = new Sim(8), p = await s.market("T0", 50_000), { w } = s, him = s.sit(p, 500, true, 9_000); s.sit(p, 500, true, 9_000); help(s); await s.run(300); const n = ran(s, "risk_controller:2"); w.buffer(p.l.market, 700n * U); await s.run(300); c.diagnostic(`${n} cranks before, ${ran(s, "risk_controller:2")} after`); assert.equal(ran(s, "risk_controller:2"), n + 1); assert.equal(parseRiskCfg(w.get(p.cfg)!.data).bufferSeen, M(s, p).buffer);
  const at = deriveTakerRec(w.ids.risk_controller, p.cfg, him.pfl)[0], mag = () => parseTakerRec(w.get(at)!.data).mag, rec = w.get(at)!, data = Buffer.from(rec.data); assert.ok(mag() > 0n); assert.ok(w.fill(him, false, 500n * U, true).ok); w.set(at, data, rec.owner, rec.lamports); w.set(him.pfl, Buffer.alloc(0), Keypair.generate().publicKey, 0); await s.run(300, () => mag() === 0n); assert.equal(mag(), 0n); assert.equal(ran(s, "risk_controller:6"), 1); assert.equal(w.landed.filter((x) => !x.ok).length, 0);
});
test("HELP_GAIN somebody's gain waits for the losses of others: these are booked", T, async (c) => {
  const s = new Sim(9), p = await s.market("T0", 50_000), { w } = s, win = s.sit(p, 2_000, true, 9_000), lose = Array.from({ length: 5 }, () => s.sit(p, 700, false, 40_000)); help(s); s.saver([s.node()]); s.price(p, 1.2); await s.run(500, () => M(s, p).markPrice >= (U * 119n) / 100n); await s.run(150);
  const r = w.send([ord.fresh(p.keys, win.pfl)]); assert.ok(r.ok, `${r.code}`); const l = w.P(win).legs[0]; c.diagnostic(`${s.lines.filter((x) => /SENT refresh/.test(x)).length} refreshes; his gain in the market: ${l.posPnl}`); assert.ok(w.P(win).capital + w.P(win).totalLockedMm > 2_100n * U, `${w.P(win).capital + w.P(win).totalLockedMm}`); void lose; fine(s);
});
test("HELP_END a market that winds down: places are cleared, it is resolved, gains and fees are paid", T, async (c) => {
  const s = new Sim(10), p = await s.market("T0", 50_000), { w } = s, all = Array.from({ length: 6 }, (_, i) => s.sit(p, 500, i % 2 === 0, 9_000)), had = all.map((x) => s.money(x)); const k = s.saver([s.node()]); s.price(p, 1.1); await s.run(300, () => M(s, p).markPrice >= (U * 109n) / 100n); s.kill(k); (p.l.feed as PushFeed).live = false;
  for (let i = 0; i < 100 && M(s, p).statusName === "Active"; i++) { w.pass(60_000); w.send([core.startWindDown(w.ids.percolator, { market: p.l.market })]); } assert.equal(M(s, p).statusName, "WindDown"); help(s); await s.run(900, () => M(s, p).statusName === "Resolved" && [...all, p.lp].every((x) => !w.P(x).legs.length)); assert.equal(M(s, p).statusName, "Resolved");
  assert.equal([...all, p.lp].filter((x) => w.P(x).legs.length).length, 0); c.diagnostic(all.map((x, i) => (Number(w.P(x).capital) / 1e6 - had[i]).toFixed(2)).join(" ")); assert.ok(Number(w.P(all[0]).capital) / 1e6 > had[0] + 30); fine(s);
});
test("HELP_CLEAR a side whose contracts were all wiped out: nobody can open there until its units are gone", T, async (c) => {
  const s = new Sim(11), p = await s.market("T0", 50_000), { w } = s; s.sit(p, 2_000, true, 2_400); s.saver([s.node()]); help(s); (p.l.feed as PushFeed).live = false; for (let i = 0; i < 40 && !ran(s, "percolator:12") && !ran(s, "risk_controller:22"); i++) { s.price(p, 0.5); w.send([crankOf(w, p.l)]); await s.run(20); }
  await s.run(200); const m = M(s, p); c.diagnostic(`contracts ${m.oiLong}/${m.oiShort}, units ${m.rawBasisLong}/${m.rawBasisShort}, ${ran(s, "percolator:13")} op 13`); assert.ok(!((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n))); assert.ok(w.fill(w.sit(p, 500n * U), true, 100n * U).ok || m.markPrice !== p.l.feed.price); assert.equal(w.conserved(), 0n);
});
test("HELP_BAD nodes that refuse, hang and leave things out: it does its work, only later", T, async (c) => {
  const s = new Sim(12), p = await s.market("T0", 50_000), { w } = s, l = w.launchUser(w.pushFeed("T1", U)); earn(s, p, 6); help(s, [{ hangs: 0.3, nulls: 0.2 }, { perSec: 2 }]); const n = await s.run(1_500, () => M(s, p).rewardAccrued === 0n && w.M(l.market).markPrice > 0n); c.diagnostic(`${n} slots`); assert.equal(M(s, p).rewardAccrued, 0n); assert.ok(w.M(l.market).markPrice > 0n); assert.equal(s.w.conserved(), 0n);
});
test("OUTSIDER_KEY_LINE thirteen markets of strangers lose their price: the line about a key that runs low is still said", T, async (c) => {
  const s = new Sim(23), key = Keypair.generate().publicKey, l: Pool[] = []; for (let i = 0; i < 13; i++) { const p = await s.market(`T${i}`, 20_000); s.sit(p, 200, true, 9_000); l.push(p); }
  for (const p of l) (p.l.feed as PushFeed).live = false; /* (the simulator has no balances: the key has a fifth of a SOL) */ const o = new Outsider({ nodes: new Nodes([Object.assign(s.node(), { getBalance: async () => 200_000_000 })], s.clock), pins: s.pins, keys: [key], log: () => undefined }); void o.run(new AbortController().signal);
  await s.run(400); o.verdict(); /* (the time of what stands is counted from one look at the verdict to the next) */ await s.run(300); const said = o.verdict().reasons; c.diagnostic(`${said.length} lines: ${said.slice(0, 3).join(" / ")}`); assert.ok(said.some((x) => /no price that its relay takes/.test(x)), "the scene: the markets are told"); assert.ok(said.some((x) => x.includes(key.toBase58()) && /SOL left/.test(x)), said.join(" / "));
});
