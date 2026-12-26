/**
 * What the chain's slot is, from the words of nodes that may be wrong. For the price robots (pool.ts) and the orders feed (../../orders-feed.ts).
 *
 * `SlotLine`: one voice (the feed: one node; the robots: whichever node answered). A chain runs evenly. A word that is further ahead than it can have run since the last one that was believed is not believed: one wrong
 * answer would make every good one after it look old. Only when SURE words, over SURE_MS or more and with none between them that fits the old line, run on from it at the pace of a chain, the line was the wrong one:
 * three wrong words in one message are one wrong word. The same for a line that nobody has confirmed yet (the first word after a start) and words behind it. A line that is confirmed is never taken back for words
 * behind it: those come from a node that is late.
 *
 * `Agreed`: several nodes. No word of one node moves anything while another one says otherwise.
 */
export const SURE = 3, SURE_MS = 1_000;
/** 3 s: with an answer this far behind the newest one seen the next node is asked. Measured on 26 Dec 2026: the free nodes were 0 to 3 slots behind the paid one */
export const NODE_LAG_SLOTS = 15;
interface At { slot: number; t: number }
/** The furthest that the chain can be at `t`: from the newest word, and from the newest one of a second before too, or forty words in one message would each be a little further. `ahead`: what words may differ by */
class Reach {
  private last?: At; private base?: At;
  constructor(private slotMs: () => number, private ahead: number) {}
  set(slot: number, t: number, anew = false): void { if (anew || !this.last || slot > this.last.slot) this.last = { slot, t }; if (anew || !this.base || t - this.base.t >= SURE_MS) this.base = this.last; }
  most(t: number): number { return Math.min(...[this.last, this.base].map((l) => (l ? l.slot + (1.2 * Math.max(0, t - l.t)) / this.slotMs() + this.ahead : Infinity))); }
}
interface Line { slot: number; t: number; n: number; /** its first word */ from: { slot: number; t: number } }
export class SlotLine {
  private line?: Line; private odd?: Line; /** when the line was given up for another one */ turned = -Infinity;
  /** `ahead`: so many slots may a word be off the line (nodes are not equally fast, and are asked at uneven times). `back`: a line that is sure may be given up for words behind it too */
  constructor(private slotMs: () => number, private ahead: number, private back = false) { this.reach = new Reach(slotMs, ahead); }
  private reach: Reach;
  /** the newest slot believed, and when it was first told */
  get top(): { slot: number; t: number } | undefined { return this.line; }
  private static sure(l?: Line): boolean { return !!l && l.n >= SURE && l.t - l.from.t >= SURE_MS; }
  get sure(): boolean { return SlotLine.sure(this.line); }
  /** where the chain is at `t`, when the line is sure and was heard of within `withinMs` */
  at(t: number, withinMs: number): number | undefined { const l = this.line; return l && this.sure && Math.abs(t - l.t) <= withinMs ? l.slot + (t - l.t) / this.slotMs() : undefined; }
  /** false = not believed (yet) */
  hear(slot: number, t: number): boolean {
    const l = this.line, sure = this.sure; if (!l) { this.line = { slot, t, n: 1, from: { slot, t } }; this.reach.set(slot, t); return true; }
    const late = slot < l.slot - this.ahead; if (slot <= this.reach.most(t) && !late) { this.odd = undefined; if (slot > l.slot) this.line = { ...l, slot, t, n: l.n + 1 }; this.reach.set(slot, t); return true; }
    if (late && sure && !this.back) { this.odd = undefined; return true; }
    const o = this.odd, runs = (a: { slot: number; t: number }) => { const ran = (t - a.t) / this.slotMs(); return slot <= a.slot + 1.2 * ran + this.ahead && slot >= a.slot + 0.5 * ran - this.ahead; };
    if (!(o && slot <= o.slot && slot >= o.slot - this.ahead)) this.odd = o && slot > o.slot && runs(o) && runs(o.from) ? { slot, t, n: o.n + 1, from: o.from } : { slot, t, n: 1, from: { slot, t } }; // (the same slot once more is no news)
    if (!SlotLine.sure(this.odd)) return late && sure; // (a sure line, and an answer that is late: true for what it is)
    this.line = this.odd; this.odd = undefined; this.turned = t; this.reach.set(slot, t, true); return true;
  }
}

