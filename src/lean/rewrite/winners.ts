/**
 * rewrite/winners.ts — the stop of a pool on a market of a user (RiskController ops 21, 16 and 23; docs/pool-orders.md there, "Whoever can move the price").
 *
 * Whoever has the money can move the price of a thin token, so the pool keeps a book of what it lost. When that is more than a fifth of what it has left, or its own position is worth more than half of its
 * money, anybody may close the positions that win from it. This is that anybody; nobody else does it, and what the pool can lose is only bounded if it happens soon: the program fills a mark at the first price that is at least 15 slots younger, and the pushers post every 25 slots or so.
 *
 *   ask      op 21 marks a seat. It cannot trade, drop the mark or take money out while the mark can be filled (150 slots)
 *   settle   op 16 fills it, at the first price that our pushers agreed on at least 15 slots later or at the mark, whichever is worse for the seat; without a fee, the gain is the seat's
 *   two      op 23 closes a long seat against a short one, without the pool and without a fee, while a side is worth more than half of the pool's money. A pool with as many longs as shorts holds nothing and loses
 *            nothing, however far the price runs; but when one side leaves then, it takes its place at that price
 *
 * Nothing is remembered that a restart would lose: whether a seat is marked, and since when, is read from the seat. The pools' accounts are read in every round while they are near the line, else every 30 s.
 */
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Batcher, Item } from "./batch.js";
import type { Acct } from "./chain.js";
import { isOpen, mkt, type Mkt, type Pfl } from "./core.js";
import type { SeatOf } from "./seats.js";
import type { Due } from "./undone.js";
import { STATUS, math, refreshPortfolio, sideOfMarket, unsettledPnl } from "./vendor/core2/index.js";
import { deriveRcPda, deriveTakerRec, isUserMarket } from "./vendor/companions/risk.js";
import { Bucket } from "./budget.js";
import { FORCE_AGAIN, FORCE_AGE, SEAT_SIZE, PUSH_AGE, PUSH_DELAY, PUSH_LIFE } from "./vendor/companions/orders.js";

const P = 1_000_000n, FORCED = 2, DAY = 216_000n, /** the book forgets a tenth of the pool's money a day, and counts at most this long since its last look */ FADE_MOST = 365n * DAY, SLOW_MS = 30_000, STIR_MS = 10_000, /** a mark that no read shows after so many slots was not made */ GONE_SLOTS = 25, /** op 22 waits so long for op 23 after the last pair that was closed, and so long in all */ FIRST_SLOTS = 10, FIRST_MOST = 60, /** seats in one transaction */ ASKS = 8, /** of 16 that are asked for so many were refused before, while others wait */ AGAIN = 2, FILLS = 3, /** marked seats read in one round */ READS = 100, /** pairs for op 23 in one round, for each pool */ PAIRS = 3, /** longest pause after refusals: a pool that is well in this moment can be over its line in the next, and a mark lives for 36 s */ PAUSE_MOST_MS = 2_000, /** of a thousand: over the line for certain (`due`) */ SURE = 1_010;
const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true }), r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false }), most0 = (x: bigint) => (x > 0n ? x : 0n), ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** the pool of one market, as far as this needs it */
export interface PoolOf { market: string; name: string; cfg: PublicKey; lp: PublicKey; relayCfg: PublicKey; source: PublicKey; /** the slot of the newest price that the pushers agreed on, and that price */ priced: bigint; price?: bigint; /** its age, when that is not the slots since then */ age?: bigint }
/** and when no price can fill him and the part of the budget for that is half used up: later, but before 150, when his owner may drop it. Earlier while there is enough: then a second look comes in time too when one is late or gets lost */ const LATE_AGAIN = 134n;
const ageOf = (x: PoolOf, now: bigint): bigint => x.age ?? now - x.priced; /** too old for the owner's own wish. The mark still follows a price that is a little older (75 slots), so somebody who wins is marked and closed on it too (FORCE_AGE), and op 23 takes one of 150 slots */ const late = (x: PoolOf, now: bigint): boolean => ageOf(x, now) > PUSH_AGE;
interface Book { loss: bigint; mark: bigint; slot: bigint; /** units that seats opened here, on each side */ long: bigint; short: bigint }
/** what the pool's account says about its losses: loss @392, the mark and the slot of its last look @400, @408; and what its seats hold: @440, @448 */
export const bookOf = (d: Buffer): Book => ({ loss: d.readBigUInt64LE(392), mark: d.readBigUInt64LE(400), slot: d.readBigUInt64LE(408), long: d.readBigUInt64LE(440), short: d.readBigUInt64LE(448) });
/** settled money of a pool: a loss that is not booked yet comes off, a gain does not count (the program's `freshEquity`) */
export function moneyOf(p: Pfl, m: Mkt): bigint { const l = p.legs.find((x) => mkt(x) === m.key && isOpen(x)), eq = p.capital + p.totalLockedMm; if (!l) return eq; const u = unsettledPnl(m, l); return most0(eq - most0(-u - l.posPnl)); }
/** the same with what the market still owes the pool: ops 21 and 23 count that too (so nobody makes a pool look poor by not settling it) */
export function wealthOf(p: Pfl, m: Mkt): bigint { const l = p.legs.find((x) => mkt(x) === m.key && isOpen(x)), eq = p.capital + p.totalLockedMm; return l ? most0(eq + l.posPnl + unsettledPnl(m, l)) : eq; }
/** how many contracts op 23 may close now: what the larger side holds above half of the pool's money. (As `sideOver` of its client.) */
export function sideOver(b: Pick<Book, "long" | "short">, m: Pick<Mkt, "markPrice" | "oiLong" | "oiShort" | "rawBasisLong" | "rawBasisShort">, wealth: bigint, position: bigint): bigint {
  if (m.markPrice === 0n) return 0n; const held = (units: bigint, oi: bigint, raw: bigint, pool: bigint) => { const n = raw <= oi ? units : (units * oi) / raw, most = most0(oi - most0(pool)); return n < most ? n : most; }, l = held(b.long, m.oiLong, m.rawBasisLong, position), s = held(b.short, m.oiShort, m.rawBasisShort, -position);
  return most0((l > s ? l : s) - ((wealth / 2n) * P) / m.markPrice);
}
/** contracts of a portfolio in this market, long above 0 */
export function sizeOf(p: Pfl, m: Mkt): bigint { const l = p.legs.find((x) => mkt(x) === m.key && isOpen(x)); if (!l) return 0n; const n = math.worth(sideOfMarket(m, l.side), l.rawBasis); return l.side === 1 ? n : -n; }
/** How far the pool is from the line where its winners may be closed: 1,000 = there. `position`: long above 0. (As `lossBook` of its client.) */
export function strain(b: Pick<Book, "loss" | "mark" | "slot">, x: { mark: bigint; slot: bigint; equity: bigint; /** with what the market owes it */ wealth?: bigint; position: bigint }): number {
  const dt = most0(x.slot - b.slot), fade = ((x.equity / 10n) * (dt < FADE_MOST ? dt : FADE_MOST)) / DAY, was = most0(b.loss - fade), gone = b.mark ? x.position * (b.mark - x.mark) : 0n, loss = gone > 0n ? was + ceil(gone, P) : most0(was - -gone / P), size = x.position < 0n ? -x.position : x.position, all = x.wealth ?? x.equity; if (all <= 0n) return size > 0n ? 1e6 : 0;
  return Math.min(1e6, Number(((loss * 5n > ceil(size * x.mark, P) * 2n ? loss * 5n : ceil(size * x.mark, P) * 2n) * 1_000n) / all));
}

