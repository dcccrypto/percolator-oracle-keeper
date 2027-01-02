/**
 * saver/helper.ts — the second process: everything that can wait. Same way of working as the saver (it is one: same reads, same sending, nobody waits for another), with nodes, a key and a pace of its own, so that nothing here takes
 * anything from the saver. If it stands still for an hour no pool and no seat loses money.
 *
 * Every 20 s it reads all launched markets, all seats and all records, and does what they show:
 *   mark      the first price of a new market, and prices of markets in which nobody holds a position (the others are the saver's)
 *   wish      op 16: a close that an owner asked for on the chain himself, once the pushers have a price that is young enough for it
 *   refresh   losers of a market that owes somebody a gain
 *   clear     positions that are worth no contract keep a market from taking orders; and those of a market that winds down, or whose pool has ended
 *   resolve, claim    the end of a market, and what its seats get then
 *   crank, record     RiskController ops 2 (it sees how large the loss buffer is now, as every trade does) and 6 (a record that says more than its seat has is cut)
 *   end       op 22: every seat of a pool a day past the end of its creator's lock (ended.ts). Not in the round but after it, with the requests that it leaves over
 *   pay       the fees of a market, to those they belong to
 * What was done is not remembered: it does not show any more. (Of payouts, since when a market's fees wait and when its last one was is kept: for the order of the next.) So whoever could make us pay for nothing has to pay for it himself each time (docs/lean-saver.md, "What strangers can cost us").
 */
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { isOpen, keyOf, mkt, portfolioDexFilters, readMarket, type Mkt, type Pfl } from "../rewrite/core.js";
import { check, deadLegs, shortOf } from "../rewrite/plan.js";
import { STATUS, claimResolved, clearDeadLeg, deriveDexVault, marketsOf, refreshPortfolio, resolveMarket, unsettledPnl } from "../rewrite/vendor/core2/index.js";
import { MARKET_RECORD_SIZE, ORACLE_CLASS, deriveSplitPda, distribute, parseLauncherCfg } from "../rewrite/vendor/companions/launcher.js";
import { PUSH_AGE, PUSH_DELAY, PUSH_LIFE, closeUnder, settleClose } from "../rewrite/vendor/companions/orders.js";
import { REC_SIZE, crank, isUserMarket, parseRiskCfg, parseTakerRec, syncRec } from "../rewrite/vendor/companions/risk.js";
import { STUCK_MS } from "./lanes.js";
import { BEHIND, KEYS, inner, newerRec, refused, type Rec } from "./reader.js";
import { SEEN_SLOTS, Saver } from "./saver.js";
import { ChainTime, LAST_FEES, Rule, lastFor, together } from "./ended.js";
import { REAL } from "./purse.js";
import { creatorTo, further, nothingThere, takes } from "./payto.js";
import { RENEW, UNDER_MOST, moveMark, sizeOf, type Job, type Kind, type Pool } from "./work.js";

/** between two looks at everything, and between two looks for a new market */ const EVERY_MS = 20_000, NEW_MS = 3_000;
/** an empty market follows its feed in steps of so many bps */ const GAP_BPS = 25n;
/** after a short list of so long the others are asked whether theirs is whole */ const ASK_MS = 40_000;
/** a seat of an ended pool that was asked for so often in vain is asked for less and less often, at the least every so many slots */ const VAIN = 5, VAIN_SLOTS = 750;
/** of the markets whose token account the node refuses one is asked for again so often, and the next at once when that one is shown again */ const ODD_MS = 60_000;
/** so many losses are booked in one transaction */ const BOOK = 14; /** seats of ended pools: what is named as the money at stake at the least, and after VAIN tries at the most (purse.ts) */ const HALF = REAL / 2n;
const DOLLAR = 1_000_000n, /** a look that is so many slots old does not show a market any more */ STAND = 150, /** what somebody waits for who has left an ended pool is booked from so much on, and losses of so much: nobody comes there any more whose loss would pay it later */ CENT = 10_000n, /** the looks at the token accounts of the markets of a round of payouts end after so many (a seventh of the requests of a minute, four at the least), or when no further one may begin, after so long: a round that takes a minute has this worker replaced (STUCK_MS). One that is refused among 25 is found with 11, in one round or in several */ LOOKS = 16, LOOKS_MS = 20_000, /** a creator without a token account that can take the fees gets one from us only for this much: he can close it each time and keep the rent */ OPEN_MIN = 5n * DOLLAR;
/** for so long after its launch a market without a price is looked at every NEW_MS: its creator needs a second transaction */ const YOUNG_SLOTS = 300n;

export class Helper extends Saver {
  /** the launcher's records, as last read */ private records = new Map<string, Rec>(); /** what each of our configs counts itself, how many that are, and since when the list has fewer or lacks one that we know */ private counts = ""; private told = 0; private shortMs: number | null = null; /** so many nodes further on is one that shows what ours leaves out; 0: none */ onward = 0; private stale: { rec: PublicKey; cfg: PublicKey; market: string; portfolio: PublicKey; size: bigint }[] = []; private pays: Job[] = [];
  /** for the places of a round of payouts: when a market's payout was last sent, or could not be made up. It is forgotten when its fees no longer wait */ private readonly unpaid = new Map<string, number>(); /** the same, and kept when they were paid */ private readonly had = new Map<string, number>(); /** since when a market's fees wait; forgotten when they do not */ private readonly since = new Map<string, number>();
  /** markets whose token account the node refused when they were looked at with others: each is asked for by itself, beside the others, until it is answered or has no fees waiting */ private readonly odd = new Set<string>(); /** when one of them was asked for last */ private oddMs = -Infinity; /** how many they were when the log last said so */ private oddSaid = 0;
  /** the pieces of a refused look that no round has looked at yet. The next round takes them up: one that began with all 25 again would, with few looks, never come to the one */ private parts: string[][] = [];

