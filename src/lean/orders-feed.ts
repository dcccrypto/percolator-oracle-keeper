/**
 * The live price of every user token for one price server of the pool orders (percolator-lean companions/orders-server): the spot price of the token's own DEX pools.
 * An order is filled at the first price made after it arrived. A DEX price is made slot by slot, and what a node answers is the state at the end of a slot X. So an
 * order gets the state of a slot that ended at least EARLY_MS after it arrived, never an older one, however far the node is behind: with prices one slot old a bot
 * that reads the chain faster than we do empties a pool. When slots begin and end we take from everything that we heard (`Slots`). `at` of a price is the end of its
 * slot less EARLY_MS: a price serves the orders that arrived before that. For a waiting order the token's pools are read when the node should have the slot, and
 * again until it has; other markets are read now and then. There is no average: the fill is at the worse of this price and the market's mark, and the mark is the average.
 */
import type { LoadedPolicy, PoolLeg } from "./pushfeed/policy.ts";
import { legKey, MAX_KEYS_PER_READ, Unread, type PoolReader } from "./pushfeed/sources/pool.ts";
import { LIQUIDITY_FLOOR_USD } from "./pushfeed/sources/index.ts";

export interface FeedMarket { /** the pool's RiskCfg */ id: string; /** what the feed's policy says */ policy: LoadedPolicy["policy"]; /** the most open interest a side that the feed allows, 1e-6 USD */ capUsd: bigint }
export interface Tick { m: string; at: number; px: string; capUsd: string }
/** somebody opened this market less than this ago */
export const HOT_MS = 600_000;
/** how often a market is read without an order: while somebody has it open (the shown price, and "is there a live price"), and else */
export const OPEN_MS = 1_000, COLD_MS = 5_000;
/** an order waits at most this long for its price */
export const WANT_MS = 3_000;
/** a state that began this long ago is a sign of a node that is far behind */
export const LATE_MS = 5_000;
/** news of a slot is late by less than this, at its fastest: the first shred of a slot reaches a node 30 to 80 ms after it was made. Without it somebody who sees the
 *  first trades of a slot before we know that it has begun could still get the price from before it */
export const EARLY_MS = 120;
/** between two reads for the same waiting order */
export const AGAIN_MS = 150;
/** open interest a side, at most this share of the least that was in the token's pools (both sides) in the last day, so nobody makes room with money that he
 *  takes out again. The feed's own cap was set from the depth at the launch, and the pool has its own limit (RiskController's loss book) */
export const CAP_OF_DEPTH = 0.1, DAY_MS = 86_400_000;
/** With real money: half of the side from which the thriftiest push begins to pay, if the token's own creator pushes and gets most of the DEX fee back (economics-1225, RESULT.md A:
 *  $18 a side for a token with $50,000 in all its pools). Neither spread nor fees nor a longer average stop a push above it; nothing here helps against whoever owns the token's pools */
