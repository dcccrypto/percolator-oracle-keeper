/**
 * lean/plan.ts — what the liquidator wants to do with one portfolio, decided by running the rewritten Core's own arithmetic (vendor/core2) on the accounts that were read. Pure: no RPC, no
 * clock, no memory. The Core settles whole portfolios, so everything here is about a whole portfolio with all its markets.
 *
 *   check          what a refresh (Op 10) would find: fine, takeover allowed (Op 15), or broke (Op 12)
 *   saviours       the refreshes of other portfolios after which an unpaid gain is paid and a trader no longer has to be closed ("losers first", docs/insurance-and-paid-gains.md of the Core)
 *   weightOf       what the buffers of some markets pay more if the price goes on against this trader
 *   slotsLeft      how long he can wait until they have to pay
 *   serve          the instructions that serve one trader into one of our portfolios, behind others in the same transaction
 *   credit         a takeover portfolio as it will be after a takeover of ours that no read shows yet
 */
import { MAX_LEGS, SIDE, STATUS, U64_MAX, leanErrorName, math as M, sideOfMarket, simulateLiquidate, simulateRefresh, simulateTakeover, termsOf, unsettledPnl, canClearPosition, marketsOf, moveCounters, passedMarkets, type MarketKey, type Leg, type Market, type Portfolio } from "./vendor/core2/index.js";
import { isOpen, keyOf, mkt, type Pfl } from "./core.js";

export type Markets = ReadonlyMap<string, Market>;
export const youngAt = (m: Market, slot: bigint): boolean => M.young(m.markPrice, slot, m.lastOracleSlot, m.maxStaleness);
const poolOf = (m: Market): M.Pool => ({ cash: m.realizedPool, insurance: m.insurance, owed: m.totalPosPnl, lent: m.insFronted });
/** what the market is short of before it pays any gain (it pays all gains or none) */
export const shortOf = (m: Market): bigint => { const funds = M.poolFunds({ lendBps: m.maxFrontBps }, poolOf(m)); return m.totalPosPnl > funds ? m.totalPosPnl - funds : 0n; };
/** value of the position at the mark */
export const notionalOf = (m: Market, l: Pick<Leg, "side" | "rawBasis">): bigint => (l.side === SIDE.FLAT ? 0n : M.shareOfValue(m.markPrice, M.contractsOf(sideOfMarket(m, l.side), l.rawBasis), 10_000n));

/** a position somebody has to act on. `short` = what is missing: of its maintenance margin (takeover), or of its loss (broke) */
export interface RiskLeg { market: string; leg: Leg; lock: bigint; mm: bigint; short: bigint; notional: bigint; /** no young price: the program would refuse */ stale: boolean }
export interface Check {
  p: Pfl;
  /**
   * ok; held = under its maintenance margins but for gains that are not paid yet; takeover = positions of it may be taken over; broke = it owes more than it has free, only Op 12 works;
   * unknown = it cannot be simulated (a market of it was not read, or the program would refuse for another reason)
   */
  state: "ok" | "held" | "takeover" | "broke" | "unknown";
  why?: string;
  /** as its own refresh leaves it (null when that is refused) */
  after: Portfolio | null;
  risk: RiskLeg[];
  /** active markets that owe it a gain which its own refresh does not pay */
  gains: string[];
  /** the sum of those gains; free and locked money and maintenance margins after its refresh (as stored, when broke) */
  unpaid: bigint; money: bigint; mm: bigint;
  /** market -> loss that no refresh has booked yet, and their sum */
  losses: Map<string, bigint>; loss: bigint;
  /** a refresh pays it a gain without which it is under its maintenance margins, or soon owes more than it has free */
  collects: boolean;
  /** slots until it is broke if nobody refreshes it, when a gain that is not booked is all that pays its losses elsewhere (`melts`); else FAR */
  melts: number;
}