  /** is the program live that closes every seat of an ended pool? */ private readonly rule = new Rule(this.o.nodes, this.o.pins.riskController, this.o.log); /** the chain's clock */ private readonly time = new ChainTime(this.o.nodes.clock);
  /** seats of ended pools: when a close was last sent, how many were in vain, which step of the fee the last one offered, whether the chain had taken none of anybody's at any of them (`dark`), and whether a look has shown since what came of it */ private readonly ends = new Map<string, { /** the market */ of: string; slot: number; n: number; step: number; dark: boolean; seen?: boolean }>(); /** the step that the chain takes now, and when it last did; null: not known, then each close offers the next one (`probe`) */ private rung: { step: number; slot: number } | null = null; private probe = 0; /** what each of those pools will hold when the closes sent since the last look have landed */ private held = new Map<string, bigint>(); private ended = false; /** in those pools: what those who have left still wait for, by the last answer, and in which slot that was (`all`: what Core owes them, `need`: what of it the pool does not hold yet), the slot of each pool's last turn; and whose losses were booked for it between two rounds: when, how often, how much */ private readonly owed = new Map<string, { slot: number; need: bigint; all: bigint }>(); private readonly turn = new Map<string, number>(); /** so many bookings since what is missing there last fell */ private readonly unmoved = new Map<string, { n: number; need: bigint; step: number }>(); /** the pools of which a close of ours has worked */ private readonly proved = new Set<string>(); private readonly booked = new Map<string, { slot: number; /** tries since one was seen to work */ n: number; /** those of them that a look has shown to be in vain */ vain: number; /** the slot of the first of them */ since: number; loss: bigint; /** what the seat was booked to before it */ from: bigint }>(); /** the slot of the last booking that a look has shown to have worked */ private works = -1; /** so many more bookings than closes lately */ private ahead = 0;

  /** every launched market, not only those with positions */
  override live(): Set<string> { return new Set([...this.records.keys(), ...super.live()]); }

  /** (it lives off lists: a node that gives none is of no use to it; nor is one that for a minute has left markets out, if another shows them) */ override get stuckMs(): number { return Math.max(this.sinceLookMs, this.onward ? this.now - this.shortMs! : 0); }
  override async round(): Promise<number> {
    const t = this.now, { nodes, perMin } = this.o, from = nodes.asked; await this.launched(); await this.see(() => 2); this.last();
    await Promise.all([this.recs(), this.fees()].map((p) => p.catch((e) => this.say("extra", `EXTRA failed: ${String(e?.message ?? e).slice(0, 160)}`))));
    const asked = nodes.asked - from, all = Math.max(EVERY_MS, (asked * 2 * 60_000) / perMin); this.owed.clear(); this.looks = Infinity; this.send(this.plan(), Math.max(3, Math.floor((perMin * all) / 60_000) - asked)); for (let i = 0; i < 6 && this.closeNext(true); i++); for (let i = 0; i < 3 && this.bookNext(); i++); /* (the plan has none for ended pools, see `ofMarket`) */
    // the next one when it is time, or sooner for whom waits: a new market, an owner who wants to close, or what had no place in this one. Never faster than our requests allow
    const pace = () => t + ((nodes.asked - from) * 60_000) / perMin; let polled = false; this.ended = false; while (this.now < t + all && !(this.now >= pace() && ((polled = true), [...this.due.values()].some((d) => d.first === null) || await this.grew().catch(() => false)))) {
      // (nobody waits: after each such question one close in an ended pool, if it still fits into this round. So who comes now is seen by one close later. None begins so late that, with two answers that take four seconds, this worker would be replaced)
      if (polled && pace() + 60_000 / perMin <= t + all && this.now - t < STUCK_MS - 15_000 && !this.bookNext()) this.closeNext(); polled = false;
      const left = pace() - this.now; await nodes.clock.sleep(left > 0 ? Math.min(NEW_MS, left) : NEW_MS); } if (!this.ended && !this.bookNext()) this.closeNext(); /* (one in each round, also when somebody always waits) */ return Math.max(50, pace() - this.now);
  }

  /** replaced for a short list: what it has not handed to a node yet is its successor's to send. Once it is left this stays so, whatever a list that comes in late says */ protected override get leaving(): boolean { return !!this.left?.aborted || (!!this.onward && this.stuckMs > STUCK_MS); }
  /** ends when this worker is left, or the process ends */ private left?: AbortSignal;
  override run(stop: AbortSignal): Promise<void> { this.left = stop; return super.run(stop); }

