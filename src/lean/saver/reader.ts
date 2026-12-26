/**
 * saver/reader.ts — what the chain says about every market in which somebody holds a position: the market, its price, its pool and its seats. Used by the saver and, with nodes of its own, by the outsider.
 *
 * An answer has to add up: the positions we know of a market are as many as it counts itself, and an account that is gone while the market still counts its position is a wrong answer. Then another node is asked,
 * and all seats are listed again. No account ever goes back to older bytes.
 */
import { PublicKey } from "@solana/web3.js";
import { CLOCK } from "../rewrite/answers.js";
import { errText, isOpen, keyOf, mkt, portfolioDexFilters, readMarket, readPortfolio, type Mkt, type Pfl } from "../rewrite/core.js";
import { feedPrice, pushPrice } from "../rewrite/answers.js";
import { LEG_SIZE, PORTFOLIO_HEADER_SIZE, PORTFOLIO_SIZE } from "../rewrite/vendor/core2/index.js";
import { SOURCE_PUSH, deriveRelayPda, parseRelayCfg } from "../rewrite/vendor/companions/feedrelay.js";
import { MARKET_RECORD_SIZE, parseMarketRecord } from "../rewrite/vendor/companions/launcher.js";
import { RC_CFG_SIZE, deriveRcPda, deriveRiskCfg, parseRiskCfg } from "../rewrite/vendor/companions/risk.js";
import type { Nodes } from "./nodes.js";
import type { Feed, Pool, Seat } from "./work.js";

/** an answer is waited for so long */ export const LOOK_MS = 4_000; const LIST_MS = 15_000;
/** all seats are listed again after this, and as soon as something does not add up */ const LIST_SLOTS = 60;
/** an answer so many slots behind the newest one is only used when there is no other */ const BEHIND = 12;
const KEYS = 100, /** no cluster is faster */ FAST_MS = 180, AGREE_MS = 60_000, /** the middle node may be so many slots behind */ AHEAD = 40;

export interface Pins { percolator: PublicKey; dex: PublicKey; launcher: PublicKey; launcherCfgs: PublicKey[]; feedRelay: PublicKey; riskController: PublicKey }
type Acct = { data: Buffer; owner: PublicKey } | null;
interface Answer { slot: number; unix: bigint; of: Map<string, Acct> }
interface Row { p: Pfl; slot: number }
type Near = (r: Row, pool: Pool | undefined) => 0 | 1 | 2;
/** where the accounts of a market are; they never change */
interface Place { market: PublicKey; relay: PublicKey; authority: PublicKey; cfg: PublicKey; pda: PublicKey; source: PublicKey | null; lp: PublicKey | null }

export class Reader {
  /** every portfolio of the dex */ readonly rows = new Map<string, Row>(); /** the seats that were read: 1 = its owner wants to close, 2 = the pool does, and since when */ readonly marks = new Map<string, { state: number; since: bigint; worst: bigint; slot: number }>();
  readonly places = new Map<string, Place>(); readonly pools = new Map<string, { pool: Pool; slot: number }>();
  /** newest slot of an answer */ slot = 0; private ref: { slot: number; ms: number; next: number } | null = null; /** no slot is shorter, in ms */ private pace = FAST_MS; private listed = -Infinity; private listing = false; /** when all of a look was answered last */ lookMs = 0;
  readonly stats = { looks: 0, failed: 0, lists: 0 }; private readonly said = new Map<string, number>();
  /** requests of one look for seats that have to be watched; in turns when they are more */ protected most = 4;
  constructor(readonly o: { nodes: Nodes; pins: Pins; log: (l: string) => void }) {}
  protected get now(): number { return this.o.nodes.clock.now(); }
  protected say(key: string, l: string): void { if (this.now - (this.said.get(key) ?? -Infinity) < 60_000) return; if (this.said.size > 1_000) this.said.clear(); this.said.set(key, this.now); this.o.log(l); }

