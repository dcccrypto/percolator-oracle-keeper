/**
 * rewrite/winners.ts — the stop of a pool on a market of a user (RiskController ops 21 and 16; docs/pool-orders.md there, "Whoever can move the price").
 *
 * Whoever has the money can move the price of a thin token, so the pool keeps a book of what it lost. When that is more than a fifth of what it has left, or its own position is worth more than half of its
 * money, anybody may close the positions that win from it. This is that anybody; nobody else does it, and what the pool can lose is only bounded if it happens soon: the program fills a mark at the first price that is at least 15 slots younger, and the pushers post every 25 slots or so.
 *
 *   ask      op 21 marks a seat. It cannot trade, drop the mark or take money out while the mark can be filled (150 slots)
 *   settle   op 16 fills it, at the first price that our pushers agreed on at least 15 slots later or at the mark, whichever is worse for the seat; without a fee, the gain is the seat's
 *
 * Nothing is remembered that a restart would lose: whether a seat is marked, and since when, is read from the seat. The pools' accounts are read in every round while they are near the line, else every 30 s.
 */
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Batcher, Item } from "./batch.js";
import type { Acct } from "./chain.js";
import { isOpen, mkt, type Mkt, type Pfl } from "./core.js";
import type { SeatOf } from "./seats.js";
import { STATUS, math, refreshPortfolio, sideOfMarket, unsettledPnl } from "./vendor/core2/index.js";
import { deriveRcPda, deriveTakerRec, isUserMarket } from "./vendor/companions/risk.js";
import { SEAT_SIZE, PUSH_AGE, PUSH_DELAY, PUSH_LIFE } from "./vendor/companions/orders.js";

const P = 1_000_000n, FORCED = 2, DAY = 216_000n, /** the book forgets a tenth of the pool's money a day, and counts at most this long since its last look */ FADE_MOST = 365n * DAY, SLOW_MS = 30_000, /** a mark that no read shows after so many slots was not made */ GONE_SLOTS = 25, /** seats in one transaction */ ASKS = 8, FILLS = 3, /** marked seats read in one round */ READS = 100, /** longest pause after refusals: a pool that is well in this moment can be over its line in the next, and a mark lives for 36 s */ PAUSE_MOST_MS = 2_000;
const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true }), r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false }), most0 = (x: bigint) => (x > 0n ? x : 0n), ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** the pool of one market, as far as this needs it */
export interface PoolOf { market: string; name: string; cfg: PublicKey; lp: PublicKey; relayCfg: PublicKey; source: PublicKey; /** the slot of the newest price that the pushers agreed on */ priced: bigint }
interface Book { loss: bigint; mark: bigint; slot: bigint }
/** what the pool's account says about its losses: loss @392, the mark and the slot of its last look @400, @408 */
export const bookOf = (d: Buffer): Book => ({ loss: d.readBigUInt64LE(392), mark: d.readBigUInt64LE(400), slot: d.readBigUInt64LE(408) });
/** settled money of a pool: a loss that is not booked yet comes off, a gain does not count (the program's `freshEquity`) */
export function moneyOf(p: Pfl, m: Mkt): bigint { const l = p.legs.find((x) => mkt(x) === m.key && isOpen(x)), eq = p.capital + p.totalLockedMm; if (!l) return eq; const u = unsettledPnl(m, l); return most0(eq - most0(-u - l.posPnl)); }
/** contracts of a portfolio in this market, long above 0 */
export function sizeOf(p: Pfl, m: Mkt): bigint { const l = p.legs.find((x) => mkt(x) === m.key && isOpen(x)); if (!l) return 0n; const n = math.worth(sideOfMarket(m, l.side), l.rawBasis); return l.side === 1 ? n : -n; }
/** How far the pool is from the line where its winners may be closed: 1,000 = there. `position`: long above 0. (As `lossBook` of its client.) */
export function strain(b: Book, x: { mark: bigint; slot: bigint; equity: bigint; position: bigint }): number {
  const dt = most0(x.slot - b.slot), fade = ((x.equity / 10n) * (dt < FADE_MOST ? dt : FADE_MOST)) / DAY, was = most0(b.loss - fade), gone = b.mark ? x.position * (b.mark - x.mark) : 0n, loss = gone > 0n ? was + ceil(gone, P) : most0(was - -gone / P), size = x.position < 0n ? -x.position : x.position; if (x.equity <= 0n) return size > 0n ? 1e6 : 0;
  return Math.min(1e6, Number(((loss * 5n > ceil(size * x.mark, P) * 2n ? loss * 5n : ceil(size * x.mark, P) * 2n) * 1_000n) / x.equity));
}

