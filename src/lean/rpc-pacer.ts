/**
 * lean/rpc-pacer.ts — client-side pacing of JSON-RPC calls for free public endpoints.
 *
 * WHY (2026-12-14, measured on the devnet deployment): the free public devnet endpoints meter PER METHOD per IP, in a
 * ~10 s window, and answer 429 beyond it. Response headers (`x-ratelimit-method-limit`): getSignatureStatuses 10,
 * sendTransaction 20, getProgramAccounts 10, getAccountInfo / getMultipleAccounts 50, getLatestBlockhash 100,
 * getSlot / simulateTransaction / getBalance 150, whole IP 250 (`x-ratelimit-rps-limit`). The keeper's confirm loop polled
 * getSignatureStatuses every 400 ms (25 per 10 s) so a single push could exhaust a window, and every other lane on this
 * machine shares the same IP. api.devnet.solana.com and devnet.rpcpool.com are ONE limiter (the remaining counter
 * continues across the two hosts), so rotating between them adds resilience but no quota.
 *
 * The pacer sits under RpcFailover (it is the `base` fetch): each call to a limited method waits for a slot in a sliding
 * window sized at `share` (default 0.6) of the published limit, so the keeper stays inside its part of the quota and leaves
 * room for the other processes on the IP. A 429's Retry-After and the `x-ratelimit-method-remaining` header (when it says the
 * method is nearly spent) hold the method back too. It never rejects a call: after `maxWaitMs` the call goes through and the
 * failover's own 429 handling applies.
 */
import { RpcFailover, type FetchLike } from "../rpc-failover.ts";

/** published free-tier per-method limits per window (calls), read from the endpoint's own headers on 2026-12-14 */
export const FREE_DEVNET_LIMITS: Readonly<Record<string, number>> = {
  getSignatureStatuses: 10, sendTransaction: 20, getProgramAccounts: 10, getAccountInfo: 50, getMultipleAccounts: 50,
  getLatestBlockhash: 100, getSlot: 150, simulateTransaction: 150, getBalance: 150, getBlockHeight: 100, getBlockTime: 50,
  getRecentPerformanceSamples: 40, getGenesisHash: 40, getTokenAccountBalance: 50,
};
export const FREE_DEVNET_DEFAULT_LIMIT = 40;
export const FREE_DEVNET_TOTAL = 250;
/** hosts that share ONE limiter (verified: the method counter continues across them) */
export const SHARED_LIMITER_HOSTS: Readonly<Record<string, string>> = { "devnet.rpcpool.com": "api.devnet.solana.com" };

export interface PacerOptions {
  windowMs?: number;
  /** fraction of the published limit this process may use (default 0.6) */
  share?: number;
  /** per-host multiplier of the published limits (key = host as in `limiterKey`). The published limits are the FREE public endpoint's; a keyed provider
   *  (e.g. Helius) allows more, and pacing it at the free numbers made a 48-market relay tick take > 60 s (getSignatureStatuses capped at 3 per 10 s). Default: none (x1). */
  hostScale?: Readonly<Record<string, number>>;
  limits?: Readonly<Record<string, number>>;
  defaultLimit?: number;
  totalPerWindow?: number;
  /** longest a call waits for a slot before it goes through anyway (default 20 s) */
  maxWaitMs?: number;
  /** a transient 429 (not a spent quota) is retried this many times with jittered exponential backoff before it is handed up (default 3; 0 = never).
   *  The free endpoints shed ~15-30% of requests in short bursts even far below their limits; a retry 0.7-3 s later usually lands, and the
   *  failover above would otherwise park the endpoint for the 10 s Retry-After and fail the whole tick. */
  retries429?: number;
  retryBaseMs?: number;
  /** opt-in. The free endpoints answer "Connection rate limits exceeded" (a 429 that also closes the socket: `connection: close`), so an immediate retry is one
   *  MORE new connection into a limiter that is already over its connection rate, and several processes doing that keep it over. With this set such a 429 is
   *  not retried in-pacer; instead every method of that limiter waits Retry-After (default 10 s, +0..50% jitter so the processes do not reconnect together). */
  connRateBackoff?: boolean;
  /** test seam */
  random?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (l: string) => void;
}

export interface PacerStats {
  calls: Record<string, number>;
  /** 429s absorbed by an in-pacer retry (the caller never saw them) */
  retried: number;
  /** calls that had to wait for a slot */
  delayed: number;
  /** total ms spent waiting */
  waitedMs: number;
  /** HTTP 429 answers seen (with the pacer in front: the unplanned ones) */
  http429: number;
  /** calls let through after maxWaitMs */
  overrun: number;
  /** connection-rate 429s that put the whole limiter on hold (connRateBackoff) */
  connRateHolds: number;
}

export interface Pacer { fetch: FetchLike; stats: PacerStats; reset(): void }

function methodsOf(body: unknown): string[] | null {
  if (typeof body !== "string") return null;
  try {
    const j = JSON.parse(body);
    if (Array.isArray(j)) return j.map((x) => String(x?.method ?? "?"));
    return [String(j?.method ?? "?")];
  } catch { return null; }
}

/** `LEAN_RPC_HOST_SCALE` = "host=factor,host2=factor" (factor 1..20); anything else is ignored. */
export function parseHostScale(v: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (v ?? "").split(",")) {
    const [h, f] = part.split("=").map((x) => x?.trim());
    const n = Number(f);
    if (h && Number.isFinite(n) && n >= 1 && n <= 20) out[h] = n;
  }
  return out;
}

