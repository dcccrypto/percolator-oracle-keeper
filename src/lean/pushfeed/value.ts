/**
 * Value per market from the fresh source prices.
 *   price   = median of the fresh prices (even count: mean of the two middle values, rounded down), integer units of 10^unitExp
 *   conf    = half the spread (max - min) of the used prices
 *   pubTime = the OLDEST used source time (unix s), never in the future
 * A source past its own max age is dropped (never carried). Fewer than minSources fresh, spread > maxSpreadBps, a value the program would skip
 * (conf*1e4 > confCapBps*price, or older than maxAgeSecs) -> no value this tick, with the reason.
 */
import { lowerMedian, MAX_PRICE } from "./client.ts";
import type { Policy } from "./policy.ts";

export interface Obs {
  kind: string; id: string; maxAgeSec: number;
  /** USD price as read; undefined when the fetch failed */
  price?: number; /** unix seconds of the data (see each source for what it means) */ time?: number; err?: string;
}
export type ObsState = "fresh" | "stale" | "future" | "error" | "bad_price";
export interface ObsEval extends Obs { state: ObsState; units?: bigint }

export type SkipReason = "min_sources" | "spread" | "conf_cap" | "too_old" | "pubtime_regress" | "allowlist" | "feed_mismatch" | "paused" | "key_inactive" | "not_due" | "no_data";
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
}
export function computeValue(policy: Policy, obs: Obs[], nowSec: number, o: ValueOpts = {}): ValueResult {
  // a source too old for the program's maxAgeSecs (minus the landing margin) is dropped like any stale source, instead of making the whole market too old
  const cap = o.maxAgeSecs !== undefined ? Math.max(1, Number(o.maxAgeSecs) - LANDING_MARGIN_SEC) : Infinity;
  const all = obs.map((x) => evalObs(policy, x, nowSec, cap));
  const used = all.filter((x) => x.state === "fresh");
  const states = all.map((x) => `${x.kind}=${x.state}`).join(",");
  if (used.length < policy.minSources) return { ok: false, reason: "min_sources", detail: `${used.length} fresh < minSources ${policy.minSources} (${states})`, all };
  const prices = used.map((x) => x.units!);
  const price = medianUnits(prices);
  const min = prices.reduce((a, b) => (b < a ? b : a)), max = prices.reduce((a, b) => (b > a ? b : a));
  const spread = max - min;
  if (spread * 10_000_000n > BigInt(Math.round(policy.maxSpreadBps * 1_000)) * price) return { ok: false, reason: "spread", detail: `spread ${spread} of ${price} > ${policy.maxSpreadBps} bps`, all };
  const conf = spread / 2n;
  if (o.confCapBps !== undefined && conf * 10_000n > o.confCapBps * price) return { ok: false, reason: "conf_cap", detail: `conf ${conf} of ${price} > confCapBps ${o.confCapBps}`, all };
  const oldest = used.reduce((a, b) => (b.time! < a ? b.time! : a), Infinity);
  const pubTime = BigInt(Math.floor(Math.min(oldest, nowSec)));
  if (o.maxAgeSecs !== undefined && BigInt(Math.floor(nowSec)) > pubTime + o.maxAgeSecs) return { ok: false, reason: "too_old", detail: `oldest used source is ${BigInt(Math.floor(nowSec)) - pubTime}s old > on-chain maxAgeSecs ${o.maxAgeSecs}`, all };
  if (o.storedPubTime !== undefined && pubTime < o.storedPubTime) return { ok: false, reason: "pubtime_regress", detail: `pubTime ${pubTime} < stored ${o.storedPubTime}`, all };
  return { ok: true, price, conf, pubTime, used, all };
}

/** 400 ms slots */
export const SLOTS_PER_MIN = 150n;
/** most time one step is given (18 s). A quorum's oldest post is 25-40 slots old at 10 s ticks, so a walk is not slowed; after a silence every pusher has room at once, and two that
 * see different sources would swing the price by both their rooms */
