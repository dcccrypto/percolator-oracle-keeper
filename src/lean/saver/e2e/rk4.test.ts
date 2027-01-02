/** risk seat, council helper-0101-r3 (new scenes at the end); head of the file from r1: own scenes, written before reading ended.test.ts, CLAIMS.md and LIMITS-AND-CASES.md. Local simulation only */
import assert from "node:assert/strict";
import bs58 from "bs58";
import { Keypair, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { LAST, test } from "../../rewrite/e2e/world.js";
import { core } from "../../rewrite/e2e/world.js";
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
const WHO: [string, typeof Helper][] = [["off", Off], ["on", Helper], ["base", Base as unknown as typeof Helper], ["r3", R3 as unknown as typeof Helper]];
const eq = (s: Sim, p: Pool, x: Seat) => { const m = s.w.M(p.l.market); return s.money(x) + s.w.P(x.pfl).legs.filter((l) => isOpen(l) && mkt(l) === m.key).reduce((n, l) => n + Number(unsettledPnl(m, l)) / 1e6, 0); };
const climb = async (s: Sim, l: readonly Pool[], to: number) => { for (let i = 0; i < 1_200 && l.some((p) => mark(s, p) < to * 0.999); i++) { for (const p of l) s.price(p, Math.min(to, mark(s, p) * 1.03)); await s.run(5); for (const p of l) s.w.send([crankOf(s.w, p.l)]); } };
/** everything that the market holds: what nobody may lose or make */
const all = (s: Sim, p: Pool, l: readonly Seat[]) => { const m: any = s.w.M(p.l.market), own = [p.lp, ...l].reduce((n, x) => { const y = s.w.P(x.pfl); return n + y.capital + y.totalLockedMm; }, 0n); return Number(own + m.buffer + m.rewardAccrued + m.realizedPool) / 1e6; };
const fees = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).rewardAccrued) / 1e6;

