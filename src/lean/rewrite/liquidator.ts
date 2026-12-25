/**
 * rewrite/liquidator.ts — who is refreshed, taken over and closed, in which order (design: docs/lean-keeper-rewrite.md). The arithmetic is the program's own (plan.ts on vendor/core2); the program judges every plan again.
 *
 *   takeover (Op 15)   positions below their maintenance margin go to one of our takeover portfolios at the mark, for a fee. Nobody who can still pay is closed
 *   liquidate (Op 12)  only a portfolio that owes more than it has free
 *   losers first       before either, if refreshing others (Op 10) pays the trader a gain that saves him, that is done, WAIT_SLOTS at most
 * What is not urgent is in tidy.ts.
 *
 * ONE ROUND (`act`), without waiting for anything: what has landed (flights.ts) -> what each trader needs (`jobs`) -> in which order (schedule.ts: the time each has left, and what is lost without him) -> into the transactions of
 * this round (`Loads`, pack.ts) -> handed over beside the rounds. One takeover brings a trader back to his margin; then he has the whole time again. So nobody needs a place in every round, and what limits us is the number of
 * traders that fit into the transactions of the time they have: 16 in one.
 *
 * TWO CLASSES: the markets of the manifest ("ours") and those that users launched. Anybody can make the second kind, trade in it and stop its price, so nothing of it may stand in the way of the first: takeover portfolios of their
 * own, a purse of their own, at most `userCap` in one market. Ours come first with what they need to be in time; users' markets get what is left of the round, and one transaction in eight in any case.
 * The keeper never starts the wind-down of a market of the manifest. Of any other it does, when that market's old price blocks the closing of a portfolio that is broke on a market of the manifest (or, for a market that nobody
 * serves, on any market here).
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { MAX_LEGS, STATUS, simulateLiquidate, startWindDown } from "./vendor/core2/index.js";
import type { Batcher } from "./batch.js";
import { Book, type Row } from "./book.js";
import type { Chain } from "./chain.js";
import type { Bucket, MarketBudgets } from "./budget.js";
import { errText, isOpen, keyOf, mkt, type Pfl } from "./core.js";
import { Flights, stamp, type Bring, type Kind, type Member, type Parcel } from "./flights.js";
import { CloseBatch, RefreshBatch, TakeBatch, costOf, type Env, type TakePart } from "./pack.js";
import { FAR, check, freeCapital, inTrouble, moved, notionalOf, rescue, savedBy, slotsLeft, weightOf, youngAt, type Check, type Markets, type RiskLeg, type Want } from "./plan.js";
import type { FeedPrice } from "./prices.js";
import type { Pins, Served } from "./registry.js";
import { schedule } from "./schedule.js";
import { Tidy, nameOf } from "./tidy.js";

export interface LiquidatorOptions {
  pins: Pins; chain: Chain; batch: Batcher; budgets: MarketBudgets; payer: PublicKey; /** all takeover portfolios */ takers: PublicKey[]; /** those of them that serve the markets of users */ userTakers: ReadonlySet<string>; /** what the markets of users may cost */ userPurse: Bucket; live: boolean; now: () => number; log: (l: string) => void;
  /** most of our money at the mark on one market that a user launched (quote atoms) */ userCap: bigint;
}
export interface Round {
  markets: Markets; served: ReadonlyMap<string, Served>; /** the bank of our part of this round's read */ slot: number; feeds: ReadonlyMap<string, FeedPrice>; book: Book; /** are the markets of users acted on in this round? */ users: boolean;
  /** transactions that the budget has for this round now */ most: number; /** the same without what users' markets have cost: for those of ours who have to be served now */ own: number; /** how many slots a round takes */ slots: number;
}
/** what one trader needs now. `refresh`: whose refresh pays him the gain that he waits for */
interface Job { k: string; c: Check; kind: Kind; weight: number; left: number; cost: number; /** it may no longer be right two price steps on */ edge: boolean; own: boolean; /** see schedule.ts */ rank?: number; refresh: string[]; /** only a little is missing: he is served when there is room */ early: boolean; /** and only because he was served a moment ago: whatever the others leave free is his, budget or not */ again?: boolean; tried?: boolean }

const /** a trader waits so long for those who owe him a gain, and after how many slots he may wait again */ WAIT_SLOTS = 40, WAIT_AGAIN = 150, /** with less time than this nobody waits for anything */ HURRY = 40, /** a gain that only keeps somebody is asked for this often */ PART_SLOTS = 25,
  /** a plan on an account that is older than this is not held against its owner */ FRESH_SLOTS = 4, /** an account that should show what we did is waited for so long */ SHOW_SLOTS = 25;
/** he is taken over once this share (1/20) of his margin is missing, or after so many slots, or at once when there is room: not for every step of the price */
const RIPE = 20n, /** the same while there is no crowd */ RIPE_CALM = 30n, RIPE_SLOTS = 20, /** more than this share of the budget is saved up: nobody waits */ PLENTY = 0.5;
/** steps of the price that a plan has to stand to travel with many */ const STEPS = 3, EDGE = 4;
/** money of a takeover portfolio that is left out of a plan, in 1/10000: prices move until it lands. And after it was not enough */ const KEEP = 300n, KEEP_AGAIN = 1_000n;
/** so many that do not fit into a transaction any more, and it is full */ const LONG = 4;
/** in one round: gains worked out, traders tried for a transaction */ const RESCUES = 40, TRIES = 4_000, WORK_MS = 250;
/** one transaction in so many for users' markets, when ours need all */ const THEIRS = 8;
/** the last place in our portfolios for users' markets goes to nobody with less than a quarter of this */ const PLACE = 1_000_000_000;
const /** markets of users that a read of ours has at most, because traders in trouble on ours are there too */ OTHERS = 24, TIDY = 6, /** for whom nothing could be done for so long the rounds are not made faster any more */ HOT_MS = 30_000, ALARM_MS = 6_000;
/** a user's relay that takes only a very young or a very sure price can be left without one at will: we buy nothing there */ const MIN_SOURCE_AGE = 30n, MIN_CONF_BPS = 50n;
/** after a start we do not know what is still on its way: so much less is bought on users' markets until it is dead */ const START_SLOTS = 300; /** so much of the purse of users' markets is kept for the others when one market needs more than its part */ const KEPT = 0.5, USED_UP = "its market has used up its transactions for now";
/** a loss or a gain below this on our markets does not make the work ours, if he has positions on users' markets too */ const DOLLAR = 1_000_000n;
const usd = (x: bigint) => `$${(Number(x) / 1e6).toFixed(2)}`, short = (k: string) => `${k.slice(0, 6)}…`, laneKey = (k: string, own: boolean): string => `${k}:${own ? 0 : 1}`;
/** while somebody makes transactions fail those of like weight travel together: whoever has $2 at stake cannot hold back those with $1,000 */ const alike = (a: number, b: number): boolean => Math.max(a, b) <= 16 * Math.max(1, Math.min(a, b));
/** the part of its margin that is missing on his position there */ const lacks = (c: Check, market: string): number => { const l = c.risk.find((x) => x.market === market); return l ? 0.001 + Number(l.short) / Math.max(1, Number(l.mm)) : 0; };
const holds = (p: Pfl, market: string, side?: number): boolean => p.legs.some((l) => mkt(l) === market && isOpen(l) && (side === undefined || l.side === side));

