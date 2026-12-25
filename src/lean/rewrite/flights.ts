/**
 * rewrite/flights.ts — urgent transactions on their way, each for several traders (design: docs/lean-keeper-rewrite.md). No round waits for one: whether it landed is seen in the accounts of the next reads, and the chain is asked
 * only about those that the reads leave open.
 *
 * SENT TWICE? The program gives in a takeover only what the trader lacks at that moment, closes only who is broke, and a refresh changes nothing twice. So one that is not seen for a while is planned again, and it does no harm when both
 * land. Nothing has to be written down for a restart. Only the limit in dollars on a user's market needs care: what is on its way there counts in full until its blockhash is dead (`mayBring`).
 *
 * WHO SPOILS IT FOR OTHERS? A transaction fails as a whole, and anybody can change his own account, or pay into somebody else's, just before it lands. The program names the instruction; that trader is left out, the rest goes again.
 *   His markets are others than those we read: that is mostly his own act. From now on he shares transactions only with others of whom the same is known: 4 in one, then 2, then alone.
 *   Anything else (he is well again, he is broke now): somebody may have paid in for him. The first time it means nothing, then the same. While it happens often (SPOILED) those of like weight travel together. When the next read shows that his position got smaller, somebody served him before us: that is struck off again.
 *   A landing takes one step of it back, once he has caused no refusal for 150 slots. When the node took more than a second to say no, the rest goes on in two halves at once: each of them loses one more trader by an answer, not all of them together.
 *   None of this changes anybody's place in the queue; but these transactions get at most half of the round while others wait (liquidator.ts).
 *   Those who travelled with him, when it failed on chain: half as many together each time (16, 8, 4, 2, 1), until something of theirs lands. So nobody is held back by others more than four times.
 */
import type { TransactionInstruction } from "@solana/web3.js";
import type { Chain, Handed } from "./chain.js";
import { errText, type Pfl } from "./core.js";
import type { Row } from "./book.js";

export type Kind = "take" | "close" | "refresh";
/** what a takeover brings into one of our portfolios */
export interface Bring { victim: string; taker: string; market: string; side: number; units: bigint; fee: bigint; /** contracts at most; null = as many as he lacks then */ most: bigint | null; newLeg: boolean; /** units that our portfolio had there in the read of the plan */ had: bigint }
export interface Member { who: string; /** instructions */ n: number; text: string; /** what his account looked like in the plan */ was: string; /** the plan was made on an account read just now */ fresh: boolean; /** slots until the buffers pay for him */ left: number; brings: Bring[]; /** his markets: the accounts that everybody writes, so somebody else can fill them up (fees.ts) */ markets?: string[]; /** one of them is not ours */ strange?: boolean }
export interface Parcel {
  own: boolean; kind: Kind; /** instructions before the first member */ head: number; ixs: TransactionInstruction[]; cu: number; members: Member[]; taker: string | null; /** free money of that portfolio that it uses up */ uses: bigint; /** it brings that portfolio a position in a market where it had none: until its account shows it, nobody knows the list of its markets */ opens: boolean;
  /** the same without these; `money`: our portfolio had too little, so with half as many */ without: (bad: ReadonlySet<string>, money: boolean) => Parcel | null;
}
export interface Flight extends Parcel { sig: string | null; /** the newest bank we knew when it was handed over, and the time */ slot: number; ms: number; state: "asked" | "sent"; /** the bank it landed in */ landed: number | null; /** the bank whose accounts show that */ shown: number; /** no answer came: whether the program would refuse it is not known */ mute?: boolean; /** the bank in which the chain last knew nothing of it (or was last asked, when it is given up) */ asked?: number; /** the chain said that it failed, and who caused it is named */ told?: boolean; /** the chain never saw it, and the next ones for its markets offer more */ paid?: boolean }
const marketsIn = (p: Parcel): Set<string> => new Set(p.members.flatMap((m) => m.markets ?? []));
const laneKey = (who: string, own: boolean): string => `${who}:${own ? 0 : 1}`;
interface Mark { /** 0 = nothing is known of him; 1, 2, 3 = he shares with 3 others of his kind, with one, with nobody */ level: number; /** refusals that he caused */ strikes: number; /** transactions that failed on chain because of others */ hurt: number; /** the bank of his last refusal */ struck: number; slot: number; /** he lacked nothing any more: what his account looked like in the plan, until it is read again */ was?: string }

