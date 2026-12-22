/** The pusher's RPC connections: a keep-alive socket pool (the free devnet RPC meters NEW connections) under the repo's per-method pacer (it meters each method per IP). */
import { Connection } from "@solana/web3.js";
import { createKeepAliveFetch } from "../keepalive-fetch.ts";
import { createPacer } from "../rpc-pacer.ts";

/** `share` = the fraction of the published per-method quota this process may use; several pushers share one IP, so the default is small */
export function makeConnectionFactory(o: { share: number; log: (l: string) => void }): (url: string) => Connection {
  return (url) => {
    const ka = createKeepAliveFetch({ maxSockets: 3 });
    const pacer = createPacer(ka.fetch, { share: o.share, log: o.log });
    // disableRetryOnRateLimit: web3.js would otherwise sleep inside a call for up to 7 s on a 429 and stall the tick; the next tick is the retry
    return new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: pacer.fetch as never });
  };
}

/** a rate limit / network blip: retried at start-up; anything else (a refusal) is final */
export const isTransient = (e: unknown): boolean => /429|rate limit|fetch failed|ECONN|ETIMEDOUT|timed out|socket|network|failed to get recent blockhash/i.test(String((e as Error)?.message ?? e));
export async function retryTransient<T>(what: string, f: () => Promise<T>, o: { attempts?: number; sleep?: (ms: number) => Promise<void>; log?: (l: string) => void } = {}): Promise<T> {
  const attempts = o.attempts ?? 8, sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let a = 1; ; a++) {
    try { return await f(); } catch (e) {
      if (a >= attempts || !isTransient(e)) throw e;
      o.log?.(`PFP RETRY step=${what} attempt=${a} err=${String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 100)}`);
      await sleep(Math.min(1000 * a, 8000));
    }
  }
}
