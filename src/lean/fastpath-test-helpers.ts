/**
 * Test fixture for the new-market fast path: byte builders for the accounts discovery reads (Launcher cfg + MarketRecord, FeedRelay cfg, Core market), an in-memory chain
 * (FastConn + counters + fault injection) and an HTTP JSON-RPC server over it so the REAL scripts (lean-discover.ts, lean-fastpath.ts, lean-service.sh) run against it.
 * Not a test file (no .test.ts): imported by fastpath*.test.ts.
 */
import * as http from "node:http";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import bs58 from "bs58";
import { MAGIC, MARKET_SIZE, MktOff } from "./vendor/percolator-cli/lean/constants.js";
import { RELAY_CFG_SIZE, RELAY_VERSION } from "./vendor/companions/feedrelay.js";
import { LAUNCHER_CFG_SIZE_V7, MARKET_RECORD_SIZE } from "./vendor/companions/launcher.js";
import { ADAPTER_CFG_SIZE, AdapterOff } from "./vendor/percolator-cli/lean/constants.js";
import { deriveOracleAuth } from "./vendor/percolator-cli/lean/instructions.js";
import { FEED_SIZE } from "./pushfeed/client.ts";
import type { UserPins } from "./user-market.ts";
import type { FastConn } from "./fastpath.ts";
import { GENESIS_HASH } from "../rpc-failover.ts";

export const key = () => Keypair.generate().publicKey;
export interface Ids { percolator: PublicKey; relayProgram: PublicKey; launcher: PublicKey; dex: PublicKey; cfg: PublicKey; cfg2: PublicKey; owner: PublicKey; riskProgram: PublicKey }
export const newIds = (): Ids => ({ percolator: key(), relayProgram: key(), launcher: key(), dex: key(), cfg: key(), cfg2: key(), owner: key(), riskProgram: key() });

const w64 = (b: Buffer, o: number, v: bigint) => b.writeBigUInt64LE(v, o);
export function launcherCfgBytes(count: bigint): Buffer { const b = Buffer.alloc(LAUNCHER_CFG_SIZE_V7); b.writeUInt32LE(0x46434c50, 0); w64(b, 240, count); return b; }
export function recordBytes(a: { cfg: PublicKey; market: PublicKey; adapterCfg: PublicKey; verified: number; launchSlot: bigint; oracleClass?: number }): Buffer {
  const b = Buffer.alloc(MARKET_RECORD_SIZE); b.writeUInt32LE(0x524d4c50, 0); b[5] = a.verified; b[6] = a.oracleClass ?? 1;
  a.cfg.toBuffer().copy(b, 8); a.market.toBuffer().copy(b, 40); w64(b, 144, a.launchSlot); a.adapterCfg.toBuffer().copy(b, 176); return b;
}
export function relayCfgBytes(a: { market: PublicKey; percolator: PublicKey; guardian: PublicKey; mode?: number; version?: number }): Buffer {
  const b = Buffer.alloc(RELAY_CFG_SIZE); b.writeUInt32LE(0x594c5246, 0); b[4] = a.version ?? RELAY_VERSION; b[6] = a.mode ?? 1;
  a.percolator.toBuffer().copy(b, 8); a.guardian.toBuffer().copy(b, 168); a.market.toBuffer().copy(b, 232); return b;
}
export function coreMarketBytes(a: { dex: PublicKey; status?: number; lastOracleSlot?: bigint; maxStaleness?: bigint; oracleAuth?: PublicKey; mark?: bigint; maxMoveBps?: bigint; oiLong?: bigint; oiShort?: bigint }): Buffer {
  const b = Buffer.alloc(MARKET_SIZE); b.writeUInt32LE(MAGIC.MARKET, 0); b[MktOff.status] = a.status ?? 0; a.dex.toBuffer().copy(b, MktOff.dex);
  w64(b, MktOff.lastOracleSlot, a.lastOracleSlot ?? 0n); w64(b, MktOff.maxStaleness, a.maxStaleness ?? 600n);
  a.oracleAuth?.toBuffer().copy(b, MktOff.oracleAuth); w64(b, MktOff.markPrice, a.mark ?? 0n); w64(b, MktOff.maxMoveBps, a.maxMoveBps ?? 100n); w64(b, MktOff.imBps, 2_000n); w64(b, MktOff.mmBps, 1_000n); w64(b, MktOff.oiLong, a.oiLong ?? 0n); w64(b, MktOff.oiShort, a.oiShort ?? 0n); return b;
}