export const stamp = (p: Pfl): string => `${p.capital}/${p.totalLockedMm}/${p.legs.map((l) => `${l.index}:${l.side}:${l.rawBasis}:${l.entryK}:${l.posPnl}`).join()}`;
/** is one of his positions smaller now than in the plan? */
const smaller = (was: string, p: Pfl): boolean => { const had = new Map(was.split("/")[2].split(",").map((x) => { const [i, side, raw] = x.split(":"); return [`${i}:${side}`, raw] as const; })); return p.legs.some((l) => { const raw = had.get(`${l.index}:${l.side}`); return raw !== undefined && l.rawBasis < BigInt(raw); }); };
/** traders in one transaction at most */
export const MOST: Record<Kind, number> = { take: 16, close: 24, refresh: 24 };
const ALONE = 3, /** the program: not the markets that he has */ CHANGED: ReadonlySet<number | null> = new Set([122, 125]), MONEY: ReadonlySet<number | null> = new Set([107, 108]), /** he lacks nothing */ HEALTHY = 116, /** the program's number of a takeover */ TAKEOVER = 15, /** a mark is forgotten after so many slots without news */ MARK_SLOTS = 300, /** a landing takes a step of it back when he has caused none for so long: otherwise one good turn would buy the next bad one */ CALM = 150, /** a slot, when only the clock is known */ SLOT_MS = 400, /** a blockhash is dead after 150 blocks; some slots have none */ DEAD_SLOTS = 300, /** refusals of one transaction that are answered at once, */ TRIES = 3, /** so many traders refused within CALM slots, and only those of like weight travel together */ SPOILED = 3, /** and a refusal that took longer than this is dear: the rest goes on in two halves at once */ SLOW_MS = 1_000, /** slots until a landing shows, before the first was seen */ LAG = 6, LOST = [10, 40] as const, STATUSES = 256, /** slots until the chain is asked again about one that was given up */ AGAIN_SLOTS = 32;

export class Flights {
  readonly list: Flight[] = [];
  readonly stats = { sent: 0, landed: 0, failed: 0, lost: 0, refused: 0, took: 0, closed: 0, refreshed: 0 };
  private readonly marks = new Map<string, Mark>();
  /** who was served in which bank: an account from before it is not looked at */ private readonly served = new Map<string, number>(); /** the same for whoever was refused, by class of market: what happens on users' markets holds nobody back on ours */ private readonly changed = new Map<string, number>();
  /** those that we no longer wait for, until the chain's word about them is final or their blockhash is dead: they may still land, which counts on users' markets, and when they have we learn how long that takes */ private gone: Flight[] = [];
  /** slots from handing over to landing, as a running mean */ private lag = LAG; private asking = false; /** our portfolios whose money was not enough, and when */ private readonly poor = new Map<string, number>();
  constructor(private readonly o: { chain: Chain; live: boolean; now: () => number; log: (l: string) => void; /** one more request for users' markets */ theirs: () => void }) {}

