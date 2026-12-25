/**
 * Test world for the wake: the real UserFeeds, PushFeedPusher, SourceHub and PoolReader over a fake chain, a fake websocket and mocked timers.
 * wake.ts is imported only when it is there, so the timing tests also run (and fail) on a tree without it: that tree gets the entry point's own poll loop.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { Keypair, PublicKey, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import type { PusherConn } from "./endpoints.ts";
import { PushFeedPusher } from "./pusher.ts";
import { PoolReader } from "./sources/pool.ts";
import { SourceHub } from "./sources/index.ts";
import { PROG, SET, feedAccount, setAccount } from "./testkit.ts";
import { expandUserPolicy, memoText, USDC_MINT, type FeedEvent } from "./user-policy.ts";
import { policyHashOf } from "./policy.ts";
import { feedLogAddress, mergePolicies, UserFeeds, type FeedConn } from "./user-feeds.ts";
import { deriveRoot, ROOT_SIZE } from "./client.ts";

export const T0 = 1_800_000_000_000; // a multiple of the 20 s tick
const WHIRLPOOL = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const acct = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({ data, owner, lamports: 1, executable: false });
const key = () => Keypair.generate().publicKey;

export class FakeSocket {
  static all: FakeSocket[] = [];
  static refuse = false;
  onopen: ((e: unknown) => void) | null = null; onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code?: number }) => void) | null = null; onerror: ((e: unknown) => void) | null = null;
  sent: any[] = [];
  constructor() {
    FakeSocket.all.push(this);
    setTimeout(() => { if (FakeSocket.refuse) this.onerror?.({}); else this.onopen?.({}); }, 100);
  }
  send(s: string) { const m = JSON.parse(s); this.sent.push(m); setTimeout(() => this.onmessage?.({ data: JSON.stringify(m.id === 1 ? { jsonrpc: "2.0", id: 1, result: 7 } : { jsonrpc: "2.0", id: m.id, error: { code: -32602 } }) }), 50); }
  close() {}
  notify() { this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method: "logsNotification", params: { result: { value: { logs: ["anything"] } }, subscription: 7 } }) }); }
}

export async function world(t: TestContext, o: { phaseMs?: number; wake?: boolean; startAtMs?: number; warm?: boolean; /** as the live set and pushers have them: 100 and 10_000 */ confCapBps?: bigint; tickMs?: number } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: o.startAtMs ?? T0 });
  FakeSocket.all = []; FakeSocket.refuse = false;
  const wake = await import("./wake.ts").catch(() => null);
  const warmMod = o.warm ? await import("./warm.ts").catch(() => null) : null;
  const payer = Keypair.generate(), adapter = key(), core = key();
  const accounts = new Map<string, AccountInfo<Buffer>>([[SET.toBase58(), setAccount({ keys: [{ key: payer.publicKey }], ...(o.confCapBps ? { confCapBps: o.confCapBps } : {}) })]]);
  const log: { signature: string; err: null; memo: string; blockTime: number }[] = [];
  // the root account, and who signed which transaction of the log
  const admin = key(), root = Buffer.alloc(ROOT_SIZE);
  admin.toBuffer().copy(root, 8);
  accounts.set(deriveRoot(PROG)[0].toBase58(), acct(root, PROG));
  const signers = new Map<string, PublicKey>();
  const logs: string[] = [], posts: { atMs: number; feeds: string[] }[] = [];
  const stats = { polls: 0, polling: 0, pollPeak: 0, ticks: 0, ticking: 0, tickPeak: 0, marketChecks: 0 };
  let gpaDelayMs = 0;

  const feedConn: FeedConn = {
    async getSignaturesForAddress(a, q) {
      assert.equal(a.toBase58(), feedLogAddress(PROG, SET).toBase58()); stats.polls++;
      const to = q.until ? log.findIndex((x) => x.signature === q.until) : -1;
      return log.slice(0, to < 0 ? log.length : to);
    },
    async getTransaction(sig) {
      const k = signers.get(sig);
      return k ? { meta: { err: null }, transaction: { message: { staticAccountKeys: [k], header: { numRequiredSignatures: 1 } } } } : null;
    },
    async getMultipleAccountsInfo(keys) { return keys.map((k) => accounts.get(k.toBase58()) ?? null); },
    async getProgramAccounts() { stats.marketChecks++; if (gpaDelayMs) await new Promise((r) => setTimeout(r, gpaDelayMs)); return []; },
  };
  const conn: PusherConn = {
    async getMultipleAccountsInfoAndContext(keys) { return { context: { slot: Math.floor(Date.now() / 400) }, value: keys.map((k) => accounts.get(k.toBase58()) ?? null) }; },
    async getBalance() { return 2e9; },
    async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9, slot: Math.floor(Date.now() / 400) }; },
    async sendRawTransaction(raw) {
      const m = VersionedTransaction.deserialize(Buffer.from(raw)).message, k = m.getAccountKeys();
      posts.push({ atMs: Date.now(), feeds: m.compiledInstructions[0]!.accountKeyIndexes.slice(2).map((i) => k.get(i)!.toBase58()) });
      return `sig${posts.length}`.padEnd(88, "x");
    },
    async getSignatureStatuses(s) { return { value: s.map(() => null) }; },
  };

  const pools = new Map<string, AccountInfo<Buffer>>(), prices = new Map<string, number>();
  const poolConn = { async getMultipleAccountsInfo(keys: PublicKey[]) { return keys.map((k) => pools.get(k.toBase58()) ?? null); } };
  /** a whirlpool of `mint` against USDC at $1, deep enough for the liquidity floor */
  function addPool(mint: PublicKey): PublicKey {
    const pool = key(), va = key(), vb = key(), usdc = new PublicKey(USDC_MINT), d = Buffer.alloc(653);
    Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d, 0);
    d.writeBigUInt64LE(1_000_000n * 1_000_000n, 49); // liquidity at the price: a pool without any is refused
    d.writeBigUInt64LE(1n, 73); // sqrtPrice 2^64 = price 1
    mint.toBuffer().copy(d, 101); va.toBuffer().copy(d, 133); usdc.toBuffer().copy(d, 181); vb.toBuffer().copy(d, 213);
    pools.set(pool.toBase58(), acct(d, WHIRLPOOL));
    for (const [v, m] of [[va, mint], [vb, usdc]] as const) { const x = Buffer.alloc(165); m.toBuffer().copy(x, 0); x.writeBigUInt64LE(1_000_000n * 1_000_000n, 64); pools.set(v.toBase58(), acct(x, WHIRLPOOL)); }
    return pool;
  }
  const fetchFn = (async (url: string) => {
    const ids = new URL(url).searchParams.get("ids")!.split(",");
    return { ok: true, status: 200, json: async () => Object.fromEntries(ids.map((i) => [i, { usdPrice: prices.get(i) ?? 1 }])) };
  }) as unknown as typeof fetch;

  /** the content of a feed that does not exist yet, its pool already on the chain */
  function plan(): FeedEvent {
    const mint = key(), feed = key();
    return { pf: 1, op: "feed", f: feed.toBase58(), m: mint.toBase58(), s: "TKN", d: 6, u: -9, p: [["wp", addPool(mint).toBase58(), "USDC"]], t: "thin", g: [] };
  }
  /** somebody trades the pool of this feed to `price` (USDC per token) */
  function push(e: FeedEvent, price: number) {
    const at = pools.get(e.p[0]![1])!, d = Buffer.from(at.data), q = BigInt(Math.round(Math.sqrt(price) * 2 ** 52)) << 12n;
    d.writeBigUInt64LE(q & 0xffff_ffff_ffff_ffffn, 65); d.writeBigUInt64LE(q >> 64n, 73); pools.set(e.p[0]![1], acct(d, WHIRLPOOL));
  }
  /** CreateFeed: the account and the memo in one transaction; returns the feed key */
  function create(e: FeedEvent = plan()): string {
    accounts.set(e.f, feedAccount({ policyHash: policyHashOf(expandUserPolicy(e)), unitExp: -9 }));
    log.unshift({ signature: `c${log.length}`, err: null, memo: `[${memoText(e).length}] ${memoText(e)}`, blockTime: Math.floor(Date.now() / 1000) });
    return e.f;
  }

  /** the pools asked for by the warm reader, one entry per call */
  const warmReads: string[][] = [];
  const warmConn = { async getMultipleAccountsInfo(keys: PublicKey[]) { warmReads.push(keys.map((k) => k.toBase58())); return poolConn.getMultipleAccountsInfo(keys); } };
  /** an entry of the log that is not a feed, signed by `signer`, written `ageSec` ago */
  function note(memo: string, x: { signer?: PublicKey; ageSec?: number } = {}) {
    const signature = `n${log.length}`;
    signers.set(signature, x.signer ?? admin);
    log.unshift({ signature, err: null, memo: `[${memo.length}] ${memo}`, blockTime: Math.floor(Date.now() / 1000) - (x.ageSec ?? 0) });
  }
  const poolReader = new PoolReader(poolConn, Date.now, undefined, 10, 30_000);
  const hub = new SourceHub({ fetchFn, nowMs: Date.now, timeoutMs: 4_000, hermes: { url: "https://h.invalid" }, jupiter: { url: "https://j.invalid" }, coingecko: { url: "https://c.invalid", plan: "demo" }, pool: poolReader, allowFixed: false });
  let warm: ReturnType<typeof import("./warm.ts").warmer> | undefined;
  const userFeeds: UserFeeds = new UserFeeds({ ...(warmMod ? { onEntry: (s: string, m: string | null, at: number | null | undefined) => warm?.note(s, m, at) } : {}), conn: feedConn, programId: PROG, set: SET, adapterProgram: adapter, coreProgram: core, stateFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-wake-")), "s.json"), log: (l) => logs.push(l) });
  const poll = userFeeds.poll.bind(userFeeds);
  userFeeds.poll = async (...a: []) => { stats.pollPeak = Math.max(stats.pollPeak, ++stats.polling); try { await poll(...a); } finally { stats.polling--; } };
  if (warmMod) warm = warmMod.warmer({ reader: new PoolReader(warmConn, Date.now, undefined, undefined, 30_000), into: poolReader, signedByAdmin: (s) => userFeeds.signedByAdmin(s), has: (f) => userFeeds.has(f), log: (l) => logs.push(l) });
  const existing = create(); // served before the test begins
  await userFeeds.poll();
  const initial = mergePolicies([], userFeeds.active());
  const pusher = new PushFeedPusher({ conn, programId: PROG, set: SET, payer, policies: initial, hub, live: true, log: (l) => logs.push(l), tickMs: o.tickMs ?? 20_000, tickPhaseMs: o.phaseMs ?? 0 });
  const fetchHub = hub.fetch.bind(hub);
  hub.fetch = async (p) => { stats.ticks++; stats.tickPeak = Math.max(stats.tickPeak, ++stats.ticking); try { return await fetchHub(p); } finally { stats.ticking--; } };
  await pusher.init();

  let stopped = false, service: { run(): Promise<void>; stop(): void; connected(): boolean } | undefined;
  if (wake && o.wake !== false) {
    service = wake.wakeService({
      ...(warm ? { warm } : {}), poll: (b) => userFeeds.poll(b), policies: () => mergePolicies([], userFeeds.active()), initial, apply: (next) => pusher.setPolicies(next), pusher, hub,
      url: "wss://test.invalid", address: feedLogAddress(PROG, SET), everyMs: 10_000, log: (l) => logs.push(l), make: () => new FakeSocket(),
    });
    void service.run();
  } else {
    void (async () => { while (!stopped) { await new Promise((r) => setTimeout(r, 10_000)); await userFeeds.poll(); pusher.setPolicies(mergePolicies([], userFeeds.active())); } })();
  }
  void pusher.run();

  const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
  /** move the mocked clock forward in 100 ms steps, letting the promises run */
  async function advance(ms: number) { for (let i = 0; i < ms; i += 100) { t.mock.timers.tick(100); await flush(); } }
  t.after(() => { stopped = true; pusher.stop(); service?.stop(); warm?.stop(); });
  await flush();
  return {
    create, plan, push, note, warmReads, userFeeds, pusher, advance, existing, posts, logs, stats, service, hub,
    notify: () => FakeSocket.all.at(-1)!.notify(), socket: () => FakeSocket.all.at(-1),
    slowMarketCheck: (ms: number) => { gpaDelayMs = ms; },
    firstPost: (feed: string) => posts.find((p) => p.feeds.includes(feed))?.atMs,
    /** the price of the last post of this feed */
    valueOf: (feed: string) => Object.values(pusher.health.markets).find((m) => m.feed === feed)?.lastValue?.price,
    postsOf: (feed: string) => posts.filter((p) => p.feeds.includes(feed)).map((p) => p.atMs),
  };
}
