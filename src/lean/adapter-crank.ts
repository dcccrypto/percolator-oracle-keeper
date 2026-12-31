/**
 * lean/adapter-crank.ts — crank of USER-TOKEN markets (oracleAuth = Toly's OracleAdapter PDA, price = a PushFeed feed). Same shape as lean/relay.ts, in the keeper of role `user` only (docs/lean-user-markets.md).
 *
 * The adapter's permissionless Crank reads the feed, blends it into its own EWMA, moves the mark towards the EWMA by at most maxMoveBps and CPIs Core UpdateOracle.
 * Nobody pays for it, so the keeper does. Per tick: ONE batched read of [market, feed] per market (split at 99 keys; the adapter cfg is immutable and read once).
 * A market is due when |mark - feed| >= threshold, or its oracle age reaches 60 % of maxStaleness. A feed older than maxFeedAge (or paused, or too wide) is skipped:
 * the crank would only fail. The clamp is per crank, so while a gap stays the loop polls fast.
 *
 * Several markets' cranks go into one transaction. A transaction is atomic, so when a batch fails its members are sent alone: a stranger's broken market
 * (anyone can launch one) never blocks the others, and it backs off on its own.
 */
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, type AccountInfo, type TransactionInstruction } from "@solana/web3.js";
import { adapterCrank, deriveOracleAuth, errText, parseAdapterConfig, parseMarket, type AdapterConfig, type Market } from "./vendor/percolator-cli/lean/index.js";
import { DEFAULT_DUST_NOTIONAL } from "./discover.ts";
import { errLabel, isTransientInfraError, isTxInFlight, sendIxs, simulateIxs } from "./tx.js";
import { parseUserFeed, type UserFeed } from "./user-market.ts";

/** compute limit per crank in a transaction. A limit, not a price (the keeper bids no priority fee), so it is generous: the adapter and Core's UpdateOracle are small native programs */
export const CU_PER_CRANK = 60_000;
/**
 * Anyone can launch markets nobody trades, or trade dust with themselves, and the keeper pays. A market is "real" from DEFAULT_DUST_NOTIONAL of open interest. For a gap the
 * others are cranked together, at most once per EMPTY_MIN_MS (at 1 % a crank and the service's 6 s poll their marks still move 10 % a minute, as much as a feed can) and at most
 * EMPTY_CRANKS_PER_HOUR in all: 20,000 / 7 full transactions and one part-filled one per round are at most 3,700 transactions an hour, 0.44 SOL a day. Dust first, then the widest
 * gaps. Oracle ages are always kept up.
 */
export const EMPTY_CRANKS_PER_HOUR = 20_000, EMPTY_MIN_MS = 4_500;
/** adapter cranks that fit one transaction */
export const PER_TX = 7;
/** a serialized transaction (1 signature + message) must fit a packet */
export const PACKET = 1_232;

export interface UserMarketCfg { name: string; cfg: PublicKey; market: PublicKey; feed: PublicKey }

export interface AdapterCrankerOptions {
  conn: Connection;
  payer: Keypair;
  percolator: PublicKey;
  /** the oracle adapter program */
  program: PublicKey;
  pushfeed: PublicKey;
  markets: UserMarketCfg[];
  live: boolean;
  log?: (l: string) => void;
  now?: () => number;
  pollMs?: number;
  fastPollMs?: number;
  thresholdBps?: number;
  /** transactions in flight at once (default 4) */
  concurrency?: number;
  cuPerCrank?: number;
  /** cranks per hour that only close a gap on a market without open interest (default EMPTY_CRANKS_PER_HOUR) */
  emptyCranksPerHour?: number;
}

export interface AdapterStats {
  ticks: number; tickErrors: number; consecutiveErrors: number;
  /** markets cranked (confirmed), transactions sent, batches that failed and were split, cranks that failed alone */
  cranks: number; txs: number; splits: number; failed: number;
  lastOkMs: number | null;
  perMarket: Record<string, { markPrice: string; feedPrice: string; age: string; gapBps: string; lastSig: string | null }>;
}

const accountsOf = (m: UserMarketCfg, percolator: PublicKey) => ({ cfg: m.cfg, market: m.market, feed: m.feed, percolator });