type Work = { /** what the pool's position is worth */ size: bigint; items: readonly Item[] };
/** What the pool holds after a close by it of a seat with `size`: it takes no more than the pool has against that seat */
export const given = (pool: bigint, size: bigint): bigint => { if (pool === 0n || pool > 0n === size > 0n) return pool; const n = pool + size; return n > 0n === pool > 0n ? n : 0n; };
/** `places` transactions of `each` items: a third, and at least one, goes to the pools in the order of the list, one for each, first to those that got nothing in this round; the others to the largest pools, as many as they need */
export function share(list: readonly Work[], places: number, each: number): Item[] {
  const left = list.map((x) => ({ size: x.size, at: 0, items: x.items })), out: Item[] = []; let n = 0; const take = (x: (typeof left)[number]) => { out.push(...x.items.slice(x.at, (x.at += each))); n++; }, more = (x: (typeof left)[number]) => x.at < x.items.length;
  for (const x of [...left].sort((a, b) => (b.size > a.size ? 1 : b.size < a.size ? -1 : 0))) while (n < places - Math.max(1, Math.floor(places / 3)) && more(x)) take(x);
  const turn = [...left.filter((x) => !x.at), ...left.filter((x) => x.at)]; while (n < places && left.some(more)) for (const x of turn) if (n < places && more(x)) take(x); return out;
}

/** `n` of the one, `m` of the other, and so on */
const turns = <T>(a: readonly T[], n: number, b: readonly T[], m: number): T[] => { const out: T[] = []; for (let i = 0; i * n < a.length || i * m < b.length; i++) out.push(...a.slice(i * n, (i + 1) * n), ...b.slice(i * m, (i + 1) * m)); return out; };

interface Half { p: { key: string }; /** contracts that it can still give */ left: bigint }
const twoKey = (long: Half, short: Half): string => `two:${long.p.key}:${short.p.key}`;
/** Which seats op 23 closes against each other, the largest first (both lists come sorted), at most PAIRS, until `need` contracts are found. `held` = keys of pairs that were refused and are not due yet: one of the two can not be closed like
 *  this, nobody says which. So each of them is tried with the next one of the other side, but only once in a round, and the other places go to those who were never refused */
