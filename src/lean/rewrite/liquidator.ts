/**
 * rewrite/liquidator.ts — who is refreshed, taken over, closed and cleared, in which order (design: docs/lean-keeper-rewrite.md). The arithmetic is the program's own (plan.ts on vendor/core2);
 * every plan is made on portfolios read in this round, and the program judges it again when it lands.
 *
 * THE ORDER of urgent work is `inTime` (plan.ts) and nothing else: whoever would be broke soonest at the speed of the prices now; when there are not places enough for all, those last for whom the buffers would pay least. A refusal costs one question more; it changes no rank and makes no pause. All that
 * outlives the round: after an error on chain more of the taker's money is left out in the next plan for him (SAFETY_AGAIN).
 *
 *   takeover (Op 15)   a position below its maintenance margin goes to one of our takeover portfolios at the mark, for a fee. Nobody who can still pay is closed.
 *   liquidate (Op 12)  only a portfolio that owes more than it has free
 *   losers first       before either, if refreshing others pays the trader a gain that saves him, that is done. Only when it really was sent he waits for it, SAVE_SLOTS at most
 *   refresh (Op 10)    losers whose loss somebody else is waiting for, the largest first, once a minute at most, when the request budget allows it
 *   clear (Op 13), resolve (Op 16), claim (Op 17)   what is left on markets that wind down. A market is resolved only when its pool covers every gain: the payout share is fixed then for good
 * The keeper never starts the wind-down of a market of the manifest. Of any other it does, when that market's old price blocks the closing of a portfolio that is broke on a market of the manifest (or, for a
 * market that nobody serves, on any market here).
 *
 * TWO CLASSES: the markets of the manifest ("ours") and those that users launched. Anybody can make the second kind, trade in it and stop its price, so nothing of it may stand in the way of the first:
 *   - each class has its own takeover portfolios. The program refuses a takeover into a portfolio that has a position with an old price in ANY active market, and a portfolio has 8 places. A takeover moves one
 *     position; a trader with positions in both classes has each of them taken by its own class, ours first. (That another market of the LOSER has an old price does not matter to the program.)
 *   - each class has its own queue, places and transactions. Ours is decided and sent first; the other has its own purse, runs beside the rounds and gives way when the request budget is low (`Round.users`)
 *   - whose work it is, is decided by dollars on our markets (`own`), not by a place there
 *   - what the keeper remembers about a trader (what is on its way, pauses after a refusal, since when he is in trouble) is kept for each class and each kind of work apart: a refresh that fails because of a
 *     user's market pauses only such refreshes. Work on one of our own markets waits for nothing but its own transactions
 *   - a position goes to the portfolio that holds this side of the market already, and waits a round for it when that one is busy: two small positions at once would else use up both sides
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { MAX_LEGS, STATUS, claimResolved, clearDeadLeg, liquidatePortfolio, marketsOf, refreshPortfolio, resolveMarket, simulateLiquidate, startWindDown, takeover, unsettledPnl, math as M, type Leg, type Market } from "./vendor/core2/index.js";
import type { Batcher, Item } from "./batch.js";
import { Book, type Row } from "./book.js";
import type { Chain } from "./chain.js";
import { userLane, type Bucket, type MarketBudgets } from "./budget.js";
import { TX_MAX, errText, isOpen, keyOf, mkt, txSize, type Pfl } from "./core.js";
import { Outbox, type Rec } from "./outbox.js";
import { atStake, check, credit, deadLegs, freeCapital, inTrouble, notionalOf, planTakeover, inTime, rescue, roundsLeft, savedBy, valueOn, youngAt, type Check, type Markets, type RiskLeg, type TakeoverPlan } from "./plan.js";
import type { FeedPrice } from "./prices.js";
import type { Pins, Served } from "./registry.js";

export interface LiquidatorOptions {
  pins: Pins; chain: Chain; outbox: Outbox; batch: Batcher; budgets: MarketBudgets; payer: PublicKey; /** all takeover portfolios */ takers: PublicKey[]; /** those of them that serve the markets of users */ userTakers: ReadonlySet<string>; /** what the markets of users may cost */ userPurse: Bucket; live: boolean; now: () => number; log: (l: string) => void;
  /** most of our money at the mark on one market that a user launched (quote atoms) */ userCap: bigint;
}
export interface Round {
  markets: Markets; served: ReadonlyMap<string, Served>; /** the bank of our part of this round's read */ slot: number; feeds: ReadonlyMap<string, FeedPrice>; book: Book; /** are the markets of users acted on in this round? */ users: boolean; /** and may that cost requests of its own? */ spare: boolean;
  /** the bank a market was read from */ marketSlot: (k: string) => number; /** reads these once more, at most 100, for our own markets or for those of users; never throws */ again: (keys: PublicKey[], own: boolean) => Promise<void>; /** the last round took long: the node answers slowly, so fewer things at once and a new read sooner */ slow: boolean;
}
interface Take { v: Served; c: Check; r: RiskLeg; taker: Pfl; plan: TakeoverPlan; ixs: TransactionInstruction[]; text: string; newLeg: boolean }
/** Takeovers into one portfolio in one transaction. The first has all of its refreshes; those behind it need only the one of their own loser, because the portfolio was refreshed and paid in the same transaction. `parts` = whose each instruction is */
function shared(list: readonly Take[]): { ixs: TransactionInstruction[]; parts: [number, number][] } {
  const ixs: TransactionInstruction[] = [], parts: [number, number][] = []; list.forEach((x, i) => { const from = ixs.length; ixs.push(...(i ? [x.ixs[0], x.ixs.at(-1)!] : x.ixs)); parts.push([from, ixs.length]); }); return { ixs, parts };
}
/** one trader in the queue: with `save` his gain is tried first, and he is taken over or closed when that is refused */
interface Job { c: Check; save?: Item[] }
/** what our own transactions do to portfolios that this read does not show yet */
interface Pending { /** victims of takeovers on our own markets, and on those of users */ hold: Map<string, string>; holdUser: Map<string, string>; takers: Map<string, Pfl>; shut: Map<string, string>; coming: Set<string> }
/** the state of one round's work */
interface Work { all: Map<string, Check>; busy: Set<string>; why: Map<string, string>; /** transactions left in this round for gains on ours */ saves: number; /** refreshed in this round for somebody's gain */ going: Set<string> }

/** how long a trader in trouble waits for the refreshes that save him, and after how many slots he may wait again */
const SAVE_SLOTS = 15, SAVE_AGAIN_SLOTS = 150, /** a part of a gain is asked for this often */ PART_SLOTS = 25;
/** a closing of ours that shows no effect after this is sent again (a second one does no harm: the program refuses it) */
const CLOSE_SLOTS = 8;
/** a takeover of ours not seen landing for this long no longer keeps its takeover portfolio from others (it always keeps its victim: two that could both land are never signed) */
const LOST_SLOTS = 30;
/** an account from a bank this much older than the round's is good enough (another node behind the same address) */
const BEHIND_SLOTS = 3;
/** portfolios in one read at most */
const PFLS = 250;
/**
 * In one round, for our own markets and for those of users: so many takeovers, closings and saves each. Whoever is refused does not use up a place: the next one is asked besides, up to ASKED traders in all.
 * These are transactions: behind the first ones several traders share one (PACK), and when the node refuses requests the places follow what it answers (`places`).
 * After a slow round there are only SLOW places: with a node that answers twice a second a full round takes half a minute, and somebody larger who is in trouble since the read would have to wait for its end
 */
const PLACES = 6, ASKED = 12, SLOW = 2, /** transactions for gains on ours in one round, all traders together */ SAVES = 12, SLOW_SAVES = 4, /** traders in those for users */ USER_SAVED = 24, WAVES = 5, /** takeovers planned, and gains worked out, at most in one go */ TRIES = 60, RESCUES = 24, /** a simulation is not waited for longer: without an answer the program judges */ ASK_MS = 1_500;
const NORMAL = 6, WORK_MS = 300, /** for whom nothing could be done for so long the rounds are not made faster any more (a price that moves and a takeover on its way do that) */ HOT_MS = 30_000;
/** a user's relay that takes only a very young or a very sure price can be left without one at will: we buy nothing there */
const MIN_SOURCE_AGE = 30n, MIN_CONF_BPS = 50n;
const REFRESH_MIN = 250_000n, REFRESH_MS = 60_000, REFRESH_MAX = 24, WIPED_MAX = 24, ALARM_MS = 6_000;
/** money of the taker left out of a plan because prices move until it lands; and when the plan before this one was refused a moment ago */
const SAFETY = 300n, SAFETY_AGAIN = 1_000n;
/** a loss or a gain below this on our markets does not make the work ours, if he has positions on users' markets too */
const DOLLAR = 1_000_000n;
const usd = (x: bigint) => `$${(Number(x) / 1e6).toFixed(2)}`, short = (k: string) => `${k.slice(0, 6)}…`, up = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0);
const place = (taker: string, market: string, side: number): string => `${taker}:${market}:${side}`;
/** one kind of work on one portfolio, for our own markets or for those of users. `owes`: a refresh that somebody else's gain waits for */
type Kind = "refresh" | "save" | "owes" | "close" | "cleanup"; const KINDS: readonly Kind[] = ["refresh", "save", "owes", "close", "cleanup"], URGENT: readonly Kind[] = ["save", "owes", "close"];
const id = (k: string, kind: Kind, own: boolean): string => `${k}:${kind}:${own ? 0 : 1}`, laneKey = (k: string, own: boolean): string => `${k}:${own ? 0 : 1}`;
/** longest pause after refusals. (Urgent work of ours has none: `rush`) */
const pauseOf = (kind: Kind, own: boolean): number | undefined => (kind === "save" || kind === "owes" ? 1_500 : kind === "close" ? 20_000 : own ? 60_000 : undefined);
const stamp = (p: Pfl) => `${p.capital}/${p.totalLockedMm}/${p.legs.map((l) => `${l.index}:${l.side}:${l.rawBasis}:${l.entryK}:${l.posPnl}`).join()}`;

