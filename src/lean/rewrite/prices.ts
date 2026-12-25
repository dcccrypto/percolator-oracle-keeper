/**
 * rewrite/prices.ts — keeps the price of every served market near its feed and young.
 *
 * The program does the work: FeedRelay's `Crank` (or, for a market of the manifest on the OracleAdapter, `Record` + `Crank`) reads the feed, clamps the step to `maxMoveBps` and adds the funding.
 * This decides only WHEN to send one: the feed is far enough away, the price gets old, or funding is due. Funding is in index units (1/10,000 of a price unit) in this Core; nothing here computes it.
 * A market with open positions comes first and in transactions of its own group; an empty one takes any price in one step, so it can wait for a larger gap.
 */
import { decodeSolLog64, errText } from "./core.js";
import { EVT_CRANK, EVT_HOLD, crank, holdSlots } from "./vendor/companions/feedrelay.js";
import { PUSH_AGE } from "./vendor/companions/orders.js";
import { FEED_SIZE, parseFeed } from "./vendor/companions/pushfeed.js";
import { STATUS, adapterRecordAndCrank, type Market } from "./vendor/core2/index.js";
import { parsePriceUpdateV2 } from "../vendor/percolator-cli/lean/pyth.js";
import type { PublicKey } from "@solana/web3.js";
import type { Acct } from "./chain.js";
import type { Batcher, Item } from "./batch.js";
import type { Pins, Served } from "./registry.js";

/** the relay takes no price from further ahead than this */ const EARLY_S = 30n, /** a price is used for so long when the reads after it do not bring it */ FEED_MS = 10_000;
export const GAP_BPS = 10n, GAP_EMPTY_BPS = 25n, FUND_MS = 60_000;
/** the newest slots of its life in which a price is renewed whatever the feed does: the relay's own rule, and not later than 3/4 of its life for any other */
export const renewAt = (maxStaleness: bigint): bigint => { const h = holdSlots(maxStaleness), q = (maxStaleness * 3n) / 4n; return h < q ? h : q; };
/** `ageS`: seconds, for a PushFeed slots. `limited`: only there, the price that the mark follows (at most 10 % a minute); `price` is then what the pushers say now */
export interface FeedPrice { price: bigint; ageS: bigint; limited?: bigint; /** how far the price may be off, same unit */ conf?: bigint; /** the slot it was agreed on (PushFeed) */ at?: bigint; /** the second that a Pyth price was published in */ made?: bigint }
/** price of a feed account in 1e-6, or why there is none */
export function feedPrice(a: Acct | null | undefined, unix: bigint | null): FeedPrice | string {
  if (!a) return "the price account does not show"; if (unix === null) return "the clock does not show";
  try { const p = parsePriceUpdateV2(a.data.subarray(0, 134)); if (!p.full || p.priceE6 === null) return "the price account has no verified price"; if (p.publishTime > unix + EARLY_S) return `its feed price is from ${p.publishTime - unix} s ahead of the chain's clock: the program refuses it`; return { price: p.priceE6, ageS: unix - p.publishTime, made: p.publishTime, ...(p.confE6 !== null ? { conf: p.confE6 } : {}) }; } catch { return "the price account is not a Pyth price"; }
}
/** The same of a PushFeed account. A pause clears the price: then there is none, as in the program. Its age counts to the slot of the answer, when that is at most LAG_SLOTS behind the newest one: a node that is late shows an old price, and the program
 *  has a newer one (the stops of a pool waited for nothing). The seconds since its newest post count too: slots do not pass while the chain stands still, and after that the program takes no price from before (ops 16, 22 and 23).
 *  As there, the posts made until the slot in which the pushers agreed show the time (`lastAggSlot`), not only those until the slot of the price: a pusher keeps only its last post */
export function pushPrice(a: Acct | null | undefined, slot: number, unix: bigint | null = null): FeedPrice | string {
  if (!a) return "the price account does not show"; if (a.data.length !== FEED_SIZE) return "the price account is not a PushFeed";
  const f = parseFeed(a.data); if (f.paused) return "its price feed is paused"; if (f.price === 0n || f.limPrice === 0n) return "its price feed has no price yet: two pushers have to agree";
  const now = BigInt(Math.max(a.slot, slot - LAG_SLOTS)), slots = now > f.publishSlot ? now - f.publishSlot : 0n, time = f.posts.reduce((n, x) => (x.postSlot <= f.lastAggSlot && x.pubTime > n ? x.pubTime : n), 0n), secs = unix !== null && unix > time ? unix - time : 0n; return { price: f.price, limited: f.limPrice, ageS: secs > slots ? secs : slots, at: f.publishSlot };
}
const LAG_SLOTS = 40;
/** all units and contracts are zero: the program then takes any price */
export const isEmpty = (m: Market): boolean => m.oiLong === 0n && m.oiShort === 0n && m.rawBasisLong === 0n && m.rawBasisShort === 0n;
/** The oldest price of our pushers, in slots, that op 22 is sent on, and the mark is moved to: the program takes both as long as the relay does. Ten slots are left for landing */ export const oldest = (most: bigint): bigint => (most > 20n ? most - 10n : most / 2n);
export const gapBps = (mark: bigint, feed: bigint): bigint => (mark === 0n ? 10_000n : ((feed > mark ? feed - mark : mark - feed) * 10_000n) / mark);

