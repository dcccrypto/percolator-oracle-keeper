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

for (const [what, seed, perMin, step, most] of [["the winners are the larger ones", Number(process.env.SEED ?? 38), Number(process.env.PM ?? 120), 13, 9999]] as const) for (const ref of [0, 1]) test(`LEAVE_REFUSED ${ref} ten leave an ended pool one after the other while three hundred others are closed, ${what}, ${perMin} requests a minute: the gain of each can be paid within ${most} slots`, T, async (c) => {
  const s = new Sim(seed, LAST); s.slotMs = [240, 240]; const q0 = await locked(s, "T0", 20_000); crowd(s, q0, 4, () => 50); says(s, q0); let on = false, no = 0; const p = await locked(s, "W0", 200_000), l = /eight/.test(what) ? Array.from({ length: 300 }, (_, i) => s.sit(p, i < 8 ? 1_200 : 32, i < 8, 9_000)) : Array.from({ length: 300 }, (_, i) => s.sit(p, i < 150 ? 60 : 20 + (i % 3) * 5, i < 150, 9_000)), him = Array.from({ length: 10 }, () => s.sit(p, 25, true, 9_000)); says(s, p); await later(s, 7.99);
  const node = s.node({ also: (m: string, a: any) => { if (on && m === "getMultipleAccounts" && a[0].some((k: PublicKey) => k.equals(q0.l.market))) { no++; throw Object.assign(new Error("Invalid param: excluded"), { code: -32602 }); } return undefined; } } as any); s.saver([s.node()], { perMin: 120, payer: s.w.keeperKey }); s.saver([node], { perMin, payer: s.w.keeperKey, as: Helper }); await s.run(200); await later(s, 0.02, false); s.price(p, 1.2); on = ref === 1; const t0 = s.w.slot, out = him.map(() => -1), paid = him.map(() => -1), gain = him.map(() => 0), pnl = (x: Seat, d?: Buffer) => Number((d ? readPortfolio(x.pfl, d) : s.w.P(x.pfl)).legs.reduce((a, y) => a + y.posPnl, 0n)) / 1e6; let all = -1;
  s.each.push((x) => { const t = x - t0; if (all < 0 && !left(s, l)) all = t; him.forEach((h, i) => { if (out[i]! < 0 && (!s.open(h) || (t >= 225 + step * i && s.w.fill(h, false, 100_000_000_000n, true).ok && !s.open(h)))) { out[i] = t; gain[i] = pnl(h); } if (out[i]! >= 0 && paid[i]! < 0 && pnl(h, s.w.would([refreshPortfolio(s.w.ids.percolator, { dex: s.w.dex.publicKey, portfolio: h.pfl, markets: [p.l.market] })])?.get(h.pfl.toBase58())) === 0) paid[i] = t; }); });
  await s.run(2_500, () => all >= 0 && paid.every((x) => x >= 0)); const wait = paid.map((x, i) => (x < 0 ? Infinity : x - out[i]!)); c.diagnostic(`LEAVE refused ${ref} ${perMin} seed ${seed}: longest ${Math.max(...wait)} mean ${(wait.reduce((a, b) => a + b, 0) / wait.length).toFixed(1)}; refused ${no}; gains of $${gain.map((x) => x.toFixed(1))} payable after ${wait} slots, all closed after ${all}, ${s.lines.filter((x) => /SENT book /.test(x)).length} bookings`); assert.ok(gain.some((x) => x > 1), "the scene is not what it says"); assert.equal(left(s, l), 0); assert.ok(Math.max(...wait) <= most, `${wait}`);
});
