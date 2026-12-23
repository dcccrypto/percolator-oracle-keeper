/** Which other legs of a portfolio to refresh so that one losing leg of it can pay its loss (RefreshLeg reverts 107 while it cannot). */
import { SIDE, STATUS, cloneMkt, clonePfl, simSettleLeg, type LegState, type MktState, type PflState } from "./vendor/percolator-cli/lean/index.js";

/** The slots of closed legs whose pending gain a refresh pays out now, from what the market has taken in (nothing fronted by insurance). */
export const collectable = (p: PflState, markets: ReadonlyMap<string, MktState>, slot: bigint): LegState[] => p.legs.filter((l) => {
  const m = markets.get(l.market);
  if (l.side !== SIDE.FLAT || l.posPnl === 0n || !m || m.marketId !== l.marketId || m.status !== STATUS.ACTIVE) return false;
  const r = simSettleLeg(cloneMkt(m), clonePfl(p), { ...l }, slot, false);
  return r.ok && r.realized > 0n && r.fronted === 0n;
});

/**
 * The markets to refresh first, in this order, and then the leg itself; [] = it can pay as it is; null = no choice of refreshes makes it pay.
 *
 * No list of what counts as cash: the settlement simulation says by how much each refresh changes the free capital. That is max(X, -capital) with an X that depends neither on the capital
 * nor on the other refreshes (each slot is on its own market), so the slots with X > 0 together give the most there can be, and only that amount decides whether the leg can pay.
 * The largest first gives the fewest refreshes. Closed legs with a pending gain count too: the program refreshes them like any other.
 * A refresh in which insurance would front a gain is never part of it, the leg's own included.
 */
export function settlePath(p: PflState, legIndex: number, markets: ReadonlyMap<string, MktState>, slot: bigint): string[] | null {
  const refresh = (x: PflState, index: number): boolean => {
    const l = x.legs.find((y) => y.index === index)!, m = markets.get(l.market);
    if (!m || m.marketId !== l.marketId || (m.status !== STATUS.ACTIVE && m.status !== STATUS.WINDDOWN)) return false;
    const r = simSettleLeg(cloneMkt(m), x, l, slot, false);
    return r.ok && r.fronted === 0n;
  };
  const pays = (x: PflState) => refresh(clonePfl(x), legIndex);
  const more = (l: LegState) => { const x = clonePfl(p); return refresh(x, l.index) ? x.capital - p.capital : 0n; };
  if (pays(p)) return [];
  const helps = p.legs.filter((l) => l.index !== legIndex && (l.side !== SIDE.FLAT || l.posPnl > 0n)).map((l) => ({ l, by: more(l) })).filter((x) => x.by > 0n)
    .sort((a, b) => (a.by > b.by ? -1 : a.by < b.by ? 1 : a.l.index - b.l.index));
  const x = clonePfl(p), out: string[] = [];
  for (const { l } of helps) { refresh(x, l.index); out.push(l.market); if (pays(x)) return out; }
  return null;
}
