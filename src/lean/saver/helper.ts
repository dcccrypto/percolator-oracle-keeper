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
import { isOpen, keyOf, mkt, portfolioDexFilters, type Mkt, type Pfl } from "../rewrite/core.js";
import { check, deadLegs, shortOf } from "../rewrite/plan.js";
import { STATUS, claimResolved, clearDeadLeg, deriveDexVault, marketsOf, refreshPortfolio, resolveMarket, unsettledPnl } from "../rewrite/vendor/core2/index.js";
import { MARKET_RECORD_SIZE, ORACLE_CLASS, deriveSplitPda, distribute, parseLauncherCfg } from "../rewrite/vendor/companions/launcher.js";
import { PUSH_AGE, PUSH_DELAY, PUSH_LIFE, closeUnder, settleClose } from "../rewrite/vendor/companions/orders.js";
import { REC_SIZE, crank, isUserMarket, parseRiskCfg, parseTakerRec, syncRec } from "../rewrite/vendor/companions/risk.js";
import { STUCK_MS } from "./lanes.js";
import { BEHIND, KEYS, inner, newerRec, refused, type Rec } from "./reader.js";
import { SEEN_SLOTS, Saver } from "./saver.js";
import { LAST_FEES, Rule, lastFor, together } from "./ended.js";
import { REAL } from "./purse.js";
import { creatorTo, further, nothingThere, takes, type Further } from "./payto.js";
import { RENEW, UNDER_MOST, moveMark, sizeOf, type Job, type Kind, type Pool } from "./work.js";

/** between two looks at everything, and between two looks for a new market */ const EVERY_MS = 20_000, NEW_MS = 3_000;
/** an empty market follows its feed in steps of so many bps */ const GAP_BPS = 25n;
/** after a short list of so long the others are asked whether theirs is whole */ const ASK_MS = 40_000;
/** a seat of an ended pool that was asked for so often in vain is asked for less and less often, at the least every so many slots */ const VAIN = 5, VAIN_SLOTS = 750;
const DOLLAR = 1_000_000n, /** the looks at the token accounts of the markets of a round of payouts end after so many (a seventh of the requests of a minute, four at the least), and none begins after so long: a round that takes a minute has this worker replaced (STUCK_MS) */ LOOKS = 16, LOOKS_MS = 20_000, /** a creator without a token account that can take the fees gets one from us only for this much: he can close it each time and keep the rent */ OPEN_MIN = 5n * DOLLAR;
/** for so long after its launch a market without a price is looked at every NEW_MS: its creator needs a second transaction */ const YOUNG_SLOTS = 300n;

type Acc = { data: Buffer; owner: PublicKey } | null;
/** what the node showed of the token accounts of some markets; `others`: the further ones of creators whose usual one is spoilt, and `there` what stands there (null: they could not be read) */ interface Shown { keys: readonly string[]; has: Map<string, Acc>; others: Map<string, Further[]>; there: Map<string, Acc> | null }

