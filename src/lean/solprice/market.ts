/** Is this pool one for the price that these settings make? Read from the chain's own accounts: a pool of another token, or a feed in another unit, would be paid out at a price that is not its own. */
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import type { Account } from "../price/nodes.ts";
import { deriveRelayRoot, parseRelayCfg, SOURCE_PUSH } from "../rewrite/vendor/companions/feedrelay.js";
import { CANON, parseFeed, parseSet } from "../rewrite/vendor/companions/pushfeed.js";
import { deriveRcPda, RC_CFG_SIZE } from "../rewrite/vendor/companions/risk.js";
import { LAND_MS, MOST_AGE_MS } from "./orders.ts";
import { policyOf, type OrdersHome, type Settings } from "./settings.ts";

/** pools with priced orders (RiskController InitRisk) */
const V_ORDERS = 8;
/** slots, and seconds: older than this the owner's own close takes no price of the robots (PoolOrders.lean, op 16; it also wants a post made after the owner's wish, `laterPush`, which no opening can see to). Opening ends then too */
export const PUSH_AGE = 60;
/** s: so much earlier openings end by the chain's clock: a fill that is signed now may land up to 8 s later when the slots stop (`timeFor` in the server). By the slots the server counts itself (`until`) */
const LANDS_SEC = 8;
export interface Market { /** the most a side, 1e-6 USD, as the feed says; 0 while no price of the robots counts for the program (`FeedRelay.pushState`), or its relay is halted */ capUsd: bigint; /** the last slot in which the robots' last post is young enough for the owner's own close: no opening lands later */ lastSlot: number; /** the last second of the chain's clock in which an opening may be signed, for the same */ lastSec: number; /** the chain's clock in these accounts, s */ clock: number; /** the line for the servers; their `capUsd` comes with every price */ row: Record<string, unknown> }
export const accountsOf = (s: Settings, h: OrdersHome): string[] => [s.feed, h.pool.cfg, h.pool.relayCfg, s.set, SYSVAR_CLOCK_PUBKEY.toBase58()];

/** the end (s, the chain's clock) of the pool of a creator who has given notice: from then on the program opens nothing (percolator-lean, PoolLock.lean: 32 bytes at 200, the end and a mark, which counts with the program's own bit in byte 6). Infinity: it has none, or no notice was given */
const endOf = (c: Buffer): number => (c[6]! & 0x80 && c.readBigUInt64LE(216) === 0x31765f4b434f4c50n && c.readBigUInt64LE(224) === 0xd3a97c1e5b60f284n ? Number(c.readBigUInt64LE(200)) : Infinity);

/** throws, in our own words, for whatever does not fit */
export function checkMarket(s: Settings, h: OrdersHome, at: ReadonlyMap<string, Account | null>, /** the slot of these accounts */ slot: number): Market {
  const no = (why: string): never => { throw new Error(why); }, get = (k: string, owner: string, what: string) => { const a = at.get(k); return !a ? no(`${what} is not on this chain`) : a.owner !== owner ? no(`${what} belongs to another program`) : a.data; };
  const part = <T>(what: string, f: () => T): T => { try { return f(); } catch { return no(`${what} has another layout`); } };
  const { controller, cfg, relay, relayCfg } = h.pool, raw = get(s.feed, s.program, "the feed"), f = part("the feed", () => parseFeed(raw)), /** when the pushers last agreed, s: PushFeed.lean, byte 536 */ aggTime = Number(raw.readBigUInt64LE(536)), c = get(cfg, controller, "the pool"), r = part("the relay", () => parseRelayCfg(get(relayCfg, relay, "the relay"))), { bandBps } = part("the set", () => parseSet(get(s.set, s.program, "the set"))).params;
  if (bandBps < CANON.band[0] || bandBps > CANON.band[1]) no("the set's band is none that the program can hold"); // (the servers take it for how far apart a close's two prices may be)
  if (f.set.toBase58() !== s.set) no("the feed is of another set"); if (f.unitExp !== s.policy.unitExp) no(`the feed's unit is 1e${f.unitExp}, the settings' 1e${s.policy.unitExp}`); if (!f.policyHash.equals(policyOf(s).hash)) no("the feed carries the hash of another policy");
  if (c.length !== RC_CFG_SIZE || c.readUInt32LE(0) !== 0x43524c50 || c[7] !== V_ORDERS) no("the pool is none with priced orders"); const k = (o: number) => new PublicKey(c.subarray(o, o + 32)).toBase58(), core = k(8), dex = k(40), market = k(72), lp = k(104);
  if (r.mode !== 1 || r.sourceType !== SOURCE_PUSH || r.sourceAccount.toBase58() !== s.feed || r.sourceOwner.toBase58() !== s.program) no("the relay follows another price"); if (r.market.toBase58() !== market || r.percolator.toBase58() !== core || r.marketId !== c.readBigUInt64LE(232)) no("the relay is of another market than the pool");
  const p = new PublicKey(controller), clock = part("the chain's clock", () => Number(at.get(SYSVAR_CLOCK_PUBKEY.toBase58())!.data.readBigInt64LE(32))), counts = !f.paused && r.halt === 0 && f.price > 0n && f.publishSlot <= BigInt(slot) && f.conf <= (f.price * r.maxConfBps) / 10_000n;
  return { capUsd: counts ? f.capUsd : 0n, lastSlot: Number(f.publishSlot) + PUSH_AGE, lastSec: Math.min(aggTime + PUSH_AGE, endOf(c)) - LANDS_SEC, clock, row: { pool: { program: controller, cfg, percolator: core, dex, market, lpPortfolio: lp, rcPda: deriveRcPda(p, new PublicKey(cfg))[0].toBase58() }, relayCfg, relayRoot: deriveRelayRoot(new PublicKey(relay))[0].toBase58(), pusherSet: s.set, capUsd: "0", minUsd: `${Math.round(h.minUsd * 1e6)}`, maxAgeMs: MOST_AGE_MS, landMs: LAND_MS, closeGapBps: Number(bandBps) } };
}
