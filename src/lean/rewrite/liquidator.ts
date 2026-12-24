/**
 * rewrite/liquidator.ts — who is refreshed, taken over, closed and cleared, in which order (design: docs/lean-keeper-rewrite.md). The arithmetic is the program's own (plan.ts on vendor/core2);
 * every plan is made on portfolios read in this round, and the program judges it again when it lands.
 *
 *   takeover (Op 15)   a position below its maintenance margin goes to one of our takeover portfolios at the mark, for a fee. Nobody who can still pay is closed.
 *   liquidate (Op 12)  only a portfolio that owes more than it has free
 *   losers first       before either, if refreshing others pays the trader a gain that saves him, that is done, and he is judged again. It has SAVE_SLOTS to land, then he is not waited for
 *   refresh (Op 10)    losers whose loss somebody else is waiting for, the largest first, once a minute at most, when the request budget allows it
 *   clear (Op 13), resolve (Op 16), claim (Op 17)   what is left on markets that wind down. A market is resolved only when its pool covers every gain: the payout share is fixed then for good
 * The keeper never starts the wind-down of a market of the manifest. Of any other it does, when that market's old price blocks the closing of a portfolio that is broke on a market of the manifest (or, for a
 * market that nobody serves, on any market here).
 *
 * TWO CLASSES: the markets of the manifest ("ours") and those that users launched. Anybody can make the second kind, trade in it and stop its price, so nothing of it may stand in the way of the first:
 *   - each class has its own takeover portfolios. The program refuses a takeover into a portfolio that has a position with an old price in ANY active market, and a portfolio has 8 places. A takeover moves one
 *     position; a trader with positions in both classes has each of them taken by its own class, ours first. (That another market of the LOSER has an old price does not matter to the program.)
 *   - in every list (reads, takeovers, closings, refreshes, clearing) ours comes first and has its own limit; transactions of the two never mix; the other class has its own purse and gives way when the
 *     request budget is low (`Round.users`)
 *   - what the keeper remembers about a trader (what is on its way, pauses after a refusal, how often he was refused, since when he is in trouble) is kept for each class and each kind of work apart: a
 *     refresh that fails because of a user's market pauses only such refreshes. Work on one of our own markets waits for nothing but its own transactions
 *   - a position goes to the portfolio that holds this side of the market already, and waits a round for it when that one is busy: two small positions at once would else use up both sides
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { MAX_LEGS, STATUS, claimResolved, clearDeadLeg, liquidatePortfolio, marketsOf, refreshPortfolio, resolveMarket, simulateLiquidate, startWindDown, takeover, unsettledPnl, math as M, type Leg, type Market } from "./vendor/core2/index.js";
import type { Batcher, Item } from "./batch.js";
import { Book, type Row } from "./book.js";
import type { Chain } from "./chain.js";
import type { Bucket, MarketBudgets } from "./budget.js";
import { TX_MAX, errText, isOpen, keyOf, mkt, txSize, type Pfl } from "./core.js";
import type { Outbox, Rec } from "./outbox.js";
import { check, credit, deadLegs, freeCapital, inTrouble, notionalOf, planTakeover, rescue, savedBy, stake, youngAt, type Check, type Markets, type RiskLeg, type TakeoverPlan } from "./plan.js";
import type { FeedPrice } from "./prices.js";
import type { Pins, Served } from "./registry.js";
import { Turns } from "./turns.js";

export interface LiquidatorOptions {
  pins: Pins; chain: Chain; outbox: Outbox; batch: Batcher; budgets: MarketBudgets; payer: PublicKey; /** all takeover portfolios */ takers: PublicKey[]; /** those of them that serve the markets of users */ userTakers: ReadonlySet<string>; /** what the markets of users may cost */ userPurse: Bucket; live: boolean; now: () => number; log: (l: string) => void;
  /** most of our money at the mark on one market that a user launched (quote atoms) */ userCap: bigint;
}
export interface Round { markets: Markets; served: ReadonlyMap<string, Served>; /** the bank of this round's read */ slot: number; feeds: ReadonlyMap<string, FeedPrice>; book: Book; /** are the markets of users acted on in this round? */ users: boolean; /** and may that cost requests of its own? */ spare: boolean }
interface Take { v: Served; c: Check; r: RiskLeg; taker: Pfl; plan: TakeoverPlan; ixs: TransactionInstruction[]; text: string; newLeg: boolean }

