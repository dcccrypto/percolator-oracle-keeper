/**
 * rewrite/wishes.ts — closes that the owners of seats asked for on the chain themselves (RiskController op 15): the way out when our price servers are away. Anybody may fill one (op 16), at the first price of our pushers that is at least
 * 15 slots younger; nobody else does.
 *
 * A wish ends after 150 slots, so every seat with a position is read once in half of that time, 100 in a request, by those who were read longest ago. (A list of all seats with a wish would be one request, but one that free nodes hardly answer.) When there are more seats than
 * the reads may cost, half of the places go to the largest, and health says so (`late`). With less than 240 requests a minute these reads come out of what closings need: there the websocket names the wishes (`tell`) and one read in twenty requests checks it. When it is silent, or a read finds a wish that it did not name, all are read again. A wish costs a stranger next to nothing, so these are kept apart from what the pool closes (winners.ts): a list of their own, last of all, from a budget of their own: one transaction in a round while others are closed, and up to half of all requests when nobody has to be. Whoever has no position is left out, and so is
 * one that the program refused a moment ago; the places go to the largest and to those who wait longest, in turns. First to those whom we did not serve in the last ten minutes: a wish can end without a close (it is for one contract, or somebody fills it just before we land), so whoever asks again and
 * again would take every place at no cost. Those go after them, and alone, so that they spoil nobody's transaction. One whose worst price does not hold now waits for a better one and goes last: op 16 would only end it.
 */
import { PublicKey } from "@solana/web3.js";
import type { Batcher, Item } from "./batch.js";
import { Bucket } from "./budget.js";
import type { Acct } from "./chain.js";
import { isOpen, mkt, type Mkt, type Pfl } from "./core.js";
import type { SeatOf } from "./seats.js";
import { PUSH_AGE, PUSH_DELAY, PUSH_LIFE, seatFields } from "./vendor/companions/orders.js";
import { deriveTakerRec, isUserMarket } from "./vendor/companions/risk.js";
import { STATUS, refreshPortfolio } from "./vendor/core2/index.js";
import { given, settleClose, sizeOf, type PoolOf } from "./winners.js";

const /** seats in one read */ MOST = 100, /** in one transaction */ FILLS = 3, /** whoever was served and still has a position comes after the others for so long */ AGAIN_FILL_MS = 600_000, /** a wish that ends in so many slots goes alone: when it is over before it lands, the whole transaction fails */ LAST_SLOTS = 12n, /** and in the last of these none is sent: it would be over when it lands */ OVER_SLOTS = 3n, /** one whose worst price does not hold has until so many slots before its end to be filled at a better one; then we end it, so that its owner is free */ ENDS_SLOTS = 50n, /** health names those who could be filled for longer than this, and those whose wish ended like that in the last minute */ UNFILLED_MS = 12_000, /** so long a wish lives at the least: devnet made a slot in 216 ms at its fastest */ LIFE_MS = Number(PUSH_LIFE) * 216;
const /** nobody waits longer for his read: the other half of a wish's life is for a younger price and the transaction */ TURN_MS = 16_000, /** and while somebody has to be closed or there is little room */ BUSY_MS = 20_000, /** nobody is read again before that only because there is a place left */ AGAIN_MS = 10_000, /** of the budget for these reads (a fifth), two thirds of it while others are busy */ SHARE = 5, /** health names those who wait longer */ LATE_MS = 25_000, /** with fewer requests a minute the websocket is believed */ SMALL = 240, /** then a read is one of so many requests, and one of three times as many while others are busy */ CHECK = 20, /** a wish that is older than this in a read was not named by the websocket, and will not be */ DEAF_SLOTS = 12n;
export interface Wish { cfg: string; seat: PublicKey; /** the worst price he takes, 0: any */ worst: bigint; /** the slot in which he asked */ own: bigint; /** when we heard of it */ ms: number }

