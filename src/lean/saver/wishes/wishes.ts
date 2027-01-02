/**
 * saver/wishes/wishes.ts — fills the closes that owners ask for on the chain (op 15) while the order servers are away. A process of its own (LEAN_KEEPER=wishes) with a key of its own, BESIDE the helper, which goes on looking for the same wishes
 * in its rounds. Two of them are meant to run, on two machines. Neither knows of the other, and whoever comes second does nothing (op 16 leaves a seat without a wish alone).
 *
 *   hears     each node tells every wish as it is written (ears.ts). While no seat has a wish and the ears stay open this process makes no request
 *   learns    the accounts of a market from one node: they never change, and are learned again when what that one said does not fit, until a close has landed there. Who names its relay does not matter, for the market itself says which one it is (`learn`)
 *   looks     from PUSH_DELAY slots after the wish on, at all who wait, together
 *   sends     op 16, up to PACK seats of a market in a transaction. The poster of the order servers (posts.mjs, unchanged) has the pace, and posts again only what the node has lost
 *
 * No node is shut out: the next look at a wish goes to the next node, and what is signed on and sent goes the same way. What the others say costs a wish a try each.
 * A wish is over when every node says so (one whose last MUTE requests or more have failed, over QUIET_MS, has no say), when two know that our close has landed, when its slots are over by the slowest of them, or after GONE_MS. Whoever had a close sent for him lately stands behind whoever had not.
 */
