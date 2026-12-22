/**
 * PushFeed pusher: one process = one key. Every tick it reads the set and its feeds, fetches the sources of every servable market, builds one value per
 * market, and posts the due markets in batched `Post` transactions. Nothing is shared with other pushers: any number of copies may run.
 * Log lines start with `PFP ` (see log.ts); the health file is written every tick.
 */
import { AddressLookupTableAccount, Keypair, PublicKey } from "@solana/web3.js";
import { appendArchive, digestOf, type BatchDoc } from "./archive.ts";
import { buildPostTx, minPostSize, planBatches, type Ctx, type TxMode } from "./batch.ts";
import { BATCH_MAX, FEED_SIZE, KIND, SET_SIZE, parseFeed, parseSet, type PostEntry } from "./client.ts";
import type { PusherConn } from "./endpoints.ts";
import { newMarketHealth, writeHealth, type HealthDoc } from "./health.ts";
import { pfp, type Log } from "./log.ts";
import { allowlistCheck, type LoadedPolicy } from "./policy.ts";
import type { MarketObs, SourceRecord } from "./pusher-types.ts";
import type { HubResult } from "./sources/index.ts";
import { computeValue, isDue, type LastPost, type SkipReason } from "./value.ts";

export const LAMPORTS_PER_SOL = 1_000_000_000;
export interface Hub { fetch(policies: LoadedPolicy["policy"][]): Promise<HubResult> }
export interface PusherOpts {
  conn: PusherConn; programId: PublicKey; set: PublicKey; payer: Keypair; policies: LoadedPolicy[]; hub: Hub; live: boolean; log: Log;
  tickMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>;
  healthFile?: string; archiveDir?: string; lut?: AddressLookupTableAccount | null;
  lowBalanceLamports?: number; balanceEveryMs?: number; confirmMs?: number; maxEntries?: number; logRepeatMs?: number;
}
export interface BatchResult { markets: string[]; entries: number; bytes: number; mode: TxMode; digest: string; dataHex: string; sig?: string; slot?: number }
export interface TickResult { skipped: Record<string, string>; notDue: string[]; batches: BatchResult[]; sent: number; error?: string }

export class PushFeedPusher {
  keyIdx = -1;
  private lastPost = new Map<string, LastPost & { slot?: number }>();
  private h: HealthDoc;
  private lastLog = new Map<string, { text: string; atMs: number }>();
  private lastBalanceMs = -Infinity;
  private kindState = new Map<string, boolean>();
  private stopped = false;
  constructor(private o: PusherOpts) {
    this.h = {
      startedAt: new Date((o.now ?? Date.now)()).toISOString(), at: "", pusher: o.payer.publicKey.toBase58(), keyIdx: null, dryRun: !o.live, tickMs: o.tickMs ?? 2_000, ticks: 0,
      payerLamports: null, payerLow: false, consecutiveTxFailures: 0, txLanded: 0, txFailed: 0, lastError: "", sourceKinds: {},
      markets: Object.fromEntries(o.policies.map((p) => [p.policy.market, newMarketHealth(p.policy.market, p.policy.feed)])),
    };
  }
  private now() { return (this.o.now ?? Date.now)(); }
  private sleep(ms: number) { return (this.o.sleep ?? ((m: number) => new Promise<void>((r) => setTimeout(r, m))))(ms); }
  /** log on change, and again at most every logRepeatMs while the same condition holds */
  private logOnce(key: string, line: string) {
    const t = this.now(), prev = this.lastLog.get(key);
    if (prev && prev.text === line && t - prev.atMs < (this.o.logRepeatMs ?? 30_000)) return;
    this.lastLog.set(key, { text: line, atMs: t }); this.o.log(line);
  }
  get health(): HealthDoc { return this.h; }
  setLut(l: AddressLookupTableAccount | null) { this.o.lut = l; }
  stop() { this.stopped = true; }

  /** Reads the set; refuses (throws) when this key is not a live key of it. */
  async init(): Promise<void> {
    const { value } = await this.o.conn.getMultipleAccountsInfoAndContext([this.o.set], "confirmed");
    const info = value[0];
    if (!info || !info.owner.equals(this.o.programId) || info.data.length !== SET_SIZE) throw new Error(`refusing to start: ${this.o.set.toBase58()} is not a PushFeed set account owned by the program`);
    const s = parseSet(Buffer.from(info.data));
    const idx = s.keys.findIndex((k) => k.live && k.key.equals(this.o.payer.publicKey));
    if (idx < 0) throw new Error(`refusing to start: pusher key ${this.o.payer.publicKey.toBase58()} is not a live key in the set`);
    this.keyIdx = idx; this.h.keyIdx = idx;
    this.o.log(pfp("START", { pusher: this.o.payer.publicKey.toBase58(), keyIdx: idx, k: s.params.k, nLive: s.nLive, markets: this.o.policies.map((p) => p.policy.market).join(","), mode: this.o.live ? "live" : "dryrun" }));
  }

