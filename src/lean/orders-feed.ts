/**
 * The live price of every user token for one price server of the pool orders (percolator-lean companions/orders-server): the spot price of the token's own DEX pools.
 * An order is filled at the first price made after it arrived. A DEX price is made slot by slot, and what a node answers is the state at the end of a slot X. So an
 * order gets the state of a slot that ended at least EARLY_MS after it arrived, never an older one, however far the node is behind: with prices one slot old a bot
 * that reads the chain faster than we do empties a pool. When slots begin and end we take from everything that we heard (`Slots`). `at` of a price is the end of its
 * slot less EARLY_MS: a price serves the orders that arrived before that. For a waiting order the token's pools are read when the node should have the slot, and
 * again until it has; other markets are read now and then. There is no average: the fill is at the worse of this price and the market's mark, and the mark is the average.
 */
import type { AccountInfo, Commitment, PublicKey } from "@solana/web3.js";
import type { LoadedPolicy, PoolLeg } from "./pushfeed/policy.ts";
import type { Steps } from "./pushfeed/sources/depth.ts";
import { legKey, MAX_KEYS_PER_READ, PoolReader, Unread } from "./pushfeed/sources/pool.ts";
import { Agreed, NODE_LAG_SLOTS, SlotLine } from "./pushfeed/sources/slot-line.ts";
import { LIQUIDITY_FLOOR_USD } from "./pushfeed/sources/index.ts";

export interface FeedMarket { /** the pool's RiskCfg */ id: string; /** what the feed's policy says */ policy: LoadedPolicy["policy"]; /** the most open interest a side that the feed allows, 1e-6 USD */ capUsd: bigint }
export interface Tick { m: string; at: number; px: string; capUsd: string }
/** somebody opened this market less than this ago */
export const HOT_MS = 600_000;
/** how often a market is read without an order: while somebody has it open (the shown price, and "is there a live price"), and else */
export const OPEN_MS = 1_000, COLD_MS = 5_000;
/** the servers refuse orders on a price older than 12 s: a market that was not read for so long has its share of every call */
export const URGENT_MS = 7_000, /** and from here on the larger one */ LAST_MS = 9_000;
/** an order waits at most this long for its price */
export const WANT_MS = 3_000;
/** a state that began this long ago is a sign of a node that is far behind */
export const LATE_MS = 5_000;
/** news of a slot is late by less than this, at its fastest: the first shred of a slot reaches a node 30 to 80 ms after it was made. Without it somebody who sees the
 *  first trades of a slot before we know that it has begun could still get the price from before it */
export const EARLY_MS = 120;
/** between two reads for the same waiting order; and for a market without one, after a read that had no answer */
export const AGAIN_MS = 150, RETRY_MS = 1_000;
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
/** a slot is 0.85 to 1.15 times as long as the others around it, over a minute as much as 1.04 times: news that seems late by that much, so long after a hole, is not */
const DRIFT = 0.04;
/** so many slots say how long one is */
const KNOWN = 20;
const lengthOf = (h: { s: number; t: number }[], else_: number): number => { const n = h.length; if (n < KNOWN) return else_; const mid = (x: number[]) => x.sort((p, q) => p - q)[x.length >> 1]!, k = n >> 1, d: number[] = []; for (let i = 0; i + k < n; i++) d.push((h[i + k]!.t - h[i]!.t) / (h[i + k]!.s - h[i]!.s)); return Math.min(800, Math.max(150, mid(d))); };
/** Which slot runs, from every slot number that we heard and when. News is late by a varying time and never early, so slot X began no later than any of it
 *  says: the earliest of (heard s at t) -> t + (X - s) * the length of a slot. What is left is the delay of the fastest news: hence EARLY_MS.
 *  After a halt of the chain this would say hours too early for 30 slots, and no order had a price: what was heard before it is forgotten, once the slots have run on for STEADY_MS. */
