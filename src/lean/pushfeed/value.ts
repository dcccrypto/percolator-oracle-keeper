/**
 * Value per market from the fresh source prices.
 *   price   = median of the fresh prices (even count: mean of the two middle values, rounded down), integer units of 10^unitExp
 *   conf    = half the spread (max - min) of the used prices
 *   pubTime = the OLDEST used source time (unix s), never in the future
 * A source past its own max age is dropped (never carried). Fewer than minSources fresh, spread > maxSpreadBps, a value the program would skip
 * (conf*1e4 > confCapBps*price, or older than maxAgeSecs) -> no value this tick, with the reason.
 */
import { MAX_PRICE } from "./client.ts";
import type { Policy } from "./policy.ts";
import { MOVE_LIMIT_RESET_SLOTS } from "./user-policy.ts";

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
/** an on-chain price this pusher read, and the slot it read it at */
export interface Seen { price: bigint; slot: bigint }
/**
 * Add one reading of the feed; keeps the last minute plus one reading from before it (so the minute is covered end to end). Cleared when limitMove starts over.
 * In memory only: after a restart the pro-rata rule alone holds until a minute has been seen.
 */
export function remember(seen: readonly Seen[], feed: { price: bigint; publishSlot: bigint }, slot: bigint, noMarket = false): Seen[] {
  if (feed.price <= 0n || (noMarket && slot > feed.publishSlot + BigInt(MOVE_LIMIT_RESET_SLOTS))) return [];
  const all = [...seen.filter((x) => x.slot < slot), { price: feed.price, slot }];
  while (all.length > 1 && slot - all[1]!.slot >= SLOTS_PER_MIN) all.shift();
  return all;
}
/**
 * The policy's time limit on the price (Core limits a mark per crank, and anyone can crank every slot). Two rules, the tighter one holds:
 *  - pro rata: within maxMovePerMinBps of the on-chain `last.price` for each minute since `last.publishSlot`. publishSlot (the oldest post in the aggregate), not the last
 *    aggregation: pushers a few seconds apart would otherwise reset each other's clock on every Post. Alone it counts the same seconds twice (up to 16 % in a minute, simulated);
 *  - the minute: within maxMovePerMinBps of EVERY on-chain price seen in the last minute.
 * Time without a price is not saved up: after any gap the first step is one minute's worth and the feed walks on from there. Anyone who holds one source away from the
 * others can make a gap, and a market can still be live after it (Core's clock is its last crank, not the feed's last post), so a gap alone never lifts the limit.
 * One unit (an atom of price) is always allowed, or a price of a few units would round to no room at all and stay there for good.
 * No limit when there is no on-chain price yet, or when it is older than MOVE_LIMIT_RESET_SLOTS and `noMarket`: the caller knows that no market reads the feed.
 */
export function limitMove(price: bigint, last: { price: bigint; publishSlot: bigint }, nowSlot: bigint, maxMovePerMinBps: number, seen: readonly Seen[] = [], noMarket = false): bigint {
  const age = nowSlot > last.publishSlot ? nowSlot - last.publishSlot : 0n;
  if (last.price <= 0n || (noMarket && age > BigInt(MOVE_LIMIT_RESET_SLOTS))) return price;
  const bps = BigInt(maxMovePerMinBps), atLeastOne = (x: bigint) => (x > 0n ? x : 1n);
  const room = age === 0n ? 0n : atLeastOne((last.price * bps * (age < SLOTS_PER_MIN ? age : SLOTS_PER_MIN)) / (10_000n * SLOTS_PER_MIN));
  let hi = last.price + room, lo = last.price - room;
  for (const { price: p } of seen) {
    const step = atLeastOne((p * bps) / 10_000n), up = p + step, down = p - step;
    if (up < hi) hi = up;
    if (down > lo) lo = down;
  }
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