  private skip(market: string, reason: SkipReason | "rpc" | "onchain_skip", detail: string, res: TickResult) {
    const m = this.h.markets[market]!;
    m.skips[reason] = (m.skips[reason] ?? 0) + 1; m.lastReason = reason; m.consecutiveFailures++;
    res.skipped[market] = reason;
    this.logOnce(`skip:${market}:${reason}`, pfp("SKIP", { market, reason, detail }));
  }

  async tick(): Promise<TickResult> {
    const res: TickResult = { skipped: {}, notDue: [], batches: [], sent: 0 };
    const nowMs = this.now(), nowSec = Math.floor(nowMs / 1000);
    this.h.ticks++;
    try { await this.tickInner(res, nowMs, nowSec); }
    catch (e) { res.error = (e as Error)?.message ?? String(e); this.h.lastError = res.error.slice(0, 300); this.logOnce("fail:tick", pfp("FAIL", { stage: "tick", err: this.h.lastError })); }
    this.h.at = new Date(this.now()).toISOString();
    writeHealth(this.o.healthFile, this.h);
    return res;
  }

  private async tickInner(res: TickResult, nowMs: number, nowSec: number) {
    const { conn, policies, payer } = this.o;
    const feedKeys = policies.map((p) => new PublicKey(p.policy.feed));
    const { context, value } = await conn.getMultipleAccountsInfoAndContext([this.o.set, ...feedKeys], "confirmed");
    const setInfo = value[0];
    if (!setInfo || !setInfo.owner.equals(this.o.programId) || setInfo.data.length !== SET_SIZE) throw new Error("set account missing or not owned by the program");
    const set = parseSet(Buffer.from(setInfo.data));
    const idx = set.keys.findIndex((k) => k.live && k.key.equals(payer.publicKey));
    const dropAll = (reason: SkipReason, detail: string) => { for (const p of policies) this.skip(p.policy.market, reason, detail, res); };
    if (idx < 0) { this.keyIdx = -1; this.h.keyIdx = null; this.logOnce("alert:key", pfp("ALERT", { kind: "key_not_live", pusher: payer.publicKey.toBase58() })); dropAll("key_inactive", "this key is not live in the set"); await this.balance(nowMs); return; }
    this.keyIdx = idx; this.h.keyIdx = idx;
    const keyEnt = set.keys[idx]!;
    if (keyEnt.activeFrom > BigInt(context.slot)) { dropAll("key_inactive", `key becomes active at slot ${keyEnt.activeFrom}`); await this.balance(nowMs); return; }

    // 1. which markets may be served
    const servable: LoadedPolicy[] = [], stored = new Map<string, bigint>();
    policies.forEach((lp, i) => {
      const m = this.h.markets[lp.policy.market]!, info = value[i + 1];
      m.servable = false;
      if (!info || !info.owner.equals(this.o.programId) || info.data.length !== FEED_SIZE) return this.skip(lp.policy.market, "feed_mismatch", "feed account missing or not owned by the program", res);
      const f = parseFeed(Buffer.from(info.data));
      if (!f.set.equals(this.o.set)) return this.skip(lp.policy.market, "feed_mismatch", "feed belongs to another set", res);
      if (f.unitExp !== lp.policy.unitExp) return this.skip(lp.policy.market, "feed_mismatch", `on-chain unitExp ${f.unitExp} != policy ${lp.policy.unitExp}`, res);
      if (f.pending.kind === KIND.setPolicy) this.logOnce(`alert:setpolicy:${lp.policy.market}`, pfp("ALERT", { kind: "setpolicy_pending", market: lp.policy.market, proposed: f.pending.policy.toString("hex"), effectiveSlot: f.pending.effectiveSlot }));
      const bad = allowlistCheck(lp, f.policyHash);
      if (bad) return this.skip(lp.policy.market, "allowlist", bad, res);
      if (f.paused) return this.skip(lp.policy.market, "paused", "feed is paused", res);
      const mine = f.posts[idx]!;
      m.onchainPostSlot = mine.gen === keyEnt.gen ? mine.postSlot.toString() : null;
      if (mine.gen === keyEnt.gen && mine.pubTime > 0n) stored.set(lp.policy.market, mine.pubTime);
      m.servable = true; servable.push(lp);
    });

    // 2. sources and values
    const obsByMarket = new Map<string, MarketObs>(), entries: (PostEntry & { market: string })[] = [], dueInfo = new Map<string, string>();
    if (servable.length) {
      const hub = await this.o.hub.fetch(servable.map((l) => l.policy));
      for (const [kind, st] of hub.kinds) {
        const prev = this.kindState.get(kind);
        this.h.sourceKinds[kind] = { ok: st.ok, ...(st.err ? { err: st.err.slice(0, 200) } : {}) };
        if (prev !== st.ok) this.o.log(pfp("SOURCE", { kind, ok: st.ok, err: st.err }));
        this.kindState.set(kind, st.ok);
      }
      for (const lp of servable) {
        const p = lp.policy, m = this.h.markets[p.market]!;
        const v = computeValue(p, hub.obs.get(p.market) ?? [], nowSec, { confCapBps: set.params.confCapBps, maxAgeSecs: set.params.maxAgeSecs, ...(stored.has(p.market) ? { storedPubTime: stored.get(p.market)! } : {}) });
        m.sourcesTotal = p.sources.length; m.sourcesFresh = v.all.filter((x) => x.state === "fresh").length;
        if (!v.ok) { this.skip(p.market, v.reason, v.detail, res); continue; }
        m.lastValue = { price: v.price.toString(), conf: v.conf.toString(), pubTime: v.pubTime.toString(), atSec: nowSec };
        const due = isDue(p, v.price, this.lastPost.get(p.market), nowSec);
        if (!due.due) { res.notDue.push(p.market); m.lastReason = "not_due"; m.consecutiveFailures = 0; continue; }
        dueInfo.set(p.market, due.why);
        const srcRecs: SourceRecord[] = v.all.map((x) => ({ kind: x.kind, id: x.id, price: x.price ?? null, time: x.time ?? null, state: x.state, used: x.state === "fresh", ...(x.err ? { err: x.err.slice(0, 120) } : {}) }));
        obsByMarket.set(p.market, { market: p.market, feed: p.feed, policyHash: lp.hashHex, unitExp: p.unitExp, sources: srcRecs, value: { price: v.price.toString(), conf: v.conf.toString(), pubTime: v.pubTime.toString(), policyTag: lp.tag } });
        entries.push({ market: p.market, feed: new PublicKey(p.feed), price: v.price, conf: v.conf, pubTime: v.pubTime, policyTag: lp.tag });
      }
    }

    // 3. batches: by measured serialized size, at most 28 entries each
    const c: Ctx = { prog: this.o.programId, pusher: payer.publicKey, set: this.o.set, keyIdx: idx };
    const batches = entries.length ? planBatches(entries, (b) => minPostSize(c, b, this.o.lut), Math.min(this.o.maxEntries ?? BATCH_MAX, BATCH_MAX)) : [];
    if (batches.length) {
      const bh = this.o.live ? await conn.getLatestBlockhash("confirmed") : { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 };
      for (const b of batches) {
        const doc: BatchDoc = { v: 1, pusher: payer.publicKey.toBase58(), tickSec: nowSec, markets: b.map((e) => obsByMarket.get(e.market)!) };
        const digest = digestOf(doc);
        const built = buildPostTx(c, payer, b, digest, bh.blockhash, this.o.lut);
        const br: BatchResult = { markets: b.map((e) => e.market), entries: b.length, bytes: built.bytes, mode: built.mode, digest: digest.toString("hex"), dataHex: Buffer.from(built.tx.message.compiledInstructions[0]!.data).toString("hex") };
        res.batches.push(br);
        const list = b.map((e) => `${e.market}:${e.price}±${e.conf}`).join(" ");
        if (!this.o.live) { this.o.log(pfp("DRYRUN", { markets: br.markets.length, bytes: br.bytes, mode: br.mode, digest: br.digest.slice(0, 16), post: list, due: [...dueInfo].map(([m, w]) => `${m}=${w}`).join(",") })); continue; }
        try {
          if (this.o.archiveDir) appendArchive(this.o.archiveDir, digest, doc);
          const sig = await conn.sendRawTransaction(built.tx.serialize(), { skipPreflight: true, maxRetries: 3 });
          br.sig = sig;
          this.o.log(pfp("POST", { markets: br.markets.length, bytes: br.bytes, mode: br.mode, digest: br.digest.slice(0, 16), sig: sig.slice(0, 12), post: list }));
          const slot = await this.confirm(sig);
          br.slot = slot; res.sent++;
          this.h.txLanded++; this.h.consecutiveTxFailures = 0;
          for (const e of b) {
            this.lastPost.set(e.market, { price: e.price, atSec: nowSec, slot });
            const m = this.h.markets[e.market]!; m.lastLandedSlot = slot; m.consecutiveFailures = 0; m.lastReason = "posted";
          }
          this.o.log(pfp("LAND", { sig: sig.slice(0, 12), slot, markets: br.markets.length }));
        } catch (e) {
          this.h.txFailed++; this.h.consecutiveTxFailures++;
          const err = ((e as Error)?.message ?? String(e)).slice(0, 300); this.h.lastError = err;
          for (const m of br.markets) this.h.markets[m]!.consecutiveFailures++;
          this.o.log(pfp("FAIL", { stage: "post", consecutive: this.h.consecutiveTxFailures, markets: br.markets.join(","), err }));
          break; // the next tick builds fresh values with a fresh blockhash
        }
      }
    }
    this.checkOnchainSkips(value, keyEnt.gen, idx, context.slot);
    await this.balance(nowMs);
  }