import { ALL, SEAT_SIZE, askClose, openSeat, prepareSeatIxs } from "../../rewrite/vendor/companions/orders.js";
import { deriveDexVault, refreshPortfolio } from "../../rewrite/vendor/core2/index.js";
import { readPortfolio } from "../../rewrite/core.js";
import { Helper as Base } from "../helper-base.js";
import { shortOf } from "../../rewrite/plan.js";
import { Helper as R3 } from "../helper-r3.js";
// RK3 name perMin floor who: who leaves, all at once or in a row, on layouts that the pack does not have. wait = slots from wanting out until Core would pay all of the gain
type Lay = { /** leavers: usd of each */ him: number[]; /** seats that stay: usd, +long -short */ seats: number[]; /** slots after the jump */ at: (i: number) => number; path: [number, number][]; pools?: number; loses?: number };
const rep = (n: number, x: number) => Array<number>(n).fill(x), A = Number(process.env.START ?? 90), up: [number, number][] = [[0, 1.2]];
const LAYS: Record<string, Lay> = {
  mob: { him: rep(40, 200), seats: rep(260, -32), at: () => A, path: up },
  mobrow: { him: rep(40, 200), seats: rep(260, -32), at: (i) => A + 4 * i, path: up },
  big: { him: [6_000], seats: [...rep(20, 50), ...rep(279, -22)], at: () => A, path: up },
  tiny: { him: rep(100, 30), seats: rep(200, -15), at: () => A, path: up },
  tinyrow: { him: rep(100, 30), seats: rep(200, -15), at: (i) => A + 2 * i, path: up },
  pool: { him: rep(100, 30), seats: rep(190, -6), at: () => A, path: up },
  few: { him: rep(4, 500), seats: [...rep(140, 40), ...rep(156, -25)], at: (i) => A + 30 * i, path: up },
  turn: { him: rep(8, 400), seats: [...rep(146, 30), ...rep(146, -25)], at: () => A, path: [[0, 1.2], [A + 5, 1.0]] },
  two: { him: rep(20, 200), seats: [...rep(130, -32)], at: () => A, path: up, pools: 2 },
  mob400: { him: rep(40, 200), seats: rep(360, -23), at: () => A, path: up },
  row400: { him: rep(100, 30), seats: rep(300, -10), at: (i) => A + 2 * i, path: up },
  two400: { him: rep(20, 200), seats: rep(180, -23), at: () => A, path: up, pools: 2 },
  lost: { him: rep(4, 500), seats: [...rep(140, 40), ...rep(156, -25)], at: (i) => A + 30 * i, path: up, loses: 0.25 },
};
for (const [name, L] of Object.entries(LAYS)) for (const perMin of [60, 120]) for (const floor of [0, 20_000, 300_000]) for (const [n, as] of WHO) test(`RK4 ${name} ${perMin} ${floor} ${n}`, T, async (c) => {
  const s = new Sim(SEED(1), LAST); s.slotMs = [240, 240]; const ps: Pool[] = []; for (let i = 0; i < (L.pools ?? 1); i++) ps.push(await locked(s, `W${i}`, 200_000));
  const him = ps.flatMap((p) => L.him.map((x, i) => ({ h: s.sit(p, x, true, 9_000), p, want: L.at(i) }))), l = ps.map((p) => L.seats.map((x) => s.sit(p, Math.abs(x), x > 0, 9_000))), ev = ps.map((p, i) => [...l[i]!, ...him.filter((x) => x.p === p).map((x) => x.h)]); for (const p of ps) says(s, p); await later(s, 7.99);
  const mk = () => { const node: any = s.node(), send = node.sendRawTransaction; if (L.loses) node.sendRawTransaction = (raw: Buffer, o: unknown) => s.dice() < L.loses! ? Promise.resolve(bs58.encode(Transaction.from(raw).signature!)) : send(raw, o); return node; };
  const nd = mk(); s.saver([nd], { perMin: 120, payer: s.w.keeperKey }); const h = s.saver([nd], { perMin, payer: s.w.keeperKey, as }); if (process.env.HELPERS === "2") { const k2 = Keypair.generate(); s.w.set(k2.publicKey, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000); s.saver([mk()], { perMin, payer: k2, as }); } await s.run(200); const SPIKE = Number(process.env.SPIKE ?? 0); if (!SPIKE) s.floor = floor;
  const vault = () => Number(s.w.get(deriveDexVault(s.w.ids.percolator, s.w.dex.publicKey)[0])!.data.readBigUInt64LE(64)) / 1e6, b0 = ps.map((p) => buf(s, p)), w0 = ps.map((p) => s.money(p.lp)), sum = () => ps.reduce((a, p, i) => a + all(s, p, ev[i]!), 0), a0 = sum(), v0 = vault();
  await later(s, 0.02, false); const t0 = s.w.slot, out = him.map(() => -1), paid = him.map(() => -1), by = him.map(() => "?"); const track: string[] = []; let low = 0, off = 0, closed = -1, short = 0, short2 = 0;
  const askedAt = new Map<number, number>();
  const known: string[] = []; s.each.push((x) => { const q = x - t0; if (process.env.TRACE && q % 10 === 0 && q >= A - 10 && q < A + 400) known.push(`${q}:${him.filter(({ h: z }) => ((s.savers[1]!.is as any).is?.[0] ?? s.savers[1]!.is as any).marks.get(z.pfl.toBase58())?.state === 1).length}/${him.filter(({ h: z }, i) => askedAt.has(i) && s.open(z)).length}`); });
  const step = (t: number) => { for (const [at, x] of L.path) if (t === at) for (const p of ps) s.price(p, x); }; step(0);
  s.each.push((x) => { const t = x - t0; if (t) step(t); if (SPIKE && t === SPIKE) s.floor = floor; ps.forEach((p, i) => { low = Math.min(low, buf(s, p) - b0[i]!); const m: any = s.w.M(p.l.market); short = Math.max(short, Number(m.totalPosPnl - m.realizedPool) / 1e6); }); if (t % 20 === 0) track.push(`${t}:` + ps.map((p, i) => { const m: any = s.w.M(p.l.market); return `${(Number(m.totalPosPnl - m.realizedPool) / 1e6).toFixed(0)}(${left(s, l[i]!)})`; }).join("/")); if (t % 5 === 0) off = Math.max(off, Math.abs(sum() - a0 - vault() + v0)); if (closed < 0 && !l.some((y) => left(s, y))) closed = t;
    him.forEach(({ h: z, p, want }, i) => { if (out[i]! < 0) { if (!s.open(z)) { out[i] = t; by[i] = "u"; } else if (process.env.ASK) { if (t >= want && !askedAt.has(i)) { askedAt.set(i, t); s.w.must([askClose(p.keys, { seat: z.seat, signer: z.kp.publicKey, qty: ALL })], [z.kp]); } } else if (t >= want && s.w.fill(z, false, 100_000_000_000n, true).ok && !s.open(z)) { out[i] = t; by[i] = "o"; } } });
    him.forEach(({ h: z, p }, i) => { if (out[i]! < 0 || paid[i]! >= 0) return; const m: any = s.w.M(p.l.market); if (shortOf(m) === 0n || s.w.P(z.pfl).legs.every((k) => k.posPnl === 0n)) paid[i] = t; }); });
  await s.run(1_500, () => paid.every((x) => x >= 0) && him.every(({ want }) => s.w.slot - t0 > want)); const wait = him.map(({ want }, i) => (paid[i]! < 0 ? 9_999 : by[i] === "o" ? paid[i]! - want : Math.max(0, paid[i]! - Math.max(want, out[i]!)))), own = by.filter((x) => x === "o").length, so = [...wait].sort((a, b) => a - b), end = s.w.slot - t0;
  if (n === "on" || n === "r3") await s.run(Number(process.env.LATE ?? 900), () => closed >= 0);
  if (process.env.TRACE && process.env.ASK) c.diagnostic(`ASKKNOWN ${known.join(" ")} OUT ${[...out].sort((x, y) => x - y)}`);
  if (process.env.TRACE) { c.diagnostic(`TRACK ${n} ${track.join(" ")} paid ${[...new Set(paid)]}`); for (const x of s.lines.filter((y) => Number(y.split(" ")[0]) >= t0 && / #1 /.test(y))) c.diagnostic(`TLINE ${Number(x.split(" ")[0]) - t0} ${x.slice(0, 170)}`); }
  c.diagnostic(`RKFOUR ${name} ${perMin} floor ${floor}${SPIKE ? ` from slot ${SPIKE} on` : ""} ${n} seed ${s.seed} start ${A}: wait max ${so.at(-1)} p90 ${so[Math.floor(so.length * 0.9)]} middle ${so[so.length >> 1]}; left himself ${own}/${him.length}, at ${Math.min(...out)}..${Math.max(...out)}, all payable at ${Math.max(...paid)} (${end}); short at most ${short.toFixed(0)}; closed at ${closed}; buffer low ${c2(low)}, off against vault ${off.toFixed(6)}, pool ${ps.map((p, i) => c2(s.money(p.lp) - w0[i]!))}; booked ${s.lines.filter((x) => /SENT book/.test(x)).length}; ${JSON.stringify(h.sends)}; paid ${s.savers[0]!.paid().sol.toFixed(6)} and ${(s.savers[2]?.paid().sol ?? 0).toFixed(6)}, ${s.savers.length - 1} helpers${process.env.ASK ? `; ASKED ${askedAt.size}, closed after the question ${(() => { const v = [...askedAt].map(([i, a]) => out[i]! - a); return `mean ${(v.reduce((x, y) => x + y, 0) / Math.max(1, v.length)).toFixed(1)} most ${Math.max(0, ...v)}`; })()}, from the question to payable most ${Math.max(0, ...[...askedAt].map(([i, a]) => (paid[i]! < 0 ? 9_999 : paid[i]! - a)))}` : ""}`);
});

test("RK5_ONE a portfolio belongs to the seat of one pool: the same wallet can not make it the seat's of a second pool", T, async (c) => {
  const s = new Sim(1, LAST), a = await locked(s, "W0", 50_000), b = await locked(s, "W1", 50_000), x = s.sit(a, 100, true, 9_000), y = s.sit(b, 100, true, 9_000);
  const pay = s.w.admin.publicKey, lam = core.rentExempt(SEAT_SIZE), before = s.w.get(x.pfl)!.data;
  s.w.must(prepareSeatIxs(b.keys, { wallet: x.kp.publicKey, payer: pay, lamports: lam }), [x.kp]);
  const r = s.w.send([openSeat(b.keys, { wallet: x.kp.publicKey, portfolio: x.pfl })], [x.kp]), n = Keypair.generate();
  const good = s.w.send([core.createProgramAccount({ payer: pay, account: n.publicKey, programId: s.w.ids.percolator, space: core.PORTFOLIO_SIZE }), openSeat(b.keys, { wallet: x.kp.publicKey, portfolio: n.publicKey })], [x.kp, n]);
  c.diagnostic(`RK5_ONE his portfolio of the first pool: ${r.ok} ${r.code}; a new one in the same place: ${good.ok} ${good.code}; ${r.logs.slice(-3).join(" | ")}`); assert.ok(!r.ok && good.ok && before.equals(s.w.get(x.pfl)!.data)); void y;
});
