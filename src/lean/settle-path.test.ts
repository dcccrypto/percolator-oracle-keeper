// settlePath against brute force: on random portfolios every ordered choice of other legs is tried with the settlement simulation; the function must find a way to pay exactly when one exists, with
// as few refreshes as the best of them. The settlement simulation itself is checked against the programs in portfolio-rule.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SIDE, STATUS, flat, mkMarket, rng, type LegState, type MktState, type PflState } from "./sim/chain.js";
import { cloneMkt, clonePfl, simSettleLeg } from "./vendor/percolator-cli/lean/index.js";
import { K_SCALE, POS_SCALE } from "./vendor/percolator-cli/lean/constants.js";
import { settlePath } from "./settle-path.js";

const SLOT = 1_000_000n, DEN = POS_SCALE * K_SCALE;

/** a portfolio with a losing leg in slot 0 and up to four other slots: winners, losers, closed ones with a pending gain, reduced (ADL), on ended markets, with too much or too little margin locked */
function random(seed: number): { p: PflState; m: Map<string, MktState> } {
  const r = rng(seed), n = (lo: number, hi: number) => BigInt(Math.floor(lo + r() * (hi - lo))), one = <T>(...x: T[]) => x[Math.floor(r() * x.length)];
  const p = flat(one(0n, 0n, 0n, n(1, 2_000_000), n(1, 40_000_000))), m = new Map<string, MktState>();
  for (let i = 0, k = 2 + Math.floor(r() * 4); i < k; i++) {
    const mk = mkMarket(i + 1, { realizedPool: one(0n, n(0, 40_000_000), 1n << 45n, 1n << 45n, 1n << 45n), insurance: one(0n, n(0, 90_000_000)), insFronted: one(0n, 0n, n(0, 9_000_000)), maxFrontBps: one(0n, 0n, 0n, 0n, 5_000n, 10_000n), buffer: one(0n, n(0, 9_000_000)), totalPosPnl: one(0n, 0n, n(0, 60_000_000)) });
    if (i && r() < 0.15) mk.status = one(STATUS.WINDDOWN, STATUS.RESOLVED);
    if (r() < 0.3) { mk.oiLong /= one(2n, 3n); mk.adlLong = (mk.oiLong * 1_000_000_000n) / mk.rawBasisLong; }
    const closed = i > 0 && r() < 0.2, side = closed ? SIDE.FLAT : one(SIDE.LONG, SIDE.SHORT), raw = closed ? 0n : i ? one(n(10, 400), n(1_000, 90_000)) : n(1_000, 90_000), posPnl = closed || r() < 0.3 ? n(1, 45_000_000) : 0n, kk = side === SIDE.LONG ? mk.kLong : mk.kShort;
    const move = i === 0 ? n(1, 60_000_000) : one(-1n, 1n, 1n) * one(n(0, 200_000), n(0, 45_000_000)), by = closed ? 0n : (move * DEN) / raw; // > 0 a loss for the first slot, else a gain
    const leg: LegState = { index: i, side, market: mk.key, marketId: r() < 0.03 && i ? mk.marketId + 1n : mk.marketId, rawBasis: raw, entryK: closed ? 0n : i === 0 ? kk + by : kk - by, posPnl, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: 1n, lockedMm: closed ? 0n : i ? one(0n, n(0, 50_000_000)) : one(0n, n(0, 5_000_000)), bankruptMark: 0 };
    mk.totalPosPnl += posPnl; p.totalLockedMm += leg.lockedMm; p.legs.push(leg); m.set(mk.key, mk);
  }
  return { p, m };
}
const settle = (p: PflState, m: Map<string, MktState>, index: number): boolean => {
  const l = p.legs.find((x) => x.index === index)!, mk = m.get(l.market)!; if (mk.marketId !== l.marketId || mk.status === STATUS.RESOLVED) return false;
  const r = simSettleLeg(cloneMkt(mk), p, l, SLOT, false); return r.ok && r.fronted === 0n;
};
/** the fewest refreshes of other slots, in any order, after which slot 0 can pay; null = none */
function brute(p: PflState, m: Map<string, MktState>): number | null {
  let best: number | null = null;
  const go = (x: PflState, left: number[], done: number) => {
    if (best !== null && done >= best) return;
    if (settle(clonePfl(x), m, 0)) { best = done; return; }
    for (const i of left) { const y = clonePfl(x); if (settle(y, m, i)) go(y, left.filter((k) => k !== i), done + 1); }
  };
  go(p, p.legs.slice(1).map((l) => l.index), 0); return best;
}

test("settlePath finds a way to pay exactly when some choice and order of refreshes has one, and with the fewest refreshes (4,000 random portfolios)", () => {
  const seen = { alone: 0, one: 0, more: 0, never: 0, closed: 0, release: 0 };
  for (let seed = 1; seed <= 4_000; seed++) {
    const { p, m } = random(seed), before = JSON.stringify([p, [...m]], (_, v) => (typeof v === "bigint" ? String(v) : v)), got = settlePath(p, 0, m, SLOT), want = brute(p, m);
    assert.equal(got === null ? null : got.length, want, `seed ${seed}`);
    assert.equal(JSON.stringify([p, [...m]], (_, v) => (typeof v === "bigint" ? String(v) : v)), before, "the state is not changed");
    if (got === null) { seen.never++; continue; }
    const x = clonePfl(p); for (const k of got) assert.ok(settle(x, m, x.legs.find((l) => l.market === k)!.index), `seed ${seed}: every refresh on the way passes and fronts nothing`);
    assert.ok(settle(x, m, 0), `seed ${seed}`);
    if (!got.length) seen.alone++; else if (got.length === 1) seen.one++; else seen.more++;
    for (const k of got) { const l = p.legs.find((y) => y.market === k)!; if (l.side === SIDE.FLAT) seen.closed++; else { const y = clonePfl(p); if (simSettleLeg(cloneMkt(m.get(k)!), y, y.legs.find((z) => z.market === k)!, SLOT, false).realized === 0n) seen.release++; } }
  }
  for (const [k, v] of Object.entries(seen)) assert.ok(v >= 60, `the random cases cover "${k}": ${JSON.stringify(seen)}`);
});