export function pairsOf<T extends Half>(longs: readonly T[], shorts: readonly T[], need: bigint, held: ReadonlySet<string>): [T, T][] {
  const out: [T, T][] = [], weak = new Set([...held].flatMap((x) => x.split(":").slice(1))), had = new Set<string>();
  for (const a of longs) for (const b of shorts) {
    if (need <= 0n || out.length >= PAIRS || !a.left) break; const two = [a.p.key, b.p.key]; if (!b.left || held.has(twoKey(a, b)) || two.some((x) => weak.has(x) && had.has(x))) continue;
    const q = [a.left, b.left, need].reduce((u, v) => (u < v ? u : v)); need -= q; a.left -= q; b.left -= q; for (const x of two) had.add(x); out.push([a, b]);
  } return out;
}

export class Winners {
  readonly stats = { asked: 0, filled: 0, pairs: 0 }; /** pools over the line now, for health */ readonly over = new Map<string, string>();
  private readonly books = new Map<string, Book & { readMs: number; /** it is another one than before, and the seats were not read since */ changed: boolean }>();
  /** seats that are marked, or were asked for a moment ago: portfolio -> its pool, since when (null: not seen yet), when we asked, and the bank that showed the mark last */ private readonly marked = new Map<string, { cfg: string; seat: PublicKey; since: bigint | null; asked: number; seen: number; /** the pool's part is filled, and the owner asked to close more himself in this slot: ours to fill too, he could do nothing while the seat was marked */ own?: bigint }>();
  /** what closes that go on while no price can fill them may cost: a quarter of all requests, or a feed that is dead for good would take them all */ private readonly holds: Bucket;
  constructor(readonly o: { program: PublicKey | null; percolator: PublicKey; dex: PublicKey; batch: Batcher; now: () => number; perMin: number }) { this.holds = new Bucket(o.perMin / 4, Math.max(3, Math.min(15, o.perMin / 16)), o.now); }

