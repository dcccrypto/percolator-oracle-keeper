/**
 * rewrite/launch.ts — the keeper of the public launch (LEAN_KEEPER=launch). One loop: read, move the prices, close, tidy up.
 *
 * Its dex is closed: only the RiskController opens portfolios there. So every position sits in a seat of its own with ONE market, against the pool of that market, and a side is worth at most a fifth of the pool. So nobody has to take a position over: no portfolio of
 * ours, no money, no journal, and nothing that a refusal could move back in a queue. Whoever is below his maintenance margin is closed against the pool (op 22 of the RiskController, 7 seats in one transaction);
 * whoever is broke, by Core Op 12, 24 in one. Anybody may send both. A pool whose program does not know op 22 is served with Op 12 alone.
 *
 *            On a market of a user op 22 acts earlier, a quarter of the way up to the opening margin, and the pool takes contracts over if it must. A pool that lost too much has its winners closed: winners.ts
 *   order    by what the buffer would pay if the price went on by 10 %, from one read to the next. It only gets smaller when somebody puts money into the account, and then the buffer has less to pay
 *   checked  whoever is closed was read in the same round; one that is refused all the same leaves the transaction, the others are sent again at once, and those who were refused never use more than half of a round while others wait. One that lands without effect (somebody
 *            healed one of the 24 in between) is sent again in halves
 *   budget   half for prices, the rest for closings; what can wait is only done when the bucket is full enough
 *   markets  all that our launcher made, found from the chain (registry.ts). A part of a read that fails leaves its accounts out of this round, no more
 * For an open dex, where wallets also trade without a seat, there is keeper.ts. Reasons and numbers: docs/lean-keeper-launch.md.
 */