// ---- user-token markets (oracle class 0: OracleAdapter + PushFeed)
export const userIds = (i: Ids): UserPins => ({ percolator: i.percolator, dex: i.dex, oracleAdapter: key(), pushfeed: key(), set: key(), cfgs: [i.cfg, i.cfg2] });
export function adapterBytes(p: UserPins, a: { cfg: PublicKey; market: PublicKey; feed: PublicKey; percolator?: PublicKey; feedOwner?: PublicKey; feedType?: number; flags?: number; maxFeedAge?: bigint; maxConfBps?: bigint; funding?: bigint; alpha?: bigint; maxDev?: bigint }): Buffer {
  const b = Buffer.alloc(ADAPTER_CFG_SIZE), O = AdapterOff; b.writeUInt32LE(MAGIC.ADAPTER, 0); b[O.pdaBump] = deriveOracleAuth(p.oracleAdapter, a.cfg)[1]; b[O.feedType] = a.feedType ?? 0; b[O.flags] = a.flags ?? 0;
  (a.percolator ?? p.percolator).toBuffer().copy(b, O.percProg); a.market.toBuffer().copy(b, O.market); a.feed.toBuffer().copy(b, O.feedAccount); (a.feedOwner ?? p.pushfeed).toBuffer().copy(b, O.feedOwner);
  w64(b, O.maxFeedAge, a.maxFeedAge ?? 150n); w64(b, O.maxConfBps, a.maxConfBps ?? 102n); w64(b, O.fundingBpsPerStep, a.funding ?? 0n); w64(b, O.ewmaAlphaBps, a.alpha ?? 5_000n); w64(b, O.ewmaMaxDevBps, a.maxDev ?? 500n); return b;
}
export function feedBytes(a: { set: PublicKey; price?: bigint; conf?: bigint; publishSlot?: bigint; paused?: boolean }): Buffer {
  const b = Buffer.alloc(FEED_SIZE); b.writeUInt32LE(0x44454546, 0); w64(b, 8, a.price ?? 1_000_000n); w64(b, 16, a.conf ?? 0n); w64(b, 24, a.publishSlot ?? 0n); b.writeUInt32LE(0x41444650, 32); b[37] = a.paused ? 1 : 0; a.set.toBuffer().copy(b, 40); return b;
}
/** launch transaction 1 of 2: Core market + record (class 0, never activated) + count bump; `adapter()` is transaction 2 */
export function launchUser(chain: FakeChain, p: UserPins, o: { maxStaleness?: bigint; oiLong?: bigint; status?: number } = {}, feed = key()) {
  const market = key(), cfg = key(), record = key(), pda = deriveOracleAuth(p.oracleAdapter, cfg)[0];
  chain.set(market, chain.ids.percolator, coreMarketBytes({ dex: chain.ids.dex, oracleAuth: pda, mark: 1_000_000n, maxStaleness: o.maxStaleness ?? 1_500n, oiLong: o.oiLong, oiShort: o.oiLong, status: o.status, lastOracleSlot: BigInt(chain.slot) }));
  chain.set(record, chain.ids.launcher, recordBytes({ cfg: chain.ids.cfg, market, adapterCfg: cfg, verified: 0, oracleClass: 0, launchSlot: BigInt(chain.slot) }));
  chain.bump();
  const adapter = (a: Partial<Parameters<typeof adapterBytes>[1]> = {}) => { chain.set(feed, p.pushfeed, feedBytes({ set: p.set, publishSlot: BigInt(chain.slot) })); chain.set(cfg, p.oracleAdapter, adapterBytes(p, { cfg, market, feed, ...a })); };
  return { market, cfg, record, feed, adapter };
}
/** the stack manifest entries that turn user markets on */
export const userStack = (chain: FakeChain, p: UserPins) => { const s = chain.stackManifest(); return { userFeeds: { program: p.pushfeed.toBase58(), set: p.set.toBase58() }, programs: { ...s.programs, oracle_adapter: { id: p.oracleAdapter.toBase58() } } }; };

