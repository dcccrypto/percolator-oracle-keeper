/**
 * saver/nodes.ts — asks nodes. The first of the list is the worker's own (lanes.ts): what is so is only asked of that one. Where the answer does not have to be believed (a transaction, a blockhash) the others are asked after it. Lists are for the own node too: one that lies would have the others make them all day.
 * There is no memory of what a node refused, and no budget but the helper's meter: a request that fails, stays silent or gives an answer that is not good is asked again, with a growing pause after each round.
 * The first good answer counts. When none is good before the time is up, the last of the others is given back, or the last error is thrown.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Connection } from "@solana/web3.js";

export interface Clock { now(): number; sleep(ms: number): Promise<void> }
export const realClock: Clock = { now: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** a node that says nothing for so long: the next one is asked too */ const SILENT_MS = 1_200;
/** pause before the same nodes are asked once more; it doubles, up to MOST_PAUSE_MS */ const PAUSE_MS = 250, MOST_PAUSE_MS = 1_000;

/** what closes ask for, and whatever that leads to, goes before a round (see Meter) */ export const forCloses = new AsyncLocalStorage<true>();

/** The one door through which every request of a process leaves, each repeated one too. `rate` a minute come in and at most `most` are kept, so in any m minutes no more than `most + rate * m` go out, whoever asked and why. The last `kept` are only for closes.
 * It belongs to the process: a worker begun anew finds what the one before left. A clock that stands gives nothing, one that jumps ahead no more than `most`, one that goes back nothing until it is where it was */
export class Meter {
  private left: number; private at: number;
  constructor(private readonly clock: Clock, readonly rate: number, readonly most: number, readonly kept = 0) { this.left = most; this.at = clock.now(); }
  /** waits until one may go; false: `over` came first, and none was taken */
  async pass(first: boolean, over: () => boolean): Promise<boolean> {
    for (const need = first ? 1 : 1 + this.kept; ; ) {
      const t = this.clock.now(); if (t > this.at) { this.left = Math.min(this.most, this.left + ((t - this.at) * this.rate) / 60_000); this.at = t; }
      if (over()) return false; if (this.left >= need) { this.left--; return true; } await this.clock.sleep(Math.ceil(((need - this.left) * 60_000) / this.rate));
    }
  }
}
/** the helper's: at most 1.75 times its rate in any minute, and 1.35 times in any five */ export const helperMeter = (clock: Clock, perMin: number): Meter => new Meter(clock, 1.25 * perMin, perMin / 2, perMin / 6);

export class Nodes {
  /** requests made, by method */ readonly calls: Record<string, number> = {}; asked = 0; /** how long the slowest answers of late took, by method: one that is only slow is not asked twice */ private readonly takes: Record<string, number> = {}; /** and those of them that closes made */ forCloses = 0;
  constructor(readonly list: readonly Connection[], readonly clock: Clock, private readonly meter?: Meter) { if (!list.length) throw new Error("no node"); }

  ask<T>(method: string, f: (c: Connection) => Promise<T>, o: { /** give up after */ ms: number; good?: (x: T) => boolean; /** errors after which it is not asked again */ no?: (e: unknown) => boolean; /** any node will do; begin so many after our own */ skip?: number; /** this one alone (0: our own) */ node?: number; /** closes may be waiting for it too */ first?: boolean }): Promise<T> {
    const { clock, meter } = this, first = o.first || forCloses.getStore() === true, list = o.skip === undefined ? [this.list[o.node ?? 0]] : this.list; let end = Infinity, n = 0, done = false, over = false, spare: { x: T } | null = null, last: unknown = new Error(`${method}: no answer within ${o.ms} ms`);
    return new Promise<T>((yes, no) => {
      const finish = () => { if (done || !over) return; done = true; if (spare) yes(spare.x); else no(last); };
      /* (the time that it has begins when the first one has left) */ const begin = (): void => { end = clock.now() + o.ms; void clock.sleep(o.ms).then(() => { over = true; finish(); }); }; if (!meter) begin();
      const go = async (): Promise<void> => {
        if (done || over || (meter && !(await meter.pass(first, () => done || over)))) return; if (end === Infinity) begin(); const i = ((o.skip ?? 0) + n) % list.length; n++; this.asked++; if (forCloses.getStore()) this.forCloses++; this.calls[method] = (this.calls[method] ?? 0) + 1;
        let moved = false; const next = (): void => { if (moved || done) return; moved = true; const pause = n % list.length ? 0 : Math.min(MOST_PAUSE_MS, PAUSE_MS * 2 ** (n / list.length - 1)); if (!pause) void go(); else if (clock.now() + pause < end) void clock.sleep(pause).then(go); };
        const sent = clock.now(); Promise.resolve().then(() => f(list[i])).then((x) => { this.takes[method] = Math.max(clock.now() - sent, 0.9 * (this.takes[method] ?? 0)); if (done) return; if (o.good && !o.good(x)) { spare = { x }; next(); return; } done = true; yes(x); }, (e) => { last = e; if (!o.no?.(e)) next(); else if (!done) { done = true; no(e); } });
        void clock.sleep(meter && list.length === 1 ? Math.max(SILENT_MS, Math.min(0.6 * o.ms, 1.25 * (this.takes[method] ?? 0))) : SILENT_MS).then(next);
      };
      void go();
    });
  }
}