  /** not seen for so long = planned again */
  get lostAfter(): number { return Math.max(LOST[0], Math.min(LOST[1], Math.ceil(3 * this.lag))); }
  /** is something on its way for him? For our own markets only what was sent for them counts */
  busy(who: string, own: boolean): Flight | undefined { return this.list.find((f) => (f.own || !own) && f.members.some((m) => m.who === who)); }
  any(own: boolean): boolean { return this.list.some((f) => f.own === own); }
  /** everybody who has something on its way */
  who(own: boolean, kind?: Kind): Set<string> { return new Set(this.list.filter((f) => f.own === own && (!kind || f.kind === kind)).flatMap((f) => f.members.map((m) => m.who))); }
  /** accounts from this bank on show what was done for him */
  since(who: string, own = false): number { return Math.max(this.served.get(who) ?? 0, this.changed.get(laneKey(who, true)) ?? 0, own ? 0 : this.changed.get(laneKey(who, false)) ?? 0); }
  /** the bank in which something for him landed last; 0 = none, or long ago. `own` = only what was sent for that class */
  landed(who: string, own?: boolean): number { return this.served.get(own === undefined ? who : laneKey(who, own)) ?? 0; }
  /** the slot in which the program refused something for him last, whoever is to blame; 0 = never, or long ago */
  refused(who: string, own: boolean): number { return this.changed.get(laneKey(who, own)) ?? 0; }
  /** his positions that the program called healthy while others of his were short, with the slot, and how many tries there were since: they do not go together with the others for a while */
  apart(who: string, own: boolean): { readonly bad: ReadonlyMap<string, number>; readonly turn: number } | undefined { return this.pieces.get(laneKey(who, own)); }
  private readonly pieces = new Map<string, { bad: Map<string, number>; turn: number }>();
  /** the market that a takeover is for */
  private static market(ix: TransactionInstruction | undefined): string | null { if (ix?.data[0] !== TAKEOVER) return null; const i = ix.keys.slice(4).findIndex((_, j) => ix.data.length >= 9 + 8 * j && Buffer.from(ix.data).readBigUInt64LE(1 + 8 * j) > 0n); return i < 0 ? null : ix.keys[4 + i].pubkey.toBase58(); }
  /** the largest number of traders that he travels with, for a kind of transaction */
  size(who: string, kind: Kind, own: boolean): number { const m = this.marks.get(laneKey(who, own)); return !m ? MOST[kind] : m.level ? 8 >> m.level : Math.max(1, MOST[kind] >> Math.min(m.hurt, 5)); }
  /** were several traders refused lately because they lacked nothing any more, or had other markets? */
  get spoiled(): boolean { for (const [k, s] of this.faults) if (this.o.chain.slot - s > CALM) this.faults.delete(k); return this.faults.size >= SPOILED; }
  /** Were two transactions lost lately in which somebody with a market that is not ours travelled with others? Its launcher, or anybody who pays for it, can keep that market's account from being written, and with it everybody in the
   *  transaction. For a while those who have only our markets travel by themselves */
  get mixed(): boolean { const s = this.o.chain.slot; while (this.lostMixed.length && s - this.lostMixed[0] > CALM) this.lostMixed.shift(); return this.lostMixed.length >= 2; }
  private readonly lostMixed: number[] = [];
  /** those, with the bank of the last refusal */ private readonly faults = new Map<string, number>();
  /** did he make transactions fail? */
  marked(who: string, own: boolean): boolean { return (this.marks.get(laneKey(who, own))?.level ?? 0) > 0; }
  /** was he refused not long ago? Each time costs him a round */
  struck(who: string, own: boolean): boolean { const x = this.marks.get(laneKey(who, own)), at = x?.struck ?? 0; return !!x && (x.level > 0 || (at > 0 && this.o.chain.slot - at < CALM)); }
  /** the bank of his last turn: he was refused, or something of his landed */
  turn(who: string, own: boolean): number { return Math.max(this.marks.get(laneKey(who, own))?.struck ?? 0, this.landed(who)); }
  /** was its money not enough a moment ago? Then more of it is left out of the plans */
  short(taker: string): boolean { return this.o.chain.slot - (this.poor.get(taker) ?? -Infinity) < MARK_SLOTS; }
  /** our own transactions into this portfolio that its account of bank `slot` does not show */
  into(taker: string, slot: number, /** false: without those that have no answer yet and carry only traders who were refused. Most of them are refused, and nobody else waits for that; if one lands the portfolio has other markets than we think, which costs one refusal and is held against nobody */ all = true): Flight[] {
    return this.list.filter((f) => f.taker === taker && (f.landed === null || f.landed > slot) && (all || f.state !== "asked" || f.members.some((m) => !this.struck(m.who, f.own))));
  }
  /** contracts that may still come on a user's market: null among them = no limit known */
  mayBring(market: string, shown: (taker: string) => number): bigint {
    let sum = 0n; for (const f of [...this.list, ...this.gone]) if (f.landed === null || (f.taker && f.landed > shown(f.taker))) for (const m of f.members) for (const b of m.brings) if (b.market === market) sum += b.most ?? 0n; return sum;
  }