  /** whose close was filled, and the bank that showed it: his portfolio is read again before he is marked once more (a mark for a seat that holds nothing is refused, and refused ones travel alone) */ private readonly filled = new Map<string, number>();
  /** pools with a side that is too large while op 23 can act: when pairs were closed last, and the contracts of both sides then */ private readonly wideAt = new Map<string, { /** slots that op 22 waited here */ used: number; /** the last look */ seen: number; on: boolean; /** when pairs were closed last. It stands still until op 23 was sent there once: many pools at the same time have to wait for their turn */ last: number; sent: boolean; oi: bigint }>();
  /** Pools that are half way to their line or were a moment ago (`half`), or whose book says that they were (after an outage of ours): in which slot last, and when their seats were read again. Anybody may send op 21, and when the pool is well again right after it nothing else shows the mark. (The price servers stop when nobody fills it) */
  private readonly near = new Map<string, { slot: number; half: boolean; readMs: number }>();
  /** cfgs of pools whose book has changed (as op 21 does) since their seats were read: those are to be read again now, for each pool at most every STIR_MS. `roomy`: the budget is there also for those that only their book speaks of */
  stirred(slot: number, roomy: boolean): Set<string> { const out = new Set<string>(), t = this.o.now(); for (const [k, cfg] of this.pools) { const x = this.near.get(cfg), b = this.books.get(k); if (!x || !b?.changed || t - x.readMs < STIR_MS || (!x.half && !roomy)) continue; b.changed = false; x.readMs = t; out.add(cfg); } for (const [cfg, x] of this.near) if (slot - x.slot > Number(PUSH_LIFE)) this.near.delete(cfg); return out; }
  /** the slot in which something was last sent for a pool */ private readonly turn = new Map<string, number>();
  /** is he marked, or a wish left there that this fills? */ marks(portfolio: string): boolean { return this.marked.has(portfolio); }
  /** A seat is marked already, by whomever (this keeper before a restart, somebody else): its owner can do nothing until it is filled, so that is ours to do also when its pool is well again */
  found(portfolio: string, seat: SeatOf, since: bigint, bank: number): void { if (!this.marked.has(portfolio)) this.marked.set(portfolio, { cfg: seat.cfg, seat: seat.seat, since, asked: bank, seen: bank }); }
  /** the newest slot was wrong, it is `slot`: nothing here is from after it */
  reset(slot: number): void { for (const x of this.marked.values()) { x.seen = Math.min(x.seen, slot); x.asked = Math.min(x.asked, slot); } for (const [k, n] of this.filled) if (n > slot) this.filled.set(k, slot); for (const x of this.wideAt.values()) if (x.seen > slot) { x.used = 0; x.seen = slot; x.last = Math.min(x.last, slot); } for (const [k, n] of this.turn) if (n > slot) this.turn.set(k, slot); for (const x of this.near.values()) x.slot = Math.min(x.slot, slot); }
  /** markets with a mark that can be filled now */
  forced(slot: number): Set<string> { const cfgs = new Set([...this.marked.values()].filter((x) => x.since !== null && x.own === undefined && BigInt(slot) <= x.since + PUSH_LIFE).map((x) => x.cfg)); return new Set(cfgs.size ? [...this.pools].filter(([, cfg]) => cfgs.has(cfg)).map(([k]) => k) : []); } private readonly pools = new Map<string, string>();
  /** something is on its way: the rounds stay fast. (Not for a mark that nothing can fill now: its market ended, or no price comes) */ busy = false;
  /** `must` for every round, `may` only where there is room */
  wants(pools: readonly PoolOf[], markets: ReadonlyMap<string, Mkt>, rows: ReadonlyMap<string, { p: Pfl; lost?: boolean }>, slot: number): { must: PublicKey[]; may: PublicKey[] } {
    const must: PublicKey[] = [...this.marked.values()].sort((a, b) => Number(a.own !== undefined) - Number(b.own !== undefined) || Number(a.since !== null) - Number(b.since !== null) || a.seen - b.seen /* (in turns) */).slice(0, READS).map((x) => x.seat), may: PublicKey[] = [...this.filled.keys()].slice(0, READS).map((k) => new PublicKey(k)), t = this.o.now(), names = new Set(pools.map((x) => x.market)), /** pools with a side that is too large or nearly so */ large = new Set<string>(); for (const k of this.books.keys()) if (!names.has(k)) this.books.delete(k); for (const k of this.over.keys()) if (!names.has(k)) this.over.delete(k);
    for (const x of pools) { const m = markets.get(x.market); if (!m || !isUserMarket(m) || m.status !== STATUS.ACTIVE || m.activeLegs === 0n) continue; const b = this.books.get(x.market), wide = this.wide(x, m, rows), half = this.strainOf(x, m, rows, slot) >= 500, cfg = x.cfg.toBase58(); if (wide) large.add(x.market); const lp = half ? undefined : rows.get(x.lp.toBase58())?.p, was = this.near.get(cfg); if (half || (b && lp && b.loss * 10n >= wealthOf(lp, m)) || (b && BigInt(slot) <= b.slot + PUSH_LIFE) /* (well again right after it was over its line, by its size: somebody may have marked a seat in between) */) this.near.set(cfg, { readMs: was?.readMs ?? -Infinity, slot, half: half || (was?.half ?? false) }); (!b || t - b.readMs >= SLOW_MS || half || wide || this.near.get(cfg)?.half ? must : may).push(x.cfg, x.lp); }
    const lost = new Set([...this.over.keys(), ...this.wideAt.keys(), ...large]); if (lost.size + this.marked.size) { let n = 0; for (const [k, r] of rows) if (r.lost && n < READS && (this.marked.has(k) || r.p.legs.some((l) => isOpen(l) && lost.has(mkt(l))))) { must.push(new PublicKey(k)); n++; } } /* (the last list did not show them: gone, or the list was short. They are not asked for until they were read) */
    return { must, may };
  }
  /** a side is worth more than two fifths of the pool's money: op 23 may be due soon */
  private wide(x: PoolOf, m: Mkt, rows: ReadonlyMap<string, { p: Pfl }>): boolean { const lp = rows.get(x.lp.toBase58())?.p; if (!lp) return false; const n = sizeOf(lp, m), l = m.oiLong - most0(n), s = m.oiShort - most0(-n); return (l > s ? l : s) * m.markPrice * 5n >= wealthOf(lp, m) * P * 2n; }
  private strainOf(x: PoolOf, m: Mkt, rows: ReadonlyMap<string, { p: Pfl }>, slot: number): number { const b = this.books.get(x.market), lp = rows.get(x.lp.toBase58())?.p; return b && lp ? strain(b, { mark: m.markPrice, slot: BigInt(slot), equity: moneyOf(lp, m), wealth: wealthOf(lp, m), position: sizeOf(lp, m) }) : 0; }
  use(read: ReadonlyMap<string, Acct | null>, pools: readonly PoolOf[], slot: number): void {
    const { program } = this.o; if (!program) return; this.pools.clear(); for (const x of pools) { this.pools.set(x.market, x.cfg.toBase58()); const a = read.get(x.cfg.toBase58()); if (a && a.owner.equals(program) && a.data.length >= 456) { const was = this.books.get(x.market), b = bookOf(a.data); this.books.set(x.market, { ...b, readMs: this.o.now(), changed: was !== undefined && (was.changed || was.slot !== b.slot || was.loss !== b.loss || was.mark !== b.mark) }); } }
    for (const [k, x] of this.marked) {
      const a = read.get(x.seat.toBase58()); if (a === undefined || (a && a.slot < x.seen)) continue; /* (a node that is behind does not know the mark) */ const on = a && a.owner.equals(program) && a.data.length === SEAT_SIZE && a.data[6] === FORCED ? a.data.readBigUInt64LE(128) : null;
      if (on !== null) { if (x.since === null) { this.o.batch.landed(`ask:${k}`); this.stats.asked++; } if (x.own !== undefined) { delete x.own; this.o.batch.landed(`fill:${k}`); } /* (marked again, by somebody else) */ if (x.since !== null && on !== x.since) this.o.batch.landed(`ask:${k}`); /* (it goes on) */ x.since = on; x.seen = a!.slot; } else if (x.since !== null) { const own = a && a.owner.equals(program) && a.data.length === SEAT_SIZE && a.data[6] === 1 ? a.data.readBigUInt64LE(128) : undefined; /* (an own wish of his may be left) */ if (x.own === undefined) { this.stats.filled++; this.filled.set(k, a?.slot ?? slot); } if (x.own === undefined || own !== x.own) this.o.batch.landed(`fill:${k}`); if (own !== undefined) { x.own = own; x.seen = a!.slot; } else this.marked.delete(k); } else if (slot - x.asked >= GONE_SLOTS) this.marked.delete(k);
    }
  }