export class Helper extends Saver {
  /** the launcher's records, as last read */ private records = new Map<string, Rec>(); /** what each of our configs counts itself, how many that are, and since when the list has fewer or lacks one that we know */ private counts = ""; private told = 0; private shortMs: number | null = null; /** so many nodes further on is one that shows what ours leaves out; 0: none */ onward = 0; private stale: { rec: PublicKey; cfg: PublicKey; market: string; portfolio: PublicKey; size: bigint }[] = []; private pays: Job[] = [];
  /** for the places of a round of payouts: when a market's payout was last sent, or could not be made up. It is forgotten when its fees no longer wait */ private readonly unpaid = new Map<string, number>(); /** the same, and kept when they were paid */ private readonly had = new Map<string, number>(); /** since when a market's fees wait; forgotten when they do not */ private readonly since = new Map<string, number>();
  /** markets whose token account the node refused when they were looked at alone: no look asks for them together with others, until it is answered or has no fees waiting */ private readonly odd = new Set<string>();
  /** the pieces of refused looks that are still to be looked at */ private parts: string[][] = []; /** a look was refused and nothing was answered since the round before began: first the protocol's account is asked for by itself, which is in every look. `split`: it was a piece already */ private doubt: { keys: string[]; split: boolean } | null = null;
  /** what the looks between two rounds have shown: the next round goes by it, and forgets it */ private answers: Shown[] = []; /** when this round of payouts began and the one before, and when a look was last answered */ private beganMs = 0; private lastMs = 0; private sawMs = -Infinity; /** the node does not show the protocol's account: no further search in this round */ private shut = false;
  /** has `search` done something since the last round of payouts, and did it have the turn of the looks in that one? */ private searched = true; private turned = false; /** the launcher's configs, as the last round of payouts read them */ private launch = new Map<string, ReturnType<typeof parseLauncherCfg> | null>();

  /** is the program live that closes every seat of an ended pool? */ private readonly rule = new Rule(this.o.nodes, this.o.pins.riskController, this.o.log); /** the chain's clock, as the newest answer showed it, s */ private unix = 0n;
  /** seats of ended pools: when a close was last sent, how many were in vain, which step of the fee the last one offered, whether the chain had taken none of anybody's at any of them (`dark`), and whether a look has shown since what came of it */ private readonly ends = new Map<string, { slot: number; n: number; step: number; dark: boolean; seen?: boolean }>(); /** the step that the chain takes now, and when it last did; null: not known, then each close offers the next one (`probe`) */ private rung: { step: number; slot: number } | null = null; private probe = 0; /** what each of those pools will hold when the closes sent since the last look have landed */ private held = new Map<string, bigint>(); private ended = false;

  /** every launched market, not only those with positions */
  override live(): Set<string> { return new Set([...this.records.keys(), ...super.live()]); }

  /** (it lives off lists: a node that gives none is of no use to it; nor is one that for a minute has left markets out, if another shows them) */ override get stuckMs(): number { return Math.max(this.sinceLookMs, this.onward ? this.now - this.shortMs! : 0); }
  override async round(): Promise<number> {
    const t = this.now, { nodes, perMin } = this.o, from = nodes.asked; await this.launched(); await this.see(() => 2); this.last();
    await Promise.all([this.recs(), this.fees()].map((p) => p.catch((e) => this.say("extra", `EXTRA failed: ${String(e?.message ?? e).slice(0, 160)}`))));
    const asked = nodes.asked - from, all = Math.max(EVERY_MS, (asked * 2 * 60_000) / perMin); this.send(this.plan(), Math.max(3, Math.floor((perMin * all) / 60_000) - asked));
    // the next one when it is time, or sooner for whom waits: a new market, an owner who wants to close, or what had no place in this one. Never faster than our requests allow
    const pace = () => t + ((nodes.asked - from) * 60_000) / perMin; let polled = false; this.ended = false; while (this.now < t + all && !(this.now >= pace() && ((polled = true), [...this.due.values()].some((d) => d.first === null) || await this.grew().catch(() => false)))) {
      // (nobody waits: after each such question one step of the search for refused token accounts, if it still fits into this round. So who comes now is seen by one step later, and the next round comes no later. None begins so late that, with two answers that take four seconds, this worker would be replaced)
      if (polled && pace() + 60_000 / perMin <= t + all && this.now - t < STUCK_MS - 15_000 && !this.closeNext()) await this.search().catch(() => false); polled = false;
      const left = pace() - this.now; await nodes.clock.sleep(left > 0 ? Math.min(NEW_MS, left) : NEW_MS); } if (!this.ended) this.closeNext(); /* (one in each round, also when somebody always waits) */ return Math.max(50, pace() - this.now);
  }