/** does this transaction (compute-limit instruction + `ixs`) fit a packet? */
export function fitsPacket(payer: PublicKey, ixs: readonly TransactionInstruction[]): boolean {
  try {
    const tx = new Transaction({ feePayer: payer, recentBlockhash: PublicKey.default.toBase58() }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs);
    return 1 + 64 + tx.compileMessage().serialize().length <= PACKET;
  } catch { return false; } // web3.js throws instead of returning an over-long message
}

/** cranks that may leave the mark where it was before the market is slowed down, and before it is an alarm */
export const STUCK_FREE = 3, STUCK_ALARM = 8;

export class AdapterCranker {
  readonly stats: AdapterStats = { ticks: 0, tickErrors: 0, consecutiveErrors: 0, cranks: 0, txs: 0, splits: 0, failed: 0, lastOkMs: null, perMarket: {} };
  readonly alarms = new Map<string, string>();
  private readonly o: AdapterCrankerOptions;
  private markets: UserMarketCfg[];
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private readonly cache = new Map<string, AdapterConfig>();
  /** a market whose crank failed alone waits (2 s doubling to 60 s): it must not cost a failed batch and a simulation every fast tick */
  private readonly backoff = new Map<string, { fails: number; untilMs: number }>();
  /** the mark each market had when a crank of it last landed, and how many cranks in a row left it there: such a gap does not close, so it is cranked ever more rarely (60 s) */
  private readonly stuck = new Map<string, { mark: bigint; n: number; untilMs: number }>();
  private emptyAtMs = -Infinity; // the last round that cranked gaps of markets that are not real
  private emptyLeft: number; private emptyRefillMs: number;
  private readonly said = new Map<string, { sig: string; atMs: number }>();
  private nonce = 0;
  private errored = false;
  private behind = false;

  constructor(o: AdapterCrankerOptions) {
    this.o = o;
    this.markets = [...o.markets];
    this.log = o.log ?? ((l) => console.log(l));
    this.now = o.now ?? Date.now;
    this.emptyLeft = this.emptyMax(); this.emptyRefillMs = this.now();
  }
  /** ten minutes' worth can be spent at once */
  private emptyMax() { return Math.max(1, (this.o.emptyCranksPerHour ?? EMPTY_CRANKS_PER_HOUR) / 6); }
  /** of the markets that are not real and only have a gap: the ones the budget allows now, dust first, then the widest gap */
  private affordable<T extends { hasOi: boolean; gapBps: bigint }>(ready: readonly T[], room: number): T[] {
    const t = this.now(), perMs = (this.o.emptyCranksPerHour ?? EMPTY_CRANKS_PER_HOUR) / 3_600_000;
    this.emptyLeft = Math.min(this.emptyMax(), this.emptyLeft + (t - this.emptyRefillMs) * perMs); this.emptyRefillMs = t;
    if (t - this.emptyAtMs < EMPTY_MIN_MS) return [];
    const out = [...ready].sort((a, b) => Number(b.hasOi) - Number(a.hasOi) || (a.gapBps > b.gapBps ? -1 : a.gapBps < b.gapBps ? 1 : 0)).slice(0, Math.min(room, Math.floor(this.emptyLeft)));
    this.emptyLeft -= out.length; if (out.length) this.emptyAtMs = t;
    if (ready.length > Math.floor(this.emptyLeft + out.length)) this.sayOnce("empty-budget", `ALARM ADAPTER crank budget for markets without open interest is used up (${this.o.emptyCranksPerHour ?? EMPTY_CRANKS_PER_HOUR} an hour): ${ready.length - out.length} wait`, 600_000, "empty-budget");
    return out;
  }

