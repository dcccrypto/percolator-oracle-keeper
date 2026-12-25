/**
 * rewrite/prices.ts — keeps the price of every served market near its feed and young.
 *
 * The program does the work: FeedRelay's `Crank` (or, for a market of the manifest on the OracleAdapter, `Record` + `Crank`) reads the feed, clamps the step to `maxMoveBps` and adds the funding.
 * This decides only WHEN to send one: the feed is far enough away, the price gets old, or funding is due. Funding is in index units (1/10,000 of a price unit) in this Core; nothing here computes it.
 * A market with open positions comes first and in transactions of its own group; an empty one takes any price in one step, so it can wait for a larger gap.
 */
import { decodeSolLog64, errText } from "./core.js";
import { EVT_CRANK, EVT_HOLD, crank, holdSlots } from "./vendor/companions/feedrelay.js";
import { FEED_SIZE, parseFeed } from "./vendor/companions/pushfeed.js";
import { STATUS, adapterRecordAndCrank, type Market } from "./vendor/core2/index.js";
import { parsePriceUpdateV2 } from "../vendor/percolator-cli/lean/pyth.js";
import type { PublicKey } from "@solana/web3.js";
import type { Acct } from "./chain.js";
import type { Batcher, Item } from "./batch.js";
import type { Pins, Served } from "./registry.js";

export const GAP_BPS = 10n, GAP_EMPTY_BPS = 25n, FUND_MS = 60_000;
/** the newest slots of its life in which a price is renewed whatever the feed does: the relay's own rule, and not later than 3/4 of its life for any other */
export const renewAt = (maxStaleness: bigint): bigint => { const h = holdSlots(maxStaleness), q = (maxStaleness * 3n) / 4n; return h < q ? h : q; };
/** a feed's price is used for so long after it was read, when the reads after it fail */ const FEED_MS = 10_000;
/** a mark this young is not cranked again when somebody else moves it; and slots in which a crank of ours may still land */ const HELPED = 2n, OURS = 5n, /** and how often it is tried out whether somebody does */ PROBE = 100n;
/** `ageS`: seconds, for a PushFeed slots. `limited`: only there, the price that the mark follows (at most 10 % a minute); `price` is then what the pushers say now */
export interface FeedPrice { price: bigint; ageS: bigint; limited?: bigint; /** how far the price may be off, same unit */ conf?: bigint; /** when it was read, ms */ ms?: number }
/** price of a feed account in 1e-6, or why there is none */
export function feedPrice(a: Acct | null | undefined, unix: bigint | null): FeedPrice | string {
  if (!a) return "the price account does not show"; if (unix === null) return "the clock does not show";
  try { const p = parsePriceUpdateV2(a.data.subarray(0, 134)); if (!p.full || p.priceE6 === null) return "the price account has no verified price"; return { price: p.priceE6, ageS: unix - p.publishTime, ...(p.confE6 !== null ? { conf: p.confE6 } : {}) }; } catch { return "the price account is not a Pyth price"; }
}
/** the same of a PushFeed account. A pause clears the price: then there is none, as in the program */
export function pushPrice(a: Acct | null | undefined, slot: number): FeedPrice | string {
  if (!a) return "the price account does not show"; if (a.data.length !== FEED_SIZE) return "the price account is not a PushFeed";
  const f = parseFeed(a.data); if (f.paused) return "its price feed is paused"; if (f.price === 0n || f.limPrice === 0n) return "its price feed has no price yet: two pushers have to agree";
  const at = BigInt(slot); return { price: f.price, limited: f.limPrice, ageS: at > f.publishSlot ? at - f.publishSlot : 0n };
}
/** all units and contracts are zero: the program then takes any price */
export const isEmpty = (m: Market): boolean => m.oiLong === 0n && m.oiShort === 0n && m.rawBasisLong === 0n && m.rawBasisShort === 0n;
export const gapBps = (mark: bigint, feed: bigint): bigint => (mark === 0n ? 10_000n : ((feed > mark ? feed - mark : mark - feed) * 10_000n) / mark);

