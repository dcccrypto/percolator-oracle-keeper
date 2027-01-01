/**
 * saver/reader.ts — what the chain says about every market in which somebody holds a position: the market, its price, its pool and its seats. Used by the saver and, with nodes of its own, by the outsider.
 *
 * An answer has to add up: the positions we know of a market are as many as it counts itself, and an account that is gone while the market still counts its position is a wrong answer. Then another node is asked,
 * and all seats are listed again. No account ever goes back to older bytes.
 */
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { CLOCK } from "../rewrite/answers.js";
import { errText, isOpen, keyOf, mkt, portfolioDexFilters, readMarket, readPortfolio, type Mkt, type Pfl } from "../rewrite/core.js";
import { feedPrice, pushPrice } from "../rewrite/answers.js";
import { LEG_SIZE, MAGIC, PORTFOLIO_HEADER_SIZE, PORTFOLIO_SIZE } from "../rewrite/vendor/core2/index.js";
import { SOURCE_PUSH, deriveRelayPda, paceRoom, parseRelayCfg } from "../rewrite/vendor/companions/feedrelay.js";
import { MARKET_RECORD_SIZE, parseLauncherCfg, parseMarketRecord } from "../rewrite/vendor/companions/launcher.js";
import { RC_CFG_SIZE, deriveRcPda, deriveRiskCfg, isUserMarket, lockOf, parseRiskCfg } from "../rewrite/vendor/companions/risk.js";
import { PUSH_LIFE } from "../rewrite/vendor/companions/orders.js";
import { FEED_SIZE, parseFeed } from "../rewrite/vendor/companions/pushfeed.js";
import type { Nodes } from "./nodes.js";
import { type Feed, type Pool, type Seat } from "./work.js";

/** so long after the end of its creator's lock op 22 closes every seat of a pool, however far its price is from the mark, s */ const LAST_CALL = 86_400n;
const lastFor = (cfg: Buffer | undefined, unix: bigint): number | undefined => { const end = cfg && lockOf(cfg)?.end, n = end == null ? -1n : unix - end - LAST_CALL; return n >= 0n ? Number(n) : undefined; };
/** the last fees of a pool are paid out from this on once it is over: no more will come */ export const LAST_FEES = 10_000n;
/** Which RiskController is live is asked for only while somebody holds a position (or fees wait) in a pool that is a day past its end: so seldom until it is the one with the rule, answer or none; then so often; so soon again when that gets no answer; and what a node has shown counts for so long */ export const ASK_MS = 60_000, RULE_MS = 15_000, AGAIN_MS = 5_000, SHOWN_MS = 60_000;
/** The RiskController of the second update (e6019585), its size and its sha256: the only one that is known to have the rule of that day. Until this worker's node has shown it everything goes on as if no pool ever ended; so it does when the program is put back, and when another one is made live that is not named here */
const NEXT = "e6019585dfe8bebf503255c0538084e2513e2ce438ebb69eb550b40e09c23d4c", NEXT_SIZE = 193_952, /** before it in the program data: what it is, the slot in which it was made live, who may change it */ HEADER = 45, LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** an answer is waited for so long */ export const LOOK_MS = 4_000; const LIST_MS = 15_000;
/** all seats are listed again after this, and as soon as something does not add up */ const LIST_SLOTS = 60;
/** an answer so many slots behind the newest one is only used when there is no other */ export const BEHIND = 12;
/** the relay lets a mark go a 1500th for each slot since it did last, however often it is asked: so it is asked when so many have gone by */ const PACE = 1_500n, PAID_SLOTS = 10n;
export const KEYS = 100;
/** read with its market, and the others have no less room for it */ export const EXTRA = -1;
/** does the node say that it will not answer for what was asked for (and not that it has a bad moment), so that asking for it once more is of no use? (-32603, an internal error, is a bad moment unless it lasts, tracked in `means`) */ export const refused = (e: unknown): boolean => /invalid|excluded|forbidden|denied|not (allowed|permitted|supported)|too (large|big)|too many (?!requests)|\b(400|403|413)\b|-3260[0-2]|-32010/i.test(errText(e)), /* (web3.js puts the number of an ordinary answer in `code`, not in the words) */ inner = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === -32603 || /-32603/.test(errText(e));
/** the bank's own clock is the first account of an answer; what a node says beside it can be wrong */
const slotOf = (r: { context: { slot: number }; value: ({ data: Buffer } | null)[] }): number => { const c = r.value[0]; if (!c || c.data.length < 40) throw new Error("an answer without the clock"); return Math.min(r.context.slot, Number(Buffer.from(c.data).readBigUInt64LE(0))); };

