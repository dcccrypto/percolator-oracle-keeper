/**
 * lean/discover.ts — the pure selection rule of scripts/lean-discover.ts (which markets the persistent keeper serves).
 *
 * Only LAUNCHER markets are served: the caller passes relays that already carry a Launcher MarketRecord (owned by the stack's launcher program, record.market == market,
 * record.adapterCfg == the relay cfg, record.cfg a canonical cfg of the stack). A stranger's CreateMarket + InitRelay on the same dex never gets there.
 * A served market is Active and on the stack's dex. It is NEVER dropped for being old or idle: an activated market can hold user deposits and LP funds, and a market nobody cranks goes stale in minutes
 * and can be wound down by anyone. (The caller only passes ACTIVATED records, record.verified 1 or 2: an un-activated launch carries the launcher's unchecked parameters.)
 * Open-interest markets first, then newest launch, ties by market key; at most `max` (the number cut is returned so the caller must alarm: a cut market is not cranked).
 * The returned list is ordered by market key, never by priority, so the written files do not change when only a priority changes (no keeper restarts).
 */
import type { PublicKey } from "@solana/web3.js";

export interface MarketLite { dex: PublicKey; statusName: string; oiLong: bigint; oiShort: bigint }
export interface RelayLite { key: PublicKey; market: PublicKey; launchSlot: bigint }

export function selectServedRelays<R extends RelayLite>(relays: readonly R[], markets: ReadonlyMap<string, MarketLite>, o: { dex: PublicKey; max: number }): { served: R[]; cut: number } {
  const hasOi = (r: R) => { const m = markets.get(r.market.toBase58())!; return m.oiLong > 0n || m.oiShort > 0n; };
  const eligible = relays.filter((r) => { const m = markets.get(r.market.toBase58()); return !!m && m.dex.equals(o.dex) && m.statusName === "Active"; });
  const prio = [...eligible].sort((a, b) => { const ao = hasOi(a), bo = hasOi(b); if (ao !== bo) return ao ? -1 : 1; if (a.launchSlot !== b.launchSlot) return a.launchSlot > b.launchSlot ? -1 : 1; return a.market.toBase58() < b.market.toBase58() ? -1 : 1; });
  const served = prio.slice(0, Math.max(0, o.max)).sort((a, b) => (a.market.toBase58() < b.market.toBase58() ? -1 : a.market.toBase58() > b.market.toBase58() ? 1 : 0));
  return { served, cut: prio.length - served.length };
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
