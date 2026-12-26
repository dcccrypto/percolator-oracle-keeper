/**
 * Value per market from the fresh source prices.
 *   price   = median of the fresh prices (even count: mean of the two middle values, rounded down), integer units of 10^unitExp
 *             One pool that counts (the token has no other, or no other can be read) and Jupiter: the pool's average, and only while Jupiter's last trade was made in the last ONE_POOL_TRADE_SEC and is within HOLD_BPS of
 *             it. Too far apart, or no young trade: no value, until they agree again. With one pool nobody can know which of the two is right, so in doubt there is no price: never the pool alone, never the trade alone
 *   conf    = half the spread (max - min) of the used prices
 *   pubTime = the OLDEST used source time (with one pool: the pool's) (unix s), never in the future, told in the chain's time: so many seconds before its clock as the source is old
 * A source past its own max age is dropped (never carried). Fewer than minSources fresh, spread > maxSpreadBps, a value the program would skip
 * (conf*1e4 > confCapBps*price, or older than maxAgeSecs) -> no value this tick, with the reason.
 */
import { aggregate, MAX_PRICE, type KeyEnt, type Params, type parseFeed } from "./client.ts";
import type { Policy } from "./policy.ts";

export interface Obs {
  kind: string; id: string; maxAgeSec: number;
  /** USD price as read; undefined when the fetch failed */
  price?: number; /** unix seconds of the data (see each source for what it means) */ time?: number; err?: string;
  /** Jupiter only: when the trade was made that it tells (unix s); left out when nobody knows. `time` is when it answered */ made?: number;
}
/** old = Jupiter's last trade is older than TRADE_YOUNG_SEC: it says nothing about pools that agree. apart = left out, since most others agree without it
 *  witness = not a price itself, but it says that the only fresh pool is right: Jupiter's young trade, or a pool that was read before our last post */
export type ObsState = "fresh" | "stale" | "behind" | "future" | "error" | "bad_price" | "old" | "apart" | "witness";
export interface ObsEval extends Obs { state: ObsState; units?: bigint }

export type SkipReason = "min_sources" | "spread" | "conf_cap" | "too_old" | "pubtime_regress" | "allowlist" | "feed_mismatch" | "paused" | "key_inactive" | "not_due" | "no_data" | "old_read" | "no_base";
export type ValueResult =
  | { ok: true; price: bigint; conf: bigint; pubTime: bigint; used: ObsEval[]; all: ObsEval[] }
  | { ok: false; reason: SkipReason; detail: string; all: ObsEval[] };

/** how far ahead of our clock a source time may be before the source is dropped (clock skew between hosts) */
export const FUTURE_SLACK_SEC = 5;

export function toUnits(usd: number, unitExp: number): bigint | null {
  const x = usd * 10 ** -unitExp;
  if (!Number.isFinite(x) || x < 1) return null;
  const r = Math.round(x);
  if (!Number.isSafeInteger(r) || BigInt(r) > MAX_PRICE) return null;
  return BigInt(r);
}

/** a Post lands a few seconds after the read: sources must still be inside the program's maxAgeSecs when it does */
export const LANDING_MARGIN_SEC = 3;

export function evalObs(policy: Pick<Policy, "unitExp">, o: Obs, nowSec: number, maxAgeCapSec = Infinity): ObsEval {
  if (o.price === undefined || o.time === undefined) return { ...o, state: "error" };
  const units = toUnits(o.price, policy.unitExp);
  if (units === null) return { ...o, state: "bad_price" };
  if (o.time > nowSec + FUTURE_SLACK_SEC) return { ...o, state: "future", units };
  if (nowSec - o.time > Math.min(o.maxAgeSec, maxAgeCapSec)) return { ...o, state: "stale", units };
  return { ...o, state: "fresh", units };
}

/** a token with one pool that counts has a price only while Jupiter's last trade is at most this far from the pool's average */
export const HOLD_BPS = 150n;
/** and only while that trade is at most this old. Measured on 25 and 26 Dec 2026 on 18 tokens with one pool (share of the day with a price): 60 s 58 %, 2 min 71 %, 5 min 84 %, 10 min 91 %. An older trade does not let
 *  anybody push the pool further than HOLD_BPS from it */
