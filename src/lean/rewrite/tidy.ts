/**
 * rewrite/tidy.ts — what is not urgent for the positions of a round, only as far as the request budget goes: refreshes of losers whose loss somebody else's gain waits for (Op 10), dead positions (Op 13), markets that can be
 * resolved (Op 16) and claims on them (Op 17). A market is resolved only when its pool covers every gain: the payout share is fixed then for good. Whoever has urgent work is left alone here.
 * What it remembers (what was sent, pauses after a refusal) is kept apart by class of market and kind of work: a refresh that fails because of a user's market pauses only such refreshes.
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { STATUS, claimResolved, clearDeadLeg, marketsOf, refreshPortfolio, resolveMarket, unsettledPnl, math as M, type Leg } from "./vendor/core2/index.js";
import type { Batcher, Item } from "./batch.js";
import type { Bucket, MarketBudgets } from "./budget.js";
import type { Chain } from "./chain.js";
import { errText, isOpen, keyOf, mkt, type Pfl } from "./core.js";
import { stamp } from "./flights.js";
import type { Round } from "./liquidator.js";
import { deadLegs, type Check } from "./plan.js";
import type { Pins } from "./registry.js";

const REFRESH_MIN = 250_000n, REFRESH_MS = 60_000, REFRESH_MAX = 24, WIPED_MAX = 24, /** longest pause after refusals of work on our own markets */ PAUSE_MS = 60_000;
/** a loss below this on our markets does not make the work ours, if he has positions on users' markets too */
const DOLLAR = 1_000_000n;
const usd = (x: bigint) => `$${(Number(x) / 1e6).toFixed(2)}`, short = (k: string) => `${k.slice(0, 6)}…`, up = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0);
export const nameOf = (r: Pick<Round, "served">, k: string): string => r.served.get(k)?.name ?? short(k);
type Kind = "refresh" | "cleanup";
const id = (k: string, kind: Kind, own: boolean): string => `${k}:${kind}:${own ? 0 : 1}`, laneKey = (k: string, own: boolean): string => `${k}:${own ? 0 : 1}`;
/** adds one piece of work on a portfolio */
type Add = (list: Item[], c: Check, kind: Kind, own: boolean, ixs: TransactionInstruction[], text: string) => void;
/** may this kind of work be done on this portfolio now? */
type Idle = (c: Check, kind: Kind, own: boolean) => boolean;
export interface TidyOptions { pins: Pins; chain: Chain; batch: Batcher; budgets: MarketBudgets; now: () => number; once: (key: string, line: string, everyMs?: number) => void; /** by class of market: what a person has to look at */ alarms: (own: boolean) => Map<string, string>; /** the markets of one class: the manifest's, or all others */ on: (own: boolean) => (k: string) => boolean }

export class Tidy {
  readonly stats = { refreshes: 0, cleared: 0, resolved: 0, claimed: 0 };
  /** by laneKey: when he was last refreshed for somebody else's gain */ private readonly refreshed = new Map<string, number>();
  /** portfolio -> what was sent for it and shows no effect yet (by `id`), with what it looked like then */ private readonly sent = new Map<string, Map<string, string>>();
  constructor(private readonly o: TidyOptions) {}
  private on(own: boolean): (k: string) => boolean { return this.o.on(own); }
  private once(key: string, line: string, everyMs?: number): void { this.o.once(key, line, everyMs); }
  /** is something on its way for him that is not urgent? */
  flies(k: string): boolean { return this.sent.has(k); }
  private pays(r: Round, ms: Iterable<string>): boolean { for (const k of ms) { const v = r.served.get(k); if (v && (v.official || this.o.budgets.try(k))) return true; } return false; }
  private refresh(p: Pfl): TransactionInstruction { return refreshPortfolio(this.o.pins.percolator, { dex: this.o.pins.dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((m) => m.market) }); }
  private item(c: Check, kind: Kind, own: boolean, ixs: TransactionInstruction[], text: string): Item { return { key: id(c.p.key, kind, own), who: c.p.key, ixs, group: kind, own, text, ...(kind === "refresh" ? { many: REFRESH_MAX } : {}), ...(own ? { maxPauseMs: PAUSE_MS } : {}) }; }
  /** what was sent and now shows its effect */
  watch(r: Round): void {
    for (const [k, of] of this.sent) { const row = r.book.rows.get(k), now = row && stamp(row.p); for (const [x, was] of of) if (now !== was) { of.delete(x); this.o.batch.landed(x); } else if (this.o.batch.ready(x, r.slot)) of.delete(x); if (!of.size) this.sent.delete(k); }
    const t = this.o.now(); for (const [k, at] of this.refreshed) if (t - at > 10 * REFRESH_MS) this.refreshed.delete(k);
  }
  async send(r: Round, list: readonly Item[], most: number, own: boolean, purse?: Bucket): Promise<void> {
    if (!list.length || most <= 0) return; const { batch } = this.o, had = list.map((i) => batch.refusals(i.key)); await batch.send(list, r.slot, most, purse);
    list.forEach((i, n) => { if (batch.refusals(i.key) > had[n]) r.book.again(own); if (batch.sentAt(i.key) === null) return; const row = i.who === undefined ? undefined : r.book.rows.get(i.who); if (row) { const of = this.sent.get(i.who!) ?? new Map<string, string>(); of.set(i.key, stamp(row.p)); this.sent.set(i.who!, of); } });
  }

  /** what is not urgent, only as far as the budget goes. For whom it is decides who pays and whether it is done now, not who else the portfolio trades with: for our own markets, or for those of users */
  plan(r: Round, own: boolean, all: ReadonlyMap<string, Check>, /** they have urgent work, or something on its way */ taken: ReadonlySet<string>): Item[] {
    const list: Item[] = [], busy = new Set(taken), t = this.o.now(), can = (k: string, kind: Kind, o: boolean) => !this.flies(k) && this.o.batch.ready(id(k, kind, o), r.slot), room = (need: "cleanup" | "refresh") => (own ? this.o.chain.room(need) : this.o.chain.room(need, `${need} for users`, this.o.chain.bucket)), official = this.on(true), rows = [...all.values()], clean = room("cleanup");
    const idle: Idle = (c, kind, o) => o === own && !busy.has(c.p.key) && can(c.p.key, kind, o) && c.state !== "unknown" && c.state !== "broke" && c.after !== null, item: Add = (l, c, kind, o, ixs, text) => { busy.add(c.p.key); l.push(this.item(c, kind, o, ixs, text)); }, pays = (ms: Iterable<string>) => this.pays(r, ms), names = (k: string) => nameOf(r, k);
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
      const m = r.markets.get(k); if (!m || m.status !== STATUS.WINDDOWN || m.activeLegs !== 0n || m.oiLong || m.oiShort || m.rawBasisLong || m.rawBasisShort) { this.o.alarms(v.official).delete(`resolve:${k}`); continue; }
      if (m.realizedPool < m.totalPosPnl) { this.o.alarms(v.official).set(`resolve:${k}`, `${v.name} can be resolved, but its pool pays only ${usd(m.realizedPool)} of ${usd(m.totalPosPnl)} gains: a person decides`); continue; }
      if (this.o.batch.ready(`m:${k}`, r.slot) && pays([k])) { list.push({ key: `m:${k}`, own: v.official, ixs: [resolveMarket(pins.percolator, { market: v.market })], group: "cleanup", text: `RESOLVE ${v.name}` }); this.stats.resolved++; }
    }
  }

  private queued(list: readonly Item[], key: string): boolean { return list.some((i) => i.who === key); }
}
