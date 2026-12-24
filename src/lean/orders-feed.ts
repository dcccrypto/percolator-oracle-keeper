/**
 * The live price of every user token for one price server of the pool orders (percolator-lean companions/orders-server): the spot price of the token's own DEX pools.
 * An order is filled at the first price made after it arrived, so a price here carries the time at which its read was SENT: what the node answered is no older than
 * that (plus the node's own lag). There is no average: the fill is at the worse of this price and the market's mark, and the mark is the average.
 */
import type { LoadedPolicy, PoolLeg } from "./pushfeed/policy.ts";
import { legKey, MAX_KEYS_PER_READ, type PoolReader } from "./pushfeed/sources/pool.ts";

export interface FeedMarket { /** the pool's RiskCfg */ id: string; /** what the feed's policy says */ policy: LoadedPolicy["policy"]; /** the most open interest a side that the feed allows, 1e-6 USD */ capUsd: bigint }
export interface Tick { m: string; at: number; px: string; capUsd: string }
/** somebody asked for a price of this market less than this ago: it is read in every round */
export const HOT_MS = 600_000;
/** a market nobody looks at is read this often, so its first order does not wait for a cold start */
export const COLD_MS = 5_000;
/** open interest a side, at most this share of what is in the token's pools right now (both sides). The feed's own cap was set from the depth at the launch */
export const CAP_OF_DEPTH = 0.1;

const legsOf = (m: FeedMarket): (PoolLeg & { quote?: PoolLeg })[] => m.policy.sources.filter((s) => s.kind === "pool") as never;

/** price in 1e-6 USD a unit and the dollars in the pools; undefined = no pool could be read in this round. More pools: weighted by the money in them, so
 *  a small pool that somebody pushes moves little. */
export function priceOf(m: FeedMarket, r: Pick<PoolReader, "spot" | "quoteReserve">, ok: (l: PoolLeg) => boolean): { px: bigint; depthUsd: number } | undefined {
  let sum = 0, weight = 0;
  for (const l of legsOf(m)) {
    if (!ok(l) || (l.quote && !ok(l.quote))) continue;
    const p = r.spot(l), q = l.quote ? r.spot(l.quote) : { price: 1 }, side = r.quoteReserve(l); if (!p || !q || !side) continue;
    const usd = side * q.price; sum += p.price * q.price * usd; weight += usd;
  }
  if (!(weight > 0)) return undefined;
  const px = Math.round((sum / weight) * 10 ** -m.policy.unitExp); // unitExp -6: one token, in 1e-6 USD
  return px > 0 && Number.isSafeInteger(px) ? { px: BigInt(px), depthUsd: 2 * weight } : undefined;
}

export class OrdersFeed {
  private markets = new Map<string, FeedMarket>(); private hotUntil = new Map<string, number>(); private readAt = new Map<string, number>();
  private busy = 0; private turn = 0;
  readonly last = new Map<string, Tick>(); fails = 0;
  constructor(private o: { reader: PoolReader; now: () => number; send: (t: Tick) => void; log: (s: string) => void; /** reads on their way at once */ most?: number }) {}
  set(ms: FeedMarket[]) { this.markets = new Map(ms.map((m) => [m.id, m])); for (const k of [...this.last.keys()]) if (!this.markets.has(k)) this.last.delete(k); }
  /** somebody has this market open */
  hot(id: string) { if (this.markets.has(id)) this.hotUntil.set(id, this.o.now() + HOT_MS); }
  get hotCount() { const t = this.o.now(); return [...this.hotUntil.values()].filter((x) => x > t).length; }
  /** which markets this round reads: the hot ones (a different first one each time, should they not all fit), then the cold ones that are due */
  pick(t: number): FeedMarket[] {
    const hot: FeedMarket[] = [], cold: FeedMarket[] = [];
    for (const m of this.markets.values()) { if ((this.hotUntil.get(m.id) ?? 0) > t) hot.push(m); else if (t - (this.readAt.get(m.id) ?? 0) >= COLD_MS) cold.push(m); }
    const k = hot.length ? this.turn++ % hot.length : 0, out: FeedMarket[] = []; let keys = 2;
    for (const m of [...hot.slice(k), ...hot.slice(0, k), ...cold]) { const n = 3 * legsOf(m).length; if (keys + n > MAX_KEYS_PER_READ) break; keys += n; out.push(m); }
    return out;
  }
  async round(): Promise<void> {
    if (this.busy >= (this.o.most ?? 2)) return;
    const at = this.o.now(), ms = this.pick(at); if (!ms.length) return;
    ms.forEach((m) => this.readAt.set(m.id, at)); this.busy++;
    try {
      const legs = ms.flatMap((m) => legsOf(m).flatMap((l) => (l.quote ? [l, l.quote] : [l]))), mine = new Set(ms.flatMap((m) => legsOf(m).map(legKey)));
      const res = await this.o.reader.sample(legs, mine);
      for (const m of ms) {
        const p = priceOf(m, this.o.reader, (l) => res.get(legKey(l)) === null); if (!p) continue;
        if ((this.last.get(m.id)?.at ?? 0) >= at) continue; // a later read was answered first
        const room = BigInt(Math.floor(p.depthUsd * CAP_OF_DEPTH * 1e6)), t = { m: m.id, at, px: `${p.px}`, capUsd: `${room < m.capUsd ? room : m.capUsd}` };
        this.last.set(m.id, t); this.o.send(t);
      }
    } catch (e) { if (this.fails++ % 50 === 0) this.o.log(`pools: ${String((e as Error)?.message ?? e).slice(0, 160)}`); } finally { this.busy--; }
  }
}