export const ONE_POOL_TRADE_SEC = 300;
/** a trade counts beside several pools for this long (their price is a mean of 20 s): whoever makes one far off has to make the next one a minute later */
export const TRADE_YOUNG_SEC = 60;
/** how far Jupiter may be from pools that agree with each other */
export const FAR_BPS = 500;
/** Jupiter silent for longer than this is told (pusher.ts) */
export const QUIET_ALARM_SEC = 60;

export function medianUnits(xs: bigint[]): bigint {
  if (!xs.length) throw new Error("median of nothing");
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2n;
}

export interface ValueOpts {
  /** on-chain set params: skip locally what the program would skip */
  confCapBps?: bigint; maxAgeSecs?: bigint;
  /** this pusher's stored post (same key generation): the program skips a pubTime older than this */
  storedPubTime?: bigint;
  /** how many seconds the chain's clock is behind ours (negative: ahead of it); 0 = the same, or not known (`clockShift` in pusher.ts) */
  behindSec?: number;
}
export function computeValue(policy: Policy, obs: Obs[], nowSec: number, o: ValueOpts = {}): ValueResult {
  // a source too old for the program's maxAgeSecs (minus the landing margin) is dropped like any stale source, instead of making the whole market too old
  const cap = o.maxAgeSecs !== undefined ? Math.max(1, Number(o.maxAgeSecs) - LANDING_MARGIN_SEC) : Infinity;
  // so is one from before our last post: the program would skip a value with its time, and the others may be enough without it
  // `onChain`: the time that a post gives for a source of our time t. The program compares it with the chain's clock and takes none that is ahead of that by more than maxFutureSecs, so it is as many seconds before the
  // chain's now as the source is old. The stored time of our last post may stand, if it is no later than the source's own: the two clocks do not run evenly, and the program takes none that goes back
  const shift = o.behindSec ?? 0, onChain = (t: number): bigint => { const real = BigInt(Math.floor(t)), said = BigInt(Math.floor(t) - shift), was = o.storedPubTime ?? 0n; return said < was && was <= real ? was : said; };
  const all = obs.map((x) => evalObs(policy, x, nowSec, cap)).map((x) => (x.state === "fresh" && o.storedPubTime !== undefined && onChain(x.time!) < o.storedPubTime ? { ...x, state: "behind" as const } : x));
  const jup = all.find((x) => x.kind === "jupiter-v3"), first = all.filter((x) => x.state === "fresh" && x.kind === "pool"), age = jup?.made === undefined ? undefined : nowSec - jup.made;
  const states = (): string => all.map((x) => `${x.kind}=${x.state}`).join(","), no = (reason: SkipReason, detail: string): ValueResult => ({ ok: false, reason, detail, all });
  // A token with several pools of which one can be posted now. The other was read, only a moment earlier: the two agree, or there is no price
  const second = first.length === 1 && jup ? all.filter((x) => x.state === "behind" && x.kind === "pool") : [];
  for (const x of second) x.state = "witness";
  // conf: half of how far the sources are apart; no wider than what the policy allows between two of them and the program takes in a post
  const bounded = (gap: bigint, price: bigint): bigint => [gap / 2n, (price * BigInt(Math.round(policy.maxSpreadBps * 1_000))) / 20_000_000n, ...(o.confCapBps !== undefined ? [(price * o.confCapBps) / 10_000n] : [])].reduce((x, y) => (y < x ? y : x));
  if (jup && first.length === 1 && !second.length && all.every((x) => x.state !== "fresh" || x === jup || x === first[0])) {
    const pool = first[0]!, price = pool.units!;
    if (jup.state !== "fresh" && jup.state !== "behind") return no("min_sources", `one pool, and Jupiter does not answer (${states()})`);
    if (age === undefined || age > ONE_POOL_TRADE_SEC) return no("min_sources", `one pool, and no trade is known from the last ${ONE_POOL_TRADE_SEC} s (${age === undefined ? "when the last one was is not known" : `the last one was ${Math.round(age)} s ago`})`);
    const trade = jup.units!, gap = trade > price ? trade - price : price - trade;
    if (gap * 10_000n > HOLD_BPS * trade) return no("spread", `one pool at ${price}, and the last trade was at ${trade}: more than ${HOLD_BPS} bps apart`);
    if (policy.minSources > 2) return no("min_sources", `one pool and Jupiter < minSources ${policy.minSources}`);
    jup.state = "witness"; const made = Math.floor(Math.min(pool.time!, nowSec));
    return { ok: true, price, conf: bounded(gap, price), pubTime: onChain(made), used: [pool, jup], all };
  }
  if (jup?.state === "fresh" && age !== undefined && age > TRADE_YOUNG_SEC) jup.state = "old";
  // Jupiter tells the last trade, a pool its mean of 20 s: when the price moves by 5 % a minute they are more than the allowed spread apart, though nothing is wrong, and the feed was silent for up to 50 s, just then (19 hours of real prices). So when enough pools agree with each other,
  // Jupiter may be up to FAR_BPS from them and is left out. Further away there is no price: thin pools can be moved together, and Jupiter is what tells. And one pool of three or more that is far from Jupiter while most are near it is left out: one thin pool, cheap to move, stopped the whole market
  // It is left out from where half the distance is more than the range that the program takes in a post (`wide`): between that and the allowed spread there was no price either (two pools 1 to 2 % from the last trade of a quiet token: for hours)
  const off = (l: readonly ObsEval[], bps: number): boolean => { const v = l.map((x) => x.units!); return (v.reduce((a, b) => (b > a ? b : a)) - v.reduce((a, b) => (b < a ? b : a))) * 10_000_000n > BigInt(Math.round(bps * 1_000)) * medianUnits(v); };
  const fresh = all.filter((x) => x.state === "fresh"), j = fresh.find((x) => x.kind === "jupiter-v3"), deep = [...fresh.filter((x) => x.kind === "pool"), ...second], most = policy.maxSpreadBps, wide = Math.min(most, o.confCapBps !== undefined ? 2 * Number(o.confCapBps) : Infinity); let apart = 0n;
  if (j && deep.length >= Math.max(2, policy.minSources) && deep.length === fresh.length - 1 + second.length && (second.length > 0 || off(fresh, wide))) {
    const mid = medianUnits(deep.map((x) => x.units!)), near = deep.filter((x) => !off([x, j], most));
    if (!off(deep, most)) { if (!off([{ ...j, units: mid }, j], Math.max(most, FAR_BPS))) { j.state = "apart"; apart = j.units! > mid ? j.units! - mid : mid - j.units!; } }
    else if (deep.length >= 3 && near.length * 2 > deep.length && !off([...near, j], most)) for (const x of deep) if (!near.includes(x)) x.state = "apart";
  }
  const used = all.filter((x) => x.state === "fresh");
  if (second.length && off([...first, ...second], most)) return no("spread", `the pools do not agree (${states()})`);
  if (used.length + second.length < policy.minSources && used.length + all.filter((x) => x.state === "behind").length >= policy.minSources) return no("pubtime_regress", `only ${used.length} sources are not older than the stored ${o.storedPubTime} (${states()})`);
  if (used.length + second.length < policy.minSources) return no("min_sources", `${used.length} fresh < minSources ${policy.minSources} (${states()})`);
  const prices = used.map((x) => x.units!), price = medianUnits(prices), min = prices.reduce((a, b) => (b < a ? b : a)), max = prices.reduce((a, b) => (b > a ? b : a)), spread = max - min;
  if (off(used, most)) return no("spread", `spread ${spread} of ${price} > ${policy.maxSpreadBps} bps`);
  const conf = apart > 0n ? bounded(apart > spread ? apart : spread, price) : spread / 2n;
  if (o.confCapBps !== undefined && conf * 10_000n > o.confCapBps * price) return no("conf_cap", `conf ${conf} of ${price} > confCapBps ${o.confCapBps}`);
  const oldest = used.reduce((a, b) => (b.time! < a ? b.time! : a), Infinity);
  const made = Math.floor(Math.min(oldest, nowSec)), pubTime = onChain(made);
  if (o.maxAgeSecs !== undefined && BigInt(Math.floor(nowSec) - made) > o.maxAgeSecs) return no("too_old", `oldest used source is ${Math.floor(nowSec) - made}s old > on-chain maxAgeSecs ${o.maxAgeSecs}`);
  if (o.storedPubTime !== undefined && pubTime < o.storedPubTime) return no("pubtime_regress", `pubTime ${pubTime} < stored ${o.storedPubTime}`);
  return { ok: true, price, conf, pubTime, used, all };
}

