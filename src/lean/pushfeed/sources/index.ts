/** SourceHub: fetch every distinct source once per tick (one batched call per kind), independently: one failing kind or source never fails the others. */
import { isMute, sourceId, type Policy, type SourceSpec } from "../policy.ts";
import { FAR_BPS, HOLD_BPS, type Obs } from "../value.ts";
import { SOL_MINT } from "../user-policy.ts";
import { coingecko } from "./coingecko.ts";
import { fixed } from "./fixed.ts";
import { jupiterV3, sameTrade } from "./jupiter.ts";
import { legKey, poolSource } from "./pool.ts";
import { pythHermes } from "./pyth-hermes.ts";
import { backoffMs, NO_PRICE, type SourceCache } from "./cache.ts";
import { errText } from "../log.ts";
import type { Fetcher, RawQuote, Req, SourceCtx } from "./types.ts";

export type Kind = SourceSpec["kind"];
/** a pool source of a user-token policy whose quote side holds less than this is dropped: a price one person can set is worse than none */
export const LIQUIDITY_FLOOR_USD = 5_000;
const FETCHERS: Record<Kind, Fetcher<any>> = { "pyth-hermes": pythHermes, "jupiter-v3": jupiterV3, coingecko, pool: poolSource, fixed };
/** Don't call a kind more often than this: Jupiter keyless allows 0.5 RPS per IP (several pusher processes may share one), CoinGecko's free data moves every 30-60 s, the pool reads share a free RPC (a 20 s TWAP needs a sample every few seconds, not every tick). A reused quote keeps its own time, so it ages and is dropped at its maxAgeSec. */
export const DEFAULT_MIN_INTERVAL_MS: Record<Kind, number> = { "pyth-hermes": 1_000, "jupiter-v3": 4_000, coingecko: 10_000, pool: 3_000, fixed: 0 };

export const RATE_LIMIT_BACKOFF_MS = 10_000;
/** the kinds that call a keyless HTTP API shared by every pusher on the host: they go through the file cache when one is configured (pool reads keep per-process TWAP samples; fixed is local) */
export const SHARED_CACHE_KINDS: ReadonlySet<Kind> = new Set<Kind>(["pyth-hermes", "jupiter-v3", "coingecko"]);
/** a trade that Jupiter tells is the price for this long, whatever the pools say (a pool's own price is a mean of 20 s) */
export const TRADE_YOUNG_SEC = 60;
/** A pool has stood still for this long, and Jupiter tells no trade since: then its price is the price, whatever the last trade was. Until then there is none (a trade ends that at once) */
export const STOOD_SEC = 600;
/** a trade far from a pool that stood still through it: for so long the pool is watched, two more readings. Money that lies there to be taken is taken within seconds */
const STILL_SEC = 20;
/** without a reading for longer than this nobody knows whether the pool stood */
const UNSEEN_SEC = 60;
export interface KindStatus { ok: boolean; err?: string; requests: number }
export interface HubResult { obs: Map<string, Obs[]>; kinds: Map<Kind, KindStatus> }

