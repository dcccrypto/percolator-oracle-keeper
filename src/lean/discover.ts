/**
 * lean/discover.ts — the pure selection rule of scripts/lean-discover.ts (which markets the persistent keeper serves).
 *
 * Only LAUNCHER markets are served: the caller passes relays that already carry a Launcher MarketRecord (owned by the stack's launcher program, record.market == market,
 * record.adapterCfg == the relay cfg, record.cfg a canonical cfg of the stack). A stranger's CreateMarket + InitRelay on the same dex never gets there.
 * A served market is Active and on the stack's dex. It is NEVER dropped for being old or idle: an activated market can hold user deposits and LP funds, and a market nobody cranks goes stale in minutes
 * and can be wound down by anyone. (The caller only passes ACTIVATED records, record.verified 1 or 2: an un-activated launch carries the launcher's unchecked parameters.)
 * Ranking under the cap: markets whose open interest is REAL (notional = larger side x mark >= `dustNotional`) first, biggest notional first; then markets with any dust OI (biggest notional first);
 * then empty markets, newest launch first; ties by market key. A newer or emptier market never outranks one with real open interest, so launching many cheap markets cannot push an
 * established one out of the served set. At most `max` are served; the numbers cut are returned (`cut`, those with any OI, those with real OI) so the caller must alarm: a cut market is not cranked or liquidated.
 * The returned list is ordered by market key, never by priority, so the written files do not change when only a priority changes (no keeper restarts).
 */
import type { PublicKey } from "@solana/web3.js";

export interface MarketLite { dex: PublicKey; statusName: string; oiLong: bigint; oiShort: bigint; /** E6; absent or 0 = rank by raw OI */ markPrice?: bigint }
export interface RelayLite { key: PublicKey; market: PublicKey; launchSlot: bigint }

/** default dust floor: notional (quote atoms) below which open interest does not count as real (about 1 USD at 6 decimals) */
export const DEFAULT_DUST_NOTIONAL = 1_000_000n;
const E6 = 1_000_000n;

export function selectServedRelays<R extends RelayLite>(relays: readonly R[], markets: ReadonlyMap<string, MarketLite>, o: { dex: PublicKey; max: number; dustNotional?: bigint; /** order among markets WITHOUT open interest, higher first, before the launch slot */ emptyRank?: (r: R) => number }): { served: R[]; cut: number; cutWithOi: number; cutRealOi: number; /** every eligible one, best first */ ranked: { r: R; hasOi: boolean; real: boolean }[] } {
  const dust = o.dustNotional ?? DEFAULT_DUST_NOTIONAL;
  const eligible = relays.filter((r) => { const m = markets.get(r.market.toBase58()); return !!m && m.dex.equals(o.dex) && m.statusName === "Active"; });
  const info = new Map(eligible.map((r) => {
    const m = markets.get(r.market.toBase58())!, oi = m.oiLong > m.oiShort ? m.oiLong : m.oiShort;
    const notional = (oi * (m.markPrice && m.markPrice > 0n ? m.markPrice : E6)) / E6;
    return [r, { hasOi: oi > 0n, real: oi > 0n && notional >= dust, notional }] as const;
  }));
  const tier = (r: R) => { const i = info.get(r)!; return i.real ? 2 : i.hasOi ? 1 : 0; };
  const prio = [...eligible].sort((a, b) => {
    const ta = tier(a), tb = tier(b); if (ta !== tb) return tb - ta;
    const na = info.get(a)!.notional, nb = info.get(b)!.notional; if (ta > 0 && na !== nb) return na > nb ? -1 : 1;
    if (ta === 0 && o.emptyRank) { const ea = o.emptyRank(a), eb = o.emptyRank(b); if (ea !== eb) return eb - ea; }
    if (a.launchSlot !== b.launchSlot) return a.launchSlot > b.launchSlot ? -1 : 1;
    return a.market.toBase58() < b.market.toBase58() ? -1 : 1;
  });
  const kept = prio.slice(0, Math.max(0, o.max)), dropped = prio.slice(kept.length);
  const served = [...kept].sort((a, b) => (a.market.toBase58() < b.market.toBase58() ? -1 : a.market.toBase58() > b.market.toBase58() ? 1 : 0));
  return { served, cut: dropped.length, cutWithOi: dropped.filter((r) => info.get(r)!.hasOi).length, cutRealOi: dropped.filter((r) => info.get(r)!.real).length, ranked: prio.map((r) => ({ r, hasOi: info.get(r)!.hasOi, real: info.get(r)!.real })) };
}