export interface Pins { percolator: PublicKey; dex: PublicKey; launcher: PublicKey; launcherCfgs: PublicKey[]; feedRelay: PublicKey; riskController: PublicKey }
type Acct = { data: Buffer; owner: PublicKey } | null;
interface Answer { slot: number; unix: bigint; of: Map<string, Acct> }
interface Row { p: Pfl; slot: number; /** the slot of the look that read him last (a list does not count: it shows everybody at once, and would begin the turn of the seats anew) */ at: number }
export type Rec = ReturnType<typeof parseMarketRecord> & { key: PublicKey };
type Near = (r: Row, pool: Pool | undefined) => 0 | 1 | 2 | typeof EXTRA;
/** does his position stand against that of the pool? */
export const against = (r: { p: Pfl }, { m, lp }: Pool): boolean => { const side = (p: Pfl | null) => p?.legs.find((l) => mkt(l) === m.key && isOpen(l))?.side; const a = side(r.p), b = side(lp); return !!a && !!b && a !== b; };
/** where the accounts of a market are; they change only if a closed market is launched again at the same address */
interface Place { market: PublicKey; relay: PublicKey; authority: PublicKey; cfg: PublicKey; pda: PublicKey; source: PublicKey | null; lp: PublicKey | null; marketId?: bigint; launchSlot?: bigint }
/** is launcher record `a` from a newer launch of the same address than `b`? */
export const newerRec = (a: { marketId?: bigint; launchSlot?: bigint }, b: { marketId?: bigint; launchSlot?: bigint }): boolean => {
  const am = a.marketId ?? 0n, bm = b.marketId ?? 0n;
  return am > bm || (am === bm && (a.launchSlot ?? 0n) > (b.launchSlot ?? 0n));
};

export class Reader {
  /** every portfolio of the dex */ readonly rows = new Map<string, Row>(); /** the seats that were read: 1 = its owner wants to close, 2 = the pool does, and since when */ readonly marks = new Map<string, { state: number; since: bigint; worst: bigint; slot: number }>();
  /** the configs of our launcher that name our exchange. Only we can make one (it takes the program's upgrade authority), so a new one is taken over from the chain as it comes; `others` do not */ readonly cfgs: Map<string, PublicKey>; private readonly others = new Set<string>();
  /** markets with positions whose record we do not have (or whose market number moved past the record we knew), and at which slot it was asked for last */ private readonly sought = new Map<string, number>(); private readonly aged = new Set<string>(); readonly places = new Map<string, Place>(); readonly pools = new Map<string, { pool: Pool; slot: number }>();
  /** newest slot of an answer, when that grew last, and whether it ever did */ slot = 0; protected slotMs: number; protected moved = false; private listed = -Infinity; private listing = false; /** when a look last showed something, and a list of the seats */ lookMs: number; protected listMs = -Infinity;
  /** each market by itself: the slot at which all of it was read last (its own account, its price, its pool, every seat that was asked for), and when that was. No other market, and no count, says anything about it */ readonly read = new Map<string, { slot: number; ms: number }>(); private readonly shown = new Map<string, number>(); /** when the seats that we know of a market added up to what it counts, last */ readonly whole = new Map<string, number>();
  readonly stats = { looks: 0, failed: 0, lists: 0 }; private readonly said = new Map<string, number>();
  /** ms from one request of a look to the next: a node that counts seconds refuses a heap */ protected get apart(): number { return 100; }
  /** requests of one look for seats that have to be watched; in turns when they are more */ protected get most(): number { return 4; }
  constructor(readonly o: { nodes: Nodes; pins: Pins; log: (l: string) => void }) { this.lookMs = this.slotMs = o.nodes.clock.now(); this.cfgs = new Map((o.pins.launcherCfgs ?? []).map((k) => [k.toBase58(), k])); }
  get stuckMs(): number { return this.now - this.slotMs; }
  protected get now(): number { return this.o.nodes.clock.now(); }
  protected say(key: string, l: string): void { if (this.now - (this.said.get(key) ?? -Infinity) < 60_000) return; if (this.said.size > 1_000) this.said.clear(); this.said.set(key, this.now); this.o.log(l); }

  /** the last look showed a market whose price it did not ask for */ private more = false;
  /** one look at everything. `near`: is this seat to be read every time, and (2) with who asked to close it? The others are read in turns, in the free places of the requests */
  async see(near: Near): Promise<void> {
    if (!this.rows.size) await this.list(); else if (this.slot - this.listed >= LIST_SLOTS || [...this.pools.keys()].some((k) => this.hidden(k))) void this.list();
    this.more = false; await this.look(near); if (this.more) await this.look(near); // (where the price of a market is, is only known after the first look at it)
  }