/** no chain makes a slot in less than 150 ms, and news of the same slot does not come from two nodes in the same order: further ahead than this a slot number is not believed (slot-line.ts, the robots' rule) */
const FASTEST_MS = 180, AHEAD_SLOTS = 4;
/** a node of which no news came for this long is gone (QUIET_MS: its news of the slots before is not relied on, four slots may be over sooner than usual); one whose news is this much later than usual, against the others, is as good as gone */
const GONE_MS = 1_000, QUIET_MS = 500, SLIPS_MS = 100, /** seconds */ COMPARED = 10;
/** with several nodes, one alone can not say that the chain stood still: it may be the node that fell behind. For so long its slots count as that much older, or until another node says the same */
export const ALONE_MS = 600_000; /** (three words of it) */ const OTHERS = 3;
/** how late the news of a node may be that was never heard together with another one. Measured for an hour on 26 Dec 2026: the slots of a free node were at most 372 ms behind those of the paid one, slots that are told by answers up to 1,141 ms */
export const UNKNOWN_MS = 400, UNKNOWN_ANSWER_MS = 1_200, /** the earliest of FEW answers in a row was 308 ms late at most, on the worst of three nodes: twice that */ UNKNOWN_ANSWERS_MS = 600; const FEW = 5;
/** what is known of one source of slot numbers: `who` is "<node> ws" or "<node> http" */
interface Source { h: { s: number; t: number }[]; /** by minutes: how much later than the first of all sources it was, at most and mostly */ late: { m: number; most: number; all: number[] }[] }
const answers = (who: string) => who.endsWith(" http");
/** the time of a message that a node dated itself: what it took to get here is not part of the news. A node whose clock is wrong counts with the time of arrival */
export const dated = (at: number | undefined, now: number): number => (at !== undefined && at <= now && now - at <= 2_000 ? at : now);
/** no way takes longer than this every time: what the quickest message of a minute took beyond it is the node's clock, which is slow */
export const WAY_MS = 250;
/** the clock of one node */
export class Clock { private low: { m: number; v: number }[] = []; at(said: number | undefined, now: number): number { const at = dated(said, now), m = Math.floor(now / 60_000); if (at === said) { const x = this.low[this.low.length - 1]; if (x?.m === m) x.v = Math.min(x.v, now - at); else this.low = [...this.low, { m, v: now - at }].filter((y) => y.m >= m - 1); return Math.min(now, at + Math.max(0, Math.min(...this.low.map((y) => y.v)) - WAY_MS)); } return at; } }
const median = (x: number[]) => [...x].sort((p, q) => p - q)[x.length >> 1]!;
export class Slots {
  private h: { s: number; t: number }[] = []; newest = 0; /** the length of a slot before the last halt; until it is known that of mainnet on 26 Dec 2026: too short makes an order wait a moment longer, too long would give it an old price */ private was = 216;
  private line: { hear(slot: number, t: number, who: string): boolean | undefined; readonly top: { slot: number } | undefined; disputed?(t: number): boolean }; private from = new Map<string, Source>(); private lookedAt = 0; /** the source whose news is the first, as a rule: also while it is gone, for the others are not earlier for it */ private first?: string;
  /** `nodes`: how many are listened to. With one there is nothing to compare its news with, and EARLY_MS is all there is */
  constructor(private nodes = 1) { this.line = nodes > 1 ? new Agreed(() => FASTEST_MS, AHEAD_SLOTS) : new SlotLine(() => FASTEST_MS, AHEAD_SLOTS); }
  /** when a node last told of a slot that was new for it: the chain runs */ movedAt = 0; private told_ = new Map<string, number>();
  /** false = a slot that can not run yet: not believed */
  hear(s: number, t: number, who = "1 ws"): boolean {
    if (s > (this.told_.get(who) ?? 0)) { this.told_.set(who, s); this.movedAt = Math.max(this.movedAt, t); }
    const said = this.line.hear(s, t, who.split(" ")[0]!); if (!said) return said === undefined; // (not settled: nothing is known from it, and it is not wrong)
    let x = this.from.get(who); if (!x) this.from.set(who, (x = { h: [], late: [] })); const l = x.h[x.h.length - 1]; if (!l || s > l.s) x.h = [...x.h, { s, t }].filter((y) => y.s > s - 30);
    this.take(s, t); if (this.alone && (t - this.alone.since > ALONE_MS || this.heard(this.alone.since, OTHERS).some((w) => w !== this.alone!.who))) this.alone = undefined; if (t - this.lookedAt >= 1_000) { this.lookedAt = t; this.compare(t); } return true;
  }
  /**
   * The first news of a slot is late by less than EARLY_MS; the news of another node, or an answer that shows a slot, is later than that. While the first node is heard that does no harm. When it falls silent its
   * own last news holds for some seconds, and after that every slot would seem to begin later than it did: an order would get a price from before it arrived. So how late each source is, is learnt while there are
   * several, and taken off when the first one is gone. One that was never heard beside another node counts as late as any we saw: then an order waits a moment longer.
   */
  private compare(t: number) {
    const on = [...this.from].filter(([, x]) => x.h.length >= 5 && t - x.h[x.h.length - 1]!.t <= GONE_MS); if (on.length < 2 || !on.some(([w]) => !answers(w)) || new Set(on.map(([w]) => w.split(" ")[0])).size < Math.min(2, this.nodes)) return;
    const d = this.ms, line = on.map(([w, x]) => ({ w, x, a: Math.min(...x.h.map((y) => y.t - (y.s - this.newest) * d)) })), least = Math.min(...line.map((y) => y.a)), m = Math.floor(t / 60_000);
    for (const { x, a } of line) { let b = x.late[x.late.length - 1]; if (b?.m !== m) { x.late = x.late.filter((y) => y.m > m - 10); x.late.push((b = { m, most: 0, all: [] })); } b.most = Math.max(b.most, a - least); b.all.push(a - least); }
    this.first = [...this.from].filter(([, x]) => x.late.length).map(([w, x]) => ({ w, v: median(x.late.map((y) => median(y.all))) })).reduce((p, q) => (q.v < p.v ? q : p)).w;
  }
  /** the nodes with at least `n` news since then */
  private heard(since: number, n: number): string[] { return [...new Set([...this.from].filter(([, x]) => x.h.filter((y) => y.t >= since).length >= n).map(([w]) => w.split(" ")[0]!))]; }
  /** what only one of several nodes says: how much later its slots are since then than by the ones before */ private alone?: { ms: number; since: number; who: string };
  /** the node whose word alone it is that the chain stood still: the others are asked first then */
  get doubted(): string | undefined { return this.alone?.who; }
  /** compared often enough to say how late it is */
  private known(x: Source): boolean { return x.late.reduce((n, y) => n + y.all.length, 0) >= COMPARED; }
  private lateBy(w: string, x: Source): number { const most = Math.max(0, ...x.late.map((y) => y.most)) + (x.late.length ? SLIPS_MS : 0); return this.known(x) ? most : Math.max(most, answers(w) ? (this.nodes > 1 && x.h.filter((y) => y.s > this.newest - 30).length >= FEW ? UNKNOWN_ANSWERS_MS : UNKNOWN_ANSWER_MS) : this.nodes < 2 ? 0 : UNKNOWN_MS); }
  /** when the first node is gone, or slips: no slot began earlier than this, by what is known of the others */
  private without(x: number, now: number): number {
    const d = this.ms, line = (h: Source["h"]) => Math.min(...h.filter((y) => y.s > this.newest - 30).map((y) => y.t + (x - y.s) * d)), f = this.first === undefined ? undefined : this.from.get(this.first), last = f?.h[f.h.length - 1]?.t ?? -Infinity;
    const rest = [...this.from].filter(([w, y]) => w !== this.first && y.h.length && now - y.h[y.h.length - 1]!.t <= LATE_MS); if (!rest.length || (f && now - last <= QUIET_MS && !rest.some(([, y]) => line(f.h) - line(y.h) > SLIPS_MS))) return Infinity;
    // of those that are known the most careful one; else each has the most that any was ever late by, and one is enough
    const sure = rest.filter(([, y]) => this.known(y)), least = (sure.length ? sure : rest).map(([w, y]) => line(y.h) - this.lateBy(w, y)).filter(Number.isFinite); return !least.length ? Infinity : sure.length ? Math.min(...least) : Math.max(...least);
  }
  private take(s: number, t: number) {
    // a slot that began at t shows that what we heard of the ones before it was late: by more than a second, and it says nothing about when they ran, nor about how long they are (a second node comes back beside one that is behind)
    const d = this.ms; this.h = this.h.filter((y) => y.s >= s || y.t - (t - (s - y.s) * d) <= STALL_MS); this.len = undefined; const x = this.h.find((y) => y.s === s); if (x) x.t = Math.min(x.t, t); else { this.h.push({ s, t }); this.h.sort((p, q) => p.s - q.s); } if (s > this.newest) { this.newest = s; this.h = this.h.filter((y) => y.s >= s - 150); this.halt(); this.len = undefined; } }
  /** the length of a slot, ms */
  get ms(): number { return this.pace ?? (this.len ??= lengthOf(this.h, this.was)); } private len?: number;
  /** the last news before a hole that is not explained yet: until it is, no slot began later than this says */ private before?: { s: number; t: number }; /** the length of a slot before the last hole in the news: what came late since says nothing about it */ private pace?: number;
  private halt() {
    const h = this.h, end = h[h.length - 1]!.t; this.before = this.pace = undefined;
    for (let i = h.length - 1; i > 0; i--) {
      const span = end - h[i]!.t; if (h[i]!.t - h[i - 1]!.t <= STALL_MS) continue;
      const d = i >= KNOWN ? lengthOf(h.slice(0, i), this.was) : lengthOf(h.slice(i), this.was); /* (too few before the hole: the ones after it say how long a slot is) */ if (i >= KNOWN) this.pace ??= d; const from = h[i - 1]!, late = (y: { s: number; t: number }) => y.t - from.t - (y.s - from.s) * d, half = h[i]!.t + span / 2, least = (x: { s: number; t: number }[]) => Math.min(...x.map(late));
      const a = least(h.slice(i).filter((y) => y.t <= half)), b = least(h.slice(i).filter((y) => y.t > half)); if (Math.min(a, b) <= EARLY_MS) continue;
      if (span >= STEADY_MS && h.length - i >= 4 && b > a - span / 15) {
        const since = h[i]!.t, by = Math.max(a, b), on = [...this.from].filter(([, y]) => y.h.some((z) => z.t >= since)); // (what the source is known to be late by is taken off in `without`)
        if (this.nodes > 1 && this.heard(since, 1).length < 2 && by > EARLY_MS + span * DRIFT + Math.min(...on.map(([w, y]) => this.lateBy(w, y)))) this.alone = { ms: (this.alone?.ms ?? 0) + by + UNKNOWN_MS, since: end, who: this.heard(since, 1)[0]! }; // (and slots are not all of one length: by how much is not known better)
        this.was = d; this.h = h.slice(i); this.pace = undefined; for (const y of this.from.values()) y.h = y.h.filter((z) => z.s >= this.h[0]!.s);
      } else this.before = from;
      return;
    }
    if (h.length >= KNOWN) this.was = lengthOf(h, this.was);
  }
  /** when slot X began or will begin; undefined = nothing heard lately */
  start(x: number, now: number): number | undefined { if (this.line.disputed?.(now)) return undefined; const t = this.told(x, now); return t === undefined ? undefined : Math.min(t, this.without(x, now)); }
  private told(x: number, now: number): number | undefined { const d = this.ms; let t = Infinity, last = 0; for (const y of this.h) if (y.s >= this.newest - 30 || y === this.before) { t = Math.min(t, y.t + (x - y.s) * d); last = Math.max(last, y.t); } return t === Infinity || now - last > LATE_MS ? undefined : t - (this.alone?.ms ?? 0); }
  /** the slot that ran at time t */
  at(t: number, now: number): number | undefined { const b = this.start(this.newest, now); return b === undefined ? undefined : this.newest + Math.floor((t - b) / this.ms); }
}
/** at most `rate` reads a second, `burst` at once: a free node answers 40 in 10 s */
export class Reads { private left: number; private t = 0; constructor(private rate: number, private burst: number) { this.left = burst; } have(now: number) { if (this.t) this.left = Math.min(this.burst, this.left + ((now - this.t) / 1000) * this.rate); this.t = now; return this.left; } take() { this.left--; } /** the node said: too many */ refused() { this.left = Math.min(this.left, -this.rate / 2); } }
/** how long a node that refused, or said nothing for ANSWER_MS, is left alone */
export const AWAY_MS = 30_000, ANSWER_MS = 1_500;
/** a node this far behind the newest slot (the robots' limit, pool-nodes.ts), or whose answer shows the same slot for STOOD_MS, stands still: the next one is asked in the same round */
export const LATE_SLOTS = NODE_LAG_SLOTS, STOOD_MS = 1_500;
/** The nodes that the pools are read from, best first. When one refuses, or its answer is not to be believed, the next one is asked in the same round. All refuse: the round has no answer, as with one node. */
export class Nodes<N> {
  private away: number[]; private reads: Reads[]; /** the slot of each node's answers, and since when it is that one */ private at: { slot: number; t: number }[];
  /** when a node last answered, whatever it said */ answered = 0;
  constructor(private nodes: N[], private now: () => number, private log: (s: string) => void, private answerMs = ANSWER_MS, /** every call counts for the node that it goes to; one of `burst` is kept for the second call of a round */ limit?: { rate: number; burst: number }, private slots?: Slots) { this.away = nodes.map(() => 0); this.at = nodes.map(() => ({ slot: 0, t: 0 })); this.reads = limit ? nodes.map(() => new Reads(limit.rate, limit.burst - 1)) : []; }
  /** for `OrdersFeed`: how many calls the best node that is not left alone has room for. They are taken in `ask`, one for each */
  get room() { return { have: (t: number) => Math.max(0, ...this.reads.map((r, i) => (this.away[i]! > t && this.away.some((x) => x <= t) ? 0 : r.have(t)))), take: () => {}, refused: () => {} }; }
  /** `slotOf`: the slot of the state in an answer. `more`: without this call the one before it was for nothing */
  async ask<T>(f: (n: N) => Promise<T>, slotOf?: (r: T) => number, more = false): Promise<T> {
    const t = this.now(), doubted = (i: number) => Number(this.slots?.doubted === `${i + 1}`), order = this.nodes.map((_, i) => i).sort((a, b) => Number(this.away[a]! > t) - Number(this.away[b]! > t) || doubted(a) - doubted(b) || a - b); let why: unknown, late: { r: T; slot: number } | undefined; const stood: { i: number; slot: number }[] = [];
    const leave = (i: number, e: unknown) => { if (!this.away[i]) this.log(`node ${i + 1} of ${this.nodes.length} left alone: ${String((e as Error)?.message ?? e).replace(/https?:\S+/g, "").slice(0, 100)}`); this.away[i] = this.now() + AWAY_MS; };
    const left = (slot: number) => { for (const x of stood) if (x.slot < slot) leave(x.i, new Error("stands still")); }; // (when the chain stands still all of them do, and none is worse than the others)
    for (const i of order) {
      const reads = this.reads[i]; if (reads && reads.have(this.now()) < (more ? 0 : 1)) { why ??= new Error("no call left for now"); continue; } reads?.take();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const r = await Promise.race([f(this.nodes[i]!), new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("no answer")), this.answerMs); })]), slot = slotOf?.(r), end = this.now(), was = this.at[i]!;
        this.answered = end; if (slot !== undefined) {
          // what it answers is the state at the end of that slot, so the next one runs: is that possible?
          if (this.slots && !this.slots.hear(slot + 1, end, `${i + 1} http`)) { why = new Error(`names slot ${slot}, which can not be`); leave(i, why); continue; }
          const stands = slot <= was.slot && end - was.t > STOOD_MS; if (slot > was.slot || slot < was.slot - LATE_SLOTS) this.at[i] = { slot, t: end }; // (far behind what it said before: that was wrong, or this is)
          if (stands || (this.slots && slot < this.slots.newest - LATE_SLOTS)) { stood.push({ i, slot }); if (!late || slot > late.slot) late = { r, slot }; continue; }
          left(slot);
        }
        if (this.away[i]) { this.away[i] = 0; this.log(`node ${i + 1} of ${this.nodes.length} answers again`); } return r;
      } catch (e) { why = e; if (/429|too many/i.test(String((e as Error)?.message))) reads?.refused(); leave(i, e); }
      finally { clearTimeout(timer); }
    }
    if (late) { left(late.slot); return late.r; } // none is better: the state of its own slot, however old that is
    throw why;
  }
}
/** one reader with the slot of its last round: the oldest answer counts */
export interface Lane { reader: PoolReader; /** starts a round */ reset(): void; slot(): number | undefined }
/** what is used of a node (web3.js Connection) */
export interface Dex {
  getMultipleAccountsInfoAndContext(keys: PublicKey[], c?: Commitment): Promise<{ context: { slot: number }; value: (AccountInfo<Buffer> | null)[] }>;
  onSlotUpdate(f: (u: { slot: number; type: string; timestamp?: number }) => void): unknown; onSlotChange(f: (s: { slot: number }) => void): unknown;
  removeSlotUpdateListener?(id: number): Promise<void>; removeSlotChangeListener?(id: number): Promise<void>;
}
export interface Heard { slots: Slots; reads: Pick<Reads, "have" | "take" | "refused">; lanes: Lane[]; /** when a node last answered */ answered?: () => number; /** hear and read no more */ stop?: () => void }
/** The pools are read from these nodes, best first, and the slots are heard from all of them (and from `ears`, which are never read): from the websocket of each, where the first shred of a slot is the earliest news
 *  that it runs, and from every answer: the state of slot X says that X is over */
