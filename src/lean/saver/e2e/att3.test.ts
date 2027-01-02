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

import { Helper as Base } from "../helper_base.js";
import { Helper as R2 } from "../helper-r2.js";
// ATT3_OWNERS: the node showed the market of ONE ended pool, and from then on refuses every request with that account in it (bad), answers it with -32603 (inner), shows it as not there (null), or is healthy (fine).
// 40 owners of another market ask at random moments. base = base's helper, r2 = helper of 81ed264a, head. `seats`: seats of the ended pool
const ARMS: [string, any][] = [["base", Base], ["r2", R2], ["head", Helper]];
const gate = (s: Sim, key: () => string, how: string) => { let on = false, hit = 0, small = 0; const node = s.node({ also: (m: string, a: any) => { if (!on || m !== "getMultipleAccounts" || !a[0].some((k: PublicKey) => k.toBase58() === key())) return undefined; hit++; if (a[0].some((k: PublicKey) => k.equals(s.w.launcherCfg.publicKey))) small++; if (how === "bad") throw Object.assign(new Error("Invalid param: excluded"), { code: -32602 }); if (how === "inner") throw Object.assign(new Error("Internal error"), { code: -32603 }); return undefined; } } as any); if (how === "null") { const get = (node as any).getMultipleAccountsInfoAndContext; (node as any).getMultipleAccountsInfoAndContext = async (keys: PublicKey[], o: any) => { const r = await get(keys, o); return on ? { ...r, value: r.value.map((x: any, i: number) => (keys[i]!.toBase58() === key() ? null : x)) } : r; }; } return { node, start: () => { on = true; }, hits: () => `${hit} (with the launcher's config ${small})` }; };
for (const how of ["bad", "inner", "null", "fine"]) for (const perMin of [60, 120]) for (const [n, as] of ARMS) test(`ATT3_OWNERS ${how} ${perMin} ${n}`, T, async (c) => {
  const seed = Number(process.env.SEED ?? 1), s = new Sim(seed, LAST); let z = seed * 7919; const rnd = () => (z = (z * 1103515245 + 12345) % 2147483648) / 2147483648; s.slotMs = [240, 240]; const p = await locked(s, "T0", 50_000), q = await locked(s, "Q", 50_000), own = Array.from({ length: 40 }, (_, i) => s.sit(q, 150, i % 2 === 0, 9_000)), l = Array.from({ length: 8 }, (_, i) => s.sit(p, 50, i % 2 === 0, 5_000)); says(s, p); await later(s, 7.99);
  const g = gate(s, () => p.l.market.toBase58(), how); s.saver([g.node], { perMin: 120, payer: s.w.keeperKey }); const h = (s.saver([g.node], { perMin, payer: s.w.keeperKey, as }) as any).is[0], round = h.round.bind(h), long: number[] = []; h.round = async () => { const t = s.t, wait = await round(); long.push(s.t - t + wait); return wait; }; await s.run(200); await later(s, 0.02); await s.run(12); g.start(); await s.run(20); long.length = 0;
  const when: number[] = []; let y0 = 1; for (let i = 0; i < 40; i++) { when.push(Math.floor(y0)); y0 += 30 + 75 * rnd(); } const at = own.map(() => -1), from = s.w.slot; s.each.push((x) => own.forEach((y, j) => { if (x - from === when[j]) s.w.must([askClose(q.keys, { seat: y.seat, signer: y.kp.publicKey, qty: ALL })], [y.kp]); if (x - from > when[j]! && at[j]! < 0 && !s.open(y)) at[j] = x - from - when[j]!; })); await s.run(when.at(-1)! + 200);
  const ok = at.filter((x) => x >= 0), mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length; c.diagnostic(`OWNERS ${how} ${perMin} ${n} seed ${seed}: ${ok.length}/40 filled mean ${mean(ok).toFixed(2)} most ${Math.max(...ok)}; round ${(mean(long) / 1000).toFixed(2)} s; refused requests ${g.hits()}; ended open ${left(s, l)}/8; log of it ${s.lines.filter((x) => / #1 /.test(x) && /LOOK failed|EXTRA/.test(x)).length}`);
});
// ATT3_NEW: new markets are launched at random moments; when does each get its first price?
for (const how of ["bad", "inner", "fine"]) for (const perMin of [60, 120]) for (const [n, as] of ARMS) test(`ATT3_NEW ${how} ${perMin} ${n}`, T, async (c) => {
  const seed = Number(process.env.SEED ?? 1), s = new Sim(seed, LAST); let z = seed * 7919; const rnd = () => (z = (z * 1103515245 + 12345) % 2147483648) / 2147483648; s.slotMs = [240, 240]; const p = await locked(s, "T0", 50_000), l = Array.from({ length: 8 }, (_, i) => s.sit(p, 50, i % 2 === 0, 5_000)); says(s, p); await later(s, 7.99);
  const g = gate(s, () => p.l.market.toBase58(), how); s.saver([g.node], { perMin: 120, payer: s.w.keeperKey }); s.saver([g.node], { perMin, payer: s.w.keeperKey, as }); await s.run(200); await later(s, 0.02); await s.run(12); g.start(); await s.run(20);
  const got: number[] = []; for (let i = 0; i < 12; i++) { await s.run(90 + Math.floor(90 * rnd())); const f = s.w.pushFeed(`N${i}`, U), x = s.w.launchUser(f), t = s.w.slot; await s.run(400, () => s.w.M(x.market).markPrice > 0n); got.push(s.w.M(x.market).markPrice > 0n ? s.w.slot - t : -1); }
  const ok = got.filter((x) => x >= 0); c.diagnostic(`NEW ${how} ${perMin} ${n} seed ${seed}: ${ok.length}/12 priced mean ${(ok.reduce((a, b) => a + b, 0) / ok.length).toFixed(1)} most ${Math.max(...ok)}; refused ${g.hits()}; ended open ${left(s, l)}/8`);
});