  /** A landed tx whose entry the program skipped (EVT 164): the feed's record for our key is still older than the landing slot. Counted and alerted, not re-sent faster than the heartbeat. */
  private checkOnchainSkips(value: ({ data: Buffer } | null)[], gen: number, idx: number, ctxSlot: number) {
    this.o.policies.forEach((lp, i) => {
      const lp1 = this.lastPost.get(lp.policy.market), info = value[i + 1];
      if (!lp1?.slot || !info || ctxSlot < lp1.slot || info.data.length !== FEED_SIZE) return;
      const mine = parseFeed(Buffer.from(info.data)).posts[idx]!;
      if (mine.gen !== gen || mine.postSlot < BigInt(lp1.slot)) {
        const m = this.h.markets[lp.policy.market]!; m.skips.onchain_skip = (m.skips.onchain_skip ?? 0) + 1;
        this.logOnce(`alert:onchain:${lp.policy.market}`, pfp("ALERT", { kind: "entry_skipped_onchain", market: lp.policy.market, landedSlot: lp1.slot, storedPostSlot: mine.postSlot }));
        this.lastPost.delete(lp.policy.market); // retry on the next tick (still at most one tx per tick)
      }
    });
  }

  private async confirm(sig: string): Promise<number> {
    const deadline = this.now() + (this.o.confirmMs ?? 10_000);
    for (;;) {
      const st = (await this.o.conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Error(`transaction ${sig.slice(0, 12)} failed: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return st.slot;
      if (this.now() > deadline) throw new Error(`transaction ${sig.slice(0, 12)} not confirmed in time`);
      await this.sleep(400);
    }
  }

  private async balance(nowMs: number) {
    if (nowMs - this.lastBalanceMs < (this.o.balanceEveryMs ?? 60_000)) return;
    this.lastBalanceMs = nowMs;
    try {
      const lamports = await this.o.conn.getBalance(this.o.payer.publicKey, "confirmed");
      this.h.payerLamports = lamports; this.h.payerLow = lamports < (this.o.lowBalanceLamports ?? 0.5 * LAMPORTS_PER_SOL);
      if (this.h.payerLow) this.logOnce("alert:balance", pfp("ALERT", { kind: "low_balance", sol: (lamports / LAMPORTS_PER_SOL).toFixed(4), pusher: this.o.payer.publicKey.toBase58() }));
    } catch (e) { this.o.log(pfp("FAIL", { stage: "balance", err: ((e as Error)?.message ?? "").slice(0, 120) })); }
  }

  /** Tick loop: ticks never overlap and start at least tickMs apart. */
  async run(): Promise<void> {
    const every = this.o.tickMs ?? 2_000;
    while (!this.stopped) {
      const t0 = this.now();
      await this.tick();
      const wait = every - (this.now() - t0);
      if (wait > 0 && !this.stopped) await this.sleep(wait);
    }
    this.o.log(pfp("STOP", {}));
  }
}
