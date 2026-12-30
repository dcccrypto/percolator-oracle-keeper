/**
 * saver/helper.ts — the second process: everything that can wait. Same way of working as the saver (it is one: same reads, same sending, nobody waits for another), with nodes, a key and a pace of its own, so that nothing here takes
 * anything from the saver. If it stands still for an hour no pool and no seat loses money.
 *
 * Closes that owners ask for on the chain have a loop of their own (`serve`), which no number of seats or markets makes longer:
 *   wish      op 16: a close that an owner asked for on the chain himself, once the pushers have a price that is young enough for it
 * Every 20 s it reads the markets with positions, some of the others in turns, the seats and all records, and does what they show:
 *   mark      the first price of a new market, and prices of markets in which nobody holds a position (the others are the saver's)
 *   refresh   losers of a market that owes somebody a gain
 *   clear     positions that are worth no contract keep a market from taking orders; and those of a market that winds down
 *   resolve, claim    the end of a market, and what its seats get then
 *   crank, record     RiskController ops 2 (it sees how large the loss buffer is now, as every trade does) and 6 (a record that says more than its seat has is cut)
 *   pay       the fees of a market, to those they belong to
 * Nothing of that is remembered: what was done does not show any more. So whoever could make us pay for nothing has to pay for it himself each time (docs/lean-saver.md, "What strangers can cost us").
 */
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { isOpen, keyOf, mkt, type Mkt, type Pfl } from "../rewrite/core.js";
import { check, deadLegs, shortOf } from "../rewrite/plan.js";
import { STATUS, claimResolved, clearDeadLeg, deriveDexVault, marketsOf, refreshPortfolio, resolveMarket, unsettledPnl } from "../rewrite/vendor/core2/index.js";
import { MARKET_RECORD_SIZE, ORACLE_CLASS, deriveSplitPda, distribute, parseLauncherCfg } from "../rewrite/vendor/companions/launcher.js";
import { PUSH_AGE, PUSH_DELAY, PUSH_LIFE, SEAT_SIZE, settleClose } from "../rewrite/vendor/companions/orders.js";
import { REC_SIZE, crank, isUserMarket, parseRiskCfg, parseTakerRec, syncRec } from "../rewrite/vendor/companions/risk.js";
import { forCloses } from "./nodes.js";
import { ACCOUNTS, KEYS, LOOK_MS, SLOT_MS, headOf, kindOf, type Own, type Pins, type Rec } from "./reader.js";
import { LEAST_MS, SEEN_SLOTS, Saver, WISHES } from "./saver.js";
import { moveMark, sizeOf, type Job, type Kind, type Pool } from "./work.js";

/** between two looks at everything, and between two looks for a new market */ const EVERY_MS = 20_000, NEW_MS = 3_000; /** and the most that one is put off for its own requests, or for those of closes */ const ROUND_MS = 45_000; /** without anything shown for so long one market is looked at: later than a round at its usual time, and early enough to be asked again seven times within the 45 s that Lanes give */ const PULSE_MS = 25_000; /** for so long another node is asked for a list that ours did not give; and when none gave it only one of them is asked each time for so long */ const BACK_MS = 300_000, VAIN_MS = 60_000;
/** an empty market's price is renewed after a tenth of its life: it is looked at every 20 s only, and an eighth is what is promised (work.ts) */ const EMPTY_RENEW = 10n;
/** an empty market follows its feed in steps of so many bps */ const GAP_BPS = 25n;
const WISH = { memcmp: { offset: 6, bytes: "2" } }, WISHERS = (p: Pins): string => kindOf(p.riskController, [{ dataSize: SEAT_SIZE }, WISH]);
const DOLLAR = 1_000_000n, /** a creator without a token account gets one from us only for this much: he can close it each time and keep the rent */ OPEN_MIN = 5n * DOLLAR;
/** for so long after its launch a market without a price is looked at every NEW_MS: its creator needs a second transaction */ const YOUNG_SLOTS = 300n;
/** The list of the owners' wishes is asked for so often. All that closes need takes half of our requests, or what a round leaves over when that is more; half a minute's worth they may save up, so that many who ask at once are served at our full rate */ const WISH_MS = 10_000; /** so many requests for records that are missing may go one after the other, for all markets together; a fifth of our rate fills it up again */ const ASKS = 12; /** a record that a list left out is asked for again every second at first, then every 12 slots, for a minute, and after that only while the launcher counts one that nobody has seen and a wish stands there */ const SOON_MS = 1_000, FIRST_MS = 6_000, AGAIN_MS = 3_000, LOST_MS = 60_000 /** what one market's closes take: two looks at it, a transaction */, FOUND = 3, TICK_MS = 250; /** while somebody waits there is a look for every so many requests that we may ask: 4 s at 60 a minute, 2 s at 120 */ const LOOK_EVERY = 4;
/** whoever had a wish filled within so many slots comes after the others */ const AGAIN_SLOTS = 2_500; /** a wish that ran out longer ago is of no interest */ const TOLD_SLOTS = 600n; /** so long after its end some list has shown a wish that ran out */ const GONE_SLOTS = 200n;

