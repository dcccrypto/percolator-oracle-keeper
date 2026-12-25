/**
 * rewrite/launch.ts — the keeper of the public launch (LEAN_KEEPER=launch). One loop: read, move the prices, close, tidy up.
 *
 * There every position sits in a seat of its own with ONE market, against the pool of that market, and a side is worth at most a fifth of the pool. So nobody has to take a position over: no portfolio of
 * ours, no money, no journal, and nothing that a refusal could move back in a queue. Whoever is broke is closed by Core Op 12, 24 in one transaction, and anybody may send it.
 *
 *   order    by what the buffer would pay if the price went on by 10 %, from one read to the next. Nobody but the trader can change his, and only with money of his own
 *   checked  whoever is closed was read less than FRESH_MS before; one that is refused all the same leaves the transaction and the others are sent again at once. One that lands without effect (somebody
 *            healed one of the 24 in between) is sent again in halves
 *   budget   half for prices, the rest for closings; what can wait is only done when the bucket is full enough
 *   markets  all that our launcher made, found from the chain (registry.ts). A part of a read that fails leaves its accounts out of this round, no more
 * Positions between two users (nobody can open them in the app) are closed like the others when they are broke; keeper.ts, which also takes over, is the keeper for those. Reasons and numbers: docs/lean-keeper-launch.md.
 */