  /** the last look showed a market whose price it did not ask for */ private more = false;
  /** one look at everything. `near`: is this seat to be read every time, and (2) with who asked to close it? The others are read in turns, in the free places of the requests */
  async see(near: Near): Promise<void> {
    await this.sure();
    if (!this.rows.size) await this.list(); else if (this.slot - this.listed >= LIST_SLOTS || [...this.pools.keys()].some((k) => this.hidden(k))) void this.list();
    this.more = false; await this.look(near); if (this.more) await this.look(near); // (where the price of a market is, is only known after the first look at it)
  }

  /** (no answer is believed before this) */ protected async sure(): Promise<void> { if (!this.ref || this.now > this.ref.next) await this.agree(); }
  /** Which slot is it? The middle one of what the nodes say: one that is wrong is not believed. More than half of them have to answer; when that never happens, those that do. The second time gives the speed of the chain */
  private async agree(): Promise<void> {
    const { nodes } = this.o, { clock, list } = nodes, had = this.ref; for (let i = 0; ; i++) {
      const all = (await Promise.all(list.map((c) => Promise.race([Promise.resolve().then(() => c.getSlot("confirmed")).catch(() => null), clock.sleep(2_000).then(() => null)])))).filter((x): x is number => typeof x === "number").sort((a, b) => a - b); nodes.asked += list.length;
      if (all.length * 2 > list.length || (all.length && i >= 5)) { const slot = all[(all.length - 1) >> 1], ms = this.now; if (had && slot > had.slot + 20) this.pace = Math.max(FAST_MS, (0.9 * (ms - had.ms)) / (slot + AHEAD - had.slot)); // (this time the middle one may be behind, and was not before)
         this.ref = { slot, ms, next: ms + (had ? AGREE_MS : AGREE_MS / 6) }; if (this.slot > slot + 60) this.forget(slot); return; }
      if (had) { had.next = this.now + 5_000; return; } await clock.sleep(300);
    }
  }
  /** the newest slot never was: what we hold is taken as from before */
  private forget(slot: number): void { this.slot = slot; this.listed = -Infinity; for (const m of [this.rows, this.marks, this.pools]) for (const x of m.values()) x.slot = 0; this.back(slot); }
  /** (for who has slots of his own) */ protected back(_slot: number): void { /* nothing here */ }
  private possible(slot: number): boolean { return typeof slot === "number" && !!this.ref && slot <= this.ref.slot + AHEAD + (this.now - this.ref.ms) / this.pace; }
  private newest(slot: number): void { if (slot > this.slot) this.slot = slot; }

  /** accounts from one bank, with the time of that bank. `good`: what else has to be true of the answer; if no node gives such a one, the last is used */
  protected async read(keys: readonly PublicKey[], good: (a: Answer) => boolean = () => true): Promise<Answer> {
    const parse = (r: { context: { slot: number }; value: any[] }): Answer => {
      if (!Array.isArray(r?.value) || r.value.length !== keys.length + 1) throw new Error(`an answer about ${r?.value?.length ?? 0} of ${keys.length + 1} accounts`); const clock = r.value[0]; if (!clock || clock.data.length < 40) throw new Error("an answer without the clock");
      const slot = Math.min(r.context.slot, Number(Buffer.from(clock.data).readBigUInt64LE(0))); if (!this.possible(slot)) throw new Error(`an answer for slot ${slot}, it is about ${this.slot}`); return { slot, unix: Buffer.from(clock.data).readBigInt64LE(32), of: new Map(keys.map((k, i) => [k.toBase58(), r.value[i + 1] ? { data: Buffer.from(r.value[i + 1].data), owner: r.value[i + 1].owner } : null])) };
    };
    const a = await this.o.nodes.ask("getMultipleAccounts", (c) => c.getMultipleAccountsInfoAndContext([CLOCK, ...keys], { commitment: "confirmed", dataSlice: { offset: 0, length: 1_024 } }).then(parse), { ms: LOOK_MS, good: (x) => x.slot >= this.slot - BEHIND && good(x) }); this.newest(a.slot); return a;
  }
  /** markets in which somebody we know holds a position */
  live(): Set<string> { const out = new Set<string>(); for (const { p } of this.rows.values()) for (const l of p.legs) if (isOpen(l)) out.add(mkt(l)); return out; }
  /** Does what we know of a market not add up to what it counts? */
  hidden(market: string, m: Mkt | undefined = this.pools.get(market)?.pool.m): boolean { if (!m) return false; let long = 0n, short = 0n; for (const { p } of this.rows.values()) for (const l of p.legs) if (mkt(l) === market) if (l.side === 1) long += l.rawBasis; else if (l.side === 2) short += l.rawBasis; return long !== m.rawBasisLong || short !== m.rawBasisShort; }