/** a node that said nothing for so long has no voice (the feed hears every slot; who hears less often says how long, `voiceMs`) */
export const VOICE_MS = 3_000;
/** and so long nothing is known, at a start or when two contradict each other and no third one is there */
export const DISPUTE_MS = 3_000;
const FAR = 3;
/**
 * The slot of the chain from the words of several nodes: what two of them say, within `near` slots. Each has a `SlotLine` of its own, so a wrong word here and there is not even its own word.
 *  - The line that two agreed on goes on with every word that time allows and that is not FAR times `near` ahead of every other node that keeps up with it. When the others are silent, one goes on alone.
 *  - Two that agree further ahead: the line was behind.
 *  - Nobody agrees, at a start (one node is away, or one is late) or when one that was silent comes back: nothing is known for DISPUTE_MS, or until two agree; then it is the one that is AHEAD. If that one is wrong there
 *    is no price, and if a late one were believed there would be a price from before the order.
 *  - One that has just left its own line, while another one is still on the common one, is not believed at all: it is the one that is wrong.
 *  - The line never goes back. A word behind it is a node that is late.
 */
export class Agreed {
  private of = new Map<string, { line: SlotLine; t: number; first: number; /** when it began to say more than the common line allows */ off?: number }>(); private line?: At; private reach: Reach;
  constructor(private slotMs: () => number, private near: number, private voiceMs = VOICE_MS) { this.reach = new Reach(slotMs, near); }
  get top(): At | undefined { return this.line; }
  /** false = not believed; undefined = not settled yet: it may be right */
  hear(slot: number, t: number, who: string): boolean | undefined {
    let me = this.of.get(who); if (!me) this.of.set(who, (me = { line: new SlotLine(this.slotMs, this.near, true), t, first: t })); else if (t - me.t > this.voiceMs) { me.first = t; me.off = undefined; }
    me.t = t; if (!me.line.hear(slot, t)) return false;
    const others = [...this.of].filter(([w, x]) => w !== who && t - x.t <= this.voiceMs && x.line.top).map(([, x]) => x.line), take = () => { const l = this.line, far = !!l && slot > this.reach.most(t); me!.off = undefined; if (!l || slot > l.slot) this.line = { slot, t }; this.reach.set(slot, t, far); return true; };
    const says = (o: SlotLine) => o.top!.slot + (t - o.top!.t) / this.slotMs(), agree = others.some((o) => Math.abs(says(o) - slot) <= this.near);
    if (!this.line) return agree || (t - Math.min(...[...this.of.values()].map((x) => x.first)) >= DISPUTE_MS && me.line.sure && others.every((o) => says(o) <= slot)) ? take() : undefined;
    const on = others.filter((o) => o.top!.slot >= this.line!.slot - FAR * this.near);
    if (slot <= this.reach.most(t) && (!on.length || on.some((o) => slot <= says(o) + FAR * this.near))) return take();
    if (agree) return take();
    // it left its own line, or two others are on the common one: it is the one that is wrong
    me.off ??= t; if (on.length > 1 || (on.length && me.line.turned > me.first)) return false;
    return t - me.off < DISPUTE_MS || !me.line.sure ? undefined : take();
  }
  /** somebody whose own line did not break says that the common one is behind, and it is not settled who is right */
  disputed(t: number): boolean { return [...this.of.values()].some((x) => x.off !== undefined && t - x.t <= this.voiceMs && t - x.off <= DISPUTE_MS && x.line.turned <= x.first && x.line.top!.slot > this.reach.most(t)); }
}
