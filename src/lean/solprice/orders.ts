/**
 * The price of SOL for one order: only what was said after the order had come, and nothing that is old. Pure. ORDERS.md beside this file says why.
 *
 * The robot's rule (`decide`) takes words of the last 10 s. Whoever sends an order could know a newer price than those. So here a word counts from a moment after which it was surely made (`from`), and an order that came
 * before that moment may have the price. The rule is asked twice: of all that was said, as the robot does, and of the newest words alone. Both have to say yes, and the second one makes the number.
 */
import { decide, type Rule, type Voice } from "./decide.ts";

/** ms: the oldest word in a price may be so old when a server signs (mn-freelook-root-1230/SIZE.md: nothing to win with 4 s, with 10 s there is). The servers hold to it (`maxAgeMs`) */
export const MOST_AGE_MS = 4_000;
/** a server needs a moment to sign, so a price that is older than this is not said at all */
export const SAID_BY_MS = 3_000;
/** slots: an honest node names a slot that is 0 to 3 behind the newest one (../price/index.ts) */
export const GAP = 3;
/** marks that are kept: what is older makes no price anyway */
const KEEP_MS = 30_000;

/**
 * Which slot each of this home's nodes named, and when it was asked: so a block gets a time that no clock of others has a part in. Each node says after which moment the block was made; the middle one of them counts (of four the lower).
 * So one of three that is late, stands still, is away or names a slot of the future changes nothing, and a node that has said nothing yet counts as one that knows nothing.
 */
export class Marks {
  private of: Map<string, { t: number; slot: number }[]>;
  constructor(nodes: readonly string[]) { this.of = new Map(nodes.map((n) => [n, []])); }
  note(node: string, asked: number, slot: number): void { this.of.set(node, [...(this.of.get(node) ?? []).filter((m) => m.t > asked - KEEP_MS), { t: asked, slot }].sort((a, b) => a.t - b.t)); }
  /** the latest moment after which this block was surely made; undefined: nobody can say */
  from(block: number): number | undefined {
    const said = [...this.of.values()].map((l) => { let at = -Infinity; for (const m of l) { if (m.slot + GAP > block) break; at = m.t; } return at; }).sort((a, b) => a - b), at = said[(said.length - 1) >> 1]; return at === undefined || at === -Infinity ? undefined : at;
  }
}

export interface Heard extends Voice { /** when it was asked for */ asked: number }
/** The moment after which this word was surely made: never later than when it was asked for, for a time ahead of ours says nothing. The pools' and Jupiter's time is that of their block and nothing else: the chain's clock may be ahead while a node stands still, and some seconds behind everywhere at once */
export function madeAfter(v: Heard, marks: Marks): number | undefined { const at = v.id !== "jupiter" && v.id !== "pools" ? v.at : v.block === undefined ? undefined : marks.from(v.block); return at === undefined ? undefined : Math.min(at, v.asked); }

export interface OrderPrice { /** it is for every order that came before this */ at: number; px: number }
export function priceFor(all: readonly Heard[], marks: Marks, rule: Rule, now: number): OrderPrice | undefined {
  // (the pools are as old as their block here too, or a late clock of the chain would take them out)
  if ("no" in decide(all.map((v) => (v.id === "pools" ? { ...v, at: Math.max(v.at, madeAfter(v, marks) ?? v.at) } : v)), rule, now)) return;
  const told = all.flatMap((v) => { const at = madeAfter(v, marks); return at === undefined || now - at > SAID_BY_MS ? [] : [{ ...v, at }]; });
  for (const at of [...new Set(told.map((v) => v.at))].sort((a, b) => b - a)) { const v = decide(told.filter((x) => x.at >= at), rule, now); if (!("no" in v)) return { at, px: v.px }; }
  return;
}
