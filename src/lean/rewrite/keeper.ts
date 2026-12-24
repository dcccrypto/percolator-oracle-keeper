/**
 * rewrite/keeper.ts — one process, one loop, one shared read per round (design: docs/lean-keeper-rewrite.md).
 *
 *   settle our takeovers -> read (launcher cfgs, clock, price accounts, served markets, new launches, portfolios) -> prices -> positions -> what can wait
 * A new launch shows in the launcher cfg of the very next read, so finding markets costs nothing while there are none. Nothing here throws out of a round, and no market or portfolio is needed
 * for another one: what cannot be read or parsed is left out of this round.
 */
import type { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { Batcher } from "./batch.js";
import { Book } from "./book.js";
import { Bucket, MarketBudgets, USER_EVERY, USER_FILL, USER_FREE, USER_MIN } from "./budget.js";
import { CLOCK, Chain, clockUnix, type Acct } from "./chain.js";
import type { RewriteConfig } from "./config.js";
import { Controllers } from "./controller.js";
import { errText, keyOf, mkt, portfolioDexFilters, readMarket, type Mkt } from "./core.js";
import { Liquidator, type Round } from "./liquidator.js";
import { Outbox } from "./outbox.js";
import { Prices, heldLogs } from "./prices.js";
import { Registry, type Served } from "./registry.js";
import { MARKET_SIZE, STATUS } from "./vendor/core2/index.js";

export interface KeeperOptions { cfg: RewriteConfig; conn: Connection; payer: Keypair; live: boolean; journal: string | null; log: (l: string) => void; now?: () => number; /** pause between rounds in ms: something urgent, positions, none */ pace?: [number, number, number]; warnLamports?: number; critLamports?: number }
const PACE: [number, number, number] = [1_000, 3_000, 5_000];
/** foreign markets (of portfolios that also trade here) and portfolios in one read at most */
const FOREIGN = 60, PFLS = 250, GONE_MS = 120_000;

export class Keeper {
  readonly chain: Chain; readonly registry: Registry; readonly book: Book; readonly batch: Batcher; readonly work: Batcher; readonly prices: Prices; readonly liquidator: Liquidator; readonly outbox: Outbox; readonly controllers: Controllers; readonly budgets: MarketBudgets;
  /** transactions for the markets of users: half the budget, so that no crowd of them can use up the other half or the SOL of the key */ readonly userPurse: Bucket;
  readonly markets = new Map<string, Mkt>();
  served = new Map<string, Served>(); cut = 0;
  readonly stats = { rounds: 0, failed: 0, lastOkMs: 0, startMs: 0, lastError: "", roundMs: 0 };
  lamports: number | null = null; /** this round came early only for markets of users: its read is theirs */ private heated = false;
  private readonly takers: PublicKey[];
  /** positions that we cleared, closed or took over so far */ private moved = 0;
  private readonly now: () => number; private readonly o: KeeperOptions; private readonly gone = new Map<string, number>(); private readonly slots = new Map<string, number>(); private readonly foreignMs = new Map<string, number>(); private readonly background = new Set<Promise<void>>(); private readonly busy = new Set<string>(); private stop = false; private clockMs = 0; private unixSeen: bigint | null = null;

  constructor(o: KeeperOptions) {
    this.o = o; const now = (this.now = o.now ?? Date.now), { cfg, log, live } = o, payer = o.payer.publicKey, { pins } = cfg; this.takers = [...cfg.takers, ...cfg.userTakers]; this.stats.startMs = now();
    this.chain = new Chain({ conn: o.conn, payer: o.payer, now, perMin: cfg.perMin }); const chain = this.chain; this.budgets = new MarketBudgets(now); this.userPurse = new Bucket(Math.max(USER_MIN, cfg.perMin / 2), Math.max(20, cfg.perMin), now);
    this.registry = new Registry(pins, now, log, cfg.maxMarkets); this.book = new Book({ percolator: pins.percolator, dex: pins.dex, now });
    this.batch = new Batcher({ chain, payer, live, now, log, name: "CRANK", max: 12, nothing: heldLogs }); this.work = new Batcher({ chain, payer, live, now, log, name: "SEND", max: 6 });
    this.prices = new Prices({ pins, batch: this.batch, now, gapBps: cfg.gapBps }); this.outbox = new Outbox({ chain, payer, percolator: pins.percolator, file: o.journal, now, log });
    this.liquidator = new Liquidator({ pins, chain, outbox: this.outbox, batch: this.work, budgets: this.budgets, payer, takers: this.takers, userTakers: new Set(cfg.userTakers.map((k) => k.toBase58())), userPurse: this.userPurse, live, now, log, userCap: cfg.userCap });
    this.controllers = new Controllers({ pins, batch: this.work, budgets: this.budgets, now, log });
  }

  private put(read: ReadonlyMap<string, Acct | null>, keys: Iterable<string>): void {
    const t = this.now(), P = this.o.cfg.pins;
    for (const k of keys) {
      const a = read.get(k); if (a === undefined) continue;
      if (!a) { const since = this.gone.get(k); if (since === undefined) this.gone.set(k, t); else if (t - since >= GONE_MS) { this.registry.drop(k, "its account is gone"); this.gone.delete(k); } this.markets.delete(k); continue; }
      this.gone.delete(k); if (!a.owner.equals(P.percolator) || a.data.length !== MARKET_SIZE) { this.markets.delete(k); continue; }
      try { const m = readMarket(k, a.data), had = this.markets.get(k); if (!m.dex.equals(P.dex)) { this.markets.delete(k); continue; } if (had && (this.slots.get(k) ?? 0) > a.slot) continue; /* a node that is behind */ this.markets.set(k, m); this.slots.set(k, a.slot); } catch { this.markets.delete(k); }
    }
  }
  private run1(name: string, f: () => Promise<void>): void {
    if (this.busy.has(name)) return; this.busy.add(name);
    const p: Promise<void> = f().catch((e) => { this.o.log(`WARNING ${name}: ${errText(e).slice(0, 160)}`); }).finally(() => { this.busy.delete(name); this.background.delete(p); }); this.background.add(p);
  }
  /** waits for the scans that run beside the rounds */
  async quiet(): Promise<void> { while (this.background.size) await Promise.all(this.background); }
  private async scan(program: PublicKey, filters: any[]): Promise<{ slot: number; rows: { pubkey: PublicKey; a: Acct }[] }> {
    const r: any = await this.chain.call("getProgramAccounts", (c) => (c as any).getProgramAccounts(program, { commitment: "confirmed", filters, withContext: true }), 20_000), slot = Number(r.context.slot); this.chain.see(slot);
    return { slot, rows: r.value.map((x: any) => ({ pubkey: x.pubkey, a: { data: Buffer.from(x.account.data), owner: x.account.owner, lamports: x.account.lamports, slot } })) };
  }
  private scans(): void {
    const { pins } = this.o.cfg, fill = this.chain.bucket.fill, own = this.chain.own.fill;
    if (this.registry.scanDue() && (fill >= USER_FILL / 2 || this.registry.sinceScan >= 10_000) && !this.busy.has("launches")) this.run1("launches", async () => { this.chain.theirs(1); try { const r = await this.scan(pins.launcher!, this.registry.scanFilters()); this.registry.scanResult(r.rows.map((x) => ({ pubkey: x.pubkey, data: x.a.data }))); } catch (e) { this.registry.scanResult(null); throw e; } });
    if (this.served.size && this.book.scanDue() && (own > 0 || this.book.overdue) && !this.busy.has("portfolios")) { if (this.book.forUsers) this.chain.theirs(1); this.book.scanStart(); this.run1("portfolios", async () => { try { const r = await this.scan(pins.percolator, portfolioDexFilters(pins.dex)); this.book.scanResult(r.rows.map((x) => ({ key: x.pubkey.toBase58(), a: x.a })), r.slot); } catch (e) { this.book.scanResult(null, 0); throw e; } }); }
    if (this.controllers.scanDue() && this.chain.room("risk", "records")) { this.controllers.scanStart(); this.run1("records", async () => { try { const r = await this.scan(pins.riskController!, Controllers.filters()); this.controllers.scanResult(r.rows.map((x) => ({ pubkey: x.pubkey, data: x.a.data })), this.book); } catch (e) { this.controllers.scanResult(null, this.book); throw e; } }); }
  }

  /** one round. The answer is the pause until the next one */
  async round(): Promise<number> {
    const t0 = this.now(); this.stats.rounds++;
    try { await this.step(); this.stats.lastOkMs = this.now(); this.stats.lastError = ""; } catch (e) { this.stats.failed++; this.stats.lastError = errText(e).slice(0, 200); this.o.log(`WARNING round failed: ${this.stats.lastError}`); }
    this.scans(); this.stats.roundMs = this.now() - t0;
    const [hot, open, idle] = this.o.pace ?? PACE, positions = [...this.served.keys()].some((k) => (this.markets.get(k)?.activeLegs ?? 0n) > 0n), // markets of users make the rounds faster only while there is budget to spare
      ours = this.liquidator.hot || this.prices.behind, base = ours || (this.chain.bucket.fill >= USER_FILL && (this.liquidator.hotUser || this.prices.behindUser || this.stats.lastError === "" && (this.registry.grew || this.fresh()))) ? hot : positions ? open : idle, fill = this.chain.own.fill; this.heated = !ours && base === hot;
    // over the budget everything gets slower, never silent: down to a third of the pace
    return Math.max(0, base * (fill >= 0.25 ? 1 : fill >= 0 ? 1.5 : 3) - this.stats.roundMs);
  }
  /** a launch of the last 2 minutes still waits for its accounts or its first price */
  private fresh(): boolean { const t = this.now(); return [...this.registry.launches.values()].some((l) => l.state !== "refused" && !l.official && t - l.sinceMs < 120_000 && (l.state === "wait" || this.markets.get(l.key)?.markPrice === 0n)); }

  private async step(): Promise<void> {
    const { cfg, log } = this.o, { pins } = cfg; await this.outbox.settle(); if (this.heated) this.chain.theirs(1);
    // the last SOL and the last of the request budget belong to our own markets
    const spare = this.chain.bucket.fill >= USER_FILL || this.stats.rounds % USER_EVERY === 0; let users = (spare || this.served.size <= USER_FREE) && !(this.lamports !== null && this.lamports < (this.o.critLamports ?? 1e8));
    const picked = this.registry.pick(this.markets); this.cut = picked.cut; this.served = new Map(picked.list.map((s) => [s.key, s])); const served = this.served, mine = [...served.values()].filter((s) => users || s.official), ours = (p: { legs: Parameters<typeof mkt>[0][] }) => p.legs.some((l) => served.get(mkt(l))?.official);
    const foreign = new Set<string>(); for (const r of this.book.on(new Set(served.keys()))) for (const l of r.p.legs) if (!served.has(mkt(l))) foreign.add(mkt(l));
    for (const k of this.foreignMs.keys()) if (!foreign.has(k)) { this.foreignMs.delete(k); if (!served.has(k)) this.markets.delete(k); }
    const first = new Set(this.book.on(new Set(served.keys())).filter((r) => ours(r.p)).flatMap((r) => r.p.legs.map(mkt))), others = [...foreign].filter((k) => users || first.has(k)).sort((a, b) => Number(first.has(b)) - Number(first.has(a)) || (this.foreignMs.get(a) ?? 0) - (this.foreignMs.get(b) ?? 0)).slice(0, FOREIGN);
    const keys = new Map<string, PublicKey>(), add = (l: readonly PublicKey[]) => { for (const k of l) keys.set(k.toBase58(), k); };
    add([CLOCK, this.o.payer.publicKey, ...pins.launcherCfgs]); const front = mine.filter((s) => s.official); add(front.map((s) => s.market)); add(this.prices.wants(front)); add(this.registry.wants(false)); add(this.controllers.wants(served, false)); add(this.o.cfg.takers); const need = new Set(keys.keys()); // what our own markets need stands in the first request; when another one fails, the round goes on without users' markets
    add(mine.map((s) => s.market)); add(this.prices.wants(mine)); add(this.registry.wants(users)); add(others.map(keyOf)); add(this.controllers.wants(served, users));
    const left = (100 - (keys.size % 100)) % 100; add(this.liquidator.wants({ markets: this.markets, served, book: this.book, users }, left, spare ? PFLS : left));
    if (users && keys.size > 100) this.chain.theirs(Math.ceil(keys.size / 100) - 1); const read = await this.chain.read([...keys.values()], need); if (read.size < keys.size) { users = false; log(`WARNING ${keys.size - read.size} accounts were not read: this round is only for our own markets`); } const slots = [...read.values()].filter((a) => a).map((a) => a!.slot); if (!slots.length) throw new Error("the read is empty"); const slot = Math.min(...slots);
    const pay = read.get(this.o.payer.publicKey.toBase58()); if (pay !== undefined) this.lamports = pay?.lamports ?? 0; const unix = clockUnix(read.get(CLOCK.toBase58())); if (unix !== null && unix !== this.unixSeen) { this.unixSeen = unix; this.clockMs = this.now(); }
    this.registry.use(read); const now = new Map(this.registry.pick(this.markets).list.map((s) => [s.key, s])); this.served = now; // a new market is served in the round that sees it
    const unseen = this.prices.wants([...now.values()].filter((s) => users || s.official)).filter((x) => !read.has(x.toBase58())); if (unseen.length) for (const [k, a] of await this.chain.read(unseen, new Set(this.prices.wants([...now.values()].filter((s) => s.official)).map((x) => x.toBase58())))) read.set(k, a); // its price account is new to us: no reason to wait for the next round
    this.put(read, new Set([...now.keys(), ...others])); const t = this.now(); for (const k of others) this.foreignMs.set(k, t);
    for (const [k, m] of this.markets) if (m.status === STATUS.RESOLVED && m.totalPosPnl === 0n && m.activeLegs === 0n && now.has(k)) { this.registry.drop(k, "resolved, and every gain is paid", true); now.delete(k); log(`market ${k} is resolved and empty: not served any more`); }
    for (const [k, a] of read) if (!this.markets.has(k) && this.book.rows.has(k)) this.book.put(k, a); for (const k of this.takers) this.book.put(k.toBase58(), read.get(k.toBase58()));
    this.book.watch(this.markets, now.keys(), (k) => now.get(k)?.official === true); this.controllers.use(read, this.markets); this.budgets.keep(new Set(now.keys()));

    // prices: markets with positions first; an empty one costs its own budget, and waits when ours is nearly used up - unless its price gets too old to trade at (once in 3/4 of the price's life, 12 in a transaction)
    const cranks = this.prices.plan([...now.values()], this.markets, read, unix, slot, users).filter((i) => i.group === "positions" || ((i.renew || (i.own ? this.chain.room("emptyPrice") : this.chain.room("emptyPrice", "their prices", this.chain.bucket))) && this.budgets.try(i.key)));
    const round: Round = { markets: this.markets, served: now, slot, feeds: this.prices.feeds, book: this.book, users, spare };
    const positions = async () => {
      const need = this.liquidator.missing(round); if (need.length) { const more = await this.chain.read(need); this.put(more, need.map((k) => k.toBase58()).filter((k) => this.markets.has(k) || foreign.has(k))); for (const k of need) if (!this.markets.has(k.toBase58())) this.book.put(k.toBase58(), more.get(k.toBase58())); }
      const s = this.liquidator.stats, done = () => s.cleared + s.liquidations + this.outbox.stats.landed, n = this.moved; await this.liquidator.act(round); this.moved = done(); if (this.moved > n) this.controllers.soon();
    };
    const own = cranks.filter((i) => i.own), theirs = cranks.filter((i) => !i.own), most = Math.min(this.chain.bucket.fill < USER_FILL ? 1 : 6, Math.floor(this.userPurse.level) - 4); // (some of the purse is left for their takeovers and closings)
    const done = await Promise.allSettled([own.length ? this.batch.send(own, slot, 12) : null, theirs.length && most > 0 ? this.batch.send(theirs, slot, most, this.userPurse) : null, positions(), this.risk(slot, users)]); this.outbox.forget(slot);
    for (const d of done) if (d.status === "rejected") throw d.reason;
  }
  /** ours, and apart from them those of users, from their purse and only when it is their round */
  private async risk(slot: number, users: boolean): Promise<void> {
    const items = this.controllers.plan(this.markets, slot, this.chain.room("risk"), users && this.chain.room("risk", "their controllers", this.chain.bucket), users), own = items.filter((i) => i.own), theirs = items.filter((i) => !i.own), most = Math.min(2, Math.floor(this.userPurse.level) - 4);
    await Promise.all([own.length ? this.work.send(own, slot, 4) : null, theirs.length && most > 0 ? this.work.send(theirs, slot, most, this.userPurse) : null]); this.controllers.sent(items);
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) { const ms = await this.round(); await new Promise<void>((r) => { const h = setTimeout(r, ms); signal.addEventListener("abort", () => { clearTimeout(h); r(); }, { once: true }); }); }
    await this.quiet();
  }

  /** code 0 = all well, 1 = something to look at, 2 = not doing its work */
  health(): Record<string, unknown> & { code: 0 | 1 | 2; reasons: string[] } {
    const t = this.now(), bad: string[] = [], warn: string[] = [], since = Math.round((t - (this.stats.lastOkMs || this.stats.startMs)) / 1000), names = (k: string) => this.served.get(k)?.name ?? k.slice(0, 8);
    if (since > 30) bad.push(`no round worked for ${since} s: ${this.stats.lastError}`); if (this.unixSeen !== null && t - this.clockMs > 60_000) bad.push("the cluster (or the node) has stood still for a minute");
    for (const l of this.liquidator.health()) (/^ALARM/.test(l) ? bad : warn).push(l);
    const few = (l: string[], n: number, what: string) => [...l.slice(0, n), ...(l.length > n ? [`and ${l.length - n} more ${what}`] : [])], theirs: string[] = [], open = (k: string) => (this.markets.get(k)?.activeLegs ?? 0n) > 0n, late: string[] = []; for (const [k, why] of this.prices.alarms) if (!this.served.get(k)?.official) { if (open(k)) theirs.push(`price of ${names(k)}, a user's market: ${why}`); else late.push(names(k)); } else (/limit/.test(why) && open(k) ? bad : warn).push(`price of ${names(k)}: ${why}`);
    for (const o of this.o.cfg.pins.official) { const l = this.registry.launches.get(o.market.toBase58()); if (l && l.state !== "served") (t - this.stats.startMs > 60_000 ? bad : warn).push(`market ${o.symbol} of the manifest is not served: ${l.why}`); }
    if (this.registry.stats.scanFails && this.registry.stats.scans === 0) bad.push("the launcher records were never read: launched markets are not found"); if (this.cut) warn.push(`${this.cut} market(s) are not served: more than ${this.o.cfg.maxMarkets}`);
    if (this.book.badSinceMs !== null && t - this.book.badSinceMs > 120_000) bad.push(`the portfolios could not be listed for ${Math.round((t - this.book.badSinceMs) / 1000)} s`);
    const bare = [...this.served.values()].filter((s) => s.official && open(s.key) && (this.markets.get(s.key)?.buffer ?? 1n) === 0n && this.markets.get(s.key)?.status === STATUS.ACTIVE).map((s) => s.name); if (bare.length) warn.push(`the buffer of ${bare.join("/")} is empty: the first broke trader ends the market (deposit some)`);
    const f = this.batch.failing().filter((x) => open(x.key)); for (const x of f.sort((a, b) => Number(this.served.get(b.key)?.official ?? false) - Number(this.served.get(a.key)?.official ?? false)).slice(0, 3)) warn.push(`cranks of ${names(x.key)} fail (${x.fails} times): ${x.why}`);
    if (this.lamports !== null) { const sol = (this.lamports / 1e9).toFixed(3); if (this.lamports < (this.o.critLamports ?? 1e8)) bad.push(`the keeper key has only ${sol} SOL`); else if (this.lamports < (this.o.warnLamports ?? 5e8)) warn.push(`the keeper key has ${sol} SOL left`); }
    warn.push(...few(theirs, 2, "prices of users' markets"));
    const n = (g: Batcher) => ({ ...g.stats });
    return { code: bad.length ? 2 : warn.length ? 1 : 0, reasons: [...bad, ...warn].slice(0, 12), rules: "rewrite-v1", mode: this.o.live ? "live" : "dry", uptimeSec: Math.round((t - this.stats.startMs) / 1000), slot: this.chain.slot, rounds: this.stats.rounds, roundsFailed: this.stats.failed, roundMs: this.stats.roundMs,
      markets: { served: this.served.size, cut: this.cut, waiting: this.registry.stats.waiting, refused: this.registry.stats.refused, withPositions: [...this.served.keys()].filter(open).length, idleWithoutPrice: late.length }, positions: { ...this.liquidator.stats }, takeovers: { ...this.outbox.stats, open: this.outbox.open().length },
      controllers: { ...this.controllers.stats }, cranks: n(this.batch), work: n(this.work), rpc: { perMinute: this.chain.perMinute, budget: this.o.cfg.perMin, fill: Number(this.chain.bucket.fill.toFixed(2)), calls: { ...this.chain.calls } }, lamports: this.lamports };
  }
}
