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

/** Connection whose HTTP requests abort after `timeoutMs`. web3.js uses Node's fetch, which by itself gives up on a silent node only after about 300 s. */
export function timedConnection(url: string, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Connection {
  return new Connection(url, {
    commitment: "confirmed",
    fetch: (input, init) => {
      const t = AbortSignal.timeout(timeoutMs);
      const signal = init?.signal ? AbortSignal.any([init.signal, t]) : t;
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
  // PythPusher limits each call itself. The fetch limit under it only frees the socket of an abandoned request, so it must not cut a status poll that
  // still has time in the confirmation window.
  private mk(u: string): Connection {
    return this.d.makeConn ? this.d.makeConn(u) : timedConnection(u, Math.max(this.d.extra?.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS, this.d.extra?.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS));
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