  /** Every market with positions, its price and its pool, and of its seats those that may be due. Free places in a request go to those who were not read for the longest time */
  private async look(is: Near): Promise<void> {
    const live = this.live(); for (const k of this.pools.keys()) if (!live.has(k)) this.pools.delete(k); await this.find([...live].filter((k) => !this.places.has(k)));
    const seats = new Map<string, Row[]>(); for (const r of this.rows.values()) for (const l of r.p.legs) if (isOpen(l)) { const k = mkt(l), x = this.places.get(k); if (x && x.lp?.toBase58() !== r.p.key) { const s = seats.get(k); if (s) s.push(r); else seats.set(k, [r]); } }
    const parts: { keys: PublicKey[]; markets: string[] }[] = [], put = (keys: PublicKey[], market: string, only?: boolean) => { let x = parts.find((q) => q.keys.length + keys.length < KEYS); if (!x) { if (only) return false; parts.push((x = { keys: [], markets: [] })); } x.keys.push(...keys); if (market) x.markets.push(market); return true; };
    const head = (x: Place) => [x.market, x.relay, x.cfg, ...(x.source ? [x.source] : []), ...(x.lp ? [x.lp] : [])], pair = (r: Row) => [keyOf(r.p.key), r.p.owner], rest: Row[] = [], watch: [Place, Row[], number][] = [];
    for (const k of live) { const x = this.places.get(k); if (!x) continue; const mine = seats.get(k) ?? [], pool = this.pools.get(k)?.pool, how = new Map(mine.map((r) => [r, is(r, pool)])), near = mine.filter((r) => how.get(r)); watch.push([x, near, near.some((r) => how.get(r) === 2) ? 2 : 1]); const had = new Set(near); rest.push(...mine.filter((r) => !had.has(r))); }
    const most = this.most * (KEYS - 8), many = Math.floor(most / Math.max(1, watch.filter(([, l]) => l.length).length)), room = watch.reduce((n, [, l, w]) => n + w * l.length, 0) <= most ? Infinity : many;
    for (const [x, l, w] of watch) { l.sort((a, b) => a.slot - b.slot); const mine = l.slice(0, Math.max(1, Math.floor(room / w))), size = Math.floor((KEYS - 8) / w); for (let i = 0; i === 0 || i < mine.length; i += size) put([...head(x), ...mine.slice(i, i + size).flatMap((r) => (w === 2 ? pair(r) : [keyOf(r.p.key)]))], x.market.toBase58()); }
    for (const r of rest.sort((a, b) => a.slot - b.slot)) if (!put(pair(r), "", true)) break;
    const got = await Promise.all(parts.map((x) => this.read(x.keys, (a) => x.markets.every((k) => a.of.get(k) && this.adds(k, a))).then((a) => { this.use(a, x.markets); return true; }, (e) => { this.say("look", `LOOK failed: ${errText(e).slice(0, 160)}`); this.ref!.next = Math.min(this.ref!.next, this.ref!.ms + 5_000); return false; })));
    this.stats.looks++; if (got.every(Boolean)) this.lookMs = this.now; else this.stats.failed++;
  }
  /** An answer that shows no account where the market still counts its position is wrong */
  private adds(market: string, a: Answer): boolean {
    let m: Mkt; try { m = readMarket(market, a.of.get(market)!.data); } catch { return false; } if (!m.rawBasisLong && !m.rawBasisShort) return true; const x = this.places.get(market)!; for (const k of [x.relay, x.cfg, x.source, x.lp]) if (k && !a.of.get(k.toBase58())) return false;
    let gone = false, long = 0n, short = 0n; for (const [k, { p }] of this.rows) for (const l of p.legs) if (mkt(l) === market && isOpen(l)) if (a.of.get(k) === null) gone = true; else if (l.side === 1) long += l.rawBasis; else short += l.rawBasis; return !gone || (long >= m.rawBasisLong && short >= m.rawBasisShort);
  }
  private use(a: Answer, markets: readonly string[]): void {
    const wrong = new Set(markets.filter((k) => !this.adds(k, a))); for (const [k, x] of a.of) { const r = this.rows.get(k); if (!r || r.slot > a.slot) continue; if (x) this.row(k, x, a.slot); else if (!r.p.legs.some((l) => wrong.has(mkt(l)))) { this.rows.delete(k); this.marks.delete(k); } }
    for (const { p } of this.rows.values()) { const s = a.of.get(p.owner.toBase58()); if (s && s.owner.equals(this.o.pins.riskController) && s.data.length >= 136 && (this.marks.get(p.key)?.slot ?? -1) <= a.slot) this.marks.set(p.key, { state: s.data[6], since: s.data.readBigUInt64LE(128), worst: s.data.readBigUInt64LE(120), slot: a.slot }); }
    for (const k of markets) if ((this.pools.get(k)?.slot ?? -1) <= a.slot) try { this.market(k, a); } catch (e) { this.say(`m:${k}`, `MARKET ${k}: ${errText(e).slice(0, 160)}`); }
  }
  private row(key: string, x: NonNullable<Acct>, slot: number): void { try { if (!x.owner.equals(this.o.pins.percolator)) throw new Error(); const p = readPortfolio(key, x.data); if (!p.dex.equals(this.o.pins.dex)) throw new Error(); this.rows.set(key, { p, slot }); } catch { this.rows.delete(key); } }
  private market(key: string, a: Answer): void {
    const { pins } = this.o, x = this.places.get(key)!, get = (k: PublicKey | null) => (k ? a.of.get(k.toBase58()) ?? null : null), raw = get(x.market), relay = get(x.relay), cfg = get(x.cfg); if (!raw || !raw.owner.equals(pins.percolator)) return; const m = readMarket(key, raw.data);
    let feed: Feed | null = null; if (relay && relay.owner.equals(pins.feedRelay)) { const r = parseRelayCfg(relay.data); if (!x.source) this.more = true; x.source = r.sourceAccount; const s = get(x.source), acct = s && { ...s, slot: a.slot, lamports: 0 }, push = r.sourceType === SOURCE_PUSH, f = !acct ? "its price account was not read" : push ? pushPrice(acct, a.slot, a.unix) : feedPrice(acct, a.unix);
      if (!m.oracleAuth.equals(x.authority)) this.say(`auth:${key}`, `MARKET ${key}: its relay is not its oracle`); else if (r.halt === 1 || typeof f === "string" || f.ageS > r.maxSourceAge || (!push && f.conf !== undefined && f.conf * 10_000n > f.price * r.maxConfBps)) { if (typeof f === "string") this.say(`feed:${key}`, `MARKET ${key}: ${f}`); } else feed = { target: f.limited ?? f.price, price: f.price, age: f.ageS }; }
    if (cfg && cfg.owner.equals(pins.riskController) && cfg.data.length === RC_CFG_SIZE) x.lp = parseRiskCfg(cfg.data).lpPortfolio; const lp = x.lp ? this.rows.get(x.lp.toBase58())?.p ?? null : null, ready = !!cfg && !!lp && x.source !== null;
    const seats: Seat[] = []; for (const { p } of this.rows.values()) if (p.key !== lp?.key && p.legs.some((l) => mkt(l) === key && isOpen(l))) { const s = this.marks.get(p.key); seats.push({ p, state: s?.state ?? 0, since: s?.since ?? 0n }); }
    const keys = { program: pins.riskController, cfg: x.cfg, percolator: pins.percolator, dex: pins.dex, market: x.market, lpPortfolio: x.lp ?? x.market, rcPda: x.pda };
    if (x.source) this.pools.set(key, { slot: a.slot, pool: { keys, name: key.slice(0, 6), relay: x.relay, source: x.source, authority: x.authority, feedRelay: pins.feedRelay, m, feed, cfg: cfg?.data ?? Buffer.alloc(0), lp: ready ? lp : null, seats } });
  }
  /** the launcher's record of a market says where the rest is */
  private async find(markets: readonly string[]): Promise<void> {
    if (!markets.length) return; const { pins } = this.o, one = markets.length < 3, filters = (m?: string) => [{ dataSize: MARKET_RECORD_SIZE }, ...(m ? [{ memcmp: { offset: 40, bytes: m } }] : [])];
    await Promise.all((one ? markets : [undefined]).map((m) => this.many(pins.launcher, filters(m)).then(({ rows }) => { for (const r of rows) try { const x = parseMarketRecord(r.data); if (markets.includes(x.market.toBase58())) this.places.set(x.market.toBase58(), { market: x.market, relay: x.adapterCfg, authority: deriveRelayPda(pins.feedRelay, x.adapterCfg)[0], ...((cfg) => ({ cfg, pda: deriveRcPda(pins.riskController, cfg)[0] }))(deriveRiskCfg(pins.riskController, x.market, x.creator)[0]), source: null, lp: null }); } catch { /* not a record */ } }, (e) => this.say("find", `FIND failed: ${errText(e).slice(0, 160)}`))));
    for (const k of markets) if (!this.places.has(k)) this.say(`find:${k}`, `MARKET ${k} has positions and no record of the launcher`);
  }
  protected many(program: PublicKey, filters: object[], dataSlice?: { offset: number; length: number }): Promise<{ slot: number; rows: { key: string; owner: PublicKey; data: Buffer }[] }> {
    return this.o.nodes.ask("getProgramAccounts", async (c) => { const r: any = await (c as any).getProgramAccounts(program, { commitment: "confirmed", filters, withContext: true, ...(dataSlice ? { dataSlice } : {}) }); if (!Array.isArray(r?.value) || !this.possible(r.context.slot)) throw new Error("a list that can not be right"); return { slot: r.context.slot, rows: r.value.map((x: any) => ({ key: x.pubkey.toBase58(), owner: x.account.owner, data: Buffer.from(x.account.data) })) }; }, { ms: LIST_MS, good: (x) => x.slot >= this.slot - BEHIND - 10 });
  }
  /** All portfolios of the dex, only as far as their first place (a seat has no other). Whoever has a position and is not in the list stays until his own account says that he is gone */
  private async list(): Promise<void> {
    if (this.listing) return; this.listing = true; const { pins } = this.o; try {
      const { slot: said, rows } = await this.many(pins.percolator, portfolioDexFilters(pins.dex), { offset: 0, length: PORTFOLIO_HEADER_SIZE + LEG_SIZE }), found = new Set<string>(), slot = Math.min(said, this.slot || this.ref!.slot); this.listed = slot; // (a list has no clock: it counts as no newer than the newest look)
      this.stats.lists++;
      for (const r of rows) { found.add(r.key); const had = this.rows.get(r.key); if (!had || had.slot <= slot) this.row(r.key, { owner: r.owner, data: Buffer.concat([r.data.subarray(0, PORTFOLIO_HEADER_SIZE + LEG_SIZE), Buffer.alloc(PORTFOLIO_SIZE)], PORTFOLIO_SIZE) }, slot); }
      for (const [k, r] of this.rows) if (!found.has(k) && r.slot < slot && !r.p.legs.some(isOpen)) { this.rows.delete(k); this.marks.delete(k); }
    } catch (e) { this.say("list", `LIST failed: ${errText(e).slice(0, 160)}`); } finally { this.listing = false; }
  }
}
