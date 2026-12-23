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

/** What a transaction does on a market, as far as others there can notice (see Room). */
export type Use = "pays" | "books" | "draws" | "short" | "frontable";
export type Uses = Record<string, Use[]>;
/** a transaction of which only the accounts are known */
export const ANY_USE: readonly Use[] = ["pays", "books", "draws", "short", "frontable"];
/** Two transactions of ours may not do these on the same market. */
const CLASH: readonly (readonly [Use, Use])[] = [["short", "draws"], ["frontable", "pays"], ["frontable", "books"], ["frontable", "draws"]];
interface Step { p: PflState; markets: Map<string, MktState>; uses: Uses; /** where insurance pays a part */ fronted: string[] }

/**
 * What our own refreshes may still take out of the markets. Those of one plan are separate transactions and land in any order, and some of an earlier plan may still be on their way, so
 * each one has to pass, with nothing fronted by insurance, whichever of the others landed before it.
 *
 * What matters on a market is its slack = pool - booked gains. A loss paid in raises it, booking a gain lowers it, and paying a booked gain leaves it alone. Gains are paid while slack >= 0;
 * below that insurance fronts them if it can fill the gap. So the lowest slack anybody can meet is the one with every gain booked and no loss paid in, and on that one everybody is judged here.
 * Whoever is paid on it is paid in every order. That leaves the ones that pass without being paid:
 * - `short`: it books a gain that stays unpaid. The slack it leaves is below zero, so it may not meet anybody who counts on being paid (`draws`).
 * - `frontable`: it leaves a gain unpaid only because the gap is too large for the insurance. The gap is smaller before others have booked (`books`) or after others have paid in (`pays`).
 *   One that is paid there (`draws`) does not change the gap, but the pool it is judged on is no longer known once that one is on its way (`close`), and then the gap is not either.
 */
export class Room {
  readonly markets: Map<string, MktState>;
  private readonly used: Map<string, Set<Use>>;
  constructor(private readonly read: ReadonlyMap<string, MktState>, from?: Room) {
    this.markets = new Map([...(from?.markets ?? read)].map(([k, m]) => [k, cloneMkt(m)])); this.used = new Map([...(from?.used ?? [])].map(([k, u]) => [k, new Set(u)]));
  }
  copy(): Room { return new Room(this.read, this); }
  private note(k: string, uses: readonly Use[]): void { const u = this.used.get(k) ?? new Set<Use>(); for (const x of uses) u.add(x); this.used.set(k, u); }

  /** A transaction of ours that this read of the market does not show does this there. How much it takes out is not known, so unless it only pays in nobody else is planned to be paid from it. */
  close(market: string, uses: readonly Use[] = ANY_USE): void {
    const m = this.markets.get(market); if (!m) return;
    if (uses.some((u) => u === "books" || u === "draws")) this.markets.set(market, { ...m, realizedPool: 0n, insurance: 0n, maxFrontBps: 0n }); this.note(market, uses);
  }

  /** The refresh of these slots of `p`, in this order, in one transaction, on what is left. null = it is refused, or insurance would front a gain and `front` does not allow that. */
  step(p: PflState, order: readonly number[], slot: bigint, front = false): Step | null {
    const x = clonePfl(p), next = new Map<string, MktState>(), uses: Uses = {}, fronted: string[] = [];
    for (const index of order) {
      const l = x.legs.find((y) => y.index === index), k = l?.market, m = l && (next.get(l.market) ?? this.markets.get(l.market)); if (!l || !m || !k) return null;
      const after = cloneMkt(m), r = simSettleLeg(after, x, l, slot, false); if (!r.ok || (r.fronted > 0n && !front)) return null; if (r.fronted > 0n) fronted.push(k);
      const f = this.read.get(k)!, unpaid = l.posPnl > 0n, u = (uses[k] ??= []);
      if (r.loss > 0n) u.push("pays"); if (r.gain > 0n) u.push("books"); if (r.realized > 0n) u.push("draws");
      if (unpaid && r.gain > 0n) u.push("short"); if (unpaid && f.maxFrontBps > 0n && f.insurance + f.insFronted > 0n) u.push("frontable");
      next.set(k, r.loss > 0n ? { ...m, realizedPool: after.realizedPool < m.realizedPool ? after.realizedPool : m.realizedPool, totalPosPnl: after.totalPosPnl > m.totalPosPnl ? after.totalPosPnl : m.totalPosPnl } : after);
    }
    return { p: x, markets: next, uses, fronted };
  }
  /** would these uses change what a transaction counted here finds, or the other way round? */
  clash(uses: Uses): boolean { return Object.entries(uses).some(([k, L]) => { const u = this.used.get(k); return !!u && CLASH.some(([a, b]) => (L.includes(a) && u.has(b)) || (L.includes(b) && u.has(a))); }); }
  /** Insurance pays a part of it on a market where somebody counted here is paid too. Alone each might find enough in the pool, so together they would make insurance front, whichever lands first. */
  shorts(t: Step): boolean { return t.fronted.some((k) => this.used.get(k)?.has("draws")); }
  /** count it, and `p` with it */
  add(p: PflState, t: Step): Uses { for (const [k, u] of Object.entries(t.uses)) this.note(k, u); for (const [k, m] of t.markets) this.markets.set(k, m); Object.assign(p, t.p); return t.uses; }
  /** Plan it if it holds next to everything counted here. null = it does not, and nothing is changed. */
  take(p: PflState, order: readonly number[], slot: bigint): Uses | null { const t = this.step(p, order, slot); return t && !this.clash(t.uses) ? this.add(p, t) : null; }
}