/**
 * Takeovers in one round: the first of the queue go alone, so that nobody else's account can spoil the transaction; those behind them share transactions, up to PACK in one (a further one needs about 80 bytes and 20,000 to 35,000 CU
 * more, and no request). How many of those there are follows the request budget as it is now: two requests each.
 */
const PACK = 7, /** in the plan of who can wait: they are rarely full */ PACKED = 5, PACKS = [2, 10], PACK_REQUESTS = 4, /** whoever was refused in a shared one shares only with others who were, for so long */ APART_MS = 60_000;
/** a price is taken to move so far (in bps) in a round at least; `CALM` = what stays of the fastest move after each round */
const SPEED_MIN = 25, CALM = 0.8;

/** walks a queue from its top with so many places: whoever is refused gives his to the next in the queue */
export async function walk<T>(queue: readonly T[], places: number, asked: number, refused: (x: T) => Promise<boolean>): Promise<void> {
  let i = 0; const most = Math.min(queue.length, asked); await Promise.all(Array.from({ length: places }, async () => { while (i < most) if (!(await refused(queue[i++]))) return; }));
}

/** The requests of a round on a crowded node, when takeovers and closings both wait: a shared takeover costs two and a shared closing one, each serves up to PACK. One of each, then whatever has more at stake per request. Both lists in the order of the
 *  queue, as what is at stake for each. A closing that waits costs the buffer with every step of the price, so in a crash that breaks many at once most of them go to closings */
export function split(requests: number, takes: readonly bigint[], closes: readonly bigint[]): { takes: number; closes: number } {
  const sum = (l: readonly bigint[], n: number) => l.slice(n * PACK, (n + 1) * PACK).reduce((s, x) => s + x, 0n), out = { takes: takes.length ? 1 : 0, closes: closes.length ? 1 : 0 }; let left = requests - 2 * out.takes - out.closes;
  while (left > 0) { const t = left > 1 && out.takes * PACK < takes.length ? sum(takes, out.takes) : -1n, c = out.closes * PACK < closes.length ? 2n * sum(closes, out.closes) : -1n; if (t < 0n && c < 0n) break; if (c >= t) { out.closes++; left--; } else { out.takes++; left -= 2; } }
  return out;
}

/** adds one piece of work on a portfolio */
type Add = (list: Item[], c: Check, kind: Kind, own: boolean, ixs: TransactionInstruction[], text: string) => void;
/** may this kind of work be done on this portfolio now? */
type Idle = (c: Check, kind: Kind, own: boolean) => boolean;

export class Liquidator {
  readonly stats = { portfolios: 0, inTrouble: 0, broke: 0, held: 0, unknown: 0, unserved: 0, takeovers: 0, liquidations: 0, refreshes: 0, saves: 0, cleared: 0, resolved: 0, claimed: 0, holding: 0, freeTakeover: "0", freeTakeoverUser: "0" };
  /** something is urgent: the next round comes at once. On our own markets, and on those of users */
  hot = false; hotUser = false;
  /** how many had to be taken over or closed in the last round */ private waiting = 0;
  /** requests that a round needs now: the read and the prices; when somebody is in trouble also the fates and one more now and then (a blockhash, a list), and two for every seven who wait, up to three times */
  get needs(): number { return this.waiting ? 4 + 2 * Math.min(3, Math.ceil(this.waiting / PACK)) : 2; }
  /** portfolio -> since when it is in trouble, and why nothing was done yet */
  readonly risk = new Map<string, { sinceMs: number; why: string; text: string; own: boolean }>();
  readonly alarms = new Map<string, string>(); /** the same about markets of users */ readonly userAlarms = new Map<string, string>();
  /** by laneKey: when he was last waited for because of a gain on ours, or only on markets of users */ private readonly saving = new Map<string, number>(); /** by laneKey: when those who owe his gain were sent on their own */ private readonly paid = new Map<string, number>(); private readonly refreshed = new Map<string, number>();
  /** portfolio -> what was sent for it and shows no effect yet (by `id`), with what it looked like then */ private readonly sent = new Map<string, Map<string, string>>(); private readonly said = new Map<string, number>();
  /** who is in the queue of our own markets, or has something under way there: users' work leaves him alone */ private front: ReadonlySet<string> = new Set();
  /** market -> its mark, and how far it moves in a round */ private readonly speeds = new Map<string, { mark: bigint; bps: number }>(); /** portfolio -> until when it shares only with others who were refused */ private readonly apart = new Map<string, number>(); /** with one shared transaction in a round: whose turn it is */ private turn = false;
  /** the share of users' markets in one round */ private readonly their: ReturnType<typeof userLane>;
  private readonly manifest: ReadonlySet<string>; /** our takeover portfolios */ readonly mine: ReadonlySet<string>;
  constructor(private readonly o: LiquidatorOptions) { this.their = userLane(o.userPurse.perMin); this.manifest = new Set(o.pins.official.map((x) => x.market.toBase58())); this.mine = new Set(o.takers.map((k) => k.toBase58())); }

  private alarmsOf(taker: string): Map<string, string> { return this.o.userTakers.has(taker) ? this.userAlarms : this.alarms; }
  private once(key: string, line: string, everyMs = 120_000): void { const t = this.o.now(), at = this.said.get(key); if (at !== undefined && t - at < everyMs) return; this.said.set(key, t); this.o.log(line); if (this.said.size > 5_000) this.said.clear(); }

  /** the markets of one class: the manifest's, or all others */
  private on(own: boolean): (k: string) => boolean { return (k) => this.manifest.has(k) === own; }
  /** Is this work ours? A takeover: when a position on ours can be taken. A closing: when he has a loss on ours. A gain: when it is one on ours that keeps him. A dollar of it at least, unless he has nothing on
   *  users' markets: a little BTC in a stranger's portfolio makes nothing ours */
  private own(r: Pick<Round, "markets">, c: Check): boolean {
    const ours = this.on(true), counts = (x: bigint) => x >= DOLLAR || (x > 0n && c.p.legs.every((l) => ours(mkt(l)))); if (c.state === "takeover") return c.risk.some((x) => ours(x.market));
    if (c.state === "broke") return counts([...c.losses].reduce((n, [k, x]) => (ours(k) ? n + x : n), 0n)) || c.p.legs.every((l) => ours(mkt(l))); if (c.state === "unknown") return c.p.legs.some((l) => ours(mkt(l)));
    return counts(savedBy(c, r.markets, ours));
  }
  /** THE order of all urgent work (`inTime`): how many rounds he has left, and what the buffers of these markets would pay for him. Nothing that was refused before, no count and no turn has a part in it */
  private order<T>(r: Pick<Round, "markets">, own: boolean, list: readonly T[], of: (x: T) => { key: string; p: Pick<Pfl, "capital" | "legs"> }, /** takeovers, closings and saves have places of their own */ kind: (x: T) => string = () => ""): T[] {
    const on = this.on(own), rows = list.map((x) => { const { key, p } = of(x); return { x, key, stake: atStake(p, r.markets, on), v: valueOn(p, r.markets, on), left: roundsLeft(p, r.markets, on, this.speed), kind: kind(x) }; }), { alone, packs } = this.places(own, false, Infinity), one = own ? PLACES : this.their.places;
    return inTime(rows.sort((a, b) => up(a.stake, b.stake) || up(a.v, b.v) || (a.key < b.key ? -1 : 1)), (k) => (k === "takeover" ? alone + packs * PACKED : one)).map((y) => y.x);
  }
  /** how far the price of this market moves in a round now, in bps */
  readonly speed = (market: string): number => Math.max(SPEED_MIN, this.speeds.get(market)?.bps ?? 0);
  private watch(markets: Markets): void {
    for (const [k, m] of markets) { const was = this.speeds.get(k), d = !was || was.mark === 0n ? 0n : m.markPrice > was.mark ? m.markPrice - was.mark : was.mark - m.markPrice; this.speeds.set(k, { mark: m.markPrice, bps: Math.max(was && was.mark > 0n ? Number((d * 10_000n) / was.mark) : 0, (was?.bps ?? 0) * CALM) }); }
    for (const k of this.speeds.keys()) if (!markets.has(k)) this.speeds.delete(k);
  }
  /** transactions for takeovers in one round: with one trader each, and shared ones. `n` = traders in the queue */
  private places(own: boolean, slow: boolean, n: number, /** the first of the queue */ first?: Job, /** requests for them, when closings need some too */ left = this.o.chain.left): { alone: number; packs: number } {
    // a crowded node: two requests serve seven who share a transaction, or one alone. So alone goes only the first of all, when he has a gain to try first (one more request is for the prices)
    if (left < Infinity) { const alone = first?.save ? 1 : 0; return { alone, packs: Math.min(own ? PACKS[1] : this.their.places, Math.max(own || left >= 2 ? 1 - alone : 0, Math.floor((left - 1) / 2) - alone)) }; }
    if (own) return slow ? { alone: SLOW, packs: 1 } : { alone: PLACES, packs: Math.max(PACKS[0], Math.min(PACKS[1], Math.floor(this.o.chain.own.level / PACK_REQUESTS))) };
    const all = slow ? SLOW : this.their.places; if (n <= all) return { alone: all, packs: 0 }; const alone = Math.max(1, Math.floor(all / 3)); return { alone, packs: all - alone };
  }
  private queue(r: Pick<Round, "markets">, own: boolean, all: Iterable<Check>): Check[] {
    const on = this.on(own); return this.order(r, own, [...all].filter((c) => (inTrouble(c) || c.state === "held" || c.collects) && (this.own(r, c) === own || (!own && c.state === "takeover" && c.risk.some((x) => on(x.market))))), (c) => ({ key: c.p.key, p: c.after ?? c.p }), (c) => c.state);
  }

