/**
 * What the chain's slot is, from the words of nodes that may be wrong. One rule for the price robots (pool.ts) and the orders feed (../../orders-feed.ts).
 *
 * A chain runs evenly. A word that is further ahead than it can have run since the last one that was believed is not believed: one wrong answer would make every good one after it look old. Only when SURE words
 * in a row, with none between them that fits the old line, run on from it, the line was the wrong one. The same for a line that nobody has confirmed yet (the first word after a start) and words behind it.
 * A line that is confirmed is never taken back for words behind it: those come from a node that is late.
 */
export const SURE = 3;
/** 3 s: with an answer this far behind the newest one seen the next node is asked. Measured on 26 Dec 2026: the free nodes were 0 to 3 slots behind the paid one */
export const NODE_LAG_SLOTS = 15;
export class SlotLine {
  private line?: { slot: number; t: number; n: number }; private odd?: { slot: number; t: number; n: number };
  /** `ahead`: so many slots may a word be off the line (nodes are not equally fast, and are asked at uneven times) */
  constructor(private slotMs: () => number, private ahead: number) {}
  /** the newest slot believed, and when it was first told */
  get top(): { slot: number; t: number } | undefined { return this.line; }
  get sure(): boolean { return (this.line?.n ?? 0) >= SURE; }
  /** where the chain is at `t`, when the line is sure and was heard of within `withinMs` */
  at(t: number, withinMs: number): number | undefined { const l = this.line; return l && l.n >= SURE && Math.abs(t - l.t) <= withinMs ? l.slot + (t - l.t) / this.slotMs() : undefined; }
  /** false = not believed (yet) */
  hear(slot: number, t: number): boolean {
    const l = this.line; if (!l) { this.line = { slot, t, n: 1 }; return true; }
    if (slot <= l.slot + (1.2 * Math.max(0, t - l.t)) / this.slotMs() + this.ahead && (l.n >= SURE || slot >= l.slot - this.ahead)) { this.odd = undefined; if (slot > l.slot) this.line = { slot, t, n: l.n + 1 }; return true; }
    const o = this.odd, ran = o ? (t - o.t) / this.slotMs() : 0; if (o && slot <= o.slot && t <= o.t) return false;
    this.odd = { slot, t, n: o && slot > o.slot && slot <= o.slot + 1.2 * ran + this.ahead && slot >= o.slot + 0.5 * ran - this.ahead ? o.n + 1 : 1 };
    if (this.odd.n < SURE) return false;
    this.line = this.odd; this.odd = undefined; return true;
  }
}
