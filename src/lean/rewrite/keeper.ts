/**
 * rewrite/keeper.ts — one process, one loop, one shared read per round (design: docs/lean-keeper-rewrite.md).
 *
 *   read -> prices -> positions. Nothing that is sent is waited for: what it did shows in the accounts of the next reads
 * The FIRST request of a read holds everything that our own markets need: clock, key, their accounts and prices, our takeover portfolios, their traders by what is at stake. Only when it fails twice there is no round.
 * What users' markets need comes behind it: in the places it has left, then in other requests, and one of those that fails or is late is used when it comes. Their transactions run beside the rounds (`lane`, `run1`): no round of ours waits for them.
 * A new launch shows in the launcher cfg of the very next read, so finding markets costs nothing while there are none. Nothing here throws out of a round, and no market or portfolio is needed
 * for another one: what cannot be read or parsed is left out of this round.
 */
import type { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { Batcher } from "./batch.js";
import { Book } from "./book.js";
import { Bucket, MarketBudgets, USER_EVERY, USER_FILL, USER_FREE, USER_MIN, userLane } from "./budget.js";
import { CLOCK, Chain, clockUnix, within, type Acct } from "./chain.js";
import type { RewriteConfig } from "./config.js";
import { Controllers } from "./controller.js";
import { errText, keyOf, mkt, portfolioDexFilters, readMarket, type Mkt } from "./core.js";
import { Liquidator, type Round } from "./liquidator.js";
import { PAYS, Payouts } from "./payouts.js";
import { valueOn } from "./plan.js";
import { Prices, heldLogs } from "./prices.js";
import { Registry, type Served } from "./registry.js";
import { MARKET_SIZE, STATUS } from "./vendor/core2/index.js";
import { Watch } from "./watch.js";

export interface KeeperOptions { cfg: RewriteConfig; conn: Connection; /** tells when a price changes (websocket); null: the rounds find it */ watch?: Connection | null; payer: Keypair; live: boolean; log: (l: string) => void; now?: () => number; /** pause between rounds in ms: something urgent, positions, none */ pace?: [number, number, number]; warnLamports?: number; critLamports?: number }
/** how many rounds may have the same kind of work under way */ const LANES = 4;
const PACE: [number, number, number] = [1_000, 3_000, 5_000];
/** foreign markets (of portfolios that also trade here) and portfolios in one read at most */
const FOREIGN = 60, PFLS = 250, GONE_MS = 120_000;
/** a round waits this long for the other requests once the first is answered */
const /** a crank that was just sent shows after so long */ WAKE_MS = 600, LATE_MS = 1_500, /** a round that failed is repeated after this long at the earliest */ RETRY_MS = 500, /** with more work than a round has transactions for, rounds are longer, so that the read costs less of the budget: so many requests each, and this long at most */ CROWD_REQUESTS = 6, CROWD_MS = 4_000, /** transactions of one round at most, and never more than the budget has in a second (12 on a small one): nodes count by the second */ MOST = 200, FEW = 12, /** longest pause because of a crowded node */ CROWDED_MS = 8_000;

/** Which foreign markets are read in this round. `worth` = the largest position on our markets of anybody who holds it. Dollars times the time since it was last read: whoever has much on ours is judged on fresh
 *  prices also when somebody makes hundreds of such markets with a little of ours in each, and nobody waits for ever */
export function foreignOrder(keys: Iterable<string>, worth: ReadonlyMap<string, bigint>, readMs: ReadonlyMap<string, number>, now: number, most = FOREIGN): string[] {
  const age = (k: string) => { const t = readMs.get(k); return t === undefined ? 1e6 : Math.max(1, now - t); }, score = (k: string) => (Number(worth.get(k) ?? 0n) / 1e6) * age(k); return [...keys].map((k) => ({ k, s: score(k), a: age(k) })).sort((a, b) => b.s - a.s || b.a - a.a).slice(0, most).map((x) => x.k);
}

/** markets that are not served: how many of them have positions, whom nobody watches then, and which. A warning, not an alarm: anybody can launch markets */
export const cutText = (over: readonly { key: string }[], open: (k: string) => boolean, max: number): string => { const n = over.filter((s) => open(s.key)).length; return `${over.length} market(s) are not served, ${n} of them with positions: more than LEAN_MAX_MARKETS = ${max}. First ${over.slice(0, 3).map((s) => s.key).join(" ")}`; };
export class Keeper {
  readonly chain: Chain; readonly registry: Registry; readonly book: Book; readonly batch: Batcher; readonly work: Batcher; readonly prices: Prices; readonly liquidator: Liquidator; readonly controllers: Controllers; readonly payouts: Payouts; readonly budgets: MarketBudgets;
  /** transactions for the markets of users: their share of the budget (LEAN_USER_SHARE), so that no crowd of them can use up the rest or the SOL of the key */ readonly userPurse: Bucket;
  readonly markets = new Map<string, Mkt>();
  served = new Map<string, Served>(); /** those above LEAN_MAX_MARKETS, with real positions first */ over: Served[] = []; get cut(): number { return this.over.length; }
  readonly stats = { rounds: 0, failed: 0, /** requests for users' markets that failed */ parts: 0, lastOkMs: 0, startMs: 0, lastError: "", roundMs: 0 };
  readonly watch: Watch | null; /** cranks sent because the price itself told us */ told = 0; /** ends the pause between two rounds */ wake: (() => void) | null = null;
  lamports: number | null = null; /** this round came early only for markets of users: its read is theirs */ private heated = false;
  private readonly takers: PublicKey[];
  /** positions that we cleared, closed or took over so far */ private moved = 0; /** the price account of a new market is not known yet: the next read has it */ private unseen = false; /** answers for users' markets that came after their round */ private late = new Map<string, Acct | null>();
  private readonly now: () => number; private readonly o: KeeperOptions; private readonly gone = new Map<string, number>(); private readonly slots = new Map<string, number>(); private readonly foreignMs = new Map<string, number>(); private readonly background = new Set<Promise<void>>(); private readonly busy = new Set<string>(); private clockMs = 0; private unixSeen: bigint | null = null;

  constructor(o: KeeperOptions) {
    this.o = o; const now = (this.now = o.now ?? Date.now), { cfg, log, live } = o, payer = o.payer.publicKey, { pins } = cfg; this.takers = [...cfg.takers, ...cfg.userTakers]; this.stats.startMs = now();
    this.chain = new Chain({ conn: o.conn, payer: o.payer, now, perMin: cfg.perMin, bursts: true, feeMost: cfg.feeMost }); const chain = this.chain; const theirs = Math.max(USER_MIN, cfg.perMin * cfg.userShare), lane = userLane(theirs); this.budgets = new MarketBudgets(now, lane.market, lane.market); this.userPurse = new Bucket(theirs, Math.max(20, 2 * theirs), now);
    this.registry = new Registry(pins, now, log, cfg.maxMarkets); this.book = new Book({ percolator: pins.percolator, dex: pins.dex, now });
    this.batch = new Batcher({ chain, payer, live, now, log, name: "CRANK", max: 12, nothing: heldLogs }); this.work = new Batcher({ chain, payer, live, now, log, name: "SEND", max: 6 });
    this.prices = new Prices({ pins, batch: this.batch, now, gapBps: cfg.gapBps });
    this.liquidator = new Liquidator({ pins, chain, batch: this.work, budgets: this.budgets, payer, takers: this.takers, userTakers: new Set(cfg.userTakers.map((k) => k.toBase58())), userPurse: this.userPurse, live, now, log, userCap: cfg.userCap });
    this.controllers = new Controllers({ pins, batch: this.work, budgets: this.budgets, now, log }); this.watch = o.watch ? new Watch({ conn: o.watch, push: pins.push?.program ?? null, now, log, hit: (k, a) => { void this.priced(k, a).catch((e) => log(`WARNING a new price: ${errText(e).slice(0, 160)}`)); } }) : null; this.payouts = new Payouts({ pins, registry: this.registry, batch: this.work, budgets: this.budgets, payer, now, log });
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
  /** The same for work that comes in every round: one request without an answer holds up only what it carries, not the work of the next rounds (what is being handed over is not handed over twice, batch.ts). At most LANES at once */
  private lane(name: string, f: () => Promise<void>): void { for (let i = 0; i < LANES; i++) if (!this.busy.has(`${name}/${i}`)) return this.run1(`${name}/${i}`, f); }
  /** waits for everything that runs beside the rounds */
  async quiet(): Promise<void> { do { await Promise.all(this.background); await this.liquidator.quiet(); } while (this.background.size); }
  private async scan(program: PublicKey, filters: any[]): Promise<{ slot: number; rows: { pubkey: PublicKey; a: Acct }[] }> {
    const r: any = await this.chain.call("getProgramAccounts", (c) => (c as any).getProgramAccounts(program, { commitment: "confirmed", filters, withContext: true }), 20_000), slot = Number(r.context.slot); this.chain.see(slot); if (slot > this.chain.slot) throw new Error(`the node names bank ${slot}, the chain is at about ${this.chain.slot}`);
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
    const t0 = this.now(), usual = await this.once(t0); if (!this.failures) return usual;
    // a round whose read failed has only used what it asked: it is repeated when that is earned again, twice as long after each failure in a row, never later than usual
    return Math.min(usual, Math.max(RETRY_MS, (this.chain.asked / (this.chain.rate ?? this.o.cfg.perMin / 60)) * 1_000) * 2 ** Math.min(10, this.failures - 1));
  }
  /** rounds in a row that failed */ private failures = 0;
  private async once(t0: number): Promise<number> {
    this.stats.rounds++;
    try { await this.step(); this.failures = 0; this.stats.lastOkMs = this.now(); this.stats.lastError = ""; } catch (e) { this.failures++; this.stats.failed++; this.stats.lastError = errText(e).slice(0, 200); this.o.log(`WARNING round failed: ${this.stats.lastError}`); }
    this.scans(); this.stats.roundMs = this.now() - t0;
    const [hot, open, idle] = this.o.pace ?? PACE, positions = [...this.served.keys()].some((k) => (this.markets.get(k)?.activeLegs ?? 0n) > 0n), // markets of users make the rounds faster only while there is budget to spare
      ours = this.liquidator.hot || this.prices.behind, base = ours || (this.chain.bucket.fill >= USER_FILL && (this.liquidator.hotUser || this.prices.behindUser || this.stats.lastError === "" && (this.registry.grew || this.unseen || this.fresh()))) ? hot : positions ? open : idle, fill = this.chain.own.fill; this.heated = !ours && base === hot;
    // over the budget everything gets slower, never silent: down to a third of the pace
    const rate = this.chain.rate; if (rate !== null) return Math.max(0, Math.max(base, Math.min(CROWDED_MS, (Math.max(this.liquidator.needs, this.chain.perRound) / rate) * 1_000)) - this.stats.roundMs); // a crowded node: a round begins when there is enough for all of it, and not one that asks half of its questions in vain
    if (this.liquidator.crowd && ours) return Math.max(0, Math.max(base, Math.min(CROWD_MS, (CROWD_REQUESTS * 60_000) / this.o.cfg.perMin)) * (fill >= 0 ? 1 : 1.5) - this.stats.roundMs);
    return Math.max(0, base * (fill >= 0.25 ? 1 : fill >= 0 ? 1.5 : 3) - this.stats.roundMs);
  }
  /** a launch of the last 2 minutes still waits for its accounts or its first price */
  private fresh(): boolean { const t = this.now(); return [...this.registry.launches.values()].some((l) => l.state !== "refused" && !l.official && t - l.sinceMs < 120_000 && (l.state === "wait" || this.markets.get(l.key)?.markPrice === 0n)); }

  /** the read of one round: the accounts, and the bank of the first request */
  private async read(first: readonly PublicKey[], more: readonly PublicKey[]): Promise<{ read: Map<string, Acct | null>; slot: number }> {
    const cut = (l: readonly PublicKey[]) => Array.from({ length: Math.ceil(l.length / 100) }, (_, i) => l.slice(i * 100, (i + 1) * 100)), read = this.late; this.late = new Map(); let open = true;
    const use = (x: ReadonlyMap<string, Acct | null>, to: Map<string, Acct | null>) => { for (const [k, a] of x) { const had = to.get(k); if (!had || !a || a.slot >= had.slot) to.set(k, a); } };
    const front = Promise.all(cut(first).map((l) => this.chain.twice(l))), others = cut(more).map((l) => this.chain.part(l).then((x) => use(x.accts, open ? read : this.late), (e) => { if (this.stats.parts++ % 20 === 0) this.o.log(`WARNING a request for users' markets failed (${this.stats.parts} so far), the round goes on: ${errText(e).slice(0, 120)}`); }));
    const ours = await front; for (const x of ours) use(x.accts, read); await within(LATE_MS, Promise.all(others)).catch(() => undefined); open = false; return { read, slot: Math.min(...ours.map((x) => x.slot)) };
  }

  private async step(): Promise<void> {
    this.chain.begin();
    const { cfg, log } = this.o, { pins } = cfg; if (this.liquidator.flights.doubts) this.run1("fates", () => this.liquidator.flights.ask()); if (this.heated) this.chain.theirs(1);
    // the last SOL and the last of the request budget belong to our own markets; and while the work of an earlier round for users' markets runs, no new one starts
    const spare = this.chain.bucket.fill >= USER_FILL || this.stats.rounds % USER_EVERY === 0, users = !this.busy.has(`user prices/${LANES - 1}`) && (spare || this.served.size <= USER_FREE) && !(this.lamports !== null && this.lamports < (this.o.critLamports ?? 1e8));
    const picked = this.registry.pick(this.markets); this.over = picked.over; this.served = new Map(picked.list.map((s) => [s.key, s])); const served = this.served, ours = [...served.values()].filter((s) => s.official), theirs = users ? [...served.values()].filter((s) => !s.official) : [];
    const foreign = new Set<string>(); for (const r of this.book.on(new Set(served.keys()))) for (const l of r.p.legs) if (!served.has(mkt(l)) || (!users && !served.get(mkt(l))!.official)) foreign.add(mkt(l)); // (in a round without users' markets those of our traders are read like foreign ones: a loss there counts against their positions on ours)
    for (const k of this.foreignMs.keys()) if (!foreign.has(k)) { this.foreignMs.delete(k); if (!served.has(k)) this.markets.delete(k); }
    const mixed = new Map<string, bigint>(), official = (k: string) => served.get(k)?.official === true; if (foreign.size) for (const { p } of this.book.on(new Set(ours.map((s) => s.key)))) { const v = valueOn(p, this.markets, official) + 1n; for (const k of p.legs.map(mkt)) if (foreign.has(k) && v > (mixed.get(k) ?? 0n)) mixed.set(k, v); }
    const others = foreignOrder([...foreign].filter((k) => users || mixed.has(k)), mixed, this.foreignMs, this.now());
    // the order of the keys is the order of the requests: what our own markets need stands in the first one
    const keys = new Map<string, PublicKey>(), add = (l: readonly PublicKey[], most = Infinity) => { for (const k of l) { if (keys.size >= most) return; keys.set(k.toBase58(), k); } }, want = this.liquidator.wants({ markets: this.markets, served, book: this.book, users }, spare ? PFLS : 50);
    add([CLOCK, this.o.payer.publicKey, ...pins.launcherCfgs]); add(ours.map((s) => s.market)); add(this.prices.wants(ours)); add(this.registry.wants(false)); add(this.controllers.wants(served, false)); add(this.takers); const own = (Math.ceil(keys.size / 100) + (this.chain.own.fill > 0.25 && want.first.length > 80 ? Math.min(Math.floor(cfg.perMin / 300), Math.floor(want.first.length / 100)) : 0)) * 100; add(want.first, own); // (more than one request only with a budget for it)
    add(theirs.map((s) => s.market)); add(this.prices.wants(theirs)); if (users) add(this.registry.wants()); add(others.map(keyOf)); add(want.more); const full = Math.ceil(keys.size / 100) * 100; /* (what is not urgent costs no request of its own: with 50 markets it did, and traders there waited 15 s instead of 10) */ if (users) { add(this.controllers.wants(served), full); add(this.payouts.wants(served, this.markets), full); } add(want.rest, full);
    const list = [...keys.values()], more = list.slice(own); if (users && more.length) this.chain.theirs(Math.ceil(more.length / 100)); const { read, slot } = await this.read(list.slice(0, own), more);
    const pay = read.get(this.o.payer.publicKey.toBase58()); if (pay !== undefined) this.lamports = pay?.lamports ?? 0; const unix = clockUnix(read.get(CLOCK.toBase58())); if (unix !== null && unix !== this.unixSeen) { this.unixSeen = unix; this.clockMs = this.now(); }
    this.registry.use(read); const last = this.registry.pick(this.markets), now = new Map(last.list.map((s) => [s.key, s])); this.over = last.over; this.served = now; // a new market is served in the round that sees it, and its price account is part of the next read, which comes soon
    this.watch?.keep([...now.values()].filter((s) => !s.push && s.sources.length === 1).flatMap((s) => s.sources)); this.unseen = [...now.values()].some((s) => (users || s.official) && !served.has(s.key) && s.sources.some((x) => !read.has(x.toBase58())));
    const known = (k: string) => now.has(k) || foreign.has(k) || this.markets.has(k), take = (x: ReadonlyMap<string, Acct | null>) => { this.put(x, [...x.keys()].filter(known)); for (const [k, a] of x) if (!known(k) && (this.book.rows.has(k) || this.liquidator.mine.has(k))) this.book.put(k, a); };
    take(read); const t = this.now(); for (const k of others) if (read.has(k)) this.foreignMs.set(k, t);
    for (const [k, m] of this.markets) if (m.status === STATUS.RESOLVED && m.totalPosPnl === 0n && m.activeLegs === 0n && now.has(k)) { this.registry.drop(k, "resolved, and every gain is paid", true); now.delete(k); log(`market ${k} is resolved and empty: not served any more`); }
    this.book.watch(this.markets, now.keys(), (k) => now.get(k)?.official === true); this.controllers.use(read, this.markets); this.budgets.keep(new Set(now.keys()));

    // prices: markets with positions first; an empty one costs its own budget, and waits when ours is nearly used up - unless its price gets too old to trade at (once in 3/4 of the price's life, 12 in a transaction)
    this.prices.scarce = this.liquidator.crowd || this.chain.bucket.fill < USER_FILL; const cranks = this.prices.plan([...now.values()], this.markets, read, unix, slot, users).filter((i) => i.group === "positions" || ((i.renew || (i.own ? this.chain.room("emptyPrice") : this.chain.room("emptyPrice", "their prices", this.chain.bucket))) && this.budgets.try(i.key)));
    const mine = cranks.filter((i) => i.own), rest = cranks.filter((i) => !i.own), done = () => { const s = this.liquidator.stats, n = s.cleared + this.liquidator.flights.stats.landed; if (n > this.moved) this.controllers.soon(); this.moved = n; };
    if (mine.length) this.lane("prices", async () => { await this.batch.send(mine, slot, 12); });
    const round: Round = { markets: this.markets, served: now, slot, feeds: this.prices.feeds, book: this.book, users, ...this.most(Math.min(12, this.batch.count(mine)), users ? Math.min(6, this.batch.count(rest)) : 0), slots: this.roundSlots(slot) }; this.liquidator.act(round); done(); this.run1("risk", () => this.risk(slot, true));
    if (users) {
      const most = Math.min(this.chain.bucket.fill < USER_FILL ? 1 : 6, Math.floor(this.userPurse.level) - 4); // (some of the purse is left for their takeovers and closings)
      if (rest.length && most > 0) this.lane("user prices", async () => { await this.batch.send(rest, slot, most, this.userPurse); }); this.run1("user risk", () => this.risk(slot, false)); this.run1("user pay", () => this.pay(slot, read));
    }
  }
  /** Transactions that this round may use for people: what the budget has earned since the last round, less what the round has asked and the prices need, and an eighth of what is saved up (or less a twentieth of what is
   *  overdrawn). Once the node has refused something as too much, never more than it has in store (`pace`). Never less than one. `most` counts everything that was asked; `own` leaves out what users' markets cost, so that they cannot use up what our own traders need in time */
  private most(prices: number, /** for prices of users' markets */ theirs: number): { most: number; own: number } {
    const t = this.now(), dt = Math.min(10_000, t - this.actMs), { own, bucket } = this.chain; this.actMs = t; const { store } = this.chain, room = store === null || this.chain.left < Infinity /* (what it answers is measured then) */ ? Math.max(FEW, Math.floor(bucket.perMin / 60) - this.chain.asked - prices - theirs)
      : Math.floor(store - Math.max(0, this.chain.asked - (bucket.perMin * dt) / 60_000)) - prices - theirs; // (less what the next round reads and has not earned by then: a node that is empty refuses the read, and who landed is seen late)
    const cut = (n: number) => Math.max(1, Math.min(MOST, room, Math.floor(n))); if (this.chain.left < Infinity) { const n = cut(this.chain.left - prices); return { most: n, own: n }; }
    const of = (b: Bucket) => cut((b.perMin * dt) / 60_000 - this.chain.asked - prices + b.level / (b.level > 0 ? 8 : 20)); return { most: Math.max(1, of(bucket) - theirs), own: of(own) };
  }
  private actMs = -Infinity; private actSlot = 0; private meanSlots = 5;
  /** slots from one round to the next, as a running mean */
  private roundSlots(slot: number): number { if (this.actSlot && slot > this.actSlot) this.meanSlots += (Math.min(50, slot - this.actSlot) - this.meanSlots) * 0.3; this.actSlot = slot; return this.meanSlots; }
  /** A price account changed (`watch`): its markets are cranked now, by the same rules, budgets and records as in a round, and the round that looks at their traders comes as soon as the new mark shows */
  async priced(key: string, a: Acct): Promise<void> {
    const list = [...this.served.values()].filter((s) => s.sources[0].toBase58() === key && s.sources.length === 1); if (!list.length || this.unixSeen === null) return; const slot = Math.max(this.chain.slot, a.slot), unix = this.unixSeen + BigInt(Math.floor((this.now() - this.clockMs) / 1000));
    const poor = this.lamports !== null && this.lamports < (this.o.critLamports ?? 1e8), items = this.prices.plan(list, this.markets, new Map([[key, a]]), unix, slot, !poor, false).filter((i) => i.group === "positions" || (this.chain.bucket.fill >= USER_FILL && this.budgets.try(i.key))), mine = items.filter((i) => i.own), rest = items.filter((i) => !i.own), most = Math.min(6, Math.floor(this.userPurse.level) - 4);
    const sent = (await Promise.all([mine.length ? this.batch.send(mine, slot, 12) : 0, rest.length && most > 0 ? this.batch.send(rest, slot, most, this.userPurse) : 0])).reduce((x, y) => x + y, 0); this.told += sent;
    if (sent && this.chain.bucket.fill >= USER_FILL && items.some((i) => i.group === "positions")) setTimeout(() => this.wake?.(), WAKE_MS).unref?.();
  }
  /** the controllers of our own markets, or those of users: from their purse and only when it is their round */
  private async risk(slot: number, own: boolean): Promise<void> {
    const most = own ? 4 : Math.min(2, Math.floor(this.userPurse.level) - 4); if (most <= 0) return;
    const items = this.controllers.plan(this.markets, slot, own ? this.chain.room("risk") : this.chain.room("risk", "their controllers", this.chain.bucket), own); if (!items.length) return;
    await this.work.send(items, slot, most, own ? undefined : this.userPurse); this.controllers.sent(items);
  }

  /** the fees of launched markets */
  private async pay(slot: number, read: ReadonlyMap<string, Acct | null>): Promise<void> {
    const most = Math.min(PAYS, Math.floor(this.userPurse.level) - 4); if (most <= 0 || !this.payouts.due || !this.chain.room("cleanup", "their fees", this.chain.bucket)) return;
    const items = this.payouts.plan(this.markets, read, slot); if (!items.length) return; await this.work.send(items, slot, most, this.userPurse); this.payouts.sent(items, this.markets);
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) { const ms = await this.round(); await new Promise<void>((r) => { const end = () => { clearTimeout(h); signal.removeEventListener("abort", end); this.wake = null; r(); }, h = setTimeout(end, ms); this.wake = end; signal.addEventListener("abort", end, { once: true }); }); }
    await this.quiet();
  }

  /** code 0 = all well, 1 = something to look at, 2 = not doing its work */
  health(): Record<string, unknown> & { code: 0 | 1 | 2; reasons: string[] } {
    const t = this.now(), bad: string[] = [], warn: string[] = [], since = Math.round((t - (this.stats.lastOkMs || this.stats.startMs)) / 1000), names = (k: string) => this.served.get(k)?.name ?? k.slice(0, 8);
    if (since > 30) bad.push(`no round worked for ${since} s: ${this.stats.lastError}`); if (this.unixSeen !== null && t - this.clockMs > 60_000) bad.push("the cluster (or the node) has stood still for a minute");
    for (const l of this.liquidator.health()) (/^ALARM/.test(l) ? bad : warn).push(l);
    const few = (l: string[], n: number, what: string) => [...l.slice(0, n), ...(l.length > n ? [`and ${l.length - n} more ${what}`] : [])], theirs: string[] = [], open = (k: string) => (this.markets.get(k)?.activeLegs ?? 0n) > 0n, late: string[] = []; for (const [k, why] of this.prices.alarms) if (!this.served.get(k)?.official) { if (open(k)) theirs.push(`price of ${names(k)}, a user's market: ${why}`); else late.push(names(k)); } else (/limit/.test(why) && open(k) ? bad : warn).push(`price of ${names(k)}: ${why}`);
    for (const o of this.o.cfg.pins.official) { const l = this.registry.launches.get(o.market.toBase58()); if (l && l.state !== "served") (t - this.stats.startMs > 60_000 ? bad : warn).push(`market ${o.symbol} of the manifest is not served: ${l.why}`); }
    if (this.registry.stats.scanFails && this.registry.stats.scans === 0) bad.push("the launcher records were never read: launched markets are not found"); if (this.cut) warn.push(cutText(this.over, open, this.o.cfg.maxMarkets));
    if (this.book.badSinceMs !== null && t - this.book.badSinceMs > 120_000) bad.push(`the portfolios could not be listed for ${Math.round((t - this.book.badSinceMs) / 1000)} s`);
    if (this.book.gaps.length) warn.push(`the lists of portfolios do not name everybody: positions on ${this.book.gaps.slice(0, 3).map(names).join("/")} belong to somebody we do not know`);
    const bare = [...this.served.values()].filter((s) => s.official && open(s.key) && (this.markets.get(s.key)?.buffer ?? 1n) === 0n && this.markets.get(s.key)?.status === STATUS.ACTIVE).map((s) => s.name); if (bare.length) warn.push(`the buffer of ${bare.join("/")} is empty: the first broke trader ends the market (deposit some)`);
    const raised = this.chain.fees.raised(); if (raised.length) warn.push(`transactions get lost: ${raised.length} market(s) with a higher priority fee, first ${names(raised[0].market)} ${raised[0].fee} of at most ${this.chain.fees.most} (${raised[0].lost} lost)`);
    const f = this.batch.failing().filter((x) => open(x.key)); for (const x of f.sort((a, b) => Number(this.served.get(b.key)?.official ?? false) - Number(this.served.get(a.key)?.official ?? false)).slice(0, 3)) warn.push(`cranks of ${names(x.key)} fail (${x.fails} times): ${x.why}`);
    if (this.lamports !== null) { const sol = (this.lamports / 1e9).toFixed(3); if (this.lamports < (this.o.critLamports ?? 1e8)) bad.push(`the keeper key has only ${sol} SOL`); else if (this.lamports < (this.o.warnLamports ?? 5e8)) warn.push(`the keeper key has ${sol} SOL left`); }
    warn.push(...few(theirs, 2, "prices of users' markets"));
    const n = (g: Batcher) => ({ ...g.stats });
    return { code: bad.length ? 2 : warn.length ? 1 : 0, reasons: [...bad, ...warn].slice(0, 12), rules: "rewrite-v1", mode: this.o.live ? "live" : "dry", uptimeSec: Math.round((t - this.stats.startMs) / 1000), slot: this.chain.slot, rounds: this.stats.rounds, roundsFailed: this.stats.failed, roundMs: this.stats.roundMs,
      markets: { served: this.served.size, cut: this.cut, waiting: this.registry.stats.waiting, refused: this.registry.stats.refused, withPositions: [...this.served.keys()].filter(open).length, idleWithoutPrice: late.length }, positions: { ...this.liquidator.stats }, takeovers: { ...this.liquidator.flights.stats, open: this.liquidator.flights.list.length },
      controllers: { ...this.controllers.stats }, payouts: { ...this.payouts.stats }, prices: { watched: this.watch !== null, cranksAtOnce: this.told, ...this.watch?.stats }, cranks: n(this.batch), work: n(this.work), rpc: { perMinute: this.chain.perMinute, crowded: this.chain.rate === null ? null : Number((this.chain.rate * 60).toFixed(0)), budget: this.o.cfg.perMin, fill: Number(this.chain.bucket.fill.toFixed(2)), calls: { ...this.chain.calls } }, lamports: this.lamports };
  }
}