export class Prices {
  /** some market with positions is behind its feed: come back soon. Ours, and those of users */
  behind = false; behindUser = false;
  /** market -> why its price is not renewed now (health) */
  readonly alarms = new Map<string, string>();
  /** market -> the last feed price seen, with its age */
  readonly feeds = new Map<string, FeedPrice>();
  /** markets whose feed has too wide a range: the program refuses its price */ readonly unsure = new Set<string>(); /** a mark of so few atoms that the largest step is less than one: nothing can move it any more */ readonly stuck = new Set<string>();
  private readonly fundMs = new Map<string, number>(); private readonly seen = new Map<string, bigint>(); /** when a feed was read last, and how old its price was then */ private readonly readAt = new Map<string, { ms: number; slot: number; ageS: bigint }>();
  /** Is a pool on this market that loses when the mark goes up (or down), or is a side of it too large? Its stops take no price over PUSH_AGE, so then the mark does not move on one either (with one of three pushers away a pool lost three quarters of its money) */ against: (market: string, up: boolean) => boolean = () => false; /** is one of its stops on its way and not done, or refused because the price is too old? */ undone: (market: string, slot: number) => boolean = () => false; /** markets whose mark waits for that reason now, and since when: nobody has to move it */ readonly held = new Map<string, number>();
  constructor(private readonly o: { pins: Pins; batch: Batcher; now: () => number; gapBps?: bigint; emptyGapBps?: bigint }) {}

  /** the newest slot was wrong: how old a price was then says nothing */ reset(): void { this.readAt.clear(); }
  /** price accounts of the served markets (few: markets share them) */
  wants(list: readonly Served[]): PublicKey[] { return [...new Map(list.flatMap((s) => s.sources).map((k) => [k.toBase58(), k])).values()]; }