const FAR_TRADE = "jupiter: its last trade is too far from the pool, and old";
export class SourceHub {
  private cache = new Map<Kind, { atMs: number; ids: string; results: Map<string, RawQuote | Error> }>();
  /** after an HTTP 429 a kind is left alone for this long (quotes already read keep ageing and are dropped at their maxAgeSec) */
  private backoffUntil = new Map<Kind, number>();
  /** Jupiter's last price per token, however it failed since: value.ts lets it hold a pool's price for some minutes, by its own age */
  private lastJup = new Map<string, RawQuote>();
  private kept(id: string, v: RawQuote | Error): RawQuote | Error {
    if (!(v instanceof Error)) { v = sameTrade(this.lastJup.get(id), v); this.lastJup.set(id, v); return v; }
    if (NO_PRICE.test(v.message)) { this.lastJup.delete(id); return v; }
    const file = this.fileCache?.read(id)?.quote, own = this.lastJup.get(id); return (file && own ? (own.time > file.time ? own : file) : file ?? own) ?? v;
  }
  /** per feed: until when Jupiter's last trade was known to be the price (`trueUntil`) */
  private good = new Map<string, number>();
  /**
   * Jupiter tells the last trade, and goes on telling it for hours. It is the price for TRADE_YOUNG_SEC, and after that as long as the token's pools still stand within HOLD_BPS of it: then nothing has
   * happened, however quiet the token is. When the pools have moved and Jupiter has seen no trade, it does not know, and its price keeps the time at which it was last true: two pools that agree go on
   * without it, one pool is held to it for some minutes more (`quiet` in value.ts), then there is no price until somebody trades or the pool has stood for STOOD_SEC. In a token whose pools are all against SOL the last trade is worth more or less as SOL moves.
   *
   * One pool, and the last trade is not at its price: the trade must not pull the price away from what everybody can trade at now. A round trip in one transaction, for $11, leaves the pool where it was and a last
   * trade 40 % off. So a trade that the pool has stood still through (each reading since before it within HOLD_BPS; the newest one can be a moment older than the trade: then a trade that did move the pool shows one beat later) moves nothing: up to FAR_BPS away the pool's own price goes on at once, further away
   * after STILL_SEC. Seen on 26 Dec 2026: 15 AgenC (3 cents) went through a pool of another pair at 4.4 % less, Jupiter named that for 90 s, and the price stood 2.8 % under the pool; so for cents anybody could have
   * stopped the price of any token with one pool, again and again. An index that is behind the chain (lagOf) makes each trade that much older; it can not have seen what moved the pool, so there the pool counts after TRADE_YOUNG_SEC. Without that, an old trade more than FAR_BPS away holds nothing: no price.
   */
  private trueUntil(p: Policy, v: RawQuote, results: Map<string, RawQuote | Error>, silent = false, /** so many seconds is Jupiter's index behind the chain */ lag = 0): { price: number; time: number; told?: number } | Error {
    if (v.madeSec === undefined) return v;
    const pools = p.sources.filter((s) => s.kind === "pool" && !isMute(p, sourceId(s))) as Extract<SourceSpec, { kind: "pool" }>[], price = pools.length && pools.every((s) => s.quoteMint === SOL_MINT) && v.sol && v.solThen ? (v.price * v.sol) / v.solThen : v.price;
    const at = pools.flatMap((s) => { const x = results.get(sourceId(s)); return x && !(x instanceof Error) && v.time - x.time <= s.maxAgeSec && (!p.token || x.liquidityUsd! >= LIQUIDITY_FLOOR_USD) ? [x.price] : []; }).sort((a, b) => a - b), n = at.length;
    const mid = n % 2 ? at[(n - 1) / 2]! : (at[n / 2 - 1]! + at[n / 2]!) / 2, near = n > 0 && Math.abs(mid / price - 1) * 10_000 <= Number(HOLD_BPS), /* (measured as value.ts does) */ far = !(Math.abs(mid - price) * 20_000 <= FAR_BPS * (mid + price)), old = v.time - v.madeSec + lag > TRADE_YOUNG_SEC;
    if (!pools.length || !old || near) this.good.set(p.feed, Math.max(v.time, this.good.get(p.feed) ?? 0));
    const made = v.madeSec - lag, said = { price, time: Math.min(v.time, Math.max(made, this.good.get(p.feed) ?? 0)) };
    if (pools.length !== 1 || !n) return said;
    const id = sourceId(pools[0]!), s = this.stood(id, results.get(id) as RawQuote, this.own.has(p.feed)), hold = this.hold.get(p.feed); this.own.delete(p.feed);
    // Jupiter does not answer: what held the pool when it last did goes on holding it. A trade that was too far from the pool then does not
    if (silent && hold !== undefined) return hold === null ? new Error(FAR_TRADE) : { price: hold, time: said.time };
    if (!far) this.away.delete(p.feed); else if (!silent && !this.away.has(p.feed)) this.away.set(p.feed, made);
    const from = this.away.get(p.feed) ?? made, before = s !== undefined && s.since < from, stands = s ? s.time - s.since : 0, own = !near && !silent && s !== undefined && ((before && (!far || s.time - from >= STILL_SEC)) || (old && stands >= STOOD_SEC) || (lag > 0 && stands >= TRADE_YOUNG_SEC && !far)); if (own) this.own.add(p.feed);
    this.hold.set(p.feed, own ? mid : far ? null : price);
    if (own) return { price: mid, time: v.time, ...(old ? {} : { told: price }) };
    return old && far ? new Error(FAR_TRADE) : said;
  }
  /** by the time of the answer, judged when it is first used: later, while Jupiter is silent, the nodes no longer know where the chain was then */
  private lag = { time: 0, sec: 0 };
  private lagOf(v: RawQuote): number { if (v.tip === undefined) return 0; if (v.time > this.lag.time) this.lag = { time: v.time, sec: this.ctx.pool?.lagSec?.(v.tip, v.time * 1000) ?? 0 }; return this.lag.sec; }
  /** per feed with one pool: the price that the pool was held to when Jupiter last answered; null = the last trade was too far away to hold it */
  private hold = new Map<string, number | null>();
  /** per feed with one pool: since when the trades told have been further than FAR_BPS from it; and whether the pool's own price counted at the last look */
  private away = new Map<string, number>(); private own = new Set<string>();
  private stands = new Map<string, { price: number; since: number; time: number }>();
  /** since when every reading of this pool (not its mean) has been within HOLD_BPS of the first of them; while its own price counts it may walk, by less than FAR_BPS from one reading to the next */
  private stood(id: string, x: RawQuote, own: boolean): { since: number; time: number } | undefined {
    if (x.spot === undefined) return undefined;
    const s = this.stands.get(id), same = s && x.time - s.time <= UNSEEN_SEC && Math.abs(x.spot / s.price - 1) * 10_000 <= (own ? FAR_BPS : Number(HOLD_BPS)), now = same ? { ...s, ...(own ? { price: x.spot } : {}), time: Math.max(s.time, x.time) } : { price: x.spot, since: x.time, time: x.time };
    this.stands.set(id, now); return now;
  }
  /** `fileCache` (opt-in, PFP_SOURCE_CACHE_DIR): a per-host cache shared with the other pusher processes; unset = every process fetches on its own */
  constructor(private ctx: SourceCtx, private minIntervalMs: Record<Kind, number> = DEFAULT_MIN_INTERVAL_MS, private kindTimeoutMs = 8_000, private fileCache?: SourceCache) {}

