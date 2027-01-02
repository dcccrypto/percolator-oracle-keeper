/**
 * The price of SOL for one order: only what was said after the order had come, and nothing that is old. Pure. ORDERS.md beside this file says why.
 *
 * The robot's rule (`decide`) takes words of the last 10 s. Whoever sends an order could know a newer price than those. So here a word counts from a moment after which it was surely made (`from`), and an order that came
 * before that moment may have the price. The rule is asked twice: of all that was said, as the robot does, and of the newest words alone. Both have to say yes, and the second one makes the number.
 */
import { decide, type Rule, type Voice } from "./decide.ts";
import { byBlock, ofPools } from "./sources.ts";

/** ms: the oldest word in a price may be so old when a server signs (mn-freelook-root-1230/SIZE.md: nothing to win with 4 s, with 10 s there is). The servers hold to it (`maxAgeMs`) */
export const MOST_AGE_MS = 4_000;
/** a server needs a moment to sign, so a price that is older than this is not said at all */
export const SAID_BY_MS = 3_000;
/** ms: with a clock that may be behind by more than this nothing opens; by more than the second one there is no price */
export const SLOW_MS = 1_000, SLOWEST_MS = 3_000;
/** ms: a fill lands at most so long after the oldest word in its price was made. The loss is flat until 4.8 s and jumps at 5.2 s (CLOCKS, 30 Dec 2026); slots that suddenly take more than a quarter longer add up to 0.4 s, so it aims at a little
 *  less. The servers sign it so that the program keeps to it (`landMs`) */
export const LAND_MS = 4_600;
/** slots: an honest node names a slot that is 0 to 3 behind the newest one (../price/index.ts) */
export const GAP = 3;
/** marks that are kept: what is older makes no price anyway */
const KEEP_MS = 30_000;
const FAR = 50, CHAIN = 500, SILENT_MS = 3_500;

/**
 * Which slot each of this home's nodes named, and when it was asked: so a block gets a time that no clock of others has a part in. Each node says after which moment the block was made, and the one that is farthest ahead counts: a node that is
 * late, or stands still, makes an old block look new, so as long as one of them is up to date none does. A node that is more than FAR slots ahead of all others is wrong and does not count, one that is more than CHAIN slots from the pools' block
 * is on another chain, and one that has said nothing for SILENT_MS, or the same slot all that time, is away. `least` have to be left: two for the time of a block; one is enough to say that the chain moves, and then of two nodes the one ahead is never the wrong one: that ends openings early, not late.
 */
export class Marks {
  private of: Map<string, { t: number; slot: number }[]>;
  constructor(nodes: readonly string[], /** so many have to be left */ private least: 1 | 2 = 2, /** those that the pools are read from: they say which chain it is */ private pools: readonly string[] = ["pools"]) { this.of = new Map(nodes.map((n) => [n, []])); }
  /** the newest slot that counts, and when it was asked for */ newest(now: number): { t: number; slot: number } | undefined { const l = this.ones(now)[0]; return l && l.find((m) => m.slot === l.at(-1)!.slot); }
  note(node: string, asked: number, slot: number): void { this.of.set(node, [...(this.of.get(node) ?? []).filter((m) => m.t > asked - KEEP_MS), { t: asked, slot }].sort((a, b) => a.t - b.t)); }
  /** the same for a company that is asked at several nodes and has one voice: what one of them says does not count while another one was further on a moment ago */
  noteNewest(company: string, asked: number, slot: number): void { const l = this.of.get(company)?.at(-1); if (!l || slot >= l.slot || asked - l.t > SILENT_MS) this.note(company, asked, slot); }
  /** the nodes that count now, the newest slot first */
  private ones(now: number): { t: number; slot: number }[][] {
    const pools = this.pools.flatMap((n) => this.of.get(n)?.at(-1) ?? []).sort((a, b) => b.slot - a.slot)[0], l = [...this.of.values()].filter((x) => x.length && now - x.at(-1)!.t <= SILENT_MS && x.at(-1)!.t - x.find((m) => m.slot === x.at(-1)!.slot)!.t <= SILENT_MS && (!pools || Math.abs(x.at(-1)!.slot - pools.slot) <= CHAIN)).sort((a, b) => b.at(-1)!.slot - a.at(-1)!.slot);
    while (l.length > 3 - this.least && l[0]!.at(-1)!.slot - l[1]!.at(-1)!.slot > FAR) l.shift(); return l.length < this.least ? [] : l;
  }
  /** the latest moment after which this block was surely made; undefined: nobody can say */
  from(block: number, now: number): number | undefined {
    const said = this.ones(now).map((l) => { let at = -Infinity; for (const m of l) { if (m.slot + GAP > block) break; at = m.t; } return at; }), at = Math.min(...said); return Number.isFinite(at) ? at : undefined;
  }
}

export interface Heard extends Voice { /** when it was asked for */ asked: number }
/** The moment after which this word was surely made: never later than when it was asked for, for a time ahead of ours says nothing. `slow`: so far our clock may be behind (`SolPrices.slow`), and a time that others write counts as so much earlier. The pools' and Jupiter's time is that of their block and nothing else: the chain's clock may be ahead while a node stands still, and some seconds behind everywhere at once */
export function madeAfter(v: Heard, marks: Marks, now: number, slow: number): number | undefined { const at = !byBlock(v.id) ? v.at - slow : v.block === undefined ? undefined : marks.from(v.block, now); return at === undefined ? undefined : Math.min(at, v.asked); }

export interface OrderPrice { /** it is for every order that came before this */ at: number; px: number }
export function priceFor(all: readonly Heard[], marks: Marks, rule: Rule, now: number, /** nobody knows how good our clock is: no price */ slow: number | undefined): OrderPrice | undefined {
  if (slow === undefined || slow > SLOWEST_MS) return;
  // (the pools are as old as their block here too: a late clock of the chain does not take them out, a node that stands still does)
  if ("no" in decide(all.map((v) => (ofPools(v.id) ? { ...v, at: madeAfter(v, marks, now, slow) ?? -Infinity } : v)), rule, now)) return;
  const told = all.flatMap((v) => { const at = madeAfter(v, marks, now, slow); return at === undefined || now - at > SAID_BY_MS ? [] : [{ ...v, at }]; });
  for (const at of [...new Set(told.map((v) => v.at))].sort((a, b) => b - a)) { const v = decide(told.filter((x) => x.at >= at), rule, now); if (!("no" in v)) return { at, px: v.px }; }
  return;
}