  private newest(slot: number): void { if (slot > this.slot) { this.moved = this.slot > 0; this.slot = slot; this.slotMs = this.now; } }

  /** -32603, "internal error": mostly a bad moment, so it is asked again. A request that got one and no answer within its time is split, and a later one with one of its markets takes the first -32603 as a refusal, until a look in which that market got none and a request with it was answered */ private readonly means = new Set<string>();
  /** accounts from one bank, with the time of that bank. `good`: what else has to be true of the answer; if there is no such one, the last is used */
  protected async get(keys: readonly PublicKey[], good: (a: Answer) => boolean = () => true, no = refused, only?: number): Promise<Answer> {
    const parse = (r: { context: { slot: number }; value: any[] }): Answer => {
      if (!Array.isArray(r?.value) || r.value.length !== keys.length + 1) throw new Error(`an answer about ${r?.value?.length ?? 0} of ${keys.length + 1} accounts`); const slot = slotOf(r as any); return { slot, unix: Buffer.from(r.value[0].data).readBigInt64LE(32), of: new Map(keys.map((k, i) => [k.toBase58(), r.value[i + 1] ? { data: Buffer.from(r.value[i + 1].data), owner: r.value[i + 1].owner } : null])) };
    };
    const a = await this.o.nodes.ask("getMultipleAccounts", (c) => c.getMultipleAccountsInfoAndContext([CLOCK, ...keys], { commitment: "confirmed", dataSlice: { offset: 0, length: 1_024 } }).then(parse), { ms: LOOK_MS, no, only, good: (x) => x.slot >= this.slot - BEHIND && good(x) }); this.newest(a.slot); return a;
  }
  /** when this worker's node showed the program that has the rule of a pool's last day; -Infinity: it has not, or showed another one since */ private shownMs = -Infinity; private askRuleMs = -Infinity; /** the program that was read whole last: the slot in which it was made live, and is it that one */ private build: { slot: bigint; is: boolean } | null = null;
  protected get ruled(): boolean { return this.now - this.shownMs < SHOWN_MS; }
  /** Until the node has shown that program these requests are not counted among those that the looks are paced by: nothing else may go another way because of them */
  private async learnRule(): Promise<void> {
    if (this.now < this.askRuleMs) return; const t = this.now; this.askRuleMs = Infinity; const is = await this.isNext().catch(() => null);
    if (is !== null) { if (is !== this.ruled) this.o.log(`the RiskController ${is ? "closes" : "does not close"} every seat from a day after a pool's end on`); this.shownMs = is ? this.now : -Infinity; } this.askRuleMs = this.ruled ? this.now + (is === null ? AGAIN_MS : RULE_MS) : t + ASK_MS;
  }
  /** Is the program that this worker's node shows the one with the rule? Asked for is its header, and the whole file only when it was made live in another slot than the one read last. null: no answer, in three tries (a node that counts seconds refuses what comes with a look) */
  private async isNext(): Promise<boolean | null> {
    const key = PublicKey.findProgramAddressSync([this.o.pins.riskController.toBuffer()], LOADER)[0], { nodes } = this.o, ask = async (length: number): Promise<Buffer | null> => { for (let i = 0; i < 3; i++) { if (i) await nodes.clock.sleep(1_300); if (this.ruled) nodes.asked++; nodes.calls.rule = (nodes.calls.rule ?? 0) + 1;
      const a = await Promise.race([Promise.resolve().then(() => nodes.list[0].getMultipleAccountsInfoAndContext([key], { commitment: "confirmed", dataSlice: { offset: 0, length } })).then((r) => r.value[0]?.data ?? null, () => null), nodes.clock.sleep(LOOK_MS).then(() => null)]); if (a && a.length >= HEADER) return a; } return null; };
    const head = await ask(HEADER); if (!head) return null; const slot = head.readBigUInt64LE(4);
    if (this.build?.slot !== slot) { const all = await ask(HEADER + NEXT_SIZE); if (!all || all.readBigUInt64LE(4) !== slot) return null; this.build = { slot, is: createHash("sha256").update(all.subarray(HEADER, HEADER + NEXT_SIZE)).digest("hex") === NEXT }; }
    return this.build.is;
  }
  /** markets without a position, as last read */ protected readonly empty = new Map<string, Mkt>();
  /** markets without a position that we know of, to be looked at too (outsider) */ protected idle(): string[] { return []; }
  /** markets in which somebody we know holds a position */
  live(): Set<string> { const out = new Set<string>(); for (const { p } of this.rows.values()) for (const l of p.legs) if (isOpen(l)) out.add(mkt(l)); return out; }
  /** Does what we know of a market not add up to what it counts? */
  hidden(market: string): boolean { return this.missing(market) !== "0/0"; }
  private sums(): void { for (const k of this.pools.keys()) if (!this.hidden(k)) this.whole.set(k, this.now); }
  /** by how much, on each side */ private missing(market: string): string { const m = this.pools.get(market)?.pool.m; if (!m) return "0/0"; let long = 0n, short = 0n; for (const { p } of this.rows.values()) for (const l of p.legs) if (mkt(l) === market) if (l.side === 1) long += l.rawBasis; else if (l.side === 2) short += l.rawBasis; return `${m.rawBasisLong - long}/${m.rawBasisShort - short}`; }