export interface Acct { owner: PublicKey; data: Buffer }
export class FakeChain implements FastConn {
  accts = new Map<string, Acct>(); slot = 1_000_000;
  calls: { method: string; at: number }[] = [];
  /** the next `n` calls of `method` (or any) throw a 429-shaped error (RPC level) */
  fail: { n: number; method?: string; status?: number } | null = null;
  /** ms each call of a method is held (the real devnet pass is slow) */
  delayMs: Record<string, number> = {};
  /** a node that does not show new accounts yet: these keys are invisible to reads and to gPA */
  hidden = new Set<string>();
  /** listed by getProgramAccounts but not readable yet by getMultipleAccounts (two nodes / two slots behind a load balancer) */
  hiddenRead = new Set<string>();
  constructor(public ids: Ids) { this.set(ids.cfg, ids.launcher, launcherCfgBytes(0n)); this.set(ids.cfg2, ids.launcher, launcherCfgBytes(0n)); }
  set(k: PublicKey, owner: PublicKey, data: Buffer) { this.accts.set(k.toBase58(), { owner, data }); }
  count(cfg: PublicKey = this.ids.cfg): bigint { return this.accts.get(cfg.toBase58())!.data.readBigUInt64LE(240); }
  bump(cfg: PublicKey = this.ids.cfg) { const a = this.accts.get(cfg.toBase58())!; a.data.writeBigUInt64LE(a.data.readBigUInt64LE(240) + 1n, 240); }
  /** launchMarket: record (verified 0) + Core market + relay cfg + count bump; returns the keys */
  launch(o: { verified?: number; guardian?: PublicKey; cfg?: PublicKey; mode?: number; dex?: PublicKey; status?: number; withRelay?: boolean } = {}) {
    const market = key(), relay = key(), record = key(), cfg = o.cfg ?? this.ids.cfg;
    this.set(market, this.ids.percolator, coreMarketBytes({ dex: o.dex ?? this.ids.dex, status: o.status, lastOracleSlot: BigInt(this.slot) }));
    if (o.withRelay !== false) this.set(relay, this.ids.relayProgram, relayCfgBytes({ market, percolator: this.ids.percolator, guardian: o.guardian ?? this.ids.owner, mode: o.mode }));
    this.set(record, this.ids.launcher, recordBytes({ cfg, market, adapterCfg: relay, verified: o.verified ?? 0, launchSlot: BigInt(this.slot) }));
    this.bump(cfg);
    return { market, relay, record };
  }
  activate(record: PublicKey, verified = 2) { this.accts.get(record.toBase58())!.data[5] = verified; }
  private rec(method: string) { this.calls.push({ method, at: Date.now() }); }
  private async gate(method: string) {
    this.rec(method);
    const d = this.delayMs[method]; if (d) await new Promise((r) => setTimeout(r, d));
    if (this.fail && this.fail.n > 0 && (!this.fail.method || this.fail.method === method)) { this.fail.n--; throw Object.assign(new Error(`${this.fail.status ?? 429} Too Many Requests`), { status: this.fail.status ?? 429 }); }
  }
  private info(a: Acct, slice?: { offset: number; length: number }): AccountInfo<Buffer> { return { executable: false, lamports: 1, owner: a.owner, rentEpoch: 0, data: slice ? a.data.subarray(slice.offset, slice.offset + slice.length) : a.data }; }
  async getMultipleAccountsInfo(keys: PublicKey[]) { await this.gate("getMultipleAccounts"); return keys.map((k) => { const a = this.accts.get(k.toBase58()); return a && !this.hidden.has(k.toBase58()) && !this.hiddenRead.has(k.toBase58()) ? this.info(a) : null; }); }
  async getSlot() { await this.gate("getSlot"); return this.slot; }
  async getProgramAccounts(program: PublicKey, config: { dataSlice?: { offset: number; length: number }; filters?: ({ dataSize: number } | { memcmp: { offset: number; bytes: string } })[] }) {
    await this.gate("getProgramAccounts");
    const out: { pubkey: PublicKey; account: AccountInfo<Buffer> }[] = [];
    for (const [k, a] of this.accts) {
      if (!a.owner.equals(program) || this.hidden.has(k)) continue;
      if (!(config.filters ?? []).every((f) => "dataSize" in f ? a.data.length === f.dataSize : a.data.subarray(f.memcmp.offset, f.memcmp.offset + bs58.decode(f.memcmp.bytes).length).equals(Buffer.from(bs58.decode(f.memcmp.bytes))))) continue;
      out.push({ pubkey: new PublicKey(k), account: this.info(a, config.dataSlice) });
    }
    return out;
  }
  reads(method?: string) { return this.calls.filter((c) => !method || c.method === method).length; }
  stackManifest(extra: Record<string, unknown> = {}) {
    const i = this.ids;
    return { schema: "percolator-lean-stack/1", network: "local", programs: { percolator: { id: i.percolator.toBase58() }, feed_relay: { id: i.relayProgram.toBase58() }, launcher: { id: i.launcher.toBase58() }, risk_controller: { id: "NOT_DEPLOYED" } },
      dex: i.dex.toBase58(), protocolOwner: i.owner.toBase58(), singletons: { launcherCfg: i.cfg.toBase58(), launcherCfgDelay300: i.cfg2.toBase58() }, ...extra };
  }
}