  /** the pools where something may be due, those served longest ago first, and the seats on each */
  private look(pools: readonly PoolOf[], markets: ReadonlyMap<string, Mkt>, rows: ReadonlyMap<string, { p: Pfl; slot: number; none?: boolean; lost?: boolean }>, seat: (p: Pfl) => SeatOf | null, slot: number) {
    const by = new Map(pools.map((x) => [x.market, x])), list: { x: PoolOf; m: Mkt; size: bigint; over: boolean; /** over it by a hundredth: nothing that is rounded matters */ sure: boolean; /** contracts for op 23 */ two: bigint; /** its book was not read yet, and a side is large */ dark: boolean }[] = [], ends = new Set([...this.marked.values()].map((x) => x.cfg)), cfgs = new Set([...by.values()].map((x) => x.cfg.toBase58()));
    for (const x of by.values()) { const m = markets.get(x.market), lp = rows.get(x.lp.toBase58())?.p; if (!m || !lp || !isUserMarket(m) || m.status !== STATUS.ACTIVE) { this.over.delete(x.market); continue; } const n = this.strainOf(x, m, rows, slot), size = sizeOf(lp, m), over = n > 1_000 && size !== 0n; if (over) this.over.set(x.market, `the pool of ${x.name} lost too much or holds too much (${(n / 10).toFixed(0)} % of the line): the positions that win from it are closed`); else this.over.delete(x.market); const b = this.books.get(x.market), all = wealthOf(lp, m), more = b ? sideOver(b, m, all, size) : 0n, /** (not for less than half a percent of its money) */ two = more * m.markPrice * 200n > all * P ? more : 0n; const dark = !b && this.wide(x, m, rows); if (over || two > 0n || dark || ends.has(x.cfg.toBase58())) list.push({ x, m, size, over, sure: n > SURE, two, dark }); }
    const worth = (x: { m: Mkt; size: bigint }) => (x.size < 0n ? -x.size : x.size) * x.m.markPrice, last = (x: { x: PoolOf }) => this.turn.get(x.x.market) ?? 0; list.sort((a, b) => last(a) - last(b) || (worth(b) > worth(a) ? 1 : worth(b) < worth(a) ? -1 : 0)); for (const k of this.turn.keys()) if (!by.has(k)) this.turn.delete(k);
    const at = new Map(list.map((l) => [l.x.market, [] as { p: Pfl; size: bigint; seat: SeatOf; slot: number }[]])), /** `market/1` for the longs, `/2` for the shorts: somebody there whose seat is not known yet (after a restart, those near their line are read first) */ blind = new Set<string>(); if (list.length) for (const { p, none, lost, slot: read } of rows.values()) if (!none && !lost /* (he left a moment ago) */ && read > (this.filled.get(p.key) ?? -1)) for (const l of p.legs) { const to = at.get(mkt(l)), x = by.get(mkt(l)); if (!to || !isOpen(l) || p.key === x!.lp.toBase58()) continue; const s = seat(p); if (!s) blind.add(`${x!.market}/${l.side === 1 ? 1 : 2}`); else if (s.cfg === x!.cfg.toBase58()) to.push({ p, size: sizeOf(p, markets.get(mkt(l))!), seat: s, slot: read }); }
    return { list, at, by, cfgs, blind };
  }
  /** What is due and not done, by the names of undone.ts: a winner that is not marked, a mark that can be filled, a side over half of the pool's money by more than a twentieth of it. While no young price is there the program refuses all of it: then only winners of a pool that is past its stop are told, whoever is to blame, since the pool can not be protected) */
  due(pools: readonly PoolOf[], markets: ReadonlyMap<string, Mkt>, rows: ReadonlyMap<string, { p: Pfl; slot: number; none?: boolean; lost?: boolean }>, seat: (p: Pfl) => SeatOf | null, slot: number): Due[] {
    const out: Due[] = [], now = BigInt(slot); if (!this.o.program) return out; const { list, at, blind } = this.look(pools, markets, rows, seat, slot); this.wide23(list, at, slot, blind);
    for (const { x, m, size, sure, two } of list) {
      const seats = at.get(x.market)!, market = x.market, lp = rows.get(x.lp.toBase58())!.p, no = ageOf(x, now) > PUSH_LIFE;
      if (!no && two * m.markPrice * 20n > wealthOf(lp, m) * P && [1n, -1n].every((s) => seats.some((y) => y.size * s > 0n))) out.push({ what: `two/${market}`, market });
      for (const s of seats) { const on = this.marked.get(s.p.key), since = on?.since, live = since != null && on!.own === undefined && now <= since + PUSH_LIFE; if (live && ageOf(x, now) <= FORCE_AGE) { if (x.priced >= since + PUSH_DELAY) out.push({ what: `forced/${s.p.key}`, market }); } else if (sure && s.size !== 0n && s.size > 0n !== size > 0n) out.push({ what: `winner/${s.p.key}`, market }); }
    } return out;
  }
  /** markets with somebody who is marked and not filled yet, as of the last plan */ private readonly waiting = new Set<string>();
  /** somebody there is marked and not filled yet, or the program refused a mark, a fill or a pair because the price is too old */ old(market: string, slot: number): boolean { return this.waiting.has(market) || this.o.batch.old(market, slot); }
  private wide23(list: readonly { x: PoolOf; m: Mkt; two: bigint; dark?: boolean }[], at: ReadonlyMap<string, readonly { size: bigint }[]>, slot: number, blind: ReadonlySet<string> = new Set()): void { const now = new Map(list.filter((l) => (l.two > 0n || l.dark) && [1n, -1n].every((s) => blind.has(`${l.x.market}/${s > 0n ? 1 : 2}`) || at.get(l.x.market)!.some((y) => y.size * s > 0n))).map((l) => [l.x.market, { oi: l.m.oiLong + l.m.oiShort, no: ageOf(l.x, BigInt(slot)) > PUSH_LIFE }] as const)); for (const [k, x] of this.wideAt) if (!now.has(k)) { if (slot - x.seen >= FIRST_MOST) this.wideAt.delete(k); else x.on = false; }
    // (well for a moment and too large again: the slots that it had already still count, or somebody who closes and opens a little keeps op 22 away for good)
    // (with a price that is too old for op 23, but not for op 22, its time does not run: the pool takes nothing over until then)
    for (const [k, { oi, no }] of now) { const x = this.wideAt.get(k); if (!x) { this.wideAt.set(k, { used: 0, seen: slot, on: true, last: slot, sent: false, oi }); continue; } if (no) { x.on = true; x.seen = x.last = slot; continue; } if (x.on) { if (!x.sent || slot - x.last < FIRST_SLOTS) x.used += slot - x.seen; } else { x.on = true; x.last = slot; x.oi = oi; } x.seen = slot; if (!x.sent) x.last = slot; if (oi * 100n <= x.oi * 99n) { x.last = slot; x.oi = oi; } }
  }
  /** Op 23 goes before op 22: when shorts are closed against the pool while its longs are still too many, the pool takes their place, with up to 3.8 times its money. So op 22 waits for op 23 while pairs are closed (many small seats take many rounds), but only this long: a pair that is refused keeps nobody in, nor does one who opens again and again */
  first23(market: string, slot: number): boolean { const x = this.wideAt.get(market); return x !== undefined && x.on && slot - x.last < FIRST_SLOTS && x.used < FIRST_MOST; }