/** how long a trader in trouble waits for the refreshes that save him, and after how many slots he may wait again */
const SAVE_SLOTS = 15, SAVE_AGAIN_SLOTS = 150;
/** a takeover of ours not seen landing for this long no longer keeps its takeover portfolio from others (it always keeps its victim) */
const LOST_SLOTS = 30;
/** portfolios in one read at most */
const PFLS = 250;
/** in one round: for our own markets, and for those of users */
const MAX_TAKES = [6, 3], MAX_CLOSES = [6, 3], USER_TX = [4, 2], USER_WORK_MS = 300, /** for whom nothing could be done for so long the rounds are not made faster any more (a price that moves and a takeover on its way do that) */ HOT_MS = 30_000;
/** a user's relay that takes only a very young or a very sure price can be left without one at will: we buy nothing there */
const MIN_SOURCE_AGE = 30n, MIN_CONF_BPS = 50n;
const REFRESH_MIN = 250_000n, REFRESH_MS = 60_000, REFRESH_MAX = 24, WIPED_MAX = 24, ALARM_MS = 6_000;
/** money of the taker left out of a plan because prices move until it lands: one step further for every refusal of this position */
const LADDER = [100n, 500n, 1_600n];
const usd = (x: bigint) => `$${(Number(x) / 1e6).toFixed(2)}`, short = (k: string) => `${k.slice(0, 6)}…`, up = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0);
const place = (taker: string, market: string, side: number): string => `${taker}:${market}:${side}`;
/** one kind of work on one portfolio, for our own markets or for those of users. `owes`: a refresh that somebody else's gain waits for */
type Kind = "refresh" | "save" | "owes" | "close" | "cleanup"; const KINDS: readonly Kind[] = ["refresh", "save", "owes", "close", "cleanup"];
const id = (k: string, kind: Kind, own: boolean): string => `${k}:${kind}:${own ? 0 : 1}`, laneKey = (k: string, own: boolean): string => `${k}:${own ? 0 : 1}`;
/** longest pause after refusals */
const pauseOf = (kind: Kind, own: boolean): number | undefined => (kind === "save" || kind === "owes" ? 1_500 : kind === "close" ? (own ? 5_000 : 20_000) : own ? 60_000 : undefined);
/** the trader changed his positions between our read and the transaction: it names a market he left (122), or misses one (125). Nothing was wrong with the plan */
const MOVED: ReadonlySet<number> = new Set([122, 125]);
const stamp = (p: Pfl) => `${p.capital}/${p.totalLockedMm}/${p.legs.map((l) => `${l.index}:${l.side}:${l.rawBasis}:${l.entryK}:${l.posPnl}`).join()}`;

/** adds one piece of work on a portfolio */
type Add = (list: Item[], c: Check, kind: Kind, own: boolean, ixs: TransactionInstruction[], text: string) => void;
/** may this kind of work be done on this portfolio now? */
type Idle = (c: Check, kind: Kind, own: boolean) => boolean;

export class Liquidator {
  readonly stats = { portfolios: 0, inTrouble: 0, broke: 0, held: 0, unknown: 0, unserved: 0, takeovers: 0, liquidations: 0, refreshes: 0, saves: 0, cleared: 0, resolved: 0, claimed: 0, holding: 0, freeTakeover: "0", freeTakeoverUser: "0" };
  /** something is urgent: the next round comes at once. On our own markets, and on those of users */
  hot = false; hotUser = false;
  /** portfolio -> since when it is in trouble, and why nothing was done yet */
  readonly risk = new Map<string, { sinceMs: number; why: string; text: string; own: boolean }>();
  readonly alarms = new Map<string, string>(); /** the same about markets of users */ readonly userAlarms = new Map<string, string>();
  /** by laneKey: when he was last waited for because of a gain on ours, or only on markets of users */ private readonly saving = new Map<string, number>(); private readonly refreshed = new Map<string, number>(); /** by laneKey: whose turn it is */ private readonly turns = new Turns(); /** by laneKey: takeovers refused since he is in trouble that say the plan asked for too much (LADDER) */ private readonly tight = new Map<string, number>();
  /** portfolio -> what was sent for it and shows no effect yet (by `id`), with what it looked like then */ private readonly sent = new Map<string, Map<string, string>>(); private readonly said = new Map<string, number>();
  private readonly manifest: ReadonlySet<string>;
  constructor(private readonly o: LiquidatorOptions) { this.manifest = new Set(o.pins.official.map((x) => x.market.toBase58())); }

  /** `plan`: did the plan ask for too much? */
  private count(k: string, own: boolean, plan: boolean): void { const x = laneKey(k, own); this.turns.refused(x, own); if (plan) this.tight.set(x, (this.tight.get(x) ?? 0) + 1); }
  private alarmsOf(taker: string): Map<string, string> { return this.o.userTakers.has(taker) ? this.userAlarms : this.alarms; }
  private once(key: string, line: string, everyMs = 120_000): void { const t = this.o.now(), at = this.said.get(key); if (at !== undefined && t - at < everyMs) return; this.said.set(key, t); this.o.log(line); if (this.said.size > 5_000) this.said.clear(); }

  private ours(r: Pick<Round, "served">, p: Pfl): boolean { return p.legs.some((l) => r.served.get(mkt(l))?.official); }
  /** is this about one of our own markets? What it is in trouble with decides, and what it owes there while it is broke (nobody can book that before it is closed). Who only needs a gain is ours when gains on
   *  our markets are enough: a dollar of BTC must not make a stranger's winners our own work. Otherwise any place there */
  private own(r: Pick<Round, "served" | "markets">, c: Check): boolean {
    if (c.risk.length) return c.risk.some((x) => r.served.get(x.market)?.official) || (c.state === "broke" && this.owes(r, c));
    return c.state === "held" || c.collects ? savedBy(c, r.markets, (k) => r.served.get(k)?.official === true) : this.ours(r, c.p);
  }
  private owes(r: Pick<Round, "served">, c: Check): boolean { return [...c.losses.keys()].some((k) => r.served.get(k)?.official); }

