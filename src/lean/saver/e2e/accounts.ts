/**
 * Drawn accounts, on the real programs. What has to hold: EVERY ACCOUNT THAT CORE LETS SOMEBODY END (op 12: what he has does not pay what he owes) IS ENDED WITHIN `N` SLOTS, whatever else it holds: how many markets, in which of its eight
 * places, good in one and bad in another, a market without a price, one that our launcher did not make. By the chain in every slot; whom we count as too late is then ended by op 12 itself, so that it is the program that says so.
 * node accounts.ts FROM TO : one line for each seed
 */
import { Keypair, SystemProgram } from "@solana/web3.js";
import { isOpen, mkt, type Mkt } from "../../rewrite/core.js";
import { USER_TERMS, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool } from "../../rewrite/e2e/seatworld.js";
import { TERMS, U, core } from "../../rewrite/e2e/world.js";
import * as FR from "../../rewrite/vendor/companions/feedrelay.js";
import { liquidatePortfolio, marketsOf, simulateLiquidate } from "../../rewrite/vendor/core2/index.js";
import { Sim, crankOf, seeded, type Habit } from "./sim.js";

/** a market on our exchange that somebody makes at Core himself, without our launcher */
export const byHand = async (s: Sim, like: Pool): Promise<Pool> => {
  const { w } = s, P = w.ids, [market, relay, creator] = [Keypair.generate(), Keypair.generate(), Keypair.generate()], f = like.l.feed as any, [pda, pdaBump] = FR.deriveRelayPda(P.feed_relay, relay.publicKey); w.set(creator.publicKey, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000);
  w.must(core.createMarketIxs(P.percolator, { dex: w.dex.publicKey, payer: w.admin.publicKey, market: market.publicKey, mint: w.mint, oracleAuth: pda, terms: { ...TERMS, ...USER_TERMS, maxFrontBps: 0n, rewardRecipient: creator.publicKey, insuranceAuth: null, bufferAuth: creator.publicKey, rentTo: creator.publicKey } as any }), [market]);
  w.must([core.createProgramAccount({ payer: w.admin.publicKey, account: relay.publicKey, programId: P.feed_relay, space: FR.RELAY_CFG_SIZE }), FR.initRelay(P.feed_relay, { cfg: relay.publicKey, percolator: P.percolator, source: f.key, guardian: w.admin.publicKey, feedOrMarket: market.publicKey, params: { feedId: f.feedId, multBps: 10_000n, pdaBump, rootIdx: f.idx, ...FR.USER_MARKET.relay, minFundDt: 25n } as any })], [relay]);
  const x = { l: { market: market.publicKey, relay: relay.publicKey, creator, feed: f } } as any; for (let i = 0; i < 40 && w.M(x.l.market).markPrice === 0n; i++) { await s.run(5); w.send([crankOf(w, x.l)]); } w.buffer(x.l.market, 5_000n * U); return x;
};