  /** `most` = transactions, two thirds of them for the pools with the largest position (`share`), the rest in turn: whoever was served longest ago first. So neither many small pools of others nor many large ones keep one waiting. In each the largest seats first */
  plan(pools: readonly PoolOf[], markets: ReadonlyMap<string, Mkt>, rows: ReadonlyMap<string, { p: Pfl; slot: number; none?: boolean; lost?: boolean }>, seat: (p: Pfl) => SeatOf | null, slot: number, most = 6, /** nothing more urgent needs the budget now */ room = true): Item[] {
    this.busy = false; this.waiting.clear(); const /** closes that only go on: no reason for a faster pace */ idle = new Set<string>(), program = this.o.program, now = BigInt(slot), asks: Work[] = [], fills: Work[] = [], twos: Work[] = []; if (!program) return []; const { list, at, by, cfgs } = this.look(pools, markets, rows, seat, slot), worth = (x: { m: Mkt; size: bigint }) => (x.size < 0n ? -x.size : x.size) * x.m.markPrice;
    for (const [k, n] of this.filled) { const r = rows.get(k); if (!r || r.none || r.slot > n) this.filled.delete(k); }
    const held = new Set([...at.values()].flatMap((l) => l.map((s) => s.p.key))); for (const [k, x] of this.marked) if (!held.has(k) && !this.filled.has(k) && slot - x.asked >= (cfgs.has(x.cfg) ? GONE_SLOTS : 10 * GONE_SLOTS)) this.marked.delete(k); // (no position any more, or a market that ends: nothing to fill)
    for (const { x, m, size, over, two } of list) {
      /** what the pool holds after the fills before this one in its transaction */ let left = size;
      const seats = at.get(x.market)!.sort((a, b) => { const d = (b.size < 0n ? -b.size : b.size) - (a.size < 0n ? -a.size : a.size); return d > 0n ? 1 : d < 0n ? -1 : 0; }), ask: Item[] = [], fill: Item[] = [], refused = (key: string) => this.o.batch.refusals(key) > 0, /** the program takes no older price */ young = !late(x, now), fresh = (portfolio: PublicKey) => refreshPortfolio(this.o.percolator, { dex: this.o.dex, portfolio, markets: [new PublicKey(x.market)] }), base = { own: true, quick: true, maxPauseMs: PAUSE_MOST_MS };
      for (const s of seats) {
        const k = s.p.key, on = this.marked.get(k), portfolio = new PublicKey(k), rec = deriveTakerRec(program, x.cfg, portfolio)[0], /** the seat itself says so: a mark that was refused or got lost keeps nobody from being asked for again */ live = on?.since != null && on.own === undefined && now <= on.since + PUSH_LIFE, close = (part = false) => ({ ...base, key: `fill:${k}`, group: `fill:${x.market}`, market: x.market, text: `${x.name} ${k.slice(0, 6)}… against the pool`, ixs: [...((refused(`fill:${k}`) ? size : left) !== 0n ? [fresh(x.lp)] : []) /* (the Core refuses a refresh with a market where the pool holds nothing: the last winner stayed marked, and nobody could fill him; and the first one in a transaction can take all that it holds) */, fresh(portfolio), settleClose(program, x, { percolator: this.o.percolator, dex: this.o.dex, portfolio, seat: s.seat.seat, rec }, part)] });
        const wins = over && s.size !== 0n && s.size > 0n !== size > 0n, fits = ageOf(x, now) <= FORCE_AGE; if (live || on?.since === null) { this.waiting.add(x.market); if (fits || (wins && ageOf(x, now) <= PUSH_LIFE)) this.busy = true; }
        if (live) { if (fits && x.priced >= on!.since! + PUSH_DELAY && this.o.batch.ready(`fill:${k}`, slot)) { fill.push(close(this.o.batch.refusals(`fill:${k}`) % 2 === 1)); /* (refused: next time only the pool's part, so that no wish of his own can be in the way; then all again) */ if (!refused(`fill:${k}`)) left = given(left, s.size); continue; } /* (nothing filled him: his close must not end while the pool is past its stop, or whoever holds the price lets the pushers agree only in the 15 slots after each mark. Also when no price comes for long: else he only has to wait until we stop) */ if (!wins || now < on!.since! + (fits || this.holds.fill >= 0.5 ? FORCE_AGAIN[0] : LATE_AGAIN)) continue; }
        if (on?.own !== undefined) {
          const key = `fill:${k}`; if (now > on.own + PUSH_LIFE) this.marked.delete(k); /* (no price fills it any more: its owner drops it) */
          else if (young && x.priced >= on.own + PUSH_DELAY && this.o.batch.ready(key, slot)) { fill.push({ ...close(), quick: false, maxPauseMs: 10_000 }); continue; } /* (107 as long as the pool has no room for more: no fault, and not asked for in every round) */
          else if (!wins || !fits) continue; /* (a wish that can not be filled now, further than a tenth from the mark or refused a moment ago, keeps nobody in who wins from a pool past its stop: he is marked again, and his wish stays beside it with its own time) */
        }
        if (!live && on?.since != null && on.own === undefined && (!over || !fits)) this.marked.delete(k); /* (nobody filled it in time, and the pool is well again: his owner can drop it; or no price comes that could fill it) */ if (!wins || (!fits && !live) || !this.o.batch.ready(`ask:${k}`, slot)) continue; if (live && !fits) { if (!room || this.holds.level < 1 / ASKS) continue; this.holds.take(1 / ASKS); idle.add(`ask:${k}`); }
        ask.push({ ...base, key: `ask:${k}`, group: `ask:${x.market}`, market: x.market, text: `${x.name} ${k.slice(0, 6)}… wins from a pool that lost too much`, ixs: [new TransactionInstruction({ programId: program, data: Buffer.from([21]), keys: [w(x.cfg), r(new PublicKey(x.market)), r(x.lp), w(s.seat.seat), r(portfolio), w(rec)] })] });
      }
      const value = worth({ m, size }), had = (i: Item) => this.o.batch.refusals(i.key) > 0, /** (each of those who were refused needs a transaction of his own) */ mix = (l: Item[], n: number, again: number) => { const no = l.filter(had), yes = l.filter((i) => !had(i)); return yes.length && no.length ? turns(yes, n, no, again) : l; }; asks.push({ size: value, items: mix(ask, 2 * ASKS - AGAIN, AGAIN) }); fills.push({ size: value, items: mix(fill, 2 * FILLS - 1, 1) });
      // the largest long seat with the largest short one, as many pairs as it takes. The program sees how much there is to close when it lands, and never closes more
      const side = (s: bigint) => seats.filter((y) => y.size * s > 0n).map((y) => ({ ...y, left: y.size * s })), longs = side(1n), shorts = side(-1n), pair: Item[] = [], need = ageOf(x, now) <= PUSH_LIFE ? two : 0n;
      for (const [a, b] of pairsOf(longs, shorts, need, new Set(need > 0n ? this.o.batch.held("two:", slot) : []))) {
        const key = twoKey(a, b), sent = this.o.batch.sentAt(key), ready = this.o.batch.ready(key, slot);
        if (sent !== null && a.slot > sent + 1 && b.slot > sent + 1) { this.o.batch.landed(key); this.stats.pairs++; } /* (read since then: these are their sizes now) */ if (!ready && !this.o.batch.ready(key, slot)) continue;
        pair.push({ own: true, quick: true, maxPauseMs: 60_000, key, group: `two:${x.market}`, market: x.market, text: `${x.name} ${a.p.key.slice(0, 6)}… against ${b.p.key.slice(0, 6)}…: a side is worth more than half of the pool`, ixs: [closeTwo(program, x, this.o, a, b)] });
      }
      twos.push({ size: two * m.markPrice, items: pair });
    }
    // fills first; each kind has a third for certain, and what one does not need is for the others: when a whole market rises twenty pools need op 23 at once, and nothing else is due
    const n = Math.max(2, Math.floor(most / 3)), need = (l: readonly Work[], each: number) => l.reduce((a, x) => a + Math.ceil(x.items.length / each), 0), a = Math.min(n, need(asks, ASKS)), b = Math.min(n, need(twos, PAIRS)), f = Math.min(Math.max(1, most - a - b), need(fills, FILLS)), two = Math.min(Math.max(b, most - f - a), need(twos, PAIRS)), ask = Math.min(Math.max(a, most - f - two), need(asks, ASKS)), out = [...share(fills, f, FILLS), ...share(asks, ask, ASKS), ...share(twos, two, PAIRS)]; for (const i of out) this.turn.set(i.group.slice(i.group.indexOf(":") + 1), slot); if (out.some((i) => !idle.has(i.key))) this.busy = true; return out;
  }
  /** Only what the node took or the program refused was asked for (else he was looked for, and nobody had marked him). Op 23 had its turn when the node took one or the program refused it (not when nothing could be sent). A seat that was asked for is looked for from now on, also when that was refused: maybe somebody else was faster. He is asked for again after 8 slots without a mark */
  sent(items: readonly Item[], seat: (portfolio: string) => SeatOf | null, slot: number): void { for (const i of items) if (this.o.batch.sentAt(i.key) === null && !this.o.batch.refusals(i.key)) continue; else if (i.key.startsWith("ask:")) { const k = i.key.slice(4), s = seat(k), x = this.marked.get(k); if (x?.since != null && x.own === undefined && BigInt(slot) <= x.since + PUSH_LIFE) x.asked = slot; /* (it goes on: he stays marked) */ else if (s) this.marked.set(k, { ...s, since: null, asked: slot, seen: 0 }); } else if (i.key.startsWith("two:")) { const x = this.wideAt.get(i.group.slice(4)); if (x) x.sent = true; } }
}

