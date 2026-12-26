/**
 * rewrite/undone.ts — is the work done? What is due stands on chain: a seat below the line, a winner of a pool past its stop, a forced close that can be filled, a side that is too large, units that are worth nothing, a mark
 * that does not follow. As long as a thing is due its clock runs, and it only stops when the chain shows that it is done. So health tells of results: it does not matter why nothing happened (the node refuses to send, the
 * program refuses, transactions get lost, the keeper does not know the pool). The names are those of the price servers' own check (percolator-lean orders-server/silent.ts), which reads the chain itself.
 */
export interface Due { /** kind/address: under, winner, forced (a portfolio), two, dead, mark, pool (a market), read (any account that a round needs) */ what: string; market: string; /** when this changes, something was done and the clock starts again (the mark) */ at?: bigint; /** next to nothing is at stake (seats under $10, a market with next to no positions): told, but no reason for code 2 */ small?: boolean }
export interface Waiting extends Due { ms: number; slots: number }
/** Waited longer than this: not done. It may have been due since the read before the one that shows it, so its clock starts there (BACK_MS before at most, a crowded node makes the pauses longer): health knows within 15 s */
export const UNDONE_MS = 12_000;
const BACK_MS = 5_000, BACK_SLOTS = 12;
const TEXT: Record<string, string> = { under: "below the line of their pool and still open", winner: "win from a pool that is past its stop and are not marked", forced: "marked, and could have been closed", two: "a side is worth more than half of its pool", dead: "every order is refused: units that are worth nothing are not cleared", mark: "the mark does not follow the price", pool: "there are positions, and the pool is not known", read: "accounts that no answer has in it: what is due there does not show" };

export class Undone {
  private since = new Map<string, Due & { ms: number; slot: number }>(); /** the last read */ private last: { ms: number; slot: number } | null = null;
  /** all that is due now, after a read */
  note(due: readonly Due[], ms: number, slot: number): void { const was = this.since, l = this.last, from = { ms: Math.max(l?.ms ?? ms, ms - BACK_MS), slot: Math.min(slot, Math.max(l?.slot ?? slot, slot - BACK_SLOTS)) }; this.last = { ms, slot }; this.since = new Map(due.map((x) => { const y = was.get(x.what); return [x.what, y && y.at === x.at ? { ...y, slot: Math.min(y.slot, slot), small: x.small } : { ...x, ...from }]; })); }
  /** what has waited too long, the longest first */
  late(ms: number, slot: number, most = UNDONE_MS): Waiting[] { return [...this.since.values()].filter((x) => ms - x.ms >= most).map((x) => ({ what: x.what, market: x.market, ...(x.small ? { small: true } : {}), ms: ms - x.ms, slots: Math.max(0, slot - x.slot) })).sort((a, b) => b.ms - a.ms); }
  /** one line for each kind */
  static say(late: readonly Waiting[], name: (market: string) => string): string[] {
    const by = new Map<string, Waiting[]>(); for (const x of late) { const k = x.what.slice(0, x.what.indexOf("/")); by.set(k, [...(by.get(k) ?? []), x]); }
    return [...by].map(([k, l]) => `NOT DONE for ${Math.round(l[0].ms / 1000)} s: ${l.length} ${TEXT[k] ?? k} (first ${name(l[0].market)} ${l[0].what.slice(k.length + 1, k.length + 7)}…)`);
  }
}