/** 400 ms slots */
export const SLOTS_PER_MIN = 150n;
/** most time one step is given (18 s). A quorum's oldest post is 25-40 slots old at 10 s ticks, so a walk is not slowed; after a silence every pusher has room at once, and two that
 * see different sources would swing the price by both their rooms */
export const STEP_SLOTS = 45n;
/** a price the feed had, the oldest post behind it, when this pusher read it (`slot`: its own clock in slots of 400 ms, never a slot a node named) and the slot of the aggregation that set it. `cleared` = a pause took it off the chain and nothing has been
 * published since: "exact" when it is that last price, "quorum" when it is what the program makes of the posts left from then */
export interface Seen { price: bigint; publishSlot: bigint; slot: bigint; agg?: bigint; cleared?: "exact" | "quorum" }
/** a reading further behind than this (5 minutes) adds nothing about the last minute */
const LAG_MAX_SLOTS = 750n;
type FeedState = Pick<ReturnType<typeof parseFeed>, "price" | "publishSlot" | "lastAggSlot" | "aggCount" | "posts">;
/** the slot of the state a reading shows. It comes from the account and only rises, whatever slot a node says it answered at */
const stateOf = (x: Seen) => x.agg ?? x.publishSlot;
export const newestState = (seen: readonly Seen[]) => seen.reduce((a, b) => (stateOf(b) >= stateOf(a) ? b : a));

