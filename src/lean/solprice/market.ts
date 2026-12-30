/** Is this pool one for the price that these settings make? Read from the chain's own accounts: a pool of another token, or a feed in another unit, would be paid out at a price that is not its own. */
import { PublicKey } from "@solana/web3.js";
import type { Account } from "../price/nodes.ts";
import { deriveRelayRoot, parseRelayCfg, SOURCE_PUSH } from "../rewrite/vendor/companions/feedrelay.js";
import { parseFeed, parseSet } from "../rewrite/vendor/companions/pushfeed.js";
import { deriveRcPda, RC_CFG_SIZE } from "../rewrite/vendor/companions/risk.js";
import { MOST_AGE_MS } from "./orders.ts";
import { policyOf, type OrdersHome, type Settings } from "./settings.ts";

/** pools with priced orders (RiskController InitRisk) */
const V_ORDERS = 8;
export interface Market { /** the most a side, 1e-6 USD, as the feed says; 0 while it is paused, or older than its set lets a post be: the robots have stopped, and closes on the chain stop next */ capUsd: bigint; /** the line for the servers; their `capUsd` comes with every price */ row: Record<string, unknown> }
export const accountsOf = (s: Settings, h: OrdersHome): string[] => [s.feed, h.pool.cfg, h.pool.relayCfg, s.set];

/** throws, in our own words, for whatever does not fit */
export function checkMarket(s: Settings, h: OrdersHome, at: ReadonlyMap<string, Account | null>, /** the slot of these accounts */ slot: number): Market {
  const no = (why: string): never => { throw new Error(why); }, get = (k: string, owner: string, what: string) => { const a = at.get(k); return !a ? no(`${what} is not on this chain`) : a.owner !== owner ? no(`${what} belongs to another program`) : a.data; };
  const part = <T>(what: string, f: () => T): T => { try { return f(); } catch { return no(`${what} has another layout`); } };
  const { controller, cfg, relay, relayCfg } = h.pool, f = part("the feed", () => parseFeed(get(s.feed, s.program, "the feed"))), c = get(cfg, controller, "the pool"), r = part("the relay", () => parseRelayCfg(get(relayCfg, relay, "the relay"))), { maxAgeSlots, bandBps } = part("the set", () => parseSet(get(s.set, s.program, "the set"))).params;
  if (f.set.toBase58() !== s.set) no("the feed is of another set"); if (f.unitExp !== s.policy.unitExp) no(`the feed's unit is 1e${f.unitExp}, the settings' 1e${s.policy.unitExp}`); if (!f.policyHash.equals(policyOf(s).hash)) no("the feed carries the hash of another policy");
  if (c.length !== RC_CFG_SIZE || c.readUInt32LE(0) !== 0x43524c50 || c[7] !== V_ORDERS) no("the pool is none with priced orders"); const k = (o: number) => new PublicKey(c.subarray(o, o + 32)).toBase58(), core = k(8), dex = k(40), market = k(72), lp = k(104);
  if (r.mode !== 1 || r.sourceType !== SOURCE_PUSH || r.sourceAccount.toBase58() !== s.feed || r.sourceOwner.toBase58() !== s.program) no("the relay follows another price"); if (r.market.toBase58() !== market || r.percolator.toBase58() !== core || r.marketId !== c.readBigUInt64LE(232)) no("the relay is of another market than the pool");
  const p = new PublicKey(controller);
  return { capUsd: f.paused || BigInt(slot) > f.publishSlot + maxAgeSlots ? 0n : f.capUsd, row: { pool: { program: controller, cfg, percolator: core, dex, market, lpPortfolio: lp, rcPda: deriveRcPda(p, new PublicKey(cfg))[0].toBase58() }, relayCfg, relayRoot: deriveRelayRoot(new PublicKey(relay))[0].toBase58(), pusherSet: s.set, capUsd: "0", minUsd: `${Math.round(h.minUsd * 1e6)}`, maxAgeMs: MOST_AGE_MS, closeGapBps: Number(bandBps) } };
}