export function listen(dexes: Dex[], o: { now: () => number; log: (s: string) => void; /** calls a second to one node, and at once */ rate: number; burst: number; lanes?: number; ears?: Dex[] }): Heard {
  const all = [...dexes, ...(o.ears ?? [])], slots = new Slots(all.length), steps = new Map<string, Steps>(), vaults = new Map<string, [string, string]>(), nodes = new Nodes(dexes, o.now, o.log, undefined, { rate: o.rate, burst: o.burst }, slots);
  let on = true; const ids = all.map((d, i) => { const who = `${i + 1} ws`, clock = new Clock(); return [d.onSlotUpdate((u) => { if (on && (u.type === "firstShredReceived" || u.type === "createdBank")) slots.hear(u.slot, clock.at(u.timestamp, o.now()), who); }), d.onSlotChange((s) => { if (on) slots.hear(s.slot, o.now(), who); })] as const; });
  const lane = (): Lane => {
    let slot: number | undefined, begun = false;
    const c = { getMultipleAccountsInfo: async (ks: PublicKey[], co?: Commitment) => { const more = begun; begun = true; const r = await nodes.ask((n) => n.getMultipleAccountsInfoAndContext(ks, co), (x) => x.context.slot, more); slot = Math.min(slot ?? Infinity, r.context.slot); return r.value; } };
    const reader = new PoolReader(c, o.now, 5_000, undefined, 0, "processed"); reader.steps = steps; reader.vaults = vaults; return { reader, reset: () => { slot = undefined; begun = false; }, slot: () => slot };
  };
  const stop = () => { on = false; all.forEach((d, i) => { d.removeSlotUpdateListener?.(ids[i]![0] as number).catch(() => {}); d.removeSlotChangeListener?.(ids[i]![1] as number).catch(() => {}); }); };
  return { slots, reads: nodes.room, lanes: Array.from({ length: o.lanes ?? 3 }, lane), answered: () => nodes.answered, stop };
}
/** an order without a price for this long, though a node answers and the chain runs: something here is wrong, whatever it is */
export const STUCK_MS = 10_000;
/** then everything that was heard and learnt of the nodes is forgotten, at most once in AGAIN_FROM_MS and FROM_MOST times an hour: a second wall, behind the rules above */
export const AGAIN_FROM_MS = 60_000, FROM_MOST = 6;

