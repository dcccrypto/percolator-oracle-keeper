/**
 * lean/mock-feed.ts — TEST / DEVNET-FIXTURE price path (refused on mainnet by config.ts and by the entry point).
 *
 * Toly's devnet fixture (scripts/_ub-deploy.ts) does not use real Pyth feeds: each market's price account is a
 * `PriceUpdateV2`-layout account owned by his `mock_pyth` devnet program (DfXe…), written by the funder key. The
 * production path (oracle_adapter Crank reading that account, the core's clamp, funding) is unchanged; only the price
 * SOURCE is ours. This file provides the two halves the keeper's price loop needs for such a deployment:
 *
 *   - `targetsFileSource`  a SpotSource reading a JSON price file `{ "BTC": 50000.5, ... }` re-read on every poll (two
 *                          instances with different names stand in for the two exchanges the SpotGuard wants to agree);
 *   - `MockFeedHook`       an `AdapterPushHook` (the interface of Toly's PythAdapterPusher): [write the feed account,
 *                          adapter Crank] in ONE transaction. The feed write is the mock_pyth instruction on devnet and the
 *                          surfpool cheatcode `surfnet_setAccount` on a local simnet (no mock_pyth program exists there).
 *
 * The byte layout is the one in Toly's scripts/_r9-liq9-mock.ts (mockPythBytes), verified here by parsing the bytes back
 * with the vendored `parsePriceUpdateV2`.
 */
import { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  ADAPTER_CFG_SIZE, PRICE_UPDATE_V2_DISC, adapterCrank, adapterCrankStep, deriveOracleAuth, parseAdapterConfig, parsePriceUpdateV2,
  type AdapterPushHook, type Market, type SpotSource,
} from "./vendor/percolator-cli/lean/index.js";
import * as fs from "node:fs";
import { sendIxs } from "./tx.js";

export const MOCK_PYTH = new PublicKey("DfXeMgWFAVMqXewt1CBSu1wVjXvN79uaj8yvaemQnEcG");
export const MOCK_FEED_SIZE = 200;
/** confidence written with every price, bps of the price (BTC / ETH on Pyth: ~2-6 bps) */
export const MOCK_CONF_BPS = 4n;

/** the 133 bytes of a fully verified PriceUpdateV2 (exponent -8, as BTC / ETH on Pyth) */
export function mockPythBytes(a: { authority: PublicKey; feedId: string; priceE6: bigint; confE6: bigint; publishTime: bigint; postedSlot: bigint }): Buffer {
  const d = Buffer.alloc(133), price = a.priceE6 * 100n, conf = a.confE6 * 100n;
  d.writeBigUInt64LE(PRICE_UPDATE_V2_DISC, 0);
  a.authority.toBuffer().copy(d, 8);
  d[40] = 1;
  Buffer.from(a.feedId, "hex").copy(d, 41);
  d.writeBigInt64LE(price, 73); d.writeBigUInt64LE(conf, 81); d.writeInt32LE(-8, 89);
  d.writeBigInt64LE(a.publishTime, 93); d.writeBigInt64LE(a.publishTime - 1n, 101);
  d.writeBigInt64LE(price, 109); d.writeBigUInt64LE(conf, 117); d.writeBigUInt64LE(a.postedSlot, 125);
  const back = parsePriceUpdateV2(d);
  if (!back.full || back.priceE6 !== a.priceE6 || back.publishTime !== a.publishTime || back.postedSlot !== a.postedSlot) throw new Error("mockPythBytes: the bytes do not parse back as the PriceUpdateV2 that was meant");
  return d;
}

/** the mock_pyth write instruction (devnet): accounts [feed (w), authority (s)], data = the account bytes */
export function mockPythWrite(a: { feed: PublicKey; authority: PublicKey; feedId: string; priceE6: bigint; publishTime: bigint; postedSlot: bigint }): TransactionInstruction {
  const data = mockPythBytes({ ...a, confE6: (a.priceE6 * MOCK_CONF_BPS) / 10_000n });
  return new TransactionInstruction({ programId: MOCK_PYTH, keys: [{ pubkey: a.feed, isSigner: false, isWritable: true }, { pubkey: a.authority, isSigner: true, isWritable: false }], data });
}

/** surfpool cheatcode: write the feed account directly (local simnet only; the account keeps its mock_pyth owner) */
export async function surfnetSetFeed(rpcUrl: string, feed: PublicKey, data: Buffer, fetchImpl: typeof fetch = fetch): Promise<void> {
  const r = await fetchImpl(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_setAccount",
    params: [feed.toBase58(), { lamports: 2_000_000, data: Buffer.concat([data, Buffer.alloc(Math.max(0, MOCK_FEED_SIZE - data.length))]).toString("hex"), owner: MOCK_PYTH.toBase58(), executable: false }] }) });
  const j: any = await r.json();
  if (j.error) throw new Error(`surfnet_setAccount: ${JSON.stringify(j.error).slice(0, 200)}`);
}

/** the CLUSTER clock: the adapter compares publishTime with the Clock sysvar, not with this host's time */
export async function clusterClock(conn: Pick<Connection, "getSlot" | "getBlockTime">, cache: { off: number; atMs: number } | null = null): Promise<{ slot: bigint; unixTs: bigint; cache: { off: number; atMs: number } }> {
  const slot = await conn.getSlot("confirmed");
  let c = cache;
  if (!c || Date.now() - c.atMs > 20_000) {
    let t: number | null = null;
    for (const s of [slot, slot - 2, slot - 8]) { t = await conn.getBlockTime(s).catch(() => null); if (t) break; }
    if (t) c = { off: t - Math.floor(Date.now() / 1000), atMs: Date.now() };
    else if (!c) throw new Error("no block time from the RPC");
  }
  return { slot: BigInt(slot), unixTs: BigInt(Math.floor(Date.now() / 1000) + c!.off - 1), cache: c! };
}

