/**
 * rewrite/floors.ts — positions that no pool takes: of wallets that trade with the Core directly, and of seats whose pool has no money for them. The launch keeper takes nobody over, so they were closed only once they
 * were broke, and the market's loss buffer paid the last step (percolator#457).
 *
 * From percolator-lean rw/core-457 on, Op 13 also closes a position that is UNDER THE FLOOR: free money, its lock and its own unpaid gain are less than three fifths of its maintenance margin, at a young price. Anybody
 * may send it, it costs only the fee, what is left goes back to the owner. The refresh (Op 10) travels in the same transaction, always: without it Op 13 could close somebody whose gain in another market is not booked
 * yet. An older Core refuses it (118) and nothing happens; whoever is broke is closed by Op 12 as before.
 */
import { isOpen, mkt, type Mkt } from "./core.js";
import { youngAt } from "./plan.js";
import { STATUS, math, sideOfMarket, type Leg, type Portfolio } from "./vendor/core2/index.js";

const value = (m: Mkt, l: Leg): bigint => math.worth(sideOfMarket(m, l.side), l.rawBasis) * m.markPrice;
/** the largest of his positions that Op 13 closes. `after` = the portfolio as its refresh leaves it */
export function underFloor(after: Portfolio, markets: ReadonlyMap<string, Mkt>, served: (market: string) => boolean, slot: bigint): Leg | null {
  let best: { l: Leg; n: bigint } | null = null;
  for (const l of after.legs) {
    const m = markets.get(mkt(l)); if (!m || !isOpen(l) || !served(mkt(l)) || m.status !== STATUS.ACTIVE || !youngAt(m, slot) || after.capital + l.lockedMm + l.posPnl >= (l.cachedMm * 3n) / 5n) continue;
    const n = value(m, l); if (!best || n > best.n) best = { l, n };
  }
  return best?.l ?? null;
}