export class Liquidator {
  readonly stats = { portfolios: 0, inTrouble: 0, broke: 0, held: 0, unknown: 0, unserved: 0, late: 0, takeovers: 0, liquidations: 0, refreshes: 0, saves: 0, cleared: 0, resolved: 0, claimed: 0, holding: 0, freeTakeover: "0", freeTakeoverUser: "0" };
  /** something is urgent: the next round comes at once. On our own markets, and on those of users */ hot = false; hotUser = false;
  /** there is more urgent work than one round has transactions for */ crowd = false; /** how many need something now */ private waiting = 0;
  /** requests that a round needs now: the read and the prices, and when somebody is in trouble a transaction, a blockhash or the fates */
  get needs(): number { return this.waiting ? (this.crowd ? 8 : 4) : 2; }
  /** portfolio -> since when it is in trouble without being served, and why nothing was done yet */
  readonly risk = new Map<string, { sinceMs: number; slot: number; why: string; text: string; own: boolean }>();
  readonly alarms = new Map<string, string>(); /** the same about markets of users */ readonly userAlarms = new Map<string, string>();
  readonly flights: Flights; readonly tidy: Tidy;
  /** by laneKey: since when he waits for a gain, and when it was last asked for */ private readonly waits = new Map<string, { from: number; sent: number }>(); private readonly said = new Map<string, number>(); /** by laneKey: when it was found that his gains do not save him */ private readonly vain = new Map<string, number>();
  /** who has urgent work on our own markets, or something under way there: users' work leaves him alone */ private front: ReadonlySet<string> = new Set(); /** since when something is missing on his positions on users' markets, or was done about it last */ private readonly aside = new Map<string, number>(); /** the order of the last round: who is read first */ private next: string[] = [];
  /** portfolios of ours that take nothing more until what is on its way there has shown, because somebody needs a place in them for a new market: only then is it known which markets they have, and one that is in use all the time would never get there */
  private clear: ReadonlySet<string> = new Set(); /** who found no such place in this round. `at`: the portfolio that holds others of his positions */ readonly asks: { own: boolean; places: string[]; at: string | null }[] = [];
  private owed = 0; /** ours, users' */ private readonly turn = [false, false]; private start: number | null = null; private readonly beside = new Set<Promise<void>>();
  private readonly manifest: ReadonlySet<string>; /** our takeover portfolios */ readonly mine: ReadonlySet<string>;

  constructor(private readonly o: LiquidatorOptions) {
    this.manifest = new Set(o.pins.official.map((x) => x.market.toBase58())); this.mine = new Set(o.takers.map((k) => k.toBase58())); this.flights = new Flights({ chain: o.chain, live: o.live, now: o.now, log: o.log, theirs: () => { o.userPurse.take(); o.chain.theirs(1); } });
    this.tidy = new Tidy({ pins: o.pins, chain: o.chain, batch: o.batch, budgets: o.budgets, now: o.now, once: (a, b, c) => this.once(a, b, c), alarms: (own) => (own ? this.alarms : this.userAlarms), on: (own) => this.on(own) });
  }
  private alarmsOf(taker: string): Map<string, string> { return this.o.userTakers.has(taker) ? this.userAlarms : this.alarms; }
  private once(key: string, line: string, everyMs = 120_000): void { const t = this.o.now(), at = this.said.get(key); if (at !== undefined && t - at < everyMs) return; this.said.set(key, t); this.o.log(line); if (this.said.size > 5_000) this.said.clear(); }
  /** runs beside the rounds; `quiet` waits for it */
  private go(p: Promise<void>): void { const q: Promise<void> = p.catch((e) => { this.o.log(`WARNING ${errText(e).slice(0, 160)}`); }).finally(() => { this.beside.delete(q); }); this.beside.add(q); }
  async quiet(): Promise<void> { while (this.beside.size) await Promise.all(this.beside); }

  /** the markets of one class: the manifest's, or all others */
  private on(own: boolean): (k: string) => boolean { return (k) => this.manifest.has(k) === own; }
  /** Is this work ours? A takeover: when a position on ours can be taken. A closing: when he has a loss on ours. A gain: when it is one on ours that keeps him. A dollar of it at least, unless he has nothing on
   *  users' markets: a little BTC in a stranger's portfolio makes nothing ours */
  private own(r: Pick<Round, "markets">, c: Check): boolean {
    const ours = this.on(true), counts = (x: bigint) => x >= DOLLAR || (x > 0n && c.p.legs.every((l) => ours(mkt(l)))); if (c.state === "takeover") return c.risk.some((x) => ours(x.market));
    if (c.state === "broke") return counts([...c.losses].reduce((n, [k, x]) => (ours(k) ? n + x : n), 0n)) || c.p.legs.every((l) => ours(mkt(l))); if (c.state === "unknown") return c.p.legs.some((l) => ours(mkt(l)));
    return counts(savedBy(c, r.markets, ours));
  }

  /** what the next read has to contain. `first`: for our own requests, with the markets of those in trouble. `more`: the same for users' markets, at most `most`. `rest`: everybody else, whoever was read longest ago first.
   *  First those whose account must show what we did or what they did, then who is served next, then who is in trouble and was not read for a while, then those near it by what is at stake */
  wants(r: Pick<Round, "markets" | "served" | "book" | "users">, most: number): { first: PublicKey[]; more: PublicKey[]; rest: PublicKey[] } {
    const first = new Set<string>(), more = new Set<string>(), other = new Set<string>(), ours = this.on(true), rows = r.book.on(new Set(r.served.keys())), now = this.o.chain.slot, place = new Map(this.next.map((k, i) => [k, i])), air = new Set([...this.flights.who(true), ...this.flights.who(false)]), urgent = (k: string) => this.risk.has(k) || place.has(k) || air.has(k) || this.tidy.flies(k);
    for (const f of this.flights.list) if (f.taker) (f.own ? first : more).add(f.taker);
    const need = rows.filter((x) => urgent(x.p.key) || this.flights.since(x.p.key) > x.slot || Book.near(x.p, r.markets)).map((x) => { const k = x.p.key, at = place.get(k) ?? Infinity; return { x, k, mine: x.p.legs.some((l) => ours(mkt(l))), at, rank: air.has(k) || this.flights.since(k) > x.slot ? 0 : at < 48 ? 1 : urgent(k) && now - x.slot >= SHOW_SLOTS ? 2 : urgent(k) ? 4 : 3 }; });
    const by = (own: boolean) => { const stake = new Map(need.map((y) => [y.k, Number(weightOf(y.x.p, r.markets, this.on(own)))])); return (a: (typeof need)[number], b: (typeof need)[number]) => a.rank - b.rank || (a.at === b.at ? 0 : a.at - b.at) || stake.get(b.k)! - stake.get(a.k)! || (a.k < b.k ? -1 : 1); };
    for (const { x, k } of need.filter((y) => y.mine).sort(by(true))) { first.add(k); if (this.risk.get(k)?.own) for (const l of x.p.legs) if (!ours(mkt(l))) other.add(mkt(l)); } for (const k of [...other].slice(0, OTHERS)) first.add(k);
    if (r.users) for (const { x, k } of need.filter((y) => !y.mine).sort(by(false))) { if (more.size >= most) break; more.add(k); if (this.risk.has(k)) for (const l of x.p.legs) if (!r.served.has(mkt(l))) more.add(mkt(l)); }
    const rest = rows.filter((x) => !first.has(x.p.key) && !more.has(x.p.key) && (r.users || x.p.legs.some((l) => ours(mkt(l))))).sort((a, b) => a.readMs - b.readMs); return { first: [...first].map(keyOf), more: [...more].map(keyOf), rest: rest.map((x) => keyOf(x.p.key)) };
  }

  /** the bank in which something sent now can land */
  private bank(r: Round): bigint { return BigInt(Math.max(r.slot, this.o.chain.slot)) + 1n; }
  private checks(r: Round): Map<string, Check> {
    const out = new Map<string, Check>(), slot = this.bank(r);
    for (const x of r.book.on(new Set(r.served.keys()))) { try { out.set(x.p.key, check(x.p, r.markets, slot)); } catch { /* two market numbers for one address: the read is torn; the next one tells */ } }
    return out;
  }

