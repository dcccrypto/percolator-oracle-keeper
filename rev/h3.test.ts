/** tables 1 to 3 */
import assert from "node:assert/strict";
import bs58 from "bs58";
import { Keypair, PublicKey, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import { USER_TERMS, missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { TERMS, U, core, test } from "../../rewrite/e2e/world.js";
import * as FR from "../../rewrite/vendor/companions/feedrelay.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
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
import { verdict } from "../wishes/verdict.js";
import { parseFeed } from "../../rewrite/vendor/companions/pushfeed.js";
import { readPortfolio } from "../../rewrite/core.js";
import { MktOff } from "../../rewrite/vendor/core2/constants.js";
const say = (x: string) => console.log(`T ${x}`), patch = (w: any, k: PublicKey, f: (b: Buffer) => void) => { const a = w.get(k)!, b = Buffer.from(a.data); f(b); w.set(k, b, a.owner, a.lamports); };
const helper = ({ s }: Stage) => s.saver([s.node(), s.node()], { perMin: 120, as: Helper as any });
const op16 = (p: Pool, w: any, x: Seat) => [...(w.P(p.lp).legs.length ? [ord.fresh(p.keys, p.lp.pfl)] : []), ord.fresh(p.keys, x.pfl), ord.settleClose(p.keys, { seat: x.seat, portfolio: x.pfl, relayCfg: p.l.relay, price: p.l.feed.key })];
const events = (s: Sim) => s.w.landed.flatMap((x) => x.logs.flatMap((y) => { const m = /^Program log: 0xab, 0x([23]), 0x([0-9a-f]+), 0x([0-9a-f]+), /.exec(y); return m ? [{ slot: x.slot, how: Number(m[1]), px: parseInt(m[2], 16), qty: parseInt(m[3], 16) }] : []; }));
const sw = (t: Stage, p: Pool, on: boolean) => t.w.must([FR.setHalt(t.w.ids.feed_relay, { cfg: p.l.relay, guardian: t.w.admin.publicKey, halt: on })]);
import { prime } from "./machine.js";
// table 4: seats of byte 6 = 2. `byte`: the relay's byte 7; `mark`: who writes byte 6 = 2 (nobody of others, or somebody else every 5 slots for whoever asks)
for (const seed of [1, 2]) for (const byte of [false, true]) for (const mark of ["own", "other"] as const) test(`row 4 ${seed} ${byte} ${mark}`, T, async () => {
  const t = await stage(1400 + seed, 1), { s, w, wire, l: [p] } = t, us = Array.from({ length: 6 }, () => wire.sit(p, 1_500, true)); wire.sit(p, 200, false, 40_000); prime(s, p, 0.185); const k = [start(t), start(t)]; saver(t); helper(t); await s.run(45);
  s.price(p, 1.4); const st = (x: Seat) => w.get(x.seat)!.data[6]; await s.run(200, () => us.some((x) => st(x) === 2)); const first = us.filter((x) => st(x) === 2).length; if (byte) sw(t, p, true); await s.run(5); s.each.push((slot) => { if (slot % 15 === 0) s.price(p, 1.4); });
  const codes: string[] = [], mine = us.filter((x) => s.open(x)), asks = () => mine.filter((x) => { if (!s.open(x)) return false; if (st(x) === 2) { const r = w.send([ord.dropClose(p.keys, { seat: x.seat, signer: x.kp.publicKey })], [x.kp]); codes.push(r.ok ? "ok" : String(r.code)); } const y = wire.ask(x); if (!y) codes.push("no"); return y; }).length; let could = 0, n = 0, mid = 0; s.each.push((slot) => { for (const x of mine) if (s.open(x) && st(x)) { n++; const r = w.would(op16(p, w, x)); if (r && (readPortfolio(x.pfl, r.get(x.pfl.toBase58())!).legs[0]?.rawBasis ?? 0n) === 0n) could++; } if (mark === "other" && slot % 5 === 0) for (const x of mine) if (s.open(x) && st(x) === 1) w.send([ord.closeWinner(p.keys, { seat: x.seat, portfolio: x.pfl })]); });
  const a = asks(); await s.run(270); const left1 = mine.filter((x) => s.open(x)).length; const kind = mine.map((x) => (s.open(x) ? st(x) : "-")).join(""); const b = asks(); await s.run(270); const left2 = mine.filter((x) => s.open(x)).length; const c = asks(); await s.run(270);
  say(`4 ${seed} ${byte} ${mark}: first ${first}, open then ${mine.length}, asked ${a}/${b}/${c}, open after 270 ${left1} (${kind}), after 540 ${left2}, after 810 ${mine.filter((x) => s.open(x)).length}; seat-slots that asked ${n}, op 16 of anybody would have closed all of it in ${could}; drop ${codes.join()}; conserved ${w.conserved()}; ${k.map((x) => JSON.stringify(x.k.n)).join(" ")}; lines ${k[0].lines.filter((x) => /ALARM/.test(x)).length}`);
});
