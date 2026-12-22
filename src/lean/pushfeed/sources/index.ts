/** SourceHub: fetch every distinct source once per tick (one batched call per kind), independently: one failing kind or source never fails the others. */
import { sourceId, type Policy, type SourceSpec } from "../policy.ts";
import type { Obs } from "../value.ts";
import { coingecko } from "./coingecko.ts";
import { fixed } from "./fixed.ts";
import { jupiterV3 } from "./jupiter.ts";
import { poolSource } from "./pool.ts";
import { pythHermes } from "./pyth-hermes.ts";
import type { Fetcher, RawQuote, Req, SourceCtx } from "./types.ts";

export type Kind = SourceSpec["kind"];
const FETCHERS: Record<Kind, Fetcher<any>> = { "pyth-hermes": pythHermes, "jupiter-v3": jupiterV3, coingecko, pool: poolSource, fixed };
/** Don't call a kind more often than this: Jupiter keyless allows 0.5 RPS per IP (several pusher processes may share one), CoinGecko's free data moves every 30-60 s, the pool reads share a free RPC (a 20 s TWAP needs a sample every few seconds, not every tick). A reused quote keeps its own time, so it ages and is dropped at its maxAgeSec. */
export const DEFAULT_MIN_INTERVAL_MS: Record<Kind, number> = { "pyth-hermes": 1_000, "jupiter-v3": 4_000, coingecko: 10_000, pool: 3_000, fixed: 0 };

export const RATE_LIMIT_BACKOFF_MS = 10_000;
export interface KindStatus { ok: boolean; err?: string; requests: number }
export interface HubResult { obs: Map<string, Obs[]>; kinds: Map<Kind, KindStatus> }

export class SourceHub {
  private cache = new Map<Kind, { atMs: number; ids: string; results: Map<string, RawQuote | Error> }>();
  /** after an HTTP 429 a kind is left alone for this long (quotes already read keep ageing and are dropped at their maxAgeSec) */
  private backoffUntil = new Map<Kind, number>();
  constructor(private ctx: SourceCtx, private minIntervalMs: Record<Kind, number> = DEFAULT_MIN_INTERVAL_MS, private kindTimeoutMs = 8_000) {}

  async fetch(policies: Policy[]): Promise<HubResult> {
    const byKind = new Map<Kind, Map<string, Req>>();
    for (const p of policies) for (const s of p.sources) {
      const m = byKind.get(s.kind) ?? new Map<string, Req>();
      m.set(sourceId(s), { id: sourceId(s), spec: s }); byKind.set(s.kind, m);
    }
    const results = new Map<string, RawQuote | Error>(), kinds = new Map<Kind, KindStatus>();
    await Promise.all([...byKind].map(async ([kind, reqMap]) => {
      const reqs = [...reqMap.values()], ids = reqs.map((r) => r.id).sort().join("|"), now = this.ctx.nowMs();
      const c = this.cache.get(kind);
      let got: Map<string, RawQuote | Error>;
      const backoff = (this.backoffUntil.get(kind) ?? 0) > now;
      if (c && c.ids === ids && (now - c.atMs < this.minIntervalMs[kind] || backoff)) got = c.results;
      else if (backoff) got = new Map(reqs.map((r) => [r.id, new Error(`${kind}: backing off after HTTP 429`)]));
      else {
        try {
          let timer: NodeJS.Timeout | undefined;
          got = await Promise.race([
            FETCHERS[kind](reqs, this.ctx),
            new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${kind}: timed out`)), this.kindTimeoutMs); }),
          ]).finally(() => clearTimeout(timer));
          if ([...got.values()].some((v) => v instanceof Error && /HTTP 429/.test(v.message))) {
            this.backoffUntil.set(kind, now + RATE_LIMIT_BACKOFF_MS);
            if (c && c.ids === ids) got = c.results; // keep serving the last good quotes; they age out on their own
          } else this.cache.set(kind, { atMs: now, ids, results: got });
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          got = new Map(reqs.map((r) => [r.id, err]));
          if (/429/.test(err.message)) this.backoffUntil.set(kind, now + RATE_LIMIT_BACKOFF_MS);
          else this.cache.delete(kind);
        }
      }
      let bad: Error | undefined;
      for (const r of reqs) { const v = got.get(r.id) ?? new Error("no result"); results.set(r.id, v); if (v instanceof Error) bad ??= v; }
      kinds.set(kind, { ok: !bad, ...(bad ? { err: bad.message } : {}), requests: reqs.length });
    }));
    const obs = new Map<string, Obs[]>();
    for (const p of policies) {
      obs.set(p.market, p.sources.map((s) => {
        const v = results.get(sourceId(s));
        const base = { kind: s.kind, id: sourceId(s), maxAgeSec: s.maxAgeSec };
        return v && !(v instanceof Error) ? { ...base, price: v.price, time: v.time } : { ...base, err: (v as Error | undefined)?.message ?? "no result" };
      }));
    }
    return { obs, kinds };
  }
}
export { PoolReader } from "./pool.ts";
export type { SourceCtx } from "./types.ts";