  /** One round on fresh reads: decides, and hands over beside the rounds */
  act(r: Round): void {
    const s = this.stats, row = (k: string) => r.book.rows.get(k); this.start ??= r.slot; this.flights.watch(row, Math.max(r.slot, this.o.chain.slot)); this.tidy.watch(r); const all = this.checks(r);
    s.portfolios = all.size; s.inTrouble = s.broke = s.held = s.unknown = s.unserved = s.holding = 0; s.takeovers = this.flights.stats.took; s.liquidations = this.flights.stats.closed; s.saves = this.flights.stats.refreshed; Object.assign(s, this.tidy.stats);
    for (const c of all.values()) { if (inTrouble(c)) s.inTrouble++; if (c.state === "broke") s.broke++; else if (c.state === "held") s.held++; else if (c.state === "unknown") { s.unknown++; this.once(`unknown:${c.p.key}`, `WARNING ${c.p.key} cannot be judged: ${c.why}`, 600_000); } }
    for (const k of this.risk.keys()) { const c = all.get(k); if (!c || !inTrouble(c)) this.risk.delete(k); } for (const [k, x] of this.waits) if (r.slot - x.from >= WAIT_AGAIN) this.waits.delete(k); for (const [k, x] of this.vain) if (r.slot - x >= PART_SLOTS) this.vain.delete(k);
    this.hot = this.flights.any(true); this.hotUser = this.hot || this.flights.any(false);
    const why = new Map<string, string>(), shift: [Markets, Markets] = [moved(r.markets, STEPS), moved(r.markets, -STEPS)];
    const mine = this.jobs(r, true, all, why, shift), own = mine.filter((x) => !x.early); for (const [k, c] of all) { if (c.state === "takeover" && c.risk.some((l) => !this.manifest.has(l.market))) this.aside.set(k, Math.max(this.aside.get(k) ?? r.slot, this.flights.landed(k, false))); else this.aside.delete(k); } for (const k of this.aside.keys()) if (!all.has(k)) this.aside.delete(k);
    this.front = new Set([...mine.filter((x) => r.slot - (this.aside.get(x.k) ?? r.slot) < WAIT_SLOTS || !(this.flights.refused(x.k, true) >= this.aside.get(x.k)! || /^no takeover/.test(this.risk.get(x.k)?.why ?? ""))).map((x) => x.k), ...this.flights.who(true)]); /* (when something was refused for him there meanwhile, whoever is to blame, or nothing can be done for him, his positions on users' markets do not wait longer than this: a rival, or he himself, can bring it about that he is never served on ours. Whoever only stands in the queue waits, or he would take the places of others in both) */ const others = r.users && this.o.userPurse.level >= 1 ? this.jobs(r, false, all, why, shift) : [], theirs = others.filter((x) => !x.early);
    const tie = (a: Job, b: Job) => (a.k < b.k ? -1 : 1), a = schedule(own, Math.max(1, r.own), r.slots, tie), n = Math.max(1, r.most, Math.min(r.own, Math.ceil(a.must))), b = schedule(theirs, n, r.slots, tie), cost = (l: readonly Job[]) => l.reduce((x, y) => x + y.cost, 0), purse = Math.floor(this.o.userPurse.level), load = new Loads(this, this.o, { ...r, most: n }, this.bank(r), why);
    // users' markets: one transaction in THEIRS in any case (it is saved up), and of what ours do not need now as much as ours get
    if (r.users) this.owed = theirs.length ? Math.min(Math.max(1, n / 2), this.owed + n / THEIRS) : 0; const sure = theirs.length ? Math.min(Math.floor(this.owed + 1e-9), n, purse) : 0, need = Math.min(n - sure, Math.max(Math.ceil(a.must), Math.ceil((n - sure) / 2)));
    load.fill(a.order, theirs.length ? need : n, n); const had = load.count; load.fill(b.order, Math.min(purse, n - had), n); if (load.count > had) this.owed = Math.max(0, this.owed - (load.count - had)); if (theirs.length && load.count < n) load.fill(a.order.filter((x) => !load.done.has(x)), n - load.count, n);
    if (load.count < n && this.o.userPurse.fill > KEPT) load.fill(b.order.filter((x) => !load.done.has(x)), Math.min(purse - load.theirs, n - load.count), n, true); // (nobody else needs it, so a market may use more than its part. Half of the purse stays for the others)
    // of whom only a little is missing: into what is not full, and into more of them when there is plenty; the sooner it is done, the less he loses
    const crowded = this.o.chain.rate !== null, spare = !crowded && this.o.chain.bucket.fill > PLENTY, soon = (l: readonly Job[]) => l.filter((x) => x.early).sort((x, y) => y.weight / y.cost - x.weight / x.cost || tie(x, y)); const again = (l: readonly Job[]) => soon(l).filter((x) => x.again); const room = crowded ? 0 : n - load.count; load.fill(again(mine), room, n); load.fill(again(others), Math.max(0, Math.min(purse - load.theirs, room, n - load.count)), n); load.fill(soon(mine).filter((x) => !load.done.has(x)), spare ? n - load.count : 0, n); load.fill(soon(others).filter((x) => !load.done.has(x)), spare ? Math.min(purse - load.theirs, n - load.count) : 0, n);
    for (const p of load.parcels()) { if (p.kind === "refresh") for (const m of p.members) for (const o of [true, false]) { const w = this.waits.get(laneKey(m.who, o)); if (w && p.own === o) w.sent = r.slot; } this.go(this.flights.send(p)); }
    this.clear = this.room(r); this.next = [...a.order, ...b.order].filter((x) => !load.done.has(x)).map((x) => x.k); this.waiting = own.length + theirs.length; this.crowd = cost(own) + cost(theirs) > n; s.late = a.late.length + b.late.length; s.unserved = this.next.length;
    this.note(r, all, why); this.holdings(r);
    const rest = Math.min(TIDY, n - load.count), taken = new Set([...mine.map((x) => x.k), ...others.map((x) => x.k), ...this.flights.who(true), ...this.flights.who(false), ...this.flights.list.map((f) => f.taker ?? "")]);
    if (rest > 0) this.go((async () => { await this.tidy.send(r, this.tidy.plan(r, true, all, taken), rest, true); if (r.users) await this.tidy.send(r, this.tidy.plan(r, false, all, taken), Math.min(rest, purse - 4), false, this.o.userPurse); })());
  }

  /** what everybody of one class needs now */
  private jobs(r: Round, own: boolean, all: ReadonlyMap<string, Check>, why: Map<string, string>, shift: readonly Markets[]): Job[] {
    const out: Job[] = [], on = this.on(own), slot = this.bank(r), rows = [...all.values()], busy = new Set([...this.flights.who(own, "take"), ...this.flights.who(own, "close")]), paying = this.flights.who(own, "refresh"), started = performance.now(), wait = (k: string) => this.waits.get(laneKey(k, own));
    const list = rows.filter((c) => (inTrouble(c) || c.state === "held" || c.collects) && (this.own(r, c) === own || (!own && c.state === "takeover" && c.risk.some((x) => on(x.market)))) && (own || !this.front.has(c.p.key))).map((c) => ({ c, k: c.p.key, trouble: inTrouble(c), weight: Number(weightOf(c.after ?? c.p, r.markets, on)), left: c.state === "broke" ? 0 : Math.min(c.melts, slotsLeft(c.after ?? c.p, r.markets, on)) }));
    const ripe = this.crowd ? RIPE : RIPE_CALM, placed = new Set([...this.mine].filter((k) => this.o.userTakers.has(k) !== own).flatMap((k) => r.book.rows.get(k)?.p.legs.filter(isOpen).map((l) => `${mkt(l)}:${l.side}`) ?? []));
    list.sort((a, b) => Number(b.trouble) - Number(a.trouble) || a.left - b.left || b.weight - a.weight || (a.k < b.k ? -1 : 1)); let rescues = 0;
    for (const { c, k, trouble, weight, left } of list) try {
      if (this.flights.busy(k, own) ?? (this.mine.has(k) && this.flights.into(k, r.book.rows.get(k)?.slot ?? 0).length)) { why.set(k, paying.has(k) ? "its gain is on its way" : "a transaction of ours is on its way"); continue; } const seen = r.book.rows.get(k)!.slot, since = this.flights.since(k, own); if (seen < since && r.slot - since < SHOW_SLOTS) { why.set(k, "is read again"); continue; }
      const job = (kind: Kind, cost: number, refresh: string[] = []): Job => { const size = this.flights.size(k, kind, own), edge = kind === "take" ? !shift.every((mk) => { const x = check(c.p, mk, slot); return x.state === "takeover" && c.risk.every((l) => x.risk.some((y) => y.market === l.market)); }) : kind === "close" && !shift.every((mk) => check(c.p, mk, slot).state === "broke"); return { k, c, kind, weight, left, cost: Math.max(cost, 1 / (edge ? Math.min(EDGE, size) : size)), edge, own, refresh, early: false }; };
      // losers first: they and he in one transaction, because the market pays his gain whole or not at all, at the price of that moment
      const w = wait(k), helps = c.collects || c.gains.length > 0, may = helps && r.slot - (this.vain.get(laneKey(k, own)) ?? -Infinity) >= PART_SLOTS && (trouble ? (!w || r.slot - w.from <= WAIT_SLOTS) && (c.state === "broke" || left > HURRY) : !w || r.slot - w.sent >= PART_SLOTS);
      if (may) {
        const over = rescues++ >= RESCUES || performance.now() - started > WORK_MS; if (over && (!trouble || c.state === "broke")) { why.set(k, "its gain is looked at"); continue; } // (too many of them in this round: whoever can wait does, whoever is in trouble is taken over without it)
        const x = over ? { saved: false, refresh: [] } : rescue(c, rows, r.markets, slot, (q) => !busy.has(q), own ? undefined : () => true); // (whose refresh is on its way counts, and is not sent again)
        if (x.saved || (c.state === "held" && x.refresh.length > 0)) { if (!w || !trouble) this.waits.set(laneKey(k, own), { from: w?.from ?? r.slot, sent: -Infinity }); const go = x.refresh.filter((q) => !paying.has(q)); why.set(k, "its gain is on its way"); if (go.length || !x.refresh.length) out.push(job("refresh", costOf("refresh", c.p.legs.length) * (go.length + 1), go)); continue; } if (!over && trouble && (c.state !== "broke" || c.unpaid > 0n) && c.gains.some((m) => !r.book.knows(m))) { this.waits.set(laneKey(k, own), { from: w?.from ?? r.slot, sent: w?.sent ?? -Infinity }); why.set(k, "not everybody who may owe its gain is known yet"); continue; } if (!over) this.vain.set(laneKey(k, own), r.slot);
      }
      if (!trouble) continue; if (c.state === "broke") { out.push(job("close", costOf("close", c.p.legs.length))); continue; }
      if (this.mine.has(k) && ![...this.mine].some((q) => q !== k && this.o.userTakers.has(q) !== own)) { why.set(k, "it is one of our own takeover portfolios, and there is no other: add capital to it"); continue; } // (else another one of ours takes over from it, as from anybody)
      const { wants, no } = this.positions(r, own, c); if (!wants.length) { why.set(k, no); continue; }
      const at = this.risk.get(k), long = (from: number) => !!at && r.slot - from >= RIPE_SLOTS, early = left > HURRY && !this.flights.struck(k, own) && !c.risk.some((l) => l.short * ripe >= l.mm || (!placed.has(`${l.market}:${l.leg.side}`))) /* (the first one on a side gets it its place in a portfolio of ours: nobody else can be taken over there until that has landed) */ && !long(Math.max(at?.slot ?? 0, this.flights.landed(k))); if (early) why.set(k, "a little below its margin: it is taken over when more is missing");
      const take = job("take", costOf("take", c.p.legs.length, wants.length)), lost = c.risk.reduce((n, l) => n + Number(l.short) ** 2 / Math.max(1, Number(l.mm)), 0); out.push({ ...take, rank: (lost / take.cost) * Math.max(1, (r.slot - Math.max(at?.slot ?? r.slot, this.flights.landed(k))) / RIPE_SLOTS) ** 4 /* (after 20 slots he comes up quickly, but crumbs never before somebody large) */, early, again: early && !!at && long(at.slot) });
    } catch (e) { why.set(k, `left out: ${errText(e).slice(0, 120)}`); this.once(`error:${k}`, `WARNING ${k}: ${errText(e).slice(0, 200)}`); } // one portfolio that cannot be worked out never costs the others their round
    return out;
  }