/** Everything the keeper wants to know about one portfolio, if a transaction runs in `slot`. */
export function check(p: Pfl, markets: Markets, slot: bigint): Check {
  const c: Check = { p, state: "ok", after: null, risk: [], gains: [], unpaid: 0n, money: p.capital + p.totalLockedMm, mm: p.totalMm, losses: new Map(), loss: 0n, collects: false, melts: FAR };
  for (const l of p.legs) { const m = markets.get(mkt(l)); if (!m) return { ...c, state: "unknown", why: `its market ${mkt(l)} was not read` }; const u = unsettledPnl(m, l); if (u < 0n) { c.losses.set(mkt(l), -u); c.loss -= u; } }
  const r = simulateRefresh(p, markets, slot);
  const owes = (after: Pick<Portfolio, "legs">, ms: Markets) => { for (const l of after.legs) if (l.posPnl > 0n && ms.get(mkt(l))!.status === STATUS.ACTIVE) { c.gains.push(mkt(l)); c.unpaid += l.posPnl; } };
  if (!r.ok) {
    if (r.code !== 107) return { ...c, state: "unknown", why: r.reason };
    c.state = "broke";
    // which positions are broke, whether or not their prices are young enough to close them
    const now = new Map([...markets].map(([k, m]) => [k, m.status === STATUS.ACTIVE ? { ...m, lastOracleSlot: slot } : m])), x = simulateLiquidate(p, now, slot);
    if (!x.ok) return { ...c, state: "unknown", why: x.reason };
    for (const k of x.closed) { const market = k.toBase58(), leg = p.legs.find((l) => mkt(l) === market)!, m = markets.get(market)!; c.risk.push({ market, leg, lock: leg.lockedMm, mm: leg.cachedMm, short: x.debt - x.found, notional: notionalOf(m, leg), stale: m.status === STATUS.ACTIVE && !youngAt(m, slot) }); }
    owes(x.portfolio, markets); // (what is left of a gain after its own losses; free money and paid gains went into the debts)
    return c;
  }
  const a = r.portfolio; c.after = a; c.money = a.capital + a.totalLockedMm; c.mm = a.totalMm; owes(a, r.markets);
  const had = p.capital + p.totalLockedMm; c.collects = c.money > had && had < c.mm && c.money >= c.mm;
  const gains = a.legs.reduce((s, l) => { const m = r.markets.get(mkt(l))!; return m.status === STATUS.ACTIVE && youngAt(m, slot) ? s + l.posPnl : s; }, 0n);
  for (const l of a.legs) {
    const m = r.markets.get(mkt(l))!; if (!isOpen(l) || m.status !== STATUS.ACTIVE || l.lockedMm >= l.cachedMm) continue;
    if (M.takeoverAllowed(a.capital, a.totalLockedMm, a.totalMm, { lock: l.lockedMm, mm: l.cachedMm, unpaid: l.posPnl }, gains)) c.risk.push({ market: mkt(l), leg: l, lock: l.lockedMm, mm: l.cachedMm, short: l.cachedMm - l.lockedMm, notional: notionalOf(m, l), stale: !youngAt(m, slot) });
  }
  c.state = c.risk.length ? "takeover" : c.money < c.mm && c.unpaid > 0n ? "held" : "ok";
  if (c.loss > 0n && c.money > had - c.loss) { c.melts = melts(p, r.markets, new Set(c.gains)); if (c.state === "ok" && c.melts < AHEAD) c.collects = true; }
  return c;
}
/** how fast a price can move at most, in bps a slot: the Core takes `maxMoveBps` a step, and only half of it in the very next slot */
export const speedOf = (m: Pick<Market, "maxMoveBps">): number => (m.maxMoveBps > 1n ? Number(m.maxMoveBps) / 2 : Number(m.maxMoveBps));
/**
 * What the buffers of the markets `on` have to pay for this portfolio when the price of each of his markets has gone `bps(market)` further against him. The Core pays a loss from the position's own lock, then from free
 * money, never from another position's lock. So: for each position its loss that is not booked yet and that part of its value, less its own lock and its own gain; from the sum on `on` the free money goes off, as far as
 * his other positions leave it.
 */