  /** what the next read has to contain. `first`: for our own request, ours in trouble or near it by what is at stake, with the markets of those in trouble. `more`: the same for users' markets, at most `most`.
   *  `rest`: everybody else, whoever was read longest ago first */
  wants(r: Pick<Round, "markets" | "served" | "book" | "users">, most: number): { first: PublicKey[]; more: PublicKey[]; rest: PublicKey[] } {
    const first = new Set<string>(), more = new Set<string>(), ours = this.on(true), rows = r.book.on(new Set(r.served.keys())), urgent = (k: string) => this.sent.has(k) || this.risk.has(k), at = (k: string) => r.book.rows.get(k)?.slot ?? 0;
    for (const x of this.o.outbox.recs) if (x.slot === null || x.err !== null || x.slot > at(x.victim) || x.slot > at(x.taker)) for (const k of [x.victim, x.taker]) (ours(x.market) ? first : more).add(k);
    const need = rows.filter((x) => urgent(x.p.key) || Book.near(x.p, r.markets)), mine = need.filter((x) => x.p.legs.some((l) => ours(mkt(l)))), of = (x: Row) => ({ key: x.p.key, p: x.p });
    for (const x of this.order(r, true, mine, of)) { first.add(x.p.key); if (this.risk.get(x.p.key)?.own) for (const l of x.p.legs) first.add(mkt(l)); }
    if (r.users) for (const x of this.order(r, false, need.filter((x) => !first.has(x.p.key)), of).sort((a, b) => Number(urgent(b.p.key)) - Number(urgent(a.p.key)))) if (more.size < Math.min(most, PFLS)) more.add(x.p.key);
    const rest = rows.filter((x) => !first.has(x.p.key) && !more.has(x.p.key) && (r.users || x.p.legs.some((l) => ours(mkt(l))))).sort((a, b) => a.readMs - b.readMs); return { first: [...first].map(keyOf), more: [...more].map(keyOf), rest: rest.map((x) => keyOf(x.p.key)) };
  }

  private checks(r: Round): Map<string, Check> {
    const out = new Map<string, Check>(), slot = this.bank(r);
    for (const x of r.book.on(new Set(r.served.keys()))) { try { out.set(x.p.key, check(x.p, r.markets, slot)); } catch { /* two market numbers for one address: the read is torn; the next one tells */ } }
    return out;
  }
  /** the bank in which something sent now can land */
  private bank(r: Round): bigint { return BigInt(Math.max(r.slot, this.o.chain.slot)) + 1n; }
  /** what has to be read once more before anything is done: those with urgent work, or a market of theirs, that this round has not read. In the order of the queue; what does not fit into one request waits */
  missing(r: Round, own: boolean, all: Iterable<Check>): PublicKey[] {
    const need = new Set<string>(), old = (slot: number) => slot + BEHIND_SLOTS < r.slot, row = (k: string) => old(r.book.rows.get(k)?.slot ?? 0), list = [...all], unknown = this.order(r, own, list.filter((c) => c.state === "unknown" && this.own(r, c) === own), (c) => ({ key: c.p.key, p: c.p }));
    for (const c of [...this.queue(r, own, list), ...unknown]) { const ks = c.p.legs.map(mkt).filter((k) => old(r.marketSlot(k))); if (row(c.p.key)) ks.push(c.p.key); if (need.size + ks.length + this.mine.size > 100) break; for (const k of ks) need.add(k); }
    if (need.size) for (const k of this.mine) if (row(k)) need.add(k); return [...need].map(keyOf);
  }

  private pending(r: Round): Pending {
    const coming = new Set<string>(), hold = new Map<string, string>(), holdUser = new Map<string, string>(), takers = new Map<string, Pfl>(), shut = new Map<string, string>(), at = (k: string) => r.book.rows.get(k)?.slot ?? 0;
    for (const k of this.mine) { const row = r.book.rows.get(k); if (row && row.p.owner.equals(this.o.payer)) takers.set(row.p.key, row.p); }
    const lost = (x: Rec) => x.slot === null && x.err === null && r.slot - x.signedSlot >= LOST_SLOTS, many = new Map<string, number>(); for (const x of this.o.outbox.recs) if (lost(x)) many.set(x.taker, (many.get(x.taker) ?? 0) + 1);
    for (const x of this.o.outbox.recs) {
      // one that the program refused on chain cannot land any more: its victim is free at once. (The journal keeps it until that is final)
      const open = x.slot === null; if (open || (x.err === null && x.slot! > at(x.victim))) (this.manifest.has(x.market) ? hold : holdUser).set(x.victim, open ? `a takeover is on its way (${x.sig.slice(0, 8)}…)` : "taken over, no read shows it yet");
      if (x.err !== null || (x.slot !== null && x.slot <= at(x.taker)) || (lost(x) && many.get(x.taker) === 1)) continue;
      if (x.newLeg) coming.add(place(x.taker, x.market, x.side)); const t = takers.get(x.taker); if (!t || shut.has(x.taker)) continue;
      const next = x.newLeg ? null : credit(t, x.market, x.side, x.units, x.fee, r.markets, this.bank(r)); // a new position changes the list of markets it must be given: nothing else until it shows
      if (next) takers.set(x.taker, next); else shut.set(x.taker, "waits for our own transaction into it");
    }
    return { hold, holdUser, takers, shut, coming };
  }
  /** our money on one market of a user, at the mark: what the reads show, and in full what our transactions can bring that no read shows yet, whatever their fate */
  private heldOn(r: Round, market: string, takes: readonly Take[]): bigint {
    const m = r.markets.get(market)!, worth = (contracts: bigint) => (contracts * m.markPrice) / 1_000_000n; let sum = 0n;
    for (const k of this.mine) for (const l of r.book.rows.get(k)?.p.legs ?? []) if (mkt(l) === market) sum += notionalOf(m, l);
    for (const x of this.o.outbox.recs) if (x.market === market && (x.slot === null || x.err !== null || x.slot > (r.book.rows.get(x.taker)?.slot ?? 0))) { const planned = notionalOf(m, { side: x.side, rawBasis: x.units }), full = worth(x.most ?? 0n); sum += full > planned ? full : planned; }
    for (const x of takes) if (x.r.market === market) sum += worth(x.plan.ask); return sum;
  }

  /** is one of these on its way? For our own markets only what was sent for them counts */
  private flies(k: string, own: boolean, kinds: readonly Kind[] = KINDS): boolean { const of = this.sent.get(k); return !!of && kinds.some((x) => of.has(id(k, x, true)) || (!own && of.has(id(k, x, false)))); }
  private can(r: Round, p: Pending): (k: string, kind: Kind, own: boolean) => boolean {
    return (k, kind, own) => !p.hold.has(k) && (own || !p.holdUser.has(k)) && !this.flies(k, own) && this.o.batch.ready(id(k, kind, own), r.slot) && !(this.mine.has(k) && this.o.outbox.recs.some((x) => x.taker === k && x.err === null && (x.slot === null || x.slot > (r.book.rows.get(k)?.slot ?? 0))));
  }
  private refresh(p: Pfl): TransactionInstruction { return refreshPortfolio(this.o.pins.percolator, { dex: this.o.pins.dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((m) => m.market) }); }
  private item(c: Check, kind: Kind, own: boolean, ixs: TransactionInstruction[], text: string): Item {
    const maxPauseMs = pauseOf(kind, own), urgent = URGENT.includes(kind); return { key: id(c.p.key, kind, own), who: c.p.key, ixs, group: kind === "owes" ? "save" : kind, own, text, must: urgent, ...(urgent && own ? { rush: kind === "close" ? CLOSE_SLOTS : SAVE_SLOTS, packs: kind === "owes" } : maxPauseMs === undefined ? {} : { maxPauseMs }) };
  }
  private pays(r: Round, ms: Iterable<string>): boolean { for (const k of ms) { const v = r.served.get(k); if (v && (v.official || this.o.budgets.try(k))) return true; } return false; }
  private name(r: Round, k: string): string { return r.served.get(k)?.name ?? short(k); }

