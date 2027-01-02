/** risk seat, council helper-0101-r1: own scenes, written before reading ended.test.ts, CLAIMS.md and LIMITS-AND-CASES.md. Local simulation only */
import assert from "node:assert/strict";
import bs58 from "bs58";
import { SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { LAST, test } from "../../rewrite/e2e/world.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { isOpen, mkt } from "../../rewrite/core.js";
import { unsettledPnl } from "../../rewrite/vendor/core2/index.js";
import { Helper } from "../helper.js";
import { endOf } from "../ended.js";
import { Purse, REAL } from "../purse.js";
import { Sim, U, Watch, crankOf, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 900_000 }, DAY = 86_400_000, SEED = (d: number) => Number(process.env.SEED ?? d);
async function locked(s: Sim, name: string, money: number, buffer = 5_000): Promise<Pool> {
  const { w } = s, f = w.pushFeed(name, U), l = w.launchUser(f), who = l.creator.publicKey; w.set(who, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000);
  for (let i = 0; i < 40 && w.M(l.market).markPrice === 0n; i++) { await s.run(5); w.send([crankOf(w, l)]); }
  w.buffer(l.market, BigInt(buffer) * U); return w.pool(l, BigInt(money) * U, { riskAuth: who, lpAuth: who });
}
const says = (s: Sim, p: Pool) => { s.w.must([new TransactionInstruction({ programId: s.w.ids.risk_controller, data: Buffer.from([24]), keys: [{ pubkey: p.cfg, isSigner: false, isWritable: true }, { pubkey: p.l.creator.publicKey, isSigner: true, isWritable: false }] })], [p.l.creator]); assert.ok(endOf(s.w.get(p.cfg)!.data)); };
const later = async (s: Sim, days: number, post = true) => { s.w.ms += days * DAY; await s.run(1); if (post) for (const f of s.w.feeds) if (f.live) s.w.post(f, f.price); };
const left = (s: Sim, l: readonly Seat[]) => l.filter((x) => s.open(x)).length, mark = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).markPrice) / 1e6, buf = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).buffer) / 1e6;
const both = (s: Sim, as: typeof Helper, o: { saver?: number; helper?: number; perSec?: number } = {}) => { const h: Habit = o.perSec ? { perSec: o.perSec } : {}, n = s.node(h), payer = s.w.keeperKey; return { saver: s.saver([n], { perMin: o.saver ?? 120, payer }), helper: s.saver([n], { perMin: o.helper ?? 120, payer, as }) }; };
const c2 = (x: number) => x.toFixed(2);
class Off extends Helper {} Object.assign(Off.prototype, { closeNext: () => false, last: async () => undefined });
const WHO: [string, typeof Helper][] = [["off", Off], ["on", Helper], ["base", Base as unknown as typeof Helper]];
const eq = (s: Sim, p: Pool, x: Seat) => { const m = s.w.M(p.l.market); return s.money(x) + s.w.P(x.pfl).legs.filter((l) => isOpen(l) && mkt(l) === m.key).reduce((n, l) => n + Number(unsettledPnl(m, l)) / 1e6, 0); };
const climb = async (s: Sim, l: readonly Pool[], to: number) => { for (let i = 0; i < 1_200 && l.some((p) => mark(s, p) < to * 0.999); i++) { for (const p of l) s.price(p, Math.min(to, mark(s, p) * 1.03)); await s.run(5); for (const p of l) s.w.send([crankOf(s.w, p.l)]); } };
/** everything that the market holds: what nobody may lose or make */
const all = (s: Sim, p: Pool, l: readonly Seat[]) => { const m: any = s.w.M(p.l.market), own = [p.lp, ...l].reduce((n, x) => { const y = s.w.P(x.pfl); return n + y.capital + y.totalLockedMm; }, 0n); return Number(own + m.buffer + m.rewardAccrued + m.realizedPool) / 1e6; };
const fees = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).rewardAccrued) / 1e6;

