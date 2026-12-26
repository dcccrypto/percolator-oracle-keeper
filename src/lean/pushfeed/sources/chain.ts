/**
 * Where mainnet is, for all that the price robots read there: how old a reading of a pool is, and a trade that Jupiter tells. The rule is the feed's (slot-line.ts): what two of the voices say. The voices: every pool
 * node (pool-nodes.ts) and Jupiter, which names the slot of SOL's last trade.
 */
import { Agreed, NODE_LAG_SLOTS } from "./slot-line.ts";

/** mainnet on 25 and 26 Dec 2026: 210 to 226 ms (it was 400 before). Only until the pace has been seen for PACE_MS */
export const SLOT_MS = 216;
const PACE_MS = 60_000;
/** the robots ask every 10 s: a voice counts until the second question after its last word */
export const ROBOT_VOICE_MS = 25_000;
export class Chain {
  /** how long a slot takes now: a day of 216 ms slots read as 400 makes everything twice as old as it is, and the other way round it looks too young */
  slotMs = SLOT_MS;
  private line = new Agreed(() => this.slotMs, NODE_LAG_SLOTS, ROBOT_VOICE_MS); private pace?: { slot: number; t: number };
  get top(): { slot: number; t: number } | undefined { return this.line.top; }
  /** false = not believed; undefined = not settled yet */
  hear(slot: number, t: number, who: string): boolean | undefined {
    const ok = this.line.hear(slot, t, who), top = this.top, p = this.pace; if (!top) return ok;
    if (!p) this.pace = top; else if (top.t - p.t >= PACE_MS) { const ms = (top.t - p.t) / (top.slot - p.slot); if (ms >= 150 && ms <= 600) this.slotMs = ms; this.pace = top; }
    return ok;
  }
  /** when the chain was at `slot` (ms). While it stands still that does not move: what was read then gets old. undefined = nobody knows where the chain is */
  timeOf(slot: number): number | undefined { const top = this.top; return top && top.t - (top.slot - slot) * this.slotMs; }
}