export const CAP_MAINNET = 0.00035, MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
/** `OF_CAP_SHARE` for the chain with this genesis hash. On mainnet nobody can set more than `CAP_MAINNET`, by mistake or not */
export function capShare(set: string | undefined, genesis: string): number {
  const most = genesis === MAINNET ? CAP_MAINNET : CAP_OF_DEPTH, v = set === undefined || set.trim() === "" ? most : Number(set);
  if (!(v > 0 && v <= most)) throw new Error(`OF_CAP_SHARE: above 0 and at most ${most} on this chain, not ${set}`); return v;
}
/** The day keeps what was there for more than SHORT of the last READS spans of five seconds. A read that failed, or money that is away for one slot, makes no room smaller for a day; and money that is there only now and then makes none */
const SPAN_MS = 5_000, READS = 12, SHORT = 2;
/** The least of the last day, by hours, and never more than what is there now: money that goes counts at once. `OrdersFeed.depths` keeps it over a restart: else money that is in a pool for an hour would make room after the next one */
export class Lowest { private near: { t: number; v: number }[] = []; constructor(private h: { t: number; v: number }[] = []) {} get hours() { return this.h; } /** `whole`: every pool of the token was read; else `v` says nothing about the day */ add(v: number, now: number, whole = true): number { if (!whole) return Math.min(v, ...this.h.map((y) => y.v)); const span = Math.floor(now / SPAN_MS), z = this.near[this.near.length - 1]; if (z?.t === span) z.v = Math.min(z.v, v); else this.near = [...this.near, { t: span, v }].filter((y) => y.t > span - 720).slice(-READS);
  const n = this.near.map((y) => y.v).sort((p, q) => p - q), stays = n[Math.min(SHORT, n.length - 1)]!, t = Math.floor(now / 3_600_000), x = this.h[this.h.length - 1]; if (x?.t === t) x.v = Math.min(x.v, stays); else this.h.push({ t, v: stays }); while (this.h[0]!.t <= t - DAY_MS / 3_600_000) this.h.shift(); return Math.min(v, ...this.h.map((y) => y.v)); } }

/** Not Meteora DLMM: its money lies in bins that are accounts of their own, and only its vaults are read here. A pool with empty bins at its price would count with all that lies far away from it, and anybody can
 *  move that price for nothing. A token with no other pool has no price for orders */
const legsOf = (m: FeedMarket): (PoolLeg & { quote?: PoolLeg })[] => m.policy.sources.filter((s) => s.kind === "pool" && s.dex !== "meteora-dlmm") as never;

/** price in 1e-6 USD a unit and the dollars in the pools; undefined = no pool could be read in this round, or they do not agree. More pools: weighted by the money in them, so
 *  a small pool that somebody pushes moves little. The same limits as for the mark (pushfeed/value.ts, sources/index.ts): a pool with less than `LIQUIDITY_FLOOR_USD` does not count, and when
 *  two are further apart than `maxSpreadBps` nobody knows which one is right: no price. */
export function priceOf(m: FeedMarket, r: Pick<PoolReader, "spot" | "quoteReserve">, ok: (l: PoolLeg) => boolean): { px: bigint; depthUsd: number } | undefined {
  let sum = 0, weight = 0; const seen: number[] = [];
  for (const l of legsOf(m)) {
    if (!ok(l) || (l.quote && !ok(l.quote))) continue;
    const p = r.spot(l), q = l.quote ? r.spot(l.quote) : { price: 1 }, side = r.quoteReserve(l); if (!p || !q || !side) continue;
    const usd = side * q.price; if (m.policy.token && !(usd >= LIQUIDITY_FLOOR_USD)) continue; seen.push(p.price * q.price); sum += p.price * q.price * usd; weight += usd;
  }
  if (!(weight > 0)) return undefined;
  seen.sort((x, y) => x - y); const n = seen.length, mid = (seen[(n - 1) >> 1]! + seen[n >> 1]!) / 2; if ((seen[n - 1]! - seen[0]!) * 10_000 > m.policy.maxSpreadBps * mid) return undefined;
  const px = Math.round((sum / weight) * 10 ** -m.policy.unitExp); // unitExp -6: one token, in 1e-6 USD
  return px > 0 && Number.isSafeInteger(px) ? { px: BigInt(px), depthUsd: 2 * weight } : undefined;
}