import type { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { Batcher, type Item } from "./batch.js";
import { Book, type Row } from "./book.js";
import { Bucket, MarketBudgets, RESERVE } from "./budget.js";
import { CLOCK, Chain, clockUnix, within, type Acct } from "./chain.js";
import type { RewriteConfig } from "./config.js";
import { Controllers } from "./controller.js";
import { errText, isOpen, keyOf, mkt, portfolioDexFilters, readMarket, type Mkt, type Pfl } from "./core.js";
import { Payouts } from "./payouts.js";
import { atStake, check, deadLegs, shortOf, valueOn, type Check } from "./plan.js";
import { GAP_BPS, Prices, gapBps, heldLogs } from "./prices.js";
import { GONE, Registry, type Served } from "./registry.js";
import { Seats, UNDER_MOST, closeUnder, type SeatOf, type UnderPool } from "./seats.js";
import { DEX_SIZE, MARKET_SIZE, STATUS, claimResolved, clearDeadLeg, liquidatePortfolio, marketsOf, math, sideOfMarket, refreshPortfolio, resolveMarket, simulateLiquidate, unsettledPnl } from "./vendor/core2/index.js";
import { deriveRcPda, dexIsClosed, isUserMarket } from "./vendor/companions/risk.js";
import { Watch } from "./watch.js";
import { Winners, moneyOf, sizeOf, type PoolOf } from "./winners.js";
import { Drains } from "./drains.js";
import { Undone, UNDONE_MS, type Due } from "./undone.js";

export interface LaunchOptions { cfg: RewriteConfig; conn: Connection; /** tells when a price changes (websocket); null: the rounds find it */ watch?: Connection | null; payer: Keypair; live: boolean; log: (l: string) => void; now?: () => number; /** pause between rounds in ms: something urgent, positions, none */ pace?: [number, number, number]; gatherMs?: number; warnLamports?: number; critLamports?: number }
/** as many Op 12 with one market each as a transaction has room for (1,206 of 1,232 bytes, 65,000 units) */
export const CLOSINGS = 24;
const PACE: [number, number, number] = [1_000, 3_000, 5_000], /** a closing is sent again when no effect shows after so many slots */ AGAIN_SLOTS = 10, /** transactions with closings in one round at most */ MOST = 40;
const /** the other parts of a read are waited for this long once the first is there */ LATE_MS = 1_500, WAKE_MS = 600, /** prices that are told within this time share their transactions */ GATHER_MS = 50, /** what follows prices faster than the normal rounds, and markets without positions, only use the budget down to this share: the rest is for closings */ SPARE = RESERVE.small, GONE_MS = 120_000, /** new positions are looked for after this time whatever the budget says */ OVERDUE_MS = 40_000, REFRESH_MS = 60_000, TIDY = 24, DOLLAR = 1_000_000n;
/** op 22 may still land: he is not named in an Op 12 meanwhile */ const UNDER_SLOTS = 4, /** so long nobody is sent for again without having been read */ BLIND_SLOTS = 40, /** the feed's price that op 22 closes at must be younger than 60 slots when it lands */ SOURCE_SLOTS = 50n, /** the program does not know the instruction */ NO_OP = 123, /** true for every seat of the pool: the price of the market or of its feed is too old, and all that FeedRelay says about its cfg and its source */ POOLWIDE = (code: number) => code === 106 || code === 1052 || (code >= 300 && code <= 305) || (code >= 960 && code <= 983), /** a new launch keeps the loop fast for so long */ FRESH_MS = 20_000, /** for one transaction with its priority fee, and the rent that the key itself has to keep */ FEE_LAMPORTS = 2_300_000, /** a round starts no more closings after this time */ SEND_MS = 4_000, /** and waits so long for the answers to what it sent */ ANSWER_MS = 1_000, /** nobody asks what became of a transaction before that: it may still land */ YOUNG_SLOTS = 8, MUTE_MS = 30_000, /** `part` of a seat that was refused (or lost) when it was the only one in its transaction */ ALONE = 3;
const OPEN = "this dex is open: wallets can trade in it without a seat, and this keeper closes them only once they are broke. An open dex needs LEAN_KEEPER=full";
/** a side has units that are worth no contract any more: the Core refuses every order in that market until they are cleared (Op 13) */
const frozen = (m: Mkt): boolean => m.status === STATUS.ACTIVE && ((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n));
const FROZEN_MS = UNDONE_MS, /** a seat counts as below the line for `undone` a little under it */ SURE = 995n, /** empty markets read in one round, and for how long a new one is read in every round */ TURN = 48, YOUNG_MS = 120_000, YOUNG = 40;
interface Trouble { c: Check; stake: bigint }
interface Under { id: string; name: string; pool: UnderPool; /** see `asked` */ part: number; list: (Trouble & { seat: SeatOf; /** the price that the program judges him by */ at: bigint })[] }
const usd = (x: bigint): string => `$${(Number(x) / 1e6).toFixed(2)}`, short = (k: string): string => `${k.slice(0, 6)}…`, big = (x: bigint): number => (x > 0n ? 1 : x < 0n ? -1 : 0);

/** How many transactions it would take to close every seat, and how many this keeper can send in time when all of them fall together: measured with the bench (20 seats in each market, everybody at 5x; docs/lean-keeper-launch.md).
 *  Requests a minute -> transactions. More requests than the last one are not known to help */
const SAFE: readonly (readonly [number, number])[] = [[0, 0], [60, 30], [120, 45], [240, 60], [600, 150], [1_500, 300]];
export const safeLoad = (perMin: number): number => { const i = SAFE.findIndex(([p]) => perMin <= p); if (i <= 0) return i < 0 ? SAFE[SAFE.length - 1][1] : 0; const [a, x] = SAFE[i - 1], [b, y] = SAFE[i]; return Math.floor(x + ((perMin - a) * (y - x)) / (b - a)); };

export class LaunchKeeper {
  readonly chain: Chain; readonly registry: Registry; readonly book: Book; readonly cranks: Batcher; readonly closer: Batcher; readonly work: Batcher; private readonly crumbs: Bucket; readonly prices: Prices; readonly controllers: Controllers; readonly payouts: Payouts; readonly seats: Seats; readonly winners: Winners; readonly budgets: MarketBudgets; readonly watch: Watch | null;
  readonly markets = new Map<string, Mkt>(); served = new Map<string, Served>(); lamports: number | null = null; /** only the RiskController opens portfolios in this dex (null: not read yet). It is set when the dex is made and never changes */ closedDex: boolean | null = null;
  readonly stats = { rounds: 0, failed: 0, parts: 0, lastOkMs: 0, startMs: 0, lastError: "", roundMs: 0, portfolios: 0, broke: 0, closed: 0, under: 0, cleared: 0, claimed: 0, resolved: 0, refreshed: 0, told: 0 };
  /** markets that refuse every order (`frozen`), and since when */ readonly ice = new Map<string, number>();
  /** ends the pause between two rounds */ wake: (() => void) | null = null;
  /** who is broke, since when, and why he still is */ readonly waits = new Map<string, { sinceMs: number; why: string }>();
  /** seats that op 22 was sent for: when, and how often in a row (from the third time on he waits twice as long each time: the program leaves him alone for a reason). `part`: transactions with him that were refused; each time half as many travel together, at last he alone */ private readonly asked = new Map<string, { slot: number; n: number; part: number; /** the price that the program judged him by */ at?: bigint; /** those that never landed: 2 for each while others did, else 1 */ lost?: number; /** the last transaction with him, until it is known to have landed */ sig?: string }>(); /** pools whose program refused op 22 as a whole: until when they are not asked */ private readonly shut = new Map<string, number>();
  /** portfolios with a transaction of ours whose effect no read shows yet, and who sent it */ private readonly sent = new Map<string, Batcher>();
  /** what is due and not done on chain, and since when (undone.ts) */ readonly undone = new Undone(); /** markets that get no price now: their pushers are silent, or the guardian stopped the relay (the program refuses everything there) */ private readonly dumb = new Set<string>(); /** when a market was read last */ private readonly lookMs = new Map<string, number>();
  private readonly now: () => number; private readonly slots = new Map<string, number>(); private readonly gone = new Map<string, number>(); private readonly refreshMs = new Map<string, number>(); private readonly said = new Map<string, number>(); private readonly alarms = new Map<string, string>(); /** the round in which a market with positions was last moved */ private readonly turn = new Map<string, number>(); /** the node does not say what became of a transaction: until when it is not asked */ private mute = 0; private readonly busy = new Map<string, Promise<void>>();
  /** price accounts that changed a moment ago */ private told = new Map<string, Acct>(); private late = new Map<string, Acct | null>(); /** accounts that an answer did not know, and its bank; until `put` */ private readonly none = new Map<string, number>(); private hot = false; /** somewhere a buffer would pay if the mark were at the price of the feed */ private falls = false; private fresh = false; private unix: bigint | null = null; private clockMs = 0;

  constructor(private readonly o: LaunchOptions) {
    const now = (this.now = o.now ?? Date.now), { cfg, log, live } = o, { pins } = cfg, payer = o.payer.publicKey; this.stats.startMs = now();
    const chain = (this.chain = new Chain({ conn: o.conn, payer: o.payer, now, perMin: cfg.perMin, feeMost: cfg.feeMost })), b = { chain, payer, live, now, log }; this.budgets = new MarketBudgets(now);
    this.registry = new Registry(pins, now, log, cfg.maxMarkets); this.book = new Book({ percolator: pins.percolator, dex: pins.dex, now });
    this.cranks = new Batcher({ ...b, name: "CRANK", max: 12, nothing: heldLogs }); this.closer = new Batcher({ ...b, name: "CLOSE", max: CLOSINGS }); this.work = new Batcher({ ...b, name: "SEND", max: 12 }); this.crumbs = new Bucket(Math.max(6, cfg.perMin / 20), 1, now);
    this.prices = new Prices({ pins, batch: this.cranks, now, gapBps: cfg.gapBps }); this.controllers = new Controllers({ pins, batch: this.work, budgets: this.budgets, now, log }); this.payouts = new Payouts({ pins, registry: this.registry, batch: this.work, budgets: this.budgets, payer, now, log }); this.seats = new Seats(pins.riskController, now); this.winners = new Winners({ program: pins.riskController, percolator: pins.percolator, dex: pins.dex, batch: new Batcher({ ...b, name: "STOP", max: 8 }), now });
    this.watch = o.watch ? new Watch({ conn: o.watch, push: pins.push?.program ?? null, now, log, hit: (k, a) => { if (!this.told.size) setTimeout(() => { const all = this.told; this.told = new Map(); void this.priced(all).catch((e) => log(`WARNING a new price: ${errText(e).slice(0, 160)}`)); }, o.gatherMs ?? GATHER_MS).unref?.(); this.told.set(k, a); } }) : null;
  }

  // ---- the read
  private put(read: ReadonlyMap<string, Acct | null>, /** the bank, when all is from one answer */ slot?: number): void {
    const t = this.now(), { pins } = this.o.cfg;
    for (const [k, a] of read) {
      const bank = a ? a.slot : slot ?? this.none.get(k) ?? 0; if (!a) this.none.delete(k);
      if (!this.served.has(k) && !this.registry.served.has(k)) /* (one over LEAN_MAX_MARKETS is kept too: its size decides whether it is served next time) */ { const r = this.book.rows.get(k); if (r) { this.book.put(k, a, bank); if (!a && bank >= r.slot) { r.sure = r.none; r.none = true; r.readMs = t; } } continue; }
      if ((this.slots.get(k) ?? 0) > bank) continue; // a node that is behind
      if (!a) { const since = this.gone.get(k); if (since === undefined) this.gone.set(k, t); else if (t - since >= GONE_MS) { this.registry.drop(k, GONE); this.gone.delete(k); } this.markets.delete(k); continue; }
      this.gone.delete(k);
      try { const m = a.owner.equals(pins.percolator) && a.data.length === MARKET_SIZE ? readMarket(k, a.data) : null; if (!m || !m.dex.equals(pins.dex)) { this.markets.delete(k); continue; } this.markets.set(k, m); this.slots.set(k, a.slot); } catch { this.markets.delete(k); }
    }
  }
  /** all parts of a round's read at once. The first one (clock, key, the largest markets) is asked for twice; any other that fails or is late is used in the next round */
  private async read(keys: readonly PublicKey[]): Promise<Map<string, Acct | null>> {
    const parts = Array.from({ length: Math.ceil(keys.length / 100) }, (_, i) => keys.slice(i * 100, (i + 1) * 100)), read = this.late; this.late = new Map(); let open = true;
    const use = (x: { slot: number; accts: ReadonlyMap<string, Acct | null> }) => { const to = open ? read : this.late; for (const [k, a] of x.accts) { const had = to.get(k); if (had !== undefined && x.slot < (had?.slot ?? this.none.get(k) ?? 0)) continue; if (!a) this.none.set(k, x.slot); to.set(k, a); } };
    const others = parts.slice(1).map((l) => this.chain.part(l).then(use, (e) => { if (this.stats.parts++ % 20 === 0) this.o.log(`WARNING a part of the read failed (${this.stats.parts} so far), the round goes on: ${errText(e).slice(0, 120)}`); }));
    use(await this.chain.twice(parts[0])); await within(LATE_MS, Promise.all(others)).catch(() => undefined); open = false; return read;
  }
  private keep(name: string, f: () => Promise<void>): void { if (this.busy.has(name)) return; this.busy.set(name, f().catch((e) => { this.o.log(`WARNING ${name}: ${errText(e).slice(0, 160)}`); }).finally(() => { this.busy.delete(name); })); }
  /** Sends that a round waits for, ANSWER_MS at most: one answer in a hundred comes late or never, and all the others who have to be closed waited for it. Its own work goes on beside the next rounds; nobody in it is sent for again meanwhile */ private readonly flights = new Set<Promise<void>>();
  private async soon(work: Promise<unknown>): Promise<void> { let late = false; const p: Promise<void> = work.then(() => undefined, (e) => { if (!late) throw e; this.o.log(`WARNING an answer that came late: ${errText(e).slice(0, 160)}`); }), x = p.catch(() => undefined).finally(() => { this.flights.delete(x); }); this.flights.add(x); let h!: ReturnType<typeof setTimeout>; await Promise.race([p, new Promise<void>((r) => { h = setTimeout(() => { late = true; r(); }, ANSWER_MS); })]).finally(() => clearTimeout(h)); }
  /** waits for the scans and the sends that run beside the rounds */
  async quiet(): Promise<void> { while (this.busy.size + this.flights.size) await Promise.all([...this.busy.values(), ...this.flights]); }
  private async scan(program: PublicKey, filters: any[]): Promise<{ slot: number; rows: { pubkey: PublicKey; data: Buffer; a: Acct }[] }> {
    const r: any = await this.chain.call("getProgramAccounts", (c) => (c as any).getProgramAccounts(program, { commitment: "confirmed", filters, withContext: true }), 20_000), slot = Number(r.context.slot); this.chain.see(slot);
    return { slot, rows: r.value.map((x: any) => { const data = Buffer.from(x.account.data); return { pubkey: x.pubkey, data, a: { data, owner: x.account.owner, lamports: x.account.lamports, slot } }; }) };
  }
  /** launches, seats and the pools' records of them */
  private scans(): void {
    const { pins } = this.o.cfg;
    if (this.registry.scanDue() && (this.registry.sinceScan >= OVERDUE_MS || (!this.hot && this.chain.bucket.fill >= SPARE))) this.keep("launches", async () => { try { this.registry.scanResult((await this.scan(pins.launcher!, this.registry.scanFilters())).rows); } catch (e) { this.registry.scanResult(null); throw e; } });
    if (this.served.size && this.book.scanDue() && !this.busy.has("seats") && (this.book.overdue || this.book.ageMs >= OVERDUE_MS || this.chain.room("scan", "seats"))) { this.book.scanStart(); this.keep("seats", async () => { try { const r = await this.scan(pins.percolator, portfolioDexFilters(pins.dex)); this.book.scanResult(r.rows.map((x) => ({ key: x.pubkey.toBase58(), a: x.a })), r.slot); } catch (e) { this.book.scanResult(null, 0); throw e; } }); }
    if (this.controllers.scanDue() && this.chain.room("risk", "records") && !this.busy.has("records")) { this.controllers.scanStart(); this.keep("records", async () => { try { this.controllers.scanResult((await this.scan(pins.riskController!, Controllers.filters())).rows, this.book); } catch (e) { this.controllers.scanResult(null, this.book); throw e; } }); }
  }

  // ---- one round
  /** the answer is the pause until the next one */
  async round(): Promise<number> {
    const t0 = this.now(), [hot, open, idle] = this.o.pace ?? PACE; this.stats.rounds++;
    try { await this.step(); this.stats.lastOkMs = this.now(); this.stats.lastError = ""; } catch (e) { this.stats.failed++; this.stats.lastError = errText(e).slice(0, 200); this.o.log(`WARNING round failed: ${this.stats.lastError}`); }
    this.scans(); this.stats.roundMs = this.now() - t0; const fill = this.chain.bucket.fill, rate = this.chain.rate, positions = [...this.served.keys()].some((k) => (this.markets.get(k)?.activeLegs ?? 0n) > 0n);
    const free = this.hot || this.falls || this.winners.busy || fill >= SPARE, base = this.hot || this.winners.busy || (fill >= SPARE && (this.moving() || (this.stats.lastError === "" && (this.registry.grew || this.fresh)))) ? hot : positions ? open : idle;
    // over the budget everything gets slower, never silent; a crowded node gets the time to answer all that a round asks
    return Math.max(0, (rate !== null ? Math.max(base, Math.min(8_000, (this.chain.perRound / rate) * 1_000)) : Math.max(base, free ? 0 : Math.min(8_000, (this.chain.perRound * 90_000) / this.o.cfg.perMin)) /* (nobody has to be closed or will be soon: the budget fills up again to SPARE) */ * (fill >= 0.25 ? 1 : fill >= 0 ? 1.5 : 3)) - this.stats.roundMs);
  }
  /** the mark of a market with positions is on its way to a price that the program takes. (Not when its pushers are silent, that can last for days; and not when it has reached the price to which the feed is limited: the next post moves that on) */
  private moving(): boolean { for (const [k, f] of this.prices.feeds) { const m = this.markets.get(k); if (m && m.activeLegs > 0n && !this.prices.alarms.has(k) && gapBps(m.markPrice, f.limited ?? f.price) >= (this.o.cfg.gapBps ?? GAP_BPS)) return true; } return false; }
  /** the pushers' price is still more than 1 % away: losses that are booked now are out of date with the next step, and the requests are needed for closings soon */
  private falling(k: string, m: Mkt): boolean { const f = this.prices.feeds.get(k); return f !== undefined && !this.prices.alarms.has(k) && gapBps(m.markPrice, f.price) >= 100n; }
  /** transactions that this round may still send */
  private get places(): number { return this.chain.rate === null ? Math.floor(this.chain.bucket.level) : this.chain.left; }

  /** what our launcher made, the largest first (they are in the first request, which is asked for twice); every market counts as one of ours */
  /** transactions that would close every seat (those under $10 are left out: anybody can open thousands) */
  private load(): number { const n = new Map<string, number>(); for (const { p } of this.here()) for (const l of p.legs) { const k = mkt(l), m = this.markets.get(k); if (m && this.served.has(k) && isOpen(l) && p.key !== this.controllers.rcs.get(k)?.lp?.toBase58() && math.worth(sideOfMarket(m, l.side), l.rawBasis) * m.markPrice >= 10_000_000_000_000n) n.set(k, (n.get(k) ?? 0) + 1); } return [...n.values()].reduce((a, x) => a + Math.ceil(x / UNDER_MOST), 0); }
  /** signs that somebody empties a buffer; only for health and the log */ private readonly drains = new Drains();
  /** those over LEAN_MAX_MARKETS */ private over: Served[] = []; get cut(): number { return this.over.length; }
  private missed(l: readonly Served[]): string { const n = l.filter((s) => (this.markets.get(s.key)?.activeLegs ?? 0n) > 0n).length; return `${l.length} market(s) are not served, ${n} of them with positions: more than LEAN_MAX_MARKETS = ${this.o.cfg.maxMarkets}. First ${l.slice(0, 3).map((s) => s.key).join(" ")}`; }
  private pick(): Map<string, Served> { const held = this.held(), x = this.registry.pick(this.markets, (k) => this.controllers.pools.has(k) || held.has(k)), oi = (k: string) => { const m = this.markets.get(k); return m ? (m.oiLong + m.oiShort) * m.markPrice : 0n; }; this.over = x.over; if (x.cut) this.say("cut", `ALARM ${this.missed(x.over)}`); return new Map(x.list.map((s) => ({ s, n: oi(s.key) })).sort((a, b) => big(b.n - a.n)).map(({ s }) => [s.key, { ...s, official: true }])); }
  /** the accounts with a place on a market of ours that still exist */
  private here(): Row[] { return this.book.on(new Set(this.served.keys())).filter((r) => !r.none); }
  /** markets with somebody's position, by the seats that we know */
  private held(): Set<string> { const out = new Set<string>(); for (const { p, none } of this.book.rows.values()) if (!none) for (const l of p.legs) if (isOpen(l)) out.add(mkt(l)); return out; }
  /** The markets that a round reads: all with positions or a pool, and those that were just made. The empty rest in turn, longest ago first: anybody can make thousands, and all together they cost a request or two in a round. (Without a pool nobody can open there) */
  private look(): Served[] {
    const t = this.now(), held = this.held(), all = [...this.served.values()], must = (s: Served) => (this.markets.get(s.key)?.activeLegs ?? 0n) > 0n || held.has(s.key) || this.controllers.pools.has(s.key), rest = all.filter((s) => !must(s)), young = new Set(rest.filter((s) => t - (this.registry.launches.get(s.key)?.sinceMs ?? 0) < YOUNG_MS).sort((a, b) => big(b.launchSlot - a.launchSlot)).slice(0, YOUNG));
    for (const k of this.lookMs.keys()) if (!this.served.has(k)) this.lookMs.delete(k); const last = (s: Served) => this.lookMs.get(s.key) ?? -Infinity, n = Math.max(TURN, Math.min(3 * TURN, Math.ceil(rest.length / 20)), Math.min(200, rest.filter((s) => !this.lookMs.has(s.key)).length) /* (after a restart: nothing is known about them yet) */);
    const turn = new Set(rest.filter((s) => !young.has(s)).sort((a, b) => (last(a) === last(b) ? 0 : last(a) - last(b))).slice(0, n)); return all.filter((s) => must(s) || young.has(s) || turn.has(s));
  }
  private async step(): Promise<void> {
    this.chain.begin(); this.served = this.pick(); const { pins } = this.o.cfg, before = this.served, seats = this.book.on(new Set(before.keys()));
    const keys = new Map<string, PublicKey>(), add = (l: readonly PublicKey[]) => { for (const k of l) keys.set(k.toBase58(), k); };
    add([CLOCK, this.o.payer.publicKey, ...pins.launcherCfgs, ...(this.closedDex === null ? [pins.dex] : [])]); const now = this.look(), asked = new Set(now.map((s) => s.key)); for (const s of now) add([s.market, ...s.sources]); add(this.registry.wants()); add(this.controllers.wants(before, true, (k) => (this.markets.get(k)?.activeLegs ?? 0n) > 0n)); add(this.payouts.wants(before, this.markets));
    const list = this.wants(seats); for (const k of list.near) { const s = before.get(k); const lp = this.controllers.rcs.get(k)?.lp; if (s) add(lp ? [s.cfg, lp] : [s.cfg]); } add(list.must.map(keyOf)); add(this.seats.wants(list.owners, 100)); const pools = this.pooled(this.chain.slot), stop = this.winners.wants(pools, this.markets, this.book.rows, this.chain.slot); add(stop.must); for (const k of [...stop.may.map((x) => x.toBase58()), ...list.rest]) { if (keys.size % 100 === 0) break; add([keyOf(k)]); } // (the places that are left in the last request)
    const read = await this.read([...keys.values()]), slot = this.chain.slot, t = this.now(), pay = read.get(this.o.payer.publicKey.toBase58()), unix = clockUnix(read.get(CLOCK.toBase58()));
    if (pay !== undefined) this.lamports = pay?.lamports ?? 0; if (unix !== null && unix !== this.unix) { this.unix = unix; this.clockMs = t; }
    const dex = read.get(pins.dex.toBase58()); if (this.closedDex === null && dex?.owner.equals(pins.percolator) && dex.data.length === DEX_SIZE) { this.closedDex = dexIsClosed(dex.data); if (!this.closedDex) this.o.log(`WARNING ${OPEN}`); }
    for (const s of now) if (read.has(s.key)) this.lookMs.set(s.key, t); this.registry.use(read); this.served = this.pick(); this.seats.use(read, (p, owner) => (this.none.get(owner) ?? 0) >= (this.book.rows.get(p)?.slot ?? 0)); this.winners.use(read, pools, slot); /* (before `put`, which forgets who was not there) */ this.put(read); this.seats.keep(this.book.rows); const served = this.served;
    for (const [k, m] of this.markets) if (served.has(k) && m.status === STATUS.RESOLVED && m.totalPosPnl === 0n && m.activeLegs === 0n) { this.registry.drop(k, "resolved, and every gain is paid", true); served.delete(k); this.o.log(`market ${k} is resolved and empty: not served any more`); }
    this.watch?.keep([...served.values()].filter((s) => !s.push && s.sources.length === 1).flatMap((s) => s.sources)); this.book.watch(this.markets, served.keys(), () => false) /* (a price needs more than a minute to use up the margin of a new position) */; this.controllers.use(read, this.markets); this.budgets.keep(new Set(served.keys()));
    /** a market that was just launched has no price yet */ this.fresh = [...this.registry.launches.values()].some((l) => l.state !== "refused" && t - l.sinceMs < FRESH_MS && (l.state === "wait" || this.markets.get(l.key)?.markPrice === 0n));

    try { this.drains.look(served, this.markets, this.book.rows.values(), new Set([...this.controllers.rcs.values()].map((x) => x.lp?.toBase58() ?? "")), t); } catch (e) { this.say("drains", `WARNING the buffers could not be looked at: ${errText(e).slice(0, 120)}`); /* (an alarm never ends a round) */ }
    for (const [k, why] of [...this.drains.falling, ...this.drains.unlocked]) this.say(`drain:${k}`, `ALARM ${why}`, 600_000);
    for (const k of this.ice.keys()) if (!served.has(k)) this.ice.delete(k); for (const k of served.keys()) { const m = this.markets.get(k); if (!m || !frozen(m)) { this.ice.delete(k); continue; } const since = this.ice.get(k) ?? t; this.ice.set(k, since); if (t - since >= FROZEN_MS) this.say(`ice:${k}`, `ALARM ${this.iced(k)}`); }
    const poor = this.lamports !== null && this.lamports < (this.o.critLamports ?? 1e8), plan = this.prices.plan([...served.values()], this.markets, read, unix, slot, true, true, new Set([...served.keys()].filter((k) => !asked.has(k)))); this.hush(read); const stops = this.winners.due(this.pooled(slot), this.markets, this.book.rows, (p) => this.seats.get(p), slot);
    if (this.lamports !== null && this.lamports < FEE_LAMPORTS) { this.note(this.trouble(BigInt(slot) + 1n, this.here()), stops, slot); return; } /* (health says so) every one would be refused */ const cranks = this.move(plan, poor);
    const moves = Math.max(2, Math.min(17, this.places >> 1)), sent = Math.min(moves, Math.ceil(cranks.length / 6)), go = async () => { if (cranks.length) await this.soon(this.crank(cranks, slot, moves)); }, first = this.chain.rate === null ? go() : null, closed = this.close(slot, t, this.places - sent, Math.floor(this.o.cfg.perMin / 60) - sent, stops);
    // a node that refuses requests refuses the last ones of each round. So then the closings go first: a mark that waits costs nothing, but when marks went on and the same closing was the one refused each time, the buffer paid
    const done = await Promise.allSettled([first ?? closed.then(go, go), closed.then(async () => { await this.stop(slot); if (!poor) { await this.tidy(slot); await this.pools(slot, read); } })]);
    for (const d of done) if (d.status === "rejected") throw d.reason;
  }
  /** where the program would refuse everything because no price comes. A read that failed says nothing: then it stays as it was */
  private hush(read: ReadonlyMap<string, Acct | null>): void {
    for (const k of this.dumb) if (!this.served.has(k)) this.dumb.delete(k);
    for (const [k, s] of this.served) { const f = this.prices.feeds.get(k); if (s.halted || (f ? f.ageS > s.maxSourceAge : s.sources.every((x) => read.has(x.toBase58())) && this.prices.alarms.has(k))) this.dumb.add(k); else if (f) this.dumb.delete(k); }
  }
  /** What is due now, by what the chain shows (undone.ts): everybody who is to be closed, what winners.ts has to do, marks that are 1 % or more behind, sides with worthless units, and pools that we do not know. Seats under $10 and markets with next to no positions are told apart:
   *  anybody can have hundreds of them, they are served last, and they are no reason to stop anything */
  private note(ill: readonly Trouble[], stops: readonly Due[], slot: number): void {
    const due: Due[] = [...stops], tiny = this.tiny(), owed = this.owed([...this.served.keys()].filter((k) => !this.dumb.has(k) && (this.markets.get(k)?.activeLegs ?? 0n) > 0n));
    for (const { c } of ill) { const l = c.p.legs.find(isOpen), k = l ? mkt(l) : "", m = this.markets.get(k); if (!l || !m || !this.served.has(k) || this.dumb.has(k) || (c.state !== "broke" && !this.under22(c, SURE))) continue; due.push({ what: `under/${c.p.key}`, market: k, small: math.worth(sideOfMarket(m, l.side), l.rawBasis) * m.markPrice < 10n * DOLLAR * DOLLAR }); }
    for (const [k, s] of this.served) {
      const m = this.markets.get(k), f = this.prices.feeds.get(k); if (!m || m.status !== STATUS.ACTIVE || m.activeLegs === 0n) continue; if (frozen(m)) due.push({ what: `dead/${k}`, market: k });
      if (this.closedDex && s.creator && !this.controllers.rcs.get(k)?.lp) due.push({ what: `pool/${k}`, market: k }); if (f && !this.dumb.has(k) && gapBps(m.markPrice, f.limited ?? f.price) >= 100n) due.push({ what: `mark/${k}`, market: k, at: m.markPrice, small: tiny(k) && !owed.has(k) });
    }
    this.undone.note(due, this.now(), slot);
  }
  private iced(k: string): string { return `${this.served.get(k)?.name ?? short(k)} refuses every order for ${Math.round((this.now() - this.ice.get(k)!) / 1000)} s: a side has units that are worth no contract, and Op 13 did not clear them yet`; }
  private worth(k: string): bigint { const m = this.markets.get(k); return m ? (m.oiLong + m.oiShort) * m.markPrice : 0n; }
  /** markets with less than half a percent of all positions: a stranger can have a hundred of them for little money, so they get next to nothing of what is kept for closings */
  private tiny(): (k: string) => boolean { const all = [...this.served.keys()].reduce((n, k) => n + this.worth(k), 0n); return (k) => this.worth(k) * 200n < all; }
  /** The order in which marks move: first the markets where the buffers would pay if the mark were at the feed's price now, by how much (a mark moves less than 1 % at a time, and nobody is closed before it has moved). Then the
   *  8 largest and those that wait longest in turn, so that neither many large ones nor many small ones keep the others out. (All of them share a few transactions, six or seven in each.)
   *  The tiny ones, where no buffer would pay, share one transaction in a round; below SPARE only a twentieth of the budget, all of them together: their prices used up what is kept for closings before anybody fell.
   *  A market without positions has a budget of its own, and waits below SPARE, for 10 minutes at most, also when its price gets old: a stranger can choose terms with which that takes two minutes */
  private move(items: readonly Item[], poor: boolean): Item[] {
    const oi = (i: Item) => this.worth(i.key), tiny = this.tiny();
    const held = items.filter((i) => i.group === "positions"), owed = this.owed(held.map((i) => i.key)), due = (i: Item) => owed.get(i.key) ?? 0n, urgent = held.filter((i) => due(i) > 0n).sort((x, y) => big(due(y) - due(x))), rest = held.filter((i) => due(i) === 0n); this.falls = urgent.length > 0;
    for (const k of this.turn.keys()) if (!this.served.has(k)) this.turn.delete(k); const since = (i: Item) => this.turn.get(i.key) ?? 0, most = [...rest].sort((x, y) => big(oi(y) - oi(x))).slice(0, 8), long = rest.filter((i) => !most.includes(i)).sort((x, y) => since(x) - since(y)), list = new Set(urgent);
    long.forEach((i, n) => { if (most[n]) list.add(most[n]); list.add(i); }); for (const i of most) list.add(i);
    let n = 0, may: boolean | null = null; for (const i of list) if (due(i) === 0n && tiny(i.key)) { may ??= this.chain.bucket.fill >= SPARE || this.crumbs.try(); if (!may || ++n > 6) list.delete(i); }
    return [...list, ...(poor ? [] : items.filter((i) => i.group !== "positions" && this.chain.room("small", i.key) && this.budgets.try(i.key)))];
  }
  /** what the buffers of these markets would pay if their marks were at the feed's price now */
  private owed(keys: readonly string[]): Map<string, bigint> {
    const out = new Map<string, bigint>(), gap = new Map<string, { side: number; bps: bigint }>(); for (const k of keys) { const m = this.markets.get(k)!, f = this.prices.feeds.get(k), bps = f ? gapBps(m.markPrice, f.price) : 0n; if (f && bps >= 100n) gap.set(k, { side: f.price < m.markPrice ? 1 : 2, bps }); }
    if (gap.size) for (const { p, none } of this.book.rows.values()) if (!none) for (const l of p.legs) { const k = mkt(l), g = gap.get(k); if (!g || !isOpen(l) || (l.side === 1) !== (g.side === 1)) continue; const x = atStake(p, this.markets, (y) => y === k, g.bps); if (x > 0n) out.set(k, (out.get(k) ?? 0n) + x); }
    return out;
  }
  /** whose mark was sent for has had its turn */
  private async crank(items: readonly Item[], slot: number, most: number): Promise<number> { const n = await this.cranks.send(items, slot, most); for (const i of items) if (this.cranks.sentAt(i.key) !== null) this.turn.set(i.key, this.stats.rounds); return n; }
  /** Price accounts changed (`watch`): their markets are moved now, and the round that looks at the traders comes as soon as the new marks show */
  async priced(all: ReadonlyMap<string, Acct>): Promise<void> {
    const list = [...this.served.values()].filter((s) => s.sources.length === 1 && all.has(s.sources[0].toBase58())); if (!list.length || this.unix === null || this.chain.bucket.fill < SPARE) return; const slot = Math.max(this.chain.slot, ...[...all.values()].map((a) => a.slot));
    const items = this.move(this.prices.plan(list, this.markets, all, this.unix + BigInt(Math.floor((this.now() - this.clockMs) / 1000)), slot, true, false), this.lamports !== null && this.lamports < (this.o.critLamports ?? 1e8)); if (!items.length) return;
    const n = await this.crank(items, slot, 4); this.stats.told += n; if (n) setTimeout(() => this.wake?.(), WAKE_MS).unref?.();
  }

  // ---- closings
  /** seats to read: those with a transaction on its way; in the places that are left those near their margin, then the others, each time who was read longest ago. (Whoever is closed is read once more before, and a
   *  position that grows shows in its market. Reading everybody near his margin in every round used up the budget before the first of them was broke) */
  private wants(seats: readonly Row[]): { must: string[]; rest: string[]; /** whose seats may be needed, the most urgent first */ owners: Pfl[]; /** markets where somebody is near his margin: a pause of their relay has to show at once */ near: Set<string> } {
    const near = seats.filter((r) => !r.none && !this.sent.has(r.p.key) && Book.near(r.p, this.markets)).map((r) => ({ r, stake: this.stake(r.p) })).sort((a, b) => big(b.stake - a.stake)), must = [...[...this.sent.keys()].slice(0, 200), ...seats.filter((r) => r.none && !r.sure).slice(0, 100).map((r) => r.p.key)] /* (one answer said that he is gone: asked again at once, it may have been wrong) */, close = new Set(near.map((x) => x.r.p.key)), age = (a: Row, b: Row) => a.readMs - b.readMs, others = seats.filter((r) => !this.sent.has(r.p.key)), open = seats.filter((r) => r.p.legs.some(isOpen)).map((r) => r.p), size = (p: Pfl) => p.legs.reduce((n, l) => { const m = this.markets.get(mkt(l)); return m && isOpen(l) ? n + math.worth(sideOfMarket(m, l.side), l.rawBasis) * m.markPrice : n; }, 0n), pool = (p: Pfl) => p.legs.some((l) => this.controllers.rcs.get(mkt(l))?.version === 8);
    return { near: new Set(near.flatMap((x) => x.r.p.legs.map(mkt))), owners: [...near.map((x) => x.r.p), ...open.filter((p) => pool(p) && !this.seats.get(p)).map((p) => ({ p, n: size(p) })).sort((a, b) => big(b.n - a.n)).map((x) => x.p) /* (after a restart the largest first: a stranger can have thousands of small ones) */, ...open.filter((p) => !pool(p))], must, rest: [...others.filter((r) => close.has(r.p.key)).sort(age), ...others.filter((r) => !close.has(r.p.key)).sort(age)].slice(0, 100).map((r) => r.p.key) };
  }
  /** what the buffers would pay if the price went on by 10 %; between two with nothing, their size */
  private stake(p: Pfl): bigint { const on = (k: string) => this.served.has(k); return atStake(p, this.markets, on) * 1_000_000n + valueOn(p, this.markets, on); }
  /** the pools of served markets on prices of our pushers whose positions sit in seats */
  private pooled(slot: number): PoolOf[] { const out: PoolOf[] = []; for (const [k, rc] of this.controllers.rcs) { const s = this.served.get(k), f = this.prices.feeds.get(k); if (rc.version === 8 && rc.lp && s?.push) out.push({ market: k, name: s.name, cfg: rc.cfg, lp: rc.lp, relayCfg: s.cfg, source: s.sources[0], priced: f ? BigInt(slot) - f.ageS : 0n }); } return out; }
  /** winners.ts: marks and fills */
  private async stop(slot: number): Promise<void> { const pools = this.pooled(slot), items = this.winners.plan(pools, this.markets, this.book.rows, (p) => this.seats.get(p), slot, Math.max(6, Math.min(16, this.places >> 1))); if (!items.length) return; await this.soon(this.winners.o.batch.send(items, slot, 18).then(() => { this.winners.sent(items, (k) => { const r = this.book.rows.get(k); return r ? this.seats.get(r.p) : null; }, slot); })); }
  /** A seat that op 22 would close (the program's `isUnder`): on a market of a user his money and gains do not reach the maintenance margin at the mark; or they do not reach the line, at the mark and at the price of the feed as well. The line is the maintenance margin, on a market of a user a
   *  quarter of the way from there to the opening margin (`closeLineBps` of its client), before anybody can take the position over into an account that is no seat. undefined: he sits in no seat, or has more than one position */
  private under22(c: Check, /** thousandths of the line; less than 1,000: below it for certain, whatever is rounded */ part = 1_000n): Check["risk"][number] | null | undefined {
    const l = c.after?.legs.filter(isOpen), k = l?.length === 1 ? mkt(l[0]) : "", m = this.markets.get(k); if (!l || !m || m.status !== STATUS.ACTIVE || this.controllers.rcs.get(k)?.version !== 8 || !this.seats.get(c.p)) return undefined;
    const line = m.mmBps + (isUserMarket(m) && m.imBps > m.mmBps ? (m.imBps - m.mmBps) / 4n : 0n), size = math.worth(sideOfMarket(m, l[0].side), l[0].rawBasis), n = size * m.markPrice, best = this.best(k, l[0].side), ahead = size * (best > m.markPrice ? best - m.markPrice : m.markPrice - best);
    return !this.bare(c, k, part) && ((c.after!.capital + c.after!.totalLockedMm + l[0].posPnl) * 1_000_000n + ahead) * 10_000_000n >= n * line * part ? null : { market: k, leg: l[0], lock: l[0].lockedMm, mm: l[0].cachedMm, short: 0n, notional: n / 1_000_000n, stale: false };
  }
  /** under the maintenance margin at the mark, on a market of a user: the program closes him whatever the feed says. (A price that jumps up for a moment kept him open until he was broke) */
  private bare(c: Check, k: string, part = 1_000n): boolean { const m = this.markets.get(k)!, a = c.after, l = a?.legs.find((x) => isOpen(x) && mkt(x) === k); return !!a && !!l && isUserMarket(m) && m.imBps > m.mmBps && (a.capital + a.totalLockedMm + l.posPnl) * 10_000_000_000_000n < math.worth(sideOfMarket(m, l.side), l.rawBasis) * m.markPrice * m.mmBps * part; }
  /** the mark or the price of our pushers, whichever is better for this side. (Of a Pyth price the program takes the worse end of its range: there he is asked for, and left alone at times) */
  private best(k: string, side: number): bigint { const mark = this.markets.get(k)!.markPrice, f = this.served.get(k)?.push ? this.prices.feeds.get(k)?.price : undefined; return f !== undefined && (side === 1 ? f > mark : f < mark) ? f : mark; }
  /** broke, or below the maintenance margin (seats on markets of users: below the line of their pool) */
  private trouble(slot: bigint, rows: Iterable<Row>): Trouble[] {
    const out: Trouble[] = []; for (const { p } of rows) if (Book.near(p, this.markets)) { const c = check(p, this.markets, slot); if (c.state === "broke") out.push({ c, stake: this.stake(p) }); else { const l = this.under22(c); if (l) out.push({ c: { ...c, state: "takeover", risk: [l] }, stake: this.stake(p) }); else if (l === undefined && c.state === "takeover") out.push({ c, stake: this.stake(p) }); } } return out.sort((a, b) => big(b.stake - a.stake));
  }
  private async close(slot: number, /** when this round's read was there */ since: number, places: number, /** what the node takes in one second */ second: number, /** what winners.ts has to do */ stops: readonly Due[] = []): Promise<void> {
    const at = BigInt(slot) + 1n; for (const [k, b] of this.sent) { const r = this.book.rows.get(k), s = b.sentAt(k); if (s === null) this.sent.delete(k); else if (!r || r.none || (b === this.closer && r.slot > s && check(r.p, this.markets, at).state !== "broke")) { b.landed(k); this.sent.delete(k); if (b === this.closer) this.stats.closed++; } }
    const rows = this.here(); let all = this.trouble(at, rows); this.stats.portfolios = rows.length; const most = Math.max(2, Math.min(MOST, Math.max(10, second), Math.floor(places * 0.8))) /* (a fifth of it for reading them again, and no more than the node takes in a second: many refusals at once slow down all rounds after it) */, ready = (x: { c: Check }) => this.closer.ready(x.c.p.key, slot) && slot - (this.asked.get(x.c.p.key)?.slot ?? -Infinity) >= UNDER_SLOTS;
    const dead = all.filter((x) => x.c.state === "broke" && ready(x)), had = (x: Trouble) => this.closer.refusals(x.c.p.key) > 0, due = [...dead.filter((x) => !had(x)).slice(0, most * CLOSINGS), ...dead.filter(had).slice(0, most), ...this.under(all.filter((x) => x.c.state === "takeover"), slot, most).flatMap((l) => l.list)], keys = new Set(due.map((x) => x.c.p.key)), old = [...keys].filter((k) => this.book.rows.get(k)!.readMs < since);
    if (old.length) { await within(LATE_MS, Promise.all(Array.from({ length: Math.ceil(old.length / 100) }, (_, i) => this.chain.part(old.slice(i * 100, (i + 1) * 100).map(keyOf)).then((x) => this.put(x.accts, x.slot), () => undefined)))).catch(() => undefined); all = this.trouble(at, this.here()); } // (an answer that fails or is late: the program judges them)
    this.note(all, stops, slot); await this.lost(slot); const under = all.filter((x) => x.c.state === "takeover"); const ill = new Set(all.map((x) => x.c.p.key)); for (const [k, x] of this.asked) if (!ill.has(k)) { const r = this.book.rows.get(k), l = r && !r.none ? r.p.legs.find(isOpen) : undefined; if (x.sig && l && r!.slot > x.slot + 1 && this.chain.unsure.size < 1_000) this.chain.unsure.set(x.sig, { market: mkt(l), slot: x.slot }); /* (he is well again and still open: did it get lost?) */ this.asked.delete(k); } all = all.filter((x) => x.c.state === "broke"); this.stats.broke = all.length; const t = this.now(), now = new Set(all.map((x) => x.c.p.key)), items: Item[] = []; for (const k of this.waits.keys()) if (!now.has(k)) this.waits.delete(k);
    for (const f of this.closer.failing()) if (!now.has(f.key) && this.closer.sentAt(f.key) === null) this.closer.landed(f.key); // he is well again
    for (const x of all) {
      const k = x.c.p.key, w = this.waits.get(k) ?? { sinceMs: t, why: "queued" }; this.waits.set(k, w); if (!ready(x)) { if (w.why === "queued") w.why = this.closer.sentAt(k) !== null ? "sent" : "refused"; continue; }
      if (!keys.has(k)) continue; /* (he was not read again just now: one who has put money in would spoil the transaction for the others) */
      const ixs = this.closing(x.c, at); if (typeof ixs === "string") { if (w.why !== ixs) this.say(`wait:${k}`, `BROKE ${k} owes ${usd(x.c.loss)}: ${ixs}`); w.why = ixs; continue; } w.why = "queued";
      items.push({ key: k, who: k, rush: AGAIN_SLOTS, packs: true, must: true, own: true, group: "close", market: x.c.risk[0]?.market, ixs, text: `${short(k)} ${x.c.risk.map((l) => `${this.served.get(l.market)?.name ?? short(l.market)} ${l.leg.sideName} ${usd(l.notional)}`).join("+")}` });
    }
    // both kinds of transactions by what is at stake in them. Those who were refused before (each has a transaction of his own; with op 22 in smaller and smaller company) get half of the round while others wait
    const stake = new Map(all.map((x) => [x.c.p.key, x.stake])), sum = (l: bigint[]) => l.reduce((n, x) => n + x, 0n), loads = [...this.closer.pack(items).map((l) => ({ stake: sum(l.map((i) => stake.get(i.key)!)), items: l, again: l.length === 1 && this.closer.refusals(l[0].key) > 0, last: false, go: null as (() => Promise<void>) | null })), ...this.under(under, slot, most, true).map((l) => ({ stake: sum(l.list.map((x) => x.stake)), items: [] as Item[], again: l.part > 0, last: l.part === ALONE, go: () => this.sendUnder(l, slot) }))].sort((a, b) => big(b.stake - a.stake));
    const half = Math.max(1, most >> 1), again = [...loads.filter((l) => l.again && !l.last), ...loads.filter((l) => l.again && l.last)] /* (who only was in bad company goes before those who were refused alone) */, first = new Set([...loads.filter((l) => !l.again), ...again.slice(0, half)]), run = [...loads.filter((l) => first.has(l)), ...again.filter((l) => !first.has(l))].slice(0, most), wide = Math.max(2, Math.floor(this.o.cfg.perMin / 30)), crowds = this.chain.crowds, from = this.now(); this.hot = run.length + this.sent.size > 0 || [...this.asked.values()].some((x) => x.sig !== undefined);
    // (when the answers are slow the rest waits too: prices and the others must be looked at again.) A small node takes a few at a time; when it says that it is too much, the rest waits for the next round (many refusals at once would slow down all rounds after it)
    for (let i = 0; i < run.length && this.chain.crowds === crowds && (!i || this.now() - from < SEND_MS); i += wide) { const now = run.slice(i, i + wide), ours = now.filter((l) => !l.go), sending = ours.flatMap((l) => l.items); await this.soon(Promise.all([...now.map((l) => l.go?.()), sending.length ? this.closer.send(sending, slot, ours.length + 2).then(() => { for (const x of sending) if (this.closer.sentAt(x.key) !== null) this.sent.set(x.key, this.closer); }) : null])); }
  }
  /** Op 22 for him was sent long enough ago to be sent again: after 10 slots, and when the program left him alone twice later and later, unless the price has moved a tenth of a percent against him since */
  private waited(k: string, slot: number, at: bigint, side: number): boolean { const x = this.asked.get(k), d = x && x.at !== undefined ? (side === 1 ? x.at - at : at - x.at) : 0n; return !x || slot - x.slot >= AGAIN_SLOTS * (d * 1_000n >= at ? 1 : 2 ** Math.max(0, Math.min(3, x.n - 2))); }
  /** Op 22 was sent for him and nobody has read him since (the node refused the read): most likely he is closed. The others, who were not asked for yet, go first; after 40 slots he is asked for all the same */
  private unseen(k: string, slot: number): boolean { const x = this.asked.get(k), r = this.book.rows.get(k); return !!x && !!r && r.slot < x.slot + UNDER_SLOTS && slot - x.slot < BLIND_SLOTS; }
  /** What was sent and shows no effect: what became of it? What the chain does not know was lost, and the next one for that market offers a higher fee (fees.ts), on a new blockhash.
   *  Those whose op 22 shows no effect: One question for all of them, once for each transaction. Lost, or the node does not say: he is sent again now (in smaller company after three that were lost while others landed, or after six: somebody can keep an account of one of them locked). Failed there (one of the others left between the simulation and the landing): again now, half as many together.
   *  It landed: the program left him alone, and he waits longer each time */
  private async lost(slot: number): Promise<void> {
    const list = [...this.asked].filter(([, x]) => x.sig && slot - x.slot >= AGAIN_SLOTS), other = [...this.chain.unsure].filter(([, x]) => slot - x.slot >= YOUNG_SLOTS), sigs = [...new Set([...list.map(([, x]) => x.sig!), ...other.map(([s]) => s)])].slice(0, 256); if (!sigs.length) return;
    const t = this.now(), r = t < this.mute ? null : await within(LATE_MS, this.chain.call("getSignatureStatuses", (c) => c.getSignatureStatuses(sigs))).catch(() => null); if (!r && t >= this.mute) this.mute = t + MUTE_MS; /** (when everything is lost, it is hardly the company) */ const is = new Map(sigs.map((s, i) => [s, r ? r.value[i] : null])), some = !!r && r.value.some((x) => x && !x.err);
    /* each is asked for until there is an answer: none is no loss, and raises no fee. After 150 slots the node may have forgotten those that landed */ if (!r) for (const [p, x] of list) { const k = this.book.rows.get(p)?.p.legs.find(isOpen); if (k && this.chain.unsure.size < 1_000) this.chain.unsure.set(x.sig!, { market: mkt(k), slot: x.slot }); }
    for (const [s, x] of other) if (r && is.has(s)) { this.chain.unsure.delete(s); if (is.get(s) === null && slot - x.slot <= 150) this.chain.lost(x.market, slot); } else if (slot - x.slot > 150) this.chain.unsure.delete(s);
    for (const [s, k] of new Map(list.map(([p, x]) => [x.sig!, this.book.rows.get(p)?.p.legs.find(isOpen)] as const))) if (k && r && is.get(s) === null) this.chain.lost(mkt(k), slot);
    for (const [, x] of list) { const s = is.get(x.sig!); if (s === undefined) continue; if (s === null) { x.n = 1; if (r && (x.lost = (x.lost ?? 0) + (some ? 2 : 1)) >= 6) { x.lost = 0; x.part = Math.min(ALONE, x.part + 1); } /* (no answer says nothing about his company) */ } else if (s.err) { x.n = 0; x.slot = -Infinity; x.part = Math.min(ALONE, x.part + 1); } delete x.sig; }
  }
  /** op 22: the largest first, in each pool as far as its position reaches, on markets of users as far as its money does (a rest without margin is no position), as many as a transaction has room for. `most` = transactions; nothing is built here */
  private under(all: readonly Trouble[], slot: number, most: number, /** the seats were read again just now, as far as the node let us */ sure = false): Under[] {
    const { pins } = this.o.cfg, out: Under[] = [], t = this.now(), /** as the program compares them: after an Op 12 on the other side, units of one side are not units of the other */ contracts = (k: string, l: { side: number; rawBasis: bigint }) => math.worth(sideOfMarket(this.markets.get(k)!, l.side), l.rawBasis), pools = new Map<string, { id: string; name: string; pool: UnderPool; /** contracts of the pool, long above 0 */ holds: bigint; /** contracts that its money carries: 0 when it only gives back what it holds */ most: bigint; open: Map<number, Under>; /** op 23 goes first */ wait: boolean } | null>(); const loads = [0, 0, 0]; if (!pins.riskController) return out;
    const find = (k: string) => {
      const rc = this.controllers.rcs.get(k), s = this.served.get(k), f = this.prices.feeds.get(k), id = rc?.cfg.toBase58() ?? "", m = this.markets.get(k)!, own = rc?.lp ? this.book.rows.get(rc.lp.toBase58())?.p : undefined, holds = own ? sizeOf(own, m) : 0n; if (!rc || rc.version !== 8 || !own || !s || s.halted || !f || (s.push && f.ageS > SOURCE_SLOTS) || (this.shut.get(id) ?? 0) > t) return null;
      return { id, name: s.name, pool: { cfg: rc.cfg, percolator: pins.percolator, dex: pins.dex, market: s.market, lp: rc.lp!, relayCfg: s.cfg, source: s.sources[0] }, holds, most: isUserMarket(m) && m.markPrice > 0n && m.imBps > 0n ? (moneyOf(own, m) * 10_000_000_000n) / (m.markPrice * m.imBps) : 0n, open: new Map<number, Under>(), wait: this.winners.first23(k, slot) };
    };
    for (const x of all) {
      const { market: k, leg: u } = x.c.risk[0]; let p = pools.get(k); if (p === undefined) pools.set(k, (p = find(k))); const seat = this.seats.get(x.c.p), at = this.bare(x.c, k) ? this.markets.get(k)!.markPrice : this.best(k, u.side); if (!p || !seat || seat.cfg !== p.id || !this.waited(x.c.p.key, slot, at, u.side) || (sure && this.unseen(x.c.p.key, slot))) continue; const n = contracts(k, u), size = u.side === 1 ? n : -n, has = p.holds < 0n ? -p.holds : p.holds; if (!((size > 0n) !== (p.holds > 0n) && n <= has) && (has + n > p.most || p.wait)) continue; // (the pool takes his place: it gives back what it holds, or on a market of a user takes over what its money carries)
      const part = this.asked.get(x.c.p.key)?.part ?? 0, now = p.open.get(part), him = { ...x, seat, at };
      if (now && now.list.length < Math.max(1, UNDER_MOST >> part)) now.list.push(him); else if (loads[part ? (part < ALONE ? 1 : 2) : 0]++ < most) { const l: Under = { id: p.id, name: p.name, pool: p.pool, part, list: [him] }; p.open.set(part, l); out.push(l); } else continue; p.holds += size;
    } return out;
  }
  private async sendUnder(l: Under, slot: number): Promise<void> {
    const was = (k: string): { n: number; part: number; lost?: number } => this.asked.get(k) ?? { n: 0, part: 0 }, ixs = [closeUnder(this.o.cfg.pins.riskController!, l.pool, l.list.map((x) => ({ portfolio: keyOf(x.c.p.key), seat: x.seat.seat })))], text = `${l.name} ${l.list.length} below their margin: ${l.list.map((x) => `${short(x.c.p.key)} ${usd(x.c.risk[0].notional)}`).join(" ")}`; for (const x of l.list) this.asked.set(x.c.p.key, { slot, n: was(x.c.p.key).n + 1, part: was(x.c.p.key).part, lost: was(x.c.p.key).lost, at: x.at });
    const r = this.o.live ? await this.chain.fire(ixs, false, true, this.chain.fees.tip([l.pool.market.toBase58()])) : await this.chain.simulate(ixs, true); if (r.ok) { for (const x of l.list) { const a = this.asked.get(x.c.p.key); if (a) a.sig = r.sig; /* (else he is well again meanwhile) */ } this.stats.under += l.list.length; this.o.log(this.o.live ? `CLOSE ${text} | ${r.sig}` : `DRY would close ${text}`); return; }
    this.o.log(`${r.refused ? "REFUSED" : "NOT SENT"} CLOSE ${text}: ${r.code ?? ""} ${r.why}`); const all = r.refused && r.code !== null && (r.code === NO_OP || POOLWIDE(r.code)); if (all) this.shut.set(l.id, this.now() + (r.code === NO_OP ? 600_000 : 3_000));
    for (const x of l.list) if (all) this.asked.delete(x.c.p.key); else if (!r.refused) this.asked.set(x.c.p.key, { slot: -Infinity, n: 0, part: was(x.c.p.key).part }); else if (l.list.length > 1) this.asked.set(x.c.p.key, { slot: -Infinity, n: 0, part: Math.min(ALONE - 1, was(x.c.p.key).part + 1) }); else { const a = this.asked.get(x.c.p.key); if (!a) continue; a.part = ALONE; if (a.n < 3) a.slot = -Infinity; } // one of them can not be closed like this: in halves, in the next round; he alone: twice in the next round, then he waits (`waited`)
  }
  /** Op 12, or why it can not be sent */
  private closing(c: Check, slot: bigint): Item["ixs"] | string {
    const { pins } = this.o.cfg, paused = c.risk.find((l) => this.served.get(l.market)?.halted); if (paused) return `the guardian paused ${this.served.get(paused.market)!.name}`;
    const x = simulateLiquidate(c.p, this.markets, slot); if (!x.ok) return x.code === 106 ? "a price of his is too old: he is closed when it comes" : `the program would refuse: ${x.reason}`;
    for (const [k, m] of x.markets) if (m.status !== STATUS.ACTIVE && this.markets.get(k)?.status === STATUS.ACTIVE && this.served.has(k)) this.say(`end:${k}`, `ALARM closing ${c.p.key} ends the market ${this.served.get(k)!.name}: ${m.buffer === 0n ? "its buffer does not cover the debt" : "less than a thousandth of his side is left"} (a rule of the Core)`);
    return [liquidatePortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(c.p.key), markets: marketsOf(c.p).map((m) => m.market) })];
  }

  // ---- what can wait
  /** dead places, gains of ended markets, the end of an empty one, and losses that somebody's gain waits for */
  private async tidy(slot: number): Promise<void> {
    const { percolator, dex } = this.o.cfg.pins, at = BigInt(slot) + 1n, out: Item[] = [], due = new Set<string>(), room = this.chain.room("cleanup"), name = (k: string) => this.served.get(k)?.name ?? short(k), ready = (k: string) => this.work.ready(k, slot) && !this.sent.has(k);
    const ended = new Set<string>(), lost = new Set<string>(), poor = new Map<string, bigint>(), lps = new Set([...this.controllers.rcs.values()].map((x) => x.lp?.toBase58())); // markets that wind down or are resolved; with a side that is worth no contract any more (nobody can open there until it is cleared: not left to the budget); that can not pay the gains somebody waits for (a pool does not wait: its gains are the losses of the others, and it has money of its own)
    const gains = new Map<string, bigint>(), waits = new Map<string, bigint>(), rows = this.here(); for (const { p } of rows) if (!lps.has(p.key)) for (const l of p.legs) { const k = mkt(l), m = this.markets.get(k), u = m ? unsettledPnl(m, l) : 0n; if (u > 0n) gains.set(k, (gains.get(k) ?? 0n) + u); if (l.posPnl + u > 0n) waits.set(k, (waits.get(k) ?? 0n) + l.posPnl + u); }
    for (const k of this.served.keys()) { const m = this.markets.get(k); if (!m) continue; if (m.status !== STATUS.ACTIVE) ended.add(k); else { if (frozen(m)) lost.add(k); const x = shortOf({ ...m, totalPosPnl: m.totalPosPnl + (gains.get(k) ?? 0n) }); if (x > 0n && (waits.get(k) ?? 0n) >= DOLLAR && !this.falling(k, m)) poor.set(k, x); } }
    const push = (k: string, ixs: Item["ixs"], text: string, market?: string) => { due.add(k); if (ready(k) && out.length < TIDY) out.push({ key: k, who: k, ...(market ? { market } : {}), ixs, group: "tidy", own: true, text }); }, refresh = (p: Pfl) => refreshPortfolio(percolator, { dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((m) => m.market) });
    const losers: { p: Pfl; loss: bigint; on: string }[] = [];
    if (ended.size || lost.size || poor.size) for (const { p } of rows) {
      if (p.legs.some((l) => ended.has(mkt(l)) || lost.has(mkt(l)))) {
        const pays = p.legs.filter((l) => !isOpen(l) && l.rawBasis === 0n && this.markets.get(mkt(l))?.status === STATUS.RESOLVED); if (pays.length) { if (room) { push(p.key, pays.map((l) => claimResolved(percolator, { market: l.market, portfolio: keyOf(p.key), place: l.index })), `CLAIM of ${short(p.key)}`); this.stats.claimed++; } continue; }
        const c = check(p, this.markets, at), dead = deadLegs(c, this.markets).filter((l) => room || lost.has(mkt(l))); if (c.state !== "broke" && dead.length) { push(p.key, [refresh(p), ...dead.map((l) => clearDeadLeg(percolator, { market: l.market, portfolio: keyOf(p.key) }))], `CLEAR ${dead.map((l) => name(mkt(l))).join("+")} of ${short(p.key)}`, dead.map(mkt).find((k) => lost.has(k))); this.stats.cleared++; continue; }
      }
      if (this.now() - (this.refreshMs.get(p.key) ?? -Infinity) >= REFRESH_MS) for (const l of p.legs) { const k = mkt(l), u = poor.has(k) ? unsettledPnl(this.markets.get(k)!, l) : 0n; if (-u >= DOLLAR) losers.push({ p, loss: -u, on: k }); }
    }
    if (this.chain.room("refresh")) for (const { p, loss, on } of losers.sort((a, b) => big(b.loss - a.loss))) { // the largest losses first, until they are enough
      const need = poor.get(on)!; if (need <= 0n || due.has(p.key) || out.length >= TIDY || !ready(p.key) || !check(p, this.markets, at).after) continue; push(p.key, [refresh(p)], `REFRESH ${short(p.key)} loss ${usd(loss)}`); poor.set(on, need - loss); this.refreshMs.set(p.key, this.now()); this.stats.refreshed++;
    }
    for (const k of ended) {
      const m = this.markets.get(k)!, key = `m:${k}`; if (m.status !== STATUS.WINDDOWN || m.activeLegs || m.oiLong || m.oiShort || m.rawBasisLong || m.rawBasisShort) { this.alarms.delete(key); continue; }
      if (m.realizedPool < m.totalPosPnl) { this.alarms.set(key, `${name(k)} can be resolved, but its pool pays only ${usd(m.realizedPool)} of ${usd(m.totalPosPnl)} gains: a person decides`); continue; } if (room && this.work.ready(key, slot)) { out.push({ key, ixs: [resolveMarket(percolator, { market: keyOf(k) })], group: "tidy", own: true, text: `RESOLVE ${name(k)}` }); this.stats.resolved++; }
    }
    for (const [k, b] of this.sent) if (b === this.work && !due.has(k) && (this.book.rows.get(k)?.slot ?? Infinity) > (b.sentAt(k) ?? -1)) { b.landed(k); this.sent.delete(k); } for (const k of this.refreshMs.keys()) if (!this.book.rows.has(k)) this.refreshMs.delete(k); for (const k of this.alarms.keys()) if (!ended.has(k.slice(2))) this.alarms.delete(k);
    if (out.length) await this.soon(this.work.send(out, slot, 6).then(() => { this.controllers.soon(); for (const i of out) if (i.who && this.work.sentAt(i.key) !== null) this.sent.set(i.key, this.work); }));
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
    const undone = this.undone.late(t, this.chain.slot), work = undone.filter((x) => !x.small), fail = this.chain.failed, raised = this.chain.fees.raised(), named = (k: string) => this.served.get(k)?.name ?? short(k);
    if (since > 15) bad.push(`no round worked for ${since} s: ${this.stats.lastError}`); if (this.unix !== null && t - this.clockMs > 60_000) bad.push("the cluster (or the node) has stood still for a minute");
    if (this.registry.stats.scanFails && !this.registry.stats.scans) bad.push("the launcher records were never read: launched markets are not found"); if (this.book.badSinceMs !== null && t - this.book.badSinceMs > 120_000) bad.push(`the seats could not be listed for ${Math.round((t - this.book.badSinceMs) / 1000)} s`);
    if (this.book.gaps.length) warn.push(`the lists of accounts do not name everybody: positions on ${this.book.gaps.slice(0, 3).map((k) => this.served.get(k)?.name ?? short(k)).join("/")} belong to somebody we do not know`);
    if (this.lamports !== null) { if (this.lamports < (this.o.critLamports ?? 1e8)) bad.push(`the keeper key has only ${sol} SOL`); else if (this.lamports < (this.o.warnLamports ?? 5e8)) warn.push(`the keeper key has ${sol} SOL left`); }
    bad.push(...Undone.say(work, named)); warn.push(...Undone.say(undone.filter((x) => x.small), named).map((x) => `${x}: next to nothing is at stake there`)); if (work.length && fail) bad.push(`nothing was taken for ${Math.round((t - fail.sinceMs) / 1000)} s (${fail.n} tries): ${fail.why.slice(0, 120)}`);
    if (raised.length) warn.push(`transactions get lost: ${raised.length} market(s) with a higher priority fee, first ${named(raised[0].market)} ${raised[0].fee} of at most ${this.chain.fees.most} (${raised[0].lost} lost)`);
    const late = [...this.waits].filter(([, w]) => t - w.sinceMs > 30_000); if (late.length) (late.some(([, w]) => /^(queued|sent|refused)$/.test(w.why)) ? bad : warn).push(`${late.length} broke for more than 30 s, first ${short(late[0][0])}: ${late[0][1].why}`);
    const old = [...this.prices.alarms].filter(([k]) => open(k)); for (const [k, why] of old.slice(0, 3)) warn.push(`price of ${this.served.get(k)?.name ?? short(k)}: ${why}`); if (old.length > 3) warn.push(`and ${old.length - 3} more prices`); if (this.over.length) bad.push(this.missed(this.over)); bad.push(...[...this.drains.falling.values()].slice(0, 3)); bad.push(...[...this.ice].filter(([, since]) => t - since >= FROZEN_MS).slice(0, 3).map(([k]) => this.iced(k))); warn.push(...[...this.drains.unlocked.values()].slice(0, 3)); const load = this.load(), safe = safeLoad(this.o.cfg.perMin); if (load > safe) bad.push(`more seats than this keeper can close in time when all fall together: ${load} transactions, ${safe} with ${this.o.cfg.perMin} requests a minute. Give it more, or a second keeper some of the markets`);
    for (const x of [...this.cranks.failing().filter((f) => open(f.key)), ...this.closer.failing()].slice(0, 3)) warn.push(`${short(x.key)} failed ${x.fails} times: ${x.why}`); if (this.closedDex === false) warn.push(OPEN); warn.push(...this.alarms.values(), ...[...this.winners.over.values()].slice(0, 3));
    return { code: (bad.length ? 2 : warn.length ? 1 : 0) as 0 | 1 | 2, reasons: [...bad, ...warn].slice(0, 12),
      /** the format that the price servers' own check uses too: `what` is kind/address, the longest first */ undone: { code: work.length ? 2 : 0, slots: work[0]?.slots ?? 0, count: work.length, work: work.slice(0, 20).map(({ what, market, slots }) => ({ what, market, slots })) }, fees: { first: this.chain.fees.first, most: this.chain.fees.most, lost: this.chain.fees.lost, raised: raised.slice(0, 10) },
      rules: "rewrite-v1", keeper: "launch", mode: this.o.live ? "live" : "dry", uptimeSec: Math.round((t - this.stats.startMs) / 1000), slot: this.chain.slot, rounds: this.stats.rounds, roundsFailed: this.stats.failed, roundMs: this.stats.roundMs,
      markets: { served: this.served.size, cut: this.cut, waiting: this.registry.stats.waiting, refused: this.registry.stats.refused, withPositions: [...this.served.keys()].filter(open).length }, seats: { known: this.stats.portfolios, broke: this.stats.broke, belowMargin: this.stats.under, closed: this.stats.closed, cleared: this.stats.cleared, claimed: this.stats.claimed, resolved: this.stats.resolved, refreshed: this.stats.refreshed },
      controllers: { ...this.controllers.stats }, payouts: { ...this.payouts.stats }, stops: { ...this.winners.stats }, prices: { watched: this.watch !== null, cranksAtOnce: this.stats.told, ...this.watch?.stats }, cranks: n(this.cranks), closings: n(this.closer), work: n(this.work), rpc: { perMinute: this.chain.perMinute, crowded: this.chain.rate === null ? null : Math.round(this.chain.rate * 60), budget: this.o.cfg.perMin, fill: Number(this.chain.bucket.fill.toFixed(2)), partsFailed: this.stats.parts, calls: { ...this.chain.calls } }, lamports: this.lamports };
  }
}