export function bufferPays(p: Pick<Portfolio, "capital" | "legs">, markets: Markets, on: (market: string) => boolean, bps: (m: Market, mine: boolean) => bigint): bigint {
  let need = 0n, free = p.capital;
  for (const l of p.legs) {
    const m = markets.get(mkt(l)); if (!m || m.status === STATUS.RESOLVED) continue; const mine = on(mkt(l)), by = bps(m, mine), x = (by === 0n ? 0n : (notionalOf(m, l) * by) / 10_000n) - (l.lockedMm + l.posPnl + unsettledPnl(m, l));
    if (x > 0n) { if (mine) need += x; else free -= x; }
  }
  if (free > 0n) need -= free; return need > 0n ? need : 0n;
}
/** the price goes so much further before anybody else acts */
const STAKE_BPS = 1_000n;
/** What is lost when nobody serves him: what the buffers of the markets `on` would pay more than today if the price went another 10 % against him there. A dollar of it takes ten dollars of a position on these markets */
export const weightOf = (p: Pick<Portfolio, "capital" | "legs">, markets: Markets, on: (market: string) => boolean): bigint => bufferPays(p, markets, on, (_, mine) => (mine ? STAKE_BPS : 0n)) - bufferPays(p, markets, on, () => 0n);
/** the same with today's debt (launch.ts) */
export const atStake = (p: Pick<Portfolio, "capital" | "legs">, markets: Markets, on: (market: string) => boolean, bps = STAKE_BPS): bigint => bufferPays(p, markets, on, (_, mine) => (mine ? bps : 0n));
/** longer than this is not looked at */
export const FAR = 1_024;
/** slots until the buffers of the markets `on` have to pay for him, if ALL his markets go against him as fast as they can; FAR = that long or longer, 0 = now */
export function slotsLeft(p: Pick<Portfolio, "capital" | "legs">, markets: Markets, on: (market: string) => boolean): number {
  let ok = -1, no = FAR; while (no - ok > 1) { const h = (ok + no) >> 1; if (bufferPays(p, markets, on, (m) => BigInt(Math.ceil(h * speedOf(m)))) === 0n) ok = h; else no = h; } return ok + 1 === FAR ? FAR : Math.max(0, ok);
}
/** a gain that melts is booked so many slots before he would be broke */
export const AHEAD = 60;
/**
 * Slots until he is broke if nobody refreshes him and all his markets go against him as fast as they can. A gain on one market pays the loss on another only when a refresh books it; until then the next moves of the
 * price take it away again, and he is broke at once, without ever having been under his margins (his other locks do not count). `unpaid` = the markets that would not pay him now.
 */
export function melts(p: Pick<Portfolio, "capital" | "legs">, markets: Markets, unpaid: ReadonlySet<string>): number {
  const broke = (h: number): boolean => { let has = p.capital; for (const l of p.legs) { const m = markets.get(mkt(l)); if (!m || m.status !== STATUS.ACTIVE) continue; const y = l.posPnl + unsettledPnl(m, l) - (notionalOf(m, l) * BigInt(Math.ceil(h * speedOf(m)))) / 10_000n; if (y > 0n) { if (!unpaid.has(mkt(l))) has += y; } else if (y + l.lockedMm < 0n) has += y + l.lockedMm; } return has < 0n; };
  let ok = -1, no = FAR; while (no - ok > 1) { const h = (ok + no) >> 1; if (broke(h)) no = h; else ok = h; } return ok + 1 === FAR ? FAR : Math.max(0, ok);
}
/** the value of his positions there: decides between two with nothing at stake */
export const valueOn = (p: Pick<Portfolio, "legs">, markets: Markets, on: (market: string) => boolean): bigint => p.legs.reduce((s, l) => { const m = markets.get(mkt(l)); return m && on(mkt(l)) ? s + notionalOf(m, l) : s; }, 0n);
/** His gains on the markets `on`, when it is they that keep him above his maintenance margins or bring him there; else 0. (What a refresh leaves him, plus what those markets still owe him, less what others paid him with it) */
export function savedBy(c: Check, markets: Markets, on: (market: string) => boolean): bigint {
  if (!c.after) return 0n; let has = c.money, gain = 0n; const unpaid = new Set(c.gains);
  for (const l of c.after.legs) if (unpaid.has(mkt(l)) && on(mkt(l))) { has += l.posPnl; gain += l.posPnl; }
  for (const l of c.p.legs) if (!unpaid.has(mkt(l))) { const g = l.posPnl + unsettledPnl(markets.get(mkt(l))!, l); if (g > 0n) { if (on(mkt(l))) gain += g; else has -= g; } }
  return has >= c.mm ? gain : 0n;
}
export const inTrouble = (c: Check): boolean => c.state === "takeover" || c.state === "broke";

/**
 * The refreshes of others that help `v`: the losers of the markets that owe it a gain, and of the markets that owe those losers one. Largest loss first. A loser that is broke is closed by Op 12, which
 * the keeper does anyway; what the market's buffer pays then counts too. `saved` = after these, `v` is no longer in trouble. `refresh` = whom to refresh for it, in this order.
 * `can` = false for a portfolio that cannot be refreshed now.
 */