  /** Every market with positions, its price and its pool, and of its seats those that may be due. Free places in a request go to those who were not read for the longest time */
  private async look(is: Near): Promise<void> {
    const live = this.live(); for (const k of this.pools.keys()) if (!live.has(k)) this.pools.delete(k); await this.find([...live].filter((k) => (!this.places.has(k) || this.aged.has(k)) && this.slot - (this.sought.get(k) ?? -Infinity) >= BEHIND));
    const seats = new Map<string, Row[]>(); for (const r of this.rows.values()) for (const l of r.p.legs) if (isOpen(l)) { const k = mkt(l), x = this.places.get(k); if (x && x.lp?.toBase58() !== r.p.key) { const s = seats.get(k); if (s) s.push(r); else seats.set(k, [r]); } }
    const parts: { keys: PublicKey[]; own: { keys: PublicKey[]; market: string }[] }[] = [], put = (keys: PublicKey[], market: string, only?: boolean) => { let x = parts.find((q) => q.keys.length + keys.length < KEYS); if (!x) { if (only) return false; parts.push((x = { keys: [], own: [] })); } x.keys.push(...keys); if (market) x.own.push({ keys, market }); return true; };
    const head = (x: Place) => [x.market, x.relay, x.cfg, ...(x.source ? [x.source] : []), ...(x.lp ? [x.lp] : [])], pair = (r: Row) => [keyOf(r.p.key), r.p.owner], rest: Row[] = [], watch: [Place, (readonly [Row, number])[]][] = [], extra = new Map<string, PublicKey[]>(), /** whose turn it is: who was read longest ago; `both`: with his owner */ turn = (a: Row, b: Row, both: boolean) => { const own = (r: Row) => (both ? this.marks.get(r.p.key)?.slot ?? -1 : 0); return own(a) - own(b) || a.at - b.at; };
    for (const k of live) { const x = this.places.get(k); if (!x) continue; const mine = seats.get(k) ?? [], pool = this.pools.get(k)?.pool, how = mine.map((r) => [r, is(r, pool)] as const), by = (n: number) => how.filter(([, w]) => w === n).sort(([a], [b]) => turn(a, b, n === 2)).map((y, i) => ({ y, i }));
      // (those with their owner and those without take turns, so that neither keeps the other out)
      extra.set(k, how.filter(([, w]) => w === EXTRA).map(([r]) => keyOf(r.p.key))); watch.push([x, [...by(2), ...by(1)].sort((a, b) => a.i - b.i).map(({ y }) => y)]); rest.push(...how.filter(([, w]) => !w).map(([r]) => r)); }
    const most = this.most * (KEYS - 8), many = Math.floor(most / Math.max(1, watch.filter(([, l]) => l.length).length)), room = watch.reduce((n, [, l]) => l.reduce((k, [, w]) => k + w, n), 0) <= most ? Infinity : many;
    for (const [x, l] of watch) { let left = room; const boxes: PublicKey[][] = [[]]; for (const [r, w] of l) { if (left < w && left < room) break; left -= w; const keys = w === 2 ? pair(r) : [keyOf(r.p.key)]; if (boxes.at(-1)!.length + w > KEYS - 8) boxes.push(keys); else boxes.at(-1)!.push(...keys); } for (const key of extra.get(x.market.toBase58()) ?? []) if (boxes.at(-1)!.length + 1 > KEYS - 8) boxes.push([key]); else boxes.at(-1)!.push(key); for (const b of boxes) put([...head(x), ...b], x.market.toBase58()); }
    for (const k of this.idle()) put([this.places.get(k)!.market], k);
    for (const r of rest.sort((a, b) => turn(a, b, true))) if (!put(pair(r), "", true)) break;
    if (!parts.length) parts.push({ keys: [], own: [] }); // (nobody has a position: the clock alone, else time stands still here and the seats are never listed again)
    // (the node refuses what these ask for together: each half alone, so that one account that nobody may read hides no market but its own)
    const bad = new Set<string>(), inners = new Set<string>(), answered = new Set<string>(), halves = (l: { keys: PublicKey[]; market: string }[], keys: PublicKey[]): Promise<boolean> => {
      let saw = false; /* (whatever the last answer of the four seconds was) */ const markets = l.map((y) => y.market), no = (e: unknown) => { saw ||= inner(e); return refused(e) || (saw && markets.some((k) => this.means.has(k))); };
      return this.get(keys, (a) => markets.every((k) => this.adds(k, a) || this.noneAsked(k, a)), no).then((a) => { this.use(a, markets); for (const k of markets) answered.add(k); return true; }, async (e) => {
        if (saw) for (const k of markets) { this.means.add(k); inners.add(k); } const n = Math.ceil(l.length / 2); if ((refused(e) || saw) && l.length && (l.length > 1 || l[0].keys.length < keys.length)) return (await Promise.all((n < l.length ? [l.slice(0, n), l.slice(n)] : [l]).map((y) => halves(y, y.flatMap((z) => z.keys))))).some(Boolean); for (const y of l) bad.add(y.market); this.say("look", `LOOK failed: ${errText(e).slice(0, 160)}`); return false; });
    };
    if ((await Promise.all(parts.map(async (x, i) => { if (i) await this.o.nodes.clock.sleep(i * this.apart); return halves(x.own, x.keys); }))).some(Boolean)) this.lookMs = this.now; for (const k of answered) if (!inners.has(k)) this.means.delete(k); /* (a market can be in several requests of a look) */ this.stats.looks++; if (bad.size) this.stats.failed++;
    for (const k of new Set(parts.flatMap((x) => x.own.map((y) => y.market)))) { const slot = this.shown.get(k) ?? 0; if (!bad.has(k) && slot > (this.read.get(k)?.slot ?? 0)) this.read.set(k, { slot, ms: this.moved ? this.now : -Infinity }); }
    this.sums();
  }
  /** the market of our dex at an address; null = something else is there. After a close its key can put anything there, a market of another dex too, and anybody can send it lamports */
  private marketAt(key: string, raw: NonNullable<Acct>): Mkt | null {
    if (!raw.owner.equals(this.o.pins.percolator) || raw.data.length < 4 || raw.data.readUInt32LE(0) !== MAGIC.MARKET) return null;
    const m = readMarket(key, raw.data); return m.dex.equals(this.o.pins.dex) ? m : null;
  }
  /** is something at the address of this market that is no market of our dex? */
  private elsewhere(market: string, a: Answer): boolean { const raw = a.of.get(market); if (!raw) return false; try { return !this.marketAt(market, raw); } catch { return false; } }
  /** Does this trader hold a position in the market? By what the answer shows of him, if it is not older than what we know of him. That his account is gone is taken from it only when `goneSays` */
  private holds(market: string, key: string, r: Row, a: Answer, goneSays: boolean): boolean {
    const x = r.slot <= a.slot ? a.of.get(key) : undefined, p = x === undefined || (x === null && !goneSays) ? r.p : x && this.portfolio(key, x); return !!p && p.legs.some((l) => mkt(l) === market && isOpen(l));
  }
  /** does nobody we know hold a position in it? Where something else is at its address, who is gone holds nothing; where nothing is, a node that shows nothing at all could be the reason */
  private nobody(market: string, a: Answer): boolean { const there = !!a.of.get(market); return ![...this.rows].some(([k, r]) => this.holds(market, k, r, a, there)); }
  /** does the answer show the account of a trader who holds a position in it? (By what we knew of him where the answer is older than that) */
  private shownHolds(market: string, a: Answer): boolean { return [...this.rows].some(([k, r]) => !!a.of.get(k) && this.holds(market, k, r, a, false)); }
  /** is something else at the address, and does no trader whom this request asked for hold a position there? Then what stands against it is only that others were not asked for, and asking again for the same does not change that */
  private noneAsked(market: string, a: Answer): boolean { return this.elsewhere(market, a) && ![...this.rows].some(([k, r]) => a.of.has(k) && this.holds(market, k, r, a, true)); }
  /** An answer that shows no account where the market still counts its position is wrong. A market that is gone itself was closed, if nobody we know holds a position in it.
   * A lower market number than the record's is an earlier launch (the node is behind); a higher one has other accounts, which come with its record, if it has one */
  private adds(market: string, a: Answer): boolean {
    const raw = a.of.get(market); let m: Mkt | null; try { m = raw ? this.marketAt(market, raw) : null; } catch { return false; } if (!m) return this.nobody(market, a); const x = this.places.get(market)!, was = x.marketId ?? m.marketId; if (m.marketId < was) return false; if (!m.rawBasisLong && !m.rawBasisShort) return m.marketId === was || !this.shownHolds(market, a); if (m.marketId === was) for (const k of [x.relay, x.cfg, x.source, x.lp]) if (k && a.of.get(k.toBase58()) === null && (k !== x.cfg || isUserMarket(m))) return false; // (a market on a public feed can do without a pool)
    let gone = false, long = 0n, short = 0n; for (const [k, { p }] of this.rows) for (const l of p.legs) if (mkt(l) === market && isOpen(l)) if (a.of.get(k) === null) gone = true; else if (l.side === 1) long += l.rawBasis; else short += l.rawBasis; return !gone || (long >= m.rawBasisLong && short >= m.rawBasisShort);
  }
  private use(a: Answer, markets: readonly string[]): void {
    const wrong = new Set(markets.filter((k) => !this.adds(k, a))); for (const [k, x] of a.of) { const r = this.rows.get(k); if (!r || r.slot > a.slot) continue; if (x) this.row(k, x, a.slot, a.slot); else if (!r.p.legs.some((l) => wrong.has(mkt(l)) && !this.elsewhere(mkt(l), a))) { this.rows.delete(k); this.marks.delete(k); } } // (where something else is at a market's address, a gone trader is gone also while others were not asked for yet)
    for (const { p } of this.rows.values()) { const s = a.of.get(p.owner.toBase58()); if (s && s.owner.equals(this.o.pins.riskController) && s.data.length >= 136 && (this.marks.get(p.key)?.slot ?? -1) <= a.slot) this.marks.set(p.key, { state: s.data[6], since: s.data.readBigUInt64LE(128), worst: s.data.readBigUInt64LE(120), slot: a.slot }); }
    for (const k of markets) if ((this.pools.get(k)?.slot ?? -1) <= a.slot) try { if (this.market(k, a) && !wrong.has(k)) this.shown.set(k, a.slot); } catch (e) { this.say(`m:${k}`, `MARKET ${k}: ${errText(e).slice(0, 160)}`); }
  }
  private row(key: string, x: NonNullable<Acct>, slot: number, at = this.rows.get(key)?.at ?? -1): void { const p = this.portfolio(key, x); if (p) this.rows.set(key, { p, slot, at }); else this.rows.delete(key); }
  /** a portfolio of our dex in these bytes; null = none */
  private portfolio(key: string, x: NonNullable<Acct>): Pfl | null { try { if (!x.owner.equals(this.o.pins.percolator)) return null; const p = readPortfolio(key, x.data); return p.dex.equals(this.o.pins.dex) ? p : null; } catch { return null; } }
  /** gives back whether the market can be judged by what was shown: its price and its pool too, if somebody holds a position in it */
  private market(key: string, a: Answer): boolean {
    const { pins } = this.o, x = this.places.get(key)!, get = (k: PublicKey | null) => (k ? a.of.get(k.toBase58()) ?? null : null), raw = get(x.market), relay = get(x.relay), cfg = get(x.cfg); if (!raw) { this.empty.delete(key); return true; } const m = this.marketAt(key, raw);
    if (!m) { if (!this.nobody(key, a)) { this.say(`m:${key}`, `MARKET ${key}: what is at its address is not its market`); return false; } this.pools.delete(key); this.empty.delete(key); this.aged.delete(key); return true; }
    const held = m.rawBasisLong > 0n || m.rawBasisShort > 0n;
    if (x.marketId !== undefined && m.marketId !== x.marketId) { if (m.marketId < x.marketId || (!held && this.shownHolds(key, a))) return false; this.pools.delete(key); this.empty.delete(key); if (held) this.aged.add(key); else this.aged.delete(key); return !held; }
    this.aged.delete(key); // (it has its record's number: a higher one that was shown before was wrong)
    if (held) this.empty.delete(key); else this.empty.set(key, m); if (!a.of.has(x.cfg.toBase58())) return !held;
    let feed: Feed | null = null, halted: Feed | null = null, agreed: Pool["agreed"] = null, silent = false; if (relay && relay.owner.equals(pins.feedRelay)) { const r = parseRelayCfg(relay.data); if (!x.source) this.more = true; x.source = r.sourceAccount; const s = get(x.source), acct = s && { ...s, slot: a.slot, lamports: 0 }, push = r.sourceType === SOURCE_PUSH, f = !acct ? "its price account was not read" : push ? pushPrice(acct, a.slot, a.unix) : feedPrice(acct, a.unix);
      const its = m.oracleAuth.equals(x.authority); if (its && push && typeof f !== "string") agreed = { price: f.price, age: f.ageS }; silent = its && push && r.halt !== 1 && acct?.data.length === FEED_SIZE && !parseFeed(acct.data).paused && (typeof f === "string" || f.ageS > PUSH_LIFE);
      if (!its) this.say(`auth:${key}`, `MARKET ${key}: its relay is not its oracle`); else if (r.halt === 1 || typeof f === "string" || f.ageS > r.maxSourceAge || (!push && f.conf !== undefined && f.conf * 10_000n > f.price * r.maxConfBps)) { if (typeof f === "string") this.say(`feed:${key}`, `MARKET ${key}: ${f}`); else if (push && r.halt === 1 && f.ageS <= r.maxSourceAge) halted = { target: f.price, price: f.price, age: f.ageS }; } else { const room = push && held ? paceRoom(r, m.markPrice, { aggCount: f.aggCount! }, BigInt(a.slot)) : 0n; feed = { target: held ? f.price : f.limited ?? f.price, price: f.price, age: f.ageS, owed: r.fundCarry, still: push && held && (room + 1n) * PACE <= m.markPrice * PAID_SLOTS, /* (Core moves it by `maxMoveBps` at most in one go) */ room: room * 10_000n < m.markPrice * m.maxMoveBps ? room : (m.markPrice * m.maxMoveBps) / 10_000n }; } }
    const rc = cfg && cfg.owner.equals(pins.riskController) && cfg.data.length === RC_CFG_SIZE ? parseRiskCfg(cfg.data) : null, mine = rc && rc.marketId !== m.marketId ? null : cfg; // (a creator has one address for the config of every launch of this market, and that of an earlier launch can still be there)
    if (rc && mine) x.lp = rc.lpPortfolio; const own = get(x.lp); if (own && !this.rows.has(x.lp!.toBase58())) this.row(x.lp!.toBase58(), own, a.slot); /* (its config names it: no list has to show it) */ const lp = x.lp ? this.rows.get(x.lp.toBase58())?.p ?? null : null, ready = !!mine && !!lp && x.source !== null;
    const seats: Seat[] = []; for (const { p } of this.rows.values()) if (p.key !== lp?.key && p.legs.some((l) => mkt(l) === key && isOpen(l))) { const s = this.marks.get(p.key); seats.push({ p, state: s?.state ?? 0, since: s?.since ?? 0n }); }
    const past = lastFor(mine?.data, a.unix); if (past !== undefined && (held || m.rewardAccrued >= LAST_FEES)) void this.learnRule(); const last = past !== undefined && this.ruled;
    const keys = { program: pins.riskController, cfg: x.cfg, percolator: pins.percolator, dex: pins.dex, market: x.market, lpPortfolio: x.lp ?? x.market, rcPda: x.pda };
    if (x.source) this.pools.set(key, { slot: a.slot, pool: { keys, name: key.slice(0, 6), relay: x.relay, source: x.source, authority: x.authority, feedRelay: pins.feedRelay, m, feed, halted, agreed, silent, cfg: mine?.data ?? Buffer.alloc(0), lp: ready ? lp : null, seats, ...(last ? { last, lastFor: past } : {}) } }); return !held || ready || (!isUserMarket(m) && !mine && !!x.source);
  }
  /** the launcher's record of a market says where the rest is */
  private async find(markets: readonly string[]): Promise<void> {
    if (markets.length) await Promise.all((markets.length < 3 ? markets : [undefined]).map((m) => this.learn(m)));
    for (const k of markets) if (this.places.has(k) && !this.aged.has(k)) this.sought.delete(k); else { this.sought.set(k, this.slot); this.say(`find:${k}`, `MARKET ${k} has positions and no record of our launcher`); }
  }
  /** the records in a list that are ours. (One whose config is not shown is left out, and with it nothing but its own market) */
  protected async ours(rows: readonly { key: string; data: Buffer }[]): Promise<Rec[]> {
    const all = rows.flatMap((r) => { try { return [{ ...parseMarketRecord(r.data), key: new PublicKey(r.key) }]; } catch { return []; } }), what = new Map(all.map((r) => [r.cfg.toBase58(), r.cfg])); for (const k of what.keys()) if (this.cfgs.has(k) || this.others.has(k)) what.delete(k);
    await Promise.all([...what].slice(0, 5).map(async ([k, key]) => { const a = (await this.get([key]).catch(() => null))?.of.get(k); if (!a) return void this.say(`cfg:${k}`, `the config ${k} of our launcher was not shown`); let is = false; try { is = a.owner.equals(this.o.pins.launcher) && parseLauncherCfg(a.data).dex.equals(this.o.pins.dex); } catch { /* not a config */ } if (is) { this.cfgs.set(k, key); this.o.log(`a new config of our launcher: ${k}`); } else this.others.add(k); }));
    return all.filter((r) => this.cfgs.has(r.cfg.toBase58()));
  }
  /** update `places` from our launcher records, always keeping the newest record per market address (`marketId`, then `launchSlot`) */
  protected take(l: readonly Rec[]): Map<string, Rec> {
    const { pins } = this.o, best = new Map<string, Rec>();
    for (const x of l) { const k = x.market.toBase58(), prev = best.get(k); if (!prev || newerRec(x, prev)) best.set(k, x); }
    for (const [k, x] of best) {
      const had = this.places.get(k);
      if (had && !newerRec(x, had)) continue;
      const cfg = deriveRiskCfg(pins.riskController, x.market, x.creator)[0];
      this.places.set(k, { market: x.market, relay: x.adapterCfg, authority: deriveRelayPda(pins.feedRelay, x.adapterCfg)[0], cfg, pda: deriveRcPda(pins.riskController, cfg)[0], source: null, lp: null, marketId: x.marketId, launchSlot: x.launchSlot });
      if (had) { this.pools.delete(k); this.empty.delete(k); }
      this.aged.delete(k);
    }
    return best;
  }
  /** all records, or that of one market. Gives back how many are ours */
  protected async learn(market?: string): Promise<number> {
    const { pins } = this.o; try {
      const l = await this.ours((await this.many(pins.launcher, [{ dataSize: MARKET_RECORD_SIZE }, ...(market ? [{ memcmp: { offset: 40, bytes: market } }] : [])])).rows);
      this.take(l); return l.length;
    } catch (e) { this.say("find", `FIND failed: ${errText(e).slice(0, 160)}`); return 0; }
  }
  /** `only`: that node alone is asked, for LOOK_MS at most (after an error no more, after a silence again); its list may be behind */ protected many(program: PublicKey, filters: object[], dataSlice?: { offset: number; length: number }, only?: number): Promise<{ slot: number; rows: { key: string; owner: PublicKey; data: Buffer }[] }> {
    return this.o.nodes.ask("getProgramAccounts", async (c) => { const r: any = await (c as any).getProgramAccounts(program, { commitment: "confirmed", filters, withContext: true, ...(dataSlice ? { dataSlice } : {}) }); if (!Array.isArray(r?.value) || typeof r.context?.slot !== "number") throw new Error("a list that can not be right"); return { slot: r.context.slot, rows: r.value.map((x: any) => ({ key: x.pubkey.toBase58(), owner: x.account.owner, data: Buffer.from(x.account.data) })) }; }, only === undefined ? { ms: LIST_MS, good: (x) => x.slot >= this.slot - BEHIND - 10 } : { ms: LOOK_MS, only, no: () => true });
  }
  /** All portfolios of the dex, only as far as their first place (a seat has no other). Whoever has a position and is not in the list stays until his own account says that he is gone */
  private async list(): Promise<void> {
    if (this.listing) return; this.listing = true; const { pins } = this.o; try {
      const { slot: said, rows } = await this.many(pins.percolator, portfolioDexFilters(pins.dex), { offset: 0, length: PORTFOLIO_HEADER_SIZE + LEG_SIZE }), slot = Math.min(said, this.slot); this.listed = slot; // (a list has no clock: it counts as no newer than the newest look, and before the first look as from before)
      this.stats.lists++; if (rows.length) this.listMs = this.now;
      for (const r of rows) { const had = this.rows.get(r.key); if (!had || had.slot <= slot) this.row(r.key, { owner: r.owner, data: Buffer.concat([r.data.subarray(0, PORTFOLIO_HEADER_SIZE + LEG_SIZE), Buffer.alloc(PORTFOLIO_SIZE)], PORTFOLIO_SIZE) }, slot); }
      for (const [k, r] of this.rows) if (r.slot < slot && !r.p.legs.some(isOpen)) { this.rows.delete(k); this.marks.delete(k); }
      this.sums();
    } catch (e) { this.say("list", `LIST failed: ${errText(e).slice(0, 160)}`); } finally { this.listing = false; }
  }
}