  /** the portfolios of the next read, most needed first: ours and those with something on its way or in trouble, then those near trouble, at most `most`; then, up to `room`, whoever was read longest ago.
   *  In each of these, traders of our own markets come first, the largest first when they are in trouble; those of users' markets only when it is their round */
  wants(r: Pick<Round, "markets" | "served" | "book" | "users">, room: number, most: number): PublicKey[] {
    const all = r.book.on(new Set(r.served.keys())).sort((a, b) => a.readMs - b.readMs), first = all.filter((x) => this.ours(r, x.p)), rows = r.users ? [...first, ...all.filter((x) => !this.ours(r, x.p))] : first, list = new Set(this.o.takers.map((k) => k.toBase58())), rest: string[] = [];
    for (const x of this.o.outbox.recs) if (x.slot === null || x.err !== null || x.slot > (r.book.rows.get(x.victim)?.slot ?? 0) || x.slot > (r.book.rows.get(x.taker)?.slot ?? 0)) { list.add(x.victim); list.add(x.taker); }
    const urgent = (k: string) => this.sent.has(k) || this.risk.has(k), bad = rows.filter((x) => urgent(x.p.key)), risky = (x: Row) => Number(this.risk.get(x.p.key)?.own ?? false); const size = new Map(bad.map((x) => [x.p.key, x.p.legs.reduce((s, l) => (r.served.get(mkt(l))?.official ? s + l.cachedMm : s), 0n)])); bad.sort((a, b) => risky(b) - risky(a) || up(size.get(a.p.key)!, size.get(b.p.key)!)); for (const x of bad) if (list.size < most || this.ours(r, x.p)) list.add(x.p.key);
    for (const x of rows) if (!list.has(x.p.key)) (Book.near(x.p, r.markets) && list.size < (this.ours(r, x.p) ? PFLS : most) ? list.add(x.p.key) : rest.push(x.p.key));
    rest.sort((a, b) => (r.book.rows.get(a)?.readMs ?? 0) - (r.book.rows.get(b)?.readMs ?? 0)); const out = [...list].slice(0, Math.max(most, PFLS)); for (const k of rest) { if (out.length >= room) break; out.push(k); } return out.map(keyOf);
  }

  private checks(r: Round): Map<string, Check> {
    const out = new Map<string, Check>(), slot = BigInt(r.slot) + 1n;
    for (const x of r.book.on(new Set(r.served.keys()))) { try { out.set(x.p.key, check(x.p, r.markets, slot)); } catch { /* two market numbers for one address: the read is torn; the next one tells */ } }
    return out;
  }
  /** what has to be read once more before anything is done: portfolios in trouble that this round has not read, with their markets. Those of our own markets first, the largest first; what does not fit
   *  into one request waits */
  missing(r: Round): PublicKey[] {
    const need = new Set<string>(), old = (k: string) => (r.book.rows.get(k)?.slot ?? 0) < r.slot, rank = (c: Check) => (this.own(r, c) ? 0 : 2) + (inTrouble(c) || c.collects ? 0 : 1);
    const bad = [...this.checks(r).values()].filter((c) => (inTrouble(c) || c.collects || c.state === "unknown") && old(c.p.key)).map((c) => { const o = this.own(r, c); return { c, o, x: stake(c, (k) => !o || r.served.get(k)?.official === true).amount }; }).filter((q) => (r.users && r.spare) || q.o).sort((a, b) => rank(a.c) - rank(b.c) || up(a.x, b.x) || up(a.c.mm, b.c.mm)).map((q) => q.c);
    for (const c of bad) { if (need.size + c.p.legs.length + this.o.takers.length >= 100) break; need.add(c.p.key); for (const l of c.p.legs) need.add(mkt(l)); }
    if (need.size) for (const k of this.o.takers) if (old(k.toBase58())) need.add(k.toBase58());
    return [...need].slice(0, 100).map(keyOf);
  }