  /** sources that nothing is priced from yet (tokens about to be launched, warm.ts): they ride along in a call that is made anyway and go to the shared cache only */
  ahead?: () => SourceSpec[];
  /** Through the shared cache: sources with a usable entry are not fetched; the rest go out in ONE call per kind and every result (error too) is stored. */
  /** a node or a service may quote the key that it was asked with. These texts go into the health file, the shared cache and the archive */
  private async ask(kind: Kind, reqs: Req[]): Promise<Map<string, RawQuote | Error>> {
    const clean = (e: unknown): Error => { const x = e instanceof Error ? e : new Error(String(e)), m = errText(x, Infinity); return m === x.message ? x : new Error(m); };
    try { const got = await FETCHERS[kind](reqs, this.ctx); for (const [k, v] of got) if (v instanceof Error) got.set(k, clean(v)); return got; } catch (e) { throw clean(e); }
  }
  private async fetchShared(kind: Kind, reqs: Req[]): Promise<Map<string, RawQuote | Error>> {
    const fc = this.fileCache!, out = new Map<string, RawQuote | Error>(), stale: Req[] = [];
    for (const r of reqs) { const hit = fc.lookup(r.id, this.minIntervalMs[kind], this.ctx.nowMs()); if (hit) out.set(r.id, hit); else stale.push(r); }
    if (!stale.length) return out;
    let got: Map<string, RawQuote | Error>, thrown: Error | undefined;
    const more = (this.ahead?.() ?? []).filter((x) => x.kind === kind && !reqs.some((r) => r.id === sourceId(x))).map((spec): Req => ({ id: sourceId(spec), spec }));
    try { got = await this.ask(kind, [...stale, ...more]); }
    catch (e) { thrown = e instanceof Error ? e : new Error(String(e)); got = new Map(stale.map((r) => [r.id, thrown!])); }
    const t = this.ctx.nowMs();
    for (const r of more) { const v = got.get(r.id); if (v && !(v instanceof Error)) fc.store(r.id, v, t); }
    for (const r of stale) {
      const v = got.get(r.id) ?? new Error("no result");
      fc.store(r.id, v, t);
      // a rate-limited source keeps serving its last good quote (it ages out by itself), like the in-process path
      out.set(r.id, v instanceof Error && /HTTP 429/.test(v.message) ? fc.lookup(r.id, this.minIntervalMs[kind], t) ?? v : v);
    }
    if (thrown && stale.length === reqs.length) throw thrown;
    return out;
  }

