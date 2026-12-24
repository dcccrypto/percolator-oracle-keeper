/**
 * rewrite/liquidator.ts — who is refreshed, taken over, closed and cleared, in which order (design: docs/lean-keeper-rewrite.md). The arithmetic is the program's own (plan.ts on vendor/core2);
 * every plan is made on portfolios read in this round, and the program judges it again when it lands.
 *
 *   takeover (Op 15)   a position below its maintenance margin goes to one of our takeover portfolios at the mark, for a fee. Nobody who can still pay is closed.
 *   liquidate (Op 12)  only a portfolio that owes more than it has free
 *   losers first       before either, if refreshing others pays the trader a gain that saves him, that is done, and he is judged again. It has SAVE_SLOTS to land, then he is not waited for
 *   refresh (Op 10)    losers whose loss somebody else is waiting for, the largest first, once a minute at most, when the request budget allows it
 *   clear (Op 13), resolve (Op 16), claim (Op 17)   what is left on markets that wind down. A market is resolved only when its pool covers every gain: the payout share is fixed then for good
 * The keeper never starts the wind-down of a market it serves. Of a market it does not serve it does, when that market's old price blocks the closing of a broke portfolio that also trades here.
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { MAX_LEGS, STATUS, claimResolved, clearDeadLeg, liquidatePortfolio, marketsOf, refreshPortfolio, resolveMarket, simulateLiquidate, startWindDown, takeover, unsettledPnl, math as M, type Market } from "./vendor/core2/index.js";
import type { Batcher, Item } from "./batch.js";
import { Book, type Row } from "./book.js";
import type { Chain } from "./chain.js";
import type { MarketBudgets } from "./budget.js";
import { TX_MAX, errText, isOpen, keyOf, mkt, txSize, type Pfl } from "./core.js";
import type { Outbox, Rec } from "./outbox.js";
import { check, credit, deadLegs, freeCapital, inTrouble, notionalOf, planTakeover, rescue, youngAt, type Check, type Markets, type RiskLeg, type TakeoverPlan } from "./plan.js";
import type { FeedPrice } from "./prices.js";
import type { Pins, Served } from "./registry.js";

export interface LiquidatorOptions {
  pins: Pins; chain: Chain; outbox: Outbox; batch: Batcher; budgets: MarketBudgets; payer: PublicKey; takers: PublicKey[]; live: boolean; now: () => number; log: (l: string) => void;
  /** most of our money at the mark on one market that a user launched (quote atoms) */ userCap: bigint;
}
export interface Round { markets: Markets; served: ReadonlyMap<string, Served>; /** the bank of this round's read */ slot: number; feeds: ReadonlyMap<string, FeedPrice>; book: Book }
interface Take { c: Check; r: RiskLeg; taker: Pfl; plan: TakeoverPlan; ixs: TransactionInstruction[]; text: string; newLeg: boolean }

/** how long a trader in trouble waits for the refreshes that save him, and after how many slots he may wait again */
const SAVE_SLOTS = 15, SAVE_AGAIN_SLOTS = 150;
/** a takeover of ours not seen landing for this long no longer keeps its takeover portfolio from others (it always keeps its victim) */
const LOST_SLOTS = 30;
const MAX_TAKES = 6, MAX_CLOSES = 6, REFRESH_MIN = 250_000n, REFRESH_MS = 60_000, REFRESH_MAX = 24, WIPED_MAX = 24, ALARM_MS = 6_000;
/** money of the taker left out of a plan because prices move until it lands: one step further for every refusal of this position */
const LADDER = [100n, 500n, 1_600n];
const usd = (x: bigint) => `$${(Number(x) / 1e6).toFixed(2)}`, short = (k: string) => `${k.slice(0, 6)}…`, up = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0);
const stamp = (p: Pfl) => `${p.capital}/${p.totalLockedMm}/${p.legs.map((l) => `${l.index}:${l.side}:${l.rawBasis}:${l.entryK}:${l.posPnl}`).join()}`;

