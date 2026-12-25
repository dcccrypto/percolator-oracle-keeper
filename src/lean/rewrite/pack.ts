/**
 * rewrite/pack.ts — many pieces of urgent work in one transaction (design: docs/lean-keeper-rewrite.md, "One transaction for many"). Every piece is run through the program's own arithmetic behind the ones before it, so the
 * transaction as a whole works on the accounts that were read. Pure: nothing is sent here.
 *
 *   TakeBatch     [refresh taker, (refresh loser, takeover, refresh loser, takeover ...) for each trader], one takeover for each position that is short. One takeover portfolio; 16 traders with one market fit, 5 with three, 1 with seven
 *   CloseBatch    [liquidate, liquidate ...]
 *   RefreshBatch  [refresh, refresh ...]: whoever owes a gain, then the one who gets it
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { liquidatePortfolio, marketsOf, refreshPortfolio, simulateLiquidate, simulateRefresh, takeover, STATUS } from "./vendor/core2/index.js";
import { TX_MAX, keyOf, txSize, type Pfl } from "./core.js";
import { freeCapital, serve, type Check, type Markets, type Service, type Want } from "./plan.js";
import type { Pins } from "./registry.js";

/** the fee instruction that urgent transactions carry besides the compute limit */
const TIP_BYTES = 12, ROOM = TX_MAX - TIP_BYTES;
/** compute units, from above: measured 2,600 for a refresh of one market and 1,900 for each more, 7,000 to 18,500 for a takeover (lab/cap.ts); the limit asked for is 30 % more */
const refreshCu = (markets: number) => 2_000 + 2_600 * markets, takeCu = (markets: number) => 8_000 + 4_000 * markets, closeCu = (markets: number) => 7_000 + 4_500 * markets;
/** the share of a transaction that a piece of work takes: measured on the bytes of real ones (16 takeovers of traders with one market fit, 5 of traders with three that are all short, one with seven) */
export const costOf = (kind: "take" | "close" | "refresh", /** his markets */ markets: number, /** positions to take over */ takes = 1): number => (kind === "take" ? 32 + takes * (13 + 10 * markets) : 35 + markets) / (880 - 32 * (markets - 1));
export const cuLimit = (cu: number): number => Math.min(1_400_000, Math.ceil(cu * 1.3) + 30_000);
export interface Env { pins: Pick<Pins, "percolator" | "dex">; payer: PublicKey; slot: bigint }
const refreshIx = (e: Env, portfolio: string, markets: { market: PublicKey }[]): TransactionInstruction => refreshPortfolio(e.pins.percolator, { dex: e.pins.dex, portfolio: keyOf(portfolio), markets: markets.map((m) => m.market) });
export interface Part { who: string; ixs: TransactionInstruction[]; cu: number }

abstract class Pack<P extends Part> {
  head: TransactionInstruction[] = []; headCu = 0; readonly parts: P[] = [];
  constructor(protected readonly e: Env, /** what the parts before the next one leave of the markets */ public markets: Markets, /** at most so many */ public cap: number) {}
  get ixs(): TransactionInstruction[] { return [...this.head, ...this.parts.flatMap((x) => x.ixs)]; }
  get cu(): number { return this.parts.reduce((n, x) => n + x.cu, this.headCu); }
  has(who: string): boolean { return this.parts.some((x) => x.who === who); }
  fits(p: Part): boolean { return this.parts.length < this.cap && cuLimit(this.cu + p.cu) < 1_400_000 && txSize([...this.ixs, ...p.ixs], this.e.payer) <= ROOM; }
}

export interface TakePart extends Part { c: Check; wants: Want[]; service: Service }
export class TakeBatch extends Pack<TakePart> {
  taker: Pfl; /** a position in a market that the portfolio did not have before */ opens = false; why = "";
  constructor(e: Env, markets: Markets, cap: number, readonly before: Pfl) {
    super(e, markets, cap); this.taker = before; if (!before.legs.length) return;
    const r = simulateRefresh(before, markets, e.slot); if (!r.ok) { this.why = `the takeover portfolio itself cannot be refreshed: ${r.reason}`; return; } this.head = [refreshIx(e, before.key, marketsOf(before))]; this.headCu = refreshCu(before.legs.length); this.taker = { ...r.portfolio, key: before.key }; this.markets = r.markets;
  }
  /** what serving him here would be, with as many of his positions as fit; or why it is not possible. `keep`: money of the portfolio that must stay out of it */
  plan(c: Check, wants: Want[], keep: bigint): TakePart | string {
    if (this.why) return this.why; let why = "the transaction would be too long";
    for (let n = wants.length; n > 0; n = n > 8 ? n >> 1 : n - 1) {
      const w = wants.slice(0, n), s = serve(c.p, w, this.taker, this.markets, this.e.slot, keep); if (!s.ok) return s.why;
      const ixs = s.steps.map((x) => (x.op === "refresh" ? refreshIx(this.e, x.who === "loser" ? c.p.key : this.before.key, x.markets) : takeover(this.e.pins.percolator, { dex: this.e.pins.dex, loserPortfolio: keyOf(c.p.key), takerPortfolio: keyOf(this.before.key), taker: this.e.payer, markets: x.markets.map((y) => y.market), market: keyOf(x.market), contracts: x.ask })));
      const part: TakePart = { who: c.p.key, c, wants: w, service: s, ixs, cu: s.steps.reduce((a, x) => a + (x.op === "refresh" ? refreshCu : takeCu)(x.markets.length), 0) }; if (this.fits(part)) return part; if (this.parts.length) return why;
    } return why;
  }
  add(p: TakePart): void { this.parts.push(p); this.taker = { ...p.service.taker, key: this.before.key }; this.markets = p.service.markets; if (p.service.takes.some((x) => x.newLeg)) this.opens = true; }
  /** free money that this transaction uses up */
  get uses(): bigint { const a = freeCapital(this.before), b = freeCapital(this.taker); return a > b ? a - b : 0n; }
}

export interface ClosePart extends Part { /** markets that end with it */ ends: string[] }
export class CloseBatch extends Pack<ClosePart> {
  /** `first`: wind-downs that must stand before it */
  add(c: Check, first: TransactionInstruction[], view: Markets = this.markets): true | string {
    const r = simulateLiquidate(c.p, view, this.e.slot); if (!r.ok) return r.reason; const ms = marketsOf(c.p), part: ClosePart = { who: c.p.key, ixs: [...first, liquidatePortfolio(this.e.pins.percolator, { dex: this.e.pins.dex, portfolio: keyOf(c.p.key), markets: ms.map((m) => m.market) })], cu: closeCu(ms.length) + 1_000 * first.length, ends: [...r.markets].filter(([k, m]) => m.status === STATUS.WINDDOWN && this.markets.get(k)?.status === STATUS.ACTIVE).map(([k]) => k) };
    if (!this.fits(part)) return "full"; this.parts.push(part); this.markets = r.markets; return true;
  }
}
export class RefreshBatch extends Pack<Part> {
  add(c: Check): true | string {
    if (this.has(c.p.key)) return true; const r = simulateRefresh(c.p, this.markets, this.e.slot); if (!r.ok) return r.reason; const ms = marketsOf(c.p), part: Part = { who: c.p.key, ixs: [refreshIx(this.e, c.p.key, ms)], cu: refreshCu(ms.length) };
    if (!this.fits(part)) return "full"; this.parts.push(part); this.markets = r.markets; return true;
  }
}
