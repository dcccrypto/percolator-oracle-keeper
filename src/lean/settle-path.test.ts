// settlePath against brute force: on random portfolios every ordered choice of other legs is tried with the settlement simulation; the function must find a way to pay exactly when one exists, with
// as few refreshes as the best of them. The settlement simulation itself is checked against the programs in portfolio-rule.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SIDE, STATUS, flat, mkMarket, rng, type LegState, type MktState, type PflState } from "./sim/chain.js";
import { cloneMkt, clonePfl, simSettleLeg } from "./vendor/percolator-cli/lean/index.js";
import { K_SCALE, POS_SCALE } from "./vendor/percolator-cli/lean/constants.js";
import { Room, collectable, settlePath, type Uses } from "./settle-path.js";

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

test("several losers planned for one tick on shared markets: whichever order they land in, every one passes and insurance fronts nothing (12,000 random groups: pools from empty to twice the booked gains; insurance far larger than the gains, of their size, or none; some already on their way, a collect of a closed position too)", () => {
  const orders = (n: number): number[][] => (n === 1 ? [[0]] : orders(n - 1).flatMap((o) => Array.from({ length: n }, (_, i) => [...o.slice(0, i), n - 1, ...o.slice(i)])));
  const seen = { together: 0, held: 0, alone: 0, onTheWay: 0, below: 0, collect: 0 };
  for (let seed = 1; seed <= 12_000; seed++) {
    const M = new Map<string, MktState>(), ps: PflState[] = [], at: Record<number, string> = {};
    for (let j = 0; j < 3; j++) { // portfolios of their own, moved onto one set of markets
      const { p, m } = random(seed * 3 + j);
      for (const l of p.legs) { const own = m.get(l.market)!, key = at[l.index] ??= l.market, mk = M.get(key); if (!mk) { M.set(key, own); continue; } l.market = key; mk.totalPosPnl += l.posPnl; l.marketId = mk.marketId; if (l.side !== SIDE.FLAT) l.entryK += l.side === SIDE.LONG ? mk.kLong - own.kLong : mk.kShort - own.kShort; }
      ps.push(p);
    }
    const r = rng(seed + 77_777); for (const [k, m] of M) if (k !== at[0] && r() < 0.8) { // pools that hold one or two of the gains, with an insurance that would front the rest
      const gains = ps.flatMap((p) => p.legs.filter((l) => l.market === k && l.side !== SIDE.FLAT).map((l) => { const y = clonePfl(p); return simSettleLeg(cloneMkt(m), y, y.legs.find((z) => z.index === l.index)!, SLOT, true).gain; })).filter((g) => g > 0n);
      m.status = STATUS.ACTIVE; const low = seed % 2 === 0 && m.totalPosPnl > 0n; if (low) seen.below++; m.realizedPool = low ? (m.totalPosPnl * BigInt(Math.floor(r() * 20))) / 10n : m.totalPosPnl + (gains.length ? (gains[0] * BigInt(Math.floor(r() * 25))) / 10n : 0n); 
      const some = (gains[0] ?? 1n) * BigInt(Math.floor(r() * 25)) / 10n; m.insFronted = 0n; [m.insurance, m.maxFrontBps] = [[1n << 50n, 10_000n], [some, 10_000n], [some, 5_000n], [some, 0n]][seed % 4]; }
    const run = (plan: { p: PflState; path: string[] }[], order: number[]) => { // on the markets themselves; false = one is refused or insurance fronts something
      const m = new Map([...M].map(([k, x]) => [k, cloneMkt(x)]));
      return order.every((i) => { const x = clonePfl(plan[i].p); return [...plan[i].path, x.legs[0].market].every((k) => { const r = simSettleLeg(m.get(k)!, x, x.legs.find((l) => l.market === k)!, SLOT, false); return r.ok && r.fronted === 0n; }); });
    };
    type Tx = { p: PflState; path: string[] }; const plan: Tx[] = [], each: Tx[] = [], collects: Tx[] = [], away: Uses[] = [], room = () => { const x = new Room(M); for (const u of away) for (const [k, y] of Object.entries(u)) x.close(k, y); return x; };
    const ck = [...M.keys()].find((k) => k !== at[0]), cm = M.get(ck ?? ""); if (seed % 4 < 2 && cm && cm.status === STATUS.ACTIVE) { // a collect of a closed position's gain, sent in the tick before
      const z = clonePfl(ps[0]); z.legs = [{ ...z.legs[0], index: 0, side: SIDE.FLAT, market: cm.key, marketId: cm.marketId, rawBasis: 0n, posPnl: (cm.realizedPool * BigInt(1 + Math.floor(r() * 9))) / 10n + 1n, cachedMm: 0n, cachedIm: 0n, lockedMm: 0n }]; cm.totalPosPnl += z.legs[0].posPnl;
      const uses = collectable(z, M, SLOT).length ? new Room(M).take(clonePfl(z), [0], SLOT) : null; if (uses) { collects.push({ p: z, path: [] }); away.push(uses); seen.collect++; }
    }
    let left = room();
    for (const p of ps) {
      const one = settlePath(p, 0, M, SLOT); if (one) each.push({ p, path: one });
      const path = settlePath(p, 0, left.markets, SLOT), uses = path && left.take(clonePfl(p), [...path.map((k) => p.legs.find((l) => l.market === k)!.index), 0], SLOT); if (!path || !uses) continue; plan.push({ p, path });
      if (plan.length === 1 && seed % 3) { left = room(); for (const [k, u] of Object.entries(uses)) left.close(k, seed % 3 === 1 ? u : undefined); seen.onTheWay++; } // the first one is from the tick before: known is what it does on its markets, or only which they are
    }
    const sent = [...collects, ...plan]; if (plan.length) for (const o of orders(sent.length)) assert.ok(run(sent, o), `seed ${seed}, order ${o}`);
    if (plan.length >= 2 && plan.some((x) => x.path.length)) seen.together++; if (plan.length < each.length) seen.held++;
    if (each.length >= 2 && orders(each.length).some((o) => !run(each, o))) seen.alone++; // judged each on its own, the same group fails: the check has power
  }
  for (const [k, v] of Object.entries(seen)) assert.ok(v >= 60, `the random cases cover "${k}": ${JSON.stringify(seen)}`);
});