export class Helper extends Saver {
  /** the launcher's records, as last read */ private records = new Map<string, Rec>(); /** what each of our configs counts itself, and how many that are; */ private counts = ""; private told = 0; /** when that was read last, and every record that any answer has shown */ private toldMs = -Infinity; private readonly ever = new Map<string, Rec>(); private stale: { rec: PublicKey; cfg: PublicKey; market: string; portfolio: PublicKey; size: bigint }[] = []; private pays: Job[] = [];
  /** the markets without positions whose turn it is in this round, and when each had its last one */ private turn: readonly string[] = []; private readonly had = new Map<string, number>(); private turns = 0;
  override live(): Set<string> { return new Set([...this.turn, ...super.live()]); }
  /** Nothing takes a launched market away again, so those without positions share a fifth of the requests: whose last turn was longest ago, and every second place for a new one without a price. (Whether it could be read does not matter: one that nobody can read must not stay the first) */
  private next(): string[] {
    const held = super.live(), l = [...this.records].filter(([k]) => !held.has(k)).map(([k, r]) => ({ k, at: this.had.get(k) ?? 0, young: BigInt(this.slot) - r.launchSlot < YOUNG_SLOTS && !this.priced(k) })).sort((a, b) => a.at - b.at), most = Math.max(1, Math.floor((this.o.perMin * EVERY_MS) / 60_000 / 5)) * Math.floor((KEYS - 1) / 5);
    const out = mixed(l.filter((x) => x.young), l.filter((x) => !x.young)).slice(0, most).map((x) => x.k); this.turns++; for (const k of out) this.had.set(k, this.turns); return out;
  }
  private priced(k: string): boolean { return ((this.pools.get(k)?.pool.m ?? this.empty.get(k))?.markPrice ?? 0n) > 0n; }

  /** a fifth of the requests of 5 s for the seats, as the saver; without a list of the wishes half of those of a round, else 400 seats take too many turns */ protected override get most(): number { const { perMin } = this.o; return this.known ? Math.max(1, Math.min(4, Math.floor(perMin / 60))) : Math.max(4, Math.floor(perMin / 6)); }
  /** THE ONE RULE FOR WHAT A NODE SAYS: an answer that can not be right counts as none, whatever it is about, and then the same is asked of the next node. We go on asking that one for things of that kind; for lists ours again after BACK_MS. So nothing that we know is lost, and a node that is of no use for one thing is still asked for the others.
   * Accounts can be right when they show a newer slot, and a market that is there (`use`, `pulse`). A list can when it came, from a slot that the chain can have, and with all that we know to be there. When no node gives one that can be right, what they show is used all the same. Here: who is asked for what, since when, and when all of them were asked in vain */
  private readonly from = new Map<string, { node: number; ms: number }>(); private readonly vain = new Map<string, number>();
  protected override node(what: string): number { const x = this.from.get(what); return x && (what === ACCOUNTS || this.now - x.ms < BACK_MS) ? x.node : 0; }
  /** the next one is asked from now on, if nobody has gone on since */
  private goOn(what: string, was: number): void { const n = this.o.nodes.list.length; if (n < 2 || this.node(what) !== was) return; this.from.set(what, { node: (was + 1) % n, ms: this.now }); this.say(`node:${what}`, `NODE ${was + 1} of ours gives no ${what} that can be right: the next one is asked`); }
  protected override async many(...a: Parameters<Saver["many"]>): ReturnType<Saver["many"]> {
    const [program, filters] = a, what = kindOf(program, filters); let some: Awaited<ReturnType<Saver["many"]>> | null = null, why: unknown = null;
    for (let i = this.o.nodes.list.length; i > 0; i--) { const node = this.node(what); try { const r = await super.many(...a); if (!r.odd && this.complete(program, filters, r.rows)) return r; some ??= r; } catch (e) { why ??= e; } this.goOn(what, node); if (this.now - (this.vain.get(what) ?? -Infinity) < VAIN_MS) break; if (i === 1) this.vain.set(what, this.now); }
    if (some) return some; throw why; /* (all in vain: for a while only one is asked each time, in turns) */
  }
  /** Is all in a list that we know to be there? A record never goes away, the launcher counts them, and where a market counts positions there are portfolios. (Of who wants to close no list says that it is short: `proof`) */
  private complete(program: PublicKey, filters: readonly object[], rows: readonly { key: string }[]): boolean {
    const { pins } = this.o; if (program.equals(pins.percolator)) return rows.length > 0 || ![...this.pools.values()].some(({ pool: { m } }) => m.rawBasisLong > 0n || m.rawBasisShort > 0n);
    if (!program.equals(pins.launcher)) return true; if (filters.length > 1) return rows.length > 0 || this.told <= this.ever.size; const has = new Set(rows.map((r) => r.key)); return has.size >= this.told && [...this.ever.values()].every((r) => has.has(r.key.toBase58()));
  }
  override get stuckMs(): number { return this.sinceLookMs; }
  protected override get elsewhere(): boolean { return this.o.nodes.list.length > 1; }
  /** When no look has shown anything for PULSE_MS, however long a round takes, however long it waits for its requests to be paid, one market is looked at, the one that was shown whole last (one that has ended can lack its pool for good), then the others, before all else at the meter; when that shows nothing, by the next node. So a node that shows nothing is left after that time, a well one never, and whoever has shown nothing for 45 s (Lanes) has no node that does. A list does not count. (Of the markets that are there: somebody holds a position in it, or it was shown. When we know none it is our own launcher's config) */
  private async pulse(stop: AbortSignal): Promise<void> {
    for (let i = 0; !stop.aborted; ) { const left = PULSE_MS - this.sinceLookMs; if (left > 0) { i = 0; await this.o.nodes.clock.sleep(left); continue; }
      const held = super.live(), l = [...this.places].filter(([k]) => held.has(k) || this.empty.has(k)).sort(([a], [b]) => Number(b === this.best) - Number(a === this.best)), x = l[Math.floor(i / this.o.nodes.list.length) % l.length]?.[1], node = this.node(ACCOUNTS); if (x) await this.ask([{ market: x.market.toBase58(), keys: headOf(x) }], headOf(x), new Set()); else if (this.cfgs.size) { if (/\d/.test(await this.tell().catch(() => ""))) this.lookMs = this.now; } else await this.ask([], [], new Set()); if (this.sinceLookMs < PULSE_MS) continue;
      this.goOn(ACCOUNTS, node); if (++i % this.o.nodes.list.length === 0) await this.o.nodes.clock.sleep(NEW_MS); }
  }
  override async round(): Promise<number> {
    const t = this.now, { nodes, perMin } = this.o, from = nodes.asked, closes = nodes.forCloses, own = () => nodes.asked - from - (nodes.forCloses - closes), ms = (n: number) => (n * 60_000) / perMin; const listed = await this.launched().then(() => true, (e) => (this.say("records", `LIST failed: ${String(e?.message ?? e).slice(0, 160)}`), false)); /* (what we know is read all the same) */ this.turn = this.next(); await this.see(() => 2); // (every seat with its owner, in turns: so a wish is found too that the list of the wishes leaves out)
    if (!listed && !this.places.size) return Math.max(LEAST_MS, t + ms(nodes.asked - from) - this.now); // no market is known, so there was nothing to read: the list is asked for again as soon as our rate allows
    await Promise.all([this.recs(), this.fees()].map((p) => p.catch((e) => this.say("extra", `EXTRA failed: ${String(e?.message ?? e).slice(0, 160)}`))));
    const asked = nodes.asked - from, all = () => Math.max(this.everyMs, Math.min(ROUND_MS, ms(2 * asked))); const l = this.plan().filter((j) => j.kind !== "wish"), again = (j: Job) => this.due.get(j.id)!.tries > 0, places = Math.max(3, Math.floor((perMin * all()) / 60_000) - asked), left = places - this.send(l.filter((j) => !again(j)), places); if (left > 0) this.send(l.filter(again), left); /* (what did not work before comes after all the rest, and in no transaction with it: whoever makes work that is always refused keeps nobody waiting) */
    // The next one when it is time, or sooner for whom waits: a new market, or what had no place in this one. Never before our rate has paid for all that was asked since this one began, closes too, but for those it waits no longer than ROUND_MS. A dear one, which asks for so much itself that half of our rate does not pay for it in that time, waits until all is paid or it has had that half; and meanwhile looks every EVERY_MS for a new market, whose creator can not wait for minutes
    const dear = () => ms(2 * own()) > ROUND_MS, pace = () => t + Math.min(ms(nodes.asked - from), Math.max(ms(2 * own()), ROUND_MS)), isNew = () => this.grew().catch(() => false), waits = () => [...this.due].some(([id, d]) => d.first === null && !id.startsWith("wish:")); let look = t + ROUND_MS;
    while (!this.ended?.aborted && this.now < Math.max(t + all(), dear() ? pace() : 0)) {
      if (this.now >= pace()) { if (waits() || (await isNew())) break; } else if (this.now >= look) { look = this.now + EVERY_MS; if (await isNew()) { this.own = own(); return 50; } }
      const left = pace() - this.now; await nodes.clock.sleep(left > 0 ? Math.min(NEW_MS, left) : NEW_MS);
    }
    this.own = own(); return Math.max(50, pace() - this.now);
  }