  /** Serve a different set from the next tick on, without a restart (same contract as RelayCranker.setMarkets). */
  setMarkets(next: readonly UserMarketCfg[]): { added: string[]; removed: string[] } {
    const was = new Map(this.markets.map((m) => [m.name, m])), now = new Map(next.map((m) => [m.name, m]));
    const removed = [...was.keys()].filter((n) => !now.has(n) || !this.same(was.get(n)!, now.get(n)!));
    const added = [...now.keys()].filter((n) => !was.has(n) || !this.same(was.get(n)!, now.get(n)!));
    this.markets = [...next];
    this.prune(new Set(removed));
    return { added, removed };
  }
  private same(a: UserMarketCfg, b: UserMarketCfg) { return a.cfg.equals(b.cfg) && a.market.equals(b.market) && a.feed.equals(b.feed); }
  private prune(gone: Set<string> = new Set()) {
    const keep = new Set(this.markets.map((m) => m.name));
    const dead = (n: string) => gone.has(n) || !keep.has(n);
    for (const map of [this.cache, this.backoff, this.stuck] as Map<string, unknown>[]) for (const n of [...map.keys()]) if (dead(n)) map.delete(n);
    for (const n of Object.keys(this.stats.perMarket)) if (dead(n)) delete this.stats.perMarket[n];
    for (const k of [...this.alarms.keys()]) if (dead(k.slice(0, k.indexOf(":")))) { this.alarms.delete(k); this.said.delete(`al:${k}`); }
  }

  /** `sig`: what makes the line another one. A line with an age or a price in it needs one, or it is another one at every tick */
  private sayOnce(key: string, line: string, everyMs = 120_000, sig = line) {
    const p = this.said.get(key), t = this.now();
    if (p && p.sig === sig && t - p.atMs < everyMs) return;
    this.said.set(key, { sig, atMs: t });
    this.log(line);
  }
  private alarm(m: UserMarketCfg, key: string, why: string | null, sig?: string) {
    // cleared and raised again is said again, however soon
    if (why === null) { if (this.alarms.delete(`${m.name}:${key}`)) { this.said.delete(`al:${m.name}:${key}`); this.log(`ADAPTER ${m.name}: ${key} alarm cleared`); } return; }
    this.alarms.set(`${m.name}:${key}`, why);
    this.sayOnce(`al:${m.name}:${key}`, `ALARM ADAPTER ${m.name}: ${why}`, 120_000, sig);
  }

  /** first read of the immutable adapter cfg: it must be the adapter of this market and feed */
  private bind(m: UserMarketCfg, a: AccountInfo<Buffer> | null, mkt: Market): AdapterConfig {
    if (!a || !a.owner.equals(this.o.program)) throw new Error(`cfg ${m.cfg.toBase58()} is not an account of the oracle adapter`);
    const c = parseAdapterConfig(Buffer.from(a.data));
    if (!c.market.equals(m.market) || !c.feed.equals(m.feed) || !c.percolator.equals(this.o.percolator)) throw new Error(`cfg ${m.cfg.toBase58()} is bound to other accounts`);
    if (!mkt.oracleAuth.equals(deriveOracleAuth(this.o.program, m.cfg)[0])) throw new Error("market oracleAuth is not the adapter PDA");
    this.cache.set(m.name, c);
    return c;
  }

