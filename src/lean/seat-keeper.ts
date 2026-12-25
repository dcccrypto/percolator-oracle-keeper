/**
 * The seat keeper's duty A: settle closes that traders asked for on chain (RiskController op 16). No network of its own: `read`, `send`, `hermes`, `now`
 * and `log` are given. Also what seat-winners.ts shares with it: the chain interfaces and the pools of version 8 with their relays.
 *
 * A pushed feed: from 15 slots after the ask, one try each time the feed account has changed. Pyth: the first price at least 12 s after the ask, posted
 * under shard ids of our own, and settled before the wish is 20 s old. A wish on a pushed feed can be filled for 150 slots.
 */
import { PublicKey, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { groupInstructions } from "./pyth-pusher.ts";
import { classifyPythScratch, derivePythPriceFeedAccount, encodedVaaAddress, parsePriceUpdateV2, planPythPost, type PythAccumulatorUpdate } from "./vendor/percolator-cli/lean/pyth.js";
import { errText } from "./rewrite/core.ts";
import { deriveRelayPda, parseRelayCfg, RELAY_CFG_SIZE, SOURCE_PUSH, SOURCE_PYTH_V2 } from "./rewrite/vendor/companions/feedrelay.js";
import * as ord from "./rewrite/vendor/companions/orders.js";
import { deriveRcPda, RC_CFG_SIZE } from "./rewrite/vendor/companions/risk.js";
import * as core from "./rewrite/vendor/core2/index.js";

export interface Acc { owner: PublicKey; data: Buffer; lamports: number }
export interface Found { key: PublicKey; acc: Acc }
export interface Read {
  /** getProgramAccounts */
  scan(program: PublicKey, f: { size: number; memcmp?: { offset: number; bytes: string }[] }): Promise<Found[]>;
  accounts(keys: PublicKey[]): Promise<(Acc | null)[]>;
  /** the chain's own clock (sysvar) */
  clock(): Promise<{ slot: bigint; ts: bigint }>;
  rent(size: number): Promise<number>;
}
export type SendResult = { ok: true; dry?: boolean } | { ok: false; code: number | null; why: string };
/** simulates, then signs and sends and waits for the answer of the chain; the keeper's key pays */
export type Send = (ixs: TransactionInstruction[], o: { label: string; units: number; signers?: Keypair[] }) => Promise<SendResult>;
export interface Base { read: Read; send: Send; now: () => number; log: (s: string) => void }

// ---- pools ----
/** byte 7 of a RiskCfg whose pool trades by priced orders */
export const V_ORDERS = 8;
export interface PoolInfo { pool: ord.Pool; relayCfg: PublicKey; sourceType: number; source: PublicKey; feedId: Buffer }
const NOT_A_POOL_MS = 30_000;

export class Pools {
  private known = new Map<string, PoolInfo>(); private not = new Map<string, number>();
  constructor(private o: { read: Read; rc: PublicKey; relay: PublicKey; now: () => number; log?: (s: string) => void }) {}
  get rc() { return this.o.rc; }
  async get(cfg: PublicKey): Promise<PoolInfo | null> {
    const id = cfg.toBase58(), had = this.known.get(id); if (had) return had;
    if (this.o.now() - (this.not.get(id) ?? -Infinity) < NOT_A_POOL_MS) return null;
    const info = await this.load(cfg); if (typeof info !== "string") { this.known.set(id, info); return info; }
    this.not.set(id, this.o.now()); this.o.log?.(`pool ${id}: ${info}`); return null;
  }
  /** every pool of version 8 that has a relay */
  async all(): Promise<PoolInfo[]> {
    const found = await this.o.read.scan(this.o.rc, { size: RC_CFG_SIZE }), out: PoolInfo[] = [];
    for (const f of found) { if (f.acc.data[7] !== V_ORDERS) continue; const p = await this.get(f.key).catch(() => null); if (p) out.push(p); }
    return out;
  }
  /** a string: why this is no pool that can be served */
  private async load(cfg: PublicKey): Promise<PoolInfo | string> {
    const { read, rc, relay } = this.o, [c] = await read.accounts([cfg]); if (!c || !c.owner.equals(rc) || c.data.length !== RC_CFG_SIZE || c.data.readUInt32LE(0) !== 0x43524c50 || c.data[7] !== V_ORDERS) return "not a risk config of version 8";
    const k = (o: number) => new PublicKey(c.data.subarray(o, o + 32)), market = k(72), [m] = await read.accounts([market]); if (!m) return "its market is not there";
    const auth = core.parseMarket(m.data).oracleAuth;
    // as the program checks it (checkRelay): the relay cfg whose PDA is the market's price key
    for (const r of await read.scan(relay, { size: RELAY_CFG_SIZE, memcmp: [{ offset: 232, bytes: market.toBase58() }] })) {
      let x; try { x = parseRelayCfg(r.acc.data); } catch { continue; }
      if (!x.market.equals(market) || !deriveRelayPda(relay, r.key)[0].equals(auth)) continue;
      return { pool: { program: rc, cfg, percolator: k(8), dex: k(40), market, lpPortfolio: k(104), rcPda: deriveRcPda(rc, cfg)[0] }, relayCfg: r.key, sourceType: x.sourceType, source: x.sourceAccount, feedId: Buffer.from(x.sourceFeedId) };
    }
    return "no relay cfg for its market";
  }
}

/** Core Refresh of the portfolios that hold a place in a market */
export const refreshes = (p: ord.Pool, list: { key: PublicKey; acc: Acc }[]): TransactionInstruction[] => list.flatMap(({ key, acc }) => {
  const markets = core.marketsOf(core.parsePortfolio(acc.data));
  return markets.length ? [core.refreshPortfolio(p.percolator, { dex: p.dex, portfolio: key, markets: markets.map((m) => m.market) })] : [];
});

// ---- duty A ----
/** `publishTime` of the update is the first at or after `t`; undefined = Hermes has none yet */
export type Hermes = (t: bigint, feedId: Buffer) => Promise<PythAccumulatorUpdate | undefined>;
export const MAX_AT_ONCE = 8, SCAN_MS = 1_000, SHARD_BASE = 0x534b;
/** after a send that went through, the seat should be gone from the list; if not, try again after this */
const SENT_MS = 3_000, PYTH_AGAIN_MS = 500, BACKOFF_MS = 1_000, BACKOFF_MOST = 60_000;
const QUIET = new Set<number>([ord.OERR.notYet, ord.OERR.busy]);

interface Job { key: PublicKey; seat: ord.Seat; ask: string; /** the feed account at the last try */ seen: Buffer | null; after: number; fails: number; late: boolean }
export interface Stats { asked: number; running: number; settled: number; quiet: number; failed: number; late: number }

export class Settler {
  private jobs = new Map<string, Job>(); private running = new Map<string, Promise<void>>(); private lanes = new Set<string>(); private scannedAt = -Infinity; private ticking = false;
  readonly stats = { settled: 0, quiet: 0, failed: 0, late: 0 };
  constructor(private o: Base & { pools: Pools; payer: PublicKey; hermes: Hermes; shardBase?: number; max?: number }) {}
  health(): Stats { return { asked: this.jobs.size, running: this.running.size, ...this.stats }; }
  /** all tries that run now */
  async idle() { await Promise.all(this.running.values()); }

  private async scan() {
    // base58 of the bytes 1 (the owner asks) and 2 (the pool closes the seat: op 21)
    const rc = this.o.pools.rc, found = (await Promise.all(["2", "3"].map((bytes) => this.o.read.scan(rc, { size: ord.SEAT_SIZE, memcmp: [{ offset: 6, bytes }] })))).flat(), still = new Set<string>();
    for (const f of found) {
      let seat: ord.Seat; try { seat = ord.seatFields(rc, f.acc); } catch { continue; }
      if (!seat.asked) continue;
      const id = f.key.toBase58(), ask = `${seat.askSlot}/${seat.askTime}`, j = this.jobs.get(id); still.add(id);
      if (j?.ask === ask) j.seat = seat; else this.jobs.set(id, { key: f.key, seat, ask, seen: null, after: 0, fails: 0, late: false });
    }
    for (const id of this.jobs.keys()) if (!still.has(id)) this.jobs.delete(id);
  }

  /** call often (a few times a second); it never waits for a try to end */
  async tick(): Promise<void> {
    if (this.ticking) return; this.ticking = true;
    try {
      if (this.o.now() - this.scannedAt >= SCAN_MS) { this.scannedAt = this.o.now(); await this.scan(); }
      const max = this.o.max ?? MAX_AT_ONCE; if (!this.jobs.size || this.running.size >= max) return;
      const now = this.o.now(), clock = await this.o.read.clock();
      // the ones that fail go last, so that they do not keep the places
      const due = [...this.jobs.entries()].filter(([id, j]) => !this.running.has(id) && now >= j.after).sort(([, a], [, b]) => a.fails - b.fails || Number(b.seat.forced) - Number(a.seat.forced) || Number(a.seat.askSlot - b.seat.askSlot));
      const ready: { id: string; j: Job; p: PoolInfo }[] = [];
      for (const [id, j] of due) {
        try { const p = await this.o.pools.get(j.seat.rcfg); if (p) ready.push({ id, j, p }); } catch (e) { this.o.log(`settle ${id}: pool: ${errText(e)}`); j.after = now + BACKOFF_MS; }
      }
      const feeds = ready.filter((x) => x.p.sourceType === SOURCE_PUSH), data = feeds.length ? await this.o.read.accounts(feeds.map((x) => x.p.source)) : [];
      const feedOf = new Map(feeds.map((x, i) => [x.id, data[i]?.data]));
      for (const { id, j, p } of ready) {
        if (this.running.size >= max) break;
        if (p.sourceType === SOURCE_PUSH) {
          const feed = feedOf.get(id); if (clock.slot > j.seat.askSlot + ord.PUSH_LIFE) { this.tooLate(id, j, `${ord.PUSH_LIFE} slots`); continue; }
          if (!feed || clock.slot < j.seat.askSlot + ord.PUSH_DELAY || j.seen?.equals(feed)) continue;
          j.seen = Buffer.from(feed); this.start(id, j, () => this.settle(j, p, p.source));
        } else if (p.sourceType === SOURCE_PYTH_V2) {
          if (clock.ts > j.seat.askTime + ord.ASK_LIFE) { this.tooLate(id, j, `${ord.ASK_LIFE} s`); continue; }
          if (clock.ts < j.seat.askTime + ord.ASK_DELAY) continue;
          this.start(id, j, () => this.pyth(j, p));
        }
      }
    } finally { this.ticking = false; }
  }

  private tooLate(id: string, j: Job, life: string) { if (j.late) return; j.late = true; this.stats.late++; this.o.log(`settle ${id}: more than ${life} old; only its owner can drop it`); }

  private start(id: string, j: Job, f: () => Promise<SendResult | "later">) {
    const run = (async () => {
      let r: SendResult | "later";
      try { r = await f(); } catch (e) { r = { ok: false, code: null, why: errText(e) }; }
      const now = this.o.now();
      if (r === "later") { j.after = now + PYTH_AGAIN_MS; return; }
      if (r.ok) { if (!r.dry) this.stats.settled++; j.fails = 0; j.seen = null; j.after = now + SENT_MS; this.o.log(`settle ${id}: ${r.dry ? "(dry) would be sent" : "done"}`); }
      else if (r.code !== null && QUIET.has(r.code)) { this.stats.quiet++; j.after = now + (j.seen ? 0 : PYTH_AGAIN_MS); }
      else { this.stats.failed++; j.fails++; j.seen = null; j.after = now + Math.min(BACKOFF_MOST, BACKOFF_MS * 2 ** (j.fails - 1)); this.o.log(`settle ${id}: ${r.code ?? ""} ${r.why} (try ${j.fails})`); }
    })().finally(() => this.running.delete(id));
    this.running.set(id, run);
  }

  private async settle(j: Job, p: PoolInfo, price: PublicKey): Promise<SendResult> {
    const keys = [j.seat.portfolio, p.pool.lpPortfolio], got = await this.o.read.accounts(keys);
    const list = keys.map((key, i) => { const acc = got[i]; if (!acc) throw new Error(`no portfolio ${key.toBase58()}`); return { key, acc }; });
    return this.o.send([...refreshes(p.pool, list), ord.settleClose(p.pool, { seat: j.key, portfolio: j.seat.portfolio, relayCfg: p.relayCfg, price })], { label: `settle ${j.key.toBase58()}`, units: 250_000 });
  }

  /** post the update of the right second to a push account of our own, then settle with it */
  private async pyth(j: Job, p: PoolInfo): Promise<SendResult | "later"> {
    const t = j.seat.askTime + ord.ASK_DELAY, update = await this.o.hermes(t, p.feedId); if (!update) return "later";
    const u = update.updates.find((x) => x.feedId.equals(p.feedId)); if (!u) throw new Error("Hermes: the update has not this feed");
    if (!(u.prevPublishTime < t && t <= u.publishTime)) throw new Error(`Hermes: not the first update at ${t} (published ${u.publishTime}, the one before ${u.prevPublishTime})`);
    // one job per feed and shard at a time: a newer price in the same account would take this one's place
    const base = this.o.shardBase ?? SHARD_BASE, feed = p.feedId.toString("hex"), ids = Array.from({ length: this.o.max ?? MAX_AT_ONCE }, (_, i) => base + i);
    const at = ids.map((s) => derivePythPriceFeedAccount(s, p.feedId)), had = await this.o.read.accounts(at);
    const times = had.map((a) => { try { return a ? parsePriceUpdateV2(a.data) : null; } catch { return null; } });
    const same = times.findIndex((x) => x?.publishTime === u.publishTime && x.prevPublishTime === u.prevPublishTime);
    if (same >= 0) return this.settle(j, p, at[same]!);
    const lane = ids.findIndex((s, i) => !this.lanes.has(`${feed}/${s}`) && (times[i]?.publishTime ?? -1n) < u.publishTime);
    if (lane < 0) return "later";
    const name = `${feed}/${ids[lane]}`; this.lanes.add(name);
    try {
      const posted = await this.post(j, update, p.feedId, ids[lane]!); if (!posted.ok || posted.dry) return posted;
      if ((await this.o.read.clock()).ts > j.seat.askTime + ord.ASK_LIFE) return { ok: false, code: null, why: "posted too late to settle" };
      return await this.settle(j, p, at[lane]!);
    } finally { this.lanes.delete(name); }
  }

  private async post(j: Job, update: PythAccumulatorUpdate, feedId: Buffer, shardId: number): Promise<SendResult> {
    const { read, payer } = this.o, seed = `sk-${j.key.toBase58().slice(0, 24)}`, scratch = await encodedVaaAddress(payer, seed);
    const [info] = await read.accounts([scratch]), rentLamports = await read.rent(46 + update.vaa.length);
    const plan = await planPythPost({ payer, update, feeds: [feedId], shardId, seed, rentLamports, scratchState: classifyPythScratch(info) });
    const units = Math.min(1_400_000, plan.computeUnits + 40_000);
    let last: SendResult = { ok: true };
    for (const g of groupInstructions([...plan.open, ...plan.verifyAndUpdate, plan.close], payer, units)) {
      last = await this.o.send(g, { label: `pyth post for ${j.key.toBase58()}`, units }); if (!last.ok || last.dry) return last;
    }
    return last;
  }
}
