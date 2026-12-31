/**
 * One cycle of the long-running Pyth pusher service (src/lean-pyth-pusher.ts), as a class so the wiring is testable:
 * success / failure bookkeeping for the health file, and the RPC switch after two failed cycles in a row (the rebuilt pusher keeps `dry`).
 */
import { Connection, type Keypair } from "@solana/web3.js";
import { PythPusher, type PusherFeed, type PusherOpts } from "./pyth-pusher.ts";
import { recordOk, recordFail, type PusherStats } from "./pusher-health.ts";

export interface ServiceDeps {
  payer: Keypair; feeds: PusherFeed[]; dry: boolean; urls: string[]; hermesUrl?: string; hermesKey?: string;
  log: (l: string) => void; mask: (x: string) => string;
  /** the endpoint reports the stack's devnet genesis (checked before every switch) */
  genesisOk: (url: string) => Promise<boolean>;
  makeConn?: (url: string) => Connection;
  /** test seam: passed to every PythPusher built */
  extra?: Partial<PusherOpts>;
}

export const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_CONFIRM_TIMEOUT_MS = 30_000; // PythPusher's default confirmation window

/**
 * Connection on which a request, with every retry web3.js makes of it after a 429, ends after `timeoutMs` (a confirmation status poll: `statusMs`), plus at most
 * a retry pause already begun (4 s). Past that no new attempt is started. web3.js uses Node's fetch, which by itself gives up on a silent node only after about 300 s.
 */
export function timedConnection(url: string, timeoutMs = DEFAULT_RPC_TIMEOUT_MS, statusMs = timeoutMs): Connection {
  // web3.js repeats a refused request with the same options object: one deadline for all attempts
  const deadlines = new WeakMap<object, { at: number; signal: AbortSignal }>();
  return new Connection(url, {
    commitment: "confirmed",
    fetch: (input, init) => {
      let d = init ? deadlines.get(init) : undefined;
      if (!d) {
        const ms = String(init?.body).includes('"getSignatureStatuses"') ? statusMs : timeoutMs;
        d = { at: performance.now() + ms, signal: AbortSignal.timeout(ms) };
        if (init) deadlines.set(init, d);
      }
      // a process that stood still runs web3.js's due retry pause before the limit's own timer: read the clock too
      if (performance.now() >= d.at) return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      const signal = init?.signal ? AbortSignal.any([init.signal, d.signal]) : d.signal;
      return fetch(input, { ...init, signal });
    },
  });
}

export class PusherService {
  readonly stats: PusherStats;
  ci = 0;
  conn: Connection;
  pusher: PythPusher;
  private readonly names: string[];
  constructor(private readonly d: ServiceDeps, conn?: Connection) {
    this.names = d.feeds.map((f) => f.name);
    this.conn = conn ?? this.mk(d.urls[0]!);
    this.stats = { startedAt: new Date().toISOString(), dry: d.dry, pushes: 0, fails: 0, consecutiveFails: 0, lastOkAt: "", lastError: "", feedErrors: {}, ageSec: {}, lastPosted: [] };
    this.pusher = this.build();
  }
  // a status poll may take as long as what is left of the confirmation window (PythPusher limits it); every other request has the call limit
  private mk(u: string): Connection {
    return this.d.makeConn ? this.d.makeConn(u) : timedConnection(u, this.d.extra?.rpcTimeoutMs, this.d.extra?.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS);
  }
  private build(): PythPusher {
    const d = this.d;
    return new PythPusher({ conn: this.conn, payer: d.payer, feeds: d.feeds, ...(d.dry ? { dry: true } : {}), ...(d.hermesUrl ? { hermesUrl: d.hermesUrl } : {}), ...(d.hermesKey ? { hermesKey: d.hermesKey } : {}), log: d.log, ...(d.extra ?? {}) });
  }
  async cycle(): Promise<void> {
    const { stats, d } = this, t0 = Date.now();
    try {
      const r = await this.pusher.pushOnce();
      recordOk(stats, r, new Date().toISOString(), d.mask);
      if (Object.keys(r.feedErrors).length) d.log(`feed errors: ${JSON.stringify(stats.feedErrors)}`);
      if (r.posted.length) d.log(`${d.dry ? "DRY planned (nothing signed or sent)" : "pushed"} ${r.posted.join(",")} in ${r.txs} tx (${Date.now() - t0} ms); ages ${JSON.stringify(r.ageSec)}`);
    } catch (e) {
      recordFail(stats, this.names, d.mask((e as Error)?.message ?? e));
      d.log(`push failed (${stats.consecutiveFails} in a row): ${stats.lastError}`);
      if (stats.consecutiveFails % 2 === 0 && d.urls.length > 1) {
        for (let k = 1; k < d.urls.length; k++) {
          const next = (this.ci + k) % d.urls.length;
          if (await d.genesisOk(d.urls[next]!)) { this.ci = next; this.conn = this.mk(d.urls[next]!); this.pusher = this.build(); d.log(`switching to rpc endpoint #${next}`); break; }
          d.log(`not switching to rpc endpoint #${next}: it does not report the devnet genesis (or is unreachable)`);
        }
      }
    }
  }
}
