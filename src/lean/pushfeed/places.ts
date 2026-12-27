/**
 * Who has a place: the one rule, for all tokens of a price robot. Nothing else decides who is served.
 *
 * A place is HELD. Who has one keeps it until its feed is no longer awake (and a feed whose market has positions is awake), whatever others come, cost, open or close, and however long they wait: nobody's place is worked out again.
 * Only places that are free are given out: to those that wait with positions (they had a place once), then to who has been awake for longest, and only to who fits.
 * So that nobody has to leave when it turns out what a token costs, its place is given at the most that it can cost, until two providers have said what its pools are.
 *
 * A robot without a store does not know who had a place (`fresh`). Whoever has positions had one, and they all fitted together: they come first, and are let in at the least that they can cost. Every robot that starts so finds the same.
 * Of those that have a place somebody leaves only when all together are surely more than `most`: the settings were changed, or at a fresh start there were more with positions than fit. Then it is who got theirs last; a launch market never.
 */
export interface Most { tokens: number; accounts: number }
/** a feed that is awake; `pos`: its market has open positions; `since`: unix s from when it has been awake */
export interface Awake { f: string; pos: boolean; since: number }
export interface Rule { most: Most; /** always served, there or not: the launch markets */ first: string[]; /** the accounts of its pools, at least and at most (the same once they are known); undefined = this feed is not there */ cost(f: string): [number, number] | undefined }

export class Places {
  /** who has a place, in the order in which they were given, and the accounts kept for each: this is what the store holds */
  held = new Map<string, number>(); fresh = true;
  constructor(private o: Rule, /** the largest cost there is */ private dearest: number) {}
  /** a place never costs more than what was kept for it, unless it is known to */
  private cost(f: string): [number, number] { const [lo, hi] = this.o.cost(f) ?? [this.dearest, this.dearest]; return [lo, Math.max(lo, Math.min(hi, this.held.get(f) ?? Infinity))]; }

  /** who is served, in the order of their places; `waiting` = who gets, in this order, what is free */
  seats(waiting: Awake[] = []): { served: string[]; taken: number; accounts: number } {
    const { most, first } = this.o, served = [...first]; let least = 0, kept = 0; for (const f of first) { const [lo, hi] = this.cost(f); least += lo; kept += hi; }
    const take = (f: string, sure: boolean) => { const [lo, hi] = this.cost(f); if (served.length >= most.tokens || (sure ? kept + hi : least + lo) > most.accounts) return; served.push(f); least += lo; kept += hi; };
    for (const f of this.held.keys()) if (!first.includes(f)) take(f, false);
    for (const w of waiting) take(w.f, !(this.fresh && w.pos));
    return { served, taken: served.length, accounts: Math.min(kept, most.accounts) };
  }
  /** After a look at all markets: takes back the places of those that are not awake, and gives out what is free. `whole`: the robot has read everything once, so from now on places are held */
  give(awake: Awake[], whole: boolean): void {
    if (this.fresh) this.held.clear();
    const on = new Set(awake.map((a) => a.f)); for (const f of [...this.held.keys()]) if (!on.has(f) && !this.o.first.includes(f)) this.held.delete(f);
    const waiting = awake.filter((a) => !this.held.has(a.f) && !this.o.first.includes(a.f)).sort((a, b) => Number(b.pos) - Number(a.pos) || a.since - b.since || (a.f < b.f ? -1 : 1));
    this.held = new Map(this.seats(waiting).served.flatMap((f) => (this.o.cost(f) ? [[f, this.cost(f)[1]]] : []))); if (whole) this.fresh = false;
  }
}
