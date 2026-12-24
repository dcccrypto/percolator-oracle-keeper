/**
 * rewrite/turns.ts — whose turn it is among traders in trouble of one class, when more wait than one round can serve. Pure.
 *
 * Anybody can make a crowd of small positions that are in trouble in every round, and anybody can make one transaction about a trader fail (he takes a piece over just before us, or pays a dollar in).
 * So neither may decide alone: the money at stake does, and a refusal puts nobody behind the others for longer than REST rounds.
 */
export interface Waits { /** on a market of the manifest */ own: boolean; broke: boolean; /** what is at stake for him on the markets of his class (plan.ts `stake`) */ lack: bigint; /** the market it is counted on */ market: string; key: string }
interface Mark { fails: number; round: number }
/** how many rounds a trader stands behind the others after so many refusals in a row: after the first one none, because one refusal says nothing about the next try */
export const REST = [0, 0, 1, 2] as const;

export class Turns {
  private readonly marks = new Map<string, Mark>(); private readonly rounds = [0, 0];
  /** a round begins in which this class is served */
  next(own: boolean): void { this.rounds[own ? 0 : 1]++; }
  refused(key: string, own: boolean): void { const m = this.marks.get(key); this.marks.set(key, { fails: (m?.fails ?? 0) + 1, round: this.rounds[own ? 0 : 1] }); }
  /** something of ours worked, or he is out of trouble */
  done(key: string): void { this.marks.delete(key); }
  rests(x: Pick<Waits, "key" | "own">): boolean { const m = this.marks.get(x.key); return !!m && this.rounds[x.own ? 0 : 1] - m.round <= REST[Math.min(m.fails, REST.length - 1)]; }
  /** ours first; who rests stands behind; then broke ones, then by what is missing. And the first of every market before the second of any, so that no market's crowd keeps the others out */
  order<T extends Waits>(all: readonly T[]): T[] {
    const list = all.map((x) => ({ x, rests: this.rests(x) })).sort((a, b) => Number(b.x.own) - Number(a.x.own) || Number(a.rests) - Number(b.rests) || Number(b.x.broke) - Number(a.x.broke) || (a.x.lack > b.x.lack ? -1 : a.x.lack < b.x.lack ? 1 : 0)), at = new Map<string, number>();
    return list.map((q) => { const n = at.get(q.x.market) ?? 0; at.set(q.x.market, n + 1); return { ...q, n }; }).sort((a, b) => Number(b.x.own) - Number(a.x.own) || a.n - b.n).map((q) => q.x);
  }
}
