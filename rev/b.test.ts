/** table 1 */
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { readMarket, readPortfolio } from "../../rewrite/core.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { pushPrice } from "../../rewrite/answers.js";
import { MktOff, STATUS } from "../../rewrite/vendor/core2/constants.js";
import { parseRelayCfg } from "../../rewrite/vendor/companions/feedrelay.js";
import { sizeOf } from "../work.js";
import { gainOf, verdict, type Answer } from "../wishes/verdict.js";
import { Sim } from "./sim.js";
const T = { skip: missingPush, timeout: 900_000 };
const abs = (x: bigint) => (x < 0n ? -x : x);
interface C { mark: bigint; px: bigint; qty: bigint; worst: bigint; near: boolean; asked: bigint; made: bigint; agg: bigint; halt: number; paused: boolean; conf: bigint; note: string; /** age of the mark; its life is 1,000 then */ old?: bigint; wind?: boolean }
/** op 16 on an owner's own wish, written from PoolOrders.lean (askPrice, askNow, withOwn, askFits, nearOnly, closeFits); null: refused, -1: ended */
const byHand = (y: C, now: bigint, unix: bigint, size: bigint, ours: bigint, long: boolean, band: bigint, conf: bigint): bigint | null => {
  if (y.px === 0n || y.px > 1_000_000_000_000n || y.made > now || now - y.made > 60n || unix > y.agg + 60n || y.conf > (y.px * conf) / 10_000n) return null;
  if (y.made < y.asked + 15n || now > y.asked + 150n) return null; const own = y.qty < size ? y.qty : size, at = long ? (y.px < y.mark ? y.px : y.mark) : y.px > y.mark ? y.px : y.mark, off = abs(at - y.mark); let want = off <= band ? own : own < ours ? own : ours; if (want === 0n) want = own;
  if (y.worst !== 0n && (long ? at < y.worst : at > y.worst)) return -1n; const tenth = y.mark / 10n; if (y.near && off > (band < tenth ? band : tenth)) return null; if (off > band && ours < want) return -1n;
  if (y.old !== undefined && y.old > 1_000n && !y.wind && (off > 0n || want > ours)) return null; /* (Core, on an old mark) */ return want; };
