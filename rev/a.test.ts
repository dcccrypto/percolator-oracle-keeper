/** row 1 */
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
for (const halt of [false, true]) test(`row 1 ${halt}`, T, async (c: any) => {
  const t = await stage(1101, 1), { s, w, wire, l: [p] } = t, a = wire.sit(p, 200, true), b = wire.sit(p, 200, false); wire.sit(p, 100, true); saver(t); helper(t); await s.run(20); const k = [start(t), start(t)]; await s.run(40);
  if (halt) w.must([FR.setHalt(w.ids.feed_relay, { cfg: p.l.relay, guardian: w.admin.publicKey, halt: true })]); await s.run(5); assert.ok(wire.ask(a)); assert.ok(wire.ask(b)); let takes = 0; s.each.push(() => { if (s.open(a) && w.get(a.seat)!.data[6] === 1 && w.would(op16(p, w, a)) !== null) takes++; }); await s.run(148);
  console.log(`A left open ${[a, b].map((x) => s.open(x))}; slots in which op 16 of anybody would have been taken: ${takes}; ${JSON.stringify(k[0].k.n)} ${JSON.stringify(k[0].k.saw)}`); await s.run(120); console.log(`A later: open ${[a, b].map((x) => s.open(x))}, ${k[0].lines.filter((x) => /ALARM/.test(x)).join(" | ")}`);
});