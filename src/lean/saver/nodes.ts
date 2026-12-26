/**
 * saver/nodes.ts — asks the nodes. There is no budget and no memory of what a node refused: a request that fails, stays silent or gives an answer that is not good goes to the next node, and after all of them
 * round again with a growing pause. The first good answer counts. When none is good before the time is up, the best of the others is given back, or the last error is thrown.
 */
import type { Connection } from "@solana/web3.js";

export interface Clock { now(): number; sleep(ms: number): Promise<void> }
export const realClock: Clock = { now: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** a node that says nothing for so long: the next one is asked too */ const SILENT_MS = 1_200;
/** pause before the same nodes are asked once more; it doubles, up to MOST_PAUSE_MS */ const PAUSE_MS = 250, MOST_PAUSE_MS = 1_000;

export class Nodes {
  /** the node that gave the last good answer: it is asked first */ first = 0;
  /** requests made, by method */ readonly calls: Record<string, number> = {}; asked = 0;
  constructor(readonly list: readonly Connection[], readonly clock: Clock) { if (!list.length) throw new Error("no node"); }

  ask<T>(method: string, f: (c: Connection) => Promise<T>, o: { /** give up after */ ms: number; good?: (x: T) => boolean; /** start so many nodes further on */ skip?: number }): Promise<T> {
    const { clock, list } = this, end = clock.now() + o.ms; let n = 0, done = false, over = false, spare: { x: T } | null = null, last: unknown = new Error(`${method}: no answer within ${o.ms} ms`);
    return new Promise<T>((yes, no) => {
      const finish = () => { if (done || !over) return; done = true; if (spare) yes(spare.x); else no(last); };
      void clock.sleep(o.ms).then(() => { over = true; finish(); });
      const go = (): void => {
        if (done || over) return; const i = (this.first + (o.skip ?? 0) + n) % list.length; n++; this.asked++; this.calls[method] = (this.calls[method] ?? 0) + 1;
        let moved = false; const next = (): void => { if (moved || done) return; moved = true; const pause = n % list.length ? 0 : Math.min(MOST_PAUSE_MS, PAUSE_MS * 2 ** (n / list.length - 1)); if (!pause) go(); else if (clock.now() + pause < end) void clock.sleep(pause).then(go); };
        Promise.resolve().then(() => f(list[i])).then((x) => { if (done) return; if (o.good && !o.good(x)) { spare = { x }; next(); return; } done = true; if (!o.skip) this.first = i; yes(x); }, (e) => { last = e; next(); });
        void clock.sleep(SILENT_MS).then(next);
      };
      go();
    });
  }
}