export interface Told { seed: number; markets: number; accounts: number; ended: number; /** the longest that one stood */ most: number; /** broke, but Core refuses to end him, because a market in which he owes has no young price: the longest */ held: number; bad: string[]; shapes: string[] }
export async function draw(seed: number, o: { N?: number; slots?: number; habit?: Habit; saver?: boolean } = {}): Promise<Told> {
  const N = o.N ?? 50, dice = seeded(seed), int = (a: number, b: number) => a + Math.floor(dice() * (b - a + 1)), some = <T>(l: readonly T[]): T => l[int(0, l.length - 1)]!, s = new Sim(seed), { w } = s; s.slotMs = [240, 240];
  const l: Pool[] = []; for (let i = int(2, 8); i > 0; i--) { const p = await s.market(`T${l.length}`, 50_000); s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); l.push(p); } const all = [...l]; if (dice() < 0.5) all.push(await byHand(s, l[0]));
  const rich = w.trader(400_000n * U), him = Array.from({ length: int(6, 14) }, () => w.trader(BigInt(int(100, 1_500)) * U)), move = (who: typeof rich, p: Pool, buys: boolean, qty: bigint) => { try { w.send(w.tradeIxs(p.l.market, buys ? who : rich, buys ? rich : who, qty), [who.kp, rich.kp]); } catch { /* refused */ } };
  /** he opens somewhere, or closes one of his, or a part of it */ const step = (who: typeof rich) => { const legs = w.get(who.pfl) ? w.P(who).legs.filter(isOpen) : []; if (!w.get(who.pfl)) return; if (legs.length && dice() < 0.4) { const y = some(legs), p = all.find((q) => q.l.market.toBase58() === mkt(y))!; move(who, p, y.side !== 1, dice() < 0.8 ? y.rawBasis : y.rawBasis / 2n + 1n); } else { const p = some(all), m = w.M(p.l.market), money = Number(w.P(who).capital) / 1e6; if (m.markPrice > 0n && money > 5) move(who, p, dice() < 0.6, BigInt(Math.floor(((money * (0.5 + dice() * 8)) / (Number(m.markPrice) / 1e6)) * 1e6))); } };
  s.each.push((slot) => { if (slot % 10 === 0) for (const p of all) w.send([crankOf(w, p.l)]); }); for (const x of him) for (let i = int(1, 14); i > 0; i--) step(x); await s.run(5); if (o.saver !== false) s.saver([s.node(o.habit)]); await s.run(60);
  const since = new Map<string, number>(), stuck = new Map<string, number>(), told: Told = { seed, markets: all.length, accounts: him.length, ended: 0, most: 0, held: 0, bad: [], shapes: [] }, shape = (p: ReturnType<typeof w.P>) => p.legs.map((y) => `${y.index}${y.side === 1 ? "L" : y.side === 2 ? "S" : "-"}${all.findIndex((q) => q.l.market.toBase58() === mkt(y))}`).join(" ");
  const of = (p: ReturnType<typeof w.P>) => new Map(marketsOf(p).map((y) => [y.market.toBase58(), w.M(y.market) as Mkt] as const)); const was = new Map<string, string>();
  s.each.push((slot) => { for (const x of him) { const k = x.pfl.toBase58(), p = w.get(x.pfl) ? w.P(x) : null, ms = p ? of(p) : null, due = !!p && p.legs.length > 0 && simulateLiquidate(p as any, ms!, BigInt(slot)).ok; if (p && !due && p.legs.length && simulateLiquidate(p as any, new Map([...ms!].map(([q, m]) => [q, { ...m, lastOracleSlot: BigInt(slot) }])), BigInt(slot)).ok) { if (!stuck.has(k)) stuck.set(k, slot); told.held = Math.max(told.held, slot - stuck.get(k)!); } else stuck.delete(k); if (!due) { if (since.has(k)) { const n = slot - since.get(k)!; told.ended++; told.most = Math.max(told.most, n); told.shapes.push(`${was.get(k)} (${n})`); since.delete(k); } continue; } if (!since.has(k)) { since.set(k, slot); was.set(k, shape(p!)); } else if (slot - since.get(k)! === N + 1) {
    const r = w.send([liquidatePortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: x.pfl, markets: marketsOf(p!).map((y) => y.market) })]); if (r.ok) told.bad.push(`${k.slice(0, 6)} [${shape(p!)}] could be ended for ${N + 1} slots`); } } });
  for (let t = 0; t < (o.slots ?? 1_500); t += 25) { await s.run(25); if (dice() < 0.6) { const p = some(l), f = p.l.feed as PushFeed; s.price(p, Math.min(20, Math.max(0.05, (Number(w.M(p.l.market).markPrice) / 1e6) * (dice() < 0.5 ? 0.4 + dice() * 0.5 : 1.1 + dice() * 1.4)))); if (dice() < 0.12) f.live = false; else if (dice() < 0.3) for (const q of l) (q.l.feed as PushFeed).live = true; } if (dice() < 0.4) step(some(him)); }
  for (const x of s.savers) x.stop.abort(); return told;
}
if (process.argv[1]?.endsWith("accounts.ts")) { for (let i = Number(process.argv[2]); i <= Number(process.argv[3]); i++) { const x = await draw(i, { saver: process.argv[4] !== "none" }); console.log(`${x.bad.length ? "BAD" : "ok "} seed ${x.seed}: ${x.markets} markets, ${x.accounts} accounts, ${x.ended} ended, the longest after ${x.most} slots, ${x.held ? `one held by a price for ${x.held}, ` : ""}${x.bad.concat(x.shapes).join("; ")}`); } process.exit(0); }