import { deriveDexVault, refreshPortfolio } from "../../rewrite/vendor/core2/index.js";
import { readPortfolio } from "../../rewrite/core.js";
// RK_LEAVE layout perMin path helpers loses: ten small winners want out one after the other (slots 30, 60 .. 300 after the jump); how long from wanting out until Core would pay all of the gain
import { Helper as Base } from "../helper-base.js"; const STEP = Number(process.env.STEP ?? 30), START = Number(process.env.START ?? STEP), HIM = Number(process.env.HIM ?? 25);
type Path = "once" | "twice" | "fall";
for (const layout of ["even", "whales", "rich"]) for (const perMin of [60, 120]) for (const path of ["once", "twice", "fall"] as Path[]) for (const two of [1, 2]) for (const loses of [0, 1]) for (const [n, as] of WHO) test(`RK_LEAVE ${layout} ${perMin} ${path} ${two} ${loses} ${n}`, T, async (c) => {
  const s = new Sim(SEED(1), LAST); s.slotMs = [240, 240]; const p = await locked(s, "W0", 200_000), win = path !== "fall", N = Number(process.env.SEATS ?? 300);
  const l: Seat[] = layout === "even" ? Array.from({ length: N }, (_, i) => s.sit(p, 30 + 10 * (i % 7), i % 2 === 0, 9_000)) : layout === "whales" ? [...Array.from({ length: 8 }, () => s.sit(p, 1_200, win, 9_000)), ...Array.from({ length: N - 8 }, () => s.sit(p, 32, !win, 9_000))] : [...Array.from({ length: N / 2 }, () => s.sit(p, 60, win, 9_000)), ...Array.from({ length: N / 2 }, (_, i) => s.sit(p, 20 + (i % 3) * 5, !win, 9_000))];
  const him = Array.from({ length: 10 }, () => s.sit(p, HIM, win, 9_000)), everyone = [...l, ...him]; says(s, p); await later(s, 7.99);
  const mk = () => { const node: any = s.node(), send = node.sendRawTransaction; if (loses) node.sendRawTransaction = (raw: Buffer, o: unknown) => { const tx = Transaction.from(raw); return tx.instructions.some((i) => i.programId.equals(s.w.ids.risk_controller) && i.data[0] === 22) ? Promise.resolve(bs58.encode(tx.signature!)) : send(raw, o); }; return node; };
  s.saver([mk()], { perMin: 120, payer: s.w.keeperKey }); const hs = [s.saver([mk()], { perMin, payer: s.w.keeperKey, as })]; if (two === 2) { await s.run(Number(process.env.APART ?? 17)); hs.push(s.saver([mk()], { perMin, as })); }
  await s.run(200); const a0 = all(s, p, everyone), f0 = fees(s, p), b0 = buf(s, p), w0 = s.money(p.lp); await later(s, 0.02, false); const goal = path === "fall" ? 0.8 : 1.2; s.price(p, goal); const t0 = s.w.slot;
  const wants = him.map((_, i) => START + STEP * i), out = him.map(() => -1), by = him.map(() => "?"), paid = him.map(() => -1), g0 = him.map(() => 0), short: number[] = []; const vault = () => Number(s.w.get(deriveDexVault(s.w.ids.percolator, s.w.dex.publicKey)[0])!.data.readBigUInt64LE(64)) / 1e6, v0 = vault(); let offV = 0; let off = 0, low = Infinity, closed = -1, went = 0, lastF = s.w.M(p.l.market).rewardAccrued;
  s.each.push((x) => { const t = x - t0; if (path === "twice" && t === 110) s.price(p, 1.44); const m: any = s.w.M(p.l.market); if (m.rewardAccrued < lastF) went += Number(lastF - m.rewardAccrued) / 1e6; lastF = m.rewardAccrued; low = Math.min(low, Number(m.buffer) / 1e6 - b0); if (t % 5 === 0) { offV = Math.max(offV, Math.abs(all(s, p, everyone) - a0 + v0 - vault())); off = Math.max(off, Math.abs(all(s, p, everyone) + went - a0)); short.push(Number(m.totalPosPnl - m.realizedPool) / 1e6); } if (closed < 0 && !left(s, l)) closed = t;
    him.forEach((h, i) => { if (out[i]! < 0) { if (!s.open(h)) { out[i] = t; by[i] = "us"; } else if (t >= wants[i]! && s.w.fill(h, !win, 100_000_000_000n, true).ok && !s.open(h)) { out[i] = t; by[i] = "own"; } if (out[i]! >= 0) g0[i] = Number(s.w.P(h.pfl).legs.reduce((a, y) => a + y.posPnl, 0n)) / 1e6; }
      if (out[i]! >= 0 && paid[i]! < 0) { const y = s.w.would([refreshPortfolio(s.w.ids.percolator, { dex: s.w.dex.publicKey, portfolio: h.pfl, markets: [p.l.market] })])?.get(h.pfl.toBase58()); const g = (y ? readPortfolio(h.pfl, y) : s.w.P(h.pfl)).legs.reduce((a, z) => a + z.posPnl, 0n); if (g === 0n) paid[i] = t; } }); });
  await s.run(1_500, () => s.w.slot - t0 > START + STEP * 9 + 20 && paid.every((x) => x >= 0)); const wait = him.map((_, i) => (paid[i]! < 0 ? 999 : Math.max(0, paid[i]! - wants[i]!))), d = him.map((_, i) => (paid[i]! < 0 ? 999 : paid[i]! - out[i]!));
  c.diagnostic(`LEAVE ${layout} ${perMin} ${path} helpers ${two} lost ${loses} ${n} seed ${s.seed}: from wanting out to payable ${wait} max ${Math.max(...wait)}; from out to payable ${d} max ${Math.max(...d)}; out ${out.map((x, i) => x + by[i]![0]!)}; gains ${g0.map((x) => x.toFixed(1))}; short ${Math.max(...short).toFixed(0)}; ${left(s, l)}/${l.length} open all at ${closed}; buffer ${c2(buf(s, p) - b0)} low ${c2(low)}, paid out ${c2(went)}, total off ${off.toFixed(6)}, against the vault ${offV.toFixed(6)}, pool ${c2(s.money(p.lp) - w0)} fees ${c2(fees(s, p) - f0)}; ${hs.map((h) => JSON.stringify(h.sends))}`);
});