type Work = { /** what the pool's position is worth */ size: bigint; items: readonly Item[] };
/** `places` transactions of `each` items: a third, and at least one, goes to the pools in the order of the list, one for each, first to those that got nothing in this round; the others to the largest pools, as many as they need */
export function share(list: readonly Work[], places: number, each: number): Item[] {
  const left = list.map((x) => ({ size: x.size, at: 0, items: x.items })), out: Item[] = []; let n = 0; const take = (x: (typeof left)[number]) => { out.push(...x.items.slice(x.at, (x.at += each))); n++; }, more = (x: (typeof left)[number]) => x.at < x.items.length;
  for (const x of [...left].sort((a, b) => (b.size > a.size ? 1 : b.size < a.size ? -1 : 0))) while (n < places - Math.max(1, Math.floor(places / 3)) && more(x)) take(x);
  const turn = [...left.filter((x) => !x.at), ...left.filter((x) => x.at)]; while (n < places && left.some(more)) for (const x of turn) if (n < places && more(x)) take(x); return out;
}

export class Winners {
  readonly stats = { asked: 0, filled: 0 }; /** pools over the line now, for health */ readonly over = new Map<string, string>();
  private readonly books = new Map<string, Book & { readMs: number }>();
  /** seats that are marked, or were asked for a moment ago: portfolio -> its pool, since when (null: not seen yet), when we asked, and the bank that showed the mark last */ private readonly marked = new Map<string, { cfg: string; seat: PublicKey; since: bigint | null; asked: number; seen: number }>();
  constructor(readonly o: { program: PublicKey | null; percolator: PublicKey; dex: PublicKey; batch: Batcher; now: () => number }) {}

  /** the slot in which something was last sent for a pool */ private readonly turn = new Map<string, number>();
  /** something is on its way: the rounds stay fast. (Not for a mark that nothing can fill now: its market ended, or no price comes) */ busy = false;
  /** `must` for every round, `may` only where there is room */
  wants(pools: readonly PoolOf[], markets: ReadonlyMap<string, Mkt>, rows: ReadonlyMap<string, { p: Pfl }>, slot: number): { must: PublicKey[]; may: PublicKey[] } {
    const must: PublicKey[] = [...this.marked.values()].sort((a, b) => Number(a.since !== null) - Number(b.since !== null)).slice(0, READS).map((x) => x.seat), may: PublicKey[] = [], t = this.o.now(), names = new Set(pools.map((x) => x.market)); for (const k of this.books.keys()) if (!names.has(k)) this.books.delete(k); for (const k of this.over.keys()) if (!names.has(k)) this.over.delete(k);
    for (const x of pools) { const m = markets.get(x.market); if (!m || !isUserMarket(m) || m.status !== STATUS.ACTIVE || m.activeLegs === 0n) continue; const b = this.books.get(x.market); (!b || t - b.readMs >= SLOW_MS || this.strainOf(x, m, rows, slot) >= 500 ? must : may).push(x.cfg, x.lp); }
    return { must, may };
  }
  private strainOf(x: PoolOf, m: Mkt, rows: ReadonlyMap<string, { p: Pfl }>, slot: number): number { const b = this.books.get(x.market), lp = rows.get(x.lp.toBase58())?.p; return b && lp ? strain(b, { mark: m.markPrice, slot: BigInt(slot), equity: moneyOf(lp, m), position: sizeOf(lp, m) }) : 0; }
  use(read: ReadonlyMap<string, Acct | null>, pools: readonly PoolOf[], slot: number): void {
    const { program } = this.o; if (!program) return; for (const x of pools) { const a = read.get(x.cfg.toBase58()); if (a && a.owner.equals(program) && a.data.length >= 416) this.books.set(x.market, { ...bookOf(a.data), readMs: this.o.now() }); }
    for (const [k, x] of this.marked) {
      const a = read.get(x.seat.toBase58()); if (a === undefined || (a && a.slot < x.seen)) continue; /* (a node that is behind does not know the mark) */ const on = a && a.owner.equals(program) && a.data.length === SEAT_SIZE && a.data[6] === FORCED ? a.data.readBigUInt64LE(128) : null;
      if (on !== null) { if (x.since === null) { this.o.batch.landed(`ask:${k}`); this.stats.asked++; } x.since = on; x.seen = a!.slot; } else if (x.since !== null) { this.o.batch.landed(`fill:${k}`); this.stats.filled++; this.marked.delete(k); } else if (slot - x.asked >= GONE_SLOTS) this.marked.delete(k);
    }
  }