/** op 23, the accounts of op 22 with a long seat and then a short one: `[rcfg W, percolator, dex, market W, lp W, rcPda, relayCfg, price, (portfolio W, seat W, record W) x 2]`, data `[23]` */
function closeTwo(program: PublicKey, x: PoolOf, o: { percolator: PublicKey; dex: PublicKey }, ...seats: { p: Pfl; seat: SeatOf }[]): TransactionInstruction {
  return new TransactionInstruction({ programId: program, data: Buffer.from([23]), keys: [w(x.cfg), r(o.percolator), r(o.dex), w(new PublicKey(x.market)), w(x.lp), r(deriveRcPda(program, x.cfg)[0]), r(x.relayCfg), r(x.source), ...seats.flatMap((s) => { const k = new PublicKey(s.p.key); return [w(k), w(s.seat.seat), w(deriveTakerRec(program, x.cfg, k)[0])]; })] });
}

/** `[rcfg W, percolator, dex, market W, lp W, rcPda, portfolio W, seat W, record W, relayCfg, price]`, data `[16]`, or `[16, 1]`: of a close by the pool only the pool's part, the owner's own wish stays */
export function settleClose(program: PublicKey, x: PoolOf, s: { percolator: PublicKey; dex: PublicKey; portfolio: PublicKey; seat: PublicKey; rec: PublicKey }, part = false): TransactionInstruction {
  return new TransactionInstruction({ programId: program, data: Buffer.from(part ? [16, 1] : [16]), keys: [w(x.cfg), r(s.percolator), r(s.dex), w(new PublicKey(x.market)), w(x.lp), r(deriveRcPda(program, x.cfg)[0]), w(s.portfolio), w(s.seat), w(s.rec), r(x.relayCfg), r(x.source)] });
}