  /** sends these, and remembers what each portfolio looked like. The answer: did the program refuse the last one (the others are only there for it)? What was only not sent, because of the node, is no refusal */
  private async send(r: Round, list: readonly Item[], most: number, own: boolean): Promise<boolean> {
    if (!own) most = Math.min(most, Math.max(0, Math.floor(this.o.userPurse.level))); if (!list.length || most <= 0) return false; const { batch } = this.o, had = list.map((i) => batch.refusals(i.key)); await batch.send(list, r.slot, most, own ? undefined : this.o.userPurse); let refused = false;
    list.forEach((i, n) => {
      refused = batch.refusals(i.key) > had[n]; if (refused && i.group !== "save") r.book.again(i.own === true); if (batch.sentAt(i.key) === null) return;
      const row = i.who === undefined ? undefined : r.book.rows.get(i.who); if (row) { const of = this.sent.get(i.who!) ?? new Map<string, string>(); of.set(i.key, stamp(row.p)); this.sent.set(i.who!, of); } if (i.group === "close") this.stats.liquidations++; if (i.group === "save") this.stats.saves++;
    }); return refused;
  }

  /** One round on fresh reads. Everything for our own markets is decided and sent; what users' markets need is the answer: the caller runs it beside the next rounds, so that nothing of ours waits for it */
  async act(r: Round): Promise<() => Promise<void>> {
    const s = this.stats, flying = this.o.outbox.open(); this.watch(r.markets); this.waiting = 0; this.hot = flying.some((x) => !this.o.userTakers.has(x.taker)); this.hotUser = flying.length > 0;
    let all = this.checks(r); const need = this.missing(r, true, all.values()); if (need.length) { await r.again(need, true); all = this.checks(r); }
    if (r.slot < this.o.outbox.dropped) return async () => {}; // a node far behind: a takeover of ours would be missing in it
    // what was sent and now shows its effect
    for (const [k, of] of this.sent) { const row = r.book.rows.get(k), now = row && stamp(row.p); for (const [x, was] of of) if (now !== was) { of.delete(x); this.o.batch.landed(x); } else if (this.o.batch.ready(x, r.slot)) of.delete(x); if (!of.size) this.sent.delete(k); }
    s.portfolios = all.size; s.inTrouble = s.broke = s.held = s.unknown = s.unserved = s.holding = 0;
    for (const c of all.values()) if (c.state === "broke") s.broke++; else if (c.state === "held") s.held++; else if (c.state === "unknown") { s.unknown++; this.once(`unknown:${c.p.key}`, `WARNING ${c.p.key} cannot be judged: ${c.why}`, 600_000); }
    for (const c of all.values()) if (inTrouble(c)) s.inTrouble++; for (const k of this.risk.keys()) { const c = all.get(k); if (!c || !inTrouble(c)) this.risk.delete(k); }
    for (const [k, at] of this.saving) if (Math.abs(r.slot - at) >= SAVE_AGAIN_SLOTS) this.saving.delete(k); for (const [k, at] of this.paid) if (Math.abs(r.slot - at) >= SAVE_SLOTS) this.paid.delete(k); const t = this.o.now(); for (const [k, at] of this.refreshed) if (t - at > 10 * REFRESH_MS) this.refreshed.delete(k);
    await this.lane(r, true, { all, busy: new Set(), why: new Map(), saves: r.slow || this.o.chain.left < Infinity ? SLOW_SAVES : SAVES, going: new Set() }); this.holdings(r, this.pending(r).takers);
    for (const c of all.values()) if (inTrouble(c) && !this.own(r, c)) { if (r.users && t - (this.risk.get(c.p.key)?.sinceMs ?? t) < HOT_MS) this.hotUser = true; if (!this.risk.has(c.p.key)) this.note(r, false, [c], { why: new Map(), busy: new Set() }); }
    return async () => { if (!r.users) return; const need = r.spare ? this.missing(r, false, all.values()) : []; if (need.length) await r.again(need, false); await this.lane(r, false, { all: this.checks(r), busy: new Set(this.front), why: new Map(), saves: 0, going: new Set() }); };
  }
  /** everything for one class of markets: the urgent things at the same time, each kind with its own places, then the rest */
  private async lane(r: Round, own: boolean, w: Work): Promise<void> {
    const queue = this.queue(r, own, w.all.values()); if (own) this.front = new Set(queue.map((c) => c.p.key)); const { chain } = this.o, asked = own ? ASKED : this.their.asked, { closes, saves, takes } = this.sort(r, own, queue, w), crowded = chain.left < Infinity, on = this.on(own), at = (l: readonly Job[]) => l.map((x) => atStake(x.c.after ?? x.c.p, r.markets, on)), part = crowded && takes.length && closes.length && (own || chain.left > 3) ? split(Math.max(0, chain.left - 1), at(takes), at(closes)) : null;
    const { alone, packs } = this.places(own, r.slow, takes.length, takes[0], part ? 2 * part.takes + 1 : undefined), places = part ? part.closes : Math.min(r.slow && !crowded ? SLOW : own ? PLACES : this.their.places, Math.max(own || chain.left > 0 ? 1 : 0, chain.left));
    // closings share transactions like takeovers do: the first go alone (none with a crowded node), and whoever has a gain to try first
    const solo = chain.left < Infinity ? 0 : places, single = closes.filter((x, i) => i < solo || x.save), more = closes.filter((x, i) => i >= solo && !x.save).map((x): Item => ({ ...x.item, packs: true })), together = chain.left < Infinity ? places : r.slow ? 1 : own ? Math.max(PACKS[0], Math.min(PACKS[1], Math.floor(chain.own.level / PACK_REQUESTS))) : places;
    await Promise.all([this.takeovers(r, own, takes, alone, w).then(() => this.packs(r, own, takes, packs, w)), this.send(r, more, together, own), walk(single, places, asked, async (x) => (x.save && (await this.saves(r, own, x.save, x.c, w)) ? false : this.send(r, [x.item], 1, own))), own ? walk(saves, places, ASKED, (x) => this.parts(r, x, w)) : this.send(r, saves.flat(), this.their.few, false)]);
    if (own) this.front = new Set(w.busy); this.note(r, own, queue, w); this.waiting += takes.length + closes.length; if (chain.left > 0) await this.send(r, this.rest(r, own, w), Math.min(chain.left, own ? NORMAL : this.their.few), own);
  }
  /** the gains that keep somebody who is not in trouble: from what the traders in trouble left of the round's transactions, in the order of the queue, as many of the refreshes as there is room for */
  private async parts(r: Round, save: readonly Item[], w: Work): Promise<boolean> {
    const some = this.o.batch.pack(save).slice(0, w.saves); w.saves -= some.length; return this.send(r, some.flat(), some.length, true);
  }
  /** Sends for the gain that saves him (`sort` has put the transactions aside). Only when that went out he waits for it, once in SAVE_AGAIN_SLOTS. When it was refused, somebody who owes the gain has traded: that booked his loss,
   *  and the program closes nobody whose gain can be paid */
  private async saves(r: Round, own: boolean, items: Item[], c: Check, w: Work): Promise<boolean> {
    const mine = items[0].own === true, refused = await this.send(r, items, mine ? this.o.batch.pack(items).length + 1 : this.their.few, mine), alone = items.at(-1)!.who !== c.p.key;
    if (alone ? !items.some((i) => this.o.batch.sentAt(i.key) !== null) : refused || this.o.batch.sentAt(items.at(-1)!.key) === null) return false; if (alone) this.paid.set(laneKey(c.p.key, own), r.slot);
    this.saving.set(laneKey(c.p.key, own), r.slot); w.why.set(c.p.key, "its gain is on its way"); return true;
  }