  /** what this market needs: null = nothing now (the alarms say why when something is wrong) */
  private look(m: UserMarketCfg, cfgA: AccountInfo<Buffer> | null, mktA: AccountInfo<Buffer> | null, feedA: AccountInfo<Buffer> | null, slot: bigint): { reason: string; hasOi: boolean; /** what the open interest is worth, and whether that is more than dust */ worth: bigint; real: boolean; age: bigint; gapBps: bigint; /** the age alone asks for it */ old: boolean } | null {
    if (!mktA || !mktA.owner.equals(this.o.percolator)) { this.alarm(m, "account", `market ${m.market.toBase58()} is not an account of Core`); return null; }
    let mkt: Market, c: AdapterConfig, feed: UserFeed;
    try {
      mkt = parseMarket(Buffer.from(mktA.data));
      c = this.cache.get(m.name) ?? this.bind(m, cfgA, mkt);
      const f = feedA && feedA.owner.equals(this.o.pushfeed) ? parseUserFeed(Buffer.from(feedA.data)) : null;
      if (!f) throw new Error(`feed ${m.feed.toBase58()} is not a PushFeed feed`);
      feed = f;
    } catch (e) { this.alarm(m, "account", errText(e).slice(0, 160)); return null; }
    this.alarm(m, "account", null);
    const age = slot > mkt.lastOracleSlot ? slot - mkt.lastOracleSlot : 0n;
    const gapBps = mkt.markPrice === 0n ? 10_000n : ((feed.price > mkt.markPrice ? feed.price - mkt.markPrice : mkt.markPrice - feed.price) * 10_000n) / mkt.markPrice;
    this.stats.perMarket[m.name] = { markPrice: mkt.markPrice.toString(), feedPrice: feed.price.toString(), age: age.toString(), gapBps: gapBps.toString(), lastSig: this.stats.perMarket[m.name]?.lastSig ?? null };
    if (mkt.statusName !== "Active") { this.alarm(m, "status", `market is ${mkt.statusName} (not Active): nothing to crank`); return null; }
    this.alarm(m, "status", null);
    this.alarm(m, "stale", age > mkt.maxStaleness ? `oracle STALE (${age} > ${mkt.maxStaleness} slots): trading and liquidation revert until a crank lands; anyone can wind the market down` : null, "stale");
    const feedAge = slot > feed.publishSlot ? slot - feed.publishSlot : 0n;
    const why = feed.paused ? "the feed is PAUSED (PushFeed): no crank until it is resumed"
      : feedAge > c.maxFeedAge ? `the feed is ${feedAge} slots old (> maxFeedAge ${c.maxFeedAge}): the pushers are not posting it`
      : feed.price === 0n ? "the feed has no price"
      : feed.conf > (feed.price * c.maxConfBps) / 10_000n ? `the feed confidence ${feed.conf} is wider than maxConfBps ${c.maxConfBps}` : null;
    this.alarm(m, "feed", why, why?.replace(/\d+/g, "#")); // four reasons, and the numbers in them move
    if (why) return null;
    const st = this.stuck.get(m.name);
    if (st && st.mark !== mkt.markPrice) this.stuck.delete(m.name);
    const idle = !!st && st.mark === mkt.markPrice && st.untilMs > this.now(); // only the age may ask for a crank now
    this.alarm(m, "stuck", st && st.mark === mkt.markPrice && st.n >= STUCK_ALARM ? `${st.n} cranks in a row did not move the mark ${mkt.markPrice} towards the feed ${feed.price}` : null, "stuck");
    const gap = !idle && gapBps >= BigInt(Math.round(this.o.thresholdBps ?? 10));
    const old = age * 10n >= mkt.maxStaleness * 6n, oi = mkt.oiLong > mkt.oiShort ? mkt.oiLong : mkt.oiShort, hasOi = oi > 0n, worth = (oi * mkt.markPrice) / 1_000_000n, real = worth >= DEFAULT_DUST_NOTIONAL;
    if (!gap && !old) return null;
    if ((this.backoff.get(m.name)?.untilMs ?? 0) > this.now()) return null;
    if (gap && real) this.behind = true;
    return { reason: gap ? `gap ${gapBps} bps` : `age ${age}`, hasOi, worth, real, age, gapBps, old };
  }

  private ix(m: UserMarketCfg) { return adapterCrank(this.o.program, accountsOf(m, this.o.percolator)); }
  /** greedy, in priority order */
  private pack(ms: readonly UserMarketCfg[]): UserMarketCfg[][] {
    const out: UserMarketCfg[][] = []; let cur: UserMarketCfg[] = [], ixs: TransactionInstruction[] = [];
    for (const m of ms) {
      const ix = this.ix(m);
      if (cur.length && !fitsPacket(this.o.payer.publicKey, [...ixs, ix])) { out.push(cur); cur = []; ixs = []; }
      cur.push(m); ixs.push(ix);
    }
    if (cur.length) out.push(cur);
    return out;
  }

  private landed(m: UserMarketCfg) {
    const p = this.stats.perMarket[m.name]; if (!p) return;
    const mark = BigInt(p.markPrice), n = (this.stuck.get(m.name)?.n ?? 0) + 1; // look() dropped the entry if the mark had moved
    // the first few may just not be visible in the next read yet
    this.stuck.set(m.name, { mark, n, untilMs: n < STUCK_FREE ? 0 : this.now() + Math.min(60_000, 1_000 * 2 ** Math.min(n - STUCK_FREE, 6)) });
  }