  /** what our own transactions do to portfolios that this read does not show yet */
  private pending(r: Round): { /** victims of takeovers on our own markets, and on those of users */ hold: Map<string, string>; holdUser: Map<string, string>; takers: Map<string, Pfl>; shut: Map<string, string>; coming: Set<string> } {
    const coming = new Set<string>(), hold = new Map<string, string>(), holdUser = new Map<string, string>(), takers = new Map<string, Pfl>(), shut = new Map<string, string>(), at = (k: string) => r.book.rows.get(k)?.slot ?? 0;
    for (const k of this.o.takers) { const row = r.book.rows.get(k.toBase58()); if (row && row.p.owner.equals(this.o.payer)) takers.set(row.p.key, row.p); }
    const lost = (x: Rec) => x.slot === null && x.err === null && r.slot - x.signedSlot >= LOST_SLOTS, many = new Map<string, number>(); for (const x of this.o.outbox.recs) if (lost(x)) many.set(x.taker, (many.get(x.taker) ?? 0) + 1);
    for (const x of this.o.outbox.recs) {
      const open = x.slot === null || x.err !== null;
      if (open || x.slot! > at(x.victim)) (this.manifest.has(x.market) ? hold : holdUser).set(x.victim, open ? `a takeover is on its way (${x.sig.slice(0, 8)}…)` : "taken over, no read shows it yet");
      if (x.err !== null || (x.slot !== null && x.slot <= at(x.taker)) || (lost(x) && many.get(x.taker) === 1)) continue;
      if (x.newLeg) coming.add(place(x.taker, x.market, x.side)); const t = takers.get(x.taker); if (!t || shut.has(x.taker)) continue;
      const next = x.newLeg ? null : credit(t, x.market, x.side, x.units, x.fee, r.markets, BigInt(r.slot) + 1n); // a new position changes the list of markets it must be given: nothing else until it shows
      if (next) takers.set(x.taker, next); else shut.set(x.taker, "waits for our own transaction into it");
    }
    return { hold, holdUser, takers, shut, coming };
  }
  /** our money on one market of a user, at the mark: what the reads show, and in full what our transactions can bring that no read shows yet, whatever their fate */
  private heldOn(r: Round, market: string, takes: readonly Take[]): bigint {
    const m = r.markets.get(market)!, worth = (contracts: bigint) => (contracts * m.markPrice) / 1_000_000n; let sum = 0n;
    for (const k of this.o.takers) for (const l of r.book.rows.get(k.toBase58())?.p.legs ?? []) if (mkt(l) === market) sum += notionalOf(m, l);
    for (const x of this.o.outbox.recs) if (x.market === market && (x.slot === null || x.err !== null || x.slot > (r.book.rows.get(x.taker)?.slot ?? 0))) { const planned = notionalOf(m, { side: x.side, rawBasis: x.units }), full = worth(x.most ?? 0n); sum += full > planned ? full : planned; }
    for (const x of takes) if (x.r.market === market) sum += worth(x.plan.ask); return sum;
  }