import type { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { Batcher, type Item } from "./batch.js";
import { Book, type Row } from "./book.js";
import { MarketBudgets } from "./budget.js";
import { CLOCK, Chain, clockUnix, within, type Acct } from "./chain.js";
import type { RewriteConfig } from "./config.js";
import { Controllers } from "./controller.js";
import { errText, isOpen, keyOf, mkt, portfolioDexFilters, readMarket, type Mkt, type Pfl } from "./core.js";
import { foreignOrder } from "./keeper.js";
import { Payouts } from "./payouts.js";
import { atStake, check, deadLegs, shortOf, valueOn, youngAt, type Check } from "./plan.js";
import { Prices, heldLogs } from "./prices.js";
import { Registry, type Served } from "./registry.js";
import { MARKET_SIZE, STATUS, claimResolved, clearDeadLeg, liquidatePortfolio, marketsOf, refreshPortfolio, resolveMarket, simulateLiquidate, startWindDown, unsettledPnl } from "./vendor/core2/index.js";
import { Watch } from "./watch.js";

export interface LaunchOptions { cfg: RewriteConfig; conn: Connection; /** tells when a price changes (websocket); null: the rounds find it */ watch?: Connection | null; payer: Keypair; live: boolean; log: (l: string) => void; now?: () => number; /** pause between rounds in ms: something urgent, positions, none */ pace?: [number, number, number]; warnLamports?: number; critLamports?: number }
/** as many Op 12 with one market each as a transaction has room for (1,206 of 1,232 bytes, 65,000 units) */
export const CLOSINGS = 24;
const PACE: [number, number, number] = [1_000, 3_000, 5_000], /** a closing is sent again when no effect shows after so many slots */ AGAIN_SLOTS = 10, /** transactions with closings in one round at most */ MOST = 40;
const /** nobody is closed on what was read longer ago */ FRESH_MS = 2_500, /** the other parts of a read are waited for this long once the first is there */ LATE_MS = 1_500, WAKE_MS = 600, GONE_MS = 120_000, FOREIGN = 60, REFRESH_MS = 60_000, TIDY = 24, DOLLAR = 1_000_000n;
const usd = (x: bigint): string => `$${(Number(x) / 1e6).toFixed(2)}`, short = (k: string): string => `${k.slice(0, 6)}…`, big = (x: bigint): number => (x > 0n ? 1 : x < 0n ? -1 : 0);

export class LaunchKeeper {
  readonly chain: Chain; readonly registry: Registry; readonly book: Book; readonly cranks: Batcher; readonly closer: Batcher; readonly work: Batcher; readonly prices: Prices; readonly controllers: Controllers; readonly payouts: Payouts; readonly budgets: MarketBudgets; readonly watch: Watch | null;
  readonly markets = new Map<string, Mkt>(); served = new Map<string, Served>(); cut = 0; lamports: number | null = null;
  readonly stats = { rounds: 0, failed: 0, parts: 0, lastOkMs: 0, startMs: 0, lastError: "", roundMs: 0, portfolios: 0, broke: 0, closed: 0, cleared: 0, claimed: 0, resolved: 0, refreshed: 0, told: 0 };
  /** ends the pause between two rounds */ wake: (() => void) | null = null;
  /** who is broke, since when, and why he still is */ readonly waits = new Map<string, { sinceMs: number; why: string }>();
  /** portfolios with a transaction of ours whose effect no read shows yet, and who sent it */ private readonly sent = new Map<string, Batcher>();
  private readonly now: () => number; private readonly slots = new Map<string, number>(); private readonly gone = new Map<string, number>(); private readonly foreignMs = new Map<string, number>(); private readonly refreshMs = new Map<string, number>(); private readonly said = new Map<string, number>(); private readonly alarms = new Map<string, string>(); private readonly busy = new Map<string, Promise<void>>();
  private late = new Map<string, Acct | null>(); private hot = false; private fresh = false; private unix: bigint | null = null; private clockMs = 0;

  constructor(private readonly o: LaunchOptions) {
    const now = (this.now = o.now ?? Date.now), { cfg, log, live } = o, { pins } = cfg, payer = o.payer.publicKey; this.stats.startMs = now();
    const chain = (this.chain = new Chain({ conn: o.conn, payer: o.payer, now, perMin: cfg.perMin })), b = { chain, payer, live, now, log }; this.budgets = new MarketBudgets(now);
    this.registry = new Registry(pins, now, log, cfg.maxMarkets); this.book = new Book({ percolator: pins.percolator, dex: pins.dex, now });
    this.cranks = new Batcher({ ...b, name: "CRANK", max: 12, nothing: heldLogs }); this.closer = new Batcher({ ...b, name: "CLOSE", max: CLOSINGS }); this.work = new Batcher({ ...b, name: "SEND", max: 12 });
    this.prices = new Prices({ pins, batch: this.cranks, now, gapBps: cfg.gapBps }); this.controllers = new Controllers({ pins, batch: this.work, budgets: this.budgets, now, log }); this.payouts = new Payouts({ pins, registry: this.registry, batch: this.work, budgets: this.budgets, payer, now, log });
    this.watch = o.watch ? new Watch({ conn: o.watch, push: pins.push?.program ?? null, now, log, hit: (k, a) => { void this.priced(k, a).catch((e) => log(`WARNING a new price: ${errText(e).slice(0, 160)}`)); } }) : null;
  }

  // ---- the read
  private put(read: ReadonlyMap<string, Acct | null>): void {
    const t = this.now(), { pins } = this.o.cfg;
    for (const [k, a] of read) {
      if (!this.served.has(k) && !this.foreignMs.has(k)) { if (this.book.rows.has(k)) this.book.put(k, a); continue; }
      if (!a) { const since = this.gone.get(k); if (since === undefined) this.gone.set(k, t); else if (t - since >= GONE_MS) { this.registry.drop(k, "its account is gone"); this.gone.delete(k); } this.markets.delete(k); continue; }
      this.gone.delete(k); if ((this.slots.get(k) ?? 0) > a.slot) continue; // a node that is behind
      try { const m = a.owner.equals(pins.percolator) && a.data.length === MARKET_SIZE ? readMarket(k, a.data) : null; if (!m || !m.dex.equals(pins.dex)) { this.markets.delete(k); continue; } this.markets.set(k, m); this.slots.set(k, a.slot); } catch { this.markets.delete(k); }
    }
  }
  /** all parts of a round's read at once. The first one (clock, key, the largest markets) is asked for twice; any other that fails or is late is used in the next round */
  private async read(keys: readonly PublicKey[]): Promise<Map<string, Acct | null>> {
    const parts = Array.from({ length: Math.ceil(keys.length / 100) }, (_, i) => keys.slice(i * 100, (i + 1) * 100)), read = this.late; this.late = new Map(); let open = true;
    const use = (x: ReadonlyMap<string, Acct | null>) => { const to = open ? read : this.late; for (const [k, a] of x) { const had = to.get(k); if (!had || !a || a.slot >= had.slot) to.set(k, a); } };
    const others = parts.slice(1).map((l) => this.chain.part(l).then((x) => use(x.accts), (e) => { if (this.stats.parts++ % 20 === 0) this.o.log(`WARNING a part of the read failed (${this.stats.parts} so far), the round goes on: ${errText(e).slice(0, 120)}`); }));
    use((await this.chain.twice(parts[0])).accts); await within(LATE_MS, Promise.all(others)).catch(() => undefined); open = false; return read;
  }
  private keep(name: string, f: () => Promise<void>): void { if (this.busy.has(name)) return; this.busy.set(name, f().catch((e) => { this.o.log(`WARNING ${name}: ${errText(e).slice(0, 160)}`); }).finally(() => { this.busy.delete(name); })); }
  /** waits for the scans that run beside the rounds */
  async quiet(): Promise<void> { while (this.busy.size) await Promise.all(this.busy.values()); }
  private async scan(program: PublicKey, filters: any[]): Promise<{ slot: number; rows: { pubkey: PublicKey; data: Buffer; a: Acct }[] }> {
    const r: any = await this.chain.call("getProgramAccounts", (c) => (c as any).getProgramAccounts(program, { commitment: "confirmed", filters, withContext: true }), 20_000), slot = Number(r.context.slot); this.chain.see(slot);
    return { slot, rows: r.value.map((x: any) => { const data = Buffer.from(x.account.data); return { pubkey: x.pubkey, data, a: { data, owner: x.account.owner, lamports: x.account.lamports, slot } }; }) };
  }
  /** launches, seats and the pools' records of them */
  private scans(): void {
    const { pins } = this.o.cfg;
    if (this.registry.scanDue()) this.keep("launches", async () => { try { this.registry.scanResult((await this.scan(pins.launcher!, this.registry.scanFilters())).rows); } catch (e) { this.registry.scanResult(null); throw e; } });
    if (this.served.size && this.book.scanDue() && !this.busy.has("seats")) { this.book.scanStart(); this.keep("seats", async () => { try { const r = await this.scan(pins.percolator, portfolioDexFilters(pins.dex)); this.book.scanResult(r.rows.map((x) => ({ key: x.pubkey.toBase58(), a: x.a })), r.slot); } catch (e) { this.book.scanResult(null, 0); throw e; } }); }
    if (this.controllers.scanDue() && this.chain.room("risk", "records") && !this.busy.has("records")) { this.controllers.scanStart(); this.keep("records", async () => { try { this.controllers.scanResult((await this.scan(pins.riskController!, Controllers.filters())).rows, this.book); } catch (e) { this.controllers.scanResult(null, this.book); throw e; } }); }
  }

  // ---- one round
  /** the answer is the pause until the next one */
  async round(): Promise<number> {
    const t0 = this.now(), [hot, open, idle] = this.o.pace ?? PACE; this.stats.rounds++;
    try { await this.step(); this.stats.lastOkMs = this.now(); this.stats.lastError = ""; } catch (e) { this.stats.failed++; this.stats.lastError = errText(e).slice(0, 200); this.o.log(`WARNING round failed: ${this.stats.lastError}`); }
    this.scans(); this.stats.roundMs = this.now() - t0; const fill = this.chain.bucket.fill, rate = this.chain.rate, positions = [...this.served.keys()].some((k) => (this.markets.get(k)?.activeLegs ?? 0n) > 0n);
    const base = this.hot || this.prices.behind || (this.stats.lastError === "" && (this.registry.grew || this.fresh)) ? hot : positions ? open : idle;
    // over the budget everything gets slower, never silent; a crowded node gets the time to answer all that a round asks
    return Math.max(0, (rate !== null ? Math.max(base, Math.min(8_000, (this.chain.perRound / rate) * 1_000)) : base * (fill >= 0.25 ? 1 : fill >= 0 ? 1.5 : 3)) - this.stats.roundMs);
  }
  /** transactions that this round may still send */
  private get places(): number { return this.chain.rate === null ? Math.floor(this.chain.bucket.level) : this.chain.left; }

  /** what our launcher made; every market counts as one of ours */
  private pick(): Map<string, Served> { const x = this.registry.pick(this.markets); this.cut = x.cut; return new Map(x.list.map((s) => [s.key, { ...s, official: true }])); }
  private async step(): Promise<void> {
    this.chain.begin(); this.served = this.pick(); const { pins } = this.o.cfg, before = this.served, seats = this.book.on(new Set(before.keys()));
    // markets outside of our launcher in which somebody with a position here also trades: a loss there counts
    const worth = new Map<string, bigint>(); for (const { p } of seats) for (const l of p.legs) if (!before.has(mkt(l))) { const v = valueOn(p, this.markets, (k) => before.has(k)); if (v >= (worth.get(mkt(l)) ?? 0n)) worth.set(mkt(l), v); }
    for (const k of this.foreignMs.keys()) if (!worth.has(k)) { this.foreignMs.delete(k); if (!before.has(k)) this.markets.delete(k); } for (const k of worth.keys()) if (!this.foreignMs.has(k)) this.foreignMs.set(k, 0); const foreign = foreignOrder(worth.keys(), worth, this.foreignMs, this.now());
    const keys = new Map<string, PublicKey>(), add = (l: readonly PublicKey[]) => { for (const k of l) keys.set(k.toBase58(), k); };
    add([CLOCK, this.o.payer.publicKey, ...pins.launcherCfgs]); for (const s of before.values()) add([s.market, ...s.sources]); add(this.registry.wants()); add(foreign.map(keyOf)); add(this.controllers.wants(before)); add(this.payouts.wants(before, this.markets));
    const list = this.wants(seats); add(list.must.map(keyOf)); for (const k of list.rest) { if (keys.size % 100 === 0) break; add([keyOf(k)]); } // (the places that are left in the last request)
    const read = await this.read([...keys.values()]), slot = this.chain.slot, t = this.now(), pay = read.get(this.o.payer.publicKey.toBase58()), unix = clockUnix(read.get(CLOCK.toBase58()));
    if (pay !== undefined) this.lamports = pay?.lamports ?? 0; if (unix !== null && unix !== this.unix) { this.unix = unix; this.clockMs = t; }
    this.registry.use(read); this.served = this.pick(); for (const k of foreign) if (read.has(k)) this.foreignMs.set(k, t); this.put(read); const served = this.served;
    for (const [k, m] of this.markets) if (served.has(k) && m.status === STATUS.RESOLVED && m.totalPosPnl === 0n && m.activeLegs === 0n) { this.registry.drop(k, "resolved, and every gain is paid", true); served.delete(k); this.o.log(`market ${k} is resolved and empty: not served any more`); }
    this.watch?.keep([...served.values()].filter((s) => !s.push && s.sources.length === 1).flatMap((s) => s.sources)); this.book.watch(this.markets, served.keys()); this.controllers.use(read, this.markets); this.budgets.keep(new Set(served.keys()));
    /** a market that was just launched has no price yet */ this.fresh = [...this.registry.launches.values()].some((l) => l.state !== "refused" && t - l.sinceMs < 120_000 && (l.state === "wait" || this.markets.get(l.key)?.markPrice === 0n));

    const poor = this.lamports !== null && this.lamports < (this.o.critLamports ?? 1e8), cranks = this.move(this.prices.plan([...served.values()], this.markets, read, unix, slot), poor);
    const done = await Promise.allSettled([cranks.length ? this.cranks.send(cranks, slot, Math.max(2, Math.min(17, this.places >> 1))) : null, this.close(slot).then(async () => { if (!poor) { await this.tidy(slot); await this.pools(slot, read); } })]);
    for (const d of done) if (d.status === "rejected") throw d.reason;
  }
  /** markets with positions, the largest first; an empty one has a budget of its own, and waits when ours is nearly used up unless its price gets too old to trade at */
  private move(items: readonly Item[], poor: boolean): Item[] {
    const oi = (i: Item) => { const m = this.markets.get(i.key)!; return (m.oiLong + m.oiShort) * m.markPrice; }, held = items.filter((i) => i.group === "positions").sort((a, b) => big(oi(b) - oi(a)));
    return [...held, ...(poor ? [] : items.filter((i) => i.group !== "positions" && (i.renew || this.chain.room("emptyPrice")) && this.budgets.try(i.key)))];
  }
  /** A price account changed (`watch`): its markets are moved now, and the round that looks at their traders comes as soon as the new mark shows */
  async priced(key: string, a: Acct): Promise<void> {
    const list = [...this.served.values()].filter((s) => s.sources.length === 1 && s.sources[0].toBase58() === key); if (!list.length || this.unix === null) return; const slot = Math.max(this.chain.slot, a.slot);
    const items = this.move(this.prices.plan(list, this.markets, new Map([[key, a]]), this.unix + BigInt(Math.floor((this.now() - this.clockMs) / 1000)), slot, true, false), true); if (!items.length) return;
    const n = await this.cranks.send(items, slot, 4); this.stats.told += n; if (n) setTimeout(() => this.wake?.(), WAKE_MS).unref?.();
  }

  // ---- closings
  /** seats to read again: those with a transaction on its way, those who are broke or near it (the largest first, no more than two requests), and who was read longest ago */
  private wants(seats: readonly Row[]): { must: string[]; rest: string[] } {
    const near = seats.filter((r) => !this.sent.has(r.p.key) && Book.near(r.p, this.markets)).map((r) => ({ r, stake: this.stake(r.p) })).sort((a, b) => big(b.stake - a.stake)), must = [...this.sent.keys(), ...near.map((x) => x.r.p.key)].slice(0, this.places >= 60 ? 200 : 90), has = new Set(must);
    return { must, rest: seats.filter((r) => !has.has(r.p.key)).sort((a, b) => a.readMs - b.readMs).slice(0, 100).map((r) => r.p.key) };
  }
  /** what the buffers would pay if the price went on by 10 %; between two with nothing, their size */
  private stake(p: Pfl): bigint { const on = (k: string) => this.served.has(k); return atStake(p, this.markets, on) * 1_000_000n + valueOn(p, this.markets, on); }
  private broke(slot: bigint, rows: Iterable<Row>): { c: Check; stake: bigint }[] {
    const out: { c: Check; stake: bigint }[] = []; for (const { p } of rows) if (Book.near(p, this.markets)) { const c = check(p, this.markets, slot); if (c.state === "broke") out.push({ c, stake: this.stake(p) }); } return out.sort((a, b) => big(b.stake - a.stake));
  }
  private async close(slot: number): Promise<void> {
    const on = new Set(this.served.keys()), at = BigInt(slot) + 1n; for (const [k, b] of this.sent) { const r = this.book.rows.get(k), s = b.sentAt(k); if (s === null) this.sent.delete(k); else if (!r || (b === this.closer && r.slot > s && check(r.p, this.markets, at).state !== "broke")) { b.landed(k); this.sent.delete(k); if (b === this.closer) this.stats.closed++; } }
    const rows = this.book.on(on); let all = this.broke(at, rows); this.stats.portfolios = rows.length; const most = Math.max(2, Math.min(MOST, this.places - 1)), ready = (x: { c: Check }) => this.closer.ready(x.c.p.key, slot);
    const old = all.filter(ready).slice(0, most * CLOSINGS).filter((x) => this.now() - this.book.rows.get(x.c.p.key)!.readMs > FRESH_MS).map((x) => x.c.p.key);
    if (old.length) { await Promise.all(Array.from({ length: Math.ceil(old.length / 100) }, (_, i) => this.chain.part(old.slice(i * 100, (i + 1) * 100).map(keyOf)).then((x) => this.put(x.accts), () => undefined))); all = this.broke(at, this.book.on(on)); } // (an answer that fails: the program judges them)
    this.stats.broke = all.length; this.hot = all.length > 0 || rows.some((r) => Book.near(r.p, this.markets)); const t = this.now(), now = new Set(all.map((x) => x.c.p.key)), items: Item[] = []; for (const k of this.waits.keys()) if (!now.has(k)) this.waits.delete(k);
    for (const x of all) {
      const k = x.c.p.key, w = this.waits.get(k) ?? { sinceMs: t, why: "queued" }; this.waits.set(k, w); if (!ready(x)) { if (w.why === "queued") w.why = this.closer.sentAt(k) !== null ? "sent" : "refused"; continue; }
      const ixs = this.closing(x.c, at); if (typeof ixs === "string") { if (w.why !== ixs) this.say(`wait:${k}`, `BROKE ${k} owes ${usd(x.c.loss)}: ${ixs}`); w.why = ixs; continue; } w.why = "queued";
      items.push({ key: k, who: k, rush: AGAIN_SLOTS, packs: true, must: true, own: true, group: "close", ixs, text: `${short(k)} ${x.c.risk.map((l) => `${this.served.get(l.market)?.name ?? short(l.market)} ${l.leg.sideName} ${usd(l.notional)}`).join("+")}` });
    }
    if (items.length) { await this.closer.send(items.slice(0, most * CLOSINGS), slot, most); for (const i of items) if (this.closer.sentAt(i.key) !== null) this.sent.set(i.key, this.closer); }
  }
  /** Op 12, or why it can not be sent. In the way can be the old price of a market that is not of our launcher: that market is wound down (anybody may) */
  private closing(c: Check, slot: bigint): Item["ixs"] | string {
    const { pins } = this.o.cfg, mk = new Map<string, Mkt>(this.markets), first: Item["ixs"] = [], paused = c.risk.find((l) => this.served.get(l.market)?.halted); if (paused) return `the guardian paused ${this.served.get(paused.market)!.name}`;
    for (;;) {
      const x = simulateLiquidate(c.p, mk, slot); if (x.ok) { for (const [k, m] of x.markets) if (m.status !== STATUS.ACTIVE && mk.get(k)?.status === STATUS.ACTIVE && this.served.has(k)) this.say(`end:${k}`, `ALARM the buffer of ${this.served.get(k)!.name} does not cover the debt of ${c.p.key}: the program ends this market`); return [...first, liquidatePortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(c.p.key), markets: marketsOf(c.p).map((m) => m.market) })]; }
      const old = x.code === 106 ? c.risk.find((l) => { const m = mk.get(l.market)!; return m.status === STATUS.ACTIVE && !youngAt(m, slot) && !this.registry.launches.has(l.market) && slot > m.lastOracleSlot + m.maxStaleness; }) : undefined; if (!old) return x.code === 106 ? "a price of his is too old: he is closed when it comes" : `the program would refuse: ${x.reason}`;
      mk.set(old.market, { ...mk.get(old.market)!, status: STATUS.WINDDOWN, statusName: "WindDown" }); first.push(startWindDown(pins.percolator, { market: keyOf(old.market) }));
    }
  }

  // ---- what can wait
  /** dead places, gains of ended markets, the end of an empty one, and losses that somebody's gain waits for */
  private async tidy(slot: number): Promise<void> {
    const { percolator, dex } = this.o.cfg.pins, at = BigInt(slot) + 1n, out: Item[] = [], due = new Set<string>(), room = this.chain.room("cleanup"), name = (k: string) => this.served.get(k)?.name ?? short(k), ready = (k: string) => this.work.ready(k, slot) && !this.sent.has(k);
    const ended = new Set<string>(), lost = new Set<string>(), poor = new Set<string>(); // markets that wind down or are resolved; with a side that is worth no contract any more (nobody can open there until it is cleared: not left to the budget); that can not pay their gains
    const gains = new Map<string, bigint>(), rows = this.book.on(new Set(this.served.keys())); for (const { p } of rows) for (const l of p.legs) { const m = this.markets.get(mkt(l)), u = m ? unsettledPnl(m, l) : 0n; if (u > 0n) gains.set(mkt(l), (gains.get(mkt(l)) ?? 0n) + u); }
    for (const k of this.served.keys()) { const m = this.markets.get(k); if (!m) continue; if (m.status !== STATUS.ACTIVE) ended.add(k); else { if ((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n)) lost.add(k); if (shortOf({ ...m, totalPosPnl: m.totalPosPnl + (gains.get(k) ?? 0n) }) > 0n) poor.add(k); } }
    const push = (k: string, ixs: Item["ixs"], text: string) => { due.add(k); if (ready(k) && out.length < TIDY) out.push({ key: k, who: k, ixs, group: "tidy", own: true, text }); }, refresh = (p: Pfl) => refreshPortfolio(percolator, { dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((m) => m.market) });
    const losers: { p: Pfl; loss: bigint }[] = [];
    if (ended.size || lost.size || poor.size) for (const { p } of rows) {
      if (p.legs.some((l) => ended.has(mkt(l)) || lost.has(mkt(l)))) {
        const pays = p.legs.filter((l) => !isOpen(l) && l.rawBasis === 0n && this.markets.get(mkt(l))?.status === STATUS.RESOLVED); if (pays.length) { if (room) { push(p.key, pays.map((l) => claimResolved(percolator, { market: l.market, portfolio: keyOf(p.key), place: l.index })), `CLAIM of ${short(p.key)}`); this.stats.claimed++; } continue; }
        const c = check(p, this.markets, at), dead = deadLegs(c, this.markets).filter((l) => room || lost.has(mkt(l))); if (c.state !== "broke" && dead.length) { push(p.key, [refresh(p), ...dead.map((l) => clearDeadLeg(percolator, { market: l.market, portfolio: keyOf(p.key) }))], `CLEAR ${dead.map((l) => name(mkt(l))).join("+")} of ${short(p.key)}`); this.stats.cleared++; continue; }
      }
      const loss = p.legs.reduce((s, l) => { const m = poor.has(mkt(l)) ? this.markets.get(mkt(l)) : undefined, u = m ? unsettledPnl(m, l) : 0n; return u < 0n ? s - u : s; }, 0n); if (loss >= DOLLAR && this.now() - (this.refreshMs.get(p.key) ?? -Infinity) >= REFRESH_MS) losers.push({ p, loss });
    }
    if (this.chain.room("refresh")) for (const { p, loss } of losers.sort((a, b) => big(b.loss - a.loss)).slice(0, TIDY)) if (!due.has(p.key) && ready(p.key) && check(p, this.markets, at).after) { push(p.key, [refresh(p)], `REFRESH ${short(p.key)} loss ${usd(loss)}`); this.refreshMs.set(p.key, this.now()); this.stats.refreshed++; }
    for (const k of ended) {
      const m = this.markets.get(k)!, key = `m:${k}`; if (m.status !== STATUS.WINDDOWN || m.activeLegs || m.oiLong || m.oiShort || m.rawBasisLong || m.rawBasisShort) { this.alarms.delete(key); continue; }
      if (m.realizedPool < m.totalPosPnl) { this.alarms.set(key, `${name(k)} can be resolved, but its pool pays only ${usd(m.realizedPool)} of ${usd(m.totalPosPnl)} gains: a person decides`); continue; } if (room && this.work.ready(key, slot)) { out.push({ key, ixs: [resolveMarket(percolator, { market: keyOf(k) })], group: "tidy", own: true, text: `RESOLVE ${name(k)}` }); this.stats.resolved++; }
    }
    for (const [k, b] of this.sent) if (b === this.work && !due.has(k) && (this.book.rows.get(k)?.slot ?? Infinity) > (b.sentAt(k) ?? -1)) { b.landed(k); this.sent.delete(k); } for (const k of this.refreshMs.keys()) if (!this.book.rows.has(k)) this.refreshMs.delete(k); for (const k of this.alarms.keys()) if (!ended.has(k.slice(2))) this.alarms.delete(k);
    if (out.length) { await this.work.send(out, slot, 6); this.controllers.soon(); for (const i of out) if (i.who && this.work.sentAt(i.key) !== null) this.sent.set(i.key, this.work); }
  }
  /** cranks of the pools' controllers and their records; fees */
  private async pools(slot: number, read: ReadonlyMap<string, Acct | null>): Promise<void> {
    const items = this.controllers.plan(this.markets, slot, this.chain.room("risk")); if (items.length) { await this.work.send(items, slot, 4); this.controllers.sent(items); }
    if (this.payouts.due && this.chain.room("cleanup", "fees")) { const l = this.payouts.plan(this.markets, read, slot); if (l.length) { await this.work.send(l, slot, 3); this.payouts.sent(l, this.markets); } }
  }
  private say(key: string, line: string, everyMs = 60_000): void { const t = this.now(); if (t - (this.said.get(key) ?? -Infinity) < everyMs) return; if (this.said.size > 5_000) this.said.clear(); this.said.set(key, t); this.o.log(line); }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) { const ms = await this.round(); await new Promise<void>((r) => { const end = () => { clearTimeout(h); signal.removeEventListener("abort", end); this.wake = null; r(); }, h = setTimeout(end, ms); this.wake = end; signal.addEventListener("abort", end, { once: true }); }); }
    await this.quiet();
  }
  /** code 0 = all well, 1 = something to look at, 2 = not doing its work */
  health() {
    const t = this.now(), bad: string[] = [], warn: string[] = [], since = Math.round((t - (this.stats.lastOkMs || this.stats.startMs)) / 1000), open = (k: string) => (this.markets.get(k)?.activeLegs ?? 0n) > 0n, sol = this.lamports === null ? "?" : (this.lamports / 1e9).toFixed(3), n = (b: Batcher) => ({ ...b.stats });
    if (since > 30) bad.push(`no round worked for ${since} s: ${this.stats.lastError}`); if (this.unix !== null && t - this.clockMs > 60_000) bad.push("the cluster (or the node) has stood still for a minute");
    if (this.registry.stats.scanFails && !this.registry.stats.scans) bad.push("the launcher records were never read: launched markets are not found"); if (this.book.badSinceMs !== null && t - this.book.badSinceMs > 120_000) bad.push(`the seats could not be listed for ${Math.round((t - this.book.badSinceMs) / 1000)} s`);
    if (this.lamports !== null) { if (this.lamports < (this.o.critLamports ?? 1e8)) bad.push(`the keeper key has only ${sol} SOL`); else if (this.lamports < (this.o.warnLamports ?? 5e8)) warn.push(`the keeper key has ${sol} SOL left`); }
    const late = [...this.waits].filter(([, w]) => t - w.sinceMs > 30_000); if (late.length) (late.some(([, w]) => /^(queued|sent|refused)$/.test(w.why)) ? bad : warn).push(`${late.length} broke for more than 30 s, first ${short(late[0][0])}: ${late[0][1].why}`);
    const old = [...this.prices.alarms].filter(([k]) => open(k)); for (const [k, why] of old.slice(0, 3)) warn.push(`price of ${this.served.get(k)?.name ?? short(k)}: ${why}`); if (old.length > 3) warn.push(`and ${old.length - 3} more prices`); if (this.cut) warn.push(`${this.cut} market(s) are not served: more than ${this.o.cfg.maxMarkets}`);
    for (const x of [...this.cranks.failing().filter((f) => open(f.key)), ...this.closer.failing()].slice(0, 3)) warn.push(`${short(x.key)} failed ${x.fails} times: ${x.why}`); warn.push(...this.alarms.values());
    return { code: (bad.length ? 2 : warn.length ? 1 : 0) as 0 | 1 | 2, reasons: [...bad, ...warn].slice(0, 12), rules: "rewrite-v1", keeper: "launch", mode: this.o.live ? "live" : "dry", uptimeSec: Math.round((t - this.stats.startMs) / 1000), slot: this.chain.slot, rounds: this.stats.rounds, roundsFailed: this.stats.failed, roundMs: this.stats.roundMs,
      markets: { served: this.served.size, cut: this.cut, waiting: this.registry.stats.waiting, refused: this.registry.stats.refused, withPositions: [...this.served.keys()].filter(open).length }, seats: { known: this.stats.portfolios, broke: this.stats.broke, closed: this.stats.closed, cleared: this.stats.cleared, claimed: this.stats.claimed, resolved: this.stats.resolved, refreshed: this.stats.refreshed },
      controllers: { ...this.controllers.stats }, payouts: { ...this.payouts.stats }, prices: { watched: this.watch !== null, cranksAtOnce: this.stats.told, ...this.watch?.stats }, cranks: n(this.cranks), closings: n(this.closer), work: n(this.work), rpc: { perMinute: this.chain.perMinute, crowded: this.chain.rate === null ? null : Math.round(this.chain.rate * 60), budget: this.o.cfg.perMin, fill: Number(this.chain.bucket.fill.toFixed(2)), partsFailed: this.stats.parts, calls: { ...this.chain.calls } }, lamports: this.lamports };
  }
}