  private failedAlone(m: UserMarketCfg, why: string) {
    const fails = (this.backoff.get(m.name)?.fails ?? 0) + 1;
    this.backoff.set(m.name, { fails, untilMs: this.now() + Math.min(60_000, 1_000 * 2 ** Math.min(fails, 6)) });
    this.stats.failed++;
    this.alarm(m, "crank", `crank fails: ${why.slice(0, 160)}`, why.split(" | ")[0]); // behind it is the program's log, with the units it used
  }

  /** simulate + send one transaction; a failure of the instructions splits a batch into single cranks, an infrastructure error leaves everything to the next tick */
  private async sendBatch(batch: UserMarketCfg[]): Promise<void> {
    const { conn, payer, live } = this.o;
    const ixs = batch.map((m) => this.ix(m));
    this.nonce = (this.nonce + 1) % 1000; // same cranks in the same blockhash would otherwise be the same signature
    const cu = (this.o.cuPerCrank ?? CU_PER_CRANK) * batch.length + this.nonce;
    const tag = batch.length === 1 ? `ADAPTER ${batch[0].name} crank` : `ADAPTER crank of ${batch.length} markets`;
    let failure: string;
    try {
      const sim = await simulateIxs(conn, payer, ixs, cu);
      if (!sim.err) {
        if (!live) { this.log(`DRY would ${tag} (simulation OK)`); return; }
        const sig = await sendIxs(conn, payer, ixs, cu);
        this.stats.txs++; this.stats.cranks += batch.length;
        for (const m of batch) { this.landed(m); this.backoff.delete(m.name); this.alarm(m, "crank", null); const p = this.stats.perMarket[m.name]; if (p) p.lastSig = sig; }
        this.log(`CRANKED ${tag} | ${sig}`);
        return;
      }
      failure = `${sim.err} | ${sim.logs.slice(-2).join(" | ")}`;
      if (isTransientInfraError(sim.err)) throw new Error(sim.err);
    } catch (e) {
      // in flight = it may still land (cranks are permissionless and clamped, the next tick reads the result); infrastructure = says nothing about these markets
      if (isTxInFlight(e) || isTransientInfraError(e)) { this.errored = true; this.log(`WARNING ${tag}: ${errLabel(e).slice(0, 200)}`); return; }
      failure = errLabel(e);
    }
    if (batch.length === 1) { this.log(`FAILED ${tag}: ${failure.slice(0, 280)}`); this.failedAlone(batch[0], failure); return; }
    this.stats.splits++;
    this.log(`${tag} failed (${failure.slice(0, 160)}): sending its markets one by one`);
    for (const m of batch) await this.sendBatch([m]);
  }