  // ---- pools a day past the end of their creator's lock
  protected override async get(...a: Parameters<Saver["get"]>): ReturnType<Saver["get"]> { const x = await super.get(...a); this.time.take(x.unix); return x; }
  /** is it a pool of which every seat is to be closed now? */ private over(x: Pool): boolean { return this.rule.on && lastFor(x.cfg, this.time.s) !== undefined; }
  private last(): void {
    this.held = new Map(); if (![...this.pools.values()].some(({ pool }) => lastFor(pool.cfg, this.time.s) !== undefined)) { this.ends.clear(); this.owed.clear(); this.booked.clear(); this.turn.clear(); this.unmoved.clear(); this.proved.clear(); return; } void this.rule.learn();
    // What came of the closes since the last look: the fee after which most seats are closed, those still open taken off, is the one that all begin with from now on (of two the lower), or each group of three hundred seats would find it anew. (One of several that is closed proves nothing: the saver, its owner or anybody can have done it.) It is forgotten when it is not enough any more, and when no close has worked for 750 slots: the chain may take less again. Each pool is counted by itself, and only one that we have closed seats of can say that it is not enough: one whose closes are all refused, for whatever reason, says nothing about the fee
    const by = new Map<string, { gone: number[]; open: number[] }>(); for (const [k, x] of this.ends) { const r = this.rows.get(k), is = !!r && r.p.legs.some(isOpen); if (!x.seen && (r ? r.slot : this.slot) >= x.slot + SEEN_SLOTS) { x.seen = true; if (is && x.n > VAIN) continue; /* (that seat is stuck, whatever the fee) */ const z = by.get(x.of) ?? { gone: Array<number>(VAIN).fill(0), open: Array<number>(VAIN).fill(0) }; by.set(x.of, z); (is ? z.open : z.gone)[x.step]!++; } if ((x.seen && !is) || this.slot - x.slot > 4 * VAIN_SLOTS) this.ends.delete(k); }
    // (The first one again that closed somebody: what was in vain before it was the chain's doing and not the seat's, and is forgotten)
    const net = Array<number>(VAIN).fill(-1); for (const [k, z] of by) z.gone.forEach((n, i) => { if (n && n >= z.open[i]!) { net[i] = Math.max(net[i]!, n - z.open[i]!); this.proved.add(k); } }); const won = Math.max(...net) < 0 ? -1 : net.indexOf(Math.max(...net)), { rung } = this; if (won >= 0) { if (!rung) for (const x of this.ends.values()) if (x.dark) x.n = 0; this.rung = { step: won, slot: this.slot }; } else if (rung && ([...by].some(([k, z]) => z.open[rung.step]! > 0 && this.proved.has(k)) || this.slot - rung.slot > VAIN_SLOTS)) { this.rung = null; this.probe = 0; }
  }
  /** how many requests the next look may use for who is watched. When the plan of a round had more than there were places for, it is one: a close or a booking that is sent after it does not change that */ private looks = Infinity; protected override get most(): number { return Math.min(super.most, this.looks); }
  private extra(l: Job[]): void { const { most } = this; this.send(l, 1); this.looks = most; }
  /** Who has left such a pool with a gain waits until as much of the losses is booked. Each close books what it closes, and a round books what is missing at its look; between two rounds the closes, or somebody who leaves, can run ahead of that. Then this, in place of one close: up to fourteen of the largest losses at once (fewer after a try in vain: one seat can be why all are refused; from the sixth on less and less often). Somebody waits for it, so it does not seek the lowest fee that will do as the closes do: the one that the chain last took, and while none is known, or after a try in vain, or after three bookings by which what is missing did not fall, one of the two highest. And the money at stake is all that they wait for (half of REAL at the least, see `closeNext`), not the losses that are booked: Core pays them when the last cent of it is there, and nobody before. Of several pools the one goes first whose turn was longest ago. Nobody is paid before all is booked, and each step of the mark and each close after it adds to what is missing: so bookings go first, until an answer shows that nothing is missing (what is on its way counts for nothing: a close in between would add to it), but never more of them ahead of the closes than it takes to book every seat of the pools that owe twice, and two for each. Then they take turns, so that the closes go on however much is owed */
  private bookNext(): boolean {
    // (As with the closes: what was in vain while no booking at all worked was the chain's doing and not the seat's, and is forgotten with the first one that works. One seat that has others refused is not meant: in between its tries others work)
    let good = this.works; for (const [key, b] of this.booked) { const r = this.rows.get(key); if (b.slot > good && r && r.slot >= b.slot + SEEN_SLOTS && r.p.legs.some((q) => isOpen(q) && q.entryK !== b.from)) good = b.slot; } if (good > this.works) { for (const b of this.booked.values()) if (b.n > 1 && b.since > this.works && b.slot < good) b.n = b.vain = 0; this.works = good; }
    if (this.ahead < [...this.owed].reduce((n, [k, o]) => n + (o.need > 0n ? 2 + Math.ceil((this.pools.get(k)?.pool.seats.length ?? 0) * 2 / BOOK) : 0), 0)) for (const [k, { slot, need, all }] of [...this.owed].sort(([a], [b]) => (this.turn.get(a) ?? -1) - (this.turn.get(b) ?? -1))) {
      const x = this.pools.get(k)?.pool, old = (n: number) => slot >= n + SEEN_SLOTS; if (!x || need <= 0n || !this.closes(x)) continue; const { m } = x;
      const l = x.seats.flatMap(({ p: { key } }) => { const row = this.rows.get(key), p = row?.p, y = p?.legs.find((q) => mkt(q) === k && isOpen(q)), loss = y ? -unsettledPnl(m, y) : 0n, b = this.booked.get(key), e = this.ends.get(key), seen = !!b && !!row && row.slot >= b.slot + SEEN_SLOTS, fresh = !b || (seen && y?.entryK !== b.from), n = fresh ? 0 : b!.n, vain = fresh ? 0 : seen ? b!.n : b!.vain; return !y || !p || loss < CENT || !row || (b && vain >= VAIN && slot < b.slot + Math.min(VAIN_SLOTS, 80 * 2 ** (vain - VAIN))) || !check(p, new Map([[k, m]]), BigInt(this.slot) + 1n).after || (b && !old(b.slot)) || (e && row.slot < e.slot + SEEN_SLOTS) ? [] : [{ p, loss, n, vain, since: n ? b!.since : this.slot, from: y.entryK }]; }).sort((a, b) => a.vain - b.vain || a.n - b.n || (a.loss > b.loss ? -1 : 1));
      if (!l.length) continue; /* (who was in vain twice and more goes with his like, and not with those who were not) */ const alike = l.findIndex((y) => y.vain > Math.max(1, l[0]!.vain)); if (alike > 0) l.splice(alike); l.splice([BOOK, 7, 3][l[0]!.vain] ?? 1); const still = this.unmoved.get(k)?.n ?? 0, more = Math.max(l[0]!.vain, Math.floor(still / 3)), step = more ? Math.min(VAIN - 1, Math.max(this.rung?.step ?? 0, VAIN - 3) + more) : this.rung?.step ?? VAIN - 2, id = `book:${l[0]!.p.key}`, worth = l.reduce((n, y) => n + y.loss, 0n), { percolator, dex } = this.o.pins; this.ahead++; this.turn.set(k, this.slot); this.unmoved.set(k, { n: still + 1, need, step });
      for (const { p, loss, n, vain, since, from } of l) this.booked.set(p.key, { slot: this.slot, n: n + 1, vain, since, loss, from }); this.due.set(id, { since: this.slot, first: this.slot - step, sent: -Infinity, tries: l[0]!.vain });
      this.extra([{ id, kind: "refresh", market: k, who: [], worth, stake: [all, worth, HALF].reduce((a, b) => (a > b ? a : b)), sure: true, text: `book ${x.name} ${l.length}`, ixs: () => l.map(({ p }) => refreshPortfolio(percolator, { dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((y) => y.market) })) }]); return true;
    }
    this.ahead = Math.max(0, this.ahead - 1); return false;
  }
  // (in both: what the seat holds by its own newest row. The list of the pool can be older, and one seat that is closed already would have all the others of a booking refused)
  /** can op 22 close seats of it now? */ private closes(x: Pool): boolean { const { m, feed, lp } = x; return !!lp && !!feed && m.status === STATUS.ACTIVE && isUserMarket(m) && feed.age <= PUSH_LIFE && this.over(x); }
  /** has the owner of this seat asked for its close? (A question is over after 150 slots, and in a large pool a round does not see each seat: op 22 needs none, so who is seen later than that goes first all the same) */ private asks(key: string): boolean { return this.marks.get(key)?.state === 1; }
  /** One op 22 for up to seven seats of an ended pool; false: there is nobody. Who has asked for it goes first, unless it was in vain three times (`only`: none but these and who fits in with them, as a round does it at once for all whom it knows: op 16 takes one each, and at the lowest fee). Each seat is asked for once after each look that shows it. The fee is the one that the chain last took (`rung`); while none is known each close offers four times the one before, up to the most, and then the lowest again. In vain: the company is drawn by lot, smaller each time: one seat can be why the program refuses all */
  private closeNext(only = false): boolean {
    let best: { k: string; x: Pool; l: { key: string; size: bigint; seat: PublicKey; n: number }[]; at: number } | null = null;
    for (const [k, { pool: x, slot }] of this.pools) {
      const { m } = x; if (!this.closes(x)) continue;
      const l = x.seats.flatMap(({ p }) => { const row = this.rows.get(p.key), size = row ? sizeOf(row.p, m) : 0n, had = this.ends.get(p.key), n = had?.n ?? 0; return size === 0n || !row || (had && Math.min(slot, row.slot) < had.slot + Math.max(SEEN_SLOTS, n < VAIN ? 0 : Math.min(VAIN_SLOTS, 80 * 2 ** (n - VAIN)))) ? [] : [{ key: p.key, size, seat: p.owner, n }]; });
      const at = l.length ? Math.min(...l.map((y) => this.ends.get(y.key)?.slot ?? -1)) - (l.some((y) => y.n < 3 && this.asks(y.key)) ? 1e9 : 0) : 0; if (l.length && (!best || at < best.at)) best = { k, x, l, at };
    }
    if (!best || (only && best.at > -2)) return false; const { k, x, l } = best, { m, keys, feed } = x, ask = l.filter((y) => y.n < 3 && this.asks(y.key)), from = ask.length ? ask : l, least = Math.min(...from.map((y) => y.n)), now = from.filter((y) => y.n === least), mixed = least ? now.map((y) => ({ y, d: (this.o.dice ?? Math.random)() })).sort((a, b) => a.d - b.d).slice(0, [7, 7, 3, 1][least % 4]).map(({ y }) => y) : now;
    const up = feed!.price > m.markPrice, first = together(mixed, this.held.get(k) ?? sizeOf(x.lp!, m), up, UNDER_MOST), rest = together(ask.length && !least ? l.filter((y) => !y.n && !ask.includes(y)) : [], first.held, up, UNDER_MOST - first.group.length), group = [...first.group, ...rest.group]; this.held.set(k, rest.held); this.ended = true; const of = new Map(l.map((y) => [y.key, y.seat]));
    const step = this.rung?.step ?? this.probe++ % VAIN; for (const g of group) this.ends.set(g.key, { of: k, slot: this.slot, n: least + 1, step, dark: !this.rung && (this.ends.get(g.key)?.dark ?? true) });
    // (sent like all else. For its step of the fee `first` stands so many slots back. The money at stake is half of REAL at the least: nobody can open in such a pool any more, so there is an end of small seats, and the last one would have to wait for the purse to fill up after all those before it. Later tries name half of REAL at the most: so they never use the lower half of what the purse keeps for such work, and seats that can not be closed do not keep the fee from those that can)
    const worth = group.reduce((n, g) => n + ((g.size < 0n ? -g.size : g.size) * m.markPrice) / DOLLAR, 0n), id = `end:${group[0]!.key}`; this.due.set(id, { since: this.slot, first: this.slot - step, sent: -Infinity, tries: least });
    this.extra([{ id, kind: "claim", market: k, who: [], worth: worth + 1n, stake: least < VAIN ? (worth > HALF ? worth : HALF) : worth < HALF ? worth : HALF, sure: true, text: `end ${x.name} ${group.length} of ${x.seats.length}`, ixs: () => [closeUnder(keys, { relayCfg: x.relay, source: x.source, seats: group.map((g) => ({ seat: of.get(g.key)!, portfolio: keyOf(g.key) })) })] }]); return true;
  }