  /** One round on fresh reads: decide everything, send it. */
  async act(r: Round): Promise<void> {
    const { pins } = this.o, t = this.o.now(), slot = BigInt(r.slot) + 1n, all = this.checks(r), { hold, holdUser, takers, shut, coming } = this.pending(r), mine = new Set(this.o.takers.map((k) => k.toBase58())); const flying = this.o.outbox.open(); this.hot = flying.some((x) => !this.o.userTakers.has(x.taker)); this.hotUser = flying.length > 0;
    for (const x of this.o.outbox.recs) if (x.slot !== null && x.err === null) this.turns.done(laneKey(x.victim, this.manifest.has(x.market))); // one that landed ends the row of refusals
    for (const x of this.o.outbox.lost.splice(0)) this.count(x.victim, this.manifest.has(x.market), !(x.code !== null && MOVED.has(x.code))); // refused on chain: the price moved under the plan, so the next one leaves more out
    if (r.slot < this.o.outbox.dropped) return; // a node far behind: a takeover of ours would be missing in it
    // what was sent and now shows its effect
    for (const [k, of] of this.sent) { const row = r.book.rows.get(k), now = row && stamp(row.p); for (const [x, was] of of) if (now !== was) { of.delete(x); this.o.batch.landed(x); } else if (this.o.batch.ready(x, r.slot)) of.delete(x); if (!of.size) this.sent.delete(k); }
    /** is one of these on its way? For our own markets only what was sent for them counts */
    const flies = (k: string, own: boolean, kinds: readonly Kind[] = KINDS) => { const of = this.sent.get(k); return !!of && kinds.some((x) => of.has(id(k, x, true)) || (!own && of.has(id(k, x, false)))); };
    const fresh = (k: string) => (r.book.rows.get(k)?.slot ?? 0) >= r.slot, can = (k: string, kind: Kind, own: boolean) => !hold.has(k) && (own || !holdUser.has(k)) && !flies(k, own) && this.o.batch.ready(id(k, kind, own), r.slot) && !(mine.has(k) && this.o.outbox.recs.some((x) => x.taker === k && (x.slot === null || x.slot > (r.book.rows.get(k)?.slot ?? 0))));
    const s = this.stats; s.portfolios = all.size; s.inTrouble = s.broke = s.held = s.unknown = s.unserved = s.holding = 0;
    const official = (k: string) => r.served.get(k)?.official === true, own = (c: Check) => this.own(r, c), started = performance.now(), since = (c: Check) => { const x = this.risk.get(c.p.key); return x && (x.own || !own(c)) ? x.sinceMs : t; } /* earlier trouble on a user's market does not count for ours */, heat = (c: Check) => { if (t - since(c) >= HOT_MS) return; if (own(c)) this.hot = true; else this.hotUser = true; };
    const urgent: Item[] = [], normal: Item[] = [], takes: Take[] = [], busy = new Set<string>(), why = new Map<string, string>();
    const refresh = (p: Pfl) => refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((m) => m.market) });
    const item: Add = (list, c, kind, own, ixs, text) => { const maxPauseMs = pauseOf(kind, own); busy.add(c.p.key); list.push({ key: id(c.p.key, kind, own), who: c.p.key, ixs, group: kind === "owes" ? "save" : kind, own, text, must: kind === "save" || kind === "owes" || kind === "close", ...(own && kind === "close" ? { again: MOVED } : {}), ...(maxPauseMs === undefined ? {} : { maxPauseMs }) }); };
    const names = (k: string) => r.served.get(k)?.name ?? short(k), pays = (ms: Iterable<string>) => { for (const k of ms) { const v = r.served.get(k); if (v && (v.official || this.o.budgets.try(k))) return true; } return false; };

    // ---- those in trouble, in the order of turns.ts
    this.turns.next(true); if (r.users) this.turns.next(false);
    const bad = [...all.values()].filter((c) => inTrouble(c) || c.state === "held" || c.collects), order = this.turns.order(bad.map((c) => { const o = own(c), q = stake(c, (k) => !o || official(k)); return { c, key: laneKey(c.p.key, o), own: o, broke: c.state === "broke", lack: q.amount, market: q.market }; })).map((x) => x.c);
    const closes = [0, 0];
    const guard = (k: string, f: () => void) => { try { f(); } catch (e) { why.set(k, `left out: ${errText(e).slice(0, 120)}`); this.once(`error:${k}`, `WARNING ${k}: ${errText(e).slice(0, 200)}`); } }; // one portfolio that cannot be worked out never costs the others their round
    for (const c of order) guard(c.p.key, () => {
      const k = c.p.key, isTaker = mine.has(k), lane = own(c) ? 0 : 1; if (c.state === "broke") s.broke++; else if (c.state === "held") s.held++; if (inTrouble(c)) s.inTrouble++;
      if (lane && !r.users) { why.set(k, this.risk.get(k)?.why ?? "queued"); return; } if (lane && performance.now() - started > USER_WORK_MS) { why.set(k, "queued"); return; } // ours are done by now
      const sv = this.o.batch.sentAt(id(k, "save", !lane)), h = hold.get(k) ?? (lane ? holdUser.get(k) : undefined) ?? (flies(k, !lane, ["close"]) ? "a transaction of ours is on its way" : sv !== null && r.slot - sv < SAVE_SLOTS ? "its gain is on its way" : !fresh(k) ? "is read again" : null); if (h) { why.set(k, h); if (inTrouble(c)) heat(c); return; }
      // ---- losers first: they and he in one transaction, because the market pays his gain whole or not at all, at the price of that moment
      const gain = laneKey(k, c.gains.some(official)), from = this.saving.get(gain), waited = from === undefined ? 0 : Math.abs(r.slot - from), again = from === undefined || (waited >= SAVE_AGAIN_SLOTS && (lane === 1 || !inTrouble(c) || c.gains.some(official))); // for a gain in a user's market a trader in trouble on ours waits once
      if (this.o.batch.ready(id(k, "save", !lane), r.slot) && (c.collects || (c.gains.length && (again || waited < SAVE_SLOTS || c.state === "held")))) {
        const x = rescue(c, [...all.values()], r.markets, slot, (o) => can(o, "owes", !lane) && !busy.has(o), lane || inTrouble(c) ? undefined : official); // (for one in trouble on ours any gain that saves him will do)
        if (x.saved) {
          if (again) this.saving.set(gain, r.slot); const last = [refresh(c.p)], first: Check[] = []; let n = 0;
          for (const o of x.refresh) { const q = all.get(o)!, ix = refresh(q.p); if (first.length || txSize([ix, ...last], this.o.payer) > TX_MAX) first.push(q); else last.unshift(ix); busy.add(o); this.refreshed.set(laneKey(o, !lane), t); n++; }
          for (const q of first) item(urgent, q, "owes", !lane, [refresh(q.p)], `REFRESH ${short(q.p.key)}: it owes the gain of ${short(k)}`);
          item(urgent, c, "save", !lane, last, `REFRESH ${short(k)} after ${n} that owe its gain`); s.saves += n; if (inTrouble(c)) why.set(k, "its gain is on its way"); heat(c); return;
        }
        if (c.state === "held" && x.refresh.length && (again || waited >= 25)) { this.saving.set(gain, r.slot); for (const o of x.refresh) item(urgent, all.get(o)!, "owes", !lane, [refresh(all.get(o)!.p)], `REFRESH ${short(o)}: it owes a part of the gain of ${short(k)}`); s.saves += x.refresh.length; }
      }
      if (!inTrouble(c)) return; heat(c);
      if (c.state === "broke") {
        if (!this.o.batch.ready(id(k, "close", !lane), r.slot)) { why.set(k, "waits after a refusal"); return; }
        if (closes[lane] >= MAX_CLOSES[lane]) { why.set(k, "queued"); return; }
        const x = this.close(c, r, slot); if (typeof x === "string") { why.set(k, x); if (isTaker) this.alarmsOf(k).set(k, `our takeover portfolio ${short(k)} is broke`); return; }
        if (!pays(c.risk.map((l) => l.market))) { why.set(k, "its market has used up its transactions for now"); return; }
        if (x.ends.length) this.once(`ends:${k}`, `ALARM closing ${k} ends ${x.ends.map(names).join("/")}: the buffer of the market does not cover the debt, the program winds it down`); closes[lane]++; item(urgent, c, "close", !lane, x.ixs, `LIQUIDATE ${short(k)}: owes ${usd(c.loss)}, ${usd(c.risk[0]?.short ?? 0n)} more than it has, on ${c.risk.map((l) => names(l.market)).join("/")}`); why.set(k, "is being closed"); return;
      }
      if (isTaker) { why.set(k, "it is one of our own takeover portfolios: add capital to it"); return; }
      const w = this.take(c, r, slot, takers, shut, coming, takes, holdUser.has(k)); if (w) { why.set(k, w); s.unserved++; } else { why.set(k, "is being taken over"); busy.add(k); }
    });
    for (const k of this.saving.keys()) if (Math.abs(r.slot - this.saving.get(k)!) >= SAVE_AGAIN_SLOTS && !this.risk.get(k.slice(0, -2))?.own) this.saving.delete(k);
    // ---- since when each is in trouble, and why it still is
    for (const c of bad) if (inTrouble(c)) { const k = c.p.key, w = why.get(k) ?? "queued"; if (!this.risk.has(k) || this.risk.get(k)!.why !== w) this.once(`${k}:${w.replace(/\d+/g, "#")}`, `AT RISK ${k} (${c.state}, has ${usd(c.money)}, needs ${usd(c.mm)}, owes ${usd(c.loss)}): ${w}`); this.risk.set(k, { own: own(c), sinceMs: since(c), why: w, text: `${short(k)} on ${[...new Set(c.risk.map((l) => names(l.market)))].join("/") || "?"}` }); }
    for (const k of this.risk.keys()) { const c = all.get(k); if (!c || !inTrouble(c)) { this.risk.delete(k); for (const o of [true, false]) { this.turns.done(laneKey(k, o)); this.tight.delete(laneKey(k, o)); } } }
    for (const c of all.values()) if (c.state === "unknown") { s.unknown++; this.once(`unknown:${c.p.key}`, `WARNING ${c.p.key} cannot be judged: ${c.why}`, 600_000); }

    // ---- the rest, only as far as the budget goes
    // for whom it is decides who pays and whether it is done now, not who else the portfolio trades with: for our own markets, or for those of users
    const room = (need: "cleanup" | "refresh") => { const a = this.o.chain.room(need), b = r.users && this.o.chain.room(need, `${need} for users`, this.o.chain.bucket); return (own: boolean) => (own ? a : b); };
    const idle = (c: Check, kind: Kind, own: boolean) => (own || r.users) && !busy.has(c.p.key) && can(c.p.key, kind, own) && c.state !== "unknown" && c.state !== "broke" && c.after !== null, rows = [...all.values()], clean = room("cleanup"), again = room("refresh");
    // a side whose units are worth no contract: the program refuses every new position on it until they are gone. Not left to the budget: nobody can open there meanwhile
    this.wiped(r, rows, idle, item, normal, pays, names, refresh);
    this.cleanup(r, rows, (c, kind, own) => clean(own) && idle(c, kind, own), clean, item, normal, pays, names);
    if (again(true) || again(false)) {
      const need = new Set<string>(), gain = new Map<string, bigint>(); for (const c of all.values()) for (const l of c.p.legs) { const m = r.markets.get(mkt(l)); if (!m) continue; const u = unsettledPnl(m, l); if (u > 0n) gain.set(mkt(l), (gain.get(mkt(l)) ?? 0n) + u); }
      for (const [k, v] of r.served) { const m = r.markets.get(k); if (!m) continue; const funds = M.poolFunds({ lendBps: m.maxFrontBps }, { cash: m.realizedPool, insurance: m.insurance, owed: m.totalPosPnl, lent: m.insFronted }); if (m.totalPosPnl + (gain.get(k) ?? 0n) > funds && v) need.add(k); }
      const pay = (c: Check) => [...c.losses.keys()].some((k) => official(k) && need.has(k)), last = (k: string, own: boolean) => t - (this.refreshed.get(laneKey(k, own)) ?? -Infinity);
      const due = rows.filter((c) => { const o = pay(c), ms = last(c.p.key, o); return again(o) && idle(c, "refresh", o) && c.loss >= REFRESH_MIN && [...c.losses.keys()].some((k) => need.has(k)) && (ms >= REFRESH_MS || (c.loss * 5n >= c.p.capital + c.p.totalLockedMm && ms >= REFRESH_MS / 4)); }); due.sort((a, b) => Number(pay(b)) - Number(pay(a)) || up(a.loss, b.loss));
      for (const c of due.slice(0, REFRESH_MAX)) if (pays([...c.losses.keys()].filter((k) => need.has(k)))) guard(c.p.key, () => { const o = pay(c); item(normal, c, "refresh", o, [refresh(c.p)], `REFRESH ${short(c.p.key)} loss ${usd(c.loss)}`); this.refreshed.set(laneKey(c.p.key, o), t); s.refreshes++; });
    }
    for (const k of this.refreshed.keys()) if (t - this.refreshed.get(k)! > 10 * REFRESH_MS) this.refreshed.delete(k);
    this.holdings(r, takers, mine);

    const purse = this.o.userPurse, theirs = (most: number) => Math.min(most, Math.max(0, Math.floor(purse.level)));
    const go = async (list: Item[], most: number, of?: Bucket) => { if (!list.length || most <= 0) return; const had = new Map(list.map((i) => [i.key, this.o.batch.refusals(i.key)])); await this.o.batch.send(list, r.slot, most, of);
      for (const i of list) if (this.o.batch.sentAt(i.key) !== null) { const row = i.who === undefined ? undefined : r.book.rows.get(i.who); if (row) { const of = this.sent.get(i.who!) ?? new Map<string, string>(); of.set(i.key, stamp(row.p)); this.sent.set(i.who!, of); } if (i.group === "close") s.liquidations++; }
        else if (i.group !== "save" && this.o.batch.refusals(i.key) > had.get(i.key)!) { /* refused by the program; what was only not sent keeps its turn. A refused refresh says nothing about a takeover */ if (i.group === "close") this.count(i.who!, i.own === true, false); r.book.again(i.own === true); } };
    // ours are handed over first; what users' markets need is never in one transaction with them, and never uses up their number
    const ours = (l: Item[]) => l.filter((i) => i.own), others = (l: Item[]) => l.filter((i) => !i.own); await Promise.all([go(ours(urgent), 12), this.launch(takes), go(others(urgent), theirs(USER_TX[0]), purse)]); await Promise.all([go(ours(normal), 6), go(others(normal), theirs(USER_TX[1]), purse)]);
  }

  /** Op 12, with the wind-down of markets that nobody serves whose old price is in the way; or why it cannot be sent. `ends`: markets that the program itself winds down with it, because
   *  their buffer does not cover the debt (it must be ABOVE the debt). That is the program's rule, and anybody may send it: waiting would only let the debt grow */
  private close(c: Check, r: Round, slot: bigint): { ixs: TransactionInstruction[]; ends: string[] } | string {
    const { pins } = this.o, mk = new Map(r.markets), first: TransactionInstruction[] = [], debt = c.risk.some((l) => r.served.get(l.market)?.official), blocks = debt || this.owes(r, c), theirs = (k: string) => !this.manifest.has(k); // (not `served`: a market of the manifest that is not served for a while is still ours, and never wound down)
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

  /** plans a takeover of one position of `c` and adds it; or says why none is possible now */
  private take(c: Check, r: Round, slot: bigint, takers: Map<string, Pfl>, shut: Map<string, string>, coming: Set<string>, takes: Take[], /** a takeover of him on a user's market is on its way: only positions on ours */ onlyOurs = false): string | null {
    if (!this.o.takers.length) return "no takeover portfolio is configured: only closed once it is broke"; const reasons: string[] = [], holdText = "a takeover on a user's market is on its way";
    const ours = (k: string) => r.served.get(k)?.official === true;
    for (const x of [...c.risk].sort((a, b) => Number(ours(b.market)) - Number(ours(a.market)) || Number(a.stale) - Number(b.stale) || up(a.short, b.short) || up(a.notional, b.notional))) {
      const v = r.served.get(x.market), m = r.markets.get(x.market)!; if (onlyOurs && !ours(x.market)) { reasons.push(holdText); continue; } if (!v) { reasons.push(`${short(x.market)} is not served`); continue; } if (v.halted) { reasons.push(`the guardian paused ${v.name}`); continue; } if (x.stale) { reasons.push(`the price of ${v.name} is too old`); continue; }
      const lane = v.official ? 0 : 1, pool = [...takers.values()].filter((p) => this.o.userTakers.has(p.key) !== v.official), f = r.feeds.get(x.market), room = v.official ? null : this.o.userCap - this.o.userCap / 50n - this.heldOn(r, x.market, takes); // 2 % for a price that moves until it lands
      if (!pool.length) { reasons.push(v.official ? `${v.name}: no takeover portfolio is there for our own markets` : `${v.name}: no takeover portfolio is there for markets of users`); continue; }
      if (takes.filter((q) => q.v.official === v.official).length >= MAX_TAKES[lane] || (lane && (!r.users || this.o.userPurse.level < 2))) { reasons.push("queued"); continue; }
      if (!v.official && (v.maxSourceAge < MIN_SOURCE_AGE || v.maxConfBps < MIN_CONF_BPS)) { reasons.push(`the relay of ${v.name} takes a price only up to ${v.maxSourceAge} s old and ${v.maxConfBps} bps unsure: it can lose its price at any time`); continue; }
      // an old one says nothing about where the price is now: the mark may be as old, and we would pay for what happened since
      if (!v.official && (!f || f.ageS > v.maxSourceAge + 2n)) { reasons.push(`the feed of ${v.name} has no young price`); continue; }
      if (room !== null && room <= this.o.userCap / 20n) { reasons.push(`we hold ${usd(this.o.userCap - this.o.userCap / 50n - room)} of ${v.name}, a user's market (limit ${usd(this.o.userCap)})`); continue; }
      const before = Math.min(this.tight.get(laneKey(c.p.key, v.official)) ?? 0, LADDER.length - 1); let best: { taker: Pfl; plan: TakeoverPlan; score: number } | null = null, whys: string[] = [];
      // whoever holds this side already, or will when our own transaction lands
      const holds = (p: Pfl) => coming.has(place(p.key, x.market, x.leg.side)) || p.legs.some((l) => mkt(l) === x.market && isOpen(l) && l.side === x.leg.side), waits = pool.find((p) => shut.has(p.key) && holds(p)), most = room === null ? undefined : (room * 1_000_000n) / m.markPrice;
      for (const p of pool) {
        if (shut.has(p.key)) { whys.push(`${short(p.key)} ${shut.get(p.key)}`); continue; }
        const plan = planTakeover(c.p, x.market, p, r.markets, slot, { safetyBps: LADDER[before], ...(most === undefined ? {} : { most }) }); if (!plan.ok) { whys.push(`${short(p.key)}: ${plan.why}`); continue; }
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
        if (!this.o.budgets.try(x.market)) { reasons.push(`${v.name} has used up its transactions for now`); continue; }
      }
      const { pins } = this.o, ixs = [...plan.refresh.map((q) => refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(q.who === "loser" ? c.p.key : taker.key), markets: q.markets.map((y) => y.market) })),
        takeover(pins.percolator, { dex: pins.dex, loserPortfolio: keyOf(c.p.key), takerPortfolio: keyOf(taker.key), taker: this.o.payer, markets: plan.passed.map((y) => y.market), market: keyOf(x.market), contracts: plan.ask })];
      const size = txSize(ixs, this.o.payer); if (size > TX_MAX) { reasons.push(`the transaction would be ${size} bytes long`); continue; }
      const newLeg = !taker.legs.some((l) => mkt(l) === x.market && isOpen(l)); if (lane) { this.o.userPurse.take(2); this.o.chain.theirs(2); } takes.push({ v, c, r: x, taker, plan, ixs, newLeg, text: `${v.name} ${x.leg.sideName} ${plan.contracts} of ${c.p.key} (${usd(worth)}${plan.full ? "" : ", a piece"}, fee ${usd(plan.fee)}) into ${short(taker.key)}` });
      if (newLeg) { shut.set(taker.key, "gets another position in this round"); coming.add(place(taker.key, x.market, x.leg.side)); } else takers.set(taker.key, plan.taker); return null;
    }
    return `no takeover: ${reasons.join("; ") || "nothing can be taken"}`;
  }

  private async launch(takes: readonly Take[]): Promise<void> {
    await Promise.all(takes.map(async (x) => {
      const k = x.c.p.key, v = await this.o.chain.simulate(x.ixs);
      if (!v.ok && v.refused) { this.count(k, x.v.official, !(v.code != null && MOVED.has(v.code))); this.once(`refused:${k}`, `REFUSED takeover ${x.text}: ${v.code ?? ""} ${v.why} | ${v.logs.slice(-3).join(" | ").slice(0, 300)}`, 60_000); return; }
      if (!this.o.live) { this.o.log(`DRY would take over ${x.text}`); return; }
      // without an answer it is sent all the same: the program judges it, and a trader below his margin must not wait for a node
      try { if (await this.o.outbox.send(x.ixs, { plan: x.text, victim: k, taker: x.taker.key, market: x.r.market, side: x.r.leg.side, units: x.plan.units, fee: x.plan.fee, newLeg: x.newLeg, ...(x.v.official ? {} : { most: x.plan.ask }) })) this.stats.takeovers++; } catch (e) { this.o.log(`NOT SENT takeover ${x.text}: ${errText(e).slice(0, 160)}`); } // no blockhash: planned again in the next round, and the rest of this one goes on
    }));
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
  private holdings(r: Round, takers: Map<string, Pfl>, mine: Set<string>): void {
    const free = { own: 0n, user: 0n }, ours = (k: string) => r.served.get(k)?.official === true; for (const k of mine) if (!all_ok(r.book.rows.get(k), this.o.payer)) this.alarmsOf(k).set(k, `takeover portfolio ${short(k)} does not show or is not owned by the keeper key`); else this.alarmsOf(k).delete(k);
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