  /** replaced for a short list: what it has not handed to a node yet is its successor's to send. Once it is left this stays so, whatever a list that comes in late says */ protected override get leaving(): boolean { return !!this.left?.aborted || (!!this.onward && this.stuckMs > STUCK_MS); }
  /** ends when this worker is left, or the process ends */ private left?: AbortSignal;
  override run(stop: AbortSignal): Promise<void> { this.left = stop; return super.run(stop); }

  // ---- pools a day past the end of their creator's lock
  protected override async get(...a: Parameters<Saver["get"]>): ReturnType<Saver["get"]> { const x = await super.get(...a); if (x.unix > this.unix) this.unix = x.unix; return x; }
  /** is it a pool of which every seat is to be closed now? */ private over(x: Pool): boolean { return this.rule.on && lastFor(x.cfg, this.unix) !== undefined; }
  private last(): void {
    this.held = new Map(); if (![...this.pools.values()].some(({ pool }) => lastFor(pool.cfg, this.unix) !== undefined)) { this.ends.clear(); return; } void this.rule.learn();
    // What came of the closes since the last look: the lowest fee that closed at least half of the seats it was offered for is the one that all begin with from now on, or each group of three hundred seats would find it anew. (One that is closed proves nothing: the saver, its owner or anybody can have done it.) It is forgotten when it is not enough any more, and after a while: the chain may take less again
    const gone = Array<number>(VAIN).fill(0), open = [...gone]; for (const [k, x] of this.ends) { const r = this.rows.get(k), is = !!r && r.p.legs.some(isOpen); if (!x.seen && (r ? r.slot : this.slot) >= x.slot + SEEN_SLOTS) { x.seen = true; (is ? open : gone)[x.step]!++; } if ((x.seen && !is) || this.slot - x.slot > 4 * VAIN_SLOTS) this.ends.delete(k); }
    // (The first one again that closed somebody: what was in vain before it was the chain's doing and not the seat's, and is forgotten)
    const won = gone.findIndex((n, i) => n > 0 && n >= open[i]!), { rung } = this; if (won >= 0) { if (!rung) for (const x of this.ends.values()) if (x.dark) x.n = 0; this.rung = { step: won, slot: this.slot }; } else if (rung && (open[rung.step]! > 0 || this.slot - rung.slot > VAIN_SLOTS)) { this.rung = null; this.probe = 0; }
  }
  /** can op 22 close seats of it now? */ private closes(x: Pool): boolean { const { m, feed, lp } = x; return !!lp && !!feed && m.status === STATUS.ACTIVE && isUserMarket(m) && feed.age <= PUSH_LIFE && this.over(x); }
  /** One op 22 for up to seven seats of an ended pool; false: there is nobody. Each seat is asked for once after each look that shows it. The fee is the one that the chain last took (`rung`); while none is known each close offers four times the one before, up to the most, and then the lowest again. In vain: the company is drawn by lot, smaller each time: one seat can be why the program refuses all */
  private closeNext(): boolean {
    let best: { k: string; x: Pool; l: { key: string; size: bigint; seat: PublicKey; n: number }[]; at: number } | null = null;
    for (const [k, { pool: x, slot }] of this.pools) {
      const { m } = x; if (!this.closes(x)) continue;
      const l = x.seats.flatMap(({ p }) => { const size = sizeOf(p, m), had = this.ends.get(p.key), n = had?.n ?? 0, row = this.rows.get(p.key); return size === 0n || !row || (had && Math.min(slot, row.slot) < had.slot + Math.max(SEEN_SLOTS, n < VAIN ? 0 : Math.min(VAIN_SLOTS, 80 * 2 ** (n - VAIN)))) ? [] : [{ key: p.key, size, seat: p.owner, n }]; });
      const at = l.length ? Math.min(...l.map((y) => this.ends.get(y.key)?.slot ?? -1)) : 0; if (l.length && (!best || at < best.at)) best = { k, x, l, at };
    }
    if (!best) return false; const { k, x, l } = best, { m, keys, feed } = x, least = Math.min(...l.map((y) => y.n)), now = l.filter((y) => y.n === least), mixed = least ? now.map((y) => ({ y, d: (this.o.dice ?? Math.random)() })).sort((a, b) => a.d - b.d).slice(0, [7, 7, 3, 1][least % 4]).map(({ y }) => y) : now;
    const { group, held } = together(mixed, this.held.get(k) ?? sizeOf(x.lp!, m), feed!.price > m.markPrice, UNDER_MOST); this.held.set(k, held); this.ended = true; const of = new Map(l.map((y) => [y.key, y.seat]));
    const step = this.rung?.step ?? this.probe++ % VAIN; for (const g of group) this.ends.set(g.key, { slot: this.slot, n: least + 1, step, dark: !this.rung && (this.ends.get(g.key)?.dark ?? true) });
    // (sent like all else. For its step of the fee `first` stands so many slots back. Later tries name half of REAL at the most as the money at stake: so they never use the lower half of what the purse keeps for such work, and seats that can not be closed do not keep the fee from those that can)
    const worth = group.reduce((n, g) => n + ((g.size < 0n ? -g.size : g.size) * m.markPrice) / DOLLAR, 0n), id = `end:${group[0]!.key}`; this.due.set(id, { since: this.slot, first: this.slot - step, sent: -Infinity, tries: least });
    this.send([{ id, kind: "claim", market: k, who: [], worth: worth + 1n, stake: least < VAIN || worth < REAL / 2n ? worth : REAL / 2n, sure: true, text: `end ${x.name} ${group.length} of ${x.seats.length}`, ixs: () => [closeUnder(keys, { relayCfg: x.relay, source: x.source, seats: group.map((g) => ({ seat: of.get(g.key)!, portfolio: keyOf(g.key) })) })] }], 1); return true;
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
  private async grew(): Promise<boolean> {
    const a = await this.get([...this.cfgs.values()]), was = this.counts, n = [...a.of.values()].map((x) => (x ? parseLauncherCfg(x.data).marketCount : null)); this.counts = n.join(); this.told = Number(n.reduce<bigint>((m, x) => m + (x ?? 0n), 0n)); return (was !== "" && was !== this.counts) || [...this.marks].some(([k, x]) => x.state === 1 && BigInt(this.slot) <= x.since + PUSH_LIFE && this.rows.get(k)?.p.legs.some(isOpen)) || [...this.records].some(([k, r]) => BigInt(this.slot) - r.launchSlot < YOUNG_SLOTS && !this.pools.get(k)?.pool.m.markPrice);
  }
  /** records of positions that say more than their seat has. One that was opened since the seats were listed looks like that too: the program cuts a record only to what is there */
  private async recs(): Promise<void> {
    const { rows } = await this.many(this.o.pins.riskController, [{ dataSize: REC_SIZE }]), by = new Map([...this.places].map(([k, x]) => [x.cfg.toBase58(), k])); this.stale = [];
    for (const row of rows) try { const r = parseTakerRec(row.data), market = by.get(r.cfg.toBase58()); if (!market || r.mag === 0n) continue; const l = this.rows.get(r.portfolio.toBase58())?.p.legs.find((x) => mkt(x) === market && isOpen(x)), has = l && (l.side === 1) === r.isLong ? l.rawBasis : 0n; if (r.mag > has) this.stale.push({ rec: new PublicKey(row.key), cfg: r.cfg, market, portfolio: r.portfolio, size: r.mag - has }); } catch { /* not a record */ }
  }
  /** `Distribute` pays all fees of a market at once, a part to its pool if the config that it was launched under says so. A token account of the protocol or the buffer that can not take them (frozen, of somebody else) holds up this market alone; for the creator another one of theirs is taken (payto.ts) */
  private async fees(): Promise<void> {
    this.pays = []; const { pins, payer } = this.o, waits = new Map([...this.pools].filter(([k, { pool }]) => this.records.has(k) && pool.m.rewardAccrued >= (!pool.m.oiLong && !pool.m.oiShort && this.over(pool) ? LAST_FEES : DOLLAR) && pool.m.bufferAuth));
    for (const k of this.unpaid.keys()) if (!waits.has(k)) this.unpaid.delete(k); for (const k of this.odd) if (!waits.has(k)) this.odd.delete(k); for (const k of this.since.keys()) if (!waits.has(k)) this.since.delete(k);
    this.parts = this.parts.map((g) => g.filter((k) => waits.has(k))).filter((g) => g.length); if (this.doubt && !(this.doubt.keys = this.doubt.keys.filter((k) => waits.has(k))).length) this.doubt = null; if (!waits.size) { this.answers = []; return; }
    for (const k of waits.keys()) if (!this.since.has(k)) this.since.set(k, this.now);
    this.launch = new Map([...(await this.get([...this.cfgs.values()])).of].map(([k, a]) => [k, a && parseLauncherCfg(a.data)]));
    // Only who could be sent now is in line: who was read since the last try (one that was closed after its last look never is), and whose config the node shows. The others would keep places and use none
    const known = (k: string) => !!this.launch.get(this.records.get(k)!.cfg.toBase58()); for (const [k, { pool }] of waits) if (!known(k)) this.say(`pay:${k}`, `FEES of ${pool.name} wait: the node does not show the launcher's config`);
    const ready = [...waits].filter(([k, { slot }]) => slot >= (this.due.get(`pay:${k}`)?.sent ?? -Infinity) + SEEN_SLOTS && known(k));
    // 25 places in a round, and who can not be paid by what we see here takes none of them. In the line by how long each waits: since its fees began to wait, or since its last place if that was later, paid or not (of two of the same moment first who had no place since, then the larger one). So who comes later stands behind, also one that was paid long ago.
    // The first 25 of it that no search is about (`odd`, `parts`) are looked at in every round, and one leaves the front when it is sent: so each of them has its turn after (markets / payouts sent a round) rounds at the latest. More are looked at while there are places and somebody is left who was not tried in vain, those first
    const placed = (k: string) => this.had.get(k) ?? -1, turn = (k: string) => Math.max(placed(k), this.since.get(k)!), was = (k: string) => Number(placed(k) >= this.since.get(k)!), line = ready.sort(([k, a], [l, b]) => turn(k) - turn(l) || was(k) - was(l) || Number(b.pool.m.rewardAccrued - a.pool.m.rewardAccrued)), vain = (k: string) => Number(this.unpaid.has(k)); line.push(...line.splice(25).sort(([k], [l]) => vain(k) - vain(l)));
    const at = new Map(line.map(([k], i) => [k, i])), plans: ReturnType<Helper["payable"]> = [], take = () => { for (const x of this.answers) plans.push(...this.payable({ ...x, keys: x.keys.filter((k) => at.has(k)) })); this.answers = []; }; this.lastMs = this.beganMs; this.beganMs = this.now; this.shut = false; take();
    // A look whose request the node refuses, or answers with -32603 to the end of its time, is the last of its round: who was in it is for `search`, which has the requests that nobody else needs. Any other error is not split
    // (while nothing is left over for the search, it has the turn of the looks in every other round, and in each in which they have nobody to look at)
    const owed = (this.parts.length > 0 || !!this.doubt || this.odd.size > 0) && !this.searched && !this.turned; this.searched = this.turned = false; if (owed && await this.search()) { this.searched = false; this.turned = true; take(); }
    if (!this.turned) { const held = new Set([...this.parts.flat(), ...(this.doubt?.keys ?? []), ...this.odd, ...plans.map((x) => x.k)]), free = line.map(([k]) => k).filter((k) => !held.has(k)), most = Math.max(4, Math.min(LOOKS, Math.floor(this.o.perMin / 7)));
      let looks = 0; for (let from = 0; from < free.length && plans.length < 25 && looks < most && this.now - this.beganMs < LOOKS_MS && !(from && this.unpaid.has(free[from]!)); from += 25) { const keys = free.slice(from, from + 25); let saw = false; looks++;
        try { plans.push(...this.payable(await this.lookAt(keys, (e) => { saw ||= inner(e); return refused(e) || (saw && (this.odd.size > 0 || this.parts.length > 0 || !!this.doubt)); /* (it does so for good: the four seconds are waited for once) */ }))); } catch (e) { if (saw || refused(e)) this.turnedDown(keys, false); else if (!plans.length) throw e; else this.say("pays", `FEES: a further look got no answer: ${String((e as Error)?.message ?? e).slice(0, 120)}`); break; } }
      if (!looks && await this.search()) { this.searched = false; take(); } }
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
  // ---- the token accounts of payouts
  /** from the node, in pieces that one request holds beside the clock: with 25 creators whose usual account is gone there are a hundred further ones */
  private async accounts(keys: readonly PublicKey[], no: (e: unknown) => boolean): Promise<Map<string, Acc>> { const l = [...new Map(keys.map((x) => [x.toBase58(), x])).values()], of = new Map<string, Acc>(l.map((x) => [x.toBase58(), null])); for (let i = 0; i < l.length; i += KEYS - 1) for (const [k, a] of (await this.get(l.slice(i, i + KEYS - 1), undefined, no)).of) of.set(k, a); return of; }
  /** who is paid by a payout of each of these markets, and the usual token account of each */
  private ways(keys: readonly string[]) { return keys.flatMap((k) => { const pool = this.pools.get(k)?.pool, r = this.records.get(k), c = r && this.launch.get(r.cfg.toBase58()); if (!pool || !r || !c) return []; const split = deriveSplitPda(this.o.pins.launcher, r.key)[0]; return [{ k, pool, r, c, split, to: [c.protocolOwner, r.creator, split].map((owner) => ({ owner, at: getAssociatedTokenAddressSync(c.quoteMint, owner, true) })) }]; }); }
  /** One look at the accounts of these markets. `no`: the errors that are a refusal */
  private async lookAt(keys: readonly string[], no: (e: unknown) => boolean): Promise<Shown> {
    const ways = this.ways(keys), has = await this.accounts(ways.flatMap((w) => w.to.map((x) => x.at)), no); this.sawMs = this.now; for (const k of keys) this.odd.delete(k); // (answered: the node shows their accounts)
    // the creator's usual account can be somebody else's by now, or frozen: then their further ones are read
    const spoilt = ways.filter((w) => { const a = has.get(w.to[1]!.at.toBase58()) ?? null; return !nothingThere(a) && !takes(a, w.c.quoteMint, w.r.creator); }), others = new Map(await Promise.all(spoilt.map(async (w) => [w.k, await further(this.o.payer.publicKey, w.r.creator)] as const))); if (!spoilt.length) return { keys, has, others, there: has };
    let saw = false; try { return { keys, has, others, there: await this.accounts([...others.values()].flat().map((x) => x.at), (e) => { saw ||= inner(e); return no(e); }) }; } catch (e) {
      // (they could not be read: those markets wait, the others are paid. Refused for more than one creator: each of them by itself, so that one holds up nobody else)
      const by = new Map<string, string[]>(); for (const w of spoilt) { const c = w.r.creator.toBase58(), l = by.get(c); if (l) l.push(w.k); else by.set(c, [w.k]); } if (by.size < 2 || !(saw || refused(e))) return { keys, has, others, there: null };
      this.parts.push(...by.values()); return { keys: keys.filter((k) => !others.has(k)), has, others, there: null }; }
  }
  /** those of them that can be paid. The others have had their place */
  private payable({ keys, has, others, there }: Shown) {
    const found = this.ways(keys).flatMap((w) => {
      const { k, pool, r, c, to } = w, got = to.map((x) => has.get(x.at.toBase58())); if (got.some((x) => x === undefined)) return []; // (launched anew since that look)
      if (others.has(k) && !there) { this.say(`pay:${k}`, `FEES of ${pool.name} wait: the creator's further token accounts could not be read`); return []; }
      const bad = [0, 2].find((i) => !nothingThere(got[i]!) && !takes(got[i]!, c.quoteMint, to[i]!.owner)), him = creatorTo({ payer: this.o.payer.publicKey, creator: r.creator, mint: c.quoteMint, usual: to[1]!.at, has: got[1]!, others: others.get(k) ?? [], read: (at) => there?.get(at.toBase58()) ?? null });
      if (bad !== undefined || !him) { this.say(`pay:${k}`, `FEES of ${pool.name} wait: the token account of the ${bad === 0 ? "protocol" : bad === 2 ? "buffer" : "creator"} can not take them`); return []; }
      if (him.make.length && pool.m.rewardAccrued < OPEN_MIN) { this.say(`pay:${k}`, `FEES of ${pool.name} wait: the creator has no token account that takes them, and we make one from $${OPEN_MIN / DOLLAR} on`); return []; }
      return [{ ...w, got: got as Acc[], him }];
    });
    for (const k of keys) if (!found.some((p) => p.k === k)) this.place(k); return found;
  }
  /** a look at these was refused. Was nothing answered since the round before began, it can be because of the protocol's account */
  private turnedDown(keys: string[], split: boolean): void { if (this.sawMs >= this.lastMs) this.halve(keys); else if (this.doubt) this.parts.push(keys); else this.doubt = { keys, split }; }
  private halve(keys: string[]): void { if (keys.length > 1) { const n = Math.ceil(keys.length / 2); this.parts.unshift(keys.slice(0, n), keys.slice(n)); return; } /* (before the other pieces: else a long line of markets would be cut and cut, and none of them found) */ const [k] = keys as [string]; this.odd.add(k); this.place(k); this.say(`pay:${k}`, `FEES of ${this.pools.get(k)?.pool.name ?? k} wait: the node does not show one of its token accounts`); }
  /** One step of the search for token accounts that the node refuses; false: there is nothing to do. A refused look is cut in halves until one market is alone: that one waits, and is asked for by itself from then on (`odd`), at most once in EVERY_MS. One among 25 is found with 11 steps.
   * Here the first -32603 is a refusal: nobody is to wait four seconds for each. While the node does not show the protocol's account nobody can be paid, and nothing is cut */
  private async search(): Promise<boolean> {
    if (this.shut) return false; const no = (e: unknown) => refused(e) || inner(e), { doubt } = this;
    if (doubt) { this.searched = true; const l = [...this.launch.values()].flatMap((c) => (c ? [getAssociatedTokenAddressSync(c.quoteMint, c.protocolOwner, true)] : []));
      try { await this.accounts(l, no); this.sawMs = this.now; this.doubt = null; this.halve(doubt.keys); } catch (e) { this.shut = true; if (!no(e)) return true; /* (no answer: asked again in the next round) */ this.doubt = null; if (doubt.split) this.parts.unshift(doubt.keys); this.say("pays", "FEES wait: the node does not show the protocol's token account"); } return true; }
    const part = this.parts.shift(), alone = part ? undefined : [...this.odd].filter((k) => this.now - (this.had.get(k) ?? -Infinity) >= EVERY_MS).sort((k, l) => (this.had.get(k) ?? -1) - (this.had.get(l) ?? -1))[0], keys = part ?? (alone === undefined ? null : [alone]); if (!keys) return false; this.searched = true;
    try { this.answers.push(await this.lookAt(keys, no)); } catch (e) { if (no(e)) this.turnedDown(keys, !!part); else if (part) this.parts.push(part); else this.place(alone!); /* (no answer: the next step begins with another one) */ } return true;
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
      const w = this.marks.get(p.key), size = sizeOf(p, m); if (w?.state !== 1 || size === 0n || slot - agreed.age < w.since + PUSH_DELAY || slot + 5n > w.since + PUSH_LIFE) continue; const at = size > 0n === m.markPrice < agreed.price ? m.markPrice : agreed.price; if (w.worst !== 0n && (size > 0n ? at < w.worst : at > w.worst)) continue;
      const off = at > m.markPrice ? at - m.markPrice : m.markPrice - at, pool = sizeOf(lp, m); if (off > (m.markPrice * (m.imBps > m.mmBps ? m.imBps - m.mmBps : 0n)) / 10_000n && (pool === 0n || pool > 0n === size > 0n)) continue;
      add("wish", p.key, (size < 0n ? -size : size) * m.markPrice / DOLLAR, () => [...(sizeOf(lp, m) !== 0n ? [refresh(lp)] : []), refresh(p), settleClose(keys, { seat: p.owner, portfolio: keyOf(p.key), relayCfg: x.relay, price: x.source })]);
    }
    // positions worth no contract: nobody can open on that side until they are gone
    const frozen = active && ((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n)), ends = m.status === STATUS.WINDDOWN; if (frozen || ends || (active && this.over(x))) for (const p of all) { const c = check(p, one, slot + 1n), dead = c.state === "broke" ? [] : deadLegs(c, one); if (dead.length) add("clear", p.key, 1n, () => [refresh(p), ...dead.map((l) => clearDeadLeg(percolator, { market: l.market, portfolio: keyOf(p.key) }))]); }
    if (m.status === STATUS.RESOLVED) for (const p of all) { const l = p.legs.find((y) => mkt(y) === k && !isOpen(y) && y.rawBasis === 0n); if (l) add("claim", p.key, 1n, () => [claimResolved(percolator, { market, portfolio: keyOf(p.key), place: l.index })]); }
    if (ends && !m.activeLegs && !held && !m.rawBasisLong && !m.rawBasisShort) if (m.realizedPool < m.totalPosPnl) this.say(`end:${k}`, `MARKET ${x.name} can be resolved, but its pool does not pay all gains: a person decides`); else add("resolve", k, 1n, () => [resolveMarket(percolator, { market })], "");
    // the largest losses, until they pay what others wait for. (In an ended pool what those wait for who have left it, not what stands on the seats that are about to be closed: their closes book it, and a hundred of these would take the places of the closes)
    if (active) { const soon = this.closes(x), pnl = (p: Pfl) => { const l = p.legs.find((y) => mkt(y) === k); return l ? unsettledPnl(m, l) : 0n; }, gains = seats.reduce((n, p) => n + (pnl(p) > 0n && !(soon && (this.ends.get(p.key)?.n ?? 0) < VAIN) ? pnl(p) : 0n), 0n); let need = shortOf({ ...m, totalPosPnl: m.totalPosPnl + gains });
      if (m.totalPosPnl + gains >= DOLLAR) for (const p of seats.filter((y) => -pnl(y) >= DOLLAR).sort((a, b) => (pnl(a) < pnl(b) ? -1 : 1))) { if (need <= 0n) break; if (!check(p, one, slot + 1n).after) continue; add("refresh", p.key, 1n, () => [refresh(p)]); need += pnl(p); } }
    return out;
  }
}
/** (none of this is worth a higher fee) */
const job = (kind: Kind, who: string, market: string, worth: bigint, text: string, ixs: Job["ixs"]): Job => ({ id: `${kind}:${who}`, kind, market, who: ["wish", "clear", "claim", "refresh"].includes(kind) ? [who] : [], worth, ixs, text, sure: false });
export type { Mkt };