/**
 * The price a pause took away. The program sets price and publishSlot to 0 and keeps the posts, but a post is one key's word and can have come after the last aggregation. In this order:
 *  1. the price of that last aggregation: as this pusher read it, or as the program logged it (`published`, last-price.ts);
 *  2. until that is known: what the program itself makes of the posts that were there at the last aggregation. That is a quorum inside the band, so at least one honest key stands behind it.
 * undefined = neither: this pusher posts nothing until it knows, or the others have published. Fewer than k keys never set the price.
 */
export function priceBeforePause(f: FeedState, seen: readonly Seen[], set: { params: Params; keys: KeyEnt[] }, published?: bigint): Pick<Seen, "price" | "cleared"> | undefined {
  const mine = seen.find((x) => x.agg === f.lastAggSlot && x.cleared !== "quorum")?.price ?? published;
  if (mine) return { price: mine, cleared: "exact" };
  const then = f.posts.map((x) => (x.postSlot <= f.lastAggSlot ? x : { ...x, price: 0n })), time = then.reduce((a, x) => (x.price > 0n && x.pubTime > a ? x.pubTime : a), 0n);
  const a = aggregate(set.params, f.lastAggSlot, time, set.keys, then, 0n);
  if (a) return { price: a.price, cleared: "quorum" };
  const before = seen.find((x) => x.agg === f.lastAggSlot); // settled on while those posts were still there
  return before && { price: before.price, cleared: "quorum" };
}
/**
 * Take one reading of the feed into the memory, at `clock` (this pusher's own time in slots). `skip` = post nothing on it:
 *  - old_read: the account is in a state more than LAG_MAX_SLOTS older than one already seen. The memory stays as it is;
 *  - no_base: a pause took the price away and this pusher does not know yet what it was.
 * A state that is older by less comes from a node that lags: it is kept that much earlier in the memory.
 * A feed that never had a price (no aggregation ever: a count nothing resets) leaves the memory empty and its first price free.
 */
export function readFeed(seen: readonly Seen[], f: FeedState, clock: bigint, set: { params: Params; keys: KeyEnt[] }, published?: bigint): { seen: Seen[]; skip?: "old_read" | "no_base" } {
  const behind = seen.length ? stateOf(newestState(seen)) - f.lastAggSlot : 0n;
  if (behind > LAG_MAX_SLOTS) return { seen: [...seen], skip: "old_read" };
  const at = behind > 0n ? clock - behind : clock;
  if (f.price > 0n) return { seen: remember(seen, { price: f.price, publishSlot: f.publishSlot, agg: f.lastAggSlot }, at) };
  if (f.aggCount === 0n) return { seen: [...seen] };
  const was = priceBeforePause(f, seen, set, published);
  return was ? { seen: remember(seen, { ...was, publishSlot: f.lastAggSlot, agg: f.lastAggSlot }, at) } : { seen: [...seen], skip: "no_base" };
}
/**
 * Add one reading, in order of time: a node that lags does not erase what others showed. Keeps the last minute plus one reading from before it (so the minute is covered end to end).
 * When the clock was set back by more than LAG_MAX_SLOTS, the readings from after it are taken to be from now. Nothing here empties the memory.
 */
