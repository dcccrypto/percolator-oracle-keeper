/** The kit that anybody can run (kit/kit.ts) on the real programs, whole: saver, helper, the question before each send and the purse, through one node that takes two requests a second and refuses the rest with 429 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Keypair, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { ALL, askClose } from "../../rewrite/vendor/companions/orders.js";
import { EMPTY, keep } from "../../kit/kit.js";
import { prime } from "./machine.js";
import { Sim, Watch, seeded, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 }, HERE = "here", SOL = 1_000_000_000;
interface Kit { said: string[]; stop: AbortController; ended: () => string | null | undefined; key: Keypair; asked: Record<string, number>; left: () => number }
/** a kit on `s`: what it says, whether it ended, what its node was asked */
function kit(s: Sim, o: { sol?: number; key?: Keypair; habit?: Habit; chain?: () => string; seed?: number; /** it refuses everything now */ off?: () => boolean; dry?: boolean; page?: (html: string) => void; /** ms that the question which chain takes now */ takes?: () => number } = {}): Kit {
  const { w } = s, key = o.key ?? Keypair.generate(), said: string[] = [], stop = new AbortController(), asked: Record<string, number> = {}, n = s.node({ perSec: 2, ...o.habit, also: (m) => { asked[m] = (asked[m] ?? 0) + 1; return undefined; } }) as any; let why: string | null | undefined;
  if (!w.get(key.publicKey)) w.set(key.publicKey, Buffer.alloc(0), SystemProgram.programId, Math.round((o.sol ?? 1) * SOL)); const left = () => w.get(key.publicKey)?.lamports ?? 0;
  // (the two questions that no other worker asks go through the same door, so they count for its limit too)
  const conn = Object.assign(n, { getGenesisHash: () => n.getSlot().then(async () => { const ms = o.takes?.(); if (ms) await s.clock.sleep(ms); return (o.chain ?? (() => HERE))(); }), getBalanceAndContext: () => n.getSlot().then((slot: number) => ({ context: { slot }, value: left() })) }) as Connection;
  for (const m of ["getSlot", "getMultipleAccountsInfoAndContext", "getProgramAccounts", "getLatestBlockhash", "sendRawTransaction"]) { const f = n[m]; n[m] = (...a: any[]) => (o.off?.() ? s.clock.sleep(50).then(() => { throw new Error("429 Too Many Requests"); }) : f(...a)).catch((e: Error) => { if (/429/.test(e.message)) asked.refused = (asked.refused ?? 0) + 1; throw e; }); }
  void keep({ conn, key, chain: { genesis: HERE, pins: s.pins }, clock: s.clock, say: (l) => { said.push(l); if (process.env.VERBOSE) console.log(w.slot, l); }, stop, dice: seeded(o.seed ?? s.seed * 7 + 1), dry: o.dry, page: o.page }).then((x) => { why = x; }); return { said, stop, ended: () => why, key, asked, left };
}
const wish = (s: Sim, x: Seat) => s.w.must([askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ALL })], [x.kp]);
/** a pool just before its stop, with `n` winners against it, and a calm pool with an owner who will ask */
async function stage(s: Sim, n = 4): Promise<{ p: Pool; seats: Seat[]; calm: Pool; owner: Seat; see: Watch }> { const p = await s.market("T0", 20_000), seats = Array.from({ length: n }, () => s.sit(p, 12_000 / n, true, 9_000)), calm = await s.market("T1", 50_000), owner = s.sit(calm, 500, true, 9_000); prime(s, p, 0.19); return { p, seats, calm, owner, see: new Watch(s, p, seats) }; }
const mine = (s: Sim, k: Kit) => s.w.landed.filter((x) => s.w.signed.get(x.sig)?.tx.feePayer?.equals(k.key.publicKey));

