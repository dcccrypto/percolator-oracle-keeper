/**
 * saver/purse.ts — the most that a worker pays above the lowest fee, whatever the reason: `day` lamports a day, and never more than half a day's worth at once.
 *
 * Why a limit, when a rule already says who is offered more: each such rule had a hole that a stranger with little money found (the reviews of 27 Dec: 47, 97 and 24 SOL a day). This one does not ask why.
 * What it can cost: on a chain that takes nothing at the lowest fee, somebody who has emptied it before makes work wait. So the lower half is kept for work with REAL money behind it; a stranger has to put as much into a pool, again and again, to get at that.
 * It is taken before anything is sent, and given back only when the first node that was asked refused, for then nobody has the transaction. It belongs to the node and not to the worker, so a worker that begins anew finds it as it was. A process that starts has the lower half, for real money only.
 */
import type { Clock } from "./nodes.js";

/** money at stake from which on the lower half may be used, in millionths of a dollar */ export const REAL = 100_000_000n;
const DAY_MS = 86_400_000;

export class Purse {
  private had: number; private ms: number;
  constructor(private readonly day: number, private readonly clock: Pick<Clock, "now">) { this.had = this.most / 2; this.ms = clock.now(); }
  /** what fits into it */ get most(): number { return this.day / 2; }
  /** what is in it now */ get left(): number { const t = this.clock.now(); this.had = Math.min(this.most, this.had + (Math.max(0, t - this.ms) * this.day) / DAY_MS); this.ms = t; return this.had; }
  /** takes `cost` out, if there is so much for work with so much at stake */ take(cost: number, stake: bigint): boolean { if (cost > this.left - (stake >= REAL ? 0 : this.most / 2)) return false; this.had -= cost; return true; }
  back(cost: number): void { this.had = Math.min(this.most, this.left + cost); }
}