export function remember(seen: readonly Seen[], last: Omit<Seen, "slot">, slot: bigint): Seen[] {
  const now = { ...last, slot }, newest = seen.at(-1);
  const kept = newest && newest.slot - slot > LAG_MAX_SLOTS ? seen.map((x) => (x.slot > slot ? { ...x, slot } : x)) : seen;
  const all = [...kept.filter((x) => x.slot !== slot || x.price !== now.price || x.publishSlot !== now.publishSlot), now].sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
  while (all.length > 1 && all.at(-1)!.slot - all[1]!.slot >= SLOTS_PER_MIN) all.shift();
  return all;
}
/**
 * The policy's time limit on the price (Core limits a mark per crank, and anyone can crank every slot). Two rules, the tighter one holds. The newest
 * price in `seen` is the one of the newest aggregation, which only ever rises on chain (a node can be behind, or name a wrong slot):
 *  - pro rata: within maxMovePerMinBps of the newest price for each minute since its publishSlot, and never more than STEP_SLOTS' worth in one step. publishSlot (the oldest post in the aggregate), not the last aggregation:
 *    pushers a few seconds apart would otherwise reset each other's clock on every Post. Alone it counts the same seconds twice (up to 16 % in a minute, simulated);
 *  - the minute: within maxMovePerMinBps of EVERY price in `seen`. When those are too far apart for that (other pushers moved the feed further), the price stays where it is.
 * Time without a price is not saved up: after any gap or pause the first step is STEP_SLOTS' worth (3 % at 10 % a minute) and the feed walks on from there. Anyone who holds one source away from
 * the others can make a gap, and a market can still be live after it (Core's clock is its last crank, not the feed's last post), so nothing lifts the limit:
 * the one price without it is the first the feed ever has (nothing in `seen`, see readFeed).
 * After a pause every pusher first posts the price the feed had, unchanged, until that is published again (a post equal to the median leaves the median where it is). Otherwise pushers that do not
 * agree would each post one step further than the last post, nothing would be published, and minutes of such steps would arrive as one write (28 %, found by search).
 * One unit (an atom of price) is always allowed, or a price of a few units would round to no room at all and stay there for good.
 */
export function limitMove(price: bigint, seen: readonly Seen[], nowSlot: bigint, maxMovePerMinBps: number): bigint {
  if (!seen.length) return price;
  const last = newestState(seen);
  const age = nowSlot > last.publishSlot ? nowSlot - last.publishSlot : 0n;
  const bps = BigInt(maxMovePerMinBps), atLeastOne = (x: bigint) => (x > 0n ? x : 1n);
  const room = age === 0n || last.cleared ? 0n : atLeastOne((last.price * bps * (age < STEP_SLOTS ? age : STEP_SLOTS)) / (10_000n * SLOTS_PER_MIN));
  let hi = last.price + room, lo = last.price - room;
  for (const { price: p } of seen) {
    const step = atLeastOne((p * bps) / 10_000n), up = p + step, down = p - step;
    if (up < hi) hi = up;
    if (down > lo) lo = down;
  }
  if (lo > hi) return last.price;
  return price > hi ? hi : price < lo ? lo : price;
}

export interface LastPost { price: bigint; atSec: number }
/** Due when never posted, moved more than moveBps since the last landed post, or heartbeatSec elapsed. */
export function isDue(policy: Pick<Policy, "moveBps" | "heartbeatSec">, price: bigint, last: LastPost | undefined, nowSec: number): { due: boolean; why: "first" | "move" | "heartbeat" | "none" } {
  if (!last) return { due: true, why: "first" };
  const diff = price > last.price ? price - last.price : last.price - price;
  if (diff * 10_000_000n > BigInt(Math.round(policy.moveBps * 1_000)) * last.price) return { due: true, why: "move" };
  if (nowSec - last.atSec >= policy.heartbeatSec) return { due: true, why: "heartbeat" };
  return { due: false, why: "none" };
}