export class Prices {
  /** some market with positions is behind its feed: come back soon. Ours, and those of users */
  behind = false; behindUser = false; /** requests are scarce: it is worth finding out who else moves the marks */ scarce = false;
  /** market -> why its price is not renewed now (health) */
  readonly alarms = new Map<string, string>();
  /** market -> the last feed price seen, with its age */
  readonly feeds = new Map<string, FeedPrice>();
  private readonly fundMs = new Map<string, number>(); private readonly seen = new Map<string, bigint>();
  /** market -> slot in which we last asked for its price */ private readonly asked = new Map<string, bigint>(); /** markets whose mark somebody else moves in nearly every slot: a second crank would change nothing */ private readonly helped = new Set<string>(); /** market -> slot in which our crank was held back last to find that out */ private readonly tried = new Map<string, bigint>();
  constructor(private readonly o: { pins: Pins; batch: Batcher; now: () => number; gapBps?: bigint; emptyGapBps?: bigint }) {}

  /** price accounts of the served markets (few: markets share them) */
  wants(list: readonly Served[]): PublicKey[] { return [...new Map(list.flatMap((s) => s.sources).map((k) => [k.toBase58(), k])).values()]; }

  /** cranks that are due: our own markets first, then by positions, age and distance. `users` = false: the markets of users wait for a later round, and what is known of them stays */
  plan(list: readonly Served[], markets: ReadonlyMap<string, Market>, read: ReadonlyMap<string, Acct | null>, unix: bigint | null, slot: number, users = true, /** false: only these markets, now, because their price changed; what is known of the others stays */ all = true, /** markets that this round did not ask for: what is known of them stays */ rest?: ReadonlySet<string>): Item[] {
    const out: { i: Item; rank: bigint }[] = [], t = this.o.now(); if (all) this.behind = false; if (all && users) this.behindUser = false; const names = new Set(list.map((s) => s.key));
    if (all) for (const m of [this.alarms, this.feeds, this.fundMs, this.seen, this.asked, this.helped, this.tried]) for (const k of m.keys()) if (!names.has(k)) m.delete(k);
    for (const s of list) if ((s.official || users) && !rest?.has(s.key)) try {
      const m = markets.get(s.key); if (!m) { this.alarms.set(s.key, "its market does not show"); continue; }
      if (m.status !== STATUS.ACTIVE) { this.alarms.delete(s.key); this.feeds.delete(s.key); continue; }
      const last = this.seen.get(s.key); if (last === undefined || m.lastOracleSlot > last) { if (last !== undefined) { this.o.batch.landed(s.key); this.fundMs.set(s.key, t); } this.seen.set(s.key, m.lastOracleSlot); }
      const age = BigInt(slot) > m.lastOracleSlot ? BigInt(slot) - m.lastOracleSlot : 0n, old = m.markPrice > 0n && age > m.maxStaleness, late = old ? `its price is ${age} slots old (limit ${m.maxStaleness}): ` : "";
      if (s.halted) { this.alarms.set(s.key, `${late}the guardian stopped its relay`); this.feeds.delete(s.key); continue; }
      if (s.sources.some((x) => !read.has(x.toBase58()))) { const f = this.feeds.get(s.key); if (f && t - (f.ms ?? -Infinity) > FEED_MS) this.feeds.delete(s.key); continue; } // a part of the read that did not come: what was read a moment ago still counts
      const src = read.get(s.sources[0].toBase58()), f = s.push ? pushPrice(src, slot) : feedPrice(src, unix); if (typeof f === "string") { this.alarms.set(s.key, late + f); this.feeds.delete(s.key); continue; }
      const q = s.sources[1] ? feedPrice(read.get(s.sources[1].toBase58()), unix) : null; if (typeof q === "string") { this.alarms.set(s.key, late + q); continue; }
      const target = q ? (q.price ? (f.price * 1_000_000n) / q.price : 0n) : f.limited ?? f.price, ageS = q && q.ageS > f.ageS ? q.ageS : f.ageS; if (target === 0n) continue;
      this.feeds.set(s.key, { price: s.push ? f.price : target, ageS, ms: t, ...(s.push ? { limited: target } : {}) });
      const soon = () => { if (s.official) this.behind = true; else this.behindUser = true; }, empty = isEmpty(m), gap = gapBps(m.markPrice, target), both = m.oiLong > 0n && m.oiShort > 0n && m.fundingCfg !== 0n, renew = age >= renewAt(m.maxStaleness);
      const far = gap >= (empty ? this.o.emptyGapBps ?? GAP_EMPTY_BPS : this.o.gapBps ?? GAP_BPS), fund = both && t - (this.fundMs.get(s.key) ?? 0) >= FUND_MS;
      // the program refuses an older feed price (2 s of doubt: our clock is the one of the last block; a slot is exact)
      const unit = s.push ? "slots" : "s"; if (ageS > s.maxSourceAge + (s.push ? 0n : 2n)) { if (far || renew || old || m.markPrice === 0n || s.push /* nobody can open there without a young one */) { this.alarms.set(s.key, `${late}its feed price is ${ageS} ${unit} old (limit ${s.maxSourceAge} ${unit}): the price pusher has to post`); if (!empty && s.official) soon(); } continue; }
      if ([f, q].some((x) => x?.conf !== undefined && x.conf > (x.price * s.maxConfBps) / 10_000n)) { this.alarms.set(s.key, `${late}its feed is not sure enough of its price (limit ${s.maxConfBps} bps): the program refuses it`); continue; }
      this.alarms.delete(s.key); if (old) this.alarms.set(s.key, `${late}a crank is on its way`);
      if (!empty && far) soon();
      // Moved in the last two slots, and not by a crank of ours: the mark can hardly go faster. (Each part of a read has its own bank.) When they stop it is older in the next round, and we crank again. While we crank in every round nobody can tell who
      // moved it: so ours is held back now and then when requests are scarce, which costs a slot or two when we are alone. The price of a market of ours that has just changed is cranked in any case
      const bank = read.get(s.key)?.slot; let hold = false; if (all && bank !== undefined) {
        const now = BigInt(bank), young = now <= m.lastOracleSlot + HELPED && m.markPrice > 0n && !empty, from = this.tried.get(s.key) ?? -PROBE;
        if (young && (this.helped.has(s.key) || m.lastOracleSlot > (this.asked.get(s.key) ?? -OURS) + OURS)) { this.helped.add(s.key); this.tried.set(s.key, now); }
        else if (young && this.scarce && (now - from >= PROBE || now - from <= 2n * OURS)) { hold = true; if (now - from >= PROBE) this.tried.set(s.key, now); }
        else if (far || renew) { this.helped.delete(s.key); if (now - from <= 2n * OURS) this.tried.set(s.key, now - 2n * OURS - 1n); } // (a crank of ours in between, because the feed told its new price, changes nothing about it. A mark that has nowhere to go says nothing. Nobody moved it: the trial is over)
      }
      if (!(far || renew || fund) || hold || (this.helped.has(s.key) && (all || !s.official)) || !this.o.batch.ready(s.key, slot)) continue;
      this.asked.set(s.key, BigInt(slot)); if (fund) this.fundMs.set(s.key, t); // asked for once a minute, also when the program holds it
      const P = this.o.pins, ixs = s.oracle === "relay" ? [crank(P.feedRelay!, { cfg: s.cfg, market: s.market, source: s.sources[0], relayPda: s.authority, percolator: P.percolator })]
        : adapterRecordAndCrank(P.oracleAdapter!, { cfg: s.cfg, market: s.market, percolator: P.percolator, feed: s.sources[0], feedType: 1, ...(s.sources[1] ? { quoteFeed: s.sources[1], quoteFeedType: 1 } : {}) });
      const worth = ((m.oiLong > m.oiShort ? m.oiLong : m.oiShort) * m.markPrice) / 1_000_000n, group = worth >= 1_000_000n ? "positions" : "empty";
      out.push({ rank: (s.official ? 1n << 62n : 0n) + (group === "positions" ? 1n << 60n : 0n) + (renew ? 1n << 50n : 0n) + gap, i: { key: s.key, ...(group === "positions" ? { market: s.key } : {}), ixs, group, own: s.official, ...(s.official && group === "positions" ? { quick: true } : {}), must: group === "positions", ...(renew ? { renew } : {}), ...(group === "positions" || s.official ? { maxPauseMs: 15_000 } : {}), text: `${s.name} ${m.markPrice} -> ${target} (${m.markPrice === 0n ? "first price" : far ? `${gap} bps` : renew ? `${age} slots old` : "funding"})` } });
    } catch (e) { this.alarms.set(s.key, `left out: ${errText(e).slice(0, 120)}`); } // never at the cost of the other markets
    return out.sort((a, b) => (b.rank > a.rank ? 1 : b.rank < a.rank ? -1 : 0)).map((x) => x.i);
  }
}
/** a relay crank that worked but was held by the program changed nothing */
export const heldLogs = (logs: string[]): boolean => { const e = decodeSolLog64(logs).map((x) => x.tag); return e.includes(EVT_HOLD) && !e.includes(EVT_CRANK); };