export function saviours(v: Check, all: Iterable<Check>, markets: Markets, slot: bigint, can: (key: string) => boolean = () => true, /** the markets whose gains count */ on: (market: string) => boolean = () => true, max = 240): { saved: boolean; refresh: string[]; /** markets of the gains */ gains: string[] } {
  const none = { saved: false, refresh: [], gains: v.gains }, owed = v.gains.filter(on); if (!owed.length) return none;
  const goal = new Set(owed), pool = [...all].filter((c) => c.p.key !== v.p.key && c.state !== "unknown" && c.loss > 0n && can(c.p.key)), group = new Set<Check>();
  for (let n = -1; n !== goal.size;) { n = goal.size; for (const c of pool) if (!group.has(c) && [...c.losses.keys()].some((k) => goal.has(k))) { group.add(c); if (c.state === "broke") for (const g of c.gains) goal.add(g); } }
  const pays = (c: Check) => owed.reduce((s, g) => s + (c.losses.get(g) ?? 0n), 0n);
  let left = [...group].sort((a, b) => Number(pays(b) > pays(a)) - Number(pays(b) < pays(a)) || (a.p.key < b.p.key ? -1 : 1)).slice(0, max), mk = markets; const refresh: string[] = [], fine = () => { const c = check(v.p, mk, slot); return !inTrouble(c) && c.state !== "unknown" && (v.state !== "held" || c.state === "ok"); };
  while (left.length) {
    const again: Check[] = [];
    for (const c of left) { const r = simulateRefresh(c.p, mk, slot); if (!r.ok) { again.push(c); continue; } mk = r.markets; refresh.push(c.p.key); if (fine()) return { saved: true, refresh, gains: v.gains }; }
    if (again.length === left.length) { // nobody left can pay with what the others brought: these are closed, and the buffers pay
      for (const c of again) { const r = simulateLiquidate(c.p, mk, slot); if (r.ok) { mk = r.markets; if (fine()) return { saved: true, refresh, gains: v.gains }; } }
      break;
    }
    left = again;
  }
  return { ...none, refresh };
}

/** all markets with their prices so many steps up (or down, when negative): what a transaction may find when it lands */
export function moved(markets: Markets, steps: number): Markets {
  return new Map([...markets].map(([k, m]) => { if (m.status !== STATUS.ACTIVE || m.markPrice === 0n) return [k, m]; const by = (m.markPrice * m.maxMoveBps * BigInt(Math.abs(steps))) / 10_000n, price = steps > 0 ? m.markPrice + by : m.markPrice > by ? m.markPrice - by : 1n; return [k, { ...m, ...moveCounters(m, price, false, 0n), markPrice: price }]; }));
}
/** the markets that owe `v` a gain, two price steps further in its favour */
export function ahead(v: Check, markets: Markets, gains: Iterable<string>): Markets {
  const out = new Map(markets); for (const k of gains) {
    const m = markets.get(k), l = v.p.legs.find((x) => mkt(x) === k); if (!m || !l || !isOpen(l) || m.status !== STATUS.ACTIVE) continue; const step = (m.markPrice * m.maxMoveBps * 2n) / 10_000n + 1n, price = l.side === SIDE.LONG ? m.markPrice + step : m.markPrice > step ? m.markPrice - step : 1n;
    out.set(k, { ...m, ...moveCounters(m, price, false, 0n), markPrice: price });
  } return out;
}
/**
 * Whom to refresh in ONE transaction with `v` itself so that its gain is paid. A market pays a gain whole or not at all, and the price moves on before the transaction lands: with it grow the gain and what
 * the losers owe. So the list has to be enough at today's price and two steps further; refreshing the losers first and `v` a round later misses by a hair again and again while a price runs.
 */