export class Wishes {
  readonly stats = { looks: 0, filled: 0, told: 0 }; private lookMs = -Infinity; private readMs: number; /** the websocket named the last wish that we know of */ private hears = true; private trusts = false; /** the first bank that we read: older wishes were not to be named */ private from = -1n; private readonly eyes: Bucket; /** portfolio -> when its seat was read for this last, and the bank of the answer */ private readonly seen = new Map<string, { ms: number; slot: number }>();
  /** portfolio -> what its owner asked for, as far as we know */ readonly of = new Map<string, Wish>(); /** everybody with a position and a seat -> since when he waits for a read */ private since = new Map<string, number>(); /** portfolio -> when we sent for him last */ private readonly served = new Map<string, number>(); /** first wishes that can be filled, since when */ private readonly open = new Map<string, { own: bigint; ms: number }>(); /** when such a one ended, and nobody had filled it */ private ended: number[] = [];
  constructor(readonly o: { program: PublicKey | null; percolator: PublicKey; dex: PublicKey; batch: Batcher; now: () => number; perMin: number }) { this.readMs = o.now(); this.eyes = new Bucket(o.perMin / SHARE, Math.max(2, o.perMin / SHARE / 3), o.now); }
  /** The seats to read now, at most 100 for each request: whoever would wait too long if it were left to the next call, and in the places that are left those who were read longest ago */
  wants(rows: ReadonlyMap<string, { p: Pfl; none?: boolean; lost?: boolean }>, markets: ReadonlyMap<string, Mkt>, seat: (p: Pfl) => SeatOf | null, busy = false, /** the websocket lives */ told = false, /** closings need the rest of the budget */ tight = false): { portfolio: string; seat: PublicKey }[] {
    if (!this.o.program) return []; const t = this.o.now(), list: { portfolio: string; seat: PublicKey; size: bigint; ms: number }[] = [], turn = busy ? BUSY_MS : TURN_MS, next = Math.min(turn / 2, t - this.lookMs), since = new Map<string, number>(); this.lookMs = t; for (const k of this.seen.keys()) if (!rows.has(k)) this.seen.delete(k); for (const [k, x] of this.of) if (!rows.has(k) && t - x.ms > 2 * LIFE_MS) this.of.delete(k); /* (the websocket can name somebody whose account is not listed yet) */
    for (const [k, r] of rows) {
      if (r.none) continue; const l = r.lost ? undefined : r.p.legs.find(isOpen), m = l && markets.get(mkt(l)), n = m && isUserMarket(m) ? sizeOf(r.p, m) : 0n; if (n === 0n && !this.of.has(k)) continue; /* (whose wish is known is read until it is gone) */
      const s = seat(r.p), ms = this.seen.get(k)?.ms ?? -Infinity; if (!s) continue; since.set(k, Math.max(ms, this.since.get(k) ?? t)); list.push({ portfolio: k, seat: s.seat, size: n === 0n ? 0n : (n < 0n ? -n : n) * m!.markPrice, ms });
    }
    this.since = since; this.trusts = told && this.hears && this.o.perMin < SMALL; const old = (l: typeof list) => l.filter((x) => t - x.ms >= AGAIN_MS).sort((a, b) => (a.ms < b.ms ? -1 : a.ms > b.ms ? 1 : 0));
    if (this.trusts) { if (tight || t - this.readMs < ((busy ? 3 : 1) * CHECK * 60_000) / this.o.perMin) return []; const l = old(list).slice(0, MOST); if (l.length) { this.readMs = t; this.stats.looks++; } return l; }
    const due = list.filter((x) => t - x.ms + next > turn), cost = busy ? 1.5 : 1, parts = Math.min(Math.ceil(due.length / MOST), Math.floor(this.eyes.level / cost)); if (parts < 1) return []; this.eyes.take(parts * cost); this.readMs = t; this.stats.looks += parts;
    const places = parts * MOST, large = due.length > places ? [...due].sort((a, b) => (b.size > a.size ? 1 : b.size < a.size ? -1 : 0)).slice(0, places / 2) : [], had = new Set(large); return [...large, ...old(list.filter((x) => !had.has(x))).slice(0, places - large.length)];
  }
  /** the websocket shows a seat whose owner asked for a close. (No read of it: whatever it says, the next read counts) */
  tell(seat: PublicKey, a: Acct): void { try { const s = seatFields(this.o.program!, a), k = s.portfolio.toBase58(); if (!s.asked || s.forced || s.ownSlot > BigInt(a.slot)) return; this.stats.told++; this.hears = true; if ((this.of.get(k)?.own ?? -1n) < s.ownSlot) this.of.set(k, { cfg: s.rcfg.toBase58(), seat, worst: s.askWorst, own: s.ownSlot, ms: this.o.now() }); } catch { /* no seat */ } }
  /** what health says when seats wait so long for a read that a wish could end before anybody saw it */
  late(): string[] { return [this.unseen(), this.unfilled()].filter((x) => x !== null); }
  private unfilled(): string | null {
    const t = this.o.now(), l = [...this.open.values()].map((x) => t - x.ms).filter((ms) => ms >= UNFILLED_MS); this.ended = this.ended.filter((ms) => t - ms < 60_000); return l.length + this.ended.length ? `closes that owners asked for on the chain wait for us: ${l.length} for up to ${Math.round(Math.max(0, ...l) / 1_000)} s, and ${this.ended.length} ended unfilled in the last minute. Anybody can fill them (op 16)` : null;
  }
  private unseen(): string | null {
    if (this.trusts) return null; const t = this.o.now(); let n = 0, most = 0; for (const [k, x] of this.since) { const ms = t - Math.max(x, this.seen.get(k)?.ms ?? 0); if (ms > LATE_MS) { n++; most = Math.max(most, ms); } }
    return n ? `closes that owners ask for on the chain can end before they are seen: ${n} of ${this.since.size} seats were not read for up to ${Math.round(most / 1_000)} s, and such a close lives for ${Math.round(LIFE_MS / 1_000)} s. More than ${this.o.perMin} requests a minute, or fewer seats for this keeper` : null;
  }
  /** `slot`: the bank of the answer */
  use(asked: readonly { portfolio: string; seat: PublicKey }[], read: ReadonlyMap<string, Acct | null>, slot: number): void {
    if (this.from < 0n) this.from = BigInt(slot); for (const { portfolio: k, seat } of asked) {
      const a = read.get(seat.toBase58()); if (a === undefined || slot < (this.seen.get(k)?.slot ?? 0)) continue; /* (a node that is behind) */ this.seen.set(k, { ms: this.o.now(), slot }); let own: Wish | undefined;
      if (a) try { const s = seatFields(this.o.program!, a); if (s.asked && !s.forced && s.portfolio.toBase58() === k) own = { cfg: s.rcfg.toBase58(), seat, worst: s.askWorst, own: s.ownSlot, ms: this.o.now() }; } catch { /* no seat */ }
      const had = this.of.get(k); if (had && BigInt(slot) < had.own) continue; /* (a read from before he asked) */ if (own && had?.own !== own.own && own.own > this.from && BigInt(slot) - own.own > DEAF_SLOTS) this.hears = false; if (had && had.own !== own?.own) { if (this.o.batch.sentAt(`wish:${k}`) !== null) this.stats.filled++; this.o.batch.landed(`wish:${k}`); } if (own) this.of.set(k, own); else this.of.delete(k);
    }
  }
  /** `most` = transactions */
  plan(pools: readonly PoolOf[], markets: ReadonlyMap<string, Mkt>, rows: ReadonlyMap<string, { p: Pfl; none?: boolean; lost?: boolean }>, slot: number, /** the pool closes him, and winners.ts fills his own wish with it or after it */ marked: (portfolio: string) => boolean = () => false, most = 1): Item[] {
    const { program, percolator, dex, batch } = this.o; if (!program) return []; const t = this.o.now(), now = BigInt(slot), can = new Set<string>(), by = new Map(pools.map((x) => [x.cfg.toBase58(), x])), list: { k: string; w: Wish; x: PoolOf; m: Mkt; size: bigint; n: bigint; again: boolean; no: boolean }[] = []; for (const [k, ms] of this.served) if (t - ms >= AGAIN_FILL_MS) this.served.delete(k);
    for (const [k, w] of this.of) {
      const x = by.get(w.cfg), m = x && markets.get(x.market), r = rows.get(k); if (!x || !m || !r || marked(k) || r.none || r.lost || !isUserMarket(m) || m.status !== STATUS.ACTIVE || (x.age ?? now - x.priced) > PUSH_AGE || x.priced < w.own + PUSH_DELAY || now + OVER_SLOTS > w.own + PUSH_LIFE) continue;
      const n = sizeOf(r.p, m), size = (n < 0n ? -n : n) * m.markPrice; if (size === 0n) continue; const again = this.served.has(k), /** the program takes the worse of the price and the mark */ px = x.price === undefined || (n > 0n) === (m.markPrice < x.price) ? m.markPrice : x.price, no = w.worst !== 0n && (n > 0n ? px < w.worst : px > w.worst); if (no && now + ENDS_SLOTS < w.own + PUSH_LIFE) continue; if (!again && !no) { can.add(k); if (this.open.get(k)?.own !== w.own) this.open.set(k, { own: w.own, ms: t }); } if (batch.ready(`wish:${k}`, slot)) list.push({ k, w, x, m, size, n, again, no }); /* (one without a position was filled: the next read of his seat says so) */
    }
    for (const [k, x] of this.open) if (!can.has(k)) { if (now > x.own + PUSH_LIFE && this.of.get(k)?.own === x.own && !this.served.has(k)) this.ended.push(t); if (this.of.get(k)?.own !== x.own || now > x.own + PUSH_LIFE || this.served.has(k)) this.open.delete(k); }
    /** the largest and the oldest in turns */ const turns = (l: typeof list) => { const by = [[...l].sort((a, b) => (b.size > a.size ? 1 : b.size < a.size ? -1 : 0)), [...l].sort((a, b) => (a.w.own < b.w.own ? -1 : a.w.own > b.w.own ? 1 : 0))], had = new Set<(typeof l)[number]>(); for (let i = 0; had.size < l.length; i++) { const y = by[i % 2].shift(); if (y) had.add(y); } return [...had]; }, alone = (y: (typeof list)[number]) => y.again || now + LAST_SLOTS > y.w.own + PUSH_LIFE;
    const out: typeof list = []; let left_ = most, shared = 0; for (const y of [...turns(list.filter((x) => !x.again && !x.no)), ...turns(list.filter((x) => x.again && !x.no)), ...turns(list.filter((x) => x.no))]) { const costs = alone(y) || shared % FILLS === 0 ? 1 : 0; if (costs > left_) continue; left_ -= costs; if (!alone(y)) shared++; out.push(y); }
    const /** what each pool still holds after the fills before this one (the Core refuses a refresh with a market where it holds nothing) */ left = new Map<string, bigint>(); return out.map((y) => { const { k, w, x, m, n } = y;
      const portfolio = new PublicKey(k), market = new PublicKey(x.market), fresh = (p: PublicKey) => refreshPortfolio(percolator, { dex, portfolio: p, markets: [market] }), lp = rows.get(x.lp.toBase58())?.p, holds = left.get(x.market) ?? (lp ? sizeOf(lp, m) : 0n); left.set(x.market, given(holds, n));
      return { key: `wish:${k}`, group: alone(y) ? `wish:${k}` : "wish", own: true, maxPauseMs: 10_000, text: `${x.name} ${k.slice(0, 6)}… asked for a close himself`, ixs: [...(holds !== 0n ? [fresh(x.lp)] : []), fresh(portfolio), settleClose(program, x, { percolator, dex, portfolio, seat: w.seat, rec: deriveTakerRec(program, x.cfg, portfolio)[0] })] };
    });
  }
  /** sends them, as far as their own budget goes; one that was refused leaves, and the others go again */
  async send(items: readonly Item[], slot: number, purse: Bucket, most = 1): Promise<void> { if (!items.length || purse.level < 1) return; await this.o.batch.send(items, slot, most + 1, purse); for (const { key } of items) if (this.o.batch.sentAt(key) !== null || this.o.batch.refusals(key)) this.served.set(key.slice(5), this.o.now()); }
}
