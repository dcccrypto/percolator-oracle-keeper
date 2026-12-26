/**
 * rewrite/fees.ts — the priority fee, by market. An account can only be written up to a limit in each block, so whoever pays more for transactions that write a pool or its market can keep ours out. What the chain never saw is
 * therefore offered at more, step by step up to a cap, for every transaction of that market: the next seat does not start at the bottom again. After a minute without a loss it goes down by one step.
 */
/** micro-lamports a unit; at 400,000 units the last one is 0.0004 SOL for a transaction */
export const FEE_FIRST = 5_000, FEE_MOST = 1_000_000;
const TIMES = 4, CALM_MS = 60_000, /** losses that are found within so many slots were sent at the same fee: one step */ STEP_SLOTS = 8;
interface Step { fee: number; /** what it was after the last calm minute */ calm?: number; /** lost since the last calm minute */ n: number; slot: number; ms: number }

export class Fees {
  private readonly of = new Map<string, Step>(); /** transactions that were lost, all together */ lost = 0;
  constructor(private readonly now: () => number, readonly most = FEE_MOST, readonly first = Math.min(FEE_FIRST, most)) {}
  private at(k: string): Step | undefined { const x = this.of.get(k), t = this.now(); if (!x) return undefined; while (t - x.ms >= CALM_MS && x.fee > this.first) { x.fee = Math.max(this.first, Math.floor(x.fee / TIMES)); x.calm = x.fee; x.ms += CALM_MS; x.n = 0; } if (t - x.ms >= CALM_MS) { this.of.delete(k); return undefined; } return x; }
  /** the chain does not know a transaction for this market that was sent long enough ago */
  miss(k: string, slot: number): void { this.lost++; const x = this.at(k); if (x) { x.n++; x.ms = this.now(); if (slot >= x.slot && slot - x.slot < STEP_SLOTS) return; x.fee = Math.min(this.most, x.fee * TIMES); x.slot = slot; } else this.of.set(k, { fee: Math.min(this.most, this.first * TIMES), n: 1, slot, ms: this.now() }); }
  /** What became of a price update for this market; true: more is offered now. That is when two in a row were lost, or three of the last ten: every node loses one now and then, and a step for each of those ended at the cap and stayed there (0.6 SOL an hour with one lost in twenty, and nobody in trouble) */
  fate(k: string, lost: boolean, slot: number): boolean { const l = this.last.get(k) ?? []; if (!this.last.has(k) && this.last.size >= 2_000) this.last.clear(); this.last.set(k, l); l.push(lost); if (l.length > 10) l.shift(); if (!lost) return false; const more = l.at(-2) === true || l.filter((x) => x).length >= 3; if (more) this.miss(k, slot); else this.lost++; return more; }
  private readonly last = new Map<string, boolean[]>();
  /** One that counted as lost landed after all. When it was the only one there was no reason to offer more than after the last calm minute; the others that were lost since still are (one late answer took the fee back to the first one in the middle of a crash). `more`: it had raised the fee; `price`: a price update */
  undo(k: string, more = true, price = false): void { this.lost = Math.max(0, this.lost - 1); const l = price ? this.last.get(k) : undefined, i = l ? l.lastIndexOf(true) : -1; if (i >= 0) l![i] = false; const x = more ? this.of.get(k) : undefined; if (x && x.n > 0 && --x.n === 0) { if (x.calm && x.calm > this.first) x.fee = x.calm; else this.of.delete(k); } }
  /** what a transaction for these markets offers */
  tip(markets: Iterable<string | undefined>): number { let n = this.first; for (const k of markets) if (k) n = Math.max(n, this.at(k)?.fee ?? 0); return n; }
  /** markets where more than the first fee is offered */
  raised(): { market: string; fee: number; lost: number }[] { return [...this.of.keys()].flatMap((k) => { const x = this.at(k); return x && x.fee > this.first ? [{ market: k, fee: x.fee, lost: x.n }] : []; }).sort((a, b) => b.fee - a.fee || b.lost - a.lost); }
}
