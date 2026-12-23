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

/**
 * What our own refreshes may still take out of the markets. Those of one plan are separate transactions and land in any order, and some of an earlier plan may still be on their way, so
 * each one has to hold with all, some and none of the others done before it:
 * - a gain it books or takes out counts at once, what a loser pays in never does;
 * - a gain that stays unpaid may sit on a market whose insurance could front it only while nothing else of ours pays in there (a payment can bring the pool into the range where fronting begins).
 */
export class Room {
  readonly markets: Map<string, MktState>;
  private readonly paidIn = new Set<string>(); private readonly unpaid = new Set<string>();
  constructor(private readonly read: ReadonlyMap<string, MktState>) { this.markets = new Map([...read].map(([k, m]) => [k, cloneMkt(m)])); }

  /** a transaction of ours that no read shows yet uses this market: nobody is planned to be paid from it. Losers can still pay in. */
  close(market: string): void { const m = this.markets.get(market); if (m) { this.markets.set(market, { ...m, realizedPool: 0n, insurance: 0n, maxFrontBps: 0n }); this.paidIn.add(market); } }

  /** Plan the refresh of these slots of `p`, in this order, in one transaction. false = it might be refused or fronted next to the others, and nothing is changed. `always`: it is sent whatever this says and only counted. */
  take(p: PflState, order: readonly number[], slot: bigint, always = false): boolean {
    const x = clonePfl(p), next = new Map<string, MktState>(), pays: string[] = [], waits: string[] = [];
    for (const index of order) {
      const l = x.legs.find((y) => y.index === index), m = l && (next.get(l.market) ?? this.markets.get(l.market)); if (!l || !m) return false;
      const after = cloneMkt(m), r = simSettleLeg(after, x, l, slot, false); if (!r.ok || (r.fronted > 0n && !always)) return false;
      if (r.loss > 0n) pays.push(l.market);
      const f = this.read.get(l.market)!; if (l.posPnl > 0n && f.maxFrontBps > 0n && f.insurance + f.insFronted > 0n) waits.push(l.market);
      next.set(l.market, r.loss > 0n ? { ...m, realizedPool: after.realizedPool < m.realizedPool ? after.realizedPool : m.realizedPool, totalPosPnl: after.totalPosPnl > m.totalPosPnl ? after.totalPosPnl : m.totalPosPnl } : after);
    }
    if (!always && (pays.some((k) => this.unpaid.has(k)) || waits.some((k) => this.paidIn.has(k)))) return false;
    for (const k of pays) this.paidIn.add(k); for (const k of waits) this.unpaid.add(k); for (const [k, m] of next) this.markets.set(k, m);
    Object.assign(p, x); return true;
  }
}