export function rescue(v: Check, all: readonly Check[], markets: Markets, slot: bigint, can: (key: string) => boolean = () => true, on: (market: string) => boolean = () => true): { saved: boolean; refresh: string[] } {
  const now = v.collects ? { saved: true, refresh: [] as string[] } : saviours(v, all, markets, slot, can, on); if (!now.saved) return now;
  const gains = v.gains.length ? v.gains : v.p.legs.filter((l) => l.posPnl > 0n || unsettledPnl(markets.get(mkt(l))!, l) > 0n).map(mkt), mk = ahead(v, markets, gains), there = new Set(gains), v2 = check(v.p, mk, slot);
  if (!v2.gains.length) return now; const all2 = all.filter((c) => c.p.legs.some((l) => there.has(mkt(l)))).map((c) => check(c.p, mk, slot)), then = saviours(v2, all2, mk, slot, can, on);
  return { saved: true, refresh: [...new Set([...then.refresh, ...now.refresh])] };
}

/** `p` with `units` more on `side` of `market`, taken over at the present mark, and `fee` more free money; null when it cannot hold them. Settled and locked as its next refresh leaves it. */
export function credit(p: Pfl, market: string, side: number, units: bigint, fee: bigint, markets: Markets, slot: bigint): Pfl | null {
  const m = markets.get(market); if (!m || p.legs.some((l) => !markets.has(mkt(l)))) return null;
  const a = simulateRefresh(p, markets, slot); if (!a.ok) return null;
  const legs = a.portfolio.legs.map((l) => ({ ...l })), had = legs.find((l) => mkt(l) === market), k = side === SIDE.LONG ? m.kLong : m.kShort;
  if (had && isOpen(had) && had.side !== side) return null;
  if (had) { had.side = side; had.rawBasis += units; had.entryK = k; }
  else {
    let index = 0; while (legs.some((l) => l.index === index)) index++; if (index >= MAX_LEGS) return null;
    legs.push({ index, side, sideName: side === SIDE.LONG ? "long" : "short", marketId: m.marketId, market: keyOf(market), rawBasis: units, entryK: k, posPnl: 0n, cachedMm: 0n, cachedIm: 0n, lockedMm: 0n });
  }
  const b = simulateRefresh({ ...a.portfolio, capital: a.portfolio.capital + fee, legs }, markets, slot);
  return b.ok ? { ...b.portfolio, key: p.key } : null;
}
export const freeCapital = (p: Pick<Portfolio, "capital" | "totalLockedMm" | "totalIm">): bigint => { const x = p.capital + p.totalLockedMm - p.totalIm; return x > 0n ? x : 0n; };

const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);
/** one instruction of a takeover transaction. A refresh is given exactly the markets that portfolio holds at that point (a refresh drops a place whose last gain it pays), a takeover all markets of both */
export type Step = { op: "refresh"; who: "loser" | "taker"; markets: MarketKey[] } | { op: "take"; market: string; markets: MarketKey[]; /** contracts asked for; u64 max = all that the program finds needed */ ask: bigint };
export interface Taken { market: string; side: number; /** contracts now, at the price of the plan */ contracts: bigint; ask: bigint; units: bigint; fee: bigint; /** all that is needed, not a piece */ full: boolean; /** the taker had no position in this market */ newLeg: boolean }
export interface Service { steps: Step[]; takes: Taken[]; loser: Portfolio; taker: Portfolio; markets: Markets }
/** one position to take over; `most` = contracts that may be bought at most: then the open-ended amount is never asked for, because the program gives all that is needed at the price of the landing */
export interface Want { market: string; most?: bigint }
/**
 * Serves one trader into `taker`, which is as its own refresh in this transaction left it: refresh the loser, then take over what he lacks in each of `wants`. Several services in a row make one transaction: each starts from the
 * state that the one before it left. `keep` = money of the taker that is left out, for prices that move until it lands.
 */