  // ---- what only this one reads
  private async launched(): Promise<void> {
    const all = await this.ours((await this.many(this.o.pins.launcher, [{ dataSize: MARKET_RECORD_SIZE }])).rows);
    // (a record never goes away: a list without one that we know, or with fewer than the launcher counts, is short. What it shows is taken all the same)
    if (this.complete(all)) { this.shortMs = null; this.onward = 0; } else { this.shortMs ??= this.now; this.say("short", `LIST short: ${all.length} markets, the launcher counts ${this.told}`); }
    for (const [k, x] of this.take(all)) {
      const cur = this.places.get(k), had = this.records.get(k);
      if ((cur && newerRec(cur, x)) || (had && !newerRec(x, had))) continue;
      if (x.oracleClass === ORACLE_CLASS.feedRelay) this.records.set(k, x);
      else this.records.delete(k);
    }
    if (this.shortMs !== null && this.now - this.shortMs >= ASK_MS) this.onward = await this.better();
  }
  /** as many as the launcher counts, and every one that we know */
  private complete(l: readonly Rec[]): boolean { const shown = new Set(l.map((x) => x.market.toBase58())); return l.length >= this.told && [...this.records.keys()].every((k) => shown.has(k)); }
  /** how many nodes further on is the first that shows what we live off: a whole list of markets, every portfolio that we know to hold a position, the list of records and, now, accounts? No record and no account is taken from it: we only do not give up what ours shows for a node that shows less */
  private async better(): Promise<number> {
    const { pins } = this.o, none = { offset: 0, length: 0 }, holds = [...this.rows].filter(([, r]) => r.p.legs.some(isOpen)).map(([k]) => k);
    for (let i = 1; i < this.o.nodes.list.length; i++) try {
      if (!this.complete(await this.ours((await this.many(pins.launcher, [{ dataSize: MARKET_RECORD_SIZE }], undefined, i)).rows))) continue;
      const seats = new Set((await this.many(pins.percolator, portfolioDexFilters(pins.dex), none, i)).rows.map((x) => x.key)); if (!holds.every((k) => seats.has(k))) continue;
      await this.many(pins.riskController, [{ dataSize: REC_SIZE }], none, i);
      if ((await this.get([...this.cfgs.values()], undefined, undefined, i)).slot >= this.slot - BEHIND) return i;
    } catch { /* that one is of no more use */ }
    return 0;
  }
  /** is there a new market, one whose creator is not done yet, or a close that an owner asked for? */
  /** until when the markets of ended pools are left out of that question */ private alone = 0; /** of more than fifty of them: with which the next such question begins */ private next = 0;
  private async grew(): Promise<boolean> {
    this.owed.clear(); const cfgs = [...this.cfgs.values()], ended = this.now < this.alone ? [] : [...this.pools].filter(([, { pool, slot }]) => this.slot - slot < STAND && pool.seats.some(({ p }) => p.legs.some(isOpen)) && this.closes(pool)).map(([k]) => k); if (ended.length > 50) { const at = (this.next = (this.next + 50) % ended.length); ended.splice(0, ended.length, ...[...ended, ...ended].slice(at, at + 50)); }
    // (whether somebody waits may not hang on an ended pool: when the node refuses the question with their markets in it, for whatever reason, the same is asked without them at once, and for ten seconds after that; a market that the last looks did not show is left out from the start)
    const a = (ended.length ? await this.get([...cfgs, ...ended.map(keyOf)], undefined, () => true).catch((e) => { this.alone = this.now + 10_000; ended.length = 0; this.say("grew", `WAITS asked without the markets of ended pools: ${String(e?.message ?? e).slice(0, 120)}`); return null; }) : null) ?? await this.get(cfgs), was = this.counts, n = [...a.of].filter(([k]) => !ended.includes(k)).map(([, x]) => (x ? parseLauncherCfg(x.data).marketCount : null)); for (const k of ended) try { const m = readMarket(k, a.of.get(k)!.data); if (m.totalPosPnl < CENT) this.unmoved.delete(k); else if (m.marketId === this.pools.get(k)!.pool.m.marketId) { const need = shortOf(m), was = this.unmoved.get(k); this.owed.set(k, { slot: a.slot, need, all: m.totalPosPnl }); if (was && need < was.need) { this.unmoved.delete(k); /* (three in vain, and then one that worked: what the closes had learned is not enough any more) */ if (was.n > 3) this.rung = { step: was.step, slot: this.slot }; } } } catch { /* (the next look says what is there) */ } this.counts = n.join(); this.told = Number(n.reduce<bigint>((m, x) => m + (x ?? 0n), 0n)); return (was !== "" && was !== this.counts) || [...this.marks].some(([k, x]) => x.state === 1 && BigInt(this.slot) <= x.since + PUSH_LIFE && this.rows.get(k)?.p.legs.some(isOpen)) || [...this.records].some(([k, r]) => BigInt(this.slot) - r.launchSlot < YOUNG_SLOTS && !this.pools.get(k)?.pool.m.markPrice);
  }
  /** records of positions that say more than their seat has. One that was opened since the seats were listed looks like that too: the program cuts a record only to what is there */
  private async recs(): Promise<void> {
    const { rows } = await this.many(this.o.pins.riskController, [{ dataSize: REC_SIZE }]), by = new Map([...this.places].map(([k, x]) => [x.cfg.toBase58(), k])); this.stale = [];
    for (const row of rows) try { const r = parseTakerRec(row.data), market = by.get(r.cfg.toBase58()); if (!market || r.mag === 0n) continue; const l = this.rows.get(r.portfolio.toBase58())?.p.legs.find((x) => mkt(x) === market && isOpen(x)), has = l && (l.side === 1) === r.isLong ? l.rawBasis : 0n; if (r.mag > has) this.stale.push({ rec: new PublicKey(row.key), cfg: r.cfg, market, portfolio: r.portfolio, size: r.mag - has }); } catch { /* not a record */ }
  }
  /** `Distribute` pays all fees of a market at once, a part to its pool if the config that it was launched under says so. A token account of the protocol or the buffer that can not take them (frozen, of somebody else) holds up this market alone; for the creator another one of theirs is taken (payto.ts) */
  private async fees(): Promise<void> {
    this.pays = []; const { pins, payer } = this.o, waits = new Map([...this.pools].filter(([k, { pool }]) => this.records.has(k) && pool.m.rewardAccrued >= (!pool.m.oiLong && !pool.m.oiShort && this.over(pool) ? LAST_FEES : DOLLAR) && pool.m.bufferAuth));
    for (const k of this.unpaid.keys()) if (!waits.has(k)) this.unpaid.delete(k); for (const k of this.odd) if (!waits.has(k)) this.odd.delete(k); if (this.odd.size !== this.oddSaid) this.o.log(`FEES: the node does not show a token account of ${(this.oddSaid = this.odd.size)} of ${this.pools.size} markets`); for (const k of this.since.keys()) if (!waits.has(k)) this.since.delete(k);
    this.parts = this.parts.map((g) => g.filter((k) => waits.has(k))).filter((g) => g.length); if (!waits.size) return;
    for (const k of waits.keys()) if (!this.since.has(k)) this.since.set(k, this.now);
    const cfgs = new Map([...(await this.get([...this.cfgs.values()])).of].map(([k, a]) => [k, a && parseLauncherCfg(a.data)]));
    // Only who could be sent now is in line: who was read since the last try (one that was closed after its last look never is), and whose config the node shows. The others would keep places and use none
    const shown = (k: string) => !!cfgs.get(this.records.get(k)!.cfg.toBase58()); for (const [k, { pool }] of waits) if (!shown(k)) this.say(`pay:${k}`, `FEES of ${pool.name} wait: the node does not show the launcher's config`);
    const ready = [...waits].filter(([k, { slot }]) => slot >= (this.due.get(`pay:${k}`)?.sent ?? -Infinity) + SEEN_SLOTS && shown(k));
    // 25 places in a round, and who can not be paid by what we see here takes none of them. In the line by how long each waits: since its fees began to wait, or since its last place if that was later, paid or not (of two of the same moment first who had no place since, then the larger one). So who comes later stands behind, also one that was paid long ago.
    // The first 25 of it are looked at in every round, and one leaves the front when it is sent: so each has its turn after (markets / payouts sent a round) rounds at the latest. More are looked at while there are places and somebody is left who was not tried in vain, those first
    const placed = (k: string) => this.had.get(k) ?? -1, turn = (k: string) => Math.max(placed(k), this.since.get(k)!), was = (k: string) => Number(placed(k) >= this.since.get(k)!), line = ready.sort(([k, a], [l, b]) => turn(k) - turn(l) || was(k) - was(l) || Number(b.pool.m.rewardAccrued - a.pool.m.rewardAccrued)), vain = (k: string) => Number(this.unpaid.has(k)); line.push(...line.splice(25).sort(([k], [l]) => vain(k) - vain(l))); if (!line.length) return; const at = new Map(line.map(([k], i) => [k, i]));
    // (who is known to be refused stands behind all others and takes the place of none)
    const alone = line.filter(([k]) => this.odd.has(k)).sort(([k], [l]) => placed(k) - placed(l)); line.splice(0, line.length, ...line.filter(([k]) => !this.odd.has(k)));
    // (in pieces that one request holds beside the clock: with 25 creators whose usual account is gone there are a hundred further ones)
    const read = async (keys: PublicKey[], no?: (e: unknown) => boolean) => { const l = [...new Map(keys.map((x) => [x.toBase58(), x])).values()], of = new Map<string, { data: Buffer; owner: PublicKey } | null>(); for (let i = 0; i < l.length; i += KEYS - 1) for (const [k, a] of (await this.get(l.slice(i, i + KEYS - 1), undefined, no)).of) of.set(k, a); return of; };
    const look = async (due: typeof line, no: (e: unknown) => boolean) => {
      const ways = due.flatMap(([k, { pool }]) => { const r = this.records.get(k)!, c = cfgs.get(r.cfg.toBase58()); if (!c) return []; const split = deriveSplitPda(pins.launcher, r.key)[0]; return [{ k, pool, r, c, split, to: [c.protocolOwner, r.creator, split].map((owner) => ({ owner, at: getAssociatedTokenAddressSync(c.quoteMint, owner, true) })) }]; });
      const has = await read(ways.flatMap((w) => w.to.map((x) => x.at)), no); for (const [k] of due) this.odd.delete(k); // (answered: the node shows their accounts)
      // the creator's usual account can be somebody else's by now, or frozen: then their further ones are read
      const spoilt = ways.filter((w) => { const a = has.get(w.to[1].at.toBase58()) ?? null; return !nothingThere(a) && !takes(a, w.c.quoteMint, w.r.creator); });
      const others = new Map(await Promise.all(spoilt.map(async (w) => [w.k, await further(payer.publicKey, w.r.creator)] as const))), there = spoilt.length ? await read([...others.values()].flat().map((x) => x.at), no).catch(() => null) : has;
      // (they could not be read: those markets wait for the next round, the others are paid)
      const found = ways.flatMap((w) => {
        const { k, pool, r, c, to } = w, got = to.map((x) => has.get(x.at.toBase58()) ?? null);
        if (others.has(k) && !there) { this.say(`pay:${k}`, `FEES of ${pool.name} wait: the creator's further token accounts could not be read`); return []; }
        const bad = [0, 2].find((i) => !nothingThere(got[i]) && !takes(got[i], c.quoteMint, to[i].owner)), him = creatorTo({ payer: payer.publicKey, creator: r.creator, mint: c.quoteMint, usual: to[1].at, has: got[1], others: others.get(k) ?? [], read: (at) => there?.get(at.toBase58()) ?? null });
        if (bad !== undefined || !him) { this.say(`pay:${k}`, `FEES of ${pool.name} wait: the token account of the ${bad === 0 ? "protocol" : bad === 2 ? "buffer" : "creator"} can not take them`); return []; }
        if (him.make.length && pool.m.rewardAccrued < OPEN_MIN) { this.say(`pay:${k}`, `FEES of ${pool.name} wait: the creator has no token account that takes them, and we make one from $${OPEN_MIN / DOLLAR} on`); return []; }
        return [{ ...w, got, him }];
      });
      for (const [k] of due) if (!found.some((p) => p.k === k)) this.place(k);
      return found;
    };
    // A look whose request the node refuses, or answers with -32603 to the end of its time, is split in two, each half looked at by itself, until one market is alone: that one waits behind all others, and from now on is asked for by itself (`odd`): one of them each ODD_MS, who was asked for longest ago, and the next at once when it is shown again. Inside a split, and for those, the first -32603 is a refusal: they must not wait four seconds each. Any other error is not split.
    // The protocol's token account is in every look: when a look is refused before any was answered it is asked for by itself, and while the node does not show that one nobody under that launcher config can be paid, and nothing of it is split.
    // And a round has no more than `most` looks. They are taken in this order: the first 25 of the line, the pieces of earlier rounds, the halves of this round, more of the line, then one of those that are asked for alone. What of the halves is not reached is kept (`parts`)
    type Piece = { due: typeof line; /** a half of a refused look */ split: boolean; /** asked for by itself */ alone?: boolean };
    const plans: Awaited<ReturnType<typeof look>> = [], began = this.now, most = Math.max(4, Math.min(LOOKS, Math.floor(this.o.perMin / 7))), where = new Map(line.map((x) => [x[0], x])), held = new Set(this.parts.flat()); let looks = 0; /** does the node show the protocol's account of this launcher config? Any look that is answered says so */ const common = new Map<string, Promise<boolean>>(), /** the configs of which it does not: their markets wait, the others are paid */ dark = new Set<string>(), under = (k: string) => this.records.get(k)!.cfg.toBase58();
    const shared = async (key: string): Promise<boolean> => { const c = cfgs.get(key)!; try { await read([getAssociatedTokenAddressSync(c.quoteMint, c.protocolOwner, true)], (e) => refused(e) || inner(e)); return true; } catch (e) { if (!refused(e) && !inner(e)) throw e; this.say("pays", "FEES wait: the node does not show the protocol's token account"); return false; } };
    const queue: Piece[] = [], /** halves of markets whose config is dark: for the next round */ later: Piece[] = [], add = (i: number, between: Piece[] = []) => { const l = line.slice(i, i + 25).filter(([k]) => !held.has(k)); queue.push({ due: l, split: false }, ...between); };
    add(0, this.parts.map((g) => ({ due: g.flatMap((k) => where.get(k) ? [where.get(k)!] : []), split: true }))); this.parts = [];
    try {
      for (let from = 0; ; ) {
        if (!queue.length) { from += 25; if (plans.length >= 25 || from >= line.length || this.unpaid.has(line[from]![0])) { if (!alone.length || this.now - this.oddMs < ODD_MS) break; queue.push({ due: [alone.shift()!], split: false, alone: true }); continue; } add(from); continue; }
        if (!queue[0]!.due.length) { queue.shift(); continue; }
        if (dark.size && queue[0]!.due.some(([k]) => dark.has(under(k)))) { const q = queue.shift()!, waits = q.due.filter(([k]) => dark.has(under(k))); if (q.split) later.push({ due: waits, split: true }); queue.unshift({ ...q, due: q.due.filter(([k]) => !dark.has(under(k))) }); continue; }
        if (looks >= most || this.now - began >= LOOKS_MS) break;
        const p = queue.shift()!, { due } = p; looks++; let saw = false; if (p.alone) this.oddMs = this.now;
        try { plans.push(...(await look(due, (e) => { saw ||= inner(e); return refused(e) || ((p.split || !!p.alone) && inner(e)); }))); for (const [k] of due) common.set(under(k), Promise.resolve(true)); if (p.alone) this.oddMs = -Infinity; } catch (e) {
          if (!saw && !refused(e)) { // (no answer: the next round begins with another one)
            if (p.split) queue.push(p); else if (p.alone) this.place(due[0]![0]); if (!from && !plans.length) throw e; this.say("pays", `FEES: a further look got no answer: ${String((e as Error)?.message ?? e).slice(0, 120)}`); break;
          }
          for (const key of new Set(due.map(([k]) => under(k)))) { if (!common.has(key)) common.set(key, shared(key)); if (!(await common.get(key)!)) dark.add(key); }
          if (due.some(([k]) => dark.has(under(k)))) { queue.unshift(p); if (line.every(([k]) => dark.has(under(k)))) break; continue; }
          if (due.length > 1) { const n = Math.ceil(due.length / 2); queue.push({ due: due.slice(0, n), split: true }, { due: due.slice(n), split: true }); continue; }
          const [k, { pool }] = due[0]!; this.odd.add(k); this.place(k); this.say(`pay:${k}`, `FEES of ${pool.name} wait: the node does not show one of its token accounts`);
        }
      }
    } finally { this.parts = [...queue, ...later].filter((p) => p.split && p.due.length).map((p) => p.due.map(([k]) => k)); }
    // (in the order of the line: who waits longest is sent first when places are few)
    plans.sort((a, b) => at.get(a.k)! - at.get(b.k)!); plans.splice(25);
    // a further account can be made only once: of the markets of one creator that would make it, the one does that was tried longest ago (so one that is refused for something else keeps no other waiting). Its first try goes through the node after those of the others (or one that turns all down would get each of them); they follow when it is there. They had their place all the same: they stand before nobody else
    const makes = new Map<string, string>(), tried = (k: string) => this.unpaid.get(k) ?? -1; this.payRounds++; for (const { k, him } of plans) if (him.once) { const at = him.at.toBase58(), other = makes.get(at); if (other === undefined || tried(k) < tried(other)) makes.set(at, k); }
    for (const { k, pool, r, c, split, to, got, him } of plans) {
      const m = pool.m; if (him.once) { if (makes.get(him.at.toBase58()) !== k) { this.had.set(k, this.now); continue; } this.unpaid.set(k, this.now); const tries = [...waits.keys()].filter((l) => this.records.get(l)!.creator.equals(r.creator) && this.due.get(`pay:${l}`)?.tries).length; if (!this.due.has(`pay:${k}`)) this.due.set(`pay:${k}`, { since: this.slot, first: null, sent: -Infinity, tries }); }
      const own = (i: number) => (nothingThere(got[i]) ? [createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, to[i].at, to[i].owner, c.quoteMint)] : []), make = [...own(0), ...him.make, ...own(2)];
      this.pays.push(job("pay", k, k, m.rewardAccrued, `pay ${pool.name} $${(Number(m.rewardAccrued) / 1e6).toFixed(2)}`, () => [...make, distribute(pins.launcher, { cfg: r.cfg, record: r.key, percolator: pins.percolator, dex: pins.dex, market: r.market, splitPda: split, mint: c.quoteMint, dexVault: deriveDexVault(pins.percolator, pins.dex)[0], protocolTok: to[0].at, creatorTok: him.at, tokenProgram: TOKEN_PROGRAM_ID, bufTok: to[2].at, bufPool: m.bufferAuth!, ...(r.liquidityBps ? { liquidity: { cfg: this.places.get(k)!.cfg, portfolio: this.places.get(k)!.lp } } : {}) })]));
    }
  }
  /** rounds of payouts so far: for the tests */ private payRounds = 0;
  protected override tried(jobs: readonly Job[]): void { for (const j of jobs) if (j.kind === "pay") this.place(j.market); }
  /** Fewer places than there is to send (`drawn` is in the order of the draw). Owners' closes go first, before any payout: theirs is the work whose time runs out. Other work that is not a payout keeps the place that the draw gave it. The payouts share what is left with the rest of that work: while some of it waits, it gets half of that (rounded down). Of the payouts those go that are first in the line: by the draw a small one would not go while larger ones wait */
  protected override pick(drawn: Job[][][], places: number): Job[][][] {
    if (drawn.length <= places) return drawn;
    const kind = (l: Job[][]) => l[0]![0]!.kind, other = (l: Job[][]) => kind(l) !== "pay" && kind(l) !== "wish", due = new Set(drawn.map((l) => l[0]![0]!)), pays = this.pays.filter((j) => due.has(j));
    const kept = drawn.slice(0, places).filter(other), closes = drawn.filter((l) => kind(l) === "wish").slice(0, places - kept.length), spare = places - kept.length - closes.length;
    const given = drawn.slice(places).filter(other).slice(0, Math.max(Math.floor(spare / 2), spare - pays.length));
    return [...closes, ...kept, ...given, ...pays.slice(0, spare - given.length).map((j) => [[j]])];
  }
  private place(k: string): void { this.unpaid.set(k, this.now); this.had.set(k, this.now); }
  // (a payout without a place in a round still waits: how often it was sent decides through which node it goes next, so that is not forgotten)
  protected override kept(id: string): boolean { return id.startsWith("pay:") && this.unpaid.has(id.slice(4)); }

  // ---- what is due
  protected override wants(): Job[] {
    const slot = BigInt(this.slot), out: Job[] = [...this.pays], by = new Map<string, Pfl[]>(); for (const { p } of this.rows.values()) for (const l of p.legs) { const k = mkt(l), x = by.get(k); if (x) x.push(p); else by.set(k, [p]); }
    for (const [k, { pool }] of this.pools) try { out.push(...this.ofMarket(pool, slot, by.get(k) ?? [])); } catch (e) { this.say(`due:${k}`, `DUE ${pool.name}: ${String((e as Error).message).slice(0, 160)}`); }
    for (const s of this.stale) if (this.pools.has(s.market)) out.push(job("record", s.rec.toBase58(), s.market, 1n, `record of ${s.portfolio.toBase58().slice(0, 6)}`, () => [syncRec(this.o.pins.riskController, { cfg: s.cfg, takerPortfolio: s.portfolio, market: keyOf(s.market), takerRec: s.rec })]));
    return out;
  }
  private ofMarket(x: Pool, slot: bigint, all: readonly Pfl[]): Job[] {
    const { percolator, dex, riskController } = this.o.pins, { m, feed, agreed, lp, keys } = x, k = m.key, market = keyOf(k), out: Job[] = [], one = new Map([[k, m]]), add = (kind: Kind, who: string, worth: bigint, ixs: Job["ixs"], text = who.slice(0, 6)) => out.push(job(kind, who, k, worth, `${kind} ${x.name} ${text}`, ixs));
    const refresh = (p: Pfl) => refreshPortfolio(percolator, { dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((y) => y.market) }), active = m.status === STATUS.ACTIVE, held = m.oiLong > 0n || m.oiShort > 0n, seats = all.filter((p) => p.key !== lp?.key);
    if (active && feed && !held) { const gap = m.markPrice === 0n ? 10_000n : ((feed.target > m.markPrice ? feed.target - m.markPrice : m.markPrice - feed.target) * 10_000n) / m.markPrice; if (gap >= GAP_BPS || (slot - m.lastOracleSlot) * RENEW >= m.maxStaleness) add("mark", k, 1n, () => moveMark(x), ""); }
    if (active && lp && parseRiskCfg(x.cfg).bufferSeen !== m.buffer) add("crank", k, 1n, () => [crank(riskController, { cfg: keys.cfg, market, lpPortfolio: lp && keyOf(lp.key) })], "");
    // a wish: at the first price that is PUSH_DELAY younger. One whose worst price does not hold now waits: op 16 would only end it. So does one for which the pool holds nothing while the price is outside Core's band round the mark (what it holds less than he wants goes, and the rest stays as his wish). A halted relay holds nobody back: op 16 does not ask for it
    if (active && lp && agreed && isUserMarket(m) && agreed.age <= PUSH_AGE) for (const p of seats) {
      const w = this.marks.get(p.key), size = sizeOf(p, m); if (w?.state !== 1 || size === 0n || slot - agreed.age < w.since + PUSH_DELAY || slot + 5n > w.since + PUSH_LIFE || (this.closes(x) && (this.ends.get(p.key)?.n ?? 0) < 3)) continue; const at = size > 0n === m.markPrice < agreed.price ? m.markPrice : agreed.price; if (w.worst !== 0n && (size > 0n ? at < w.worst : at > w.worst)) continue;
      const off = at > m.markPrice ? at - m.markPrice : m.markPrice - at, pool = sizeOf(lp, m); if (off > (m.markPrice * (m.imBps > m.mmBps ? m.imBps - m.mmBps : 0n)) / 10_000n && (pool === 0n || pool > 0n === size > 0n)) continue;
      add("wish", p.key, (size < 0n ? -size : size) * m.markPrice / DOLLAR, () => [...(sizeOf(lp, m) !== 0n ? [refresh(lp)] : []), refresh(p), settleClose(keys, { seat: p.owner, portfolio: keyOf(p.key), relayCfg: x.relay, price: x.source })]);
    }
    // positions worth no contract: nobody can open on that side until they are gone
    const frozen = active && ((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n)), ends = m.status === STATUS.WINDDOWN; if (frozen || ends || (active && this.over(x))) for (const p of all) { const c = check(p, one, slot + 1n), dead = c.state === "broke" ? [] : deadLegs(c, one); if (dead.length) add("clear", p.key, 1n, () => [refresh(p), ...dead.map((l) => clearDeadLeg(percolator, { market: l.market, portfolio: keyOf(p.key) }))]); }
    if (m.status === STATUS.RESOLVED) for (const p of all) { const l = p.legs.find((y) => mkt(y) === k && !isOpen(y) && y.rawBasis === 0n); if (l) add("claim", p.key, 1n, () => [claimResolved(percolator, { market, portfolio: keyOf(p.key), place: l.index })]); }
    if (ends && !m.activeLegs && !held && !m.rawBasisLong && !m.rawBasisShort) if (m.realizedPool < m.totalPosPnl) this.say(`end:${k}`, `MARKET ${x.name} can be resolved, but its pool does not pay all gains: a person decides`); else add("resolve", k, 1n, () => [resolveMarket(percolator, { market })], "");
    // the largest losses, until they pay what others wait for. (In an ended pool `bookNext` does it, fourteen at a time and with a record of whose; what is owed there is what those wait for who have left, not what stands on the seats that are about to be closed: their closes book it)
    if (active) { const soon = this.closes(x), pnl = (p: Pfl) => { const l = p.legs.find((y) => mkt(y) === k); return l ? unsettledPnl(m, l) : 0n; }, gains = seats.reduce((n, p) => n + (pnl(p) > 0n && !(soon && (this.ends.get(p.key)?.n ?? 0) < VAIN) ? pnl(p) : 0n), 0n); let need = shortOf({ ...m, totalPosPnl: m.totalPosPnl + gains }); if (soon && m.totalPosPnl >= CENT) this.owed.set(k, { slot: this.pools.get(k)!.slot, need, all: m.totalPosPnl });
      if (m.totalPosPnl + gains >= DOLLAR) for (const p of soon ? [] : seats.filter((y) => -pnl(y) >= DOLLAR).sort((a, b) => (pnl(a) < pnl(b) ? -1 : 1))) { if (need <= 0n) break; if (!check(p, one, slot + 1n).after) continue; add("refresh", p.key, 1n, () => [refresh(p)]); need += pnl(p); } }
    return out;
  }
}
/** (none of this is worth a higher fee) */
const job = (kind: Kind, who: string, market: string, worth: bigint, text: string, ixs: Job["ixs"]): Job => ({ id: `${kind}:${who}`, kind, market, who: ["wish", "clear", "claim", "refresh"].includes(kind) ? [who] : [], worth, ixs, text, sure: false });
export type { Mkt };