  // ---- closes that owners ask for on the chain
  /** requests that closes may take now */ private credit = Infinity; private creditMs = 0; /** how many the last round took for itself */ private own = Infinity; /** was somebody whom we could fill without a place in the last look? Then everything makes room for closes: a round comes half as often, a look waits until it can send for more, and it is at a quarter above our rate as long as something is saved up */ private full = false; /** did the last list of them come? */ private known = true; /** how many in a row did not (after the first it is asked for again at the usual time, after the next later and later) */ private missed = 0; private wishMs = -Infinity;
  /** whose wish was sent, and which one; and who had one filled, and when */ private readonly sent = new Map<string, bigint>(); /** whose wishes the last list showed, and the slot that it said (one that lies about it wins nothing: before anything is sent the seat is read) */ private readonly stood = new Map<string, number>(); private readonly served = new Map<string, number>(); /** the slot that the last list of the wishes said, and when it came: between two rounds no account may be read that shows a newer one */ private wishSlot = 0; private wishSlotMs = 0;
  /** since `began`: wishes that we sent and that are no longer there, of any size (filled, or taken back by their owner), and those that ran out, at any price, for a dollar or more; and those of them that are counted already */ private readonly closes = { filled: 0, ranOut: 0 }; private began: bigint | null = null; private readonly counted = new Map<string, bigint>();
  override facts(): Record<string, unknown> { return { ...super.facts(), closes: { ...this.closes, listed: this.known }, /** markets that the launcher counts and that we have */ launched: [this.told, this.records.size] }; }
  /** (a round lasts for seconds after its last look: it ends with its worker, else it would go on asking beside the next one) */ private ended: AbortSignal | null = null;
  override async run(stop: AbortSignal): Promise<void> { this.ended = stop; await Promise.all([super.run(stop), forCloses.run(true, () => this.pulse(stop)), forCloses.run(true, async () => { while (!stop.aborted) { const pause = await this.serve().catch((e) => { this.say("serve", `CLOSES failed: ${String(e?.message ?? e).slice(0, 160)}`); return this.soonMs; }), until = this.now + pause; while (!stop.aborted && !this.came() && this.now < until) await this.o.nodes.clock.sleep(Math.min(TICK_MS, until - this.now)); } })]); }
  /** markets with positions whose record no answer has shown, and since when; when they were asked for last; and how many markets the last list of the wishes could name */ private readonly lost = new Map<string, number>(); private lostMs = 0; private asks = ASKS; private asksMs = 0; private finding = false; private knew = 0;
  /** A list can leave out the record of a market, and without it nobody there can be served. So it is asked for again every second for some seconds, then every AGAIN_MS, for a minute; after that only the rounds do. Not when the launcher counts no more markets than have shown their record: then there is none (anybody can make a market without our launcher). When it does count more it goes on while somebody there waits for a close. All markets share one allowance (`asks`), so nobody makes it dear with many of them. Closes get something extra for each that comes, because those there have waited. Gives back whether a market has become known: then the next list of the wishes is due at once, because the last one was lost for it */
  private came(): boolean {
    const t = this.now;
    for (const k of super.live()) if (!this.places.has(k)) { const x = this.ever.get(k); if (x) this.take([x]); else if (!this.lost.has(k)) { this.lost.set(k, t); this.lostMs = this.wishMs === -Infinity ? t : -Infinity; } } // (at a start the first look asks for all of them)
    for (const k of this.lost.keys()) if (this.places.has(k)) { this.lost.delete(k); this.credit += FOUND; }
    this.asks = Math.min(ASKS, this.asks + ((t - this.asksMs) * this.o.perMin) / 5 / 60_000); this.asksMs = t; const l = [...this.lost].filter(([k, since]) => (t - since < LOST_MS ? this.toldMs < since || this.told > this.ever.size : this.toldMs >= since && this.told > this.ever.size && this.waits(k))).map(([k]) => k);
    if (l.length && !this.finding && t - this.lostMs >= (l.some((k) => t - this.lost.get(k)! < FIRST_MS) ? SOON_MS : AGAIN_MS)) { const count = l.some((k) => this.toldMs < this.lost.get(k)!), n = count ? 2 : 1; if (this.asks >= n) { this.asks -= n; this.lostMs = t; this.finding = true; void Promise.all([this.find(l, 2), count ? this.tell().catch(() => "") : ""]).finally(() => { this.finding = false; }); } }
    if (this.places.size <= this.knew || this.wishMs === -Infinity) return false; this.wishMs = t - WISH_MS; this.missed = 0; return true;
  }
  /** (what `came` asks for the looks leave to it) */ protected override unknown(l: string[]): string[] { return l.filter((k) => !this.lost.has(k)); }
  private waits(market: string): boolean { return [...this.marks].some(([k, x]) => x.state === 1 && BigInt(this.slot) <= x.since + PUSH_LIFE && this.worth(k)?.market === market); }
  /** between two rounds at everything */ private get everyMs(): number { return this.full ? 2 * EVERY_MS : EVERY_MS; } /** between two looks while somebody waits */ private get soonMs(): number { return (LOOK_EVERY * 60_000) / this.o.perMin; }
  /** One look at who asked, and what follows from it; gives back the pause until the next. However many seats and markets there are it is one list, and one request for up to 45 of those who asked. It takes half of our requests, or what the last round left over; the round counts them as its own. A wish that was sent and not looked at since is only looked at: nearly always it is done, and a place kept for it would be lost to the others. While others have none it is looked at only beside them */
  private async serve(): Promise<number> {
    if (!this.slot || !this.places.size || (this.wishMs === -Infinity && [...super.live()].some((k) => !this.places.has(k) && !this.sought.has(k)))) return 250; /* (before an answer has shown the slot nobody's wish can be judged, and the first list would be lost. Whose market is not known yet can not be served either: the first list would be lost to him, and the next one is 10 s later. It waits for every market with positions, but as long as the first look does: a record that was asked for and did not come, after 15 s at the latest, holds up nobody else) */ this.proof(); const t = this.now, { perMin } = this.o, half = perMin / 2, rate = Math.max(half, perMin - (this.own * 60_000) / this.everyMs); this.credit = Math.min(half, this.credit + ((t - this.creditMs) * rate) / 60_000); this.creditMs = t; const most = Math.max(3, Math.floor(Math.min(this.credit, this.wishMs === -Infinity ? Infinity : (perMin * WISH_MS) / 60_000))), others = new Map<string, { seat: PublicKey; market: string }>(); let used = 0;
    if (t - this.wishMs >= WISH_MS * Math.min(6, Math.max(1, this.missed))) { this.wishMs = t; used++; this.known = await this.asked(others).then((is) => is && !this.omits.has(this.node(WISHERS(this.o.pins))), (e) => (this.say("wishes", `WISHES failed: ${String(e?.message ?? e).slice(0, 160)}`), false)); this.missed = this.known ? 0 : this.missed + 1; this.knew = this.places.size; } this.tally();
    // whoever is chosen is read, so that nothing is sent for what is done already; as many as there are places to send for. Who needs a place that is not there is passed over: others go along with those of their market
    const { l, soon } = this.order(others); const boxes: Own[][] = [], in_ = new Map<string, Own>(), per = new Map<string, number>(), chosen = new Map<string, boolean>(); let loads = 0;
    for (const { k, seat, market } of l) { const place = this.places.get(market)!, alone = this.tried(k) > 0, n = per.get(market) ?? 0, asks = alone && !this.seen(k), load = !asks && (alone || n % WISHES === 0) ? 1 : 0, keys = [keyOf(k), seat]; let own = in_.get(market), box = own && boxes.at(-1)!.includes(own) ? boxes.at(-1) : undefined; const size = (b: Own[]) => b.reduce((m, y) => m + y.keys.length, 1);
      if (!box) { own = { market, keys: headOf(place) }; box = boxes.at(-1); if (!box || size(box) + own.keys.length + 2 > KEYS) box = undefined; } else if (size(box) + 2 > KEYS) { own = { market, keys: headOf(place) }; box = undefined; }
      if ((asks && !box && this.full) || used + boxes.length + (box ? 0 : 1) + loads + load > most) continue; if (!box) boxes.push((box = [])); if (!box.includes(own!)) box.push(own!); own!.keys.push(...keys); in_.set(market, own!); loads += load; if (!alone) per.set(market, n + 1); chosen.set(k, asks); }
    if (boxes.length) { this.newly = new Set(others.keys()); const bad = new Set<string>(); const young = [...in_.keys()].filter((k) => !this.places.get(k)!.source); await Promise.all(boxes.map((b) => this.ask(b, b.flatMap((y) => y.keys), bad)));
      // (where the price and the pool of a market are is only known after the first look at it: they are read at once, as in a round, not with the next look)
      const more = young.map((k) => ({ market: k, keys: headOf(this.places.get(k)!) })).filter((y) => this.places.get(y.market)!.source).slice(0, Math.floor((KEYS - 1) / 5)); if (more.length) { used++; await this.ask(more, more.flatMap((y) => y.keys), bad); }
      const jobs = this.plan().filter((j) => j.kind === "wish" && chosen.has(j.who[0])), first = jobs.filter((j) => !chosen.get(j.who[0])), again = jobs.filter((j) => chosen.get(j.who[0])); used += boxes.length + this.send(first, loads); if (again.length) used += this.send(again, Math.max(0, most - used)); /* (still there after all: with what is left) */ for (const j of first) this.sent.set(j.who[0], this.marks.get(j.who[0])!.since); }
    this.full = l.some((x) => !x.group && !chosen.has(x.k) && !(this.tried(x.k) && !this.seen(x.k))); this.credit -= used; return Math.max(50, Math.max(soon || others.size ? this.soonMs : WISH_MS, (used * 60_000) / perMin / (this.full ? 1.25 : 1), ((Math.max(3, (half * WISH_MS * (this.full ? 2 : 1)) / 60_000) - this.credit) * 60_000) / rate) - (this.now - t));
  }
  /** whom the last list of the wishes showed, and which node made it (null: it is judged); and the nodes whose last one was short */ private inList: { of: Set<string>; node: number } | null = null; private readonly omits = new Set<number>();
  /** That list can be empty because nobody asks. But whose wish stood when it was made, and stands still by his own account, was left out: `round` reads all seats in turns. Then the next node is asked for it, at once. When all of those are in it, it was a right one */
  private proof(): void {
    const had = this.inList; if (!had) return; const l = [...this.marks].filter(([, x]) => x.state === 1 && x.slot > this.wishSlot && x.since + 2n <= BigInt(this.wishSlot)), out = l.find(([k]) => !had.of.has(k)); if (!l.length) return; if (!out) return void this.omits.delete(had.node);
    this.inList = null; this.known = false; if (!this.omits.has(had.node)) this.wishMs = Math.min(this.wishMs, this.now - WISH_MS); this.omits.add(had.node); this.goOn(WISHERS(this.o.pins), had.node);
  }
  /** Every seat whose owner's wish stands, by one list. It may leave some out, and says nothing of who is not in it. `others`: those of whom no list or look has shown a position yet. Gives back whether it is of now */
  private async asked(others: Map<string, { seat: PublicKey; market: string }>): Promise<boolean> {
    const { slot: said, odd, rows } = await this.many(this.o.pins.riskController, [{ dataSize: SEAT_SIZE }, WISH /* (the byte 1) */], { offset: 0, length: 136 }, LOOK_MS), slot = Math.min(said, this.slot), by = (this.wishSlot = said, this.wishSlotMs = this.now, new Map([...this.places].map(([k, x]) => [x.cfg.toBase58(), k])));
    this.stood.clear(); this.inList = { of: new Set(rows.map((r) => new PublicKey(r.data.subarray(80, 112)).toBase58())), node: this.node(WISHERS(this.o.pins)) }; for (const { key, data: d } of rows) { if (BigInt(said) > d.readBigUInt64LE(128) + TOLD_SLOTS) continue; /* (the seat keeps a wish that is over until its owner asks again) */ const k = new PublicKey(d.subarray(80, 112)).toBase58(), r = this.rows.get(k), x = { state: 1, since: d.readBigUInt64LE(128), worst: d.readBigUInt64LE(120), qty: d.readBigUInt64LE(112), slot }; const holds = r?.p.legs.some(isOpen); if (r && (r.p.owner.toBase58() !== key || (!holds && BigInt(r.slot) >= x.since))) continue; /* (he was read since he asked, and holds nothing) */ if (!holds && BigInt(said) > x.since + PUSH_LIFE) continue; if (holds) { this.stood.set(k, said); if ((this.marks.get(k)?.slot ?? -1) <= slot) this.marks.set(k, x); } else { const market = by.get(new PublicKey(d.subarray(48, 80)).toBase58()); if (market) others.set(k, { seat: new PublicKey(key), market }); } } return !odd;
  }
  private sentOf(k: string) { return this.due.get(`wish:${k}:${this.marks.get(k)?.since}`); } private tried(k: string): number { return this.sentOf(k)?.tries ?? 0; }
  /** has a look shown since the last send whether it did something? The list of the wishes says so too of one that still stands (what a node lost) */ private seen(k: string): boolean { return Math.max(this.rows.get(k)?.slot ?? 0, this.stood.get(k) ?? 0) >= (this.sentOf(k)?.sent ?? 0) + SEEN_SLOTS; }
  /** what a wish would close: how much of the position, and whether all of it */
  private worth(k: string): { market: string; seat: PublicKey; size: bigint; usd: bigint; whole: boolean; holds: boolean } | null {
    const r = this.rows.get(k), l = r?.p.legs.find(isOpen), x = this.marks.get(k), pool = l && this.pools.get(mkt(l))?.pool; if (!r || !l || !x) return null; if (!pool) return { market: mkt(l), seat: r.p.owner, size: 0n, usd: 0n, whole: true, holds: true };
    const size = sizeOf(r.p, pool.m), all = size < 0n ? -size : size, qty = x.qty < all ? x.qty : all; return { market: mkt(l), seat: r.p.owner, size, usd: (qty * pool.m.markPrice) / DOLLAR, whole: x.qty >= all, holds: size !== 0n && fits(pool, size, x.worst) && !this.broke(r.p) };
  }
  /** Whose wish comes first. First those who had none filled lately, at a price that is there; then those who had, and whose wish was sent twice and is still there; then whom nobody can fill now (his price is not there, or the pushers have none), or who was never seen. Within each: one after the other the oldest wish (one for a whole position before one for a part), and the one worth most.
   * `soon`: somebody waits. Also one whom nobody can fill now: a price that comes back can be there for the last slots of his wish only, and nothing but a look shows it.
   * So a wish that leaves the position as it was, asked for again and again, stands behind the wishes of all others, and to be before a small one that closes all somebody has to close more himself, once with each seat */
  private order(others: ReadonlyMap<string, { seat: PublicKey; market: string }>): { l: { k: string; seat: PublicKey; market: string; group: number }[]; soon: boolean } {
    const slot = BigInt(this.slot), /* (when nobody's time has come by the slot of the last answer, or that slot has stood for 10 s, it goes by the clock: else nobody looks before the next round. Not in a steady flow: each look takes along whoever is there by then, and earlier ones would serve fewer with the same requests. Looking is all that it leads to: what is sent goes by the slot that the look shows) */ clock = BigInt(Math.max(this.slot, this.wishSlot + Math.floor((this.now - this.wishSlotMs) / SLOT_MS))), l: { k: string; seat: PublicKey; market: string; group: number; whole: boolean; since: bigint; usd: bigint }[] = []; let soon = false;
    for (const here of this.now - this.slotMs > WISH_MS ? [clock] : [slot, clock]) if (!l.length) for (const [k, x] of this.marks) { if (x.state !== 1 || slot + 5n > x.since + PUSH_LIFE) continue; const w = this.worth(k); if (!w || !this.places.has(w.market)) continue; soon = true; if (here + 2n < x.since + PUSH_DELAY) continue; l.push({ k, ...w, since: x.since, group: !w.holds ? 2 : this.slot - (this.served.get(k) ?? -Infinity) < AGAIN_SLOTS || this.tried(k) > 1 ? 1 : 0 }); }
    for (const [k, x] of others) l.push({ k, ...x, group: 2, whole: true, since: slot, usd: 0n });
    return { soon, l: [0, 1, 2].flatMap((g) => { const of = l.filter((x) => x.group === g); return mixed([...of].sort((a, b) => Number(b.whole) - Number(a.whole) || Number(a.since - b.since)), [...of].sort((a, b) => (a.usd < b.usd ? 1 : a.usd > b.usd ? -1 : 0))); }) };
  }
  /** Seats that owe more than they have, by what was read last and by the program's word: it refused a close of theirs, or of one of the same transaction who owed more than he had too. Core refuses their refresh, and with it every close, until the price comes back or a saver has ended them: until then nothing is sent for them, however often their owners ask */ private readonly no = new Set<string>();
  private broke(p: Pfl): boolean { return this.no.has(p.key) && this.owes(p); }
  private owes(p: Pfl): boolean { return check(p, new Map(p.legs.flatMap((l) => { const m = this.pools.get(mkt(l))?.pool.m; return m ? [[m.key, m] as [string, Mkt]] : []; })), BigInt(this.slot) + 1n).state === "broke"; }
  protected override refused(part: readonly Job[], rest: Job[][]): Job[][] {
    const seat = (j: Job) => (j.kind === "wish" ? this.rows.get(j.who[0]!)?.p : undefined), p = seat(part[0]); if (!p) return rest; const dead = this.owes(p); if (dead) this.no.add(p.key);
    const left = rest.filter(([j]) => { const q = seat(j); if (!dead || !q || !this.owes(q)) return true; this.no.add(q.key); return false; }); if (left.length) this.credit--; /* (closes pay for what is sent once more) */ return left;
  }
  /** What became of the wishes. The list goes on showing one that ran out (its seat keeps it) and shows none that was filled: so one is judged by what was read after its end, and one that no list showed any more was filled */
  private tally(): void {
    const slot = BigInt(this.slot); this.began ??= slot || null; for (const [k, since] of this.sent) { const x = this.marks.get(k), done = !x || x.state !== 1 || (x.since !== since && x.since < since + PUSH_LIFE) || !this.rows.get(k)?.p.legs.some(isOpen); const over = since + PUSH_LIFE, gone = this.known && x?.since === since && BigInt(x.slot) <= over && slot > over + GONE_SLOTS; if (!done && !gone && x!.since === since && BigInt(x!.slot) <= over && slot <= over + GONE_SLOTS) continue; this.sent.delete(k); if (done || gone) { this.served.set(k, this.slot); this.closes.filled++; } }
    for (const [k, x] of this.marks) if (x.state === 1 && x.worst === 0n && BigInt(Math.min(x.slot, this.rows.get(k)?.slot ?? 0)) > x.since + PUSH_LIFE && this.began !== null && x.since >= this.began && this.counted.get(k) !== x.since && (this.worth(k)?.usd ?? 0n) >= DOLLAR) { this.counted.set(k, x.since); this.closes.ranOut++; this.say("ranout", `RAN OUT: the close that ${k.slice(0, 6)} asked for on the chain`); }
    for (const [k, at] of this.served) if (this.slot - at >= AGAIN_SLOTS) this.served.delete(k); for (const k of this.counted.keys()) if (!this.rows.has(k)) this.counted.delete(k); for (const k of this.no) if (!this.rows.has(k)) this.no.delete(k);
  }