  /** what is to be done for each trader of the queue */
  private sort(r: Round, own: boolean, queue: readonly Check[], w: Work): { closes: (Job & { item: Item })[]; saves: Item[][]; takes: Job[] } {
    const closes: (Job & { item: Item })[] = [], saves: Item[][] = [], takes: Job[] = [], { why, busy, all } = w, p = this.pending(r), can = this.can(r, p), started = performance.now(), rows = [...all.values()], slot = this.bank(r), asked = own ? ASKED : this.their.asked, { batch } = this.o, purse = () => r.users && this.o.userPurse.level >= 2; let rescues = 0, helps = 0;
    for (const c of queue) { const k = c.p.key; try {
      if (!own && performance.now() - started > WORK_MS) { why.set(k, "queued"); continue; } const trouble = inTrouble(c); if ((!own && this.front.has(k)) || (busy.has(k) && !trouble)) continue; const sv = Math.max(batch.sentAt(id(k, "save", own)) ?? -Infinity, own ? batch.sentAt(id(k, "save", false)) ?? -Infinity : -Infinity);
      const h = p.hold.get(k) ?? (own ? undefined : p.holdUser.get(k)) ?? (this.flies(k, own, ["close"]) ? "a transaction of ours is on its way" : trouble && this.paid.has(laneKey(k, own)) ? "its gain is on its way" : r.slot - sv < SAVE_SLOTS ? "its gain is on its way" : !own && (r.book.rows.get(k)?.slot ?? 0) + BEHIND_SLOTS < r.slot ? "is read again" : null); if (h) { why.set(k, h); if (own) busy.add(k); continue; }
      // losers first: they and he in one transaction, because the market pays his gain whole or not at all, at the price of that moment. A gain on users' markets is paid from their share, also when it saves him on ours
      let save: Item[] | undefined; if ((c.collects || c.gains.length) && (trouble ? ++rescues : ++helps) <= RESCUES && (trouble || performance.now() - started < WORK_MS) && !(trouble && this.saving.has(laneKey(k, own)))) for (const mine of own ? [true, false] : [false]) {
        if ((!mine && !purse()) || (!mine && own && !trouble) || !batch.ready(id(k, "save", mine), r.slot)) continue; const x = rescue(c, rows, r.markets, slot, (o) => can(o, "owes", mine) && (!busy.has(o) || w.going.has(o)), mine ? this.on(true) : undefined);
        if (x.saved || (c.state === "held" && x.refresh.length && r.slot - (this.saving.get(laneKey(k, own)) ?? -Infinity) >= PART_SLOTS)) { if (!x.saved) this.saving.set(laneKey(k, own), r.slot); const items = this.saveItems(c, x, all, mine), n = trouble ? batch.pack(items).length : 0; if (n > (mine ? w.saves : this.their.few)) continue; if (mine) w.saves -= n; // those in trouble come first, in the order of the queue
          save = items; busy.add(k); for (const o of x.refresh) { busy.add(o); w.going.add(o); this.refreshed.set(laneKey(o, mine), this.o.now()); } break; }
      }
      if (!trouble) { if (save && saves.length < (own ? ASKED : USER_SAVED)) saves.push(save); continue; }
      if (c.state === "takeover") { if (!this.mine.has(k)) takes.push({ c, save }); else if (!save) why.set(k, "it is one of our own takeover portfolios: add capital to it"); else { if (save[0].own) w.saves += batch.pack(save).length; saves.push(save); why.set(k, "its gain is on its way"); } continue; } // (`parts` takes the transactions again)
      if (closes.length >= TRIES) { why.set(k, "queued"); continue; } if (!batch.ready(id(k, "close", own), r.slot)) { why.set(k, "waits after a refusal"); continue; }
      const x = this.close(c, r, slot, own); if (typeof x === "string") { why.set(k, x); if (this.mine.has(k)) this.alarmsOf(k).set(k, `our takeover portfolio ${short(k)} is broke`); continue; }
      if (!own && closes.length % PACK === 0 && !this.pays(r, c.risk.map((l) => l.market))) { why.set(k, "its market has used up its transactions for now"); continue; }
      if (x.ends.length) this.once(`ends:${k}`, `ALARM closing ${k} ends ${x.ends.map((m) => this.name(r, m)).join("/")}: the buffer of the market does not cover the debt, the program winds it down`);
      why.set(k, "is being closed"); busy.add(k); closes.push({ c, save, item: this.item(c, "close", own, x.ixs, `LIQUIDATE ${short(k)}: owes ${usd(c.loss)}, ${usd(c.risk[0]?.short ?? 0n)} more than it has, on ${c.risk.map((l) => this.name(r, l.market)).join("/")}`) });
    } catch (e) { why.set(k, `left out: ${errText(e).slice(0, 120)}`); this.once(`error:${k}`, `WARNING ${k}: ${errText(e).slice(0, 200)}`); } } // one portfolio that cannot be worked out never costs the others their round
    return { closes, saves, takes };
  }
  private saveItems(c: Check, x: { saved: boolean; refresh: string[] }, all: Map<string, Check>, own: boolean): Item[] {
    const k = c.p.key, last = [this.refresh(c.p)], first: Check[] = [], who = x.refresh;
    for (const o of who) { const q = all.get(o)!, ix = this.refresh(q.p); if (first.length || txSize([ix, ...last], this.o.payer) > TX_MAX) first.push(q); else last.unshift(ix); }
    // too many for one transaction, or not enough to save him: they go on their own, and he is refreshed when a read shows that they paid. His own refresh beside them would be refused as long as they have not landed
    if (first.length || !x.saved) return who.map((o) => this.item(all.get(o)!, "owes", own, [this.refresh(all.get(o)!.p)], `REFRESH ${short(o)}: it owes ${x.saved ? "the" : "a part of the"} gain of ${short(k)}`));
    return [this.item(c, "save", own, last, `REFRESH ${short(k)} after ${who.length} that owe its gain`)];
  }