export function serve(loser: Portfolio, wants: readonly Want[], taker: Portfolio, markets: Markets, slot: bigint, keep = 0n): ({ ok: true } & Service) | { ok: false; code: number | null; why: string } {
  const no = (code: number | null, why: string) => ({ ok: false as const, code, why: code === null ? why : `${code} ${leanErrorName(code)}: ${why}` });
  for (const l of [...loser.legs, ...taker.legs]) if (!markets.has(mkt(l))) return no(null, `market ${mkt(l)} was not read`);
  const steps: Step[] = [], takes: Taken[] = []; let L = loser, T = taker, mk = markets, first: { ok: false; code: number | null; why: string } | null = null;
  const refresh = (who: "loser" | "taker"): { code: number | null } | null => { const p = who === "loser" ? L : T, r = simulateRefresh(p, mk, slot); if (!r.ok) return { code: r.code }; steps.push({ op: "refresh", who, markets: marketsOf(p) }); mk = r.markets; if (who === "loser") L = r.portfolio; else T = r.portfolio; return null; };
  const r0 = refresh("loser"); if (r0) return no(r0.code, "the refresh of the loser is refused");
  for (const w of wants) {
    if (passedMarkets([L, T]).length > 16) { first ??= no(null, "too many markets"); continue; }
    // a takeover covers what is missing on its own position and leaves crumbs of free money behind; while he has free money the program wants what is short refreshed first
    if (takes.length && L.legs.some((l) => l.lockedMm < l.cachedMm)) { const bad = refresh("loser"); if (bad) { first ??= no(bad.code, "a refresh between two takeovers is refused"); break; } }
    const units = (x: Portfolio) => x.legs.find((l) => mkt(l) === w.market)?.rawBasis ?? 0n, run = (ask: bigint, shy: boolean) => simulateTakeover({ loser: L, taker: shy ? { ...T, capital: T.capital > keep ? T.capital - keep : 0n } : T, markets: mk, slot, market: keyOf(w.market), contracts: ask });
    let whole = run(U64_MAX, true);
    // what the loser paid into a market may make a gain of the taker payable, or the other way round: the program wants that done first
    if (!whole.ok && whole.reason === "refreshFirst" && T.legs.length) { const bad = refresh("taker") ?? refresh("loser"); if (bad) return no(bad.code, "a second refresh is refused"); whole = run(U64_MAX, true); }
    const m = mk.get(w.market)!, leg = L.legs.find((l) => mkt(l) === w.market), most = w.most ?? U64_MAX;
    const done = (ask: bigint, full: boolean) => { const x = run(ask, false); if (!x.ok) { first ??= no(x.code, x.reason); return; } const newLeg = !T.legs.some((l) => mkt(l) === w.market && isOpen(l)); steps.push({ op: "take", market: w.market, markets: passedMarkets([L, T]), ask }); takes.push({ market: w.market, side: leg!.side, contracts: x.contracts, ask, units: units(x.taker) - units(T), fee: x.fee, full, newLeg }); L = x.loser; T = x.taker; mk = x.markets; };
    if (!leg) { first ??= no(null, "he has no position there any more"); continue; }
    if (whole.ok && w.most === undefined) { done(U64_MAX, true); continue; } if (whole.ok && whole.contracts <= most) { done(least(most, whole.contracts + whole.contracts / 4n), true); continue; } // a little more than needed now: the need grows until it lands
    const why = whole.ok ? "the limit leaves room for only a part of it" : whole.code === 103 && T.legs.some((l) => mkt(l) === w.market && isOpen(l) && l.side !== leg.side) ? "it holds the other side of this market" : whole.code === 107 || whole.code === 108 ? "not enough free money" : whole.reason === "noFreePlace" ? "no free place" : whole.code === 106 ? "an active market it holds, or the one asked for, has no young price" : whole.reason;
    if (!whole.ok && whole.code !== 107 && whole.code !== 108) { first ??= no(whole.code, why); continue; }
    // a piece: at least the smallest one, and twice the smallest must stay. 2 % room, because the smallest piece grows when the price falls
    const side = sideOfMarket(m, leg.side), held = M.worth(side, leg.rawBasis), s0 = M.smallestPiece(termsOf(m), m.liqFeeBps, side), small = s0 + s0 / 50n + 1n;
    let lo = small, hi = least(held - 2n * small, most); if (hi < lo || !run(lo, true).ok) { first ??= no(whole.ok ? null : whole.code, `${why} (not even for the smallest piece, ${small} contracts)`); continue; }
    while (hi - lo > lo / 1_000n) { const mid = (lo + hi + 1n) / 2n; if (run(mid, true).ok) lo = mid; else hi = mid - 1n; } done(lo, false);
  }
  return takes.length ? { ok: true, steps, takes, loser: L, taker: T, markets: mk } : first ?? no(null, "nothing to take over");
}

/** positions of `c` that Op 13 can drop once it is refreshed: worth no contract, or any in a market that winds down */
export function deadLegs(c: Check, markets: Markets): Leg[] {
  if (!c.after) return [];
  return c.after.legs.filter((l) => { const m = markets.get(mkt(l)); return !!m && isOpen(l) && canClearPosition(m, l); });
}
