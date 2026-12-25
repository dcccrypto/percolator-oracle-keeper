/** for tests: one takeover of one position with the plan of the keeper (`serve`), as [refresh the taker, refresh the loser, takeover] */
import { marketsOf, simulateRefresh, type MarketKey, type Portfolio } from "../vendor/core2/index.js";
import { freeCapital, serve, type Markets } from "../plan.js";
export type Planned = { ok: true; contracts: bigint; ask: bigint; full: boolean; units: bigint; fee: bigint; refresh: { who: "loser" | "taker"; markets: MarketKey[] }[]; passed: MarketKey[] } | { ok: false; why: string };
export function planTakeover(loser: Portfolio, market: string, taker: Portfolio, markets: Markets, slot: bigint, o: { safetyBps?: bigint; most?: bigint } = {}): Planned {
  const refresh: { who: "loser" | "taker"; markets: MarketKey[] }[] = []; let t = taker, mk = markets; if (taker.legs.length) { const r = simulateRefresh(taker, markets, slot); if (!r.ok) return { ok: false, why: r.reason }; refresh.push({ who: "taker", markets: marketsOf(taker) }); t = r.portfolio; mk = r.markets; }
  const x = serve(loser, [{ market, ...(o.most === undefined ? {} : { most: o.most }) }], t, mk, slot, (freeCapital(t) * (o.safetyBps ?? 0n)) / 10_000n); if (!x.ok) return { ok: false, why: x.why }; const [a] = x.takes; let passed: MarketKey[] = [];
  for (const s of x.steps) if (s.op === "refresh") refresh.push({ who: s.who, markets: s.markets }); else passed = s.markets; return { ok: true, contracts: a.contracts, ask: a.ask, full: a.full, units: a.units, fee: a.fee, refresh, passed };
}