export class Liquidator {
  readonly stats = { portfolios: 0, inTrouble: 0, broke: 0, held: 0, unknown: 0, unserved: 0, takeovers: 0, liquidations: 0, refreshes: 0, saves: 0, cleared: 0, resolved: 0, claimed: 0, holding: 0, freeTakeover: "0" };
  /** something is urgent: the next round comes at once */
  hot = false;
  /** portfolio -> since when it is in trouble, and why nothing was done yet */
  readonly risk = new Map<string, { sinceMs: number; why: string; text: string }>();
  readonly alarms = new Map<string, string>();
  private readonly saving = new Map<string, number>(); private readonly refreshed = new Map<string, number>(); private readonly refused = new Map<string, number>(); private readonly sent = new Map<string, string>(); private readonly said = new Map<string, number>();
  constructor(private readonly o: LiquidatorOptions) {}

  private once(key: string, line: string, everyMs = 120_000): void { const t = this.o.now(), at = this.said.get(key); if (at !== undefined && t - at < everyMs) return; this.said.set(key, t); this.o.log(line); if (this.said.size > 5_000) this.said.clear(); }

  /** the portfolios of the next read, most needed first: ours and those with something on its way or in trouble, then those near trouble, at most `most`; then, up to `room`, whoever was read longest ago */
  wants(r: Pick<Round, "markets" | "served" | "book">, room: number, most: number): PublicKey[] {
    const rows = r.book.on(new Set(r.served.keys())).sort((a, b) => a.readMs - b.readMs), list = new Set(this.o.takers.map((k) => k.toBase58())), rest: string[] = [];
    for (const x of this.o.outbox.recs) if (x.slot === null || x.err !== null || x.slot > (r.book.rows.get(x.victim)?.slot ?? 0) || x.slot > (r.book.rows.get(x.taker)?.slot ?? 0)) { list.add(x.victim); list.add(x.taker); }
    const urgent = (k: string) => this.sent.has(k) || this.risk.has(k); for (const x of rows) if (urgent(x.p.key)) list.add(x.p.key);
    for (const x of rows) if (!list.has(x.p.key)) (Book.near(x.p, r.markets) && list.size < most ? list.add(x.p.key) : rest.push(x.p.key));
    const out = [...list].slice(0, Math.max(most, this.o.takers.length)); for (const k of rest) { if (out.length >= room) break; out.push(k); } return out.map(keyOf);
  }

  private checks(r: Round): Map<string, Check> {
    const out = new Map<string, Check>(), slot = BigInt(r.slot) + 1n;
    for (const x of r.book.on(new Set(r.served.keys()))) { try { out.set(x.p.key, check(x.p, r.markets, slot)); } catch { /* two market numbers for one address: the read is torn; the next one tells */ } }
    return out;
  }
  /** what has to be read once more before anything is done: every portfolio in trouble that this round has not read, with its markets */
  missing(r: Round): PublicKey[] {
    const need = new Set<string>(), old = (k: string) => (r.book.rows.get(k)?.slot ?? 0) < r.slot;
    for (const [k, c] of this.checks(r)) if ((inTrouble(c) || c.collects || c.state === "unknown") && old(k)) { need.add(k); for (const l of c.p.legs) need.add(mkt(l)); }
    if (need.size) for (const k of this.o.takers) if (old(k.toBase58())) need.add(k.toBase58());
    return [...need].slice(0, 100).map(keyOf);
  }

  /** what our own transactions do to portfolios that this read does not show yet */
  private pending(r: Round): { hold: Map<string, string>; takers: Map<string, Pfl>; shut: Map<string, string> } {
    const hold = new Map<string, string>(), takers = new Map<string, Pfl>(), shut = new Map<string, string>(), at = (k: string) => r.book.rows.get(k)?.slot ?? 0;
    for (const k of this.o.takers) { const row = r.book.rows.get(k.toBase58()); if (row && row.p.owner.equals(this.o.payer)) takers.set(row.p.key, row.p); }
    const lost = (x: Rec) => x.slot === null && x.err === null && r.slot - x.signedSlot >= LOST_SLOTS, many = new Map<string, number>(); for (const x of this.o.outbox.recs) if (lost(x)) many.set(x.taker, (many.get(x.taker) ?? 0) + 1);
    for (const x of this.o.outbox.recs) {
      const open = x.slot === null || x.err !== null;
      if (open || x.slot! > at(x.victim)) hold.set(x.victim, open ? `a takeover is on its way (${x.sig.slice(0, 8)}…)` : "taken over, no read shows it yet");
      if (x.err !== null || (x.slot !== null && x.slot <= at(x.taker)) || (lost(x) && many.get(x.taker) === 1)) continue;
      const t = takers.get(x.taker); if (!t || shut.has(x.taker)) continue;
      const next = x.newLeg ? null : credit(t, x.market, x.side, x.units, x.fee, r.markets, BigInt(r.slot) + 1n); // a new position changes the list of markets it must be given: nothing else until it shows
      if (next) takers.set(x.taker, next); else shut.set(x.taker, "waits for our own transaction into it");
    }
    return { hold, takers, shut };
  }

