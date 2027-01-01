/** Pools whose creator's lock has ended (docs/creator-lock.md of percolator-lean): the saver closes every seat that is left, then the creator takes the pool's money. On the programs of the first update (today) and with the controller of the second (next). */
import { Saver } from "../saver.js";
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


/** the same saver without the queue rule */ class NoVain extends Saver { protected override wants(l: any) { const o = super.wants(l); for (const j of o) delete (j as any).after; return o; } }
/** never learns which program is live */ class Blind extends Saver { constructor(o: any) { super(o); (this as any).learnRule = async () => { (this as any).rule ??= true; }; } }
for (const loses of [0.5, 0.8]) for (const cls of ["head", "novain"]) test(`CONV_LOSS ${loses} ${cls}`, T, async (c) => {
  const s = new Sim(31, LAST); const p = await locked(s, "T0", 200_000), l = crowd(s, p, 200, (i) => 20 + (i % 7)); says(s, p); await s.run(60); await later(s, 8.02); s.price(p, 1);
  const k = s.saver([s.node({ loses })], { perMin: 120, ...(cls === "novain" ? { as: NoVain } : {}) } as any), at: number[] = []; let n = 0; for (; n < 4000 && left(s, l); n += 50) { await s.run(50); at.push(left(s, l)); } c.diagnostic(`LOSS ${loses} ${cls}: ${left(s, l)} open after ${n}; each 50 slots ${at.join(" ")}; ${JSON.stringify(k.sends)}`);
});
for (const [v, program] of BOTH) test(`CONV_BLIND ${v}`, T, async (c) => {
  const s = new Sim(63, program), ps: Pool[] = []; for (let i = 0; i < 10; i++) ps.push(await locked(s, `T${i}`, 100_000)); const q = await locked(s, "V", 20_000), thin = Array.from({ length: 5 }, () => s.sit(q, 300, true, 2_300)), l = ps.flatMap((p) => crowd(s, p, 24, (i) => 200 + i * 20)); for (const p of ps) says(s, p); await s.run(60); await later(s, 8.02, false);
  let i = 0; const far = (x: number) => { if (x % 3 === 0) { i++; for (const p of ps) s.price(p, (Number(s.w.M(p.l.market).markPrice) / 1e6) * (i % 2 ? 1.03 : 0.97)); } }; far(0); await s.run(12); s.each.push(far); s.price(q, 1); const a = s.saver([s.node()], { perMin: 120, as: Blind } as any), w = new Watch(s, q, thin); await s.run(150); const open = left(s, l); s.price(q, 0.6); const n = await s.run(2_000, () => !left(s, thin));
  c.diagnostic(`BLIND ${v}: rule ${(a.is[0] as any).rule} ruled ${(a.is[0] as any).ruled}; ${open} of ${l.length} open, the five closed after ${n} slots, mark stood ${w.stands}, ${JSON.stringify(a.sends)}, end sent ${s.lines.filter((x) => /SENT end/.test(x)).length}`);
});
/** the head, but op 23 of the last day keeps its rising fee and its place */ class TwoSure extends Saver { protected override wants(l: any) { const o = super.wants(l); for (const j of o as any[]) if (j.kind === "two") { j.sure = true; delete j.vain; delete j.every; delete j.clock; } return o; } }
/** the head without `ended` and `last`: a pool like any other */ class Off extends Saver { protected override wants(l: any) { for (const { pool } of (this as any).pools.values()) { pool.ended = false; pool.last = false; } return super.wants(l); } }
for (const [n, cls] of [["head", Saver], ["twosure", TwoSure], ["off", Off]] as [string, typeof Saver][]) for (const floor of [0, 5_000, 20_000]) test(`CONV_FLOOR ${n} ${floor}$`, T, async (c) => {
  const s = new Sim(41, LAST), { w } = s, p = await locked(s, "T0", 2_000), mk = () => Number(w.M(p.l.market).markPrice) / 1e6, m0 = mk(), l = Array.from({ length: 8 }, (_, i) => s.sit(p, 95, i % 2 === 0, i % 2 ? 80_000 : 20_000));
  says(s, p); const go = async (x: number) => { for (let k = 0; k < 4000 && Math.abs(mk() / (m0 * x) - 1) > 0.003; k++) { s.price(p, m0 * x); await s.run(4); w.send([crankOf(w, p.l)]); } }; await go(6.2); await later(s, 8.02); await go(6.2);
  const side = () => { const m = w.M(p.l.market); return [m.oiLong, m.oiShort].map((x) => (Number(x) / 1e6) * mk()); }, a0 = side(), money = s.money(p.lp as any); let cut = -1; const t0 = w.slot, fall = (x: number) => { if (x % 3 === 0) s.price(p, mk() * 0.97); if (cut < 0 && Math.max(...side()) <= s.money(p.lp as any) * 1.006) cut = x - t0; }; fall(t0); s.floor = floor; s.each.push(fall);
  const k = s.saver([s.node()], { as: cls }); const at: string[] = []; for (const q of [30, 120, 400]) { await s.run(q - (w.slot - t0)); at.push(`${q}:${Math.max(...side()).toFixed(0)}/${s.money(p.lp as any).toFixed(0)} open ${left(s, l)} mark ${mk().toFixed(2)}`); }
  c.diagnostic(`FLOOR ${n} ${floor}: sides ${a0.map((x) => x.toFixed(0))} of ${money.toFixed(0)}; under the pool's money after ${cut}; ${at.join(" | ")}; buffer ${(Number(w.M(p.l.market).buffer) / 1e6).toFixed(0)}; ${JSON.stringify(k.sends)}`);
});
/** ten ended pools; the saver starts at the moment of the other pool's fall */
for (const [n, cls] of [["known", Saver], ["blind", Blind], ["off", Off]] as [string, typeof Saver][]) test(`CONV_START ${n}`, T, async (c) => {
  const s = new Sim(75), ps: Pool[] = []; for (let i = 0; i < 10; i++) ps.push(await locked(s, `T${i}`, 100_000)); const q = await locked(s, "V", 20_000), thin = Array.from({ length: 5 }, () => s.sit(q, 300, true, 2_300)), l = ps.flatMap((p) => crowd(s, p, 24, (i) => 200 + i * 20)); for (const p of ps) says(s, p); await s.run(60); await later(s, 8.02, false);
  let i = 0; const far = (x: number) => { if (x % 3 === 0) { i++; for (const p of ps) s.price(p, (Number(s.w.M(p.l.market).markPrice) / 1e6) * (i % 2 ? 1.03 : 0.97)); } }; far(0); await s.run(12); s.each.push(far); s.price(q, 0.6); const a = s.saver([s.node()], { perMin: 120, as: cls }), w = new Watch(s, q, thin); const n2 = await s.run(2_000, () => !left(s, thin));
  c.diagnostic(`START ${n}: rule ${(a.is[0] as any).rule}; ${left(s, l)} of ${l.length} open, the five closed after ${n2} slots, mark stood ${w.stands}, under ${w.under}, they have ${thin.reduce((x, y) => x + s.money(y), 0).toFixed(2)}, pool ${s.money(q.lp as any).toFixed(2)}, ${JSON.stringify(a.sends)}`);
});
