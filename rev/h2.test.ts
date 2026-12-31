/** rows a to f */
import assert from "node:assert/strict";
import bs58 from "bs58";
import { Keypair, PublicKey, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import { USER_TERMS, missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { TERMS, U, core, test } from "../../rewrite/e2e/world.js";
import * as FR from "../../rewrite/vendor/companions/feedrelay.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { readPortfolio } from "../../rewrite/core.js";
import type { Wishes as WishesType } from "../wishes/wishes.js";
import { Sim, crankOf, type Habit } from "./sim.js";
import { Wire, type EarHabit } from "./wire.js";

/** (poster-breaks.test.ts runs these rows against copies with one guard taken out) */ const from = process.env.WISH_DIR ?? "wishes", { Wishes } = (await import(`../${from}/wishes.js`)) as { Wishes: typeof WishesType }, { sockets } = (await import(`../${from}/ears.js`)) as typeof import("../wishes/ears.js");
const T = { skip: missingPush, timeout: 600_000 };
/** another number gives another run of the same scene */ const SEED = Number(process.env.SEED ?? 0);
const stage = async (seed: number, markets: number, money = 50_000, buffer = 5_000) => { const s = new Sim(seed + SEED), l: Pool[] = []; s.slotMs = [240, 240]; for (let i = 0; i < markets; i++) l.push(await s.market(`T${i}`, money, buffer)); return { s, l, w: s.w, wire: new Wire(s) }; };
type Stage = Awaited<ReturnType<typeof stage>>;
const many = ({ wire }: Stage, l: readonly Pool[], n: number, usd: number) => Array.from({ length: n }, (_, i) => wire.sit(l[i % l.length], usd, i % (2 * l.length) < l.length));
/** what moves the marks of markets with positions: the saver, as live */ const saver = ({ s }: Stage) => s.saver([s.node()], { perMin: 240 });
const start = ({ s, w, wire }: Stage, nodes: readonly Habit[] = [{}, {}, {}], ears: readonly EarHabit[] = nodes.map(() => ({})), o: { perMin?: number; behind?: number; wrap?: (c: Connection, i: number) => Connection } = {}) => {
  const payer = Keypair.generate(), stop = new AbortController(), lines: string[] = [], log = (l: string) => { lines.push(`${w.slot} ${l}`); if (process.env.VERBOSE) console.log(`${w.slot} P ${l}`); }; w.set(payer.publicKey, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000);
  const k = new Wishes({ nodes: nodes.map((h, i) => (o.wrap ?? ((c) => c))(s.node(h), i)), listen: sockets({ urls: nodes.map((_, i) => `sim:${i}`), program: w.ids.risk_controller, clock: s.clock, log, open: wire.open(ears) }), pins: s.pins, clock: s.clock, payer, live: true, perMin: o.perMin ?? 60, behind: o.behind, log }); void k.run(stop.signal);
  const all = () => Object.values(k.calls).reduce((n, x) => n + x, 0), spent = () => (10_000_000_000 - w.get(payer.publicKey)!.lamports) / 1e9; /** what is left, when a row fails */ const rest = () => JSON.stringify({ ...k.facts(), left: [...(k as any).wishes.values()].slice(0, 6).map((x: any) => [x.stage, x.last, x.tries, x.off, w.slot - Number(x.is.askSlot), x.turn, [...x.noes]]), lines: lines.slice(-14) }); return { k, stop, lines, all, spent, rest };
};
const settled = (s: Sim) => s.w.landed.filter((x) => x.ok && x.ops.includes("risk_controller:16")), done = (wire: Wire) => () => wire.asked.every((a) => a.done !== null);
const calls = (k: { calls: Record<string, number> }) => JSON.stringify(k.calls);
/** counts lists of a program and may answer them */
const lists = (p: PublicKey, n: { n: number }, as?: () => unknown): Habit["also"] => (m, a) => { if (m !== "getProgramAccounts" || !(a[0] as PublicKey).equals(p)) return undefined; n.n++; return as?.(); };

const LOCK = { end: 200, cap: 6 }, patch = (w: any, k: PublicKey, f: (b: Buffer) => void) => { const a = w.get(k)!, b = Buffer.from(a.data); f(b); w.set(k, b, a.owner, a.lamports); };
const helper = ({ s }: Stage) => s.saver([s.node(), s.node()], { perMin: 120, as: Helper as any });
const op16 = (p: Pool, w: any, x: Seat) => [...(w.P(p.lp).legs.length ? [ord.fresh(p.keys, p.lp.pfl)] : []), ord.fresh(p.keys, x.pfl), ord.settleClose(p.keys, { seat: x.seat, portfolio: x.pfl, relayCfg: p.l.relay, price: p.l.feed.key })];
const ledger = (s: Sim, l: readonly Pool[], us: readonly Seat[]) => ({ owners: us.reduce((n, x) => n + s.money(x), 0), pools: l.reduce((n, p) => n + s.money(p.lp), 0), buffers: l.reduce((n, p) => n + Number(s.w.M(p.l.market).buffer) / 1e6, 0), fees: l.reduce((n, p) => n + Number(s.w.M(p.l.market).rewardAccrued) / 1e6, 0) });
for (const halt of [false, true]) test(`row a ${halt ? "halted" : "runs"}: saver, helper and two posters`, T, async (c: any) => {
  const t = await stage(1101, 1), { s, w, wire, l: [p] } = t, a = wire.sit(p, 200, true), b = wire.sit(p, 200, false); wire.sit(p, 100, true); saver(t); helper(t); await s.run(20); const k = [start(t), start(t)]; await s.run(40);
  if (halt) w.must([FR.setHalt(w.ids.feed_relay, { cfg: p.l.relay, guardian: w.admin.publicKey, halt: true })]); await s.run(5); assert.ok(wire.ask(a)); assert.ok(wire.ask(b)); let takes = 0; s.each.push(() => { if (s.open(a) && w.get(a.seat)!.data[6] === 1 && w.would(op16(p, w, a)) !== null) takes++; }); await s.run(148);
  c.diagnostic(`left open ${[a, b].map((x) => s.open(x))}; n1: ${takes}; ${JSON.stringify(k[0].k.n)} ${JSON.stringify(k[0].k.saw)}`); await s.run(120); c.diagnostic(`later: open ${[a, b].map((x) => s.open(x))}, ${k[0].lines.filter((x) => /ALARM/.test(x)).join(" | ")}`);
});
for (const kind of ["locked", "ended", "old"] as const) for (const far of [false, true]) test(`row b ${kind}, price ${far ? "12 % under the mark" : "at the mark"}`, T, async (c: any) => {
  const t = await stage(1111, 1), { s, w, wire, l: [p] } = t, a = wire.sit(p, 1_000, true), b = wire.sit(p, 400, false), cfg = () => w.get(p.cfg)!.data; c.diagnostic(`born: cap byte ${cfg()[LOCK.cap]}, end ${cfg().readBigUInt64LE(LOCK.end)}`); assert.equal(cfg()[LOCK.cap] & 0x80, 0x80);
  if (kind === "ended") patch(w, p.cfg, (d) => d.writeBigUInt64LE(w.unix - 5n, LOCK.end)); if (kind === "old") patch(w, p.cfg, (d) => { d[LOCK.cap] &= 3; Keypair.generate().publicKey.toBuffer().copy(d, LOCK.end); for (let i = 0; i + 32 <= d.length; i++) if (d.subarray(i, i + 32).equals(p.l.creator.publicKey.toBuffer())) Keypair.generate().publicKey.toBuffer().copy(d, i); });
  const open = kind === "ended" ? w.fill(a, true, 10n * U).code : null; await s.run(20); const { k } = start(t); await s.run(40); if (far) s.price(p, 0.88); assert.ok(wire.ask(a)); if (!far) { await s.run(1); assert.ok(wire.ask(b)); } await s.run(60);
  c.diagnostic(`code ${open}; left ${[a, b].map((x) => Number(w.P(x).legs[0]?.rawBasis ?? 0n) / 1e6)}, wish ${w.get(a.seat)!.data[6]}, ${JSON.stringify(k.n)}, conserved ${w.conserved()}`); assert.equal(k.n.ended, 0); assert.ok(far ? Math.abs(Number(w.P(a).legs[0].rawBasis) / 1e6 - 400) < 1 : !s.open(a) && !s.open(b));
});
for (const who of ["helper", "poster", "both"] as const) for (const px of [1, 0.95, 0.88]) test(`row c ${who} price ${px}`, T, async (c: any) => {
  const t = await stage(1121, 2), { s, w, wire, l } = t, longs = l.map((p) => wire.sit(p, 1_000, true)), shorts = l.map((p) => wire.sit(p, 400, false)), us = [...longs, ...shorts]; await s.run(20); const h = who === "poster" ? null : helper(t), k = who === "helper" ? [] : [start(t), start(t)]; void h; await s.run(40);
  const had = ledger(s, l, us); for (const p of l) s.price(p, px); for (const x of longs) assert.ok(wire.ask(x)); await s.run(100); for (const x of longs) if (w.get(x.seat)!.data[6] === 0 && s.open(x)) c.diagnostic("n2"); const mid = ledger(s, l, us), logs = w.landed.flatMap((x) => x.logs).filter((x) => /^Program log: 0xab, 0x[23], /.test(x)).map((x) => x.replace("Program log: 0xab, ", "").split(", ").slice(0, 3).map((y) => Number(y)).join("/"));
  const d = (o: any, n: any) => Object.keys(o).map((x) => `${x} ${(n[x] - o[x]).toFixed(6)}`).join(", "), sum = (o: any) => o.owners + o.pools + o.buffers + o.fees; c.diagnostic(`${d(had, mid)}, all ${(sum(mid) - sum(had)).toFixed(6)}, conserved ${w.conserved()}; mark ${l.map((p) => Number(w.M(p.l.market).markPrice))}; events 2=filled 3=ended/price/quantity ${logs}; left ${longs.map((x) => Number(w.P(x).legs[0]?.rawBasis ?? 0n) / 1e6)}`);
  const mine = w.landed.filter((x) => x.ops.includes("risk_controller:16")); c.diagnostic(`in blocks: ${mine.filter((x) => x.ok).length} taken, ${mine.filter((x) => !x.ok).length} refused and paid (${[...new Set(mine.filter((x) => !x.ok).map((x) => x.err))]}); posters paid ${k.map((x) => x.spent())} SOL, ${k.map((x) => JSON.stringify(x.k.n))}`); assert.equal(w.conserved(), 0n);
});
for (const back of [true]) test("row d", T, async (c: any) => {
  const t = await stage(1131, 1), { s, w, wire, l: [p] } = t, a = wire.sit(p, 200, true), f = p.l.feed as PushFeed; wire.sit(p, 100, true); saver(t); helper(t); await s.run(20); const { k, lines } = start(t); await s.run(40); f.live = false; await s.run(155); const now = BigInt(w.slot);
  patch(w, a.seat, (d) => { d[6] = 2; d[7] = 125; d.writeBigUInt64LE(ord.ALL, 112); d.writeBigUInt64LE(0n, 120); d.writeBigUInt64LE(now - 140n, 128); d.writeBigUInt64LE(w.unix, 136); }); await s.run(14); f.live = back; s.price(p, 1); let takes = 0, last = ""; s.each.push(() => { if (s.open(a) && w.get(a.seat)!.data[6]) { const x = w.would(op16(p, w, a)); if (x && readLeft(x, a) === 0) takes++; } });
  await s.run(118); const d = w.get(a.seat)!.data; c.diagnostic(`open ${s.open(a)}, state ${d[6]}; n1: ${takes}; ${JSON.stringify(k.n)} ${JSON.stringify(k.saw)} ${lines.filter((x) => /ALARM/.test(x)).join("|")}${last}`);
});
const readLeft = (m: Map<string, Buffer>, x: Seat) => (m.get(x.seat.toBase58())![6] === 0 && readPortfolio(x.pfl, m.get(x.pfl.toBase58())!).legs.every((l) => l.rawBasis === 0n) ? 0 : 1);
import { gainOf } from "../wishes/verdict.js";
import { STATUS } from "../../rewrite/vendor/core2/index.js";
import { MktOff } from "../../rewrite/vendor/core2/constants.js";
for (const who of ["helper", "both"] as const) test(`row e, ${who}`, T, async (c: any) => {
  const t = await stage(981, 1, 3_000, 500), { s, w, wire, l: [p] } = t, us = Array.from({ length: 8 }, () => wire.sit(p, 200, true)), lo = Array.from({ length: 4 }, () => wire.sit(p, 100, false)); saver(t); helper(t); await s.run(20); const k = who === "helper" ? [] : [start(t), start(t)]; await s.run(40);
  const sum = () => { const m = w.M(p.l.market); return [...us, ...lo, p.lp].reduce((a, x) => a + s.money(x) + Number(gainOf(w.P(x.pfl), m)) / 1e6, 0) + (Number(m.buffer) + Number(m.rewardAccrued)) / 1e6; }, had = sum(); let px = 1, n = 0; s.each.push((slot) => { if (slot % 3 === 0 && px < 2) s.price(p, (px *= 1.012)); if (slot % 12 === 0 && n < us.length) { const x = us[n++]; if (s.open(x)) wire.ask(x, { qty: 60n * U }); } });
  await s.run(420); c.diagnostic(`${who}: all ${had.toFixed(4)} -> ${sum().toFixed(4)}, conserved ${w.conserved()}, ${k.map((x) => JSON.stringify(x.k.n))}, refused and paid ${w.landed.filter((x) => !x.ok && x.ops.includes("risk_controller:16")).length}`);
});
test("row f", T, async (c: any) => {
  const t = await stage(1141, 1), { s, w, wire, l: [p] } = t, a = wire.sit(p, 200, true); assert.ok(wire.ask(a)); await s.run(20); s.price(p, 1); await s.run(1); const before = w.would(op16(p, w, a)); patch(w, p.l.market, (b) => { b[MktOff.status] = STATUS.WINDDOWN; }); assert.equal(w.M(p.l.market).status, STATUS.WINDDOWN); const after = w.would(op16(p, w, a)); c.diagnostic(`ACTIVE: ${before ? `taken, left ${readLeft(before, a)}` : "refused"}; WINDDOWN: ${after ? `taken, left ${readLeft(after, a)}` : "refused"}`);
});
