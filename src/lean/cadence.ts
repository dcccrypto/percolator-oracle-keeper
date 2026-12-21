/**
 * lean/cadence.ts — Launcher v10 freshness cadence and Pyth shard selection for the adapter price loop.
 *
 * Launcher v10 `isOurMarket` requires the mark age <= markAgeLimit (150 slots for the adapter class) and anyone may strip `verified`
 * (Op 9) past unverifyAgeLimit (316). Toly's QuoteKeeper heartbeats at 0.4 x maxStaleness = 240..600 slots on canonical markets, which
 * is past both. So the adapter heartbeat is capped at 100 slots.
 */
import { PublicKey } from "@solana/web3.js";
import { DEFAULT_PYTH_SHARD_ID, SPOT_PAIRS, derivePythPriceFeedAccount } from "./vendor/percolator-cli/lean/index.js";
import { PYTH_DEVNET_FEEDS } from "./vendor/companions/launcher.js";

export const ADAPTER_MAX_HEARTBEAT_SLOTS = 100n;

/** heartbeatFraction for QuoteKeeper: the configured fraction, lowered so that fraction x maxStaleness <= 100 slots */
export function adapterHeartbeatFraction(maxStaleness: bigint, configured: number): number {
  if (maxStaleness <= 0n) return configured;
  // QuoteKeeper rounds the fraction to ppm and the age up: floor to ppm so ceil(ms x ppm / 1e6) <= 100
  const capPpm = (ADAPTER_MAX_HEARTBEAT_SLOTS * 1_000_000n) / maxStaleness;
  const cap = Number(capPpm > 900_000n ? 900_000n : capPpm) / 1_000_000;
  return Math.min(configured, cap);
}

/** Shard of a market's Pyth push-oracle price-feed account: explicit manifest value, else the shard whose PDA is the pinned account,
 *  else 0 for a sponsored feed id (PYTH_DEVNET_FEEDS), else undefined (the vendored default, our own shard 7). */
export function pythShardFor(m: { feedId: string | null; feedAccount: PublicKey | null; shardId?: number | null }): number | undefined {
  if (m.shardId !== undefined && m.shardId !== null) return m.shardId;
  if (m.feedId && m.feedAccount) {
    for (const s of [0, DEFAULT_PYTH_SHARD_ID]) if (derivePythPriceFeedAccount(s, m.feedId).equals(m.feedAccount)) return s;
    throw new Error(`feed account ${m.feedAccount.toBase58()} matches no shard (0 or ${DEFAULT_PYTH_SHARD_ID}) for feed id ${m.feedId}; set pythOracle.markets.<SYM>.shardId`);
  }
  if (m.feedId && Object.values(PYTH_DEVNET_FEEDS).some((f) => f.feedId === m.feedId!.toLowerCase())) return 0;
  return undefined;
}

/** SOL cross-check pair (the vendored table has BTC and ETH only); idempotent */
export function ensureSpotPairs(): void {
  SPOT_PAIRS.SOL ??= { coinbase: "SOL-USD", kraken: "SOLUSD", minPrice: 1, maxPrice: 10_000 };
}
