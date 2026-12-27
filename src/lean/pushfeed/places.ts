/**
 * Who has a place: the one rule, for all tokens of a price robot. Nothing else decides who is served.
 *
 * A place is HELD. Who has one keeps it until its feed is no longer awake (and a feed whose market has positions is awake), whatever others come, cost, open or close, and however long they wait: nobody's place is worked out again.
 * Only places that are free are given out: to those that wait with positions (they had a place once), then to who has been awake for longest, and only to who fits.
 * So that nobody has to leave when it turns out what a token costs, its place is given at the most that it can cost, until two providers have said what its pools are.
 *
 * A robot without a store does not know who had a place (`fresh`). Whoever has positions had one, and they all fitted together: they come first, and are let in at the least that they can cost. Every robot that starts so finds the same.
 * Until it has read every market it holds nothing, and gives nothing to somebody who is not known to have positions: somebody who has some may still be missing. That it has read them all is for the caller to say (user-feeds.ts, `checkMarkets`).
 * Of those that have a place somebody leaves only when all together are surely more than `most`: the settings were changed, or at a fresh start there were more with positions than fit. Then it is who got theirs last; a launch market never.
 */
export interface Most { tokens: number; accounts: number }
/** a feed that is awake; `pos`: its market has open positions; `since`: unix s from when it has been awake */
export interface Awake { f: string; pos: boolean; since: number }
export interface Rule { most: Most; /** always served, there or not: the launch markets */ first: string[]; /** the accounts of its pools, at least and at most (the same once they are known); undefined = this feed is not there */ cost(f: string): [number, number] | undefined }

export class Places {
  /** who has a place, in the order in which they were given: this is what the store holds */
  held: string[] = []; fresh = true;
  constructor(private o: Rule, /** the largest cost there is */ private dearest: number) {}

  /** who is served, in the order of their places; `waiting` = who gets, in this order, what is free */
  seats(waiting: Awake[] = []): { served: string[]; taken: number; accounts: number } {
    const { most, first } = this.o, served = [...first]; let least = 0, kept = 0;
    const cost = (f: string) => this.o.cost(f) ?? [this.dearest, this.dearest] as const; for (const f of first) { const [lo, hi] = cost(f); least += lo; kept += hi; }
    const take = (f: string, sure: boolean) => { const [lo, hi] = cost(f); if (served.length >= most.tokens || (sure ? kept + hi : least + lo) > most.accounts) return; served.push(f); least += lo; kept += hi; };
    for (const f of this.held) if (!first.includes(f)) take(f, false);
    for (const w of waiting) take(w.f, !(this.fresh && w.pos));
    return { served, taken: served.length, accounts: Math.min(kept, most.accounts) };
  }
  /** do all of these have a place together, at the most that they can cost? */
  fit(all: string[]): boolean { const { most, first } = this.o, l = new Set([...first, ...all]); let n = 0; for (const f of l) n += this.o.cost(f)?.[1] ?? this.dearest; return l.size <= most.tokens && n <= most.accounts; }
  /**
   * Takes back the places of those that are not among `awake`, and gives out what is free.
   * Without a store: `open`: every market has been read, or all there are fit together; until then nobody gets anything who is not known to have positions, for somebody who has some may still be missing. `whole`: every market has been read twice, so from now on places are held; until then the list is made anew each time
   */
  give(awake: Awake[], whole: boolean, open = whole): void {
    const on = new Set(awake.map((a) => a.f)), { first } = this.o; this.held = this.fresh ? [] : this.held.filter((f) => on.has(f) || first.includes(f));
    const has = new Set([...first, ...this.held]), waiting = awake.filter((a) => !has.has(a.f) && (a.pos || open || !this.fresh)).sort((a, b) => Number(b.pos) - Number(a.pos) || a.since - b.since || (a.f < b.f ? -1 : 1));
    this.held = this.seats(waiting).served; if (whole) this.fresh = false;
  }
}