  /** cranks that are due: our own markets first, then by positions, age and distance. `users` = false: the markets of users wait for a later round, and what is known of them stays */
  plan(list: readonly Served[], markets: ReadonlyMap<string, Market>, read: ReadonlyMap<string, Acct | null>, unix: bigint | null, slot: number, users = true, /** false: only these markets, now, because their price changed; what is known of the others stays */ all = true, /** markets that this round did not ask for: what is known of them stays */ rest?: ReadonlySet<string>): Item[] {
    const out: { i: Item; rank: bigint }[] = [], t = this.o.now(); if (all) this.behind = false; if (all && users) this.behindUser = false; const names = new Set(list.map((s) => s.key));
    if (all) for (const m of [this.alarms, this.feeds, this.fundMs, this.seen, this.unsure, this.stuck, this.readAt, this.held]) for (const k of m.keys()) if (!names.has(k)) m.delete(k);
    for (const s of list) if ((s.official || users) && !rest?.has(s.key)) try {
      this.unsure.delete(s.key); this.stuck.delete(s.key); const waits = this.held.get(s.key); this.held.delete(s.key); const m = markets.get(s.key); if (!m) { this.alarms.set(s.key, "its market does not show"); continue; }
      if (m.status !== STATUS.ACTIVE) { this.alarms.delete(s.key); this.feeds.delete(s.key); continue; }
      const last = this.seen.get(s.key); if (last === undefined || m.lastOracleSlot > last) { if (last !== undefined) { this.o.batch.landed(s.key); this.fundMs.set(s.key, t); } this.seen.set(s.key, m.lastOracleSlot); }
      const age = BigInt(slot) > m.lastOracleSlot ? BigInt(slot) - m.lastOracleSlot : 0n, old = m.markPrice > 0n && age > m.maxStaleness, late = old ? `its price is ${age} slots old (limit ${m.maxStaleness}): ` : "";
      if (s.halted) { this.alarms.set(s.key, `${late}the guardian stopped its relay`); this.feeds.delete(s.key); continue; }
      if (s.sources.some((x) => !read.has(x.toBase58()))) { const f = this.feeds.get(s.key), at = this.readAt.get(s.key); if (f && at && t - at.ms <= FEED_MS) { const ageS = at.ageS + BigInt(s.push ? Math.max(0, slot - at.slot) : Math.ceil((t - at.ms) / 1_000)); this.feeds.set(s.key, { ...f, ageS }); } else this.feeds.delete(s.key); continue; } // a part of the read that did not come: what was read a moment ago still counts, and gets older
      const src = read.get(s.sources[0].toBase58()), f = s.push ? pushPrice(src, slot, unix) : feedPrice(src, unix); if (typeof f === "string") { this.alarms.set(s.key, late + f); this.feeds.delete(s.key); continue; }
      const q = s.sources[1] ? feedPrice(read.get(s.sources[1].toBase58()), unix) : null; if (typeof q === "string") { this.alarms.set(s.key, late + q); this.feeds.delete(s.key); continue; }
      const target = q ? (q.price ? (f.price * 1_000_000n) / q.price : 0n) : f.limited ?? f.price, ageS = q && q.ageS > f.ageS ? q.ageS : f.ageS; if (target === 0n) continue;
      this.readAt.set(s.key, { ms: t, slot, ageS }); this.feeds.set(s.key, { price: s.push ? f.price : target, ageS, ...(s.push ? { limited: target, at: f.at } : { made: f.made }) });
      const soon = () => { if (s.official) this.behind = true; else this.behindUser = true; }, empty = isEmpty(m), gap = gapBps(m.markPrice, target), both = m.oiLong > 0n && m.oiShort > 0n && m.fundingCfg !== 0n, renew = age >= renewAt(m.maxStaleness);
      const far = gap >= (empty ? this.o.emptyGapBps ?? GAP_EMPTY_BPS : this.o.gapBps ?? GAP_BPS), fund = both && t - (this.fundMs.get(s.key) ?? 0) >= FUND_MS;
      // the program refuses an older feed price (2 s of doubt: our clock is the one of the last block; a slot is exact)
      const unit = s.push ? "slots" : "s"; if (ageS > s.maxSourceAge + (s.push ? 0n : 2n)) { if (far || renew || old || m.markPrice === 0n || s.push /* nobody can open there without a young one */) { this.alarms.set(s.key, `${late}its feed price is ${ageS} ${unit} old (limit ${s.maxSourceAge} ${unit}): the price pusher has to post`); if (!empty && s.official) soon(); } continue; }
      if ([f, q].some((x) => x?.conf !== undefined && x.conf > (x.price * s.maxConfBps) / 10_000n)) { this.alarms.set(s.key, `${late}its feed is not sure enough of its price (limit ${s.maxConfBps} bps): the program refuses it`); this.unsure.add(s.key); continue; }
      if (!empty && m.markPrice > 0n && target !== m.markPrice && m.markPrice * m.maxMoveBps < 10_000n) { this.stuck.add(s.key); this.alarms.set(s.key, `${late}its mark of ${m.markPrice} atoms can not move any more (one step is at most ${m.maxMoveBps} bps, less than an atom): closings go on at the price of the feed, and the market ends when its mark is too old`); continue; }
      const /** its age to the newest slot. The program counts to there; `ageS` leaves out up to LAG_SLOTS that the node may be late: mostly the program has a newer price than the node shows, and the stops work. While one of them is not done, nobody knows, and the mark does not run */ tip = f.at !== undefined && BigInt(slot) > f.at ? BigInt(slot) - f.at : 0n;
      if (s.push && far && !empty && !renew && !old && (ageS > PUSH_AGE || (tip > PUSH_AGE && this.undone(s.key, slot))) && this.against(s.key, target > m.markPrice)) { this.held.set(s.key, waits ?? t); this.alarms.set(s.key, `its feed price is ${tip > ageS ? tip : ageS} slots old and the stops of its pool take none over ${PUSH_AGE}: the mark waits for the price pushers`); continue; }
      this.alarms.delete(s.key); if (old) this.alarms.set(s.key, `${late}a crank is on its way`);
      if (!empty && far) soon();
      if (!(far || renew || fund) || !this.o.batch.ready(s.key, slot)) continue;
      if (fund) this.fundMs.set(s.key, t); // asked for once a minute, also when the program holds it
      const P = this.o.pins, ixs = s.oracle === "relay" ? [crank(P.feedRelay!, { cfg: s.cfg, market: s.market, source: s.sources[0], relayPda: s.authority, percolator: P.percolator })]
        : adapterRecordAndCrank(P.oracleAdapter!, { cfg: s.cfg, market: s.market, percolator: P.percolator, feed: s.sources[0], feedType: 1, ...(s.sources[1] ? { quoteFeed: s.sources[1], quoteFeedType: 1 } : {}) });
      const worth = ((m.oiLong > m.oiShort ? m.oiLong : m.oiShort) * m.markPrice) / 1_000_000n, group = worth >= 1_000_000n ? "positions" : "empty";
      out.push({ rank: (s.official ? 1n << 62n : 0n) + (group === "positions" ? 1n << 60n : 0n) + (renew ? 1n << 50n : 0n) + gap, i: { key: s.key, ...(group === "positions" ? { market: s.key } : {}), ixs, group, own: s.official, ...(s.official && group === "positions" ? { quick: true, price: true } : {}), must: group === "positions", ...(renew ? { renew } : {}), ...(group === "positions" || s.official ? { maxPauseMs: 15_000 } : {}), text: `${s.name} ${m.markPrice} -> ${target} (${m.markPrice === 0n ? "first price" : far ? `${gap} bps` : renew ? `${age} slots old` : "funding"})` } });
    } catch (e) { this.alarms.set(s.key, `left out: ${errText(e).slice(0, 120)}`); } // never at the cost of the other markets
    return out.sort((a, b) => (b.rank > a.rank ? 1 : b.rank < a.rank ? -1 : 0)).map((x) => x.i);
  }
}
/** a relay crank that worked but was held by the program changed nothing */
export const heldLogs = (logs: string[]): boolean => { const e = decodeSolLog64(logs).map((x) => x.tag); return e.includes(EVT_HOLD) && !e.includes(EVT_CRANK); };