/** no news for longer than this: when all that came since is late, by the slots before, the chain stood still or the node did */
export const STALL_MS = 1_000;
/** for so long after that the slots have to run at their usual pace: a node that was hung catches up, and its first news is as late, but the chain is far ahead of it */
export const STEADY_MS = 3_000;
const lengthOf = (h: { s: number; t: number }[], else_: number): number => { const n = h.length; if (n < 20) return else_; const mid = (x: number[]) => x.sort((p, q) => p - q)[x.length >> 1]!, k = n >> 1, d: number[] = []; for (let i = 0; i + k < n; i++) d.push((h[i + k]!.t - h[i]!.t) / (h[i + k]!.s - h[i]!.s)); return Math.min(800, Math.max(150, mid(d))); };
/** Which slot runs, from every slot number that we heard and when. News is late by a varying time and never early, so slot X began no later than any of it
 *  says: the earliest of (heard s at t) -> t + (X - s) * the length of a slot. What is left is the delay of the fastest news: hence EARLY_MS.
 *  After a halt of the chain this would say hours too early for 30 slots, and no order had a price: what was heard before it is forgotten, once the slots have run on for STEADY_MS. */
export class Slots {
  private h: { s: number; t: number }[] = []; newest = 0; /** the length of a slot before the last halt */ private was = 400;
  hear(s: number, t: number) { const x = this.h.find((y) => y.s === s); if (x) x.t = Math.min(x.t, t); else { this.h.push({ s, t }); this.h.sort((p, q) => p.s - q.s); } if (s > this.newest) { this.newest = s; this.h = this.h.filter((y) => y.s >= s - 150); this.halt(); } }
  /** the length of a slot, ms */
  get ms(): number { return this.pace ?? lengthOf(this.h, this.was); }
  /** the last news before a hole that is not explained yet: until it is, no slot began later than this says */ private before?: { s: number; t: number }; /** the length of a slot before the last hole in the news: what came late since says nothing about it */ private pace?: number;
  private halt() {
    const h = this.h, end = h[h.length - 1]!.t; this.before = this.pace = undefined;
    for (let i = h.length - 1; i > 0; i--) {
      const span = end - h[i]!.t; if (h[i]!.t - h[i - 1]!.t <= STALL_MS) continue;
      const d = lengthOf(h.slice(0, i), this.was); this.pace ??= d; const from = h[i - 1]!, late = (y: { s: number; t: number }) => y.t - from.t - (y.s - from.s) * d, half = h[i]!.t + span / 2, least = (x: { s: number; t: number }[]) => Math.min(...x.map(late));
      const a = least(h.slice(i).filter((y) => y.t <= half)), b = least(h.slice(i).filter((y) => y.t > half)); if (Math.min(a, b) <= EARLY_MS) continue;
      if (span >= STEADY_MS && h.length - i >= 4 && b > a - span / 15) { this.was = d; this.h = h.slice(i); this.pace = undefined; } else this.before = from;
      return;
    }
  }
  /** when slot X began or will begin; undefined = nothing heard lately */
  start(x: number, now: number): number | undefined { const d = this.ms; let t = Infinity, last = 0; for (const y of this.h) if (y.s >= this.newest - 30 || y === this.before) { t = Math.min(t, y.t + (x - y.s) * d); last = Math.max(last, y.t); } return t === Infinity || now - last > LATE_MS ? undefined : t; }
  /** the slot that ran at time t */
  at(t: number, now: number): number | undefined { const b = this.start(this.newest, now); return b === undefined ? undefined : this.newest + Math.floor((t - b) / this.ms); }
}
/** at most `rate` reads a second, `burst` at once: a free node answers 40 in 10 s */
export class Reads { private left: number; private t = 0; constructor(private rate: number, private burst: number) { this.left = burst; } have(now: number) { if (this.t) this.left = Math.min(this.burst, this.left + ((now - this.t) / 1000) * this.rate); this.t = now; return this.left; } take() { this.left--; } /** the node said: too many */ refused() { this.left = Math.min(this.left, -this.rate / 2); } }
/** one reader with the slot of its last round: the oldest answer counts */
/** how long a node that refused, or said nothing for ANSWER_MS, is left alone */
export const AWAY_MS = 30_000, ANSWER_MS = 1_500;
/** The nodes that the pools are read from, best first. When one refuses the next one is asked in the same round. All refuse: the round has no answer, as with one node. */
export class Nodes<N> {
  private away: number[];
  constructor(private nodes: N[], private now: () => number, private log: (s: string) => void, private answerMs = ANSWER_MS) { this.away = nodes.map(() => 0); }
  async ask<T>(f: (n: N) => Promise<T>): Promise<T> {
    const t = this.now(), order = this.nodes.map((_, i) => i).sort((a, b) => Number(this.away[a]! > t) - Number(this.away[b]! > t) || a - b); let why: unknown;
    for (const i of order) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { const r = await Promise.race([f(this.nodes[i]!), new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("no answer")), this.answerMs); })]); if (this.away[i]) { this.away[i] = 0; this.log(`node ${i + 1} of ${this.nodes.length} answers again`); } return r; }
      catch (e) { why = e; if (!this.away[i]) this.log(`node ${i + 1} of ${this.nodes.length} left alone: ${String((e as Error)?.message ?? e).replace(/https?:\S+/g, "").slice(0, 100)}`); this.away[i] = this.now() + AWAY_MS; }
      finally { clearTimeout(timer); }
    }
    throw why;
  }
}
export interface Lane { reader: PoolReader; /** starts a round */ reset(): void; slot(): number | undefined }