export function limiterKey(url: string): string {
  try { const h = new URL(url).host; return SHARED_LIMITER_HOSTS[h] ?? h; } catch { return url; }
}

export function createPacer(base: FetchLike, o: PacerOptions = {}): Pacer {
  const windowMs = o.windowMs ?? 10_000, share = o.share ?? 0.6;
  const limits = { ...FREE_DEVNET_LIMITS, ...(o.limits ?? {}) };
  const dflt = o.defaultLimit ?? FREE_DEVNET_DEFAULT_LIMIT, total = o.totalPerWindow ?? FREE_DEVNET_TOTAL;
  const maxWait = o.maxWaitMs ?? 20_000;
  const now = o.now ?? Date.now, sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const scaleOf = (k: string) => o.hostScale?.[k] ?? 1;
  const cap = (m: string, k: string) => Math.max(1, Math.floor((limits[m] ?? dflt) * share * scaleOf(k)));
  const totalCap = (k: string) => Math.max(1, Math.floor(total * share * scaleOf(k)));
  /** per limiter group: send timestamps per method + overall, and a hold-until per method */
  const groups = new Map<string, { byMethod: Map<string, number[]>; all: number[]; hold: Map<string, number>; holdAll: number }>();
  const stats: PacerStats = { calls: {}, retried: 0, delayed: 0, waitedMs: 0, http429: 0, overrun: 0, connRateHolds: 0 };
  const grp = (k: string) => { let g = groups.get(k); if (!g) { g = { byMethod: new Map(), all: [], hold: new Map(), holdAll: 0 }; groups.set(k, g); } return g; };
  const prune = (a: number[], t: number) => { while (a.length && a[0] <= t - windowMs) a.shift(); };

  /** ms to wait before these methods may all be sent, 0 = now */
  function waitFor(g: ReturnType<typeof grp>, k: string, ms: string[], t: number): number {
    let w = 0;
    prune(g.all, t);
    if (g.holdAll > t) w = g.holdAll - t;
    const need = new Map<string, number>();
    for (const m of ms) need.set(m, (need.get(m) ?? 0) + 1);
    for (const [m, n] of need) {
      const arr = g.byMethod.get(m) ?? []; prune(arr, t);
      const c = cap(m, k);
      if (arr.length + n > c) w = Math.max(w, arr[Math.min(arr.length - 1, arr.length + n - c - 1)] + windowMs - t);
      const h = g.hold.get(m) ?? 0; if (h > t) w = Math.max(w, h - t);
    }
    const tc = totalCap(k);
    if (g.all.length + ms.length > tc) w = Math.max(w, g.all[Math.min(g.all.length - 1, g.all.length + ms.length - tc - 1)] + windowMs - t);
    return w;
  }

  const retries = o.retries429 ?? 3, retryBase = o.retryBaseMs ?? 700, rnd = o.random ?? Math.random;
  const paced: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const ms = methodsOf(init?.body);
    if (!ms) return base(input, init);
    const lk = limiterKey(url), g = grp(lk);
    for (let attempt = 0; ; attempt++) {
      const start = now();
      let delayed = false;
      for (;;) {
        const t = now(), w = waitFor(g, lk, ms, t);
        if (w <= 0) break;
        if (t - start + w > maxWait) { stats.overrun++; break; }
        delayed = true;
        await sleep(Math.min(w, 1_000) + 5);
      }
      if (delayed) { stats.delayed++; stats.waitedMs += now() - start; }
      const t = now();
      for (const m of ms) { (g.byMethod.get(m) ?? g.byMethod.set(m, []).get(m)!).push(t); g.all.push(t); stats.calls[m] = (stats.calls[m] ?? 0) + 1; }
      const res = await base(input, init);
      try {
        if (res.status === 429) {
          stats.http429++;
          let quota = false, text = "";
          try { text = await res.clone().text(); quota = RpcFailover.is429Quota(text); } catch { /* unreadable body: treat as transient */ }
          if (o.connRateBackoff && !quota && /connection rate/i.test(text)) {
            const ra = Number(res.headers?.get?.("retry-after")), base = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 10_000;
            g.holdAll = Math.max(g.holdAll, now() + Math.round(base * (1 + 0.5 * rnd())));
            stats.connRateHolds++;
            return res; // handed up: the next call (any method) waits out the hold on its own
          }
          if (!quota && attempt < retries) {
            stats.retried++;
            await sleep(Math.round(retryBase * 2 ** attempt * (0.7 + 0.6 * rnd())));
            continue; // pace and send again; the 429 is absorbed
          }
          const ra = Number(res.headers?.get?.("retry-after"));
          const hold = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 2_000;
          for (const m of new Set(ms)) g.hold.set(m, Math.max(g.hold.get(m) ?? 0, now() + hold));
        } else {
          // the endpoint says this method is (nearly) spent: hold it for the rest of the window
          const rem = Number(res.headers?.get?.("x-ratelimit-method-remaining"));
          if (res.headers?.get?.("x-ratelimit-method-remaining") != null && Number.isFinite(rem) && rem <= 1 && ms.length === 1) g.hold.set(ms[0], Math.max(g.hold.get(ms[0]) ?? 0, now() + 1_500));
        }
      } catch { /* headers are a hint only */ }
      return res;
    }
  };
  return { fetch: paced, stats, reset: () => { groups.clear(); stats.calls = {}; stats.retried = 0; stats.delayed = 0; stats.waitedMs = 0; stats.http429 = 0; stats.overrun = 0; stats.connRateHolds = 0; } };
}
