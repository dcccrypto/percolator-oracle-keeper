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

// table 1: what one look says, against what the program does, over relay byte 7, the age of the mark, the feed's state and the price
test("table 1", T, async () => {
  const count: Record<string, number> = {}, bad: string[] = []; let n = 0;
  for (const [i, other] of [0, 400, 2_000].entries()) {
    const t = await stage(1210 + i, 1), { s, w, wire, l: [p] } = t, a = wire.sit(p, 1_000, true), b = other ? wire.sit(p, other, false) : null; await s.run(20); const place = { keys: p.keys, relay: p.l.relay, source: p.l.feed.key };
    for (const x of b ? [a, b] : [a]) {
      assert.ok(wire.ask(x)); await s.run(40); w.send([crankOf(w, p.l)]); const keep = [p.l.feed.key, x.seat, p.l.market, p.l.relay].map((k) => [k, w.get(k)!] as const), m = w.M(p.l.market), mark = m.markPrice, band = (mark * (m.imBps - m.mmBps)) / 10_000n, slot = BigInt(w.slot), long = w.P(x).legs[0].side === 1, size = w.P(x).legs[0].rawBasis;
      for (const h of [0, 1]) for (const old of [0n, m.maxStaleness, m.maxStaleness + 1n]) for (const feed of ["ok", "flag", "none", "wide", "lim"]) for (const price of [0n, 1n, -1n, band - 1n, band, band + 1n, -band + 1n, -band, -band - 1n, (-3n * mark) / 10n, (3n * mark) / 10n].map((d) => mark + d)) for (const near of [0, 1]) for (const qty of [ord.ALL, 300_000_000n]) for (const wk of ["none", "at", "over"]) {
        const px = long === mark < price ? mark : price, worst = wk === "none" ? 0n : wk === "at" ? px : long ? px + 1n : px - 1n;
        patch(w, p.l.feed.key, (f) => { keep[0][1].data.copy(f as any); f.writeBigUInt64LE(feed === "none" ? 0n : price, 8); f.writeBigUInt64LE(feed === "wide" ? price : 0n, 16); f.writeBigUInt64LE(slot - 5n, 24); f.writeBigUInt64LE(BigInt(w.unix), 536); });
        if (feed === "flag") patch(w, p.l.feed.key, (f) => { f[37] = 1; }); if (feed === "lim") patch(w, p.l.feed.key, (f) => { for (let o = 0; o + 8 <= f.length; o++) if (o !== 8 && o >= 40 && f.readBigUInt64LE(o) === parseFeed(f).limPrice && parseFeed(f).limPrice) { const z = Buffer.from(f); z.writeBigUInt64LE(0n, o); if (parseFeed(z).limPrice === 0n) { z.copy(f as any); break; } } });
        patch(w, x.seat, (d) => { d[6] = 1; d[7] = near; d.writeBigUInt64LE(qty, 112); d.writeBigUInt64LE(worst, 120); d.writeBigUInt64LE(slot - 30n, 128); }); patch(w, p.l.relay, (d) => { d[7] = h; }); patch(w, p.l.market, (d) => { d.writeBigUInt64LE(20n, MktOff.maxStaleness); d.writeBigUInt64LE(slot - (old === 0n ? 0n : old === m.maxStaleness ? 20n : 21n), MktOff.lastOracleSlot); });
        const keys = [p.l.market, p.lp.pfl, x.pfl, p.l.relay, p.l.feed.key, x.seat], v = verdict(p.keys.program, place, x.seat, { slot, unix: BigInt(w.unix), of: new Map(keys.map((k) => [k.toBase58(), w.get(k) as any])) }), r = w.would(op16(p, w, x)); n++;
        let did = "refused", took = 0n; if (r) { const s2 = r.get(x.seat.toBase58())!, left = readPortfolio(x.pfl, r.get(x.pfl.toBase58())!).legs[0]?.rawBasis ?? 0n; took = size - left; did = took > 0n ? (s2[6] === 0 ? "filled" : "part") : s2[6] === 0 ? "ENDED" : "nothing"; }
        if (old > m.maxStaleness && price === mark && feed === "ok" && wk === "none" && !near && v.why === "go") { const z = `old mark, price is the mark, pool has ${v.ours >= v.wants ? "all" : v.ours ? "a part" : "none"} -> ${did}`; count[z] = (count[z] ?? 0) + 1; }
        const k = `h${h} ${old === 0n ? "young" : old === m.maxStaleness ? "at" : "old"} ${v.why} -> ${did}`; count[k] = (count[k] ?? 0) + 1; if ((v.why === "go" && did === "ENDED") || (v.why !== "go" && (did === "filled" || did === "part"))) bad.push(`${other}/${long ? "L" : "S"} h${h} old ${old} feed ${feed} d ${price - mark} near ${near} qty ${qty} ${wk}: ${k}`);
      }
      for (const [k, x0] of keep) w.set(k, x0.data, x0.owner, x0.lamports); patch(w, x.seat, (d) => { d[6] = 0; });
    }
  }
  say(`1: ${n} cases ${JSON.stringify(count)}`); say(`1: ${bad.length} apart: ${bad.slice(0, 8).join(" | ")}`);
});

