/** The fees of a market that has ended under a config that keeps the stakers' part for them (payend.ts), on the real programs: they are paid, and nothing that is sent is refused */
import assert from "node:assert/strict";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool } from "../../rewrite/e2e/seatworld.js";
import { KEEPS, U, core, test } from "../../rewrite/e2e/world.js";
import { deriveSplitPda } from "../../rewrite/vendor/companions/launcher.js";
import { deriveDexVault } from "../../rewrite/vendor/core2/index.js";
import { HelperAtEnd } from "../payend.js";
import { Sim, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 }, PAID = "launcher:2";
const M = (s: Sim, p: Pool) => s.w.M(p.l.market), tokens = (s: Sim, at: PublicKey) => s.w.get(at)?.data.readBigUInt64LE(64) ?? null, usual = (s: Sim, owner: PublicKey) => getAssociatedTokenAddressSync(s.w.mint, owner, true);
const record = (s: Sim, p: Pool) => { const d = s.w.get(p.l.record)!.data; return { kept: d.readBigUInt64LE(224), at: new PublicKey(d.subarray(232, 264)) }; }, split = (s: Sim, p: Pool) => deriveSplitPda(s.w.ids.launcher, p.l.record)[0];
const sent = (s: Sim) => s.w.landed.filter((x) => x.ops.includes(PAID)), refused = (s: Sim) => s.w.landed.filter((x) => !x.ok);
const help = (s: Sim, habits: Habit[] = [{}]) => s.saver(habits.map((h) => s.node(h)), { perMin: 60, as: HelperAtEnd });
/** writes at a place in an account */
const poke = (s: Sim, k: PublicKey, f: (d: Buffer) => void) => { const a = s.w.get(k)!; f(a.data); s.w.set(k, a.data, a.owner, a.lamports); };
/** people hold shares of the market's buffer pool: then a part of its fees is theirs */
const staked = (s: Sim, p: Pool, shares = 1_000_000n) => poke(s, M(s, p).bufferAuth!, (d) => d.writeBigUInt64LE(shares, 16));
/** two sides trade until so many dollars of fees wait, and close again */
const earn = (s: Sim, p: Pool, usd: number) => { const a = s.sit(p, 500, true, 9_000); for (let i = 0; M(s, p).rewardAccrued < BigInt(usd) * U || i % 2; i++) { assert.ok(i < 400); const r = s.w.fill(a, i % 2 === 1, 400n * U); assert.ok(r.ok, `${r.code}`); } };
/** the price stops, the market winds down, its places are cleared and it is resolved: by a helper, whose payouts wait meanwhile because there is less than a dollar */
async function ended(s: Sim, p: Pool): Promise<void> {
  (p.l.feed as PushFeed).live = false; for (let i = 0; i < 200 && M(s, p).statusName === "Active"; i++) { s.w.pass(60_000); s.w.send([core.startWindDown(s.w.ids.percolator, { market: p.l.market })]); } assert.equal(M(s, p).statusName, "WindDown");
  const waits = M(s, p).rewardAccrued; poke(s, p.l.market, (d) => d.writeBigUInt64LE(0n, REWARD)); const k = help(s); await s.run(900, () => M(s, p).statusName === "Resolved"); assert.equal(M(s, p).statusName, "Resolved"); s.kill(k); await s.run(20); assert.equal(sent(s).length, 0); poke(s, p.l.market, (d) => d.writeBigUInt64LE(M(s, p).rewardAccrued + waits, REWARD));
}
const REWARD = core.MktOff.rewardAccrued;
async function scene(seed: number): Promise<{ s: Sim; p: Pool }> { const s = new Sim(seed, KEEPS), p = await s.market("T0", 50_000); assert.ok(M(s, p).rentTo.equals(SYSVAR_CLOCK_PUBKEY), "the scene: a market that cannot be closed"); staked(s, p); earn(s, p, 6); await ended(s, p); return { s, p }; }

test("PAYEND_FIRST a market that has ended: its fees are paid once, the stakers' part is kept for them in the usual account of the market's fee address", T, async (c) => {
  const { s, p } = await scene(31), all = M(s, p).rewardAccrued, mine = usual(s, split(s, p)), vault = tokens(s, deriveDexVault(s.w.ids.percolator, s.w.dex.publicKey)[0])!; help(s); await s.run(300, () => M(s, p).rewardAccrued === 0n);
  assert.deepEqual(refused(s), []); assert.equal(M(s, p).rewardAccrued, 0n); const r = record(s, p); c.diagnostic(`${r.kept} of ${all} kept`); assert.equal(r.kept, (all * 1_200n) / 10_000n); assert.ok(r.at.equals(mine)); assert.equal(tokens(s, mine), r.kept); assert.ok(vault > 0n); assert.equal(sent(s).length, 1);
});
test("PAYEND_OTHER somebody else paid first and named another account of the fee address: the next payout goes there, and the usual account is not made", T, async () => {
  const { s, p } = await scene(32), at = Keypair.generate().publicKey, b = Buffer.alloc(165); s.w.mint.toBuffer().copy(b, 0); split(s, p).toBuffer().copy(b, 32); b.writeBigUInt64LE(5n * U, 64); b[108] = 1; s.w.set(at, b, TOKEN_PROGRAM_ID); poke(s, p.l.record, (d) => { d.writeBigUInt64LE(5n * U, 224); at.toBuffer().copy(d, 232); });
  const all = M(s, p).rewardAccrued; help(s); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.deepEqual(refused(s), []); assert.equal(M(s, p).rewardAccrued, 0n); const r = record(s, p); assert.ok(r.at.equals(at)); assert.equal(r.kept, 5n * U + (all * 1_200n) / 10_000n); assert.equal(tokens(s, at), r.kept); assert.equal(tokens(s, usual(s, split(s, p))), null);
});
test("PAYEND_RUNNING a market of the same config that runs is paid as before: into its buffer, nothing is kept", T, async () => {
  const s = new Sim(33, KEEPS), p = await s.market("T0", 50_000); staked(s, p); earn(s, p, 6); const had = M(s, p).buffer, all = M(s, p).rewardAccrued; help(s); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.deepEqual(refused(s), []); assert.equal(M(s, p).rewardAccrued, 0n); assert.ok(M(s, p).buffer - had >= (all * 1_200n) / 10_000n); assert.equal(record(s, p).kept, 0n);
});
test("PAYEND_UNREAD a node that leaves things out, one that refuses: the fees of the ended market are paid later, and nothing that is sent is refused", T, async (c) => {
  const { s, p } = await scene(34); help(s, [{ hangs: 0.2, nulls: 0.2, fails: 0.2 }]); const n = await s.run(2_500, () => M(s, p).rewardAccrued === 0n); c.diagnostic(`${n} slots`); assert.equal(M(s, p).rewardAccrued, 0n); assert.deepEqual(refused(s), []); assert.ok(record(s, p).kept > 0n);
});