/** one world where a pool gets into trouble and an owner of another market asks in the same minute, and the same without the trouble. `more` adds to both. 999 = his wish ran out */
async function wishes(seed: number, slot: number, more?: (s: Sim) => Promise<void>): Promise<{ filled: number; calm: number; longest: number; rate: number; cost: number }> {
  const s = new Sim(seed); s.slotMs = [slot, slot]; const { p, owner, see } = await stage(s, 3 + Math.floor(s.dice() * 5)); await more?.(s); const k = kit(s), t0 = s.t; await s.run(80 + Math.floor(s.dice() * 60)); s.price(p, 1.12); const at = Math.floor(s.dice() * 80); await s.run(at); wish(s, owner); const n = await s.run(151, () => !s.open(owner)), filled = s.open(owner) ? 999 : n; await s.run(120);
  const longest = see.over.length ? see.longest : -1, rate = Math.round((Object.entries(k.asked).reduce((n, [m, x]) => n + (m === "refused" ? 0 : x), 0) * 60_000) / (s.t - t0)), cost = 1 - k.left() / SOL; assert.equal(s.w.conserved(), 0n); assert.equal(k.asked.refused ?? 0, 0, "the node refused something"); assert.equal(k.ended(), undefined); k.stop.abort(); await s.run(5);
  // (the same owner in a world where no pool is in trouble)
  const q = new Sim(seed); q.slotMs = [slot, slot]; const x = await stage(q, 3); await more?.(q); const j = kit(q); await q.run(120); wish(q, x.owner); const m = await q.run(151, () => !q.open(x.owner)), calm = q.open(x.owner) ? 999 : m; j.stop.abort(); await q.run(5);
  return { filled, calm, longest, rate, cost };
}
async function trials(c: { diagnostic: (l: string) => void }, seeds: number, slot: number, more?: (s: Sim) => Promise<void>) {
  const longest: number[] = [], filled: number[] = [], calm: number[] = [], rate: number[] = [], cost: number[] = [], from = Number(process.env.FROM ?? 0);
  for (let seed = from + 1; seed <= from + Number(process.env.SEEDS ?? seeds); seed++) { const x = await wishes(seed, slot, more); longest.push(x.longest); filled.push(x.filled); calm.push(x.calm); rate.push(x.rate); cost.push(x.cost); }
  c.diagnostic(`past its stop at most ${longest} slots, wish in the same minute filled after ${filled}, in a calm minute after ${calm}, requests a minute ${rate}, cost ${cost.map((x) => x.toFixed(6))}`);
  c.diagnostic(`filled: ${filled.filter((x) => x <= 150).length} of ${filled.length} in the minute of the trouble, ${calm.filter((x) => x <= 150).length} of ${calm.length} in a calm one; past its stop at most ${Math.max(...longest)}`);
  return { longest, filled, calm, rate };
}
test("KIT_120 two requests a second: a pool past its stop is closed, and a close that an owner asks for is filled before his wish ends, in a calm minute and in that of a pool's trouble", T, async (c) => {
  const { longest, filled, calm, rate } = await trials(c, 12, 240);
  // (the kit before this one asked half as often and filled 2 of these 12 in the minute of the trouble, and let a pool wait for up to 104 slots)
  if (process.env.SEEDS) return; for (const x of longest) assert.ok(x <= 75, `${longest}`); for (const x of [...filled, ...calm]) assert.ok(x <= 150, `filled after ${filled}, in a calm minute ${calm}`); for (const x of rate) assert.ok(x <= 120, `${rate}`);
});
/** eleven more markets with nine seats each, about as many as devnet had on 1 January; every `MOVE` slots the price of the next of them moves by half a percent */
async function crowd(s: Sim): Promise<void> {
  const more: Pool[] = [], high = new Set<Pool>(); for (let i = 2; i < 13; i++) { const q = await s.market(`T${i}`, 20_000); for (let j = 0; j < 9; j++) s.sit(q, 100, j % 2 === 0, 9_000); more.push(q); }
  let n = 0; const every = Number(process.env.MOVE ?? 15); s.each.push((slot) => { if (slot % every) return; const q = more[n++ % more.length]; s.price(q, high.delete(q) ? 1 : (high.add(q), 1.005)); });
}
test("KIT_13 thirteen markets with a hundred seats, and a price that moves every 15 slots: at least half of the closes that owners ask for are still filled in time", { ...T, timeout: 1_500_000 }, async (c) => {
  const { longest, filled, calm, rate } = await trials(c, 4, 240, crowd); const in_time = (l: number[]) => l.filter((x) => x <= 150).length;
  // (24 of these seeds: 22 filled in the minute of the trouble, 24 in a calm one)
  if (process.env.SEEDS) return; for (const x of longest) assert.ok(x <= 75, `${longest}`); assert.ok(in_time(filled) >= 2 && in_time(calm) >= 3, `filled after ${filled}, in a calm minute ${calm}`); for (const x of rate) assert.ok(x <= 120, `${rate}`);
});
for (const [name, shared] of [["one purse", true], ["a purse each", false]] as const) test(`KIT_TWO_${shared ? "SAME" : "OWN"} two copies at once, ${name}: each thing is done once, and the second copy costs fees and nothing else`, T, async (c) => {
  const s = new Sim(3); s.slotMs = [240, 240]; const { p, seats, owner, see } = await stage(s), a = kit(s), b = kit(s, { seed: 77, ...(shared ? { key: a.key } : {}) }); await s.run(100); s.price(p, 1.12); await s.run(20); wish(s, owner); await s.run(151, () => !s.open(owner)); assert.ok(!s.open(owner)); await s.run(200);
  const good = s.w.landed.filter((x) => x.ok), fills = good.filter((x) => x.ops.includes("risk_controller:16")).length, closed = [...seats, owner].filter((x) => !s.open(x)).length, paid = (shared ? [a] : [a, b]).map((k) => 1 - k.left() / SOL);
  c.diagnostic(`past its stop at most ${see.longest} slots; ${closed} positions closed by ${fills} fills; ${mine(s, a).length}${shared ? "" : ` and ${mine(s, b).length}`} transactions landed, ${s.w.landed.length - good.length} failed; paid ${paid.map((x) => x.toFixed(6))} SOL`);
  assert.ok(see.longest <= 75); assert.equal(fills, closed); assert.equal(s.w.conserved(), 0n); for (const k of [a, b]) assert.equal(k.ended(), undefined); assert.ok(paid.reduce((x, y) => x + y, 0) < 0.006);
});
test("KIT_DRY watching, with a pool past its stop: not one transaction, not one simulation, no money needed; it says what it would have done", T, async (c) => {
  // (another keeper moves the prices: without one no pool ever gets past its stop)
  const s = new Sim(3); s.slotMs = [240, 240]; const { p } = await stage(s); let page = ""; const other = kit(s, { seed: 5 }), k = kit(s, { dry: true, sol: 0, page: (h) => { page = h; } }); await s.run(100); s.price(p, 1.12); await s.run(400); k.stop.abort(); other.stop.abort(); await s.run(5);
  const last = k.said.at(-1)!; c.diagnostic(last); assert.equal(k.asked.sendTransaction, undefined); assert.equal(k.asked.simulateTransaction, undefined); assert.equal(mine(s, k).length, 0); assert.ok(mine(s, other).length > 0); assert.equal(k.left(), 0); assert.equal(k.asked.getBalanceAndContext, undefined); assert.match(last, /Watches [12] markets .* would have sent .*for prices.*for pools past their stop.* watching only/); assert.match(page, /What it would have sent/); assert.ok(!page.includes("explorer.solana.com/tx/"));
});
test("KIT_PAGE a keeper that works: the page names what it sent with the signatures of its own transactions, and what that cost", T, async (c) => {
  const s = new Sim(3); s.slotMs = [240, 240]; const { p, owner } = await stage(s); let page = ""; const k = kit(s, { page: (h) => { page = h; } }); await s.run(100); s.price(p, 1.12); await s.run(20); wish(s, owner); await s.run(151, () => !s.open(owner)); await s.run(100);
  const sigs = [...page.matchAll(/explorer\.solana\.com\/tx\/([1-9A-HJ-NP-Za-km-z]+)\?/g)].map((x) => x[1]), own = new Set(mine(s, k).map((x) => x.sig)); c.diagnostic(`${sigs.length} on the page, ${own.size} landed`); assert.ok(sigs.length >= 4); assert.ok(sigs.some((x) => own.has(x)), "none of them is one that landed"); assert.match(page, /Sent for pools past their stop/); assert.ok(page.includes(k.key.publicKey.toBase58())); k.stop.abort(); await s.run(5);
});
test("KIT_CHAIN the node changes to another chain while it runs: not one transaction goes to it after that, and the kit ends and says why", T, async (c) => {
  const s = new Sim(4), { p } = await stage(s); let there = HERE, after = 0; const k = kit(s, { chain: () => there }); await s.run(120); s.price(p, 1.12); await s.run(300, () => (k.asked.sendTransaction ?? 0) > 1); const before = k.asked.sendTransaction!; there = "elsewhere"; after = await s.run(200, () => k.ended() !== undefined); await s.run(200);
  c.diagnostic(`${before} sent before, ${k.asked.sendTransaction! - before} after, ended after ${after} slots: ${k.ended()}`); assert.ok(before > 1); assert.equal(k.asked.sendTransaction, before); assert.match(k.ended()!, /not on devnet/);
});
test("KIT_EMPTY it spends what is in its purse, stops there, and asks nothing more; a purse that somebody else empties ends it within two minutes", T, async (c) => {
  const s = new Sim(5), { p } = await stage(s), k = kit(s, { sol: (EMPTY + 20_000) / SOL }); let up = false; s.each.push((slot) => { if (slot % 40 === 0) s.price(p, (up = !up) ? 1.03 : 1); }); await s.run(3_000, () => k.ended() !== undefined); const n = k.asked.getMultipleAccounts, left = k.left(); await s.run(300); c.diagnostic(`${mine(s, k).length} transactions, ${left} lamports left: ${k.ended()}`);
  assert.match(k.ended()!, /^The purse is empty/); assert.ok(k.ended()!.includes(k.key.publicKey.toBase58())); assert.ok(mine(s, k).length >= 4); assert.ok(left < EMPTY && left > 890_880); assert.equal(k.asked.getMultipleAccounts, n);
  const b = kit(s, { seed: 9 }); await s.run(60); s.w.set(b.key.publicKey, Buffer.alloc(0), SystemProgram.programId, 0); const slots = await s.run(700, () => b.ended() !== undefined), t = slots * 0.3; assert.match(b.ended()!, /^The purse is empty/); assert.ok(t < 120, `${t} s`);
});
test("KIT_LATE the node takes 5 s to say which chain it is on: no transaction leaves after its sender has given up, and sending goes on when the node is quick again", T, async (c) => {
  const s = new Sim(4); s.slotMs = [240, 240]; const { p } = await stage(s); let ms = 0; const k = kit(s, { takes: () => ms }); await s.run(120); s.price(p, 1.12); await s.run(300, () => (k.asked.sendTransaction ?? 0) > 1); ms = 5_000; await s.run(40); const before = k.asked.sendTransaction!; let up = false; s.each.push((slot) => { if (slot % 30 === 0) s.price(p, (up = !up) ? 1.14 : 1.12); }); await s.run(300); const during = k.asked.sendTransaction! - before; ms = 0; await s.run(200); c.diagnostic(`${before} sent before, ${during} while the node was slow, ${k.asked.sendTransaction! - before - during} after`);
  assert.ok(before > 1); assert.equal(during, 0); assert.ok(k.asked.sendTransaction! > before); assert.equal(k.ended(), undefined);
});
test("KIT_429 the node refuses everything for 40 s: no storm of questions, and it goes on by itself (the kit before this one asked itself to death here)", T, async (c) => {
  const s = new Sim(6); s.slotMs = [240, 240]; const { p, seats, see } = await stage(s); let off = false; const k = kit(s, { off: () => off }); await s.run(100); off = true; s.price(p, 1.12); const n = k.asked.refused ?? 0; await s.run(167); const storm = k.asked.refused! - n; off = false; const slots = await s.run(300, () => seats.every((x) => !s.open(x)) || s.w.landed.some((x) => x.ok && x.ops.includes("risk_controller:16")));
  c.diagnostic(`${storm} questions in the 40 s; the first winner closed ${slots} slots after them (the price itself rises 10 % a minute at most), past its stop at most ${see.longest}`); assert.ok(storm <= 80, `${storm}`); /* (no faster than its own two a second) */ assert.ok(slots < 300, `${slots}`); assert.ok(see.longest <= 75, `${see.longest}`); assert.equal(k.ended(), undefined);
});
test("KIT_BYTES a transaction with the blockhash of one chain does nothing on another: what a node gets that changes between its answer and the transaction", T, () => {
  const { LiteSVM } = createRequire(import.meta.url)("litesvm"), here = new LiteSVM(), there = new LiteSVM(), key = Keypair.generate(), me = key.publicKey.toBase58(), to = Keypair.generate().publicKey, had = BigInt(SOL); for (const x of [here, there]) x.airdrop(me, had); there.expireBlockhash(); assert.notEqual(here.latestBlockhash(), there.latestBlockhash());
  const tx = new Transaction({ feePayer: key.publicKey, recentBlockhash: here.latestBlockhash() }).add(SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: to, lamports: 1_000_000 })); tx.sign(key); const bytes = { messageBytes: new Uint8Array(tx.serializeMessage()), signatures: { [me]: new Uint8Array(tx.signature!) } };
  there.sendTransaction(bytes); assert.equal(there.getBalance(me), had); here.sendTransaction(bytes); assert.equal(here.getBalance(to.toBase58()), 1_000_000n);
});