// table 2: the relay's byte goes on and off at random, the price walks across the band, owners ask for parts and with limits
for (const seed of [1, 2, 3, 4]) for (const on of ["never", "flips", "always"] as const) for (const who of ["helper", "poster", "all"] as const) test(`row 2 ${seed} ${on} ${who}`, T, async () => {
  const t = await stage(1300 + seed, 2), { s, w, wire, l } = t, us = l.flatMap((p) => [...Array.from({ length: 9 }, () => wire.sit(p, 300, true)), ...Array.from({ length: 5 }, () => wire.sit(p, 200, false))]); saver(t); if (who !== "poster") helper(t); await s.run(20); const k = who === "helper" ? [] : who === "all" ? [start(t), start(t)] : [start(t)]; await s.run(45);
  let x = seed * 7919 + 11; const dice = () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647, is = l.map(() => false), from = events(s).length, worse: string[] = []; if (on === "always") l.forEach((p) => sw(t, p, true)); let nth = 0; const byAsk = new Map<string, { worst: bigint }>();
  s.each.push((slot) => { l.forEach((p, i) => { if (on === "flips" && dice() < 1 / 9) sw(t, p, (is[i] = !is[i])); if (slot % 6 === 0 && dice() < 0.6) s.price(p, [1, 0.97, 0.94, 0.915, 0.9, 0.885, 0.87, 1.05, 1.09, 1.12][Math.floor(dice() * 10)]); }); if (slot % 6 === 0 && nth < us.length) { const y = us[nth++], long = w.P(y).legs[0]?.side === 1, worst = dice() < 0.3 ? (long ? 930_000n : 1_070_000n) : 0n; if (s.open(y) && wire.ask(y, { ...(dice() < 0.4 ? { qty: 120n * U } : {}), ...(worst ? { worst } : {}) })) byAsk.set(y.seat.toBase58(), { worst }); } });
  await s.run(420); const e = events(s).slice(from), f = e.filter((y) => y.how === 2), out = e.filter((y) => y.how === 3); say(`2 ${seed} ${on} ${who}: asked ${wire.asked.length}, fills ${f.length}, ended by op 16 ${out.length} (with a price ${out.filter((y) => y.px).length}), over ${wire.asked.filter((a) => a.done !== null).length}, open seats ${us.filter((y) => s.open(y)).length}, wishes left ${us.filter((y) => w.get(y.seat)!.data[6] === 1).length}; conserved ${w.conserved()}; refused in a block ${w.landed.filter((y) => !y.ok && y.ops.includes("risk_controller:16")).length}; ${k.map((y) => JSON.stringify(y.k.n)).join(" ")} ${k.map((y) => y.lines.filter((z) => /ALARM/.test(z)).length)} ${worse.length}`);
});

// table 3: a market that is held (part of a unit owed), the byte goes on in the hold and off before or after its end; owners ask while it is on
for (const off of [-300, 40, 400]) test(`row 3 ${off}`, T, async () => {
  const terms = { ...USER_TERMS }; Object.assign(USER_TERMS, { maxStaleness: 4_500n, fundingCfg: (3_600n << 48n) | (5n << 32n) }); try {
    const t = await stage(97_001, 1), { s, w, wire, l: [p] } = t, a = wire.sit(p, 300, true), b = wire.sit(p, 300, false), more = wire.sit(p, 40, true), m = () => w.M(p.l.market), left = () => FR.parseRelayCfg(Buffer.from(w.get(p.l.relay)!.data)).fundCarry; let x = 1, by = 150; s.each.push((slot) => { if (slot % (by || 40) === 0) s.price(p, x); if (by && slot % by === 0) w.send([crankOf(w, p.l)]); });
    await s.run(40_000, () => w.slot % 150 === 0 && m().premiumEwma === 1n << 62n); by = 0; await s.run(200); const at = Number(m().lastOracleSlot); saver(t); helper(t); const k = [start(t), start(t)]; let most = 0, st = m().status; s.each.push((slot) => { most = Math.max(most, slot - Number(m().lastOracleSlot)); st = Math.max(st, m().status); });
    await s.run(3_937 - 700 - (w.slot - at)); say(`3 ${off}: owed ${left()}, stamp ${w.slot - Number(m().lastOracleSlot)} old, same ${Number(m().lastOracleSlot) === at}`); sw(t, p, true); await s.run(5); assert.ok(wire.ask(b)); await s.run(60); const done = s.open(b); x = 0.97; await s.run(100); assert.ok(wire.ask(a, { qty: 100n * U })); await s.run(700 + off - 165); sw(t, p, false); const back = w.slot, mark = m().markPrice, mine = Number(m().lastOracleSlot); await s.run(400, () => Number(m().lastOracleSlot) !== mine); const first = w.slot - back; await s.run(300);
    say(`3 ${off}: short open ${done}, long left ${w.P(a).legs[0]?.rawBasis ?? 0n}, first stamp ${first} slots after it is off, oldest stamp ${most} of 4500, status ${st}, mark ${mark} -> ${m().markPrice}, conserved ${w.conserved()}, ${k.map((y) => JSON.stringify(y.k.n))}, saver sent ${s.savers.map((y) => y.is.sends.sent)}`); void more;
  } finally { Object.assign(USER_TERMS, terms); }
});