  private mark(who: string, own: boolean): Mark { const k = laneKey(who, own); let m = this.marks.get(k); if (!m) this.marks.set(k, (m = { level: 0, strikes: 0, hurt: 0, struck: 0, slot: 0 })); m.slot = this.o.chain.slot; return m; }
  /** what we know of this account is old: it is read again before anything is done with it */
  private old(who: string, own: boolean): void { this.changed.set(laneKey(who, own), this.o.chain.slot); }
  /** others made his transaction fail: half as many next time */
  private hurt(who: string, f: Parcel, /** it was on its way: then at most half as many as were in it */ chain = false): void { const m = this.mark(who, f.own); m.hurt++; while (chain && MOST[f.kind] >> m.hurt > Math.max(1, f.members.length >> 1)) m.hurt++; }
  /** the program refused member `n` of this one */
  private blame(f: Parcel, n: number, code: number | null, why: string, /** it failed on chain: the others lost time by it */ chain: boolean, index = -1): void {
    const x = f.members[n]; this.old(x.who, f.own); this.o.log(`${chain ? "FAILED on chain" : "REFUSED"} ${x.text}: ${why.slice(0, 200)}`); if (chain) for (const m of f.members) if (m !== x) this.hurt(m.who, f, true);
    if (code === HEALTHY || CHANGED.has(code)) this.faults.set(x.who, this.o.chain.slot);
    // on an account that we read long ago it may be our own mistake. But not while it happens all the time: then it counts, or one after the other comes again and again and uses up the requests
    if (x.fresh || this.spoiled) { const m = this.mark(x.who, f.own); m.strikes++; m.struck = this.o.chain.slot; m.level = Math.max(m.level, Math.min(ALONE, CHANGED.has(code) ? m.strikes : m.strikes - 1)); if (code === HEALTHY) m.was = x.was; const market = code === HEALTHY && f.kind === "take" ? Flights.market(f.ixs[index]) : null; if (market) { const k = laneKey(x.who, f.own), a = this.pieces.get(k) ?? { bad: new Map<string, number>(), turn: 0 }; a.bad.set(market, this.o.chain.slot); a.turn++; this.pieces.set(k, a); } }
  }
  /** our own portfolio is not what we read (a transaction of ours that we had given up has landed): nobody else's fault */
  private ours(f: Parcel, n: number, last: boolean, code: number | null): boolean { return f.taker !== null && CHANGED.has(code) && (n < 0 || (f.head === 0 && last)); }
  /** which member an instruction belongs to; -1 = none, and was it his last one (the takeover itself)? */
  private static at(f: Parcel, index: number): { n: number; last: boolean } { let i = index - f.head; if (i < 0) return { n: -1, last: false }; for (let n = 0; n < f.members.length; n++) { if (i < f.members[n].n) return { n, last: i === f.members[n].n - 1 }; i -= f.members[n].n; } return { n: -1, last: false }; }