/** one RC cfg per served market: a market with zero or several cfgs is not served by the RC keeper (several = the creator made more than one: ambiguous, as pickCanonicalCfg treats it) */
export function oneCfgPerMarket<C extends { key: PublicKey; market: PublicKey }>(cfgs: readonly C[]): { picked: C[]; ambiguous: string[] } {
  const by = new Map<string, C[]>();
  for (const c of cfgs) by.set(c.market.toBase58(), [...(by.get(c.market.toBase58()) ?? []), c]);
  const picked: C[] = [], ambiguous: string[] = [];
  for (const [m, l] of [...by.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) { if (l.length === 1) picked.push(l[0]); else ambiguous.push(m); }
  return { picked, ambiguous };
}

/**
 * Admission is sticky. A market is ADMITTED the first time discovery sees its Launcher record activated (verified 1 or 2). `Unverify` can reset record.verified to 0 later
 * (for example after a keeper outage lets the mark age out, or a mark-to-spot gap), and that is exactly when the market most needs its keeper: a dropped market goes stale
 * and anyone can wind it down at a stale price. So an admitted market stays served for as long as its record still names it (same canonical cfg, market, relay cfg) and it is Active.
 * `verified` therefore gates ADMISSION only; it is never consulted again for an admitted market.
 */
export function admittedAfter(previous: readonly string[], verifiedNow: readonly string[]): string[] {
  return [...new Set([...previous, ...verifiedNow])].sort();
}
export function isEligibleRecord(verified: number, market: string, admitted: ReadonlySet<string>): boolean {
  return verified === 1 || verified === 2 || admitted.has(market);
}

/** a program of the stack manifest that a release may leave out (`NOT_DEPLOYED`, e.g. RiskController while its design is open): null when it is not deployed; throws when it is UNSET / malformed */
export function deployedProgramId(stack: any, name: string): string | null {
  const id = stack?.programs?.[name]?.id;
  if (id === "NOT_DEPLOYED") return null;
  if (typeof id !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id)) throw new Error(`the stack manifest has no usable programs.${name}.id`);
  return id;
}

// ---------------------------------------------------------------- shared by the full pass (scripts/lean-discover.ts) and the new-market fast path (lean/fastpath.ts)
// ONE copy of the identity rules: a market is served only when a Launcher MarketRecord of a canonical cfg names it AND its relay cfg, the relay is a v3 mode-1 relay of
// this Core with the protocol owner as guardian, and the Core market is Active on the stack's dex. A stranger's own CreateMarket + InitRelay never gets there.
import type { PublicKey as PK } from "@solana/web3.js";

export interface RelayEntry { name: string; symbol: string; cfg: string; market: string }
/** the relay.json row of a served market (the keeper reads exactly this shape) */
export const relayEntry = (market: PK | string, cfg: PK | string): RelayEntry => {
  const m = typeof market === "string" ? market : market.toBase58();
  return { name: `relay-${m}`, symbol: m.toUpperCase(), cfg: typeof cfg === "string" ? cfg : cfg.toBase58(), market: m };
};
/** a FeedRelay cfg the keeper can crank for this Core: right version, mode 1, bound to `percolator` */
export const isServedRelayCfg = (c: { version: number; mode: number; percolator: PK }, percolator: PK, version: number): boolean => c.version === version && c.mode === 1 && c.percolator.equals(percolator);
/** the Launcher record names this relay cfg and market, and the relay's guardian is the protocol owner */
export const recordBindsRelay = (rec: { market: PK; adapterCfg: PK | string }, relayKey: PK, relay: { market: PK; guardian: PK }, owner: string): boolean =>
  (typeof rec.adapterCfg === "string" ? rec.adapterCfg : rec.adapterCfg.toBase58()) === relayKey.toBase58() && relay.market.equals(rec.market) && relay.guardian.toBase58() === owner;
/** the Core market is on the stack's dex and Active */
export const isServableMarket = (m: { dex: PK; statusName: string }, dex: PK): boolean => m.dex.equals(dex) && m.statusName === "Active";

export interface FastEntry extends RelayEntry { atMs: number; recordLaunchSlot?: string }
/**
 * The full pass's served set plus the markets the fast path admitted that the pass may not have seen. The pass took its chain snapshot some time ago; a market the fast
 * path admitted since then must not vanish from relay.json for the minutes until the next pass (that is the staleness bug). A fast entry is kept while it is younger than
 * `keepMs` and the pass did not see its Core market in a state that excludes it (`excluded`: not Active / other dex). Older entries are the pass's to decide.
 * Output is in market-key order, like the pass's own output (a reorder restarts nothing).
 */
export function mergeFastEntries<E extends { market: string } = RelayEntry>(served: readonly E[], fast: readonly (E & { atMs: number })[], o: { nowMs: number; keepMs: number; excluded: ReadonlySet<string>; /** the served cap: fast entries only fill the room the pass left (the pass's own ranking is never exceeded) */ max?: number; /** the file row of a fast entry (default: relay.json) */ row?: (f: E) => E }): E[] {
  const row = o.row ?? ((e: E) => { const f = e as unknown as RelayEntry; return { name: f.name, symbol: f.symbol, cfg: f.cfg, market: f.market } as unknown as E; });
  const by = new Map(served.map((e) => [e.market, e] as const));
  let room = o.max === undefined ? Infinity : Math.max(0, o.max - served.length);
  const valid = fast.filter((f) => !!f && typeof f.market === "string" && typeof f.atMs === "number" && Number.isFinite(f.atMs));   // fast.json is a file: never trust its shape
  for (const f of [...valid].sort((a, b) => b.atMs - a.atMs)) {   // newest first
    if (room <= 0) break;
    if (by.has(f.market) || o.excluded.has(f.market) || o.nowMs - f.atMs > o.keepMs || f.atMs > o.nowMs + 60_000) continue;
    by.set(f.market, row(f)); room--;
  }
  return [...by.values()].sort((a, b) => (a.market < b.market ? -1 : a.market > b.market ? 1 : 0));
}