  /** One round on fresh reads: decide everything, send it. */
  async act(r: Round): Promise<void> {
    const { pins } = this.o, t = this.o.now(), slot = BigInt(r.slot) + 1n, all = this.checks(r), { hold, takers, shut } = this.pending(r), mine = new Set(this.o.takers.map((k) => k.toBase58())); this.hot = this.o.outbox.open().length > 0;
    if (r.slot < this.o.outbox.dropped) return; // a node far behind: a takeover of ours would be missing in it
    // what was sent and now shows its effect
    for (const [k, was] of this.sent) { const row = r.book.rows.get(k); if (!row || stamp(row.p) !== was) { this.sent.delete(k); this.o.batch.landed(k); } else if (this.o.batch.ready(k, r.slot)) this.sent.delete(k); }
    const fresh = (k: string) => (r.book.rows.get(k)?.slot ?? 0) >= r.slot, can = (k: string) => !hold.has(k) && !this.sent.has(k) && this.o.batch.ready(k, r.slot) && !(mine.has(k) && this.o.outbox.recs.some((x) => x.taker === k && (x.slot === null || x.slot > (r.book.rows.get(k)?.slot ?? 0))));
    const s = this.stats; s.portfolios = all.size; s.inTrouble = s.broke = s.held = s.unknown = s.unserved = s.holding = 0;
    const urgent: Item[] = [], normal: Item[] = [], takes: Take[] = [], busy = new Set<string>(), why = new Map<string, string>();
    const refresh = (p: Pfl) => refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((m) => m.market) });
    const item = (list: Item[], c: Check, ixs: TransactionInstruction[], group: string, text: string, must = false) => { busy.add(c.p.key); list.push({ key: c.p.key, ixs, group, text, must, ...(must ? { maxPauseMs: group === "save" ? 1_500 : 20_000 } : {}) }); };
    const names = (k: string) => r.served.get(k)?.name ?? short(k), pays = (ms: Iterable<string>) => { for (const k of ms) { const v = r.served.get(k); if (v && (v.official || this.o.budgets.try(k))) return true; } return false; };

    // ---- those in trouble: broke ones first, then by what is missing. Not by past refusals: anybody can cause one, and small positions would then keep a large one out of every round
    const tries = (k: string) => this.refused.get(k) ?? 0, bad = [...all.values()].filter((c) => inTrouble(c) || c.state === "held" || c.collects);
    const lack = (c: Check) => c.risk.reduce((n, x) => n + x.short, 0n); bad.sort((a, b) => Number(b.state === "broke") - Number(a.state === "broke") || up(lack(a), lack(b)));
    const turn = new Map<string, number>(); // the first of every market, then the second: no market's crowd keeps the others out
    const order = bad.map((c) => { const k = c.risk[0]?.market ?? c.gains[0] ?? "", n = turn.get(k) ?? 0; turn.set(k, n + 1); return { c, n }; }).sort((a, b) => a.n - b.n).map((x) => x.c);
    let closes = 0;
    const guard = (k: string, f: () => void) => { try { f(); } catch (e) { why.set(k, `left out: ${errText(e).slice(0, 120)}`); this.once(`error:${k}`, `WARNING ${k}: ${errText(e).slice(0, 200)}`); } }; // one portfolio that cannot be worked out never costs the others their round
    for (const c of order) guard(c.p.key, () => {
      const k = c.p.key, own = mine.has(k); if (c.state === "broke") s.broke++; else if (c.state === "held") s.held++; if (inTrouble(c)) s.inTrouble++;
      const h = hold.get(k) ?? (this.sent.has(k) ? "a transaction of ours is on its way" : !this.o.batch.ready(k, r.slot) ? "waits after a refusal" : !fresh(k) ? "is read again" : null); if (h) { why.set(k, h); this.hot ||= inTrouble(c); return; }
      // ---- losers first: they and he in one transaction, because the market pays his gain whole or not at all, at the price of that moment
      const since = this.saving.get(k), waited = since === undefined ? 0 : Math.abs(r.slot - since), again = since === undefined || waited >= SAVE_AGAIN_SLOTS;
      if (c.collects || (c.gains.length && (again || waited < SAVE_SLOTS || c.state === "held"))) {
        const x = rescue(c, [...all.values()], r.markets, slot, (o) => can(o) && !busy.has(o));
        if (x.saved) {
          if (again) this.saving.set(k, r.slot); const last = [refresh(c.p)], first: Check[] = []; let n = 0;
          for (const o of x.refresh) { const q = all.get(o)!, ix = refresh(q.p); if (first.length || txSize([ix, ...last], this.o.payer) > TX_MAX) first.push(q); else last.unshift(ix); busy.add(o); this.refreshed.set(o, t); n++; }
          for (const q of first) item(urgent, q, [refresh(q.p)], "save", `REFRESH ${short(q.p.key)}: it owes the gain of ${short(k)}`, true);
          item(urgent, c, last, "save", `REFRESH ${short(k)} after ${n} that owe its gain`, true); s.saves += n; if (inTrouble(c)) why.set(k, "its gain is on its way"); this.hot = true; return;
        }
        if (c.state === "held" && x.refresh.length && (again || waited >= 25)) { this.saving.set(k, r.slot); for (const o of x.refresh) item(urgent, all.get(o)!, [refresh(all.get(o)!.p)], "save", `REFRESH ${short(o)}: it owes a part of the gain of ${short(k)}`, true); s.saves += x.refresh.length; }
      }
      if (!inTrouble(c)) return; this.hot = true;
      if (c.state === "broke") {
        if (closes >= MAX_CLOSES) { why.set(k, "queued"); return; }
        const x = this.close(c, r, slot); if (typeof x === "string") { why.set(k, x); if (own) this.alarms.set(k, `our takeover portfolio ${short(k)} is broke`); return; }
        if (!pays(c.risk.map((l) => l.market))) { why.set(k, "its market has used up its transactions for now"); return; }
        if (x.ends.length) this.once(`ends:${k}`, `ALARM closing ${k} ends ${x.ends.map(names).join("/")}: the buffer of the market does not cover the debt, the program winds it down`); closes++; item(urgent, c, x.ixs, "close", `LIQUIDATE ${short(k)}: owes ${usd(c.loss)}, ${usd(c.risk[0]?.short ?? 0n)} more than it has, on ${c.risk.map((l) => names(l.market)).join("/")}`, true); why.set(k, "is being closed"); return;
      }
      if (own) { why.set(k, "it is one of our own takeover portfolios: add capital to it"); return; }
      if (takes.length >= MAX_TAKES) { why.set(k, "queued"); return; }
      const w = this.take(c, r, slot, takers, shut, takes); if (w) { why.set(k, w); s.unserved++; } else { why.set(k, "is being taken over"); busy.add(k); }
    });
    for (const k of this.saving.keys()) if (Math.abs(r.slot - this.saving.get(k)!) >= SAVE_AGAIN_SLOTS) this.saving.delete(k);
    // ---- since when each is in trouble, and why it still is
    for (const c of bad) if (inTrouble(c)) { const k = c.p.key, w = why.get(k) ?? "queued"; if (!this.risk.has(k) || this.risk.get(k)!.why !== w) this.once(`${k}:${w.replace(/\d+/g, "#")}`, `AT RISK ${k} (${c.state}, has ${usd(c.money)}, needs ${usd(c.mm)}, owes ${usd(c.loss)}): ${w}`); this.risk.set(k, { sinceMs: this.risk.get(k)?.sinceMs ?? t, why: w, text: `${short(k)} on ${[...new Set(c.risk.map((l) => names(l.market)))].join("/") || "?"}` }); }
    for (const k of this.risk.keys()) { const c = all.get(k); if (!c || !inTrouble(c)) { this.risk.delete(k); this.refused.delete(k); } }
    for (const c of all.values()) if (c.state === "unknown") { s.unknown++; this.once(`unknown:${c.p.key}`, `WARNING ${c.p.key} cannot be judged: ${c.why}`, 600_000); }

    // ---- the rest, only as far as the budget goes
    const idle = (c: Check) => !busy.has(c.p.key) && can(c.p.key) && c.state !== "unknown" && c.state !== "broke" && c.after !== null;
    // a side whose units are worth no contract: the program refuses every new position on it until they are gone. Not left to the budget: nobody can open there meanwhile
    this.wiped(r, [...all.values()].filter(idle), item, normal, pays, names, refresh);
    if (this.o.chain.room("cleanup")) this.cleanup(r, [...all.values()].filter(idle), item, normal, pays, names);
    if (this.o.chain.room("refresh")) {
      const need = new Set<string>(), gain = new Map<string, bigint>(); for (const c of all.values()) for (const l of c.p.legs) { const m = r.markets.get(mkt(l)); if (!m) continue; const u = unsettledPnl(m, l); if (u > 0n) gain.set(mkt(l), (gain.get(mkt(l)) ?? 0n) + u); }
      for (const [k, v] of r.served) { const m = r.markets.get(k); if (!m) continue; const funds = M.poolFunds({ lendBps: m.maxFrontBps }, { cash: m.realizedPool, insurance: m.insurance, owed: m.totalPosPnl, lent: m.insFronted }); if (m.totalPosPnl + (gain.get(k) ?? 0n) > funds && v) need.add(k); }
      const last = (k: string) => t - (this.refreshed.get(k) ?? -Infinity);
      const due = [...all.values()].filter((c) => idle(c) && c.loss >= REFRESH_MIN && [...c.losses.keys()].some((k) => need.has(k)) && (last(c.p.key) >= REFRESH_MS || (c.loss * 5n >= c.p.capital + c.p.totalLockedMm && last(c.p.key) >= REFRESH_MS / 4))).sort((a, b) => up(a.loss, b.loss));
      for (const c of due.slice(0, REFRESH_MAX)) if (pays(c.losses.keys())) guard(c.p.key, () => { item(normal, c, [refresh(c.p)], "refresh", `REFRESH ${short(c.p.key)} loss ${usd(c.loss)}`); this.refreshed.set(c.p.key, t); s.refreshes++; });
    }
    for (const k of this.refreshed.keys()) if (t - this.refreshed.get(k)! > 10 * REFRESH_MS) this.refreshed.delete(k);
    this.holdings(r, takers, mine);

    const go = async (list: Item[], most: number) => { if (!list.length) return; await this.o.batch.send(list, r.slot, most); for (const i of list) if (this.o.batch.sentAt(i.key) !== null) { const row = r.book.rows.get(i.key); if (row) this.sent.set(i.key, stamp(row.p)); if (i.group === "close") s.liquidations++; } else if (i.group !== "save") { this.refused.set(i.key, tries(i.key) + 1); r.book.again(); } };
    await Promise.all([go(urgent, 12), this.launch(takes)]); await go(normal, 6);
  }

  /** Op 12, with the wind-down of markets that nobody serves whose old price is in the way; or why it cannot be sent. `ends`: markets that the program itself winds down with it, because
   *  their buffer does not cover the debt (it must be ABOVE the debt). That is the program's rule, and anybody may send it: waiting would only let the debt grow */
  private close(c: Check, r: Round, slot: bigint): { ixs: TransactionInstruction[]; ends: string[] } | string {
    const { pins } = this.o, mk = new Map(r.markets), first: TransactionInstruction[] = [], paused = c.risk.filter((l) => r.served.get(l.market)?.halted);
    if (paused.length) return `broke, but the guardian paused ${paused.map((l) => r.served.get(l.market)!.name).join("/")}: it is judged again when there is a new price`;
    for (let i = 0; i <= MAX_LEGS; i++) {
      const x = simulateLiquidate(c.p, mk, slot); if (x.ok) return { ixs: [...first, liquidatePortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(c.p.key), markets: marketsOf(c.p).map((m) => m.market) })], ends: [...x.markets].filter(([k, m]) => m.status === STATUS.WINDDOWN && r.markets.get(k)?.status === STATUS.ACTIVE && r.served.has(k)).map(([k]) => k) };
      const old = x.code === 106 ? c.risk.find((l) => { const m = mk.get(l.market)!; return m.status === STATUS.ACTIVE && !youngAt(m, slot) && !r.served.has(l.market) && slot > m.lastOracleSlot + m.maxStaleness; }) : undefined;
      if (!old) return x.code === 106 ? `broke, but the price of ${c.risk.filter((l) => l.stale).map((l) => short(l.market)).join("/")} is too old: it is closed as soon as that market has a price` : `broke, but the program would refuse: ${x.reason}`;
      mk.set(old.market, { ...mk.get(old.market)!, status: STATUS.WINDDOWN, statusName: "WindDown" }); first.push(startWindDown(pins.percolator, { market: keyOf(old.market) }));
    }
    return "broke, but it cannot be closed";
  }

  /** plans a takeover of one position of `c` and adds it; or says why none is possible now */
  private take(c: Check, r: Round, slot: bigint, takers: Map<string, Pfl>, shut: Map<string, string>, takes: Take[]): string | null {
    if (!this.o.takers.length) return "no takeover portfolio is configured: only closed once it is broke"; const reasons: string[] = [];
    for (const x of [...c.risk].sort((a, b) => Number(a.stale) - Number(b.stale) || up(a.short, b.short) || up(a.notional, b.notional))) {
      const v = r.served.get(x.market), m = r.markets.get(x.market)!; if (!v) { reasons.push(`${short(x.market)} is not served`); continue; } if (v.halted) { reasons.push(`the guardian paused ${v.name}`); continue; } if (x.stale) { reasons.push(`the price of ${v.name} is too old`); continue; }
      const held = [...takers.values()].reduce((n, p) => n + p.legs.filter((l) => mkt(l) === x.market).reduce((a, l) => a + notionalOf(m, l), 0n), 0n), f = r.feeds.get(x.market);
      if (!v.official && !f) { reasons.push(`the feed of ${v.name} has no young price`); continue; }
      if (!v.official && held >= this.o.userCap) { reasons.push(`we hold ${usd(held)} of ${v.name}, a user's market (limit ${usd(this.o.userCap)})`); continue; }
      const before = Math.min(this.refused.get(c.p.key) ?? 0, LADDER.length - 1); let best: { taker: Pfl; plan: TakeoverPlan; score: number } | null = null, whys: string[] = [];
      for (const p of takers.values()) {
        if (shut.has(p.key)) { whys.push(`${short(p.key)} ${shut.get(p.key)}`); continue; }
        const plan = planTakeover(c.p, x.market, p, r.markets, slot, { safetyBps: LADDER[before] }); if (!plan.ok) { whys.push(`${short(p.key)}: ${plan.why}`); continue; }
        const has = p.legs.some((l) => mkt(l) === x.market), score = (plan.full ? 0 : 10) + (has ? 0 : p.legs.length ? 2 : 1);
        if (!best || score < best.score || (score === best.score && (plan.contracts > best.plan.contracts || (plan.contracts === best.plan.contracts && freeCapital(p) > freeCapital(best.taker))))) best = { taker: p, plan, score };
      }
      if (!best) { reasons.push(`${v.name}: ${whys.join("; ") || "none of the takeover portfolios is ours"}`); continue; }
      const { plan, taker } = best, worth = (plan.contracts * m.markPrice) / 1_000_000n;
      if (!v.official) {
        // a stranger chose this market: we buy only what is worth it at the feed's price, never at a mark that is still on its way
        const long = x.leg.side === 1, off = long ? m.markPrice - f!.price : f!.price - m.markPrice, loss = off > 0n ? (plan.contracts * off) / 1_000_000n : 0n;
        if (loss > plan.fee) { reasons.push(`the price of ${v.name} is still ${usd(loss)} behind its feed, the fee is ${usd(plan.fee)}`); continue; }
        if (held + worth > this.o.userCap) { reasons.push(`${usd(held + worth)} of ${v.name} would be over the limit of ${usd(this.o.userCap)} for a user's market`); continue; }
        if (!this.o.budgets.try(x.market)) { reasons.push(`${v.name} has used up its transactions for now`); continue; }
      }
      const { pins } = this.o, ixs = [...plan.refresh.map((q) => refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(q.who === "loser" ? c.p.key : taker.key), markets: q.markets.map((y) => y.market) })),
        takeover(pins.percolator, { dex: pins.dex, loserPortfolio: keyOf(c.p.key), takerPortfolio: keyOf(taker.key), taker: this.o.payer, markets: plan.passed.map((y) => y.market), market: keyOf(x.market), contracts: plan.ask })];
      const size = txSize(ixs, this.o.payer); if (size > TX_MAX) { reasons.push(`the transaction would be ${size} bytes long`); continue; }
      const newLeg = !taker.legs.some((l) => mkt(l) === x.market && isOpen(l)); takes.push({ c, r: x, taker, plan, ixs, newLeg, text: `${v.name} ${x.leg.sideName} ${plan.contracts} of ${c.p.key} (${usd(worth)}${plan.full ? "" : ", a piece"}, fee ${usd(plan.fee)}) into ${short(taker.key)}` });
      if (newLeg) shut.set(taker.key, "gets another position in this round"); else takers.set(taker.key, plan.taker); return null;
    }
    return `no takeover: ${reasons.join("; ") || "nothing can be taken"}`;
  }

  private async launch(takes: readonly Take[]): Promise<void> {
    await Promise.all(takes.map(async (x) => {
      const k = x.c.p.key, v = await this.o.chain.simulate(x.ixs);
      if (!v.ok && v.refused) { this.refused.set(k, (this.refused.get(k) ?? 0) + 1); this.once(`refused:${k}`, `REFUSED takeover ${x.text}: ${v.code ?? ""} ${v.why} | ${v.logs.slice(-3).join(" | ").slice(0, 300)}`, 60_000); return; }
      if (!this.o.live) { this.o.log(`DRY would take over ${x.text}`); return; }
      // without an answer it is sent all the same: the program judges it, and a trader below his margin must not wait for a node
      if (await this.o.outbox.send(x.ixs, { plan: x.text, victim: k, taker: x.taker.key, market: x.r.market, side: x.r.leg.side, units: x.plan.units, fee: x.plan.fee, newLeg: x.newLeg })) this.stats.takeovers++;
    }));
  }

  /** traders' portfolios and pools alike: anybody may clear them, nobody loses (they are worth 0) */
  private wiped(r: Round, rows: Check[], item: (list: Item[], c: Check, ixs: TransactionInstruction[], group: string, text: string) => void, list: Item[], pays: (m: Iterable<string>) => boolean, names: (k: string) => string, refresh: (p: Pfl) => TransactionInstruction): void {
    const on = new Set([...r.served.keys()].filter((k) => { const m = r.markets.get(k); return !!m && m.status === STATUS.ACTIVE && ((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n)); })); if (!on.size) return; let n = 0;
    for (const c of rows) {
      if (n >= WIPED_MAX) break; const dead = deadLegs(c, r.markets).filter((l) => on.has(mkt(l))); if (!dead.length || !pays(dead.map(mkt))) continue;
      item(list, c, [refresh(c.p), ...dead.map((l) => clearDeadLeg(this.o.pins.percolator, { market: l.market, portfolio: keyOf(c.p.key) }))], "cleanup", `CLEAR ${dead.map((l) => names(mkt(l))).join("/")} of ${short(c.p.key)}: that side is worth nothing any more`); this.stats.cleared++; n++;
    }
  }

  private cleanup(r: Round, rows: Check[], item: (list: Item[], c: Check, ixs: TransactionInstruction[], group: string, text: string) => void, list: Item[], pays: (m: Iterable<string>) => boolean, names: (k: string) => string): void {
    const { pins } = this.o; let n = 0;
    for (const c of rows) try {
      if (n >= 8) break; if (this.queued(list, c.p.key)) continue; const refresh = refreshPortfolio(pins.percolator, { dex: pins.dex, portfolio: keyOf(c.p.key), markets: marketsOf(c.p).map((m) => m.market) });
      const paid = c.p.legs.filter((l) => !isOpen(l) && l.rawBasis === 0n && r.markets.get(mkt(l))?.status === STATUS.RESOLVED); // a gain waits on a resolved market: it is paid by its share
      if (paid.length && pays(paid.map(mkt))) { item(list, c, paid.map((l) => claimResolved(pins.percolator, { market: l.market, portfolio: keyOf(c.p.key), place: l.index })), "cleanup", `CLAIM ${paid.length} place(s) of ${short(c.p.key)}`); this.stats.claimed++; n++; continue; }
      const dead = deadLegs(c, r.markets); if (dead.length && pays(dead.map(mkt))) { item(list, c, [refresh, ...dead.map((l) => clearDeadLeg(pins.percolator, { market: l.market, portfolio: keyOf(c.p.key) }))], "cleanup", `CLEAR ${dead.map((l) => names(mkt(l))).join("/")} of ${short(c.p.key)}`); this.stats.cleared++; n++; }
    } catch (e) { this.once(`error:${c.p.key}`, `WARNING ${c.p.key}: ${errText(e).slice(0, 200)}`); }
    for (const [k, v] of r.served) {
      const m = r.markets.get(k); if (!m || m.status !== STATUS.WINDDOWN || m.activeLegs !== 0n || m.oiLong || m.oiShort || m.rawBasisLong || m.rawBasisShort) { this.alarms.delete(`resolve:${k}`); continue; }
      if (m.realizedPool < m.totalPosPnl) { this.alarms.set(`resolve:${k}`, `${v.name} can be resolved, but its pool pays only ${usd(m.realizedPool)} of ${usd(m.totalPosPnl)} gains: a person decides`); continue; }
      if (this.o.batch.ready(`m:${k}`, r.slot) && pays([k])) { list.push({ key: `m:${k}`, ixs: [resolveMarket(pins.percolator, { market: v.market })], group: "cleanup", text: `RESOLVE ${v.name}` }); this.stats.resolved++; }
    }
  }

  private queued(list: readonly Item[], key: string): boolean { return list.some((i) => i.key === key); }
  private holdings(r: Round, takers: Map<string, Pfl>, mine: Set<string>): void {
    let free = 0n; for (const k of mine) if (!all_ok(r.book.rows.get(k), this.o.payer)) this.alarms.set(k, `takeover portfolio ${short(k)} does not show or is not owned by the keeper key`); else this.alarms.delete(k);
    for (const p of takers.values()) { free += freeCapital(p); for (const l of p.legs) if (isOpen(l)) { this.stats.holding++; const m = r.markets.get(mkt(l)); if (m && m.status === STATUS.ACTIVE && !youngAt(m, BigInt(r.slot) + 1n)) this.alarms.set(p.key, `takeover portfolio ${short(p.key)} can take nothing: the price of ${short(mkt(l))}, where it has a position, is too old`); } }
    this.stats.freeTakeover = free.toString();
  }
  health(): string[] {
    const t = this.o.now(), late = [...this.risk.values()].filter((x) => t - x.sinceMs > ALARM_MS).sort((a, b) => a.sinceMs - b.sinceMs);
    return [...late.slice(0, 5).map((x) => `ALARM ${x.text} in trouble for ${Math.round((t - x.sinceMs) / 1000)} s: ${x.why.slice(0, 160)}`), ...(late.length > 5 ? [`and ${late.length - 5} more portfolios in trouble`] : []), ...this.alarms.values(), ...(this.stats.holding ? [`HOLDING ${this.stats.holding} position(s) taken over (this keeper does not sell them)`] : []),
      ...(this.o.takers.length && this.stats.freeTakeover === "0" ? ["ALARM no free money in the takeover portfolios"] : []), ...(this.o.outbox.journalError ? [`the journal is not written: ${this.o.outbox.journalError}`] : []), ...this.o.outbox.open().filter((x) => t - x.signedMs > 75_000).map((x) => `a takeover has an unknown fate for ${Math.round((t - x.signedMs) / 1000)} s: ${x.sig}`)];
  }
}
const all_ok = (r: Row | undefined, owner: PublicKey): boolean => !!r && r.p.owner.equals(owner);
export type { Market };