  /** `most` = transactions, two thirds of them for the pools with the largest position (`share`), the rest in turn: whoever was served longest ago first. So neither many small pools of others nor many large ones keep one waiting. In each the largest seats first */
  plan(pools: readonly PoolOf[], markets: ReadonlyMap<string, Mkt>, rows: ReadonlyMap<string, { p: Pfl; none?: boolean }>, seat: (p: Pfl) => SeatOf | null, slot: number, most = 6): Item[] {
    this.busy = false; const program = this.o.program, now = BigInt(slot), asks: Work[] = [], fills: Work[] = []; if (!program) return []; const by = new Map(pools.map((x) => [x.market, x])), list: { x: PoolOf; m: Mkt; size: bigint; over: boolean }[] = [], ends = new Set([...this.marked.values()].map((x) => x.cfg)), cfgs = new Set([...by.values()].map((x) => x.cfg.toBase58()));
    for (const x of by.values()) { const m = markets.get(x.market), lp = rows.get(x.lp.toBase58())?.p; if (!m || !lp || !isUserMarket(m) || m.status !== STATUS.ACTIVE) { this.over.delete(x.market); continue; } const n = this.strainOf(x, m, rows, slot), size = sizeOf(lp, m), over = n > 1_010 && size !== 0n; if (over) this.over.set(x.market, `the pool of ${x.name} lost too much or holds too much (${(n / 10).toFixed(0)} % of the line): the positions that win from it are closed`); else this.over.delete(x.market); if (over || ends.has(x.cfg.toBase58())) list.push({ x, m, size, over }); }
    const worth = (x: { m: Mkt; size: bigint }) => (x.size < 0n ? -x.size : x.size) * x.m.markPrice, last = (x: { x: PoolOf }) => this.turn.get(x.x.market) ?? 0; list.sort((a, b) => last(a) - last(b) || (worth(b) > worth(a) ? 1 : worth(b) < worth(a) ? -1 : 0)); for (const k of this.turn.keys()) if (!by.has(k)) this.turn.delete(k);
    const at = new Map(list.map((l) => [l.x.market, [] as { p: Pfl; size: bigint; seat: SeatOf }[]])); if (list.length) for (const { p, none } of rows.values()) if (!none /* (he left a moment ago) */) for (const l of p.legs) { const to = at.get(mkt(l)), x = by.get(mkt(l)); if (!to || !isOpen(l) || p.key === x!.lp.toBase58()) continue; const s = seat(p); if (s && s.cfg === x!.cfg.toBase58()) to.push({ p, size: sizeOf(p, markets.get(mkt(l))!), seat: s }); }
    const held = new Set([...at.values()].flatMap((l) => l.map((s) => s.p.key))); for (const [k, x] of this.marked) if (!held.has(k) && slot - x.asked >= (cfgs.has(x.cfg) ? GONE_SLOTS : 10 * GONE_SLOTS)) this.marked.delete(k); // (no position any more, or a market that ends: nothing to fill)
    for (const { x, m, size, over } of list) {
      const seats = at.get(x.market)!.sort((a, b) => { const d = (b.size < 0n ? -b.size : b.size) - (a.size < 0n ? -a.size : a.size); return d > 0n ? 1 : d < 0n ? -1 : 0; }), ask: Item[] = [], fill: Item[] = [], /** the program takes no price older than that */ young = now - x.priced <= PUSH_AGE, fresh = (portfolio: PublicKey) => refreshPortfolio(this.o.percolator, { dex: this.o.dex, portfolio, markets: [new PublicKey(x.market)] }), base = { own: true, quick: true, maxPauseMs: PAUSE_MOST_MS };
      for (const s of seats) {
        const k = s.p.key, on = this.marked.get(k), portfolio = new PublicKey(k), rec = deriveTakerRec(program, x.cfg, portfolio)[0], /** the seat itself says so: a mark that was refused or got lost keeps nobody from being asked for again */ live = on?.since != null && now <= on.since + PUSH_LIFE;
        if (young && (live || on?.since === null)) this.busy = true;
        if (live) { if (young && x.priced >= on!.since! + PUSH_DELAY && this.o.batch.ready(`fill:${k}`, slot)) fill.push({ ...base, key: `fill:${k}`, group: `fill:${x.market}`, text: `${x.name} ${k.slice(0, 6)}… against the pool`, ixs: [fresh(x.lp), fresh(portfolio), settleClose(program, x, { percolator: this.o.percolator, dex: this.o.dex, portfolio, seat: s.seat.seat, rec })] }); continue; }
        if (on?.since != null && (!over || !young)) this.marked.delete(k); /* (nobody filled it in time, and the pool is well again: his owner can drop it; or no price comes that could fill it) */ if (!over || !young || s.size === 0n || s.size > 0n === size > 0n || !this.o.batch.ready(`ask:${k}`, slot)) continue;
        ask.push({ ...base, key: `ask:${k}`, group: `ask:${x.market}`, text: `${x.name} ${k.slice(0, 6)}… wins from a pool that lost too much`, ixs: [new TransactionInstruction({ programId: program, data: Buffer.from([21]), keys: [w(x.cfg), r(new PublicKey(x.market)), r(x.lp), w(s.seat.seat), r(portfolio), w(rec)] })] });
      }
      const value = worth({ m, size }); asks.push({ size: value, items: ask }); fills.push({ size: value, items: fill });
    }
    const n = Math.max(2, Math.floor(most / 3)), out = [...share(fills, most - n, FILLS), ...share(asks, n, ASKS)]; for (const i of out) this.turn.set(i.group.slice(i.group.indexOf(":") + 1), slot); if (out.length) this.busy = true; return out;
  }
  /** what was asked for is looked for from now on; also when it was refused: maybe somebody else was faster. He is asked for again after 8 slots without a mark */
  sent(items: readonly Item[], seat: (portfolio: string) => SeatOf | null, slot: number): void { for (const i of items) if (i.key.startsWith("ask:")) { const k = i.key.slice(4), s = seat(k); if (s) this.marked.set(k, { ...s, since: null, asked: slot, seen: 0 }); } }
}

/** `[rcfg W, percolator, dex, market W, lp W, rcPda, portfolio W, seat W, record W, relayCfg, price]`, data `[16]` */
function settleClose(program: PublicKey, x: PoolOf, s: { percolator: PublicKey; dex: PublicKey; portfolio: PublicKey; seat: PublicKey; rec: PublicKey }): TransactionInstruction {
  return new TransactionInstruction({ programId: program, data: Buffer.from([16]), keys: [w(x.cfg), r(s.percolator), r(s.dex), w(new PublicKey(x.market)), w(x.lp), r(deriveRcPda(program, x.cfg)[0]), w(s.portfolio), w(s.seat), w(s.rec), r(x.relayCfg), r(x.source)] });
}
