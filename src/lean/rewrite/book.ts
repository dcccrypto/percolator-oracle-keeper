/**
 * rewrite/book.ts — the portfolios of the dex, and which of them have to be read again.
 *
 * A portfolio only changes when a transaction names it, and every transaction that opens, closes or moves a position changes its market's totals, which are read in every round. So the book keeps
 * what it read, judges every portfolio in every round with the newest markets, and reads again only: those near trouble (`near`), those a plan needs, and, in the free places of a request, those read
 * longest ago. One scan of the dex a minute, or as soon as a market's positions changed, finds the new ones. The cost does not grow with the number of portfolios that are fine.
 * What a read cannot show in time is a withdrawal; the program leaves the initial margin in the account then, so `near` counts nobody's money above it.
 */
import { PublicKey } from "@solana/web3.js";
import { PORTFOLIO_SIZE, unsettledPnl, type Market } from "./vendor/core2/index.js";
import { isOpen, mkt, readPortfolio, type Pfl } from "./core.js";
import type { Acct } from "./chain.js";

export interface Row { p: Pfl; slot: number; readMs: number; /** the last scan did not show it, though it had positions */ lost?: boolean; /** (launch.ts) a bank that is not older than this does not know the account: it was closed */ none?: boolean }
const SCAN_MS = 60_000, SCAN_SOON_MS = 8_000, /** when only positions on markets of users changed: anybody can change those all day long */ SCAN_USER_MS = 20_000, FAIL_MS = 5_000;
/** A portfolio is near trouble a little (percent) above the line where the first market acts: a quarter of the way from its maintenance to its initial margin (seats on markets of users, op 22). With an initial margin twice the other one that is 130 % of it */
const NEAR_PCT = 104n;

export class Book {
  readonly rows = new Map<string, Row>();
  private lastMs = -Infinity; /** the last one that was not only made for users' markets */ private ownMs = -Infinity; private failMs = -Infinity; badSinceMs: number | null = null; private shape = new Map<string, string>(); private changed = false; private changedUser = false; private soon = false;
  constructor(private readonly o: { percolator: PublicKey; dex: PublicKey; now: () => number }) {}

  put(key: string, a: Acct | null | undefined): Row | null {
    const had = this.rows.get(key); if (!a) { if (had?.lost) this.rows.delete(key); return had ?? null; }
    if (had && had.slot > a.slot) return had; // a node that is behind
    if (!a.owner.equals(this.o.percolator) || a.data.length !== PORTFOLIO_SIZE) { this.rows.delete(key); return null; }
    try { const p = readPortfolio(key, a.data); if (!p.dex.equals(this.o.dex)) { this.rows.delete(key); return null; } const r = { p, slot: a.slot, readMs: this.o.now() }; this.rows.set(key, r); return r; } catch { this.rows.delete(key); return null; }
  }
  /** the positions of these markets changed since the last scan (somebody we may not know has one now) */
  watch(markets: ReadonlyMap<string, Market>, served: Iterable<string>, own: (k: string) => boolean = () => true): void {
    for (const k of served) { const m = markets.get(k); if (!m) continue; const s = `${m.rawBasisLong}/${m.rawBasisShort}/${m.activeLegs}/${m.rewardAccrued}`, /* the last one is the fee of a trade: a position that is sold whole to somebody new changes nothing else */ had = this.shape.get(k); if (had === s) continue; this.shape.set(k, s); if (had !== undefined || m.activeLegs > 0n) { if (own(k)) this.changed = true; else this.changedUser = true; } }
  }
  /** a plan was made on a portfolio that is not what the book says */
  again(own = true): void { if (own) this.soon = true; else this.changedUser = true; }
  /** is the scan that is due now only made because of what happened on markets of users? Then it is not paid from the requests of ours */
  get forUsers(): boolean { return this.changedUser && !this.changed && !this.soon && this.o.now() - this.lastMs < SCAN_MS; }
  scanDue(): boolean { const t = this.o.now(); return t - this.failMs >= FAIL_MS && (t - this.lastMs >= SCAN_MS || ((this.changed || this.soon) && t - this.ownMs >= SCAN_SOON_MS) || (this.changedUser && t - this.lastMs >= SCAN_USER_MS)); }
  /** ms since the last scan */ get ageMs(): number { return this.o.now() - this.lastMs; }
  /** a position was opened that nobody watches yet: this scan is made whatever the request budget says (a trader we do not know is a trader nobody protects) */
  get overdue(): boolean { const t = this.o.now(); return t - this.lastMs >= 120_000 || ((this.changed || this.soon) && t - this.ownMs >= 15_000); }
  scanStart(): void { if (!this.forUsers) this.ownMs = this.o.now(); this.changed = this.changedUser = false; this.soon = false; this.lastMs = this.o.now(); }
  scanResult(rows: readonly { key: string; a: Acct }[] | null, bank: number): void {
    const t = this.o.now(); if (!rows) { this.failMs = t; this.badSinceMs ??= t; this.changed = true; return; }
    this.badSinceMs = null; const found = new Set(rows.map((r) => r.key)); for (const r of rows) this.put(r.key, r.a);
    for (const [k, r] of this.rows) if (!found.has(k) && r.slot < bank) { if (r.p.legs.some(isOpen)) r.lost = true; else this.rows.delete(k); } // closed. One that had positions is only forgotten when its own read says so too: a scan that comes back short must not take everybody's protection away
  }

  /** those with a place on one of these markets, open or with an unpaid gain */
  on(served: ReadonlySet<string>): Row[] { return [...this.rows.values()].filter((r) => r.p.legs.some((l) => served.has(mkt(l)))); }
  /** is it worth reading in every round? */
  static near(p: Pfl, markets: ReadonlyMap<string, Market>): boolean {
    if (!p.legs.some(isOpen)) return false; const have = p.capital + p.totalLockedMm; let money = have < p.totalIm ? have : p.totalIm;
    for (const l of p.legs) { const m = markets.get(mkt(l)); if (!m) return true; const u = unsettledPnl(m, l); if (u < 0n) money += u; }
    return money * 400n < (3n * p.totalMm + (p.totalIm > p.totalMm ? p.totalIm : p.totalMm)) * NEAR_PCT;
  }
}