  /** one extra pool sample for the legs of these policies (a new feed's first one); no quote comes out of it */
  async warm(policies: Policy[]): Promise<void> {
    const legs = [], floor = new Set<string>();
    for (const p of policies) for (const s of p.sources) {
      if (s.kind !== "pool") continue;
      legs.push(s, ...(s.quote ? [s.quote] : []));
      if (p.token) floor.add(legKey(s));
    }
    if (legs.length) await this.ctx.pool?.sample(legs, floor, new Set(), true);
  }
  /** a look at the pools between two beats (PoolReader.glance). Whatever goes wrong is told by the next beat, which comes as ever: a refused look only ends the looks for a while */
  private noLookUntil = -Infinity;
  async glance(policies: Policy[]): Promise<void> {
    if (Math.max(this.noLookUntil, this.backoffUntil.get("pool") ?? 0) > this.ctx.nowMs()) return;
    const legs: Parameters<NonNullable<SourceCtx["pool"]>["sample"]>[0] = [], shared = new Set<string>(); for (const p of policies) for (const s of p.sources) if (s.kind === "pool" && !isMute(p, sourceId(s))) { legs.push(s, ...(s.quote ? [s.quote] : [])); if (s.quote) shared.add(legKey(s.quote)); }
    if (legs.length) try { await this.ctx.pool?.glance?.(legs, shared); } catch (e) { if (/429/.test(String((e as Error)?.message))) this.noLookUntil = this.ctx.nowMs() + RATE_LIMIT_BACKOFF_MS; }
  }
  /** the next fetch reads the pools again, however recent the last read (unless the reader rests or backs off) */
  expirePool(): void { const c = this.cache.get("pool"); if (c) c.atMs = -Infinity; }
  poolResting(): boolean { return !!this.ctx.pool?.resting; }

