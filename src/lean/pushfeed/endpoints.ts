/** RPC endpoints with the genesis fail-closed rule of lean-pyth-pusher.ts: every endpoint (primary and fallbacks, at start and before each switch) must report the expected devnet genesis; mainnet is refused outright. */
import { Said } from "./log.ts";
import { Connection, SYSVAR_CLOCK_PUBKEY, type AccountInfo, type Commitment, type PublicKey, type SignatureStatus } from "@solana/web3.js";
import { GENESIS_HASH } from "../../rpc-failover.ts";

export interface PusherConn {
  getMultipleAccountsInfoAndContext(keys: PublicKey[], commitment?: Commitment): Promise<{ context: { slot: number }; value: (AccountInfo<Buffer> | null)[] }>;
  getBalance(k: PublicKey, commitment?: Commitment): Promise<number>;
  /** `slot`: the slot the node answered at (EndpointRing adds it) */
  getLatestBlockhash(commitment?: Commitment): Promise<{ blockhash: string; lastValidBlockHeight: number; slot?: number }>;
  getLatestBlockhashAndContext?(commitment?: Commitment): Promise<{ context: { slot: number }; value: { blockhash: string; lastValidBlockHeight: number } }>;
  sendRawTransaction(raw: Buffer | Uint8Array, o?: { skipPreflight?: boolean; maxRetries?: number }): Promise<string>;
  getSignatureStatuses(sigs: string[]): Promise<{ value: (SignatureStatus | null)[] }>;
  /** the node that answers seems to be behind: this is the chain's time (unix s) in its answer, which came at `came` (`performance.now`). Is another one later? (EndpointRing) */
  behind?(sec: number, came?: number): Promise<void>;
}
/** another node takes over when the chain's time in its answer is so many seconds later. The robot asks for that when the chain is more than 10 s behind our clock, and it runs some seconds behind it anyway: so half of that */
export const FAR_SEC = 5;
/** an answer of another node is waited for so long */
export const ASK_MS = 5_000;
/** the chain's time in the bytes of its clock account */
export const unixOf = (a: AccountInfo<Buffer> | null | undefined): number | undefined => (a && a.data.length >= 40 ? Number(a.data.readBigInt64LE(32)) : undefined);
/** and that is looked at so often at most: a wrong clock of our own, or a chain that stands, is no fault of the node and may last */
export const COMPARE_MS = 30_000;
export const MAINNET_GENESIS = GENESIS_HASH.mainnet, DEVNET_GENESIS = GENESIS_HASH.devnet;

/** the genesis hash this run must see: devnet unless overridden (a local validator); mainnet is never accepted */
export function expectedGenesis(override?: string): string {
  const g = (override ?? "").trim() || DEVNET_GENESIS;
  if (g === MAINNET_GENESIS) throw new Said("refusing to run on mainnet");
  return g;
}