/** a SpotSource that reads `{ "<SYMBOL>": <usd price> | null }` from `file` on every read; never throws (null = absent / unreadable) */
export function targetsFileSource(name: string, symbol: string, file: string): SpotSource {
  return {
    name,
    async read(nowMs: number) {
      try {
        const j = JSON.parse(fs.readFileSync(file, "utf8"));
        const p = j[symbol];
        return typeof p === "number" && Number.isFinite(p) && p > 0 ? { price: p, tsMs: nowMs, fetchedMs: nowMs } : null;
      } catch { return null; }
    },
  };
}
/** the same file as an exact E6 integer price (null = none) */
export function targetPriceE6(file: string, symbol: string): bigint | null {
  try {
    const p = JSON.parse(fs.readFileSync(file, "utf8"))[symbol];
    return typeof p === "number" && Number.isFinite(p) && p > 0 ? BigInt(Math.round(p * 1_000_000)) : null;
  } catch { return null; }
}

export interface MockFeedHookOptions {
  conn: Connection;
  /** local simnet: write the feed with the cheatcode at this RPC URL (default conn.rpcEndpoint) instead of mock_pyth */
  localAdminRpc?: string;
  /** signs the mock_pyth write and pays: on devnet the key that created the feed (its authority is stored in the account) */
  payer: Keypair;
  adapterProgram: PublicKey;
  adapterCfg: PublicKey;
  percolator: PublicKey;
  market: PublicKey;
  feed: PublicKey;
  feedId: string;
  price: () => bigint | null;
  log?: (l: string) => void;
  now?: () => number;
}

export class MockFeedHook implements AdapterPushHook {
  readonly authority: PublicKey;
  readonly stats = { pushes: 0, failures: 0 };
  private fundBps: bigint | null = null;
  private clock: { off: number; atMs: number } | null = null;
  private nonce = 0;
  constructor(private readonly o: MockFeedHookOptions) { this.authority = deriveOracleAuth(o.adapterProgram, o.adapterCfg)[0]; }

  private async fundingBps(): Promise<bigint> {
    if (this.fundBps !== null) return this.fundBps;
    const a = await this.o.conn.getAccountInfo(this.o.adapterCfg, "confirmed");
    if (!a || a.data.length !== ADAPTER_CFG_SIZE) throw new Error(`adapter cfg ${this.o.adapterCfg.toBase58()} not found / wrong size`);
    this.fundBps = parseAdapterConfig(Buffer.from(a.data)).fundingBpsPerStep;
    return this.fundBps;
  }

  async push(a: { m: Market; slot: bigint; extra?: (price: bigint) => TransactionInstruction[]; extraSigners?: Keypair[]; dry?: boolean; forcePost?: boolean; hold?: { price: bigint; tolBps: bigint } }):
    Promise<{ sig: string | null; slot: number | null; price: bigint; capped: boolean; posted: boolean; txs: number; fundSign?: 0 | 1; fundE6?: bigint }> {
    const o = this.o;
    const target = o.price();
    if (target === null) throw new Error("REFUSING to push: no price in the targets file");
    const c = await clusterClock(o.conn, this.clock); this.clock = c.cache;
    const isEmpty = a.m.oiLong === 0n && a.m.oiShort === 0n && a.m.rawBasisLong === 0n && a.m.rawBasisShort === 0n;
    const step = adapterCrankStep({ mark: a.m.markPrice, feedPrice: target, maxMoveBps: a.m.maxMoveBps, landingSlot: a.slot + 2n, lastOracleSlot: a.m.lastOracleSlot, isEmpty,
      fundingCfg: a.m.fundingCfg ?? 0n, fundBps: await this.fundingBps() });
    const res = { sig: null as string | null, slot: null as number | null, price: step.price, capped: step.price !== target, posted: true, txs: 0, fundSign: step.fundSign, fundE6: step.fundE6 };
    if (a.dry) return res;
    const bytes = mockPythBytes({ authority: o.payer.publicKey, feedId: o.feedId, priceE6: target, confE6: (target * MOCK_CONF_BPS) / 10_000n, publishTime: c.unixTs, postedSlot: c.slot });
    const ixs: TransactionInstruction[] = [];
    if (o.localAdminRpc !== undefined) await surfnetSetFeed(o.localAdminRpc, o.feed, bytes);
    else ixs.push(mockPythWrite({ feed: o.feed, authority: o.payer.publicKey, feedId: o.feedId, priceE6: target, publishTime: c.unixTs, postedSlot: c.slot }));
    ixs.push(adapterCrank(o.adapterProgram, { cfg: o.adapterCfg, market: o.market, feed: o.feed, percolator: o.percolator }), ...(a.extra?.(step.price) ?? []));
    this.nonce = (this.nonce + 1) % 1000;
    try {
      const sig = await sendIxs(o.conn, o.payer, ixs, 300_000 + this.nonce, a.extraSigners ?? []);
      this.stats.pushes++;
      return { ...res, sig, slot: Number(c.slot), txs: 1 };
    } catch (e) { this.stats.failures++; throw e; }
  }

  async feedPublishTime(): Promise<bigint | null> {
    const i = await this.o.conn.getAccountInfo(this.o.feed, "confirmed");
    if (!i) return null;
    try { return parsePriceUpdateV2(Buffer.from(i.data).subarray(0, 134)).publishTime; } catch { return null; }
  }
}