  async fetch(policies: Policy[]): Promise<HubResult> {
    const byKind = new Map<Kind, Map<string, Req>>();
    for (const p of policies) for (const s of p.sources) {
      const m = byKind.get(s.kind) ?? new Map<string, Req>();
      const floor = s.kind === "pool" && (!!p.token || !!m.get(sourceId(s))?.floor);
      m.set(sourceId(s), { id: sourceId(s), spec: s, ...(floor ? { floor } : {}) }); byKind.set(s.kind, m);
    }
    const results = new Map<string, RawQuote | Error>(), kinds = new Map<Kind, KindStatus>();
    await Promise.all([...byKind].map(async ([kind, reqMap]) => {
      const reqs = [...reqMap.values()], ids = reqs.map((r) => (r.floor ? `${r.id}+floor` : r.id)).sort().join("|"), now = this.ctx.nowMs();
      const c = this.cache.get(kind);
      let got: Map<string, RawQuote | Error>, failed: Error | undefined;
      const backoff = (this.backoffUntil.get(kind) ?? 0) > now, resting = kind === "pool" && !!this.ctx.pool?.resting;
      if (this.fileCache && SHARED_CACHE_KINDS.has(kind)) {
        // the file cache carries the pacing and the 429 back-off for the whole host, so the in-process copies are bypassed
        let timer: NodeJS.Timeout | undefined;
        try {
          got = await Promise.race([
            this.fetchShared(kind, reqs),
            new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${kind}: timed out`)), this.kindTimeoutMs); }),
          ]);
        } catch (e) { const err = e instanceof Error ? e : new Error(String(e)); got = new Map(reqs.map((r) => [r.id, err])); }
        finally { clearTimeout(timer); }
      } else if (c && c.ids === ids && (now - c.atMs < this.minIntervalMs[kind] || backoff || resting)) got = c.results;
      // the set of sources changed (a feed added): those already known keep their last quote, so a new feed never blanks the others
      else if (backoff || resting) got = new Map(reqs.map((r) => [r.id, c?.results.get(r.id) ?? new Error(backoff ? `${kind}: backing off after HTTP 429` : `${kind}: waiting for the next read`)]));
      else {
        try {
          let timer: NodeJS.Timeout | undefined;
          got = await Promise.race([
            this.ask(kind, reqs),
            new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${kind}: timed out`)), this.kindTimeoutMs); }),
          ]).finally(() => clearTimeout(timer));
          if ([...got.values()].some((v) => v instanceof Error && /HTTP 429/.test(v.message))) {
            const e = [...got.values()].find((v): v is Error => v instanceof Error && /HTTP 429/.test(v.message))!; this.backoffUntil.set(kind, now + backoffMs(e.message, now));
            // keep serving the last good quotes; they age out on their own
            if (c) got = new Map(reqs.map((r) => { const v = got.get(r.id), old = c.results.get(r.id); return [r.id, old && (!v || (v instanceof Error && /HTTP 429/.test(v.message))) ? old : v ?? new Error("no result")]; }));
          } else this.cache.set(kind, { atMs: now, ids, results: got });
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          failed = err;
          // a pool round that failed as a whole: the last readings stand and age, as they do when one of several calls fails
          const old = (id: string) => { const v = kind === "pool" ? c?.results.get(id) : undefined; return v instanceof Error ? undefined : v; };
          got = new Map(reqs.map((r) => [r.id, old(r.id) ?? err]));
          if (/429/.test(err.message)) this.backoffUntil.set(kind, now + RATE_LIMIT_BACKOFF_MS);
          else if (kind !== "pool") this.cache.delete(kind);
        }
      }
      let bad = failed;
      for (const r of reqs) { const v = got.get(r.id) ?? new Error("no result"); results.set(r.id, kind === "jupiter-v3" ? this.kept(r.id, v) : v); if (v instanceof Error) bad ??= v; }
      kinds.set(kind, { ok: !bad, ...(bad ? { err: bad.message } : {}), requests: reqs.length });
    }));
    for (const v of results.values()) if (!(v instanceof Error) && v.tip !== undefined) this.ctx.pool?.told?.(v.tip, v.time * 1000); // for the next round of pool reads
    const obs = new Map<string, Obs[]>();
    for (const p of policies) {
      obs.set(p.market, p.sources.map((s) => {
        let v = results.get(sourceId(s));
        const base = { kind: s.kind, id: sourceId(s), maxAgeSec: s.maxAgeSec };
        if (!v || v instanceof Error) return { ...base, err: v?.message ?? "no result" };
        // fail closed: an unknown liquidity is below the floor. Judged per policy: the same pool may also serve a file policy, which has no floor
        if (p.token && s.kind === "pool" && !(v.liquidityUsd! >= LIQUIDITY_FLOOR_USD)) return { ...base, err: `below the liquidity floor: quote side $${Math.round(v.liquidityUsd ?? 0)} < $${LIQUIDITY_FLOOR_USD}` };
        if (s.kind !== "jupiter-v3") return { ...base, price: v.price, time: v.time };
        const t = this.trueUntil(p, v, results, this.ctx.nowMs() / 1000 - v.time > s.maxAgeSec, this.lagOf(v)); return t instanceof Error ? { ...base, err: t.message } : { ...base, ...t };
      }));
    }
    return { obs, kinds };
  }
}
export { PoolReader } from "./pool.ts";
export type { SourceCtx } from "./types.ts";