export class OrdersFeed {
  private markets = new Map<string, FeedMarket>(); private hotUntil = new Map<string, number>(); private readAt = new Map<string, number>(); /** per market the first arrival that has no price yet, and the last one */ private want = new Map<string, { a: number; b: number }>(); /** how long after a slot's end the node has it */ private lag = 100;
  private free: Lane[]; private turn = 0;
  readonly last = new Map<string, Tick>(); private depth = new Map<string, Lowest>(); fails = 0;
  constructor(private o: { lanes: Lane[]; slots: Slots; reads: Reads; now: () => number; send: (t: Tick) => void; log: (s: string) => void; /** a side may be worth this share of the token's pools */ capShare?: number }) { this.free = [...o.lanes]; }
  set(ms: FeedMarket[]) { this.markets = new Map(ms.map((m) => [m.id, m])); for (const k of [...this.last.keys(), ...this.depth.keys()]) if (!this.markets.has(k)) { this.last.delete(k); this.depth.delete(k); } }
  /** what the last day's least depths are, by market, for a file */
  get depths(): string { return JSON.stringify(Object.fromEntries([...this.depth].map(([k, l]) => [k, l.hours]))); }
  /** before the first `set`; what is not of this form is left out */
  remember(text: string) { const ok = (h: unknown): h is { t: number; v: number }[] => Array.isArray(h) && h.length > 0 && h.every((x) => Number.isSafeInteger(x?.t) && Number.isFinite(x?.v) && x.v >= 0); for (const [k, h] of Object.entries(JSON.parse(text) as Record<string, unknown>)) if (ok(h)) this.depth.set(k, new Lowest(h)); }
  /** somebody has this market open */
  hot(id: string) { if (this.markets.has(id)) this.hotUntil.set(id, this.o.now() + HOT_MS); }
  /** an order for this market has just arrived */
  order(id: string) { if (!this.markets.has(id)) return; this.hot(id); const b = this.o.now(), w = this.want.get(id); if (w) w.b = b; else this.want.set(id, { a: b, b }); }
  get hotCount() { const t = this.o.now(); return [...this.hotUntil.values()].filter((x) => x > t).length; }
  /** which markets to read now: those with an order whose slot the node should have (a different first one each time, should they not all fit), then the ones that are due */
  pick(t: number): FeedMarket[] {
    for (const [id, w] of this.want) if (t - w.a > WANT_MS) { if (t - w.b > WANT_MS) this.want.delete(id); else w.a = w.b; }
    const left = this.o.reads.have(t); if (left < 1) return [];
    const wait: FeedMarket[] = [], due: FeedMarket[] = [];
    for (const m of this.markets.values()) {
      const w = this.want.get(m.id), ago = t - (this.readAt.get(m.id) ?? 0);
      if (w) { const s = this.o.slots.at(w.a + EARLY_MS, t), ready = s === undefined ? undefined : this.o.slots.start(s + 1, t); if (ago >= AGAIN_MS && (ready === undefined || t >= ready + this.lag)) wait.push(m); }
      else if (left >= 3 && ago >= ((this.hotUntil.get(m.id) ?? 0) > t ? OPEN_MS : COLD_MS)) due.push(m);
    }
    const k = wait.length ? this.turn++ % wait.length : 0, out: FeedMarket[] = []; let keys = 2;
    for (const m of [...wait.slice(k), ...wait.slice(0, k), ...due]) { const n = 3 * legsOf(m).length; if (keys + n > MAX_KEYS_PER_READ) break; keys += n; out.push(m); }
    return out;
  }
  async round(): Promise<void> {
    const lane = this.free.pop(); if (!lane) return;
    try {
      const t = this.o.now(), ms = this.pick(t); if (!ms.length) return; this.o.reads.take(); const first = new Set(ms.filter((m) => { const w = this.want.get(m.id); return w && (this.readAt.get(m.id) ?? 0) < w.a; }).map((m) => m.id)); ms.forEach((m) => this.readAt.set(m.id, t)); lane.reset();
      const legs = ms.flatMap((m) => legsOf(m).flatMap((l) => (l.quote ? [l, l.quote] : [l]))), mine = new Set(ms.flatMap((m) => legsOf(m).map(legKey)));
      const res = await lane.reader.sample(legs, mine), slot = lane.slot(), end = this.o.now(), over = slot === undefined ? undefined : this.o.slots.start(slot + 1, end), at = over === undefined ? undefined : over - EARLY_MS; if (at === undefined || end - at > LATE_MS) { this.fail("a node far behind, or no slots heard"); return; }
      for (const m of ms) {
        const w = this.want.get(m.id);
        if (w && first.has(m.id)) this.lag = Math.min(600, Math.max(0, this.lag + (at > w.a ? -10 : 20))); // two of three first reads have the slot
        const p = priceOf(m, lane.reader, (l) => res.get(legKey(l)) === null); if (!p) continue;
        // a pool that the node did not answer for has its money still: with more in it than in those that were read there is no price in this round. The small one alone is cheap to push
        const unread = (l?: PoolLeg) => !!l && res.get(legKey(l)) instanceof Unread, away = legsOf(m).reduce((n, l) => n + (unread(l) || unread(l.quote) ? (lane.reader.quoteReserve(l) ?? Infinity) * (l.quote ? lane.reader.spot(l.quote)?.price ?? Infinity : 1) : 0), 0); if (2 * away > p.depthUsd) continue;
        if ((this.last.get(m.id)?.at ?? 0) >= at) continue; // nothing newer than what was said already
        let low = this.depth.get(m.id); if (!low) this.depth.set(m.id, (low = new Lowest())); const room = BigInt(Math.floor(low.add(p.depthUsd, end, !legsOf(m).some((l) => [l, l.quote].some((y) => y && res.get(legKey(y)) instanceof Unread))) * (this.o.capShare ?? CAP_OF_DEPTH) * 1e6)), x = { m: m.id, at, px: `${p.px}`, capUsd: `${room < m.capUsd ? room : m.capUsd}` };
        this.last.set(m.id, x); if (w && at > w.b) this.want.delete(m.id); else if (w && at > w.a) w.a = at; this.o.send(x);
      }
    } catch (e) { if (/429|too many/i.test(String((e as Error)?.message))) this.o.reads.refused(); this.fail(String((e as Error)?.message ?? e).slice(0, 160)); } finally { this.free.push(lane); }
  }
  private fail(why: string) { if (this.fails++ % 50 === 0) this.o.log(`pools: ${why}`); }
}