export const STEP_SLOTS = 45n;
/** a price the feed had, the oldest post behind it, and the slot this pusher read it at; `cleared` = a pause took it off the chain and nothing has been published since */
export interface Seen { price: bigint; publishSlot: bigint; slot: bigint; cleared?: true }
/** an answer this far behind one already seen (5 minutes) comes from a node that was wrong, now or then: only the new one is kept */
const LAG_MAX_SLOTS = 750n;
/**
 * The price a feed moves on from: its own, or, when a pause has cleared that (the program sets price and publishSlot to 0, the posts stay), the lower median of the stored posts.
 * Only posts of the last minute before the last aggregation or later count: a key that was silent or removed long before keeps its old price there.
 * undefined = the feed never had a price. That is read from its count of aggregations, which nothing resets.
 */
export function basePrice(f: { price: bigint; publishSlot: bigint; lastAggSlot: bigint; aggCount: bigint; posts: { price: bigint; postSlot: bigint }[] }): Omit<Seen, "slot"> | undefined {
  if (f.price > 0n) return { price: f.price, publishSlot: f.publishSlot };
  const left = f.posts.filter((x) => x.price > 0n && x.postSlot + SLOTS_PER_MIN > f.lastAggSlot).map((x) => x.price); // never empty after an aggregation: the post that ran it is one of them
  return f.aggCount > 0n && left.length ? { price: lowerMedian(left), publishSlot: f.lastAggSlot, cleared: true } : undefined;
}
/**
 * Add one reading of the feed, in slot order: a node that lags does not erase what others showed. Keeps the last minute plus one reading from before it (so the minute is
 * covered end to end). In memory only: after a restart the pro-rata rule alone holds until a minute has been seen.
 */
export function remember(seen: readonly Seen[], last: Omit<Seen, "slot"> | undefined, slot: bigint): Seen[] {
  if (!last) return [...seen];
  const now = { ...last, slot }, newest = seen.at(-1);
  if (newest && newest.slot - slot > LAG_MAX_SLOTS) return [now];
  const all = [...seen.filter((x) => x.slot !== slot), now].sort((a, b) => (a.slot < b.slot ? -1 : 1));
  while (all.length > 1 && all.at(-1)!.slot - all[1]!.slot >= SLOTS_PER_MIN) all.shift();
  return all;
}
/**
 * The policy's time limit on the price (Core limits a mark per crank, and anyone can crank every slot). Two rules, the tighter one holds. The newest
 * price in `seen` is the one with the highest publishSlot, which only ever rises on chain (a node can be behind, or name a wrong slot):
 *  - pro rata: within maxMovePerMinBps of the newest price for each minute since its publishSlot, and never more than STEP_SLOTS' worth in one step. publishSlot (the oldest post in the aggregate), not the last aggregation:
 *    pushers a few seconds apart would otherwise reset each other's clock on every Post. Alone it counts the same seconds twice (up to 16 % in a minute, simulated);
 *  - the minute: within maxMovePerMinBps of EVERY price in `seen`. When those are too far apart for that (other pushers moved the feed further), the price stays where it is.
 * Time without a price is not saved up: after any gap or pause the first step is STEP_SLOTS' worth (3 % at 10 % a minute) and the feed walks on from there. Anyone who holds one source away from
 * the others can make a gap, and a market can still be live after it (Core's clock is its last crank, not the feed's last post), so nothing lifts the limit:
 * the one price without it is the first the feed ever has (nothing in `seen`, see basePrice).
 * After a pause every pusher first posts the price the feed had, unchanged, until that is published again (a post equal to the median leaves the median where it is). Otherwise pushers that do not
 * agree would each post one step further than the last post, nothing would be published, and minutes of such steps would arrive as one write (28 %, found by search).
 * One unit (an atom of price) is always allowed, or a price of a few units would round to no room at all and stay there for good.
 */
export function limitMove(price: bigint, seen: readonly Seen[], nowSlot: bigint, maxMovePerMinBps: number): bigint {
  if (!seen.length) return price;
  const last = seen.reduce((a, b) => (b.publishSlot >= a.publishSlot ? b : a));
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