  // ---- what only this one reads
  private async launched(): Promise<void> {
    const told = this.told, l = await this.ours((await this.many(this.o.pins.launcher, [{ dataSize: MARKET_RECORD_SIZE }])).rows), has = new Set(l.map((x) => x.market.toBase58()));
    // (a record never goes away: a list without it is short. What it does show is used)
    if (has.size < told || ![...this.records.keys()].every((k) => has.has(k))) this.say("short", `LIST short: ${has.size} markets, the launcher counts ${told}`); for (const x of l) if (x.oracleClass === ORACLE_CLASS.feedRelay) this.records.set(x.market.toBase58(), x);
  }
  protected override async ours(rows: readonly { key: string; data: Buffer }[]): Promise<Rec[]> { const l = await super.ours(rows); for (const x of l) this.ever.set(x.market.toBase58(), x); return l; }
  /** how many markets the launcher counts: never fewer than before, no record goes away. (The time stands for a read that is not older than what we knew) */
  private async tell(): Promise<string> { const t = this.now, slot = this.slot, a = await this.get([...this.cfgs.values()]), n = [...a.of.values()].map((x) => (x ? parseLauncherCfg(x.data).marketCount : null)); this.told = Math.max(this.told, Number(n.reduce<bigint>((m, x) => m + (x ?? 0n), 0n))); if (a.slot >= slot && n.length && !n.includes(null)) this.toldMs = t; return n.join(); }
  /** is there a new market, or one whose creator is not done yet? */
  private async grew(): Promise<boolean> {
    const was = this.counts; this.counts = await this.tell(); return (was !== "" && was !== this.counts) || [...this.records].some(([k, r]) => BigInt(this.slot) - r.launchSlot < YOUNG_SLOTS && !this.priced(k));
  }
  /** records of positions that say more than their seat has. One that was opened since the seats were listed looks like that too: the program cuts a record only to what is there */
  private async recs(): Promise<void> {
    const { rows } = await this.many(this.o.pins.riskController, [{ dataSize: REC_SIZE }]), by = new Map([...this.places].map(([k, x]) => [x.cfg.toBase58(), k])); this.stale = [];
    for (const row of rows) try { const r = parseTakerRec(row.data), market = by.get(r.cfg.toBase58()); if (!market || r.mag === 0n) continue; const l = this.rows.get(r.portfolio.toBase58())?.p.legs.find((x) => mkt(x) === market && isOpen(x)), has = l && (l.side === 1) === r.isLong ? l.rawBasis : 0n; if (r.mag > has) this.stale.push({ rec: new PublicKey(row.key), cfg: r.cfg, market, portfolio: r.portfolio, size: r.mag - has }); } catch { /* not a record */ }
  }
  /** `Distribute` pays all fees of a market at once, a part to its pool if the config that it was launched under says so. A token account that can not take them (frozen, of somebody else) holds up this market alone */
  private async fees(): Promise<void> {
    this.pays = []; const { pins, payer } = this.o, due = [...this.pools].filter(([k, { pool: { m } }]) => this.records.has(k) && m.rewardAccrued >= DOLLAR && m.bufferAuth).sort(([, a], [, b]) => (b.pool.m.rewardAccrued > a.pool.m.rewardAccrued ? 1 : -1)).slice(0, 25); if (!due.length) return;
    const cfgs = new Map([...(await this.get([...this.cfgs.values()])).of].map(([k, a]) => [k, a && parseLauncherCfg(a.data)])), ways = due.flatMap(([k, { pool }]) => { const r = this.records.get(k)!, c = cfgs.get(r.cfg.toBase58()); if (!c) return []; const split = deriveSplitPda(pins.launcher, r.key)[0]; return [{ k, pool, r, c, split, to: [c.protocolOwner, r.creator, split].map((owner) => ({ owner, at: getAssociatedTokenAddressSync(c.quoteMint, owner, true) })) }]; });
    const has = (await this.get([...new Map(ways.flatMap((w) => w.to.map((x) => [x.at.toBase58(), x.at]))).values()])).of;
    for (const { k, pool, r, c, split, to } of ways) {
      const m = pool.m, got = to.map((x) => has.get(x.at.toBase58()) ?? null), bad = got.findIndex((a, i) => a && !(a.owner.equals(TOKEN_PROGRAM_ID) && a.data.length >= 165 && a.data.subarray(0, 32).equals(c.quoteMint.toBuffer()) && a.data.subarray(32, 64).equals(to[i].owner.toBuffer()) && a.data[108] === 1));
      if (bad >= 0) { this.say(`pay:${k}`, `FEES of ${pool.name} wait: the token account of the ${["protocol", "creator", "buffer"][bad]} can not take them`); continue; } if (!got[1] && m.rewardAccrued < OPEN_MIN) continue;
      const make = to.flatMap((x, i) => (got[i] ? [] : [createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, x.at, x.owner, c.quoteMint)]));
      this.pays.push(job("pay", k, k, m.rewardAccrued, `pay ${pool.name} $${(Number(m.rewardAccrued) / 1e6).toFixed(2)}`, () => [...make, distribute(pins.launcher, { cfg: r.cfg, record: r.key, percolator: pins.percolator, dex: pins.dex, market: r.market, splitPda: split, mint: c.quoteMint, dexVault: deriveDexVault(pins.percolator, pins.dex)[0], protocolTok: to[0].at, creatorTok: to[1].at, tokenProgram: TOKEN_PROGRAM_ID, bufTok: to[2].at, bufPool: m.bufferAuth!, ...(r.liquidityBps ? { liquidity: { cfg: this.places.get(k)!.cfg, portfolio: this.places.get(k)!.lp } } : {}) })]));
    }
  }

  // ---- what is due
  protected override wants(): Job[] {
    const slot = BigInt(this.slot), out: Job[] = [...this.pays], by = new Map<string, Pfl[]>(); for (const { p } of this.rows.values()) for (const l of p.legs) { const k = mkt(l), x = by.get(k); if (x) x.push(p); else by.set(k, [p]); }
    for (const [k, { pool }] of this.pools) try { out.push(...this.ofMarket(pool, slot, by.get(k) ?? [])); } catch (e) { this.say(`due:${k}`, `DUE ${pool.name}: ${String((e as Error).message).slice(0, 160)}`); }
    for (const s of this.stale) if (this.pools.has(s.market)) out.push(job("record", s.rec.toBase58(), s.market, 1n, `record of ${s.portfolio.toBase58().slice(0, 6)}`, () => [syncRec(this.o.pins.riskController, { cfg: s.cfg, takerPortfolio: s.portfolio, market: keyOf(s.market), takerRec: s.rec })]));
    return out;
  }
  private ofMarket(x: Pool, slot: bigint, all: readonly Pfl[]): Job[] {
    const { percolator, dex, riskController } = this.o.pins, { m, feed, lp, keys } = x, k = m.key, market = keyOf(k), out: Job[] = [], one = new Map([[k, m]]), add = (kind: Kind, who: string, worth: bigint, ixs: Job["ixs"], text = who.slice(0, 6)) => out.push(job(kind, who, k, worth, `${kind} ${x.name} ${text}`, ixs));
    const refresh = (p: Pfl) => refreshPortfolio(percolator, { dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((y) => y.market) }), active = m.status === STATUS.ACTIVE, held = m.oiLong > 0n || m.oiShort > 0n, seats = all.filter((p) => p.key !== lp?.key);
    if (active && feed && !held) { const gap = m.markPrice === 0n ? 10_000n : ((feed.target > m.markPrice ? feed.target - m.markPrice : m.markPrice - feed.target) * 10_000n) / m.markPrice; if (gap >= GAP_BPS || (slot - m.lastOracleSlot) * EMPTY_RENEW >= m.maxStaleness) add("mark", k, 1n, () => moveMark(x), ""); }
    if (active && lp && parseRiskCfg(x.cfg).bufferSeen !== m.buffer) add("crank", k, 1n, () => [crank(riskController, { cfg: keys.cfg, market, lpPortfolio: lp && keyOf(lp.key) })], "");
    // a wish: at the first price that is PUSH_DELAY younger. One whose worst price does not hold now waits: op 16 would only end it
    if (lp && feed) for (const p of seats) {
      const w = this.marks.get(p.key), size = sizeOf(p, m); if (w?.state !== 1 || size === 0n || slot - feed.age < w.since + PUSH_DELAY || slot + 5n > w.since + PUSH_LIFE || !fits(x, size, w.worst) || this.broke(p)) continue;
      /* (tries belong to this wish, not to the seat: its next one begins anew) */ add("wish", `${p.key}:${w.since}`, 1n, () => [refresh(p), settleClose(keys, { seat: p.owner, portfolio: keyOf(p.key), relayCfg: x.relay, price: x.source })]); out.at(-1)!.first = () => [refreshPortfolio(percolator, { dex, portfolio: keyOf(lp.key), markets: [market] })], (out.at(-1)!.who as string[]) = [p.key];
    }
    // positions worth no contract: nobody can open on that side until they are gone
    const frozen = active && ((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n)), ends = m.status === STATUS.WINDDOWN; if (frozen || ends) for (const p of all) { const c = check(p, one, slot + 1n), dead = c.state === "broke" ? [] : deadLegs(c, one); if (dead.length) add("clear", p.key, 1n, () => [refresh(p), ...dead.map((l) => clearDeadLeg(percolator, { market: l.market, portfolio: keyOf(p.key) }))]); }
    if (m.status === STATUS.RESOLVED) for (const p of all) { const l = p.legs.find((y) => mkt(y) === k && !isOpen(y) && y.rawBasis === 0n); if (l) add("claim", p.key, 1n, () => [claimResolved(percolator, { market, portfolio: keyOf(p.key), place: l.index })]); }
    if (ends && !m.activeLegs && !held && !m.rawBasisLong && !m.rawBasisShort) if (m.realizedPool < m.totalPosPnl) this.say(`end:${k}`, `MARKET ${x.name} can be resolved, but its pool does not pay all gains: a person decides`); else add("resolve", k, 1n, () => [resolveMarket(percolator, { market })], "");
    // the largest losses, until they pay what others wait for
    if (active) { const pnl = (p: Pfl) => { const l = p.legs.find((y) => mkt(y) === k); return l ? unsettledPnl(m, l) : 0n; }, gains = seats.reduce((n, p) => n + (pnl(p) > 0n ? pnl(p) : 0n), 0n); let need = shortOf({ ...m, totalPosPnl: m.totalPosPnl + gains });
      if (m.totalPosPnl + gains >= DOLLAR) for (const p of seats.filter((y) => -pnl(y) >= DOLLAR).sort((a, b) => (pnl(a) < pnl(b) ? -1 : 1))) { if (need <= 0n) break; if (!check(p, one, slot + 1n).after) continue; add("refresh", p.key, 1n, () => [refresh(p)]); need += pnl(p); } }
    return out;
  }
}
/** can op 16 fill a wish of this size and worst price now, by what was read last? The one answer for whose turn it is and for what is sent */
const fits = ({ m, feed, lp }: Pool, size: bigint, worst: bigint): boolean => { if (m.status !== STATUS.ACTIVE || !lp || !feed || feed.age > PUSH_AGE || !isUserMarket(m)) return false; const at = size > 0n === m.markPrice < feed.price ? m.markPrice : feed.price; return worst === 0n || (size > 0n ? at >= worst : at <= worst); };
/** one of each in turn, nobody twice */
const mixed = <T>(a: readonly T[], b: readonly T[]): T[] => [...new Set(Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [...a.slice(i, i + 1), ...b.slice(i, i + 1)]).flat())];
/** (none of this is worth a higher fee) */
const job = (kind: Kind, who: string, market: string, worth: bigint, text: string, ixs: Job["ixs"]): Job => ({ id: `${kind}:${who}`, kind, market, who: ["wish", "clear", "claim", "refresh"].includes(kind) ? [who] : [], worth, ixs, text, sure: false });
export type { Mkt };