  /** his positions on the markets of this class that can be taken over now, the worst first; or why there is none */
  positions(r: Round, own: boolean, c: Check, /** contracts already planned in this round */ planned: ReadonlyMap<string, bigint> = new Map()): { wants: Want[]; no: string } {
    if (!this.o.takers.length) return { wants: [], no: "no takeover portfolio is configured: only closed once it is broke" }; const wants: Want[] = [], reasons: string[] = [], up = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0); // (the largest part of its margin missing = the least time left; a small one that always stood behind a large one went broke)
    for (const x of c.risk.filter((l) => this.manifest.has(l.market) === own).sort((a, b) => up(a.short * b.mm, b.short * a.mm) || up(a.notional, b.notional))) {
      const v = r.served.get(x.market); if (!v) { reasons.push(`${short(x.market)} is not served`); continue; } if (v.halted) { reasons.push(`the guardian paused ${v.name}`); continue; } if (x.stale) { reasons.push(`the price of ${v.name} is too old`); continue; }
      if (![...this.mine].some((k) => this.o.userTakers.has(k) !== v.official)) { reasons.push(v.official ? `${v.name}: no takeover portfolio is there for our own markets` : `${v.name}: no takeover portfolio is there for markets of users`); continue; }
      if (v.official) { wants.push({ market: x.market }); continue; } const y = this.buy(r, v, x, planned.get(x.market) ?? 0n); if (typeof y === "string") reasons.push(y); else wants.push({ market: x.market, most: y });
    }
    // one of them is served by somebody else each time just before us, and then the program refuses the whole transaction: the others go without it, and it is tried alone in between
    const a = this.flights.apart(c.p.key, own), bad = a && wants.length > 1 ? wants.filter((w) => a.bad.has(w.market)).sort((x, y) => (x.market < y.market ? -1 : 1)) : []; if (a && bad.length) { const rest = wants.filter((w) => !a.bad.has(w.market)); return { wants: rest.length && a.turn % 2 ? rest : [bad[(rest.length ? a.turn >> 1 : a.turn) % bad.length]], no: "" }; }
    return { wants, no: `no takeover: ${reasons.join("; ") || "nothing can be taken"}` };
  }
  /** A stranger chose this market: contracts that we buy there at most, or why none */
  private buy(r: Round, v: Served, x: RiskLeg, planned: bigint): bigint | string {
    const m = r.markets.get(x.market)!, f = r.feeds.get(x.market), cap = this.o.userCap - this.o.userCap / 50n, worth = (contracts: bigint) => (contracts * m.markPrice) / 1_000_000n; // 2 % for a price that moves until it lands
    if (v.maxSourceAge < MIN_SOURCE_AGE || v.maxConfBps < MIN_CONF_BPS) return `the relay of ${v.name} takes a price only up to ${v.maxSourceAge} ${v.push ? "slots" : "s"} old and ${v.maxConfBps} bps unsure: it can lose its price at any time`;
    if (!f || f.ageS > v.maxSourceAge + (v.push ? 0n : 2n)) return `the feed of ${v.name} has no young price`; // an old one says nothing about where the price is now: the mark may be as old, and we would pay for what happened since
    // only what is worth it at the feed's price, never at a mark that is still on its way: the fee has to cover the difference
    const off = x.leg.side === 1 ? m.markPrice - f.price : f.price - m.markPrice; if (off * 10_000n > m.markPrice * m.liqFeeBps) return `the price of ${v.name} is still ${usd((x.notional * off) / m.markPrice)} behind its feed, the fee is ${usd((x.notional * m.liqFeeBps) / 10_000n)}`;
    let held = 0n; for (const k of this.mine) for (const l of r.book.rows.get(k)?.p.legs ?? []) if (mkt(l) === x.market) held += notionalOf(m, l);
    // what is on its way counts in full, whatever its fate, and is never more than half of the room: a keeper that is started again, or a second one, knows nothing of it. Just after a start, an eighth
    const room = cap - held, flying = worth(this.flights.mayBring(x.market, (k) => r.book.rows.get(k)?.slot ?? 0) + planned), left = room / (r.slot - (this.start ?? 0) < START_SLOTS ? 8n : 2n) - flying;
    if (room <= this.o.userCap / 20n) return `we hold ${usd(held)} of ${v.name}, a user's market (limit ${usd(this.o.userCap)})`; if (left <= 0n) return `${v.name}, a user's market: what is on its way there is waited for`; return (left * 1_000_000n) / m.markPrice;
  }
  /** Our takeover portfolios that can take from him, the best first: whoever holds these positions already, then the emptiest. Or why there is none */
  takers(r: Round, own: boolean, c: Check, wants: readonly Want[], /** those that get a position in a new market in this round */ opening: ReadonlySet<string>, left: number, places: ReadonlyMap<string, string>): { list: Pfl[]; no: string; /** one with a free place is only in use */ busy: boolean } {
    const side = (m: string) => c.p.legs.find((l) => mkt(l) === m)!.side, pool = [...this.mine].filter((k) => k !== c.p.key && this.o.userTakers.has(k) !== own).map((k) => r.book.rows.get(k)).filter((x): x is Row => !!x && x.p.owner.equals(this.o.payer)), whys: string[] = [], list: { p: Pfl; score: number }[] = [], ours = this.on(true); let waits = "", there = false, busy = false;
    const flights = (x: Row) => this.flights.into(x.p.key, x.slot, this.flights.struck(c.p.key, own)), shut = (x: Row) => opening.has(x.p.key) || x.slot < this.flights.since(x.p.key, own) || flights(x).some((f) => f.opens), comes = (x: Row, m: string) => flights(x).some((f) => f.members.some((y) => y.brings.some((b) => b.market === m && b.side === side(m))));
    // one without money for him is left out as long as another one with money can take him: it would stand for "somebody has this side", and the other one, in use all the time, would never be kept clear for him
    const worth = (w: Want) => c.risk.find((l) => l.market === w.market)!.notional, rich = (x: Row, w: Want) => this.money(r, x.p) * 10n > worth(w) && (holds(x.p, w.market, side(w.market)) || this.open(x, w.market, side(w.market), places)), able = pool.filter((x) => wants.some((w) => rich(x, w)));
    for (const x of pool) {
      if (able.length && !able.includes(x)) { whys.push(`${short(x.p.key)}: too little free money`); continue; }
      const { p } = x, may = this.share(r, own, p, c, wants, places).filter((w) => !holds(p, w.market) || holds(p, w.market, side(w.market))), has = wants.filter((w) => holds(p, w.market, side(w.market))).length, against = wants.filter((w) => holds(p, w.market) && !holds(p, w.market, side(w.market))).length, fresh = may.length - has; if (!may.length) { whys.push(against ? `${short(p.key)}: it holds the other side of this market` : "another portfolio of ours has this side, and the last free one is kept for the other side"); continue; } if (this.clear.has(p.key) && !fresh && left > HURRY) { whys.push(`${short(p.key)} makes room for a new market`); waits = p.key; continue; } if (shut(x)) { whys.push(`${short(p.key)} waits for our own transaction into it`); busy ||= fresh > 0 && p.legs.length < MAX_LEGS; if (wants.some((w) => holds(p, w.market, side(w.market)) || comes(x, w.market))) waits = p.key; continue; }
      if (!has && p.legs.length + 1 > MAX_LEGS) { whys.push(`${short(p.key)}: no free place`); continue; } if (fresh && !has && flights(x).length) { busy = true; whys.push(`${short(p.key)} waits for our own transaction into it`); continue; }
      if (!own && !has) { // places there are never given back by us, and anybody can fill them with crumbs: the fuller they are, the more it has to be worth
        const least = this.least(r), worth = c.risk.filter((l) => wants.some((w) => w.market === l.market)).reduce((n, l) => n + l.notional, 0n); if (worth < least) { whys.push(`${short(p.key)}: the places for users' markets are nearly used up, ${usd(worth)} is too little for a new one`); continue; } }
      // `last`: nobody else could take the other side of this market then. `mixed`: it has a position of the other class from before the classes were separated, and stops working when that price gets old
      if (has) there = true; const last = !has && !pool.some((y) => y !== x && !wants.some((w) => holds(y.p, w.market))), mixed = own && p.legs.some((l) => !ours(mkt(l))); list.push({ p, score: (mixed ? 40 : 0) + (last ? 15 : 0) + 20 * against + (has ? 5 * fresh : p.legs.length ? 2 : 1) });
    }
    if (waits && !there && left > HURRY) return { list: [], no: `${short(waits)}, which has this side, waits for our own transaction into it`, busy: false }; // (another portfolio would hold the same side for nothing)
    return { list: list.sort((a, b) => a.score - b.score || (freeCapital(b.p) > freeCapital(a.p) ? 1 : -1)).map((x) => x.p), no: whys.join("; ") || "none of the takeover portfolios is ours", busy };
  }

  /** can this portfolio of ours still take over a position on that side of the market? Not when it holds the other side, or gets it by what is on its way or planned in this round (`places`) */
  private open(x: Row, market: string, side: number, places: ReadonlyMap<string, string>): boolean {
    const back = 3 - side; return holds(x.p, market, side) || (!holds(x.p, market) && x.p.legs.length < MAX_LEGS && !places.has(`${market}:${back}:${x.p.key}`) && !this.flights.into(x.p.key, x.slot).some((f) => f.members.some((m) => m.brings.some((b) => b.market === market && b.side === back))));
  }
  /** has he a market that is not ours? */
  strange(c: Check): boolean { return c.p.legs.some((l) => !this.manifest.has(mkt(l))); }
  /** What a portfolio of ours has free, as its own refresh would leave it now. Its account shows no loss since the last one, and nothing goes into one without money, so it can say $380 for minutes when there is nothing: the last free
   *  portfolio beside it was then kept for the other side, and ten traders were closed */
  private money(r: Round, p: Pfl): bigint { let of = this.moneyOf.get(r); if (!of) this.moneyOf.set(r, (of = new Map())); let n = of.get(p.key); if (n === undefined) { const x = check(p, r.markets, this.bank(r)); of.set(p.key, (n = x.after ? freeCapital(x.after) : 0n)); } return n; }
  private readonly moneyOf = new WeakMap<Round, Map<string, bigint>>();
  /** Those of his positions that this portfolio of ours may take. On our own markets the last one that can still take the other side of a market is kept for that side, or after a move in one direction nobody on the other side could be
   *  taken over any more: a few cents of a stranger would be enough. And the last empty one stays empty while another one can take him, so that the positions of one trader do not end up in two. Except when those that have this side have no money left, or an old price somewhere. Our places for users' markets are few: a market gets a second one, also within one round (`places`), only when the portfolio that holds that side has no money for it */
  share(r: Round, own: boolean, p: Pfl, c: Check, wants: readonly Want[], places: ReadonlyMap<string, string>): Want[] {
    if (own) {
      const others = [...this.mine].filter((k) => k !== p.key && k !== c.p.key && !this.o.userTakers.has(k)).map((k) => r.book.rows.get(k)).filter((x): x is Row => !!x && x.p.owner.equals(this.o.payer));
      const bare = (x: Pfl) => !x.legs.length && ![...places.values()].includes(x.key) && !this.flights.list.some((f) => f.taker === x.key && f.opens), last = bare(p) && !others.some((x) => bare(x.p));
      const slot = this.bank(r), young = (x: Pfl) => x.legs.every((l) => { const m = r.markets.get(mkt(l)); return !isOpen(l) || !m || m.status !== STATUS.ACTIVE || youngAt(m, slot); }); // (one with an old price somewhere can take nobody: he is not waited for)
      return wants.filter((w) => {
        const l = c.risk.find((y) => y.market === w.market)!, side = l.leg.side; if (holds(p, w.market) || places.has(`${w.market}:${side}:${p.key}`)) return true; if (!last && others.some((x) => this.open(x, w.market, 3 - side, places))) return true;
        return !others.some((x) => (last || !this.open(x, w.market, 3 - side, places)) && this.open(x, w.market, side, places) && this.money(r, x.p) * 10n > l.notional && young(x.p));
      });
    } const rows = [...this.o.userTakers].filter((k) => k !== p.key).map((k) => r.book.rows.get(k)).filter((x): x is Row => !!x && x.p.owner.equals(this.o.payer));
    return wants.filter((w) => { const l = c.risk.find((y) => y.market === w.market)!, side = l.leg.side, now = places.get(`${w.market}:${side}`); return holds(p, w.market, side) || now === p.key || (!now && !rows.some((x) => (holds(x.p, w.market, side) && this.money(r, x.p) * 10n > l.notional) || this.flights.into(x.p.key, x.slot).some((f) => f.members.some((m) => m.brings.some((b) => b.market === w.market && b.side === side))))); });
  }
  /** what a position on a user's market has to be worth to get a new place in our portfolios: the fuller they are, the more: $1 when a quarter is taken, $16 at half, $80 at three quarters, $192 for the last of 16 */
  least(r: Round): bigint { const pool = [...this.o.userTakers].map((k) => r.book.rows.get(k)).filter((x): x is Row => !!x), full = pool.reduce((n, y) => n + y.p.legs.length, 0) / (Math.max(1, pool.length) * MAX_LEGS); return BigInt(Math.floor((Math.min(Number(this.o.userCap), PLACE) / 4) * full ** 4)); }

  /** Op 12, with the wind-down of markets that nobody serves whose old price is in the way; or why it cannot be sent */
  close(c: Check, markets: Markets, r: Round, slot: bigint, /** closed for our own markets (`own`) */ blocks: boolean): { first: TransactionInstruction[]; view: Markets } | string {
    const { pins } = this.o, mk = new Map(markets), first: TransactionInstruction[] = [], debt = blocks && c.risk.some((l) => this.manifest.has(l.market)), theirs = (k: string) => !this.manifest.has(k); // (not `served`: a market of the manifest that is not served for a while is still ours, and never wound down)
    // a debt on one of our own markets does not wait for a market of a user: neither for the end of its pause (the program judges its price) nor for its price. Nor does a loss there that nobody can
    // book while he is broke elsewhere (it is what the winners there are paid from), once that other price is too old anyway
    const paused = c.risk.filter((l) => r.served.get(l.market)?.halted && !(theirs(l.market) && (debt || (blocks && !youngAt(r.markets.get(l.market)!, slot)))));
    if (paused.length) return `broke, but the guardian paused ${paused.map((l) => r.served.get(l.market)!.name).join("/")}: it is judged again when there is a new price`;
    for (let i = 0; i <= MAX_LEGS; i++) {
      const x = simulateLiquidate(c.p, mk, slot); if (x.ok) return { first, view: mk };
      const old = x.code === 106 ? c.risk.find((l) => { const m = mk.get(l.market)!; return m.status === STATUS.ACTIVE && !youngAt(m, slot) && theirs(l.market) && (!r.served.has(l.market) || blocks) && slot > m.lastOracleSlot + m.maxStaleness; }) : undefined;
      if (!old) return x.code === 106 ? `broke, but the price of ${c.risk.filter((l) => l.stale).map((l) => short(l.market)).join("/")} is too old: it is closed as soon as that market has a price` : `broke, but the program would refuse: ${x.reason}`;
      if (r.served.has(old.market)) this.once(`wind:${old.market}`, `ALARM the price of ${r.served.get(old.market)!.name}, a user's market, is too old and keeps ${c.p.key} from being closed on our own market: it is wound down`); mk.set(old.market, { ...mk.get(old.market)!, status: STATUS.WINDDOWN, statusName: "WindDown" }); first.push(startWindDown(pins.percolator, { market: keyOf(old.market) }));
    }
    return "broke, but it cannot be closed";
  }
  /** a market whose buffer does not cover the debt ends with the closing (the program's rule, and anybody may send it: waiting would only let the debt grow) */
  ends(r: Round, k: string, markets: readonly string[]): void { const l = markets.filter((m) => r.served.has(m)); if (l.length) this.once(`ends:${k}`, `ALARM closing ${k} ends ${l.map((m) => nameOf(r, m)).join("/")}: the buffer of the market does not cover the debt, the program winds it down`); }
  /** The portfolios that are kept clear for new places in the next round: as many as those who found none need, those with the most free places first, at most half of a class */
  private room(r: Round): Set<string> {
    const out = new Set<string>(); for (const own of [true, false]) {
      const asks = this.asks.filter((x) => x.own === own); if (!asks.length) continue; const all = [...this.mine].filter((k) => this.o.userTakers.has(k) !== own).map((k) => r.book.rows.get(k)?.p).filter((p): p is Pfl => !!p && p.owner.equals(this.o.payer)), free = (p: Pfl) => MAX_LEGS - p.legs.length;
      const at = new Set(asks.map((x) => x.at)), pool = all.filter((p) => free(p) > 0).sort((a, b) => Number(at.has(b.key)) - Number(at.has(a.key)) || Number(this.clear.has(b.key)) - Number(this.clear.has(a.key)) || free(b) - free(a) || (a.key < b.key ? -1 : 1));
      let need = new Set(asks.flatMap((x) => x.places)).size; for (const p of pool.slice(0, Math.ceil(all.length / 2))) { if (need <= 0) break; out.add(p.key); need -= free(p); }
    }
    this.asks.length = 0; return out;
  }
  /** transactions with those who made some fail: at most half while others wait; with one in a round, every other time */
  spoilers(most: number, own: boolean): number { if (most > 1) return Math.floor(most / 2); const i = own ? 0 : 1; this.turn[i] = !this.turn[i]; return this.turn[i] ? 1 : 0; }

  /** since when each is in trouble, and why it still is. Those for whom nothing can be done make the rounds fast only for a while */
  private note(r: Round, all: ReadonlyMap<string, Check>, why: ReadonlyMap<string, string>): void {
    const t = this.o.now(); for (const [k, c] of all) {
      if (!inTrouble(c)) { if (why.has(k)) { if (this.own(r, c)) this.hot = true; else this.hotUser = true; } continue; } const own = this.own(r, c), x = this.risk.get(k), w = why.get(k) ?? x?.why ?? "queued", idle = /^(no takeover|broke, but|it is one of|a little)/.test(w), fresh = !x || (own && !x.own) || this.flights.landed(k) > x.slot, sinceMs = fresh ? t : x.sinceMs, slot = fresh ? r.slot : x.slot; /* earlier trouble on a user's market does not count for ours, nor what was before we served him */
      if (!idle || t - sinceMs < HOT_MS) { if (own) this.hot = true; else this.hotUser = true; } if (!x || x.why !== w) this.once(`${k}:${w.replace(/\d+/g, "#")}`, `AT RISK ${k} (${c.state}, has ${usd(c.money)}, needs ${usd(c.mm)}, owes ${usd(c.loss)}): ${w}`);
      if (this.mine.has(k)) this.alarmsOf(k).set(k, `our takeover portfolio ${short(k)} is ${c.state === "broke" ? "broke" : "below its margin: add money to it"}`); this.risk.set(k, { own, sinceMs, slot, why: w, text: `${short(k)} on ${[...new Set(c.risk.map((l) => nameOf(r, l.market)))].join("/") || "?"}` });
    }
  }
  private holdings(r: Round): void {
    const free = { own: 0n, user: 0n }, ours = (k: string) => r.served.get(k)?.official === true, takers: Pfl[] = [];
    for (const k of this.mine) { const p = r.book.rows.get(k)?.p; if (!p || !p.owner.equals(this.o.payer)) this.alarmsOf(k).set(k, `takeover portfolio ${short(k)} does not show or is not owned by the keeper key`); else { if (!/is (broke|below)/.test(this.alarmsOf(k).get(k) ?? "") || !this.risk.has(k)) this.alarmsOf(k).delete(k); takers.push(p); } }
    for (const p of takers) {
      const user = this.o.userTakers.has(p.key); free[user ? "user" : "own"] += freeCapital(p); if (!user && p.legs.some((l) => !ours(mkt(l)))) this.alarms.set(`mixed:${p.key}`, `takeover portfolio ${short(p.key)} of our own markets holds a position in a user's market: it can take nothing once that price is old. Replace it by a new one`); else this.alarms.delete(`mixed:${p.key}`);
      for (const l of p.legs) if (isOpen(l)) { this.stats.holding++; const m = r.markets.get(mkt(l)); if (m && m.status === STATUS.ACTIVE && !youngAt(m, BigInt(r.slot) + 1n)) this.alarmsOf(p.key).set(p.key, `takeover portfolio ${short(p.key)} can take nothing: the price of ${nameOf(r, mkt(l))}, where it has a position, is too old`); }
    }
    const pool = [...this.mine].filter((k) => !this.o.userTakers.has(k)).map((k) => r.book.rows.get(k)).filter((x): x is Row => !!x && x.p.owner.equals(this.o.payer)), none = new Map<string, string>();
    for (const v of r.served.values()) for (const side of [1, 2]) { const key = `side:${v.key}:${side}`; if (v.official && pool.length && (r.markets.get(v.key)?.activeLegs ?? 0n) > 0n && !pool.some((x) => this.open(x, v.key, side, none) && this.money(r, x.p) >= 100n * DOLLAR)) this.alarms.set(key, `no takeover portfolio of ours can take over a ${side === 1 ? "long" : "short"} on ${v.name}: all have the other side, are full, or have less than $100 free. Add one, or money`); else this.alarms.delete(key); }
    this.stats.freeTakeover = free.own.toString(); this.stats.freeTakeoverUser = free.user.toString();
    if (!this.o.userTakers.size && [...r.served.values()].some((v) => !v.official && (r.markets.get(v.key)?.activeLegs ?? 0n) > 0n)) this.userAlarms.set("none", "no takeover portfolio is there for markets of users: their traders are only closed once they are broke"); else this.userAlarms.delete("none");
  }
  health(): string[] {
    const t = this.o.now(), all = [...this.risk.values()].filter((x) => t - x.sinceMs > ALARM_MS && !/^a little/.test(x.why)).sort((a, b) => a.sinceMs - b.sinceMs), late = all.filter((x) => x.own), users = all.filter((x) => !x.own), few = [...this.userAlarms.values()];
    return [...late.slice(0, 5).map((x) => `ALARM ${x.text} in trouble for ${Math.round((t - x.sinceMs) / 1000)} s: ${x.why.slice(0, 160)}`), ...(late.length > 5 ? [`and ${late.length - 5} more portfolios in trouble`] : []), ...(this.stats.late ? [`ALARM more traders in trouble than this request budget can serve in time: ${this.stats.late} wait`] : []), ...this.alarms.values(), ...(this.stats.holding ? [`HOLDING ${this.stats.holding} position(s) taken over (this keeper does not sell them)`] : []),
      ...(this.o.takers.length > this.o.userTakers.size && this.stats.freeTakeover === "0" ? ["ALARM no free money in the takeover portfolios"] : []),
      // what is wrong on markets of users never hides what is wrong on ours, and pages nobody: anybody can bring it about
      ...users.slice(0, 2).map((x) => `a user's market: ${x.text} in trouble for ${Math.round((t - x.sinceMs) / 1000)} s: ${x.why.slice(0, 160)}`), ...(users.length > 2 ? [`and ${users.length - 2} more portfolios on markets of users`] : []), ...few.slice(0, 2), ...(few.length > 2 ? [`and ${few.length - 2} more about markets of users`] : [])];
  }
}

