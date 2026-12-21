/**
 * lean/discover.ts — the pure selection rule of scripts/lean-discover.ts (which markets the persistent keeper serves).
 * A relay market is served when its Market is a Core market of the stack's dex, status Active, and either has open interest or its oracle moved within `recentSlots`.
 * Newest oracle first, at most `max`. RC cfgs are served when they bind a served market and the stack's Core + dex.
 */
import type { PublicKey } from "@solana/web3.js";

export interface MarketLite { dex: PublicKey; statusName: string; oiLong: bigint; oiShort: bigint; lastOracleSlot: bigint }
export interface RelayLite { key: PublicKey; market: PublicKey }

export function selectServedRelays<R extends RelayLite>(relays: readonly R[], markets: ReadonlyMap<string, MarketLite>, o: { dex: PublicKey; slot: number; recentSlots: bigint; max: number }): R[] {
  return relays
    .filter((r) => { const m = markets.get(r.market.toBase58()); return !!m && m.dex.equals(o.dex) && m.statusName === "Active" && (m.oiLong > 0n || m.oiShort > 0n || BigInt(o.slot) - m.lastOracleSlot < o.recentSlots); })
    .sort((a, b) => { const x = markets.get(a.market.toBase58())!, y = markets.get(b.market.toBase58())!; const ao = x.oiLong > 0n || x.oiShort > 0n, bo = y.oiLong > 0n || y.oiShort > 0n; return ao !== bo ? (ao ? -1 : 1) : Number(y.lastOracleSlot - x.lastOracleSlot); })
    .slice(0, o.max);
}