  async tick(): Promise<void> {
    this.behind = false;
    const markets = this.markets; // one tick works on one set
    if (!markets.length) { this.stats.lastOkMs = this.now(); return; }
    const unbound = markets.filter((m) => !this.cache.has(m.name));
    // adapter cfgs not read yet ride in the same batch, but only as many as keep a tick at 6 reads (200 markets: 4 reads of market + feed and a bit): the rest bind next tick
    unbound.splice(Math.max(99, 6 * 99 - 2 * markets.length));
    const keys = [...markets.flatMap((m) => [m.market, m.feed]), ...unbound.map((m) => m.cfg)];
    const value: (AccountInfo<Buffer> | null)[] = []; let minSlot = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < keys.length; i += 99) {
      const part = await this.o.conn.getMultipleAccountsInfoAndContext(keys.slice(i, i + 99), "confirmed");
      value.push(...part.value); minSlot = Math.min(minSlot, part.context.slot);
    }
    const cfgOf = new Map(unbound.map((m, i) => [m.name, value[2 * markets.length + i]]));
    const wanted = markets.flatMap((m, i) => {
      if (!this.cache.has(m.name) && !cfgOf.has(m.name)) return [];
      const d = this.look(m, cfgOf.get(m.name) ?? null, value[2 * i], value[2 * i + 1], BigInt(minSlot));
      return d ? [{ m, ...d }] : [];
    });
    // while a real position waits for its mark a round is one transaction per lane, so the next one comes soon. One of them is for markets that only grow old: 200 of those
    // are through in 30 rounds, long before the shortest staleness runs out. Half of the round is for the real markets with the most at stake, so many small ones cannot delay them
    const by = (l: typeof wanted) => [...l].sort((a, b) => (a.age > b.age ? -1 : a.age < b.age ? 1 : 0)), size = this.behind ? PER_TX * (this.o.concurrency ?? 4) : Infinity;
    const big = wanted.filter((d) => d.real).sort((a, b) => (a.worth > b.worth ? -1 : a.worth < b.worth ? 1 : 0)).slice(0, size / 2), hot = [...big, ...by(wanted.filter((d) => d.real && !big.includes(d)))], old = by(wanted.filter((d) => !d.real && d.old)), kept = Math.min(old.length, PER_TX);
    const due = hot.slice(0, size - kept); due.push(...old.slice(0, size - due.length));
    due.push(...this.affordable(wanted.filter((d) => !d.real && !d.old), size - due.length));
    if (due.length) {
      const order = due.map((d) => d.m);
      const batches = this.pack(order);
      let next = 0;
      await Promise.all(Array.from({ length: Math.max(1, Math.min(this.o.concurrency ?? 4, batches.length)) }, async () => { while (next < batches.length) await this.sendBatch(batches[next++]); }));
    }
    if (markets !== this.markets) {
      const cur = new Map(this.markets.map((x) => [x.name, x]));
      this.prune(new Set(markets.filter((old) => { const c = cur.get(old.name); return !c || !this.same(c, old); }).map((x) => x.name)));
    }
    if (this.errored) { this.errored = false; throw new Error("one or more adapter cranks hit RPC trouble or are unconfirmed (see WARNING lines)"); }
    this.stats.lastOkMs = this.now();
  }

  tickStartMs: number | null = null;
  async safeTick(): Promise<boolean> {
    this.tickStartMs = this.now();
    try { await this.tick(); this.stats.ticks++; this.stats.consecutiveErrors = 0; return true; } catch (e) {
      this.stats.ticks++; this.stats.tickErrors++; this.stats.consecutiveErrors++;
      this.log(`WARNING adapter tick failed (${this.stats.consecutiveErrors} in a row): ${errLabel(e).slice(0, 240)}`);
      return false;
    } finally { this.tickStartMs = null; }
  }

  nextPollMs(): number { return this.behind ? (this.o.fastPollMs ?? 800) : (this.o.pollMs ?? 5_000); }

  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    while (!signal.aborted) {
      const t0 = this.now();
      await this.safeTick();
      try { onTick?.(); } catch { /* observers never stop the loop */ }
      const wait = Math.max(250, this.nextPollMs() - (this.now() - t0));
      await new Promise<void>((res) => { const t = setTimeout(done, wait); function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); } signal.addEventListener("abort", done, { once: true }); });
    }
  }

  /** 0 ok / 1 degraded (an alarm) / 2 ticks failing / 3 never succeeded */
  health(pollMs: number): { code: 0 | 1 | 2 | 3; reasons: string[] } {
    const s = this.stats, t = this.now();
    if (s.lastOkMs === null) return { code: s.consecutiveErrors >= 3 ? 2 : 3, reasons: ["adapter: no successful tick yet"] };
    const lim = Math.max(60_000, 10 * pollMs), sinceOk = Math.round((t - s.lastOkMs) / 1000);
    if (s.consecutiveErrors >= 3) return { code: 2, reasons: [`adapter ticks failing (${s.consecutiveErrors} in a row)`] };
    if (t - s.lastOkMs > lim) {
      if (this.tickStartMs !== null && t - this.tickStartMs <= 3 * lim) return { code: 1, reasons: [`adapter tick slow: running ${Math.round((t - this.tickStartMs) / 1000)}s, last completed ${sinceOk}s ago`] };
      return { code: 2, reasons: [`adapter: no tick completed for ${sinceOk}s (${s.consecutiveErrors} errors in a row)`] };
    }
    // one line per market at most would still be 200 lines: the first 20 and a count
    const all = [...this.alarms.entries()].map(([k, v]) => `${k}: ${v.slice(0, 90)}`);
    return { code: all.length ? 1 : 0, reasons: all.length > 20 ? [...all.slice(0, 20), `... and ${all.length - 20} more adapter alarms`] : all };
  }
}