import bs58 from "bs58";
import { ComputeBudgetProgram, PublicKey, Transaction, type Connection, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { CLOCK, refusal } from "../../rewrite/answers.js";
import { TX_MAX, errText, keyOf, portfolioDexFilters, readPortfolio, txSize, type Pfl } from "../../rewrite/core.js";
import { LEG_SIZE, LegOff, PORTFOLIO_HEADER_SIZE, PORTFOLIO_SIZE, marketsOf, parseMarket, refreshPortfolio } from "../../rewrite/vendor/core2/index.js";
import { RELAY_CFG_SIZE, SOURCE_PUSH, deriveRelayPda, parseRelayCfg } from "../../rewrite/vendor/companions/feedrelay.js";
import { PUSH_DELAY, PUSH_LIFE, deriveSeat, seatFields, settleClose, type Seat } from "../../rewrite/vendor/companions/orders.js";
import { deriveRcPda, parseRiskCfg } from "../../rewrite/vendor/companions/risk.js";
import type { Clock } from "../nodes.js";
import type { Pins } from "../reader.js";
import { ASKING, type Listen, type Told } from "./ears.js";
import { Posts, type Fill } from "./posts.mjs";
import { gainOf, verdict, type Acct, type Answer, type Place, type Verdict, type Why } from "./verdict.js";

const STEP_MS = 50, /** who falls due within this is looked at together */ TOGETHER_MS = 400, /** with fewer calls than FEW at hand looks are further apart, with more in each */ FEW = 3, SCARCE_MS = 1_200, /** a node that says nothing for so long: the next one is asked too */ SILENT_MS = 1_200, ANSWER_MS = 4_000, LIST_MS = 15_000;
/** seats in one look (with their markets they have to fit into 100 accounts) and looks at a time */ const SEATS = 30, KEYS = 99, LOOKS = 4, /** seats in one transaction */ PACK = 6, /** closes that wait for the next call */ QUEUE = 2, /** who has to wait for the end of another close in his market is looked at again after */ LEAN_MS = 800;
/** so many requests in a row, over so long, without an answer: the node has no say in what is over */ const MUTE = 3, QUIET_MS = 12_000; /** failures further apart than this are not in a row */ const APART_MS = 20_000; /** 150 slots take longer than this: the slots that nodes name end no wish before (a look that all answer with "over" does) */ const LEAST_MS = 30_000; /** the slots of the node that is ahead of all others may be wrong, but no wish waits longer than this for the first look */ const WAKE_MS = 6_500;
/** no wish lives longer, however slow the slots are and whatever a node says */ const GONE_MS = 100_000;
/** what was sent and had no effect for so long is done anew, through the next node */ const ANEW_MS = 3_500, /** what was looked at so long ago is looked at again before it is signed */ OLD_MS = 2_000, /** and nobody is looked at while so much time's worth of closes is ready */ AHEAD_MS = 1_000, /** and what waits for its first post for so long, too */ UNSENT_MS = 4_000, /** a close of ours that landed in a slot that no look has reached holds up the next one of its market for no longer than this: one node alone may have named the slot */ TOUCHED_MS = 8_000;
/** where a relay names its market */ const MARKET_AT = 232; /** a node whose slot has not grown for so long has no say in what is over */ const STANDS_MS = 20_000; /** a slot is no longer than this */ const SLOT_MS = 400; /** closes sent for a seat within this count against it when others wait */ const AGAIN_MS = 600_000;
/** all wishes are listed when an ear opens, at most so often for each; and while no ear is open, so often */ const LIST_APART_MS = 10_000, DEAF_MS = 4_000, /** a list that failed is asked for again after so long, then twice as long, up to */ LIST_MOST_MS = 60_000;
/** wishes of which only one node has told and which no look has shown yet: more of one node's are not kept */ const UNSEEN = 500;
/** wishes of a lot whose own transaction is asked for the relay */ const NAMED = 4; /** one list of the relays serves all who need it within */ const SAME_MS = 2_000; /** calls for a lot of markets without right of way: no more than a third of all go into them */ const LOT_CALLS = 6;
const UNITS = 60_000, MOST_UNITS = 1_400_000, LOSERS = 3, LOSER_UNITS = 40_000, LOSERS_MS = 5_000;
/** until the next look, when it waits for: */ const PAUSE: Record<Exclude<Why, "odd" | "gone" | "late">, number> = { price: 900, worst: 2_500, far: 2_500, halt: 2_500, broke: 4_000, empty: 4_000, ended: 8_000 };

interface Wish {
  key: string; seat: PublicKey; /** as it was told, then as the last look showed it */ is: Seat; /** newest slot in which the chain wrote it, as told */ slot: number; since: number; /** the ears that have told it */ readonly ears: Set<number>; /** later wishes of this seat that each ear has told: one of them follows when this one is over */ readonly newer: Map<number, Seat>;
  /** the node of the next look, and the one that showed it last */ turn: number; from: number; /** answers in a row that did not help */ off: number; next: number; stage: "waits" | "looked at" | "ready" | "sent"; /** when it became ready */ at: number; seen: boolean; last: Why | "go" | null; tries: number; /** refused beside others: goes by itself */ alone: boolean; owed: boolean;
  /** the nodes that say that nobody asks any more */ readonly noes: Set<number>; /** the least slot in which one of them said so */ goneAt: number; /** looks in a row that showed that it can not be filled as things are */ vain: number; /** the node that showed another portfolio last */ swap: number; /** the newest look at which op 16 would have ended it or was not to be sent, or the slot in which a close of ours landed: an older "go" is not taken */ stop: { slot: number; node: number } | null; /** slot of the last look */ shown: number;
  /** left to the twin already */ held: boolean; /** a node has told that our close landed */ landed: { node: number; slot: number; s: Sent } | null; /** what was left of it when we first signed a close for it (`left` of a look), and: a look since has shown less */ signed?: bigint; less?: boolean; /** the logs of one node say that this close filled all of it */ whole?: boolean; v?: Extract<Verdict, { why: "go" }>;
}
interface Sent { raw: string; sig: string; wishes: Wish[]; /** how many instructions are before the end of each one's part */ ends: number[]; /** and before the first one's: nobody's */ shared: number; at: number; node: number; readonly by: Set<number>; /** the least slot that somebody named for its block */ slot: number; over: boolean; /** a second node knows that it landed */ sure: boolean; /** what the program did with each: filled, or ended unfilled. From the first logs that were told */ fate: { filled: boolean; /** contracts */ qty: bigint }[] | null; /** the nodes whose logs say that; `disputed`: another one's say something else */ readonly same: Set<number>; disputed: boolean; said: boolean; /** another node showed that it had not landed */ denied: boolean; /** when each was asked, and what each wanted at the look */ readonly asked: readonly number[]; readonly wants: readonly bigint[] }
/** What one node has said of a market. Until a close there has landed, looks that can not be right, refusals and owners who hold nothing there make us learn it again from the next node */
interface Known extends Place { from: number; proven: boolean; bad: number }

/** a node has answered, but shows nothing: the next one is asked, and it keeps its say */ class NoHelp extends Error {}
/** markets that are learned together */ interface Lot { /** so many transactions may still be asked for */ left: number; readonly weight: number }

/** The poster of the order servers. An order can land for 9 slots, a close on the chain for 135: here it goes on for as long as it is handed over (`keep`) */
class WishPosts extends Posts { override alive(x: Fill, t: number): boolean { return !x.over && t - x.wanted < 1_000; } }

export interface WishesOptions { nodes: readonly Connection[]; listen: Listen; pins: Pick<Pins, "percolator" | "dex" | "feedRelay" | "riskController">; clock: Clock; payer: Keypair; live: boolean; /** requests a minute for each node, added up to one budget: over a longer time it makes no more of all of them, but one can get more than its part */ perMin: number; /** micro-lamports a unit */ fee?: number; /** slots from the first look at which a close can be filled that it leaves to its twin on the other machine */ behind?: number; log: (l: string) => void }

export class Wishes implements Told {
  private readonly wishes = new Map<string, Wish>(); private readonly places = new Map<string, Known>(); private readonly learning = new Map<string, { tries: number; next: number; busy: boolean; readonly foreign: Set<number> }>(); private readonly foreign = new Set<string>();
  /** when the last close of a seat was over, by slot: what is told later about before that is old */ private readonly done = new Map<string, number>(); private readonly sends = new Map<string, number[]>();
  private readonly posts: WishPosts; private readonly fills = new Map<string, Sent>(); private readonly open: boolean[]; private readonly listed: number[]; /** the newest slot that each has shown, and when that grew last */ private readonly slots: { is: number; ms: number }[]; private readonly hashes: ({ is: string; slot: number; ms: number } | null)[];
  /** transactions that wrote a wish, by slot, size and second of it: the page names all accounts of the market in them */ private readonly asks = new Map<string, { sigs: string[]; ms: number }>(); private readonly losers = new Map<string, { ms: number; l: Pfl[] }>();
  /** since when, and how often in a row, each node has not answered */ private readonly quiet: { n: number; since: number; last: number }[]; /** ears whose wishes have not been listed since they opened: when to ask, and how often it failed */ private readonly due: ({ at: number; tries: number } | null)[]; /** the last close of ours that landed in each market */ private readonly touched = new Map<string, { sig: string; slot: number; ms: number }>(); /** how often a pool was learned again because its owner seemed to hold nothing there */ private readonly blank = new Map<string, number>();
  private looks = 0; private grid = -1; private looked = -Infinity; private pass = 0; private asked = 0; private deaf = -Infinity; private swept = 0; private turn = 0; private readonly said = new Map<string, number>();
  readonly n = { told: 0, filled: 0, ranOut: 0, /** filled in part, and the rest ran out */ partLeft: 0, ended: 0, /** landed, but no node told what became of it */ untold: 0, refused: 0, learned: 0, lists: 0 }; readonly calls: Record<string, number> = {}; /** what the looks showed */ readonly saw: Record<string, number> = {};

  constructor(readonly o: WishesOptions) {
    if (!o.nodes.length) throw new Error("no node"); const cap = (o.perMin * o.nodes.length) / 60;
    // (a burst of 20 at most: above that posts.mjs would post again what nobody has said to be lost)
    this.posts = new WishPosts({ cap, burst: Math.min(20, Math.max(6, cap * 5)), now: () => o.clock.now() }); this.open = o.nodes.map(() => false); this.listed = o.nodes.map(() => -Infinity); this.slots = o.nodes.map(() => ({ is: 0, ms: -Infinity })); this.hashes = o.nodes.map(() => null); this.quiet = o.nodes.map(() => ({ n: 0, since: 0, last: -Infinity })); this.due = o.nodes.map(() => null);
  }
  private get now(): number { return this.o.clock.now(); }
  private get N(): number { return this.o.nodes.length; }
  /** do all nodes say so? One that gives no answer time after time, and lately, has no say */ private all(says: (node: number) => boolean): boolean { return this.o.nodes.every((_, n) => says(n) || this.mute(this.quiet[n])); }
  private mute(q: { n: number; since: number; last: number }): boolean { return q.n >= MUTE && q.last - q.since >= QUIET_MS && this.now - q.last <= APART_MS; }
  /** the slot of the node that is furthest: it only decides when to look, and when old notes are thrown away */ get slot(): number { return Math.max(...this.slots.map((x) => x.is)); }
  private shows(node: number, slot: number): void { const x = this.slots[node]; if (slot > x.is) { x.is = slot; x.ms = this.now; } }
  private say(key: string, l: string): void { if (this.now - (this.said.get(key) ?? -Infinity) < 60_000) return; if (this.said.size > 1_000) this.said.clear(); this.said.set(key, this.now); this.o.log(l); }

  async run(stop: AbortSignal): Promise<void> {
    this.deaf = this.now; for (let i = 0; i < this.N; i++) this.o.listen(i, this, stop); void this.allRelays();
    while (!stop.aborted) { try { this.step(); } catch (e) { this.say("step", `STEP failed: ${errText(e).slice(0, 200)}`); } await this.o.clock.sleep(STEP_MS); }
  }

  // ---- what the nodes tell. It says when and where to look; what is so, a look says
  hash(node: number, hash: string, slot: number): void { const x = this.hashes[node]; this.shows(node, slot); if (!x || slot >= x.slot) this.hashes[node] = { is: hash, slot, ms: this.now }; }
  up(node: number, is: boolean): void { this.open[node] = is; this.due[node] = is ? { at: this.listed[node] + LIST_APART_MS, tries: 0 } : null; }
  /** what was asked before an ear was open, no ear tells: each lists the wishes once it is open, and again until that has worked */
  private lists(t: number): void { this.due.forEach((x, i) => { if (!x || x.at > t) return; x.at = Infinity; void this.list(i).then((ok) => { if (this.due[i] !== x) return; if (ok) this.due[i] = null; else x.at = this.now + Math.min(LIST_MOST_MS, DEAF_MS * 2 ** x.tries++); }); }); }
  wish(node: number, key: string, data: Buffer, slot: number): void {
    let is: Seat, seat: PublicKey; const { riskController } = this.o.pins;
    try { is = seatFields(riskController, { owner: riskController, data }); seat = new PublicKey(key); } catch { return; }
    if (!is.asked || is.forced || this.foreign.has(is.rcfg.toBase58()) || slot < (this.done.get(key) ?? 0)) return; const had = this.wishes.get(key);
    // (what is told of a seat that is waited for already changes nothing about it: one node could begin it anew for ever)
    if (had) { if (is.askSlot > had.is.askSlot) had.newer.set(node, is); else if (is.askSlot === had.is.askSlot) { had.slot = Math.max(had.slot, slot); had.ears.add(node); } return; }
    // (an address that is not this wallet's seat is nobody's; and a node that tells of seats that are not there does not fill the list)
    if (!deriveSeat(riskController, is.rcfg, is.wallet)[0].equals(seat)) return; const mine = [...this.wishes.values()].filter((w) => !w.seen && w.ears.size === 1 && w.ears.has(node)); if (mine.length >= UNSEEN) this.wishes.delete(mine[0].key);
    this.n.told++; this.begin(node, key, seat, is, slot);
  }
  private begin(by: number, key: string, seat: PublicKey, is: Seat, slot: number, newer = new Map<number, Seat>()): void { const turn = Math.floor(Number(is.askSlot) / 8) % this.N; this.wishes.set(key, { key, seat, is, slot, since: this.now, ears: new Set([by]), newer, turn, from: turn, off: 0, next: this.now, stage: "waits", at: 0, seen: false, last: null, tries: 0, alone: false, owed: false, noes: new Set(), goneAt: Infinity, vain: 0, swap: -1, stop: null, shown: 0, held: false, landed: null }); }
  /** this wish is over. What the ears have told of a later one of the same seat is that one's beginning */
  private drop(w: Wish, slot?: number): void { this.wishes.delete(w.key); if (slot !== undefined) this.done.set(w.key, slot); const l = [...w.newer].sort(([, a], [, b]) => Number(a.askSlot - b.askSlot)); if (!l.length) return; const [node, is] = l[0]; w.newer.delete(node); this.begin(node, w.key, w.seat, is, w.slot, w.newer); }
  heard(node: number, sig: string, err: unknown, logs: readonly string[], slot: number): void {
    for (const l of logs) { const m = /^Program log: 0xab, 0x1, 0x0, 0x([0-9a-f]+), 0x([0-9a-f]+)$/.exec(l); if (!m) continue; const k = `${slot}/${BigInt(`0x${m[1]}`)}/${BigInt(`0x${m[2]}`)}`, x = this.asks.get(k); if (!x) this.asks.set(k, { sigs: [sig], ms: this.now }); else if (x.sigs.length < 100 && !x.sigs.includes(sig)) x.sigs.push(sig); }
    const s = this.fills.get(sig); if (!s) return; this.posts.confirmed(sig, err); if (err) { if (!s.over) this.refused(s, err, node); return; }
    const news = !s.by.has(node); s.by.add(node); s.slot = Math.min(s.slot, slot); s.over = true; const was = s.sure, cfg = s.wishes[0].is.rcfg.toBase58(), last = this.touched.get(cfg); if (!last || last.sig === sig || s.slot > last.slot) this.touched.set(cfg, { sig, slot: s.slot, ms: this.now });
    if (logs.length) { const l = logs.flatMap((x) => { const m = /^Program log: 0xab, 0x([23]), 0x[0-9a-f]+, 0x([0-9a-f]+), /.exec(x); return m ? [{ filled: m[1] === "2", qty: BigInt(`0x${m[2]}`) }] : []; }); if (!s.fate) s.fate = l; /* (no line: nobody asked there any more) */ if (l.length === s.fate.length && l.every((y, i) => y.filled === s.fate![i].filled && y.qty === s.fate![i].qty)) s.same.add(node); else s.disputed = true; } if (s.by.size >= Math.min(2, this.N)) s.sure = true; this.tell(s);
    // (one node alone may be wrong: a second one that has heard it, or a look at another)
    if (news) for (const w of s.wishes) if (this.wishes.get(w.key) === w && (!was || w.landed?.s === s)) { if (s.sure) this.landed(w, s.slot, s); else if (s.by.size === 1) { w.landed = { node, slot, s }; w.stage = "waits"; w.turn = (node + 1) % this.N; w.next = this.now + 600; } }
  }
  /** what became of the wishes of a transaction that landed. A status does not say it, only logs do: they may come later */
  private tell(s: Sent): void {
    if (!s.sure || !s.fate || s.said) return; if (s.disputed) return; s.said = true; const each = s.fate.length === s.wishes.length; s.fate.forEach(({ filled, qty }, i) => { const w = each ? s.wishes[i] : null, who = w ? w.key.slice(0, 6) : "one of several"; if (filled) { this.n.filled++; this.o.log(`FILLED ${who}${w && qty < s.wants[i] ? ` in part (${qty} of ${s.wants[i]})` : ""}${w ? ` ${s.slot - s.asked[i]} slots after it was asked` : ""}`); }
      else { this.n.ended++; this.o.log(`ALARM ENDED UNFILLED ${who}: the program ended a close in slot ${s.slot}, the price or the pool had changed since we looked`); } });
  }
  /** Our close `s` is in a block, two nodes say so, or a node shows that nobody asks any more (no `s`). The wish is over when its line in the logs says that it was ended, or filled with all he wanted, and two nodes' logs say that line (where there are two). Else he is looked at again: the pool may have had only a part of it for him, and the seat says what is left */
  private landed(w: Wish, slot: number, s?: Sent): void {
    if (w.landed) { w.landed.s.sure = true; this.tell(w.landed.s); } const x = this.places.get(w.is.rcfg.toBase58()); if (x) x.proven = true;
    const i = s ? s.wishes.indexOf(w) : -1, line = s && !s.disputed && s.same.size >= Math.min(2, this.N) && s.fate?.length === s.wishes.length ? s.fate[i] : undefined, rest = s !== undefined && !(line && (!line.filled || line.qty >= s.wants[i]));
    // (an ear tells of the rest when it was written, in that very slot. The seat of an owner who asked for "all" stays as it was: no ear tells that. What a node shows from before that slot is not taken)
    if (rest) { const one = s.fate?.length === s.wishes.length ? s.fate[i] : undefined; w.whole = !!one?.filled && one.qty >= s.wants[i]; } if (rest || w.slot >= slot) Object.assign(w, { landed: null, stage: "waits", next: this.now, tries: 0, ...(rest ? { stop: { slot, node: -1 } } : {}) }); else this.drop(w, slot);
  }

  // ---- requests: each has to wait for its place, and goes to the next node when one fails or says nothing
  private async one<T>(node: number, method: string, f: (c: Connection) => Promise<T>, ms = ANSWER_MS, first = 1, went?: () => void): Promise<T> {
    await this.posts.read(ms, first); went?.(); this.calls[method] = (this.calls[method] ?? 0) + 1; const here = this.posts.out(), q = this.quiet[node];
    try { const x = await Promise.race([Promise.resolve().then(() => f(this.o.nodes[node])), this.o.clock.sleep(ms).then(() => { throw new Error(`${method}: no answer within ${ms} ms`); })]); q.n = 0; return x; } catch (e) { if (e instanceof NoHelp) throw e; const t = this.now; if (t - q.last > APART_MS) q.n = 0; if (!q.n++) q.since = t; q.last = t; throw e; } finally { here(); }
  }
  private ask<T>(first: number, method: string, f: (c: Connection) => Promise<T>, ms = ANSWER_MS, weight = 1, /** an answer that came after another node's */ later?: (node: number, x: T) => void, /** its first call has gone out */ went?: () => void): Promise<{ node: number; x: T }> {
    return new Promise((yes, no) => { let left = this.N, done = false; const go = (k: number): void => {
      if (done || k >= this.N) return; let moved = false; const next = (): void => { if (!moved) { moved = true; go(k + 1); } }, node = (first + k) % this.N;
      this.one(node, method, f, ms, weight, () => { went?.(); void this.o.clock.sleep(SILENT_MS).then(next); }).then((x) => { if (!done) { done = true; yes({ node, x }); } else later?.(node, x); }, (e) => { left--; this.say(`${method}${node}`, `NODE ${node + 1} ${method}: ${errText(e).slice(0, 120)}`); if (!left && !done) { done = true; no(e); } else next(); });
    }; go(0); });
  }
  private get(node: number, keys: readonly PublicKey[], weight = 1, later?: (node: number, x: Answer) => void, went?: () => void): Promise<{ node: number; x: Answer }> {
    return this.ask(node, "getMultipleAccounts", async (c) => {
      const r = await c.getMultipleAccountsInfoAndContext([CLOCK, ...keys], { commitment: "confirmed" }), [clock, ...l] = r?.value ?? []; if (!clock || clock.data.length < 40 || l.length !== keys.length) throw new Error("an answer that can not be right");
      const d = Buffer.from(clock.data), slot = d.readBigUInt64LE(0); return { slot, unix: d.readBigInt64LE(32), of: new Map(keys.map((k, i): [string, Acct] => [k.toBase58(), l[i] ? { data: Buffer.from(l[i]!.data), owner: l[i]!.owner } : null])) };
    }, ANSWER_MS, weight, later, went).then((a) => { this.shows(a.node, Number(a.x.slot)); return a; });
  }
  /** everybody who asks now: what was asked before this ear was open */
  private async list(node: number): Promise<boolean> {
    this.listed[node] = this.now; this.n.lists++; const read = async (c: Connection) => { const r: any = await (c as any).getProgramAccounts(this.o.pins.riskController, { commitment: "confirmed", filters: ASKING, withContext: true }); if (!Array.isArray(r?.value)) throw new Error("a list that can not be right"); return r; };
    try { const r = await this.one(node, "getProgramAccounts", read, LIST_MS), slot = Number(r.context?.slot ?? 0); this.shows(node, slot); /* (the newest wishes last: when there are more than UNSEEN, the oldest go, and most of those have run out) */ const at = (x: any): bigint => { const d = x.account.data; return d.length < 136 ? 0n : Buffer.from(d).readBigUInt64LE(128); }; for (const x of [...r.value].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0))) this.wish(node, x.pubkey.toBase58(), Buffer.from(x.account.data), slot); return true; } catch (e) { this.say(`list${node}`, `NODE ${node + 1} gives no list: ${errText(e).slice(0, 120)}`); return false; }
  }

  // ---- the accounts of a market
  /**
   * The seat names the pool, the pool names its market and its portfolio. Only the relay is named by neither. It is in the list of all relays that is read once at the start; for a market that is newer all relays are listed anew, once for all markets that wait. When a node
   * lists none, or the market was in the list of no node, the transaction of the wish names it, if our page made it. Whoever names one: it is the right one if the address that signs for it is the one that the market lets move its mark, and a stranger can not make another with that address.
   * Up to SEATS markets are learned together: three requests, up to NAMED transactions and one list. One that no node can show has no right of way after its first round, and is tried less and less often.
   */
  private async learn(l: readonly { cfg: PublicKey; w: Wish }[], weight: number): Promise<void> {
    const { pins } = this.o, state = (k: PublicKey) => { const x = this.learning.get(k.toBase58()) ?? { tries: 0, next: 0, busy: false, foreign: new Set<number>() }; this.learning.set(k.toBase58(), x); return x; }, xs = l.map(({ cfg }) => state(cfg)); for (const x of xs) x.busy = true; const first = l[0].cfg.toBase58(), from = ((this.lost.get(first) ?? l[0].w.turn) + xs[0].tries) % this.N;
    const lot: Lot = { left: weight > 1 ? NAMED : 1, weight }; const each = async <A, B>(a: readonly A[], f: (x: A) => Promise<B> | B): Promise<B[]> => (await Promise.all(a.map(async (x) => { try { return [await f(x)]; } catch (e) { this.say(`learn${errText(e).slice(0, 60)}`, `MARKET not learned: ${errText(e).slice(0, 160)}`); return []; } }))).flat();
    try {
      const { node, x: a } = await this.get(from, l.map((y) => y.cfg), weight), pools = await each(l, ({ cfg, w }) => { const raw = a.of.get(cfg.toBase58()); if (!raw || !raw.owner.equals(pins.riskController)) throw new Error("the pool was not shown"); const c = parseRiskCfg(raw.data), ours = c.dex.equals(pins.dex) && c.percolator.equals(pins.percolator); if (!ours) this.notOurs(cfg, node, "belongs to another exchange"); return ours ? [{ cfg, w, c }] : []; }).then((y) => y.flat()); if (!pools.length) return;
      const b = (await this.get(node, pools.map((y) => y.c.market), weight)).x, found = await each(pools, async ({ cfg, w, c }) => { const m = b.of.get(c.market.toBase58()); if (!m || !m.owner.equals(pins.percolator)) throw new Error("the market was not shown"); return { cfg, c, relay: await this.relayOf(node, w, c.market, parseMarket(m.data).oracleAuth, lot, state(cfg).tries >= this.N) }; }); if (!found.length) return;
      const r = (await this.get(node, found.map((y) => y.relay), weight)).x; await each(found, ({ cfg, c, relay }) => {
        const ra = r.of.get(relay.toBase58()), k = cfg.toBase58(); if (!ra || !ra.owner.equals(pins.feedRelay)) throw new Error("the relay was not shown"); const { sourceType, sourceAccount } = parseRelayCfg(ra.data); if (sourceType !== SOURCE_PUSH) return this.notOurs(cfg, node, "is not on our own price servers: closes there are not filled here");
        this.places.set(k, { from: node, proven: false, bad: 0, relay, source: sourceAccount, keys: { program: pins.riskController, cfg, percolator: pins.percolator, dex: pins.dex, market: c.market, lpPortfolio: c.lpPortfolio, rcPda: deriveRcPda(pins.riskController, cfg)[0] } }); this.learning.delete(k); this.n.learned++; });
    } catch (e) { this.say("learn", `MARKETS not learned: ${errText(e).slice(0, 160)}`); } finally { for (const x of xs) { x.busy = false; x.tries++; x.next = this.now + (x.tries % this.N ? 50 : Math.min(16_000, 1_000 * 2 ** (x.tries / this.N - 1))); } }
  }
  private async relayOf(node: number, w: Wish, market: PublicKey, oracle: PublicKey, lot: Lot, unlisted: boolean): Promise<PublicKey> {
    const { feedRelay } = this.o.pins, k = market.toBase58(), is = (y: PublicKey) => deriveRelayPda(feedRelay, y)[0].equals(oracle), known = this.relays.get(k)?.find(is); if (known) return known;
    if (!this.listing || this.listing.node !== node || this.now - this.listing.ms > SAME_MS) this.listing = { node, ms: this.now, l: this.ask(node, "getProgramAccounts", (c) => this.relayList(c), LIST_MS, lot.weight).then((r) => r.x) };
    const l = await this.listing.l.catch(() => []), listed = l.find((z) => z.market === k && is(z.key)); if (listed) return listed.key;
    const sigs = this.asks.get(`${w.is.askSlot}/${w.is.askQty}/${w.is.askTime}`)?.sigs ?? []; if (sigs.length && (unlisted || !l.length) && lot.left-- > 0) { // (several wishes of the same second and size: which is this one's?)
      const sig = sigs.length === 1 ? sigs : (await this.one(node, "getSignaturesForAddress", (c) => c.getSignaturesForAddress(w.seat, { limit: 5 }, "confirmed"), ANSWER_MS, lot.weight)).map((x) => x.signature).filter((x) => sigs.includes(x)); for (const x of sig.slice(0, 2)) { const y = (await this.named(node, x, lot.weight)).find(is); if (y) return y; }
    } throw new Error("no node names the relay of this market");
  } private listing: { node: number; ms: number; l: Promise<{ key: PublicKey; market: string }[]> } | null = null;
  /** relays that name themselves for a market, as listed: only candidates */ private readonly relays = new Map<string, PublicKey[]>();
  private async relayList(c: Connection): Promise<{ key: PublicKey; market: string }[]> {
    const l: any = await c.getProgramAccounts(this.o.pins.feedRelay, { commitment: "confirmed", filters: [{ dataSize: RELAY_CFG_SIZE }], dataSlice: { offset: MARKET_AT, length: 32 } }); const all = ((l?.value ?? l) as { pubkey: PublicKey; account: { data: Buffer } }[]).map((x) => ({ key: x.pubkey, market: bs58.encode(x.account.data) })); if (!all.length) throw new NoHelp("lists no relay"); return all;
  }
  private async allRelays(): Promise<void> { try { for (const x of (await this.ask(0, "getProgramAccounts", (c) => this.relayList(c), LIST_MS)).x) { const l = this.relays.get(x.market); if (!l) this.relays.set(x.market, [x.key]); else if (l.length < 20) l.push(x.key); } } catch { /* then when somebody asks */ } }
  /** every node that has a say has said so, one after the other */
  private notOurs(cfg: PublicKey, node: number, why: string): void { const k = cfg.toBase58(), said = this.learning.get(k)?.foreign.add(node); if (!said || !this.all((n) => said.has(n))) return; this.foreign.add(k); this.learning.delete(k); this.say(`foreign${k}`, `POOL ${k.slice(0, 6)} ${why}`); for (const w of [...this.wishes.values()]) if (w.is.rcfg.toBase58() === k) this.wishes.delete(w.key); }
  /** the node after the one from which a market was learned that turned out wrong */ private readonly lost = new Map<string, number>();
  private doubt(w: Wish): void { const k = w.is.rcfg.toBase58(), x = this.places.get(k); if (!x || x.proven || ++x.bad < 2 * this.N) return; this.places.delete(k); this.lost.set(k, (x.from + 1) % this.N); }
  /** the accounts that a transaction names in its own list */
  private async named(node: number, sig: string, weight: number): Promise<PublicKey[]> {
    const t = await this.one(node, "getTransaction", (c) => c.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }), ANSWER_MS, weight); if (!t) throw new Error("this transaction was not shown"); const { message } = t.transaction; return "staticAccountKeys" in message ? [...message.staticAccountKeys] : [...(message as any).accountKeys];
  }

  // ---- the work
  private step(): void {
    const t = this.now; this.expire(t); this.keep(t); this.lists(t); this.flush(t);
    if (!this.open.some(Boolean) && t - this.deaf >= DEAF_MS) { this.deaf = t; this.say("deaf", "ALARM no node tells anything: the wishes are listed every 4 s"); void this.list(this.turn++ % this.N); }
    const grid = Math.floor(t / TOGETHER_MS); if (grid !== this.grid && (this.posts.room >= FEW || t - this.looked >= SCARCE_MS) && !this.queued.size && !this.enough(t)) { this.grid = grid; this.look(t); }
    if (t - this.asked >= 1_000) { this.asked = t; this.question(); } if (t - this.swept > 5_000) this.sweep(t); this.go();
  }
  /** has the time of a wish run out? When every node that goes on is past it and LEAST_MS are over, or when it is too old for any chain. While one node alone has told of a close of ours, the look that this asks for comes first: time alone does not end it then before it is too old */
  private expire(t: number): void { const on = this.slots.filter((x) => t - x.ms < STANDS_MS).map((x) => x.is), least = on.length ? Math.min(...on) : 0; for (const w of [...this.wishes.values()]) if ((!w.landed && BigInt(least) > w.is.askSlot + PUSH_LIFE + 1n && t - w.since >= LEAST_MS) || t - w.since > GONE_MS) this.end(w); }
  private end(w: Wish): void {
    this.drop(w); if (w.landed) return; /* (`keep` says that nobody knows) */ /* (has a look shown that a part of it is closed, and is the rest still his wish, at a seat that holds something on a market that runs? What a node has told of a close is not asked) */ const part = w.less && w.last !== "empty" && w.last !== "ended"; if (!part && w.whole) return; /* (one node's logs say that all was filled, and nothing shows otherwise) */ if (part) { this.n.partLeft++; this.o.log(`ALARM RAN OUT IN PART ${w.key.slice(0, 6)}: a close that its owner asked for in slot ${w.is.askSlot} was not filled in full: less of it was left than when we first signed a close for it (${w.last})`); return; } const never = !w.seen && !this.lone(w) && !w.noes.size; if (!never && (!w.seen || (w.last !== "go" && w.last !== "price"))) return; // (nobody could have filled it, or it was over when we heard of it)
    this.n.ranOut++; this.o.log(`ALARM RAN OUT ${w.key.slice(0, 6)}: a close that its owner asked for in slot ${w.is.askSlot} was not filled (${never ? "never looked at" : w.last === "price" ? "no price" : w.last}, ${w.tries} tries)`);
  }
  /** a close of his lowers what is left, and while he asks nothing raises it. (Only of the same wish. Nothing left says nothing here: a close of all ends the wish, and a node that shows no position may name another market) */
  private seenLess(w: Wish, v: Verdict): void { if (w.signed !== undefined && v.left !== undefined && v.left > 0n && v.left < w.signed && v.seat?.askSlot === w.is.askSlot && v.seat.portfolio.equals(w.is.portfolio)) w.less = true; }
  private had(k: string, t: number): number { const l = this.sends.get(k); if (!l) return 0; while (l.length && t - l[0] > AGAIN_MS) l.shift(); if (!l.length) this.sends.delete(k); return l.length; }
  /** Is as much ready as can be sent in AHEAD_MS, for seats that go before all who are due for a look? Then a look would only take the calls of what is sent, and be too old when their turn comes */
  private enough(t: number): boolean {
    let best = Infinity; const ready = new Map<string, number[]>(); for (const w of this.wishes.values()) { if (w.stage === "waits" && w.next <= t) best = Math.min(best, this.had(w.key, t)); if (w.stage === "ready") { const k = w.is.rcfg.toBase58(), l = ready.get(k), n = this.had(w.key, t); if (l) l.push(n); else ready.set(k, [n]); } }
    let packs = 0; for (const l of ready.values()) packs += Math.ceil(l.filter((n) => n <= best).length / PACK); return packs * 1_000 >= this.posts.cap * AHEAD_MS;
  }
  private look(t: number): void {
    const due = [...this.wishes.values()].filter((w) => w.stage === "waits" && w.next <= t && (w.seen || BigInt(this.slot) >= w.is.askSlot + PUSH_DELAY || t - w.since >= WAKE_MS)); this.learnSoon(); if (!due.length) return;
    // Each ear has a line of its own for what no look has shown yet, and so have the wishes that one has: from each of them SEATS at a time, in turns. A wish stands where the best of its ears has it, so an ear that makes them up does not hold back whom another one tells of.
    // Within that whoever had the fewest closes lately, then who has waited longest; whoever could not be filled at the last looks (his worst price, his debts) falls back. With up to PACK of one market together: they go in one transaction. What one ear alone tells, while another is open too, comes last: it fills what is left, and has a look of its own at a time
    const rank = new Map<Wish, number>(), line = new Map<number, number>(), next = (k: number) => { const n = line.get(k) ?? 0; line.set(k, n + 1); return Math.floor(n / SEATS); }, had = new Map(due.map((w) => [w, this.had(w.key, t)])), cfg = new Map(due.map((w) => [w, w.is.rcfg.toBase58()])), single = new Set(due.filter((w) => this.lone(w))), lone = (w: Wish) => single.has(w);
    due.sort((a, b) => had.get(a)! - had.get(b)! || a.vain - b.vain || a.next - b.next); for (const w of due) rank.set(w, w.seen ? next(-1) + Math.min(8, w.vain) : w.off + Math.min(...[...w.ears].map(next))); due.sort((a, b) => +lone(a) - +lone(b) || rank.get(a)! - rank.get(b)! || had.get(a)! - had.get(b)! || +b.seen - +a.seen);
    const market = new Map<string, Wish[]>(), taken = new Set<Wish>(), order: Wish[] = []; for (const w of due) { const k = cfg.get(w)!, l = market.get(k); if (l) l.push(w); else market.set(k, [w]); }
    for (const w of due) { if (taken.has(w)) continue; const l = market.get(cfg.get(w)!)!; for (let i = 0, n = 0; i < l.length && n < PACK; i++) { const x = l[i]; if (taken.has(x)) { l.splice(i--, 1); continue; } if (x !== w && (lone(x) !== lone(w) || rank.get(x)! > rank.get(w)! + 1)) continue; taken.add(x); order.push(x); l.splice(i--, 1); n++; } }
    // (when calls are scarce half of them are left for what is sent)
    const most = this.posts.room >= FEW ? LOOKS : Math.max(1, Math.min(LOOKS, Math.floor((this.posts.cap * SCARCE_MS) / 2_000))), first = order.findIndex(lone), alone = first > 0 && most === 1 && ++this.pass % 3 === 0, some = first > 0 && most > 1 ? most - 1 : most; if (alone) order.unshift(...order.splice(first));
    let own = 0; const parts: { node: number; keys: Map<string, PublicKey>; l: Wish[] }[] = [], add = (y: (typeof parts)[number], w: Wish, keys: readonly PublicKey[]) => { for (const k of keys) y.keys.set(k.toBase58(), k); y.l.push(w); w.stage = "looked at"; }, room = (y: (typeof parts)[number], keys: readonly PublicKey[]) => y.l.length < SEATS && y.keys.size + keys.length <= KEYS;
    const keysOf = (w: Wish): PublicKey[] | undefined => { const x = this.places.get(w.is.rcfg.toBase58()); return x && [x.keys.market, x.keys.lpPortfolio, x.relay, x.source, w.seat, w.is.portfolio]; };
    for (const w of order) {
      const keys = keysOf(w); if (!keys) continue; /* (beside others of his market when he can, for one transaction: at any node but the last one) */ let part = (w.off ? undefined : parts.find((y) => y.node !== w.from && y.keys.has(keys[0].toBase58()) && room(y, keys))) ?? parts.find((y) => y.node === w.turn && room(y, keys)); const by = lone(w);
      if (!part) { if (this.looks + parts.length >= LOOKS || parts.length >= (by ? most : some) || (by && first > 0 && own)) continue; if (by) own++; parts.push((part = { node: w.turn, keys: new Map(), l: [] })); } add(part, w, keys); }
    // (whoever waits for a price is looked at again beside them, at no cost, when it is another node's turn: so all whom one price serves are filled together)
    if (parts.length) for (const w of this.wishes.values()) { if (w.stage !== "waits" || w.last !== "price" || w.next <= t) continue; const keys = keysOf(w), part = keys && parts.find((y) => (y.node !== w.from || this.N === 1) && room(y, keys)); if (part) add(part, w, keys); }
    if (parts.length) this.looked = t; for (const y of parts) { this.looks++; void this.see(y.node, [...y.keys.values()], y.l).finally(() => { this.looks--; }); }
  }
  /** what one ear alone tells while another is open too, and no look has shown yet */
  private lone(w: Wish): boolean { return !w.seen && w.ears.size === 1 && this.open.filter(Boolean).length > 1; }
  /** The markets of all who wait are learned before any look (there are PUSH_DELAY slots for it), in lots. Those that one ear alone names, which may have made them up, and those that no node could show in its turn, one lot after the other, with no right of way */
  private learnSoon(): void {
    const sure = new Map<string, { cfg: PublicKey; w: Wish }>(), told = new Map(sure); for (const w of this.wishes.values()) { const k = w.is.rcfg.toBase58(); if (this.places.has(k) || sure.has(k)) continue; const x = this.learning.get(k); if (x?.busy || (x?.next ?? 0) > this.now) continue; const l = this.lone(w) || (x?.tries ?? 0) >= this.N ? told : sure; if (l.size < SEATS) l.set(k, { cfg: w.is.rcfg, w }); }
    if (sure.size && this.lessons < LOOKS) { this.lessons++; void this.learn([...sure.values()], 2).finally(() => { this.lessons--; }); } for (const k of sure.keys()) told.delete(k);
    if (told.size && !this.rumour && this.now - this.rumoured >= Math.max(SCARCE_MS, (3_000 * LOT_CALLS) / this.posts.cap)) { this.rumour = true; this.rumoured = this.now; void this.learn([...told.values()], 1).finally(() => { this.rumour = false; }); }
  }
  /** lots of markets that are being learned */ private lessons = 0; private rumour = false; private rumoured = -Infinity;
  /** looks that wait for their call, with the fewest closes that one of theirs has had. The poster gives a call to the read that came last, so more than one lot of them would keep each other waiting */ private readonly queued = new Set<{ had: number }>();
  private async see(node: number, keys: PublicKey[], l: readonly Wish[]): Promise<void> {
    const x = { had: Math.min(...l.filter((w) => !w.vain && !this.lone(w)).map((w) => this.had(w.key, this.now))) }, went = () => { this.queued.delete(x); }; this.queued.add(x);
    try { const a = await this.get(node, keys, 1, (n, x) => this.take(n, x, l, true), went); this.take(a.node, a.x, l, false); } catch { for (const w of l) if (w.stage === "looked at") { w.stage = "waits"; w.next = this.now + 500; } } finally { went(); }
  }
  /** What a node says of these wishes. `late`: another one was faster. It counts all the same (a good node may be the slow one), but the next look is on its way already */
  private take(node: number, x: Answer, l: readonly Wish[], late: boolean): void {
    const t = this.now, slot = Number(x.slot), again = (w: Wish) => { if (late) return; w.off++; w.next = t + (w.off % this.N ? 0 : Math.min(8_000, 250 * 2 ** (w.off / this.N))); }; // (each node has its turn at once, then all after a pause)
    if (late) this.shows(node, slot);
    for (const w of l) {
      if (this.wishes.get(w.key) !== w || (w.stage !== "looked at" && !(late && w.stage === "waits"))) continue; if (!late) { w.stage = "waits"; w.from = node; w.turn = (node + 1) % this.N; }
      const cfg = w.is.rcfg.toBase58(), place = this.places.get(cfg); if (!place) { again(w); continue; } const v = verdict(this.o.pins.riskController, place, w.seat, x); this.saw[v.why] = (this.saw[v.why] ?? 0) + 1;
      if (v.why === "gone" && slot < Number(w.is.askSlot)) { again(w); continue; } // (this answer is from before he asked)
      if (v.why === "gone" && w.landed && w.landed.node !== node) { this.landed(w, Math.min(w.landed.slot, slot)); continue; }
      if (v.why === "gone" || v.why === "late") { w.noes.add(node); w.goneAt = Math.min(w.goneAt, slot); const all = this.all((n) => w.noes.has(n));
        if (v.why === "late") this.seenLess(w, v); /* (a late look still shows his wish: that one node has told of a close does not make it filled. As below, a look from before the slot that it named is asked anew first) */ if (!all || (v.why === "late" && w.landed && slot < w.landed.slot && w.off < this.N)) again(w); else if (v.why === "late") { if (w.landed) { w.landed.s.denied = !w.landed.s.sure; w.landed = null; } this.end(w); } else if (w.landed) this.landed(w, Math.min(w.landed.slot, w.goneAt)); else this.drop(w, w.goneAt); continue; }
      // (this node shows another account behind the seat, or a later wish: the accounts of that one are asked of the same node, once; when it shows yet another, of the next)
      if (v.seat && (!v.seat.portfolio.equals(w.is.portfolio) || v.seat.askSlot > w.is.askSlot)) { const other = !v.seat.portfolio.equals(w.is.portfolio); if (v.seat.askSlot > w.is.askSlot) { w.tries = 0; w.signed = undefined; w.less = false; w.whole = false; } w.is = v.seat; if (other) { if (w.swap !== node) w.turn = node; w.swap = node; again(w); continue; } }
      if (v.why === "odd") { this.doubt(w); again(w); continue; } if (w.landed && slot < w.landed.slot && w.off < this.N) { again(w); continue; }
      // (whoever asks holds something. If not, the node that told us of this pool may have named another market: each of the others is asked once)
      if (v.why === "empty" && !place.proven && (this.blank.get(cfg) ?? 0) < this.N) { this.blank.set(cfg, (this.blank.get(cfg) ?? 0) + 1); this.places.delete(cfg); this.lost.set(cfg, (place.from + 1) % this.N); if (!late) w.next = t; continue; }
      // (an answer that is older than one at which op 16 would have ended the wish, from whatever node (several can stand behind one address): the price that it shows may be gone. A node names a slot too far ahead for at most as long as a price is good, or its own look would say "price")
      if (v.why === "go" && w.stop && slot < w.stop.slot) { again(w); continue; } if (v.why === "go") w.stop = null; else if ((v.why === "worst" || v.why === "far" || v.why === "halt") && (!w.stop || slot >= w.stop.slot || node === w.stop.node)) w.stop = { slot, node };
      w.noes.clear(); w.goneAt = Infinity; w.seen = true; w.last = v.why; this.seenLess(w, v); if (w.landed) { w.landed.s.denied = !w.landed.s.sure; w.landed = null; } w.off = 0; w.swap = -1; w.shown = slot; w.vain = v.why === "go" || v.why === "price" ? 0 : w.vain + 1; if (v.why !== "go") { if (w.stage === "waits") w.next = t + PAUSE[v.why]; continue; }
      if (this.o.behind && !w.held) { w.held = true; w.stage = "waits"; w.next = t + this.o.behind * SLOT_MS; continue; } if (late) w.from = node; w.v = v; w.stage = "ready"; w.at = t;
    }
    this.flush(t);
  }

  /** sends as many as there is room for, who has had the fewest first; others of the same market fill up his transaction */
  private flush(t: number): void {
    const ready = [...this.wishes.values()].filter((w) => w.stage === "ready"); for (const w of ready) if (t - w.at > OLD_MS) { w.stage = "waits"; w.next = t; }
    const l = ready.filter((w) => w.stage === "ready").map((w) => ({ w, had: this.had(w.key, t) })).sort((a, b) => a.had - b.had || Number(a.w.is.askSlot - b.w.is.askSlot) || a.w.since - b.w.since).map((x) => x.w);
    // (reads that wait take every call as soon as there is one: so QUEUE closes are always handed over, whether there is a call for them or not, and the poster lets them go before the reads)
    // (Where the pool has to hand over of its own position, what all others of the pack want counts too, and such a pack is alone in its market while it is on its way, and until a look has seen what the last one left: op 16 would end the wish that finds too little)
    const market = (w: Wish) => w.is.rcfg.toBase58(), busy = new Map<string, boolean>(), send = (w: Wish) => { busy.set(market(w), Boolean(busy.get(market(w))) || w.v!.outside); }; for (const w of this.wishes.values()) if (w.stage === "sent" && w.v) send(w); const later = (w: Wish) => { w.stage = "waits"; w.next = t + LEAN_MS; }, stale = (w: Wish) => { const k = market(w), x = this.touched.get(k); return Boolean(busy.get(k)) || (w.v!.outside && (busy.has(k) || (x !== undefined && w.shown < x.slot && t - x.ms < TOUCHED_MS))); };
    const best = Math.min(...[...this.queued].map((x) => x.had)); let queued = this.making; for (const x of this.posts.fills.values()) if (!x.sent && !x.over) queued++;
    for (let room = Math.max(QUEUE, Math.floor(this.posts.room)) - queued; room >= 1 && l.length && this.posts.owed.size < 20; room--) {
      const first = l.shift()!, pack = [first]; if (this.had(first.key, t) > best) break; // (somebody who goes before him waits for a look: that call first)
      if (stale(first)) { later(first); room++; continue; } let wants = first.v!.wants, ours = first.v!.outside ? first.v!.ours : null;
      if (!first.alone && !first.owed) for (const w of l) if (pack.length < PACK && !w.alone && !w.owed && w.is.rcfg.equals(first.is.rcfg) && !stale(w)) { const v = w.v!, has = !v.outside ? ours : ours === null || v.ours < ours ? v.ours : ours; if (has !== null && wants + v.wants > has) continue; pack.push(w); wants += v.wants; ours = has; } for (const w of pack) send(w);
      for (const w of pack) w.stage = "sent"; const made = this.made(pack); for (const w of pack.splice(made.ends.length)) w.stage = "ready"; for (const w of pack) { const i = l.indexOf(w); if (i >= 0) l.splice(i, 1); }
      const quick = !first.owed && this.fresh(first.from) !== null; if (quick) this.making++; // (one that has to ask something first takes no place)
      void this.send(pack, made).finally(() => { if (quick) this.making--; }).catch((e) => { this.say("send", `SENDING failed: ${errText(e).slice(0, 160)}`); for (const w of pack) if (w.stage === "sent") { w.stage = "waits"; w.next = this.now + 500; w.turn = (w.turn + 1) % this.N; } });
    }
  }
  /** the parts of a transaction: as many of these as it holds. The pool is refreshed once, before all (`shared`): a close may leave it with nothing, and then the program refuses to refresh it for this market (122) */
  private made(l: readonly Wish[]): { ixs: TransactionInstruction[]; ends: number[]; shared: number } {
    const { pins, payer } = this.o, x = this.places.get(l[0].is.rcfg.toBase58())!, ixs: TransactionInstruction[] = [], ends: number[] = [], fresh = (p: Pfl) => refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((y) => y.market) });
    const shared = l[0].v?.lp.legs.length ? 1 : 0; if (shared) ixs.push(refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: x.keys.lpPortfolio, markets: [x.keys.market] }));
    for (const w of l) { const { v } = w; if (!v) break; const part = [fresh(v.p), settleClose(x.keys, { seat: w.seat, portfolio: v.seat.portfolio, relayCfg: x.relay, price: x.source })];
      if (ends.length && txSize([...ixs, ...part], payer.publicKey) + 12 > TX_MAX) break; ixs.push(...part); ends.push(ixs.length); }
    return { ixs, ends, shared };
  }
  private async send(l: Wish[], { ixs, ends, shared }: { ixs: TransactionInstruction[]; ends: number[]; shared: number }): Promise<void> {
    const { payer, live, fee = 5_000 } = this.o, node = l[0].from, t = this.now;
    if (l[0].owed) { const more = await this.owing(node, l[0]); ixs = [...more, ...ixs]; ends = ends.map((n) => n + more.length); shared += more.length; }
    const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: await this.blockhash(node) }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(MOST_UNITS, UNITS * (l.length + 1) + LOSER_UNITS * shared + (this.count = (this.count + 1) % 5_000)) }), ...ixs, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }));
    if (this.now - t > OLD_MS) throw new Error("it took too long: looked at again first");
    for (const w of l) { w.tries++; w.signed ??= w.v!.left; const v = this.sends.get(w.key); if (v) v.push(t); else this.sends.set(w.key, [t]); }
    if (!live) { this.o.log(`DRY ${l.map((w) => w.key.slice(0, 6)).join()}`); for (const w of l) { w.stage = "waits"; w.next = t + 10_000; } return; }
    tx.sign(payer); const raw = tx.serialize().toString("base64"), sig = bs58.encode(tx.signature!);
    if (!this.posts.hand(raw)) throw new Error("the poster does not take it"); this.fills.set(sig, { raw, sig, wishes: l, ends, shared, at: this.now, node, by: new Set(), slot: Infinity, over: false, sure: false, fate: null, same: new Set(), disputed: false, said: false, denied: false, asked: l.map((w) => Number(w.is.askSlot)), wants: l.map((w) => w.v!.wants) }); this.go();
  } private count = 0;
  /** closes that are being signed */ private making = 0;
  private fresh(node: number): string | null { const h = this.hashes[node]; return h && this.now - h.ms < 10_000 ? h.is : null; }
  /** the hash that this node has told, or tells when it is asked */
  private async blockhash(node: number): Promise<string> { const h = this.fresh(node); if (h) return h; const { node: by, x } = await this.ask(node, "getLatestBlockhash", (c) => c.getLatestBlockhash("confirmed")); this.hashes[by] = { is: x.blockhash, slot: this.hashes[by]?.slot ?? 0, ms: this.now }; return x.blockhash; }
  /** those who owe the market most, to be settled before somebody whose gain it can not pay yet */
  private async owing(node: number, w: Wish): Promise<TransactionInstruction[]> {
    const { pins } = this.o, x = this.places.get(w.is.rcfg.toBase58())!, k = x.keys.market.toBase58(), { m, lp } = w.v!; let had = this.losers.get(k);
    if (!had || this.now - had.ms > LOSERS_MS) { const length = PORTFOLIO_HEADER_SIZE + LEG_SIZE, r = await this.ask(node, "getProgramAccounts", async (c) => { const l: any = await c.getProgramAccounts(pins.percolator, { commitment: "confirmed", filters: [...portfolioDexFilters(pins.dex), { memcmp: { offset: PORTFOLIO_HEADER_SIZE + LegOff.market, bytes: k } }], dataSlice: { offset: 0, length } }); return (l?.value ?? l) as { pubkey: PublicKey; account: { data: Buffer } }[]; }, LIST_MS);
      had = { ms: this.now, l: r.x.flatMap((y) => { try { return [readPortfolio(y.pubkey, Buffer.concat([y.account.data, Buffer.alloc(PORTFOLIO_SIZE)], PORTFOLIO_SIZE))]; } catch { return []; } }) }; this.losers.set(k, had); }
    return had.l.filter((p) => p.key !== lp.key && gainOf(p, m) < 0n).sort((a, b) => (gainOf(a, m) < gainOf(b, m) ? -1 : 1)).slice(0, LOSERS).map((p) => refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(p.key), markets: [x.keys.market] }));
  }

  // ---- what became of it
  /** what is on its way is wanted until ANEW_MS; then whoever still waits begins anew with the next node */
  private keep(t: number): void {
    for (const [sig, s] of this.fills) { if (s.over) { if (t - s.at > 30_000) { this.fills.delete(sig); if (s.by.size && !s.said && (!s.denied || s.sure)) { this.n.untold += s.wishes.length; this.o.log(`ALARM UNTOLD: ${s.wishes.map((w) => w.key.slice(0, 6)).join()}: our close landed in slot ${s.slot}, says ${s.by.size === 1 ? "one node" : `${s.by.size} nodes`}, and whether it was filled is not known`); } } continue; } const x = this.posts.fills.get(s.raw);
      if (x && !x.sent && t - s.at < UNSENT_MS) x.born = t; else if (x && !x.sent) x.over = true; // (an order's first post is worth nothing after a second, this one is worth more)
      if (x && !x.over && t - (x.sentAt ?? t) < ANEW_MS) { this.posts.hand(s.raw); continue; } s.over = true; for (const w of s.wishes) if (this.wishes.get(w.key) === w && w.stage === "sent") { w.stage = "waits"; w.next = t; w.turn = (s.node + 1) % this.N; } }
  }
  /** The program has refused it, before it was sent on or in a block. The refusal names one of them: he goes by himself from now on, the others at once */
  private refused(s: Sent, e: unknown, node: number): void {
    if (s.over) return; s.over = true; const x = this.posts.fills.get(s.raw); if (x) x.over = true; this.n.refused++; const r = refusal(typeof e === "object" && e && "InstructionError" in e ? { message: JSON.stringify(e) } : e), t = this.now, who = r.index < 0 ? -1 : s.ends.findIndex((n) => r.index < n);
    this.say(`no${r.code}/${s.wishes[Math.max(0, who)].key}`, `REFUSED ${s.wishes[Math.max(0, who)].key.slice(0, 6)}${s.wishes.length > 1 ? ` and ${s.wishes.length - 1} more` : ""}: ${r.code ?? ""} ${r.why}`);
    // (the pool has changed since the look: nobody's fault, all are looked at again)
    if (r.index >= 0 && r.index < s.shared && r.code !== 108) { this.doubt(s.wishes[0]); for (const w of s.wishes) if (this.wishes.get(w.key) === w && w.stage === "sent") { w.stage = "waits"; w.turn = (node + 1) % this.N; w.next = t + (w.tries > this.N ? Math.min(2_000, 100 * w.tries) : 0); } return; }
    s.wishes.forEach((w, i) => { if (this.wishes.get(w.key) !== w || w.stage !== "sent") return; w.stage = "waits"; w.turn = (node + 1) % this.N; w.next = t; if (who >= 0 && i !== who) return; if (r.code !== 108) this.doubt(w); w.alone = s.wishes.length > 1 || w.alone; if (r.code === 108) w.owed = true; else if (w.tries >= this.N) w.next = t + Math.min(8_000, 500 * 2 ** Math.floor(w.tries / this.N)); });
  }
  private go(): void { for (let x; (x = this.posts.next()); ) if (x.fill) void this.post(x.fill); }
  private async post(x: Fill): Promise<void> {
    const s = this.fills.get(x.sig); if (!s) return; const node = (s.node + x.sent - 1) % this.N, first = x.sent === 1, here = this.posts.out(); this.calls.sendTransaction = (this.calls.sendTransaction ?? 0) + 1; // (what the first one has lost goes to the next)
    try { await Promise.race([this.o.nodes[node].sendRawTransaction(Buffer.from(x.raw, "base64"), { preflightCommitment: "confirmed", maxRetries: 0 }), this.o.clock.sleep(ANSWER_MS).then(() => { throw new Error("no answer"); })]); }
    catch (e) { const r = refusal(e), unknown = /blockhash not found/i.test(r.why); if (/already been processed/i.test(r.why)) return; if (unknown) this.hashes[node] = null; /* (a second node may not know the blockhash yet: the first one has the transaction) */ if (unknown ? first : r.refused) this.refused(s, e, node); else this.posts.failed(x.raw); } finally { here(); }
  }
  /** what no ear has told for a second is asked for, all of it in one question */
  private question(): void {
    const sigs = this.posts.question(); if (!sigs.length) return; const at = this.now;
    void this.ask(this.turn++ % this.N, "getSignatureStatuses", (c) => c.getSignatureStatuses(sigs)).then(({ node, x }) => sigs.forEach((sig, i) => { const v = x.value[i]; if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) this.heard(node, sig, v.err, [], v.slot); else this.posts.status(sig, v as any, at); })).catch(() => undefined);
  }
  private sweep(t: number): void {
    this.swept = t; this.posts.clean(); for (const [k, x] of this.asks) if (t - x.ms > GONE_MS) this.asks.delete(k); for (const [k, slot] of this.done) if (this.slot - slot > 1_000) this.done.delete(k); for (const k of this.sends.keys()) this.had(k, t); for (const [k, x] of this.touched) if (t - x.ms > TOUCHED_MS) this.touched.delete(k); if (this.blank.size > 10_000) this.blank.clear();
    for (const k of this.learning.keys()) if (![...this.wishes.values()].some((w) => w.is.rcfg.toBase58() === k)) this.learning.delete(k); if (this.foreign.size > 10_000) this.foreign.clear();
  }

  /** facts for whoever judges */
  facts(): Record<string, unknown> { const t = this.now; return { slot: this.slot, ears: this.open.map((up, i) => ({ up, slot: this.slots[i].is })), wsOk: this.open.filter(Boolean).length, waiting: this.wishes.size, longest: Math.round(Math.max(0, ...[...this.wishes.values()].filter((w) => w.seen && (w.last === "go" || w.last === "price")).map((w) => t - w.since)) / 1_000), markets: this.places.size, ...this.n, looks: { ...this.saw }, requests: { ...this.calls }, posts: { ...this.posts.n } }; }
}