  /**
   * Takeovers, from the top of the queue. The node is asked about all of them at once, and they are handed over in the order of the queue. Whoever is refused is read, planned and asked once more before anybody behind
   * him gets the portfolio of his plan (its place and its money); refused twice, the others go on without him, and in the next round he is where he was.
   */
  private async takeovers(r: Round, own: boolean, jobs: readonly Job[], places: number, w: Work): Promise<void> {
    const once = new Set<string>(), over = new Set<string>(), asked = new Set<string>(), most = own ? ASKED : this.their.asked; let sent = 0;
    for (let wave = 0; wave < WAVES && sent < places && jobs.length; wave++) {
      if (wave) { const again = jobs.filter((x) => once.has(x.c.p.key) && !over.has(x.c.p.key)); if (again.length) await r.again([...new Set<string>([...this.mine, ...again.flatMap((x) => [x.c.p.key, ...x.c.p.legs.map(mkt)])])].slice(0, 100).map(keyOf), own); } // (six at most, with nine keys each)
      const p = this.pending(r), slot = this.bank(r), asks: { k: string; take: Take | null; save?: Item[] }[] = [], takes: Take[] = [], beside = new Set<string>(); let fresh = 0, tries = 0, next = 0;
      for (const { c: was, save } of jobs) {
        const k = was.p.key, second = once.has(k); if (over.has(k)) continue; if ((!second && (fresh >= places - sent || (asked.size >= most && !asked.has(k)))) || tries >= TRIES) { if (!asked.has(k)) w.why.set(k, "queued"); continue; }
        try {
          if (!own && this.front.has(k)) { over.add(k); continue; } const row = r.book.rows.get(k), c = wave && row ? check(row.p, r.markets, slot) : was; if (c.state !== "takeover") { over.add(k); w.why.set(k, "changed while we asked"); continue; }
          tries++; const take = this.take(c, r, slot, p, takes, own, second, wave && next < places ? beside : null), first = second ? undefined : save; if (typeof take === "string") { w.why.set(k, take); if (!first) { this.stats.unserved++; if (second) over.add(k); continue; } }
          if (typeof take !== "string") takes.push(take); asks.push({ k, take: typeof take === "string" ? null : take, save: first }); asked.add(k); w.busy.add(k); const at = typeof take !== "string" && take.newLeg ? place(take.taker.key, take.r.market, take.r.leg.side) : "", too = beside.has(at); if (at) beside.add(at); if (!second) { if (too) next++; else fresh++; } // (only one of them gets the place)
        } catch (e) { over.add(k); w.why.set(k, `left out: ${errText(e).slice(0, 120)}`); this.once(`error:${k}`, `WARNING ${k}: ${errText(e).slice(0, 200)}`); }
      }
      const answers = asks.map(async (x) => (x.save ? !(await this.saves(r, own, x.save, w.all.get(x.k)!, w)) : this.refuses(x.take!, own))), kept = new Set<string>(), got = new Set<string>(), sends: Promise<void>[] = []; let refused = 0, freed = false;
      for (let n = 0; n < asks.length; n++) {
        const { k, take, save } = asks[n]; if (await answers[n]) { refused++; if (take) kept.add(take.taker.key); if (once.has(k)) { over.add(k); w.why.set(k, "the program refused it twice in this round"); } else once.add(k); continue; }
        if (save) { over.add(k); freed = true; continue; } // what was planned for his takeover is free again: who had to wait for it is planned anew
        if (kept.has(take!.taker.key) || (!own && this.front.has(k))) continue; // somebody larger is asked again first, and he is planned anew; or he is in our own queue by now
        if (got.has(take!.taker.key)) { w.why.set(k, `${short(take!.taker.key)} gets another position in this round`); continue; }
        if (sent >= places) { w.why.set(k, "queued"); continue; } // those asked a second time come on top of the places
        over.add(k); sent++; if (take!.newLeg) got.add(take!.taker.key); w.why.set(k, "is being taken over"); sends.push(this.hand([take!], take!.ixs));
      }
      await Promise.all(sends); if (!refused && !freed) break;
    }
  }
  /** Those of the queue that had no place of their own: several of them, into the same takeover portfolio, in one transaction. Whoever makes the program refuse it is left out and it is asked again.
   *  For a minute he then shares only with others who were refused, so that he can not spoil it for the rest again. Neither of the two groups can use up all: each has one of the transactions, or every other round when there is only one */
  private async packs(r: Round, own: boolean, jobs: readonly Job[], most: number, w: Work): Promise<void> {
    const left = jobs.filter((x) => !x.save && !w.busy.has(x.c.p.key) && (own || !this.front.has(x.c.p.key))); if (most <= 0 || !left.length) return;
    const p = this.pending(r), slot = this.bank(r), t = this.o.now(), takes: Take[] = [], packs: Take[][] = [], open = new Map<string, Take[]>(), count = { a: 0, b: 0 }; let tries = 0; for (const [k, at] of this.apart) if (at <= t) this.apart.delete(k);
    for (const x of this.o.outbox.recs) if (x.part && Outbox.blames(x)) this.apart.set(x.victim, t + APART_MS);
    const group = (x: Job) => (this.apart.has(x.c.p.key) ? "a" : "b"), both = new Set(left.filter((x) => !p.hold.has(x.c.p.key)).slice(0, most * PACK).map(group)).size > 1; if (both && most < 2) this.turn = !this.turn;
    for (const job of left) {
      const { c } = job, k = c.p.key, g = group(job), room = () => packs.length < most - (both && !count[g === "a" ? "b" : "a"] && most > 1 ? 1 : 0); if (p.hold.has(k) || (!own && p.holdUser.has(k)) || (both && most < 2 && (g === "a") !== this.turn)) continue;
      if (!room() && ![...open].some(([x, l]) => x.startsWith(g) && l.length < PACK)) { w.why.set(k, "queued"); continue; } if (tries++ >= TRIES || takes.length >= most * PACK) break;
      try {
        const x = this.take(c, r, slot, p, takes, own, false, null, true); if (typeof x === "string") { w.why.set(k, x); continue; }
        const had = x.newLeg ? undefined : open.get(g + x.taker.key); if (had && had.length < PACK && txSize(shared([...had, x]).ixs, this.o.payer) <= TX_MAX) { had.push(x); takes.push(x); continue; }
        if (!room()) { w.why.set(k, "queued"); continue; } if (!own && !this.o.budgets.try(x.r.market)) { w.why.set(k, `${x.v.name} has used up its transactions for now`); continue; } const one = [x]; takes.push(x); packs.push(one); count[g]++; if (!x.newLeg) open.set(g + x.taker.key, one);
      } catch (e) { w.why.set(k, `left out: ${errText(e).slice(0, 120)}`); this.once(`error:${k}`, `WARNING ${k}: ${errText(e).slice(0, 200)}`); }
    }
    await Promise.all(packs.map(async (list) => {
      while (list.length) {
        const { ixs, parts } = shared(list); if (!own) this.theirs(); const v = await this.o.chain.simulate(ixs, own, ASK_MS);
        if (v.ok || !v.refused) { for (const x of list) { w.busy.add(x.c.p.key); w.why.set(x.c.p.key, "is being taken over"); } return this.hand(list, ixs, parts); }
        const bad = parts.findIndex(([from, to]) => v.index >= from && v.index < to); if (bad < 0) return; const [x] = list.splice(bad, 1), k = x.c.p.key; this.apart.set(k, t + APART_MS); w.why.set(k, "the program refused it beside others"); this.once(`refused:${k}`, `REFUSED takeover ${x.text}: ${v.code ?? ""} ${v.why}`, 60_000);
      }
    }));
  }
  /** one request for a user's market: from their purse, not from the requests of ours */
  private theirs(): void { this.o.userPurse.take(); this.o.chain.theirs(1); }
  /** would the program refuse it? Without an answer in time it is sent: the program judges it, and a trader below his margin must not wait for a node */
  private async refuses(x: Take, own: boolean): Promise<boolean> {
    if (!own) this.theirs(); const v = await this.o.chain.simulate(x.ixs, own, ASK_MS); if (v.ok || !v.refused) return false;
    this.once(`refused:${x.c.p.key}`, `REFUSED takeover ${x.text}: ${v.code ?? ""} ${v.why} | ${v.logs.slice(-3).join(" | ").slice(0, 300)}`, 60_000); return true;
  }
  private async hand(list: readonly Take[], ixs: readonly TransactionInstruction[], parts: readonly [number, number][] = []): Promise<void> {
    if (!this.o.live) { for (const x of list) this.o.log(`DRY would take over ${x.text}`); return; }
    if (!list[0].v.official) this.theirs(); try { if (await this.o.outbox.send(ixs, list.map((x, i) => ({ plan: x.text, victim: x.c.p.key, taker: x.taker.key, market: x.r.market, side: x.r.leg.side, units: x.plan.units, fee: x.plan.fee, newLeg: x.newLeg, ...(x.v.official ? {} : { most: x.plan.ask }), ...(list.length > 1 ? { part: parts[i] } : {}) })))) this.stats.takeovers += list.length; } catch (e) { this.o.log(`NOT SENT takeover ${list.map((x) => x.text).join("; ")}: ${errText(e).slice(0, 160)}`); } // no blockhash: planned again in the next round, and the rest of this one goes on
  }

  /** since when each is in trouble, and why it still is. Those for whom nothing can be done make the rounds fast only for a while */
  private note(r: Round, own: boolean, list: readonly Check[], { why, busy }: Pick<Work, "why" | "busy">): void {
    const t = this.o.now(); for (const c of list) {
      const k = c.p.key, x = this.risk.get(k), w = why.get(k) ?? x?.why ?? "queued", idle = /^(no takeover|broke, but|it is one of)/.test(w), sinceMs = x && (x.own || !own) ? x.sinceMs : t; if (own && (inTrouble(c) || busy.has(k)) && (!idle || t - sinceMs < HOT_MS)) this.hot = true; /* earlier trouble on a user's market does not count for ours */
      if (!inTrouble(c) || (!own && x?.own && this.front.has(k))) continue; if (!x || x.why !== w) this.once(`${k}:${w.replace(/\d+/g, "#")}`, `AT RISK ${k} (${c.state}, has ${usd(c.money)}, needs ${usd(c.mm)}, owes ${usd(c.loss)}): ${w}`);
      this.risk.set(k, { own: own || (x?.own === true && this.own(r, c)), sinceMs, why: w, text: `${short(k)} on ${[...new Set(c.risk.map((l) => this.name(r, l.market)))].join("/") || "?"}` });
    }
  }

  /** what is not urgent, only as far as the budget goes. For whom it is decides who pays and whether it is done now, not who else the portfolio trades with: for our own markets, or for those of users */
  private rest(r: Round, own: boolean, w: Work): Item[] {
    const list: Item[] = [], { all, busy } = w, t = this.o.now(), can = this.can(r, this.pending(r)), room = (need: "cleanup" | "refresh") => (own ? this.o.chain.room(need) : this.o.chain.room(need, `${need} for users`, this.o.chain.bucket)), official = this.on(true), rows = [...all.values()], clean = room("cleanup");
    const idle: Idle = (c, kind, o) => o === own && !busy.has(c.p.key) && can(c.p.key, kind, o) && c.state !== "unknown" && c.state !== "broke" && c.after !== null, item: Add = (l, c, kind, o, ixs, text) => { busy.add(c.p.key); l.push(this.item(c, kind, o, ixs, text)); }, pays = (ms: Iterable<string>) => this.pays(r, ms), names = (k: string) => this.name(r, k);
    // a side whose units are worth no contract: the program refuses every new position on it until they are gone. Not left to the budget: nobody can open there meanwhile
    this.wiped(r, rows, idle, item, list, pays, names, (p) => this.refresh(p));
    this.cleanup(r, rows, (c, kind, o) => clean && idle(c, kind, o), (o) => o === own && clean, item, list, pays, names);
    if (!room("refresh")) return list;
    const need = new Set<string>(), gain = new Map<string, bigint>(); for (const c of rows) for (const l of c.p.legs) { const m = r.markets.get(mkt(l)); if (!m) continue; const u = unsettledPnl(m, l); if (u > 0n) gain.set(mkt(l), (gain.get(mkt(l)) ?? 0n) + u); }
    for (const k of r.served.keys()) { const m = r.markets.get(k); if (!m) continue; const funds = M.poolFunds({ lendBps: m.maxFrontBps }, { cash: m.realizedPool, insurance: m.insurance, owed: m.totalPosPnl, lent: m.insFronted }); if (m.totalPosPnl + (gain.get(k) ?? 0n) > funds) need.add(k); }
    const owed = (c: Check, ours: boolean) => [...c.losses].reduce((n, [k, x]) => (need.has(k) && (!ours || official(k)) ? n + x : n), 0n), pay = (c: Check) => owed(c, true) >= DOLLAR || (owed(c, true) > 0n && c.p.legs.every((l) => official(mkt(l)))), last = (k: string) => t - (this.refreshed.get(laneKey(k, own)) ?? -Infinity);
    const due = rows.filter((c) => { const ms = last(c.p.key); return pay(c) === own && idle(c, "refresh", own) && c.loss >= REFRESH_MIN && owed(c, false) > 0n && (ms >= REFRESH_MS || (c.loss * 5n >= c.p.capital + c.p.totalLockedMm && ms >= REFRESH_MS / 4)); }); due.sort((a, b) => up(owed(a, own), owed(b, own)));
    for (const c of due.slice(0, REFRESH_MAX)) if (pays([...c.losses.keys()].filter((k) => need.has(k)))) { item(list, c, "refresh", own, [this.refresh(c.p)], `REFRESH ${short(c.p.key)} loss ${usd(c.loss)}`); this.refreshed.set(laneKey(c.p.key, own), t); this.stats.refreshes++; }
    return list;
  }