const run = async (c: any, seed: number, build: (s: Sim, p: Pool) => Seat[], odd?: bigint) => {
  const s = new Sim(seed); await s.run(5_500); const p = await s.market("T0", 50_000), w = s.w, seats = build(s, p), out = new Map<string, number>(), bad: string[] = [];
  const mk = p.l.market, keys = { m: mk, lp: p.lp.pfl, r: p.l.relay, f: p.l.feed.key }, base = new Map<string, any>(); for (const k of [mk, p.lp.pfl, p.l.relay, p.l.feed.key, p.cfg, ...seats.flatMap((x) => [x.seat, x.pfl])]) base.set(k.toBase58(), { k, a: w.get(k)! });
  if (odd) { const a = w.get(mk)!, b = Buffer.from(a.data); b.writeBigUInt64LE(odd, 280); w.set(mk, b, a.owner, a.lamports); base.set(mk.toBase58(), { k: mk, a: w.get(mk)! }); }
  const restore = () => { for (const { k, a } of base.values()) w.set(k, a.data, a.owner, a.lamports); };
  const patch = (k: PublicKey, f: (b: Buffer) => void) => { const a = w.get(k)!, b = Buffer.from(a.data); f(b); w.set(k, b, a.owner, a.lamports); };
  const now = BigInt(w.slot), unix = w.unix; let n = 0;
  for (const x of seats) {
    restore(); const m0 = w.M(mk), mine = sizeOf(w.P(x), m0), pool = sizeOf(w.P(p.lp), m0), long = mine > 0n, ours = pool !== 0n && pool > 0n !== long ? abs(pool) : 0n, size = abs(mine), mark = m0.markPrice; if (!size) continue;
    console.log("B "+`owner ${mine}, pool ${pool}, against him ${ours}, mark ${mark}`);
    const d: C = { mark, px: mark, qty: ord.ALL, worst: 0n, near: false, asked: now - 40n, made: now - 5n, agg: unix, halt: 0, paused: false, conf: 0n, note: "" }, cases: C[] = [], bads = long ? -1n : 1n, band = (mark * (m0.imBps - m0.mmBps)) / 10_000n;
    for (const off of [0n, 1n, mark / 20n, band - 1n, band, band + 1n, mark / 5n]) for (const dir of [1n, -1n]) for (const qty of [ord.ALL, size, size - 1n, size + 1n, 1n, ...(ours > 1n ? [ours, ours - 1n, ours + 1n] : [])]) for (const near of [false, true]) {
      const px = mark + dir * off, at = long === mark < px ? mark : px; for (const worst of [0n, at, at + 1n, at - 1n]) cases.push({ ...d, px, qty, near, worst, note: `off ${dir * off}` });
    }
    // times
    for (const life of [150n, 151n, 149n]) cases.push({ ...d, asked: now - life, note: `life ${life}` });
    for (const age of [60n, 61n, 59n]) cases.push({ ...d, asked: now - 120n, made: now - age, note: `age ${age}` });
    for (const wait of [15n, 14n, 16n]) cases.push({ ...d, asked: now - 20n, made: now - 20n + wait, note: `delay ${wait}` });
    for (const sec of [60n, 61n, 59n]) cases.push({ ...d, agg: unix - sec, note: `secs ${sec}` });
    cases.push({ ...d, made: now + 1n, note: "made in the next slot" }, { ...d, halt: 1, note: "relay halted" }, { ...d, paused: true, note: "feed paused" }, { ...d, conf: mark / 50n, note: "conf 2 %" }, { ...d, conf: mark / 50n + 1n, note: "conf over 2 %" }, { ...d, conf: mark / 10n, note: "conf 10 %" });
    // the mark's age beside a halt, a price off the mark, sizes and a worst price; and the same in a wind-down
    for (const halt of [0, 1]) for (const old of [0n, 999n, 1_000n, 1_001n, 5_000n]) for (const wind of [false, true]) for (const off of [0n, 1n, mark / 20n, band, band + 1n]) for (const dir of [1n, -1n]) for (const qty of [ord.ALL, 1n, ...(ours > 1n ? [ours, ours + 1n] : [])]) { const px = mark + dir * off, at = long === mark < px ? mark : px; for (const worst of [0n, at, at - bads]) cases.push({ ...d, px, qty, worst, halt, old, wind, note: `halt ${halt} old ${old}${wind ? " wind" : ""} off ${dir * off}` }); }
    for (const halt of [0, 1]) for (const life of [146n, 145n, 150n, 151n]) for (const age of [0n, 59n, 60n, 61n]) cases.push({ ...d, halt, asked: now - life, made: now - age, note: `halt ${halt} life ${life} age ${age}` });
    for (const y of cases) {
      n++; restore(); patch(p.l.feed.key, (b) => { b.writeBigUInt64LE(y.px, 8); b.writeBigUInt64LE(y.conf, 16); b.writeBigUInt64LE(y.made, 24); b[37] = y.paused ? 1 : 0; b.writeBigUInt64LE(y.agg, 536); }); patch(p.l.relay, (b) => { b[7] = y.halt; }); if (y.old !== undefined) patch(mk, (b) => { b.writeBigUInt64LE(now - y.old!, MktOff.lastOracleSlot); b.writeBigUInt64LE(1_000n, MktOff.maxStaleness); if (y.wind) b[MktOff.status] = STATUS.WINDDOWN; });
      patch(x.seat, (b) => { b[6] = 1; b[7] = y.near ? 1 : 0; b.writeBigUInt64LE(y.qty, 112); b.writeBigUInt64LE(y.worst, 120); b.writeBigUInt64LE(y.asked, 128); b.writeBigUInt64LE(unix - 10n, 136); });
      const of = new Map([mk, p.lp.pfl, p.l.relay, p.l.feed.key, x.seat, x.pfl].map((k) => [k.toBase58(), w.get(k)])), a: Answer = { slot: now, unix, of: of as any };
      const v: any = verdict(w.ids.risk_controller, { keys: p.keys, relay: p.l.relay, source: p.l.feed.key }, x.seat, a);
      const lp = w.P(p.lp), ixs = [...(lp.legs.length ? [ord.fresh(p.keys, p.lp.pfl)] : []), ord.fresh(p.keys, x.pfl), ord.settleClose(p.keys, { seat: x.seat, portfolio: x.pfl, relayCfg: p.l.relay, price: p.l.feed.key })], after = w.would(ixs);
      let did = "refused", went = 0n; const m = w.M(mk), pf = w.P(x), eq = (P: any, M: any) => P.capital + P.totalLockedMm + P.legs.reduce((q: bigint, l: any) => q + l.posPnl, 0n) + gainOf(P, M);
      if (after) { const st = after.get(x.seat.toBase58())![6], m2 = readMarket(mk, after.get(mk.toBase58())!), p2 = readPortfolio(x.pfl, after.get(x.pfl.toBase58())!), l2 = readPortfolio(p.lp.pfl, after.get(p.lp.pfl.toBase58())!); went = size - abs(sizeOf(p2, m2)); did = went === 0n ? (st === 0 ? "ENDED" : "nothing") : st === 0 ? "filled" : "part";
        if (went > 0n) { // the price that he got, from his money at the mark, and what the others have more
          const at = long === m.markPrice < y.px ? m.markPrice : y.px, cost = eq(pf, m) - eq(p2, m2), want = (went * abs(at - m.markPrice)) / 1_000_000n, sum = eq(p2, m2) + eq(l2, m2) + m2.buffer - eq(pf, m) - eq(lp, m) - m.buffer - 0n, fee = m2.rewardAccrued - m.rewardAccrued;
          if (abs(cost - want) > 3n + abs(fee) || abs(sum + fee) > 4n) bad.push(`K1: ${y.note} went ${went} cost ${cost} expected ${want} sum ${sum} fee ${fee}`); } }
      // the helper on the same accounts
      const rel = parseRelayCfg(w.get(p.l.relay)!.data), f = pushPrice({ ...w.get(p.l.feed.key)!, slot: Number(now) } as any, Number(now), unix), agreed = typeof f === "string" ? null : { price: f.price, age: f.ageS }, feed = typeof f === "string" || y.halt || f.ageS > rel.maxSourceAge ? null : { target: f.price, price: f.price, age: f.ageS, still: false, room: 0n }, self: any = { o: { pins: s.pins }, marks: new Map([[x.pfl.toBase58(), { state: 1, since: y.asked, worst: y.worst, slot: Number(now) }]]), say: () => undefined };
      const jobs = (Helper.prototype as any).ofMarket.call(self, { keys: p.keys, name: "x", relay: p.l.relay, source: p.l.feed.key, m, feed, agreed, cfg: w.get(p.cfg)!.data, lp, seats: [], feedRelay: s.pins.feedRelay, authority: p.l.relay }, now, [{ ...pf, owner: x.seat }]), h = jobs.some((j: any) => j.kind === "wish");
      const my = byHand(y, now, unix, size, ours, long, band, rel.maxConfBps), real = did === "refused" ? null : did === "ENDED" ? -1n : went; const k = `${y.old !== undefined ? (y.wind ? "wind " : y.old > 1_000n ? "old mark " : "young mark ") : ""}poster ${v.why}${v.outside ? "/outside" : ""}, helper ${h ? "sends" : "waits"} -> op 16 ${did}`; out.set(k, (out.get(k) ?? 0) + 1);
      const tell = (t: string) => bad.push(`${t}: ${y.note}${y.near ? " near" : ""} qty ${y.qty === ord.ALL ? "all" : y.qty} of ${size} ours ${ours} worst ${y.worst} px ${y.px} mark ${mark} long ${long}: poster ${v.why}, helper ${h}, op 16 ${did} ${went}`);
      if (my !== real) tell(`X1 table says ${my}, op 16 ${real}`.replace(/ .*/, "")); if (v.why === "go" && did === "ENDED") tell("E1"); if (h && did === "ENDED") tell("E2"); const w1 = y.wind ? " wind" : ""; if (v.why !== "go" && went > 0n) tell(`M1${w1}`); if (!h && went > 0n && now + 5n <= y.asked + 150n) tell(`M2${w1}`); if (v.why === "go" && went > 0n && went !== (v.outside && v.ours < v.wants ? v.ours : v.wants)) tell("S1"); if (v.why === "go" && did === "refused") tell(`R1${y.old !== undefined && y.old > 1_000n ? " old" : ""}`);
    }
  }
  restore(); console.log("B "+`${n} cases`); for (const [k, v] of [...out].sort()) console.log("B "+`${v}  ${k}`); const kinds = new Map<string, string[]>(); for (const b of bad) { const k = b.split(":")[0]; kinds.set(k, [...(kinds.get(k) ?? []), b]); } for (const [k, l] of kinds) { console.log("B "+`${k}: ${l.length}`); for (const x of l.slice(0, 6)) console.log("B "+`   ${x}`); }
};
test("table 1.1", T, async (c: any) => { await run(c, 11, (s, p) => [s.sit(p, 1_000, true, 9_000)]); await run(c, 12, (s, p) => [s.sit(p, 1_000, false, 9_000)]); });
test("table 1.2", T, async (c: any) => { await run(c, 13, (s, p) => [s.sit(p, 1_000, true, 9_000), s.sit(p, 400, false, 9_000)]); await run(c, 14, (s, p) => [s.sit(p, 1_000, false, 9_000), s.sit(p, 400, true, 9_000)]); });
test("table 1.3", T, async (c: any) => { await run(c, 15, (s, p) => [s.sit(p, 500, true, 9_000), s.sit(p, 500, false, 9_000)]); });
test("table 1.4", T, async (c: any) => { for (const odd of [1_234_567n, 876_543n, 1_000_009n]) { await run(c, 16, (s, p) => [s.sit(p, 1_000, true, 9_000), s.sit(p, 400, false, 9_000)], odd); await run(c, 17, (s, p) => [s.sit(p, 1_000, false, 9_000), s.sit(p, 400, true, 9_000)], odd); } });