/** an HTTP JSON-RPC server over a FakeChain: just the methods discovery and the fast path call */
export async function serveRpc(chain: FakeChain): Promise<{ url: string; close: () => Promise<void> }> {
  const enc = (a: Acct, slice?: { offset: number; length: number }) => ({ data: [(slice ? a.data.subarray(slice.offset, slice.offset + slice.length) : a.data).toString("base64"), "base64"], executable: false, lamports: 1, owner: a.owner.toBase58(), rentEpoch: 0, space: a.data.length });
  const srv = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", async () => {
      const q = JSON.parse(body); const reply = (o: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, ...(o as object) })); };
      try {
        const [p0, p1] = q.params ?? [];
        if (q.method === "getGenesisHash") return reply({ result: GENESIS_HASH.devnet });
        if (q.method === "getSlot") { await chain.getSlot(); return reply({ result: chain.slot }); }
        if (q.method === "getMultipleAccounts") { const infos = await chain.getMultipleAccountsInfo((p0 as string[]).map((s) => new PublicKey(s))); return reply({ result: { context: { slot: chain.slot }, value: infos.map((a, i) => (a ? enc({ owner: a.owner, data: Buffer.from(a.data) }) : null)) } }); }
        if (q.method === "getProgramAccounts") {
          const filters = (p1?.filters ?? []).map((f: { dataSize?: number; memcmp?: { offset: number; bytes: string } }) => (f.dataSize !== undefined ? { dataSize: f.dataSize } : { memcmp: f.memcmp! }));
          const accts = await chain.getProgramAccounts(new PublicKey(p0), { dataSlice: p1?.dataSlice, filters });
          return reply({ result: accts.map((a) => ({ pubkey: a.pubkey.toBase58(), account: enc({ owner: a.account.owner, data: Buffer.from(a.account.data) }) })) });
        }
        return reply({ error: { code: -32601, message: `no ${q.method}` } });
      } catch (e) { const st = (e as { status?: number }).status ?? 500; res.statusCode = st; res.end(String((e as Error).message)); }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) };
}