/** one transaction that is being filled */
interface Load { own: boolean; kind: Kind; cls: string; cap: number; pack: TakeBatch | CloseBatch | RefreshBatch; members: Map<string, Member>; jobs: Job[]; /** the state of our portfolio that it starts from */ taker?: { p: Pfl; slot: number }; /** how many did not fit any more */ long?: number }

/** The transactions of one round. Whoever made some fail travels only with his kind; so do those whose need may be over two price steps on. Among the others those of like weight travel together: crumbs can spoil only crumbs. (exported for takers.test.ts) */
export class Loads {
  private readonly list: Load[] = []; readonly done = new Set<Job>(); private readonly planned = new Map<string, bigint>(); private readonly opening = new Set<string>(); /** market and side -> the portfolio that gets a place there in this round (on our own markets there may be several: with its key) */ private readonly places = new Map<string, string>(); private readonly env: Env; private tries = 0; private started = 0; private over = false;
  constructor(private readonly q: Liquidator, private readonly o: LiquidatorOptions, private readonly r: Round, private readonly slot: bigint, private readonly why: Map<string, string>) { this.env = { pins: o.pins, payer: o.payer, slot }; }
  get count(): number { return this.list.length; }
  get theirs(): number { return this.list.filter((x) => !x.own).length; }
  /** Puts these into `most` more transactions, in this order. Those who made some fail come behind the others, in transactions that are kept free for them: they never take a place in one of our portfolios away from the others */
  fill(order: readonly Job[], most: number, /** all transactions of the round */ round: number, /** also beyond what one market may use */ over = false): void {
    this.over = over; if (!order.length) return; this.started = performance.now(); const to = Math.max(this.count, Math.min(round, this.count + most)), last = (x: Job) => this.q.flights.turn(x.k, x.own), bad = order.filter((x) => this.q.flights.marked(x.k, x.own)).sort((x, y) => last(x) - last(y)), /* (they take turns: one who is refused every time keeps none of the others out) */ good = order.filter((x) => !bad.includes(x)); if (!bad.length || !good.length) return this.part(bad.length ? bad : good, to);
    const kept = to > this.count ? Math.min(this.q.spoilers(to - this.count, order[0].own), Math.ceil(bad.reduce((n, x) => n + x.cost, 0))) : 0; this.part(good, to - kept); this.part(bad, Math.min(to, this.count + kept)); this.part(good, to); this.part(bad, to);
  }
  /** first those that belong to this round, no fuller than needed, then whoever else finds a place. A new transaction is opened by whoever comes first: weight decides nothing here */
  private part(order: readonly Job[], to: number): void {
    const say = (x: Job, y: string) => { if (!x.early) this.why.set(x.k, y); }, most = to - this.count, now: Job[] = []; let sum = 0; for (const x of order) { if (sum >= most) break; if (this.done.has(x)) continue; now.push(x); sum += x.cost; } const full = this.o.chain.rate !== null ? Infinity /* (a crowded node: as few transactions as possible) */ : Math.max(1, Math.ceil((2 * now.length) / Math.max(1, most)));
    for (const [l, cap] of [[now, full], [order, Infinity]] as const) for (const x of l) {
      if (this.done.has(x) || x.tried) continue; if (this.tries++ > TRIES || performance.now() - this.started > WORK_MS) { say(x, "queued"); continue; }
      try { const y = this.put(x, cap, this.count < to); if (y === true) { this.done.add(x); this.why.set(x.k, x.kind === "take" ? "is being taken over" : x.kind === "close" ? "is being closed" : "its gain is on its way"); } else { say(x, y); if (y !== "queued" && y !== USED_UP && cap === Infinity) x.tried = true; /* (in the first pass he may only have found no place because each transaction takes few: he joins one in the second) */ } } catch (e) { x.tried = true; this.why.set(x.k, `left out: ${errText(e).slice(0, 120)}`); }
    }
  }
  private put(x: Job, cap: number, room: boolean): true | string {
    const size = this.q.flights.size(x.k, x.kind, x.own), edge = x.edge && !(this.o.chain.rate !== null && x.kind === "take") /* (on a crowded node a place that stays empty costs more than now and then a refusal) */, cls = `${x.own ? 0 : 1}${this.q.flights.marked(x.k, x.own) ? "!" : edge ? "~" : ""}${this.q.flights.mixed && this.q.strange(x.c) ? "+" : ""}`, most = Math.min(cap, edge ? Math.min(EDGE, size) : size), spoiled = this.q.flights.spoiled, open = this.list.filter((l) => l.kind === x.kind && l.cls === cls && l.jobs.length < Math.min(l.cap, most) && (!spoiled || l.jobs.every((y) => alike(x.weight, y.weight))));
    const join = (l: Load): void => { l.cap = Math.min(l.cap, edge ? Math.min(EDGE, size) : size); l.pack.cap = Math.min(l.pack.cap, x.kind === "refresh" ? 24 : l.cap); l.jobs.push(x); if (!this.list.includes(l)) this.list.push(l); };
    const fresh = (pack: Load["pack"], taker?: Load["taker"]): Load => ({ own: x.own, kind: x.kind, cls, cap: Infinity, pack, members: new Map(), jobs: [], taker }), row = this.r.book.rows.get(x.k)!;
    const member = (c: Check, n: number, text: string, brings: Bring[] = []): Member => { const q = this.r.book.rows.get(c.p.key)!; return { who: c.p.key, n, text, was: stamp(q.p), fresh: this.r.slot - q.slot <= FRESH_SLOTS, left: c === x.c ? x.left : FAR, brings, markets: c.p.legs.map(mkt), strange: this.q.strange(c) }; };
    const pays = () => x.own || this.over || this.o.budgets.try(x.c.risk[0]?.market ?? x.c.gains[0] ?? mkt(x.c.p.legs[0]));

    if (x.kind === "close") {
      for (const l of [...open, ...(room ? [null] : [])]) {
        const b = l ?? fresh(new CloseBatch(this.env, this.r.markets, Infinity)), pack = b.pack as CloseBatch, y = this.q.close(x.c, pack.markets, this.r, this.slot, x.own); if (typeof y === "string") return y; if (!l && !pays()) return USED_UP; const z = pack.add(x.c, y.first, y.view); if (z === "full") continue; if (z !== true) return z;
        const part = pack.parts.at(-1)!; this.q.ends(this.r, x.k, part.ends); b.members.set(x.k, member(x.c, part.ixs.length, `LIQUIDATE ${short(x.k)}: owes ${usd(x.c.loss)}, ${usd(x.c.risk[0]?.short ?? 0n)} more than it has, on ${x.c.risk.map((l) => nameOf(this.r, l.market)).join("/")}`)); join(b); return true;
      } return "queued";
    }
    if (x.kind === "refresh") {
      // those who owe, then he himself; when they do not fit into one transaction he stands at the end of each part
      const left = x.refresh.filter((k) => !this.list.some((l) => l.kind === "refresh" && l.cls === cls && (l.pack as RefreshBatch).has(k))); let b = open.find((l) => l.pack.parts.length + left.length + 1 <= 24) ?? null; const last = !left.length && x.refresh.length ? this.list.filter((l) => l.kind === "refresh" && l.cls === cls && x.refresh.some((k) => (l.pack as RefreshBatch).has(k))).at(-1) : null; if (last) b = last;
      const add = (l: Load, k: string, text: string): boolean => { const row = this.r.book.rows.get(k)!, c = k === x.k ? x.c : check(row.p, this.r.markets, this.slot), pack = l.pack as RefreshBatch; if (pack.has(k)) return true; if (pack.add(c) !== true) return false; l.members.set(k, member(c, 1, text)); return true; }, mine = (l: Load) => add(l, x.k, `REFRESH ${short(x.k)} after ${x.refresh.length} that owe its gain`);
      const queue = [...left]; let some = false; while (queue.length || !some) {
        if (!b) { if (some ? this.count >= this.r.most : !room) return some ? true : "queued"; if (!pays()) return USED_UP; b = fresh(new RefreshBatch(this.env, this.r.markets, 24)); }
        const l: Load = b; let n = 0; while (queue.length && l.pack.parts.length < 23 && (add(l, queue[0], `REFRESH ${short(queue[0])}: it owes the gain of ${short(x.k)}`) || n === 0)) { queue.shift(); n++; } mine(l); if (!l.pack.parts.length) return "the program would refuse its refresh"; if (!some || !l.jobs.includes(x)) join(l); some = true; if (!queue.length) break; b = null;
      } return true;
    }
    // a takeover
    const { wants, no } = this.q.positions(this.r, x.own, x.c, this.planned); if (!wants.length) return no; const tell = this.q.takers(this.r, x.own, x.c, wants, this.opening, x.left, this.places), whys: string[] = [];
    let best: { l: Load; part: TakePart; full: boolean } | null = null, used: string | null = null; const /** what is missing on the positions that it puts right: when no portfolio can take all of them, not always the same one goes and the other is forgotten */ more = (a: TakePart) => a.service.takes.reduce((n, y) => n + (y.full ? lacks(x.c, y.market) : 0), 0), look = (l: Load): boolean => {
      const pack = l.pack as TakeBatch, may = this.q.share(this.r, x.own, l.taker!.p, x.c, wants, this.places).filter((w) => !holds(l.taker!.p, w.market) || holds(l.taker!.p, w.market, x.c.risk.find((y) => y.market === w.market)!.leg.side)), p = may.length ? pack.plan(x.c, may, this.keep(l)) : "another portfolio of ours has this side"; if (typeof p === "string") { if (/too long/.test(p) && l.jobs.length && (l.long = (l.long ?? 0) + 1) >= LONG) l.cap = l.jobs.length; /* (one with many markets does not fit any more, others may) */ whys.push(`${short(l.taker!.p.key)}: ${p}`); return false; } const opens = p.service.takes.some((y) => y.newLeg);
      if (opens && !pack.opens && (this.list.some((y) => y !== l && y.taker?.p.key === l.taker!.p.key) || this.q.flights.into(l.taker!.p.key, l.taker!.slot, this.q.flights.struck(x.k, x.own)).length)) { used ??= l.taker!.p.key; whys.push(`${short(l.taker!.p.key)} waits for our own transaction into it`); return false; }
      if (!x.own && opens && p.service.takes.some((y) => y.newLeg && notionalOf(this.r.markets.get(y.market)!, x.c.p.legs.find((g) => mkt(g) === y.market)!) < this.q.least(this.r))) { whys.push(`${short(l.taker!.p.key)}: too little for a new place`); return false; }
      const full = p.service.takes.filter((y) => y.full).length === wants.length; if (!best || more(p) > more(best.part)) best = { l, part: p, full }; return full;
    };
    // a transaction that is open already, when its portfolio is one that he can go to; else a new one
    const able = new Set(tell.list.map((y) => y.key)); let found = false; for (const l of open) if (able.has(l.taker!.p.key) || (l.pack as TakeBatch).opens) if (look(l)) { found = true; break; }
    if (!found && room) for (const p of tell.list) { const l = fresh(new TakeBatch(this.env, this.r.markets, 16, p), { p, slot: this.r.book.rows.get(p.key)!.slot }); if (look(l)) break; }
    // no place for him, or only for a smaller part of what is missing: the portfolio that could give the rest a place has to be left alone for a round
    const part_ = best as { part: TakePart; full: boolean } | null, open_ = part_ && !part_.full ? wants.filter((w) => !part_.part.service.takes.some((y) => y.market === w.market)) : wants;
    if ((!best || (used && open_.length)) && (used || (tell.busy && !tell.list.length)) && !this.q.flights.struck(x.k, x.own)) { const side = (m: string) => x.c.p.legs.find((l) => mkt(l) === m)!.side; this.q.asks.push({ own: x.own, places: open_.map((w) => `${w.market}:${side(w.market)}`), at: tell.list.find((p) => p.key === used && wants.some((w) => holds(p, w.market, side(w.market))))?.key ?? null }); }
    if (!best) return !room && (tell.list.length || open.length) ? "queued" : `no takeover: ${whys.join("; ") || tell.no}`; const { l, part } = best as { l: Load; part: TakePart }; if (!l.jobs.length && !pays()) return USED_UP;
    const t = l.taker!.p, brings = part.service.takes.map((y): Bring => ({ victim: x.k, taker: t.key, market: y.market, side: y.side, units: y.units, fee: y.fee, most: x.own ? null : y.ask, newLeg: y.newLeg, had: t.legs.find((g) => mkt(g) === y.market)?.rawBasis ?? 0n }));
    if (!x.own) for (const y of part.service.takes) { this.planned.set(y.market, (this.planned.get(y.market) ?? 0n) + y.ask); if (y.newLeg) this.places.set(`${y.market}:${y.side}`, t.key); } else for (const y of part.service.takes) if (y.newLeg) this.places.set(`${y.market}:${y.side}:${t.key}`, t.key); (l.pack as TakeBatch).add(part); if ((l.pack as TakeBatch).opens) this.opening.add(t.key);
    l.members.set(x.k, { ...member(x.c, part.ixs.length, part.service.takes.map((y) => `${nameOf(this.r, y.market)} ${y.side === 1 ? "long" : "short"} ${y.contracts} of ${x.k} (${usd((y.contracts * this.r.markets.get(y.market)!.markPrice) / 1_000_000n)}${y.full ? "" : ", a piece"}, fee ${usd(y.fee)}) into ${short(t.key)}`).join(" and "), brings), was: stamp(row.p) }); join(l); return true;
  }
  /** money of its portfolio that a transaction must leave alone: for prices that move, and for the others that are on their way into it */
  private keep(l: Load, /** worked out again after it was handed over: then all of this round are among the flights */ again = false): bigint {
    const { p, slot } = l.taker!, free = freeCapital(p); let sum = (free * (this.q.flights.short(p.key) ? KEEP_AGAIN : KEEP)) / 10_000n; for (const f of this.q.flights.into(p.key, slot)) sum += f.uses; if (!again) for (const y of this.list) if (y !== l && y.taker?.p.key === p.key) sum += (y.pack as TakeBatch).uses; return sum;
  }
  parcels(): Parcel[] { return this.list.map((l) => this.parcel(l)).filter((x): x is Parcel => x !== null); }
  private parcel(l: Load): Parcel | null {
    const members = l.pack.parts.map((p) => l.members.get(p.who)!); if (!members.length) return null;
    return { own: l.own, kind: l.kind, head: l.pack.head.length, ixs: l.pack.ixs, cu: l.pack.cu, members, taker: l.taker?.p.key ?? null, uses: l.pack instanceof TakeBatch ? l.pack.uses : 0n, opens: l.pack instanceof TakeBatch && l.pack.opens, without: (bad, money) => this.without(l, bad, money) };
  }
  /** the same transaction without these, worked out from where it started */
  private without(l: Load, bad: ReadonlySet<string>, money: boolean): Parcel | null {
    let left = l.pack.parts.filter((p) => !bad.has(p.who)); if (money) left = left.slice(0, Math.floor(left.length / 2)); if (!left.length) return null; const next: Load = { ...l, members: new Map(l.members) };
    if (l.pack instanceof TakeBatch) { const b = new TakeBatch(this.env, this.r.markets, 16, l.pack.before); for (const p of left) { const { c, wants } = p as TakePart, y = b.plan(c, wants, this.keep(l, true)); if (typeof y === "string") continue; b.add(y); next.members.set(p.who, { ...l.members.get(p.who)!, n: y.ixs.length }); } next.pack = b; }
    else if (l.pack instanceof CloseBatch) { const b = new CloseBatch(this.env, this.r.markets, Infinity); for (const p of left) { const c = l.jobs.find((j) => j.k === p.who)!.c, y = this.q.close(c, b.markets, this.r, this.slot, l.own); if (typeof y !== "string" && b.add(c, y.first, y.view) === true) next.members.set(p.who, { ...l.members.get(p.who)!, n: b.parts.at(-1)!.ixs.length }); } next.pack = b; }
    else { const b = new RefreshBatch(this.env, this.r.markets, 24); for (const p of left) b.add(check(this.r.book.rows.get(p.who)!.p, this.r.markets, this.slot)); next.pack = b; }
    return this.parcel(next);
  }
}