  /** Hands one over. Refused by the node's simulation: whoever caused it is left out and the rest goes again at once. Never throws */
  async send(p: Parcel, /** the rest of one that was refused: who was left out so far, and how often it was tried */ bad = new Set<string>(), first = 0): Promise<void> {
    if (!this.o.live) { this.o.log(`DRY would ${p.kind} ${p.members.map((m) => m.text).join("; ")}`); return; }
    const f: Flight = { ...p, sig: null, slot: this.o.chain.slot, ms: this.o.now(), state: "asked", landed: null, shown: 0 }; this.list.push(f); let q: Parcel | null = p;
    try {
      for (let n = first; q && n < TRIES; n++) {
        const began = this.o.now(); Object.assign(f, q, { slot: this.o.chain.slot, ms: began }); if (!q.own) this.o.theirs(); const r: Handed = await this.o.chain.hand(q.ixs, q.cu, this.o.chain.fees.tip(marketsIn(q)));
        if (r.state === "sent" || r.state === "unknown") { f.sig = r.sig; f.state = "sent"; if (r.state === "unknown") { f.mute = true; void r.late?.then((x) => this.heard(f, x)); } this.stats.sent++; this.o.log(`${f.kind.toUpperCase()} ${f.members.map((m) => m.text).join("; ")} | ${r.sig}${r.state === "unknown" ? ` (no answer: ${r.why.slice(0, 80)})` : ""}`); return; }
        if (r.state === "not sent") { this.o.log(`NOT SENT ${q.kind} (${q.members.length}): ${r.why.slice(0, 160)}`); return this.drop(f); }
        this.stats.refused++; const { n: at, last } = Flights.at(q, r.index), money = q.kind === "take" && last && MONEY.has(r.code);
        if (money) { this.o.log(`REFUSED ${q.members[at].text}: our portfolio ${q.taker} has not enough free money for ${q.members.length}`); this.poor.set(q.taker!, this.o.chain.slot); this.old(q.taker!, q.own); if (q.members.length === 1) break; }
        else if (this.ours(q, at, last, r.code)) { this.o.log(`REFUSED ${q.kind} (${q.members.length}): our portfolio ${q.taker} has other markets by now`); this.old(q.taker!, q.own); break; }
        else if (at < 0) { this.o.log(`REFUSED ${q.kind} (${q.members.length}), nobody's instruction: ${r.why}`); if (q.taker) this.old(q.taker, q.own); for (const m of q.members) this.hurt(m.who, f); break; } else { bad.add(q.members[at].who); this.blame(q, at, r.code, r.why, false, r.index); }
        if (this.o.chain.store !== null && this.o.chain.store < 2) break; // (a crowded node with nothing in store: another try would only take the place of the next read. The rest is planned again in the next round)
        f.uses = 0n; /* (its own money is free again for what replaces it) */ const spent = n === TRIES - 1, rest = q.members.filter((m) => !bad.has(m.who)).map((m) => m.who);
        if (!spent && !money && rest.length > 1 && this.o.now() - began >= SLOW_MS && this.o.chain.bucket.fill > 0.5) { const half = q.without(new Set([...bad, ...rest.filter((_, i) => i % 2 === 0)]), false); if (half) { for (const m of half.members) bad.add(m.who); void this.send(half, new Set([...bad, ...rest].filter((k) => !half.members.some((m) => m.who === k))), n + 1); } }
        q = q.without(bad, money); if (q && spent) for (const m of q.members) this.hurt(m.who, f); // too many of them are refused: fewer together in the next round
      }
    } catch (e) { this.o.log(`WARNING ${p.kind}: ${errText(e).slice(0, 160)}`); }
    this.drop(f);
  }
  /** The node's answer came after we had stopped waiting for it. The program would refuse it: then it is not on its way, whoever caused it is named, and the others are free */
  private heard(f: Flight, r: Handed): void {
    f.mute = r.state === "unknown"; if (r.state !== "refused" || f.landed !== null) return; this.gone = this.gone.filter((x) => x !== f); this.drop(f); this.stats.refused++;
    const { n, last } = Flights.at(f, r.index); if (f.kind === "take" && last && MONEY.has(r.code)) { this.poor.set(f.taker!, this.o.chain.slot); this.old(f.taker!, f.own); } else if (n < 0 || this.ours(f, n, last, r.code)) { if (f.taker) this.old(f.taker, f.own); } else this.blame(f, n, r.code, `(late) ${r.why}`, false, r.index);
  }
  private drop(f: Flight): void { const i = this.list.indexOf(f); if (i >= 0) this.list.splice(i, 1); }
  private lastLanded = 0;
  private land(f: Flight, slot: number, exact: boolean): void {
    f.landed = slot; this.lastLanded = Math.max(this.lastLanded, slot); for (const m of marketsIn(f)) this.o.chain.fees.fate(m, false, slot); if (exact) this.lag += (Math.max(1, Math.min(LOST[1], slot - f.slot)) - this.lag) * 0.2; this.stats.landed++; for (const m of f.members) { const lane = laneKey(m.who, f.own); this.served.set(m.who, slot); this.served.set(lane, slot); const a = this.pieces.get(lane); if (a) { a.turn++; for (const b of m.brings) a.bad.delete(b.market); } const k = this.marks.get(lane); if (k) { k.hurt = 0; if (slot - k.struck >= CALM) { if (k.level) k.level--; if (k.strikes) k.strikes--; } if (!k.strikes && !k.level) this.marks.delete(lane); } if (f.kind === "take") this.stats.took++; else if (f.kind === "close") this.stats.closed++; else this.stats.refreshed++; this.o.log(`${f.kind === "take" ? "TAKEN OVER" : f.kind === "close" ? "CLOSED" : "REFRESHED"} ${m.text} | ${f.sig} (slot ${slot})`); }
    if (!f.taker) this.drop(f); // (into one of our portfolios: it counts there until its account shows it)
  }