export class EndpointRing implements PusherConn {
  private i = 0; private fails = 0; private conns: PusherConn[]; private comparedAt = -Infinity;
  /** after failed calls: how far from the one in use the next one to be asked is */ private step = 1;
  /** questions to other nodes that have no answer yet */ private readonly open = new Map<string, Promise<unknown>>();
  constructor(private urls: string[], private expected: string, private getGenesis: (url: string) => Promise<string>, private make: (url: string) => PusherConn = (u) => new Connection(u, { commitment: "confirmed", disableRetryOnRateLimit: true }), private log: (l: string) => void = () => {}, private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), private compareMs = COMPARE_MS, private askMs = ASK_MS) {
    if (!urls.length) throw new Said("no rpc endpoint");
    this.conns = urls.map((u) => this.make(u));
  }
  /** a wrong genesis is final; an unreachable / rate-limited endpoint is retried `attempts` times (free RPCs answer 429 when several pushers start together) */
  private async genesis(i: number, attempts = 1): Promise<"ok" | "wrong" | "away"> {
    for (let a = 1; ; a++) {
      try { return (await this.getGenesis(this.urls[i]!)) === this.expected ? "ok" : "wrong"; } catch { if (a >= attempts) return "away"; await this.sleep(500 * 2 ** (a - 1)); }
    }
  }
  private async genesisOk(i: number, attempts = 1): Promise<boolean> { return (await this.genesis(i, attempts)) === "ok"; }
  /** every endpoint must report the expected genesis (fail closed). `oneIsEnough`: one that is away, or does not answer in `askMs`, may stay away (it does not take over before it has shown its genesis); one that answers with another chain's may not */
  async verifyAll(oneIsEnough = false): Promise<void> {
    if (oneIsEnough) {
      const all = await Promise.all(this.urls.map((_, i) => this.inTime(`start ${i}`, () => this.genesis(i, 4), "away" as const))), wrong = all.indexOf("wrong"), first = all.indexOf("ok");
      if (wrong >= 0) throw new Said(`refusing to run: rpc endpoint #${wrong} does not report the expected genesis`); if (first < 0) throw new Said("refusing to run: no rpc endpoint answers");
      this.i = first; all.forEach((x, i) => { if (x === "away") this.log(`PFP RPC away endpoint=#${i}`); }); return;
    }
    for (let i = 0; i < this.urls.length; i++) if (!(await this.genesisOk(i, 6))) throw new Said(`refusing to run: rpc endpoint #${i} does not report the expected genesis (or is unreachable)`);
  }
  get index() { return this.i; }
  /** `none` when the answer does not come in `askMs`, or is an error. While one question is open, the same is not sent again: who asks then waits for that one */
  private inTime<T>(what: string, ask: () => Promise<T>, none: T): Promise<T> {
    let a = this.open.get(what) as Promise<T> | undefined;
    if (!a) this.open.set(what, (a = Promise.resolve().then(ask).catch(() => none).finally(() => this.open.delete(what))));
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([a, new Promise<T>((r) => { timer = setTimeout(() => r(none), this.askMs); })]).finally(() => clearTimeout(timer));
  }
  private shown(i: number): Promise<boolean> { return this.inTime(`genesis ${i}`, () => this.genesisOk(i), false); }
  private async call<T>(f: (c: PusherConn) => Promise<T>): Promise<T> {
    const used = this.i; // (a call can come back when another endpoint has taken over: it says nothing about that one)
    try { const r = await f(this.conns[used]!); if (used === this.i) this.fails = 0; return r; }
    catch (e) {
      if (used !== this.i) throw e;
      this.fails++;
      if (this.fails >= 2 && this.urls.length > 1) {
        const step = this.step, next = (used + step) % this.urls.length, shown = await this.shown(next);
        if (this.i === used) { // (calls can fail two at once: the same step for both, and one switch)
          if (shown) { this.i = next; this.fails = 0; this.step = 1; this.log(`PFP RPC switch endpoint=#${next}`); }
          else { this.step = (step % (this.urls.length - 1)) + 1; this.log(`PFP RPC no-switch endpoint=#${next} (does not report the expected genesis, or unreachable)`); } // the one after it is asked next time
        }
      }
      throw e;
    }
  }
  /** A node that has stopped following the chain answers every call, so no call fails. Only another node can tell it from a chain that stands or a clock of ours that is wrong: the first one that shows a later time of the chain takes over.
   * The slot that a node names beside its answer is not asked about: a node that names too high a one would be taken, and never left */
  async behind(sec: number, came = performance.now()): Promise<void> {
    const t = performance.now(), from = this.i; if (this.urls.length < 2 || t - this.comparedAt < this.compareMs) return; this.comparedAt = t;
    for (let k = 1; k < this.urls.length; k++) {
      const next = (from + k) % this.urls.length, at = await this.inTime(`clock ${next}`, async () => unixOf((await this.conns[next]!.getMultipleAccountsInfoAndContext([SYSVAR_CLOCK_PUBKEY], "confirmed")).value[0]), undefined);
      const later = at === undefined ? 0 : at - sec - Math.floor((performance.now() - came) / 1000); // (the time that has gone by since our answer came, with waiting or asking, is no lag of ours)
      if (later < FAR_SEC || !(await this.shown(next))) continue;
      if (this.i === from) { this.i = next; this.fails = 0; this.step = 1; this.log(`PFP RPC switch endpoint=#${next} (#${from} is ${later} s behind it)`); } return;
    }
  }
  getMultipleAccountsInfoAndContext(k: PublicKey[], c?: Commitment) { return this.call((x) => x.getMultipleAccountsInfoAndContext(k, c)); }
  getBalance(k: PublicKey, c?: Commitment) { return this.call((x) => x.getBalance(k, c)); }
  getLatestBlockhash(c?: Commitment) { return this.call(async (x) => { if (!x.getLatestBlockhashAndContext) return x.getLatestBlockhash(c); const r = await x.getLatestBlockhashAndContext(c); return { ...r.value, slot: r.context.slot }; }); }
  sendRawTransaction(raw: Buffer | Uint8Array, o?: { skipPreflight?: boolean; maxRetries?: number }) { return this.call((x) => x.sendRawTransaction(raw, o)); }
  getSignatureStatuses(s: string[]) { return this.call((x) => x.getSignatureStatuses(s)); }
  /** the current endpoint as a web3.js Connection-like for the LUT helper */
  current(): PusherConn { return this.conns[this.i]!; }
}
