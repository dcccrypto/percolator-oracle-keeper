/** Pools whose creator's lock has ended (docs/creator-lock.md of percolator-lean): the saver closes every seat that is left, then the creator takes the pool's money. On the programs of the first update, and with the controller of the second. */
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
import { Sim, U, Watch, crankOf, type Habit } from "./sim.js";
import { Saver } from "../saver.js";
import * as FR from "../../rewrite/vendor/companions/feedrelay.js";
import { askClose } from "../../rewrite/vendor/companions/orders.js";
/** the saver of before: it knows no end */ class Old extends Saver { protected override wants(l: any) { for (const { pool } of this.pools.values()) { (pool as any).ended = false; (pool as any).last = false; } return super.wants(l); } }
const both: [string, Record<string,string> | undefined][] = [["b2", undefined], ["e6", LAST]];
void Helper; void Nodes; void Outsider; void closeUnder; void FR; void askClose; void Old;

const T = { skip: missingPush, timeout: 900_000 }, DAY = 86_400_000;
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


import { Saver as Base } from "../base-saver.js";
import * as fs from "node:fs";
import { PublicKey } from "@solana/web3.js";
const buf = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).buffer) / 1e6, WHO: [string, any][] = [["base", Base], ["head", undefined]], as = (x: any) => (x ? { as: x } : {});
const pdOf = (s: Sim) => PublicKey.findProgramAddressSync([s.w.ids.risk_controller.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0].toBase58();
/** a node that does not show which program is live */ const blind = (s: Sim, how: "null" | "hang" | "refuse") => { const n: any = s.node(), get = n.getMultipleAccountsInfoAndContext, pd = pdOf(s); n.getMultipleAccountsInfoAndContext = async (k: any[], o: any) => { const i = k.findIndex((x) => x.toBase58() === pd); if (i < 0) return get(k, o); if (how === "hang") return new Promise(() => undefined); if (how === "refuse") throw new Error("403 Forbidden"); const r = await get(k, o); return { ...r, value: r.value.map((x: any, j: number) => (j === i ? null : x)) }; }; return n; };
const mark = (s: Sim, p: Pool) => Number(s.w.M(p.l.market).markPrice) / 1e6, oi = (s: Sim, p: Pool) => { const m = s.w.M(p.l.market), k = Number(m.markPrice) / 1e12; return [Number(m.oiLong) * k, Number(m.oiShort) * k]; };
async function climb(s: Sim, p: Pool, to: number) { for (let i = 0; i < 1200 && mark(s, p) < to * 0.999; i++) { s.price(p, Math.min(to, mark(s, p) * 1.03)); await s.run(5); s.w.send([crankOf(s.w, p.l)]); } }

// both sides are worth more than ALL of the pool's money, on the day after the end, the price stays 3 % off: op 23 works there on every program. `floor`: the chain takes nothing under this fee
for (const [v, prog] of both) for (const [n, cls] of WHO) for (const floor of [0, 20_000, 300_000]) test(`R2_FEE ${v} ${n} ${floor}`, T, async (c) => {
  const s = new Sim(Number(process.env.SEED ?? 81), prog), p = await locked(s, "T0", 1_000), l: Seat[] = []; for (let i = 0; i < 6; i++) { l.push(s.sit(p, 33, true, 20_000)); l.push(s.sit(p, 33, false, 90_000)); } says(s, p); const o0 = oi(s, p); await climb(s, p, 6); await later(s, 8.02); await climb(s, p, 6);
  let i = 0; const flip = (x: number) => { if (x % 3 === 0) s.price(p, mark(s, p) * (i++ % 2 ? 1.03 : 0.97)); }; flip(0); await s.run(6); s.each.push(flip); s.floor = floor; const o1 = oi(s, p), w = s.money(p.lp as any), a = s.saver([s.node()], as(cls)); const at: any[] = []; let under = -1; const t0 = s.w.slot;
  s.each.push((x) => { const o = oi(s, p), m = s.money(p.lp as any); if (under < 0 && Math.max(...o) <= m * 1.006) under = x - t0; }); for (const k of [30, 60, 120, 300, 600]) { await s.run(k - (s.w.slot - t0)); at.push(`${k}:${Math.max(...oi(s, p)).toFixed(0)}`); }
  c.diagnostic(`FEE ${v} ${n} floor ${floor}: sides at first ${o0.map((x) => x.toFixed(0))}, then ${o1.map((x) => x.toFixed(0))} of a pool of ${w.toFixed(0)}; larger side by slot ${at.join(" ")}; down to the pool's money after ${under}; ${left(s, l)}/12 open, pool ${s.money(p.lp as any).toFixed(2)}, ${JSON.stringify(a.sends)}, two/end/wait sent ${["two", "end", "under"].map((k) => s.lines.filter((x) => x.includes(`SENT ${k} `)).length)}`);
});
// a thin long on the pool's side falls under his line, a price that falls 3 % ahead of the mark (no stranger needed); one side between half and all of the money
for (const [v, prog] of both) for (const [n, cls] of WHO) for (const floor of [0, 20_000, 300_000]) for (const day of [7.01, 8.02]) test(`R2_GATE ${v} ${n} ${floor} ${day}`, T, async (c) => {
  const s = new Sim(Number(process.env.SEED ?? 82), prog), p = await locked(s, "T0", 1_000), l: Seat[] = []; for (let i = 0; i < 5; i++) { l.push(s.sit(p, 40, true, 20_000)); if (i < 4) l.push(s.sit(p, 40, false, 90_000)); } const thin = s.sit(p, 20, false, 36_200); says(s, p); await climb(s, p, 3.9); await later(s, day); await climb(s, p, 3.9); const fall = (x: number) => { if (x % 3 === 0) s.price(p, mark(s, p) * 1.03); }; fall(0); await s.run(6); s.each.push(fall); s.floor = floor; const o1 = oi(s, p), w = s.money(p.lp as any), b0 = buf(s, p), t0 = s.w.slot; let under = -1, done = -1, mu = 0, md = 0, neg = -1;
  s.each.push((x) => { const m = mark(s, p), q = s.w.P(thin.pfl), g = q.legs.find((y) => y.rawBasis > 0n); if (!g) { if (done < 0) { done = x - t0; md = m; } return; } const size = Number(g.rawBasis) / 1e6, eq = Number(q.capital + q.totalLockedMm) / 1e6 - size * (m - 1); if (under < 0 && eq < 0.1 * size * m) { under = x - t0; mu = m; } if (neg < 0 && eq < 0) neg = x - t0; });
  const a = s.saver([s.node()], as(cls)); await s.run(900, () => done >= 0 && s.w.slot - t0 > done + 20); c.diagnostic(`GATE ${v} ${n} floor ${floor} day ${day}: sides ${o1.map((x) => x.toFixed(0))} of ${w.toFixed(0)}; thin under 10 % at ${under} (mark ${mu.toFixed(3)}), broke at ${neg}, closed at ${done} (mark ${md.toFixed(3)}), waited ${done < 0 ? "OPEN" : done - under}; has ${s.money(thin).toFixed(2)}, buffer ${b0.toFixed(2)} -> ${buf(s, p).toFixed(2)}, pool ${w.toFixed(2)} -> ${s.money(p.lp as any).toFixed(2)}, ${JSON.stringify(a.sends)}`);
});
// ten ended pools beside a pool in a fall. how: plain | null/hang/refuse (the node never shows the program) | upd (today's program, updated at the moment of the fall) | back (the next one, put back then). slow: 2 % every 20 slots, else 40 % at once. The saver starts at the fall
for (const [n, cls] of WHO) for (const how of ["today", "next", "null", "hang", "refuse", "upd", "back"]) for (const pace of ["slow", "jump"]) for (const perMin of [60, 120, 240]) test(`R2_TEN ${n} ${how} ${pace} ${perMin}`, T, async (c) => {
  const s = new Sim(Number(process.env.SEED ?? 63), how === "next" || how === "back" ? LAST : undefined), ps: Pool[] = []; for (let i = 0; i < 10; i++) ps.push(await locked(s, `T${i}`, 100_000)); const q = await locked(s, "V", 20_000), thin = Array.from({ length: 5 }, () => s.sit(q, 300, true, 2_300)), l = ps.flatMap((p) => crowd(s, p, 24, (i) => 200 + i * 20)); for (const p of ps) says(s, p); await s.run(60); await later(s, 8.02, false);
  let i = 0; const wob = (x: number) => { if (x % 3 === 0) { i++; for (const p of ps) s.price(p, mark(s, p) * (i % 2 ? 1.03 : 0.97)); } }; wob(0); await s.run(12); s.each.push(wob); s.price(q, 1); const node = ["null", "hang", "refuse"].includes(how) ? blind(s, how as any) : s.node(), file = (f: string) => fs.readFileSync(new URL(`../../rewrite/e2e/programs/${f}`, import.meta.url)), prog = (f: string) => (s.w as any).program(s.w.ids.risk_controller, file(f));
  let a = how === "upd" || how === "back" ? s.saver([node], { perMin, ...as(cls) }) : null; if (a) { await s.run(how === "upd" ? 150 : 4); prog(how === "upd" ? "risk_controller_next.so" : "risk_controller.so"); } a ??= s.saver([node], { perMin, ...as(cls) }); const W = new Watch(s, q, thin), t0 = s.w.slot, m0 = s.money(q.lp as any), h0 = thin.reduce((x, y) => x + s.money(y), 0); let px = 1; if (pace === "jump") s.price(q, 0.6); else s.each.push((x) => { if ((x - t0) % 20 === 0 && px > 0.4) s.price(q, (px *= 0.98)); });
  const k = await s.run(2_000, () => !left(s, thin)), h1 = thin.reduce((x, y) => x + s.money(y), 0); c.diagnostic(`TEN ${n} ${how} ${pace} ${perMin}: five closed after ${k} (${left(s, thin)} open), stood ${W.stands}, under ${W.under}, broke ${W.broke.size}; traders ${h0.toFixed(2)} -> ${h1.toFixed(2)}, pool ${(s.money(q.lp as any) - m0).toFixed(2)}, buffer ${buf(s, q).toFixed(2)}; ten's ${left(s, l)}/240 open, ${JSON.stringify(a.sends)}`);
});
// the helper: silence, then somebody halts the relay while the helper's node does not answer; the halt is over before the pushers post. And a node that is behind
for (const [v, prog] of both) for (const how of ["seen", "unseen", "lag300"]) test(`R2_WIND ${v} ${how}`, T, async (c) => {
  const s = new Sim(83, prog), p = await locked(s, "T0", 50_000), l = crowd(s, p, 5), node: any = s.node(how === "lag300" ? { lag: 300 } : {}), get = node.getMultipleAccountsInfoAndContext; let off = false; node.getMultipleAccountsInfoAndContext = async (k: any, o: any) => { if (off) throw new Error("503 Service Unavailable"); return get(k, o); };
  const halt = (on: boolean) => s.w.must([FR.setHalt(s.w.ids.feed_relay, { cfg: p.l.relay, guardian: s.w.admin.publicKey, halt: on })]), st = () => s.w.M(p.l.market).statusName; s.saver([node], { as: Helper }); await s.run(60); says(s, p); (p.l.feed as any).live = false; await later(s, 7.01, false); const t0 = s.w.slot; await s.run(4_000); const a = st(); if (how === "unseen") off = true; halt(true); await s.run(how === "lag300" ? 1_500 : 650); const b = st(); halt(false); off = false; let at = -1; const t1 = s.w.slot; await s.run(1_200, () => { if (st() !== "Active") { at = s.w.slot - t1; return true; } return false; });
  c.diagnostic(`WIND ${v} ${how}: silent 4,000 slots ${a}; at the end of the halt ${b}; wound down ${at} slots after the halt's end (-1: not within 1,200); ${left(s, l)} open, start ${t0}`);
});

// the same start with a fee market: the price then runs on, 3 % ahead of the mark, and the shorts that lose run out of money one after the other. What does the pool have at the end?
for (const [v, prog] of both) for (const [n, cls] of WHO) for (const floor of [0, 20_000]) test(`R2_COST ${v} ${n} ${floor}`, T, async (c) => {
  const s = new Sim(Number(process.env.SEED ?? 84), prog), p = await locked(s, "T0", 1_000), l: Seat[] = []; for (let i = 0; i < 6; i++) { l.push(s.sit(p, 33, true, 20_000)); l.push(s.sit(p, 33, false, 62_000 + 1_500 * i)); } says(s, p); await climb(s, p, 6); await later(s, 8.02); await climb(s, p, 6); const o1 = oi(s, p), w = s.money(p.lp as any), b0 = buf(s, p), run = (x: number) => { if (x % 3 === 0) s.price(p, Math.min(9, mark(s, p) * 1.03)); }; run(0); await s.run(6); s.each.push(run); s.floor = floor; const a = s.saver([s.node()], as(cls)); let top = 0, cut = -1, net = 0; const t0 = s.w.slot;
  s.each.push((x) => { const o = oi(s, p), m = s.money(p.lp as any); top = Math.max(top, Math.max(...o) / m); net = Math.max(net, Math.abs(o[0] - o[1]) / m); if (cut < 0 && Math.max(...o) <= m * 1.006) cut = x - t0; }); await s.run(900); c.diagnostic(`COST ${v} ${n} floor ${floor}: sides ${o1.map((x) => x.toFixed(0))} of ${w.toFixed(0)}; under the pool's money after ${cut}; largest side ${top.toFixed(2)} of it; mark ${mark(s, p).toFixed(2)}, ${left(s, l)}/12 open; pool ${w.toFixed(2)} -> ${s.money(p.lp as any).toFixed(2)}, buffer ${b0.toFixed(2)} -> ${buf(s, p).toFixed(2)}, seats ${l.reduce((x, y) => x + s.money(y), 0).toFixed(2)}, ${JSON.stringify(a.sends)}`);
});
// today's program, and a node that does not show which one is live
for (const how of ["null", "refuse"] as const) for (const floor of [0, 20_000]) test(`R2_UNK ${how} ${floor}`, T, async (c) => {
  const s = new Sim(81), p = await locked(s, "T0", 1_000), l: Seat[] = []; for (let i = 0; i < 6; i++) { l.push(s.sit(p, 33, true, 20_000)); l.push(s.sit(p, 33, false, 90_000)); } says(s, p); await climb(s, p, 6); await later(s, 8.02); await climb(s, p, 6); let i = 0; const flip = (x: number) => { if (x % 3 === 0) s.price(p, mark(s, p) * (i++ % 2 ? 1.03 : 0.97)); }; flip(0); await s.run(6); s.each.push(flip); s.floor = floor; const a = s.saver([blind(s, how)], {}); const at: string[] = [], t0 = s.w.slot; let cut = -1; s.each.push((x) => { if (cut < 0 && Math.max(...oi(s, p)) <= s.money(p.lp as any) * 1.006) cut = x - t0; }); for (const k of [30, 120, 600]) { await s.run(k - (s.w.slot - t0)); at.push(`${k}:${Math.max(...oi(s, p)).toFixed(0)}`); }
  c.diagnostic(`UNK b2 head, program ${how}, floor ${floor}: larger side ${at.join(" ")} of ${s.money(p.lp as any).toFixed(0)}; under the pool's money after ${cut}, rule ${(a.is[0] as any).rule}, ${JSON.stringify(a.sends)}`);
});