  /** Op 12, with the wind-down of markets that nobody serves whose old price is in the way; or why it cannot be sent. `ends`: markets that the program itself winds down with it, because
   *  their buffer does not cover the debt (it must be ABOVE the debt). That is the program's rule, and anybody may send it: waiting would only let the debt grow */
  private close(c: Check, r: Round, slot: bigint, /** closed for our own markets (`own`) */ blocks: boolean): { ixs: TransactionInstruction[]; ends: string[] } | string {
    const { pins } = this.o, mk = new Map(r.markets), first: TransactionInstruction[] = [], debt = blocks && c.risk.some((l) => this.manifest.has(l.market)), theirs = (k: string) => !this.manifest.has(k); // (not `served`: a market of the manifest that is not served for a while is still ours, and never wound down)
    // a debt on one of our own markets does not wait for a market of a user: neither for the end of its pause (the program judges its price) nor for its price. Nor does a loss there that nobody can
    // book while he is broke elsewhere (it is what the winners there are paid from), once that other price is too old anyway
    const paused = c.risk.filter((l) => r.served.get(l.market)?.halted && !(theirs(l.market) && (debt || (blocks && !youngAt(r.markets.get(l.market)!, slot)))));
    if (paused.length) return `broke, but the guardian paused ${paused.map((l) => r.served.get(l.market)!.name).join("/")}: it is judged again when there is a new price`;
    for (let i = 0; i <= MAX_LEGS; i++) {
      const x = simulateLiquidate(c.p, mk, slot); if (x.ok) return { ixs: [...first, liquidatePortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(c.p.key), markets: marketsOf(c.p).map((m) => m.market) })], ends: [...x.markets].filter(([k, m]) => m.status === STATUS.WINDDOWN && r.markets.get(k)?.status === STATUS.ACTIVE && r.served.has(k)).map(([k]) => k) };
      const old = x.code === 106 ? c.risk.find((l) => { const m = mk.get(l.market)!; return m.status === STATUS.ACTIVE && !youngAt(m, slot) && theirs(l.market) && (!r.served.has(l.market) || blocks) && slot > m.lastOracleSlot + m.maxStaleness; }) : undefined;
      if (!old) return x.code === 106 ? `broke, but the price of ${c.risk.filter((l) => l.stale).map((l) => short(l.market)).join("/")} is too old: it is closed as soon as that market has a price` : `broke, but the program would refuse: ${x.reason}`;
      if (r.served.has(old.market)) this.once(`wind:${old.market}`, `ALARM the price of ${r.served.get(old.market)!.name}, a user's market, is too old and keeps ${c.p.key} from being closed on our own market: it is wound down`); mk.set(old.market, { ...mk.get(old.market)!, status: STATUS.WINDDOWN, statusName: "WindDown" }); first.push(startWindDown(pins.percolator, { market: keyOf(old.market) }));
    }
    return "broke, but it cannot be closed";
  }

  /** plans a takeover of one position of `c` on the markets of this class; or says why none is possible now */
  private take(c: Check, r: Round, slot: bigint, { takers, shut, coming }: Pending, /** the others of this round */ takes: readonly Take[], own: boolean, /** he was refused a moment ago */ again: boolean, /** new places that somebody larger is asked for in this wave: he is asked for them beside him */ beside: ReadonlySet<string> | null = null, /** he may share a transaction: whoever sends it pays for it */ shares = false): Take | string {
    if (!this.o.takers.length) return "no takeover portfolio is configured: only closed once it is broke"; const reasons: string[] = [];
    const ours = (k: string) => r.served.get(k)?.official === true;
    for (const x of c.risk.filter((l) => this.manifest.has(l.market) === own).sort((a, b) => Number(a.stale) - Number(b.stale) || up(a.short, b.short) || up(a.notional, b.notional))) {
      const v = r.served.get(x.market), m = r.markets.get(x.market)!; if (!v) { reasons.push(`${short(x.market)} is not served`); continue; } if (v.halted) { reasons.push(`the guardian paused ${v.name}`); continue; } if (x.stale) { reasons.push(`the price of ${v.name} is too old`); continue; }
      const pool = [...takers.values()].filter((p) => this.o.userTakers.has(p.key) !== v.official), f = r.feeds.get(x.market), room = v.official ? null : this.o.userCap - this.o.userCap / 50n - this.heldOn(r, x.market, takes); // 2 % for a price that moves until it lands
      if (!pool.length) { reasons.push(v.official ? `${v.name}: no takeover portfolio is there for our own markets` : `${v.name}: no takeover portfolio is there for markets of users`); continue; }
      if (!own && (!r.users || this.o.userPurse.level < 2)) { reasons.push("queued"); continue; }
      if (!v.official && (v.maxSourceAge < MIN_SOURCE_AGE || v.maxConfBps < MIN_CONF_BPS)) { reasons.push(`the relay of ${v.name} takes a price only up to ${v.maxSourceAge} ${v.push ? "slots" : "s"} old and ${v.maxConfBps} bps unsure: it can lose its price at any time`); continue; }
      // an old one says nothing about where the price is now: the mark may be as old, and we would pay for what happened since
      if (!v.official && (!f || f.ageS > v.maxSourceAge + (v.push ? 0n : 2n))) { reasons.push(`the feed of ${v.name} has no young price`); continue; }
      if (room !== null && room <= this.o.userCap / 20n) { reasons.push(`we hold ${usd(this.o.userCap - this.o.userCap / 50n - room)} of ${v.name}, a user's market (limit ${usd(this.o.userCap)})`); continue; }
      const safetyBps = again || this.o.outbox.recs.some((q) => q.victim === c.p.key && Outbox.blames(q)) ? SAFETY_AGAIN : SAFETY; let best: { taker: Pfl; plan: TakeoverPlan; score: number } | null = null, whys: string[] = [];
      // whoever holds this side already, or will when our own transaction lands
      const holds = (p: Pfl) => coming.has(place(p.key, x.market, x.leg.side)) || p.legs.some((l) => mkt(l) === x.market && isOpen(l) && l.side === x.leg.side), busy = (p: Pfl) => shut.has(p.key) && !beside?.has(place(p.key, x.market, x.leg.side)), waits = pool.find((p) => busy(p) && holds(p)), most = room === null ? undefined : (room * 1_000_000n) / m.markPrice;
      for (const p of pool) {
        if (busy(p)) { whys.push(`${short(p.key)} ${shut.get(p.key)}`); continue; }
        const plan = planTakeover(c.p, x.market, p, r.markets, slot, { safetyBps, ...(most === undefined ? {} : { most }) }); if (!plan.ok) { whys.push(`${short(p.key)}: ${plan.why}`); continue; }
        // `last`: nobody else could take the other side of this market then. `mixed`: it has a position of the other class from before the classes were separated, and stops working when that price gets old
        const has = holds(p), last = !has && !pool.some((q) => q !== p && !holds(q)), mixed = v.official && p.legs.some((l) => !ours(mkt(l))), score = (mixed ? 40 : 0) + (last ? 15 : 0) + (plan.full ? 0 : 10) + (has ? 0 : p.legs.length ? 2 : 1);
        if (!best || score < best.score || (score === best.score && (plan.contracts > best.plan.contracts || (plan.contracts === best.plan.contracts && freeCapital(p) > freeCapital(best.taker))))) best = { taker: p, plan, score };
      }
      if (!best) { reasons.push(`${v.name}: ${whys.join("; ") || "none of the takeover portfolios is ours"}`); continue; }
      if (waits && !holds(best.taker)) { reasons.push(`${v.name}: ${short(waits.key)}, which has this side, ${shut.get(waits.key)}`); continue; }
      const { plan, taker } = best, worth = (plan.contracts * m.markPrice) / 1_000_000n;
      if (!v.official) {
        // a stranger chose this market: we buy only what is worth it at the feed's price, never at a mark that is still on its way
        const long = x.leg.side === 1, off = long ? m.markPrice - f!.price : f!.price - m.markPrice, loss = off > 0n ? (plan.contracts * off) / 1_000_000n : 0n;
        if (loss > plan.fee) { reasons.push(`the price of ${v.name} is still ${usd(loss)} behind its feed, the fee is ${usd(plan.fee)}`); continue; }
        if (!shares && !this.o.budgets.try(x.market)) { reasons.push(`${v.name} has used up its transactions for now`); continue; }
      }
      const { pins } = this.o, ixs = [...plan.refresh.map((q) => refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(q.who === "loser" ? c.p.key : taker.key), markets: q.markets.map((y) => y.market) })),
        takeover(pins.percolator, { dex: pins.dex, loserPortfolio: keyOf(c.p.key), takerPortfolio: keyOf(taker.key), taker: this.o.payer, markets: plan.passed.map((y) => y.market), market: keyOf(x.market), contracts: plan.ask })];
      const size = txSize(ixs, this.o.payer); if (size > TX_MAX) { reasons.push(`the transaction would be ${size} bytes long`); continue; }
      const newLeg = !taker.legs.some((l) => mkt(l) === x.market && isOpen(l)); const take: Take = { v, c, r: x, taker, plan, ixs, newLeg, text: `${v.name} ${x.leg.sideName} ${plan.contracts} of ${c.p.key} (${usd(worth)}${plan.full ? "" : ", a piece"}, fee ${usd(plan.fee)}) into ${short(taker.key)}` };
      if (newLeg) { shut.set(taker.key, "gets another position in this round"); coming.add(place(taker.key, x.market, x.leg.side)); } else takers.set(taker.key, plan.taker); return take;
    }
    return `no takeover: ${reasons.join("; ") || "nothing can be taken"}`;
  }

  /** the dead positions of these portfolios that can go now: those on our own markets, or else those on markets of users, never both in one item. Ours first, at most `most` of each class */
  private split(r: Round, rows: readonly Check[], most: number, idle: Idle, legs: (c: Check, mine: (l: Leg) => boolean) => Leg[]): { c: Check; own: boolean; legs: Leg[] }[] {
    const out: { c: Check; own: boolean; legs: Leg[] }[] = [], ours = (l: Leg) => r.served.get(mkt(l))?.official === true;
    for (const own of [true, false]) { let n = 0; for (const c of rows) { if (n >= most) break; const l = legs(c, (x) => ours(x) === own); if (!l.length || !idle(c, "cleanup", own)) continue; out.push({ c, own, legs: l }); n++; } } return out;
  }
  /** traders' portfolios and pools alike: anybody may clear them, nobody loses (they are worth 0) */
  private wiped(r: Round, rows: readonly Check[], idle: Idle, item: Add, list: Item[], pays: (m: Iterable<string>) => boolean, names: (k: string) => string, refresh: (p: Pfl) => TransactionInstruction): void {
    const on = new Set([...r.served.keys()].filter((k) => { const m = r.markets.get(k); return !!m && m.status === STATUS.ACTIVE && ((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n)); })); if (!on.size) return;
    for (const { c, own, legs } of this.split(r, rows, WIPED_MAX, idle, (c, mine) => deadLegs(c, r.markets).filter((l) => mine(l) && on.has(mkt(l))))) {
      if (this.queued(list, c.p.key) || !pays(legs.map(mkt))) continue;
      item(list, c, "cleanup", own, [refresh(c.p), ...legs.map((l) => clearDeadLeg(this.o.pins.percolator, { market: l.market, portfolio: keyOf(c.p.key) }))], `CLEAR ${legs.map((l) => names(mkt(l))).join("/")} of ${short(c.p.key)}: that side is worth nothing any more`); this.stats.cleared++;
    }
  }

  private cleanup(r: Round, rows: readonly Check[], idle: Idle, room: (own: boolean) => boolean, item: Add, list: Item[], pays: (m: Iterable<string>) => boolean, names: (k: string) => string): void {
    const { pins } = this.o, waits = (l: Leg) => !isOpen(l) && l.rawBasis === 0n && r.markets.get(mkt(l))?.status === STATUS.RESOLVED; // a gain waits on a resolved market: it is paid by its share
    const work = this.split(r, rows, 8, idle, (c, mine) => { const p = c.p.legs.filter((l) => mine(l) && waits(l)); return p.length ? p : deadLegs(c, r.markets).filter(mine); });
    for (const { c, own, legs } of work) try {
      if (this.queued(list, c.p.key) || !pays(legs.map(mkt))) continue;
      if (waits(legs[0])) { item(list, c, "cleanup", own, legs.map((l) => claimResolved(pins.percolator, { market: l.market, portfolio: keyOf(c.p.key), place: l.index })), `CLAIM ${legs.length} place(s) of ${short(c.p.key)}`); this.stats.claimed++; continue; }
      item(list, c, "cleanup", own, [refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(c.p.key), markets: marketsOf(c.p).map((m) => m.market) }), ...legs.map((l) => clearDeadLeg(pins.percolator, { market: l.market, portfolio: keyOf(c.p.key) }))], `CLEAR ${legs.map((l) => names(mkt(l))).join("/")} of ${short(c.p.key)}`); this.stats.cleared++;
    } catch (e) { this.once(`error:${c.p.key}`, `WARNING ${c.p.key}: ${errText(e).slice(0, 200)}`); }
    for (const [k, v] of r.served) if (room(v.official)) {
      const m = r.markets.get(k); if (!m || m.status !== STATUS.WINDDOWN || m.activeLegs !== 0n || m.oiLong || m.oiShort || m.rawBasisLong || m.rawBasisShort) { (v.official ? this.alarms : this.userAlarms).delete(`resolve:${k}`); continue; }
      if (m.realizedPool < m.totalPosPnl) { (v.official ? this.alarms : this.userAlarms).set(`resolve:${k}`, `${v.name} can be resolved, but its pool pays only ${usd(m.realizedPool)} of ${usd(m.totalPosPnl)} gains: a person decides`); continue; }
      if (this.o.batch.ready(`m:${k}`, r.slot) && pays([k])) { list.push({ key: `m:${k}`, own: v.official, ixs: [resolveMarket(pins.percolator, { market: v.market })], group: "cleanup", text: `RESOLVE ${v.name}` }); this.stats.resolved++; }
    }
  }

  private queued(list: readonly Item[], key: string): boolean { return list.some((i) => i.who === key); }
  private holdings(r: Round, takers: Map<string, Pfl>): void {
    const free = { own: 0n, user: 0n }, ours = (k: string) => r.served.get(k)?.official === true; for (const k of this.mine) if (!all_ok(r.book.rows.get(k), this.o.payer)) this.alarmsOf(k).set(k, `takeover portfolio ${short(k)} does not show or is not owned by the keeper key`); else this.alarmsOf(k).delete(k);
    for (const p of takers.values()) {
      const user = this.o.userTakers.has(p.key); free[user ? "user" : "own"] += freeCapital(p); if (!user && p.legs.some((l) => !ours(mkt(l)))) this.alarms.set(`mixed:${p.key}`, `takeover portfolio ${short(p.key)} of our own markets holds a position in a user's market: it can take nothing once that price is old. Replace it by a new one`); else this.alarms.delete(`mixed:${p.key}`);
      for (const l of p.legs) if (isOpen(l)) { this.stats.holding++; const m = r.markets.get(mkt(l)); if (m && m.status === STATUS.ACTIVE && !youngAt(m, BigInt(r.slot) + 1n)) this.alarmsOf(p.key).set(p.key, `takeover portfolio ${short(p.key)} can take nothing: the price of ${r.served.get(mkt(l))?.name ?? short(mkt(l))}, where it has a position, is too old`); }
    }
    this.stats.freeTakeover = free.own.toString(); this.stats.freeTakeoverUser = free.user.toString();
    if (!this.o.userTakers.size && [...r.served.values()].some((v) => !v.official && (r.markets.get(v.key)?.activeLegs ?? 0n) > 0n)) this.userAlarms.set("none", "no takeover portfolio is there for markets of users: their traders are only closed once they are broke"); else this.userAlarms.delete("none");
  }
  health(): string[] {
    const t = this.o.now(), all = [...this.risk.values()].filter((x) => t - x.sinceMs > ALARM_MS).sort((a, b) => a.sinceMs - b.sinceMs), late = all.filter((x) => x.own), users = all.filter((x) => !x.own), few = [...this.userAlarms.values()];
    return [...late.slice(0, 5).map((x) => `ALARM ${x.text} in trouble for ${Math.round((t - x.sinceMs) / 1000)} s: ${x.why.slice(0, 160)}`), ...(late.length > 5 ? [`and ${late.length - 5} more portfolios in trouble`] : []), ...this.alarms.values(), ...(this.stats.holding ? [`HOLDING ${this.stats.holding} position(s) taken over (this keeper does not sell them)`] : []),
      ...(this.o.takers.length > this.o.userTakers.size && this.stats.freeTakeover === "0" ? ["ALARM no free money in the takeover portfolios"] : []), ...(this.o.outbox.journalError ? [`the journal is not written: ${this.o.outbox.journalError}`] : []), ...this.o.outbox.open().filter((x) => t - x.signedMs > 75_000).map((x) => `a takeover has an unknown fate for ${Math.round((t - x.signedMs) / 1000)} s: ${x.sig}`),
      // what is wrong on markets of users never hides what is wrong on ours, and pages nobody: anybody can bring it about
      ...users.slice(0, 2).map((x) => `a user's market: ${x.text} in trouble for ${Math.round((t - x.sinceMs) / 1000)} s: ${x.why.slice(0, 160)}`), ...(users.length > 2 ? [`and ${users.length - 2} more portfolios on markets of users`] : []), ...few.slice(0, 2), ...(few.length > 2 ? [`and ${few.length - 2} more about markets of users`] : [])];
  }
}
const all_ok = (r: Row | undefined, owner: PublicKey): boolean => !!r && r.p.owner.equals(owner);
export type { Market };