export class OrdersFeed {
  private markets = new Map<string, FeedMarket>(); private hotUntil = new Map<string, number>(); private readAt = new Map<string, number>(); /** the last try; `readAt` is the last one that had an answer */ private triedAt = new Map<string, number>(); /** per market the first arrival that has no price yet, and the last one */ private want = new Map<string, { a: number; b: number }>(); /** how long after a slot's end the node has it */ private lag = 100;
  private free: Lane[]; private turn = 0;
  readonly last = new Map<string, Tick>(); private depth = new Map<string, Lowest>(); fails = 0;
  constructor(private o: Heard & { now: () => number; send: (t: Tick) => void; log: (s: string) => void; /** a side may be worth this share of the token's pools */ capShare?: number }) { this.free = [...o.lanes]; }
  set(ms: FeedMarket[]) { this.markets = new Map(ms.map((m) => [m.id, m])); for (const k of [...this.last.keys()]) if (!this.markets.has(k)) this.last.delete(k); for (const k of [...this.owes.keys()]) if (!this.markets.has(k)) this.owes.delete(k);
    // a list without a market can be one bad answer of a node: what its pools held in the last day is kept for a day, or that market would come back with the room of this moment
    const old = Math.floor(this.o.now() / 3_600_000) - DAY_MS / 3_600_000; for (const [k, l] of this.depth) if (!this.markets.has(k) && !((l.hours[l.hours.length - 1]?.t ?? 0) > old)) this.depth.delete(k); }
  /** what the last day's least depths are, by market, for a file */
  get depths(): string { return JSON.stringify(Object.fromEntries([...this.depth].map(([k, l]) => [k, l.hours]))); }
  /** before the first `set`; what is not of this form is left out */
  remember(text: string) { const ok = (h: unknown): h is { t: number; v: number }[] => Array.isArray(h) && h.length > 0 && h.every((x) => Number.isSafeInteger(x?.t) && Number.isFinite(x?.v) && x.v >= 0); for (const [k, h] of Object.entries(JSON.parse(text) as Record<string, unknown>)) if (ok(h)) this.depth.set(k, new Lowest(h)); }
  /** somebody has this market open */
  hot(id: string) { if (this.markets.has(id)) this.hotUntil.set(id, this.o.now() + HOT_MS); }
  /** since when a market owes an order an answer: a price that is newer than it, or that its pools were read and give none */ private owes = new Map<string, number>(); private anew: number[] = [];
  /** the market whose order waits in vain, though a node answers and the chain runs, and no other market has a price either (one alone has pools that cannot be read: to start anew would only cost the others theirs) */
  stuck(): string | undefined {
    const t = this.o.now(), from = this.anew[this.anew.length - 1] ?? 0; if (t - (this.o.answered?.() ?? 0) > ANSWER_MS || t - this.o.slots.movedAt > STALL_MS || t - from < AGAIN_FROM_MS || this.anew.filter((x) => t - x < 3_600_000).length >= FROM_MOST) return undefined;
    if (this.o.slots.doubted || [...this.last.values()].some((x) => t - x.at < STUCK_MS)) return undefined; // (when only one node is left and it alone says that the chain stood still, to forget that would believe it)
    return [...this.owes].find(([, a]) => t - a > STUCK_MS)?.[0];
  }
  /** goes on with nodes that were set up anew; the markets, the least depths and who listens stay */
  start(heard: Heard) { this.o.stop?.(); this.anew = [...this.anew, this.o.now()].slice(-FROM_MOST); this.o = { ...this.o, ...heard }; this.free = [...heard.lanes]; this.owes.clear(); this.lag = 100; }
  /** an order for this market has just arrived */
  order(id: string) { if (!this.markets.has(id)) return; this.hot(id); if (!this.owes.has(id)) this.owes.set(id, this.o.now()); const b = this.o.now(), w = this.want.get(id); if (w) w.b = b; else this.want.set(id, { a: b, b }); }
  get hotCount() { const t = this.o.now(); return [...this.hotUntil.values()].filter((x) => x > t).length; }
  /**
   * Which markets to read now: those with an order whose slot the node should have (the one that was read longest ago first; of equal ones a different one each time), and with them, one for every two, the ones that
   * were not read for URGENT_MS, those that waited longest first (two for every one when that is LAST_MS). So nobody's orders take the whole of a call, and the other markets keep their prices. What is free in a call goes to the ones that are due. Due ones alone are read only while calls are left for orders.
   */
  pick(t: number): FeedMarket[] {
    for (const [id, w] of this.want) if (t - w.a > WANT_MS) { if (t - w.b > WANT_MS) this.want.delete(id); else w.a = w.b; }
    const left = this.o.reads.have(t); if (left < 1) return [];
    const wait: FeedMarket[] = [], due: { m: FeedMarket; over: number; ago: number }[] = [];
    for (const m of this.markets.values()) {
      const w = this.want.get(m.id), ago = t - (this.readAt.get(m.id) ?? 0), tried = t - (this.triedAt.get(m.id) ?? 0);
      if (w) { const s = this.o.slots.at(w.a + EARLY_MS, t), ready = s === undefined ? undefined : this.o.slots.start(s + 1, t); if (tried >= AGAIN_MS && (ready === undefined || t >= ready + this.lag)) wait.push(m); }
      else { const over = ago / ((this.hotUntil.get(m.id) ?? 0) > t ? OPEN_MS : COLD_MS); if (over >= 1 && tried >= RETRY_MS) due.push({ m, over, ago }); }
    }
    if (!wait.length && left < 3) return [];
    // what a read costs is accounts: a pool with a step at every price takes 80 of the 100 in a call, others 3 to 10. So the shares are counted in accounts, and of the orders that wait the ones that cost more wait longer, by the root of it
    const steps: Partial<Pick<PoolReader, "cost">> = this.o.lanes[0]?.reader ?? {}, seen = new Set<string>(), costs = (m: FeedMarket, keep = false) => { let n = 0, all = 0; const own = new Set<string>(); for (const l of legsOf(m)) for (const [x, c] of [[l.pool, steps.cost?.(l) ?? 3], ...(l.quote ? [[l.quote.pool, 3]] : [])] as [string, number][]) if (!seen.has(x) && !own.has(x)) { own.add(x); all += c; if (x !== l.quote?.pool) n += c; } if (keep) own.forEach((x) => seen.add(x)); return { n, /** with the pool of its SOL, which many share */ all }; };
    due.sort((x, y) => y.over - x.over); const turn = wait.length ? this.turn++ : 0, k = wait.length ? turn % wait.length : 0, rank = new Map(wait.map((m) => [m, (t - (this.readAt.get(m.id) ?? 0)) / Math.sqrt(costs(m).n || 1)])), first = [...wait.slice(k), ...wait.slice(0, k)].sort((x, y) => rank.get(y)! - rank.get(x)!), then = due.filter((x) => x.ago >= URGENT_MS).map((x) => x.m), rest = due.filter((x) => x.ago < URGENT_MS).map((x) => x.m), out: FeedMarket[] = [], last = (due.reduce((n, x) => Math.max(n, x.ago), 0)) >= LAST_MS;
    let keys = 2, orders = last && turn % 3 !== 0 && first.length && then.length && costs(first[0]!).all + costs(then[0]!).all + 2 > MAX_KEYS_PER_READ ? 1 : 0, others = 0; // (no room for both: two calls of three to the one without an order)
    for (let missed = 0; missed < 30 && keys + 3 <= MAX_KEYS_PER_READ && (first.length || then.length || rest.length); ) {
      const mine = then.length > 0 && (!first.length || (last ? others < 2 * orders : 2 * (others + 3) <= orders)), m = (mine ? then : first.length ? first : rest).shift()!, { n, all } = costs(m); if (out.length && keys + all > MAX_KEYS_PER_READ) { missed++; continue; }
      costs(m, true); keys += all; out.push(m); if (mine) others += n; else orders += n;
    }
    return out;
  }
  async round(): Promise<void> {
    const lane = this.free.pop(); if (!lane) return;
    try {
      const t = this.o.now(), ms = this.pick(t); if (!ms.length) return; this.o.reads.take(); const first = new Set(ms.filter((m) => { const w = this.want.get(m.id); return w && (this.triedAt.get(m.id) ?? 0) < w.a; }).map((m) => m.id)); ms.forEach((m) => this.triedAt.set(m.id, t)); lane.reset();
      const legs = ms.flatMap((m) => legsOf(m).flatMap((l) => (l.quote ? [l, l.quote] : [l]))), mine = new Set(ms.flatMap((m) => legsOf(m).map(legKey)));
      const res = await lane.reader.sample(legs, mine), slot = lane.slot(), end = this.o.now(), over = slot === undefined ? undefined : this.o.slots.start(slot + 1, end), at = over === undefined ? undefined : Math.min(over, end) - EARLY_MS; // (a state that we have is of a slot that is over)
       if (at === undefined || end - at > LATE_MS) { this.fail("a node far behind, or no slots heard"); return; }
      for (const m of ms) {
        const w = this.want.get(m.id); if (!legsOf(m).some((l) => [l, l.quote].some((y) => y && res.get(legKey(y)) instanceof Unread))) this.readAt.set(m.id, t);
        if (w && first.has(m.id)) this.lag = Math.min(600, Math.max(0, this.lag + (at > w.a ? -10 : 20))); // two of three first reads have the slot
        const known = !legsOf(m).some((l) => [l, l.quote].some((y) => y && res.get(legKey(y)) instanceof Unread)), p = priceOf(m, lane.reader, (l) => res.get(legKey(l)) === null); if (known && !p && at > (this.owes.get(m.id) ?? Infinity)) this.owes.delete(m.id); if (!p) continue;
        // a pool that the node did not answer for has its money still: with more in it than in those that were read there is no price in this round. The small one alone is cheap to push
        const unread = (l?: PoolLeg) => !!l && res.get(legKey(l)) instanceof Unread, away = legsOf(m).reduce((n, l) => n + (unread(l) || unread(l.quote) ? (lane.reader.quoteReserve(l) ?? Infinity) * (l.quote ? lane.reader.spot(l.quote)?.price ?? Infinity : 1) : 0), 0); if (2 * away > p.depthUsd) continue;
        if ((this.last.get(m.id)?.at ?? 0) >= at) continue; // nothing newer than what was said already
        let low = this.depth.get(m.id); if (!low) this.depth.set(m.id, (low = new Lowest())); const room = BigInt(Math.floor(low.add(p.depthUsd, end, !legsOf(m).some((l) => [l, l.quote].some((y) => y && res.get(legKey(y)) instanceof Unread))) * (this.o.capShare ?? CAP_OF_DEPTH) * 1e6)), x = { m: m.id, at, px: `${p.px}`, capUsd: `${room < m.capUsd ? room : m.capUsd}` };
        this.last.set(m.id, x); if (at > (this.owes.get(m.id) ?? Infinity)) this.owes.delete(m.id); if (w && at > w.b) this.want.delete(m.id); else if (w && at > w.a) w.a = at; this.o.send(x);
      }
    } catch (e) { if (/429|too many/i.test(String((e as Error)?.message))) this.o.reads.refused(); this.fail(String((e as Error)?.message ?? e).slice(0, 160)); } finally { if (this.o.lanes.includes(lane)) this.free.push(lane); }
  }
  private fail(why: string) { if (this.fails++ % 50 === 0) this.o.log(`pools: ${why}`); }
}
