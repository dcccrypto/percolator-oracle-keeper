import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { LAST, test } from "../../rewrite/e2e/world.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { deriveDexVault, refreshPortfolio } from "../../rewrite/vendor/core2/index.js";
import { deriveRcPda, lockEnded, lockOf, lpWithdraw, notice } from "../../rewrite/vendor/companions/risk.js";
import { closeUnder } from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Nodes } from "../nodes.js";
import { Saver } from "../saver.js";
import { Outsider } from "../outsider.js";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { setHalt } from "../../rewrite/vendor/companions/feedrelay.js";
import { setPause } from "../../rewrite/vendor/companions/pushfeed.js";
import { Sim, U, Watch, crankOf, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 900_000 }, DAY = 86_400_000;
/** the controller of the first update, and that of the second. From a day after the end on they differ */ const BOTH: [string, Record<string, string> | undefined][] = [["today", undefined], ["next", LAST]];
/** a market whose creator holds every key of its pool, as the site makes it */
async function locked(s: Sim, name: string, money: number, buffer = 5_000): Promise<Pool> {
  const { w } = s, f = w.pushFeed(name, U), l = w.launchUser(f), who = l.creator.publicKey; w.set(who, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000);
  for (let i = 0; i < 40 && w.M(l.market).markPrice === 0n; i++) { await s.run(5); w.send([crankOf(w, l)]); }
  w.buffer(l.market, BigInt(buffer) * U); const p = w.pool(l, BigInt(money) * U, { riskAuth: who, lpAuth: who }); assert.deepEqual(lockOf(w.get(p.cfg)!.data), { end: null }, "born locked"); return p;
}
const says = (s: Sim, p: Pool) => s.w.must([notice(s.w.ids.risk_controller, { cfg: p.cfg, creator: p.l.creator.publicKey })], [p.l.creator]);
/** time goes by without slots, as if nobody had looked; the servers agree again at once */
const later = async (s: Sim, days: number, post = true) => { s.w.ms += days * DAY; await s.run(1); if (post) for (const f of s.w.feeds) if (f.live) s.w.post(f, f.price); };
/** where the program data of the controller stand */ const pdOf = (s: Sim) => PublicKey.findProgramAddressSync([s.w.ids.risk_controller.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];
const ended = (s: Sim, p: Pool) => lockEnded(s.w.get(p.cfg)!.data, s.w.unix), left = (s: Sim, l: readonly Seat[]) => l.filter((x) => s.open(x)).length;
/** the creator takes everything; gives back the refusal, or what is left */
function takes(s: Sim, p: Pool): number | string | null {
  const { w } = s, P = w.ids, to = Keypair.generate().publicKey, b = Buffer.alloc(165), lp = w.P(p.lp); w.mint.toBuffer().copy(b, 0); p.l.creator.publicKey.toBuffer().copy(b, 32); b[108] = 1; w.set(to, b, TOKEN_PROGRAM_ID);
  const r = w.send([...(lp.legs.length ? [refreshPortfolio(P.percolator, { dex: w.dex.publicKey, portfolio: p.lp.pfl, markets: [p.l.market] })] : []), lpWithdraw(P.risk_controller, { cfg: p.cfg, percolator: P.percolator, dex: w.dex.publicKey, lpPortfolio: p.lp.pfl, rcPda: deriveRcPda(P.risk_controller, p.cfg)[0], lpAuth: p.l.creator.publicKey, destTok: to, mint: w.mint, vault: deriveDexVault(P.percolator, w.dex.publicKey)[0], tokenProgram: TOKEN_PROGRAM_ID, market: p.l.market, amount: lp.capital })], [p.l.creator]);
  return r.ok ? "paid" : (r.code as any);
}
/** longs and shorts of many sizes, more of the first */
const crowd = (s: Sim, p: Pool, n: number, usd = (i: number) => 20 + 37 * i) => Array.from({ length: n }, (_, i) => s.sit(p, usd(i), i % 3 !== 2, 5_000));
/** the saver to which every pool is one like any other: what it sends is what the saver of before sent */ class Off extends Saver { protected override wants(l: (id: string) => number) { for (const x of this.pools.values()) { delete (x.pool as any).last; delete (x.pool as any).lastFor; } return super.wants(l); } }

for (const seed of [83, 84, 85, 86]) for (const floor of [20_000]) for (const cls of ["head", "off"]) test(`PACE_READS ${seed} ${floor} ${cls}`, T, async (c) => {
  const s = new Sim(seed, LAST), ps: Pool[] = []; for (let i = 0; i < 10; i++) ps.push(await locked(s, `T${i}`, 100_000)); const q = await locked(s, "V", 100_000), thin = Array.from({ length: 100 }, () => s.sit(q, 60, true, 2_300)), l = ps.flatMap((p) => crowd(s, p, 24, (i) => 200 + i * 20)); for (const p of ps) says(s, p); await s.run(60); await later(s, 8.02, false);
  s.floor = floor; s.saver([s.node()], { perMin: 120, as: cls === "off" ? Off : undefined }); if (floor) await s.run(120); else await s.run(2); s.price(q, 0.6); const w = new Watch(s, q, thin), n = await s.run(3_000, () => !left(s, thin)), half = left(s, l); const more = cls === "off" || floor ? -1 : await s.run(3_000, () => !left(s, l)); c.diagnostic(`PACE READS seed ${seed} floor ${floor} ${cls}: ${n} slots, stood ${w.stands}, under ${w.under}; ten's ${half}/240 open then, none ${more} later`);
});
for (const perMin of [60, 120]) for (const seed of [63, 75, 76]) for (const cls of ["head", "off"]) test(`PACE_TEN ${perMin} ${seed} ${cls}`, T, async (c) => {
  const s = new Sim(seed, LAST), ps: Pool[] = []; for (let i = 0; i < 10; i++) ps.push(await locked(s, `T${i}`, 100_000)); const q = await locked(s, "V", 20_000), thin = Array.from({ length: 5 }, () => s.sit(q, 300, true, 2_300)), l = ps.flatMap((p) => crowd(s, p, 24, (i) => 200 + i * 20)); for (const p of ps) says(s, p); await s.run(60); await later(s, 8.02, false); let i = 0; const far = (x: number) => { if (x % 3 === 0) { i++; for (const p of ps) s.price(p, (Number(s.w.M(p.l.market).markPrice) / 1e6) * (i % 2 ? 1.03 : 0.97)); } }; far(0); await s.run(12); s.each.push(far); s.price(q, 0.6); s.saver([s.node()], { perMin, as: cls === "off" ? Off : undefined }); const w = new Watch(s, q, thin), n = await s.run(2_000, () => !left(s, thin)), half = left(s, l), more = cls === "off" ? -1 : await s.run(3_000, () => !left(s, l)); c.diagnostic(`PACE TEN seed ${seed} ${perMin}/min ${cls}: ${n} slots, stood ${w.stands}, under ${w.under}; ten's ${half}/240 open then, none ${more} later`);
});
test("PACE_THREE", T, async (c) => { const s = new Sim(11, LAST), p = await locked(s, "T0", 500_000), l = crowd(s, p, 300, (i) => 20 + (i % 40)); says(s, p); await s.run(60); await later(s, 8.02); s.saver([s.node()], { perMin: 120 }); const n = await s.run(6_000, () => !left(s, l)); c.diagnostic(`PACE THREE: 300 seats closed after ${n} slots`); });