  /** What the accounts of a new read say. `row` = the account of a trader or of a portfolio of ours */
  watch(row: (k: string) => Row | undefined, slot: number): void {
    for (const f of [...this.list]) {
      if (f.landed !== null) { if ((row(f.taker!)?.slot ?? 0) >= f.landed) this.drop(f); continue; } if (f.state !== "sent") continue; const user = f.members.some((m) => m.brings.some((b) => b.most !== null)); // (there the limit in dollars depends on it: only the chain's word counts)
      // everybody's account that is newer than the sending: all changed = it landed. One alone says nothing when there are more: he may have changed it himself
      const seen = f.members.map((m) => ({ m, r: row(m.who) })).filter((x) => x.r && x.r.slot > f.slot), changed = seen.filter((x) => stamp(x.r!.p) !== x.m.was); if (!user && changed.length === f.members.length && (f.members.length > 1 || f.kind !== "take" || this.grew(f, row))) { this.land(f, Math.min(...seen.map((x) => x.r!.slot)), false); if (f.landed !== null && f.taker && (row(f.taker)?.slot ?? 0) >= f.landed) this.drop(f); continue; }
      if (f.asked === undefined && slot - f.slot < LOST[1] && (user || !seen.some((x) => stamp(x.r!.p) === x.m.was && x.r!.slot - f.slot > this.lag))) continue; // (nothing is given up without a sign: an account of it that was read since and has not changed, or the chain that knows nothing of it. On a user's market only the chain's word counts)
      if (slot - f.slot >= Math.min((f.own && this.o.chain.bucket.fill > 0.5) || (f.asked ?? 0) - f.slot >= this.lag + 3 /* the chain does not know it, and by now it would */ ? Math.ceil(this.lag) + 4 : this.lostAfter, Math.max(this.lag + 3, Math.min(...f.members.map((m) => m.left)) / 3))) { // (whoever has little time left does not wait for long: when both land the program refuses the second one)
        this.stats.lost++; this.o.log(`NOT SEEN for ${slot - f.slot} slots, planned again: ${f.kind} (${f.members.length}) | ${f.sig}`); if (this.lastLanded > f.slot) for (const m of f.members) this.hurt(m.who, f); /* (others have landed since: somebody in it is refused and the node did not say so, or somebody keeps one of the accounts of his from being written. Nobody tells us who, so they travel with half as many until something of theirs lands) */ if (f.own && f.members.some((m) => m.strange) && f.members.some((m) => !m.strange)) this.lostMixed.push(slot); this.release(f); }
    }
    // he lacked nothing because a part of his position is gone: somebody served him before us (another keeper, or he himself, which he can do only so often). That is not held against him
    for (const [k, m] of this.marks) { const x = m.was && row(k.slice(0, -2)); if (!m.was || !x || x.slot <= m.struck) continue; if (smaller(m.was, x.p)) { m.strikes--; m.level = Math.min(m.level, Math.max(0, m.strikes)); if (!m.strikes && !m.level && !m.hurt) this.marks.delete(k); } m.was = undefined; }
    for (const [k, a] of this.pieces) { for (const [m, s] of a.bad) if (slot - s > CALM) a.bad.delete(m); if (!a.bad.size) this.pieces.delete(k); }
    for (const [k, m] of this.marks) if (slot - m.slot > MARK_SLOTS) this.marks.delete(k); for (const [k, s] of this.served) if (slot - s > MARK_SLOTS) this.served.delete(k); for (const [k, s] of this.changed) if (slot - s > MARK_SLOTS) this.changed.delete(k); this.gone = this.gone.filter((x) => slot - x.slot <= DEAD_SLOTS);
  }
  /** no longer waited for; but on a user's market it counts until it cannot land any more */
  private release(f: Flight): void { this.gone.push(f); this.drop(f); }
  /** it failed on chain: whoever caused it is named, also when we had given it up before we heard of it. Otherwise the same traders travel together again and again */
  private failed(f: Flight, st: any): void {
    f.told = true; const e = JSON.stringify(st.err), index = /"InstructionError":\s*\[\s*(\d+)/.exec(e), code = /"Custom":\s*(\d+)/.exec(e), { n, last } = Flights.at(f, index ? Number(index[1]) - 1 : -1), c = code ? Number(code[1]) : null; this.stats.failed++;
    if (f.kind === "take" && last && MONEY.has(c)) { this.poor.set(f.taker!, this.o.chain.slot); this.old(f.taker!, f.own); this.o.log(`FAILED on chain ${f.kind} (${f.members.length}): our portfolio ${f.taker} has not enough free money | ${f.sig}`); }
    else if (n >= 0 && !this.ours(f, n, last, c)) this.blame(f, n, c, `${e} | ${f.sig}`, true, index ? Number(index[1]) - 1 : -1); else { if (f.taker) this.old(f.taker, f.own); for (const m of f.members) this.hurt(m.who, f, true); this.o.log(`FAILED on chain ${f.kind} (${f.members.length}): ${e} | ${f.sig}`); }
  }
  /** The chain's word about one that we had given up. It landed: it takes that long now, and on a user's market it counts until our account shows it. It failed for good: it brings nothing any more */
  private found(f: Flight, st: any): void {
    if (!st) { const s = this.o.chain.slot; if (!f.paid && s - f.slot >= this.lostAfter) { f.paid = true; for (const m of marketsIn(f)) this.o.chain.fees.fate(m, true, s); } return; } if (st.err) { if (!f.told) this.failed(f, st); if (st.confirmationStatus === "finalized") this.gone = this.gone.filter((x) => x !== f); return; } if (st.confirmationStatus === "processed") return;
    f.landed = Number(st.slot ?? this.o.chain.slot); this.lastLanded = Math.max(this.lastLanded, f.landed); this.lag = Math.max(this.lag, Math.min(LOST[1], f.landed - f.slot));
  }
  /** one takeover alone: did our own portfolio get it? (Only our key can put a position there) */
  private grew(f: Flight, row: (k: string) => Row | undefined): boolean { const b = f.members[0].brings[0], t = row(b.taker); return !!t && t.slot > f.slot && (t.p.legs.find((l) => l.market.toBase58() === b.market)?.rawBasis ?? 0n) > b.had; }

  /** those that the reads leave open for longer than usual. While somebody makes transactions fail the clock decides: the bank that we know is the one of the last round */
  private get open(): Flight[] { const s = this.o.chain.slot, t = this.o.now(), quick = this.marks.size > 0; return this.list.filter((f) => f.state === "sent" && f.landed === null && f.sig && Math.max(s - f.slot, quick ? (t - f.ms) / SLOT_MS : 0) > this.lag + 1); }
  /** given up, and not asked about for a while */ private get left(): Flight[] { const s = this.o.chain.slot; return this.gone.filter((f) => f.landed === null && f.sig && s - (f.asked ?? -Infinity) >= AGAIN_SLOTS && (s - f.slot <= 2 * LOST[1] || f.members.some((m) => m.brings.some((b) => b.most !== null)))); }
  get doubts(): boolean { return this.open.length > 0 || this.left.length > 0 || (this.o.chain.unsure.size > 0 && this.o.chain.bucket.fill > 0.5); }
  /** asks the chain about them, one request for all. Never throws, never twice at once */
  async ask(): Promise<void> {
    const { unsure } = this.o.chain, open = [...this.open, ...this.left].slice(0, STATUSES); if (this.asking || (!open.length && !unsure.size)) return; this.asking = true; const other = [...unsure].slice(0, STATUSES - open.length); for (const [s] of other) unsure.delete(s); /* (prices and the like that show no effect: each is asked for once) */
    try {
      const r: any = await this.o.chain.call("getSignatureStatuses", (c) => c.getSignatureStatuses([...open.map((x) => x.sig!), ...other.map(([s]) => s)]), 3_000); if (!Array.isArray(r?.value)) return; this.o.chain.see(r.context?.slot); other.forEach(([, x], i) => { if (r.value[open.length + i] === null) this.o.chain.fees.fate(x.market, true, this.o.chain.slot); });
      open.forEach((f, i) => {
        const st = r.value[i]; if (this.gone.includes(f)) { f.asked = this.o.chain.slot; return this.found(f, st); } if (!st) f.asked = this.o.chain.slot; if (!st || f.landed !== null || !this.list.includes(f)) return; if (!st.err) { if (st.confirmationStatus !== "processed") this.land(f, Number(st.slot ?? this.o.chain.slot), true); return; }
        this.failed(f, st);
        // one fork says so, another may still take it: it counts on a user's market until that is final
        if (st.confirmationStatus === "finalized") this.drop(f); else this.release(f);
      });
    } catch { /* the next round asks again */ } finally { this.asking = false; }
  }
}
