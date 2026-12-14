/**
 * lean/relay.ts — crank of FeedRelay mode-1 markets ("relay-as-oracleAuth": price + premium funding).
 *
 * The companion (Companions/FeedRelay.lean, spec specs/feed-relay.md §"Premium funding") makes the relay PDA the market's
 * oracleAuth. Its permissionless `Crank` (op 3) reads the source price account, computes the clamped price step with Toly's
 * `computeCrankStep` and the premium funding rate from Core's own `premiumEwma`, and CPIs Core `UpdateOracle` with
 * (price, fundSign, fundE6). Nobody pays for that crank, so the keeper does. Funding is paid only when the crank lands, in
 * chunks of at least `minFundDt` slots (a crank of an unchanged price sooner than that is refused: 971 tooSoon).
 *
 * What this module does, per relay market and tick (1 getMultipleAccounts):
 *   - reads RelayCfg + Market (+ the source price account), skips with an ALARM when the relay is halted / the market is not
 *     ACTIVE / the source is stale;
 *   - decides: price due (|target - mark| >= threshold, or oracle age >= heartbeat x maxStaleness) or funding due (open
 *     interest on both sides, funding enabled, `fundEveryMs` since the last crank);
 *   - mock source (devnet fixture / local simnet): writes the source price account from the targets file in the same
 *     transaction (mock_pyth write on devnet, `surfnet_setAccount` on a local simnet); external source: nothing written;
 *   - simulate, send, and log the effect on the relay's own counters (crankCount, cumFundE6, fundCarry) and on the market.
 *
 * NOT done: mode-0 relays (Push + the adapter crank: those go through the ordinary price loop), halt/unhalt (guardian only),
 * choosing a source. The relay client is vendored byte for byte from the companions repo (vendor/companions/PROVENANCE.json).
 */
import { Connection, Keypair, PublicKey, type AccountInfo, type TransactionInstruction } from "@solana/web3.js";
import { STATUS, errText, parseMarket, parsePriceUpdateV2, type Market } from "./vendor/percolator-cli/lean/index.js";
import { RERR, RELAY_CFG_SIZE, crank, deriveRelayPda, parseRelayCfg } from "./vendor/companions/feedrelay.js";
import { mockPythBytes, mockPythWrite, surfnetSetFeed, targetPriceE6, clusterClock, MOCK_CONF_BPS } from "./mock-feed.js";
import { errLabel, sendIxs, simulateIxs } from "./tx.js";

export interface RelayMarketCfg {
  /** label in logs */
  name: string;
  /** key in the targets file (mock source) */
  symbol: string;
  relayProgram: PublicKey;
  cfg: PublicKey;
  market: PublicKey;
}

export interface RelayCrankerOptions {
  conn: Connection;
  /** pays the crank */
  payer: Keypair;
  /** mock source: signs the mock_pyth write (the authority stored in the source account) */
  feedKey?: Keypair;
  percolator: PublicKey;
  markets: RelayMarketCfg[];
  priceSource: "mock" | "external";
  targetsFile?: string;
  /** local simnet: surfpool cheatcode RPC for the mock source write */
  localAdminRpc?: string;
  live: boolean;
  log?: (l: string) => void;
  now?: () => number;
  pollMs?: number;
  thresholdBps?: number;
  heartbeatFraction?: number;
  /** funding crank cadence while OI is open on both sides */
  fundEveryMs?: number;
  cuLimit?: number;
}

export interface RelayStats {
  ticks: number; tickErrors: number; consecutiveErrors: number;
  cranks: number; fundingCranks: number; failed: number; halted: number;
  /** Σ over cranks of the relay's own cumFundE6 delta (E6 of price, summed over cranks) */
  fundE6Sent: bigint;
  lastOkMs: number | null;
  perMarket: Record<string, { crankCount: string; cumFundE6: string; lastFundSign: number | null; markPrice: string; age: string; halted: boolean; lastSig: string | null }>;
}

/** v2 layout (uncommitted at the vendored commit): unpaid-funding carry @336 (u64) and its sign @344; both read 0 on a v1 relay */
const carryOf = (b: Buffer): { fundCarry: bigint; carrySign: number } => ({ fundCarry: b.length >= 345 ? b.readBigUInt64LE(336) : 0n, carrySign: b.length >= 345 ? b[344] : 0 });

interface Cached { cfg: ReturnType<typeof parseRelayCfg>; pda: PublicKey; feedId: string }

export class RelayCranker {
  readonly stats: RelayStats = { ticks: 0, tickErrors: 0, consecutiveErrors: 0, cranks: 0, fundingCranks: 0, failed: 0, halted: 0, fundE6Sent: 0n, lastOkMs: null, perMarket: {} };
  readonly alarms = new Map<string, string>();
  private readonly o: RelayCrankerOptions;
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private readonly cache = new Map<string, Cached>();
  private readonly lastFundCrankMs = new Map<string, number>();
  private readonly said = new Map<string, { sig: string; atMs: number }>();
  private clock: { off: number; atMs: number } | null = null;
  private nonce = 0;
  private errored = false;

  constructor(o: RelayCrankerOptions) {
    this.o = o;
    this.log = o.log ?? ((l) => console.log(l));
    this.now = o.now ?? Date.now;
    if (o.priceSource === "mock" && !o.targetsFile) throw new Error("relay: mock source needs a targets file");
    if (o.priceSource === "mock" && !o.feedKey && !o.localAdminRpc) throw new Error("relay: mock source on devnet needs the feed authority key");
  }

  private sayOnce(key: string, line: string, everyMs = 120_000) {
    const p = this.said.get(key), t = this.now();
    if (p && p.sig === line && t - p.atMs < everyMs) return;
    this.said.set(key, { sig: line, atMs: t });
    this.log(line);
  }
  private alarm(m: RelayMarketCfg, key: string, why: string | null) {
    if (why === null) { if (this.alarms.delete(`${m.name}:${key}`)) this.log(`RELAY ${m.name}: ${key} alarm cleared`); return; }
    this.alarms.set(`${m.name}:${key}`, why);
    this.sayOnce(`al:${m.name}:${key}`, `ALARM RELAY ${m.name}: ${why}`, 120_000);
  }
  private bump() { this.nonce = (this.nonce + 1) % 1000; return this.nonce; }

  /** first read of each relay: the immutable cfg fields; the relay must be mode 1 and its PDA the market's oracleAuth */
  private async bind(m: RelayMarketCfg, cfgData: Buffer, mkt: Market): Promise<Cached> {
    const cfg = parseRelayCfg(cfgData);
    if (cfg.mode !== 1) throw new Error(`relay ${m.name}: cfg ${m.cfg.toBase58()} is mode ${cfg.mode}, not 1 (mode-0 relays are cranked through the oracle adapter)`);
    if (!cfg.market.equals(m.market)) throw new Error(`relay ${m.name}: cfg is bound to market ${cfg.market.toBase58()}, not ${m.market.toBase58()}`);
    const [pda, bump] = deriveRelayPda(m.relayProgram, m.cfg);
    if (cfg.pdaBump !== bump) throw new Error(`relay ${m.name}: cfg pdaBump ${cfg.pdaBump} != derived ${bump}`);
    if (!mkt.oracleAuth.equals(pda)) throw new Error(`relay ${m.name}: market oracleAuth ${mkt.oracleAuth.toBase58()} is not the relay PDA ${pda.toBase58()}`);
    const c = { cfg, pda, feedId: Buffer.from(cfg.sourceFeedId).toString("hex") };
    this.cache.set(m.name, c);
    return c;
  }

  private async clockUnix(): Promise<{ slot: bigint; unixTs: bigint }> {
    const c = await clusterClock(this.o.conn, this.clock);
    this.clock = c.cache;
    return { slot: c.slot, unixTs: c.unixTs };
  }

  private async tickMarket(m: RelayMarketCfg, pre: { cfgA: AccountInfo<Buffer> | null; mktA: AccountInfo<Buffer> | null; srcA: AccountInfo<Buffer> | null; slot: bigint }): Promise<void> {
    const { conn, live } = this.o;
    const cached = this.cache.get(m.name);
    const { cfgA, mktA, srcA, slot } = pre;
    if (!cfgA || cfgA.owner.toBase58() !== m.relayProgram.toBase58() || cfgA.data.length !== RELAY_CFG_SIZE) throw new Error(`relay ${m.name}: cfg ${m.cfg.toBase58()} is not a RelayCfg of ${m.relayProgram.toBase58()}`);
    if (!mktA || !mktA.owner.equals(this.o.percolator)) throw new Error(`relay ${m.name}: market ${m.market.toBase58()} is not an account of ${this.o.percolator.toBase58()}`);
    const mkt = parseMarket(Buffer.from(mktA.data));
    const c = cached ?? await this.bind(m, Buffer.from(cfgA.data), mkt);
    const cfg = parseRelayCfg(Buffer.from(cfgA.data));
    const age = slot > mkt.lastOracleSlot ? slot - mkt.lastOracleSlot : 0n;
    const pm = this.stats.perMarket[m.name] ?? (this.stats.perMarket[m.name] = { crankCount: "0", cumFundE6: "0", lastFundSign: null, markPrice: "0", age: "0", halted: false, lastSig: null });
    pm.crankCount = cfg.crankCount.toString(); pm.cumFundE6 = cfg.cumFundE6.toString(); pm.markPrice = mkt.markPrice.toString(); pm.age = age.toString(); pm.halted = cfg.halt === 1;

    if (cfg.halt === 1) { this.stats.halted++; this.alarm(m, "halted", "the guardian HALTED this relay (SetHalt): no price, no funding; Core ages and the market goes reduce-only, then wind-down after maxStaleness. Not an error of the keeper"); return; }
    this.alarm(m, "halted", null);
    if (mkt.status !== STATUS.ACTIVE) { this.alarm(m, "status", `market status ${mkt.status} (not ACTIVE): nothing to crank`); return; }
    this.alarm(m, "status", null);
    this.alarm(m, "stale", age > mkt.maxStaleness ? `oracle STALE (${age} > ${mkt.maxStaleness} slots): trading and liquidation revert until a crank lands; anyone can wind the market down` : null);

    // ---- what is due
    let target: bigint;
    if (this.o.priceSource === "mock") {
      const t = targetPriceE6(this.o.targetsFile!, m.symbol);
      if (t === null) throw new Error(`relay ${m.name}: no ${m.symbol} price in ${this.o.targetsFile}`);
      target = t;
    } else {
      const src = srcA ? Buffer.from(srcA.data) : null;
      const p = src ? (() => { try { return parsePriceUpdateV2(src.subarray(0, 134)); } catch { return null; } })() : null;
      if (!p || !p.full || p.priceE6 === null) { this.alarm(m, "source", `source account ${cfg.sourceAccount.toBase58()} is not a verified PriceUpdateV2`); return; }
      const { unixTs } = await this.clockUnix();
      const srcAge = unixTs - p.publishTime;
      this.alarm(m, "source", srcAge > cfg.maxSourceAge ? `source price is ${srcAge}s old (> maxSourceAge ${cfg.maxSourceAge}s): the relay will refuse (feedStale); the source must be updated by its own pusher` : null);
      target = p.priceE6;
    }
    const gapBps = mkt.markPrice === 0n ? 10_000n : (((target > mkt.markPrice ? target - mkt.markPrice : mkt.markPrice - target) * 10_000n) / mkt.markPrice);
    const heartbeatSlots = BigInt(Math.floor(Number(mkt.maxStaleness) * (this.o.heartbeatFraction ?? 0.4)));
    const priceDue = gapBps >= BigInt(Math.round((this.o.thresholdBps ?? 10) * 1)) || age >= heartbeatSlots;
    const hasOi = mkt.oiLong > 0n && mkt.oiShort > 0n && mkt.fundingCfg !== 0n;
    const lastF = this.lastFundCrankMs.get(m.name) ?? 0;
    const fundDue = hasOi && this.now() - lastF >= (this.o.fundEveryMs ?? 20_000) && age >= cfg.minFundDt;
    if (!priceDue && !fundDue) return;
    const reason = priceDue ? (gapBps >= BigInt(Math.round(this.o.thresholdBps ?? 10)) ? `price gap ${gapBps} bps` : `heartbeat age ${age}`) : "funding";

    // ---- build [source write (mock)] + crank
    const ixs: TransactionInstruction[] = [];
    if (this.o.priceSource === "mock") {
      const ck = await this.clockUnix();
      const writer = this.o.feedKey ?? this.o.payer;
      if (this.o.localAdminRpc !== undefined) {
        if (live) await surfnetSetFeed(this.o.localAdminRpc, cfg.sourceAccount, mockPythBytes({ authority: writer.publicKey, feedId: c.feedId, priceE6: target, confE6: (target * MOCK_CONF_BPS) / 10_000n, publishTime: ck.unixTs, postedSlot: ck.slot }));
      } else ixs.push(mockPythWrite({ feed: cfg.sourceAccount, authority: writer.publicKey, feedId: c.feedId, priceE6: target, publishTime: ck.unixTs, postedSlot: ck.slot }));
    }
    ixs.push(crank(m.relayProgram, { cfg: m.cfg, market: m.market, source: cfg.sourceAccount, relayPda: c.pda, percolator: this.o.percolator }));
    const signers = this.o.priceSource === "mock" && this.o.feedKey && !this.o.feedKey.publicKey.equals(this.o.payer.publicKey) ? [this.o.feedKey] : [];
    const cu = (this.o.cuLimit ?? 400_000) + this.bump();
    const sim = await simulateIxs(conn, this.o.payer, ixs, cu);
    const tag = `RELAY ${m.name} crank [${reason}] mark ${mkt.markPrice} -> target ${target}`;
    if (sim.err) {
      const code = /^(\d+) /.exec(sim.err)?.[1];
      if (code === String(RERR.tooSoon)) { this.sayOnce(`soon:${m.name}`, `${tag}: refused tooSoon (971): price unchanged and less than minFundDt (${cfg.minFundDt}) slots since the last crank`, 60_000); this.lastFundCrankMs.set(m.name, this.now()); return; }
      if (code === String(RERR.halted)) { this.alarm(m, "halted", "halted (961)"); return; }
      this.stats.failed++;
      this.alarm(m, "crank", `crank fails in simulation: ${sim.err.slice(0, 160)}`);
      this.log(`FAILED (simulation) ${tag}: ${sim.err.slice(0, 200)} | ${sim.logs.slice(-3).join(" | ").slice(0, 240)}`);
      return;
    }
    this.alarm(m, "crank", null);
    if (!live) { this.log(`DRY would ${tag} (simulation OK)`); return; }
    try {
      const sig = await sendIxs(conn, this.o.payer, ixs, cu, signers);
      this.stats.cranks++; pm.lastSig = sig;
      this.lastFundCrankMs.set(m.name, this.now());
      // effect, read back from the relay's own counters (one more read; a failed read-back never fails the crank)
      let eff = "";
      try {
        const [c2, m2] = (await conn.getMultipleAccountsInfo([m.cfg, m.market], "confirmed")).map((a) => (a ? Buffer.from(a.data) : null));
        if (c2 && m2) {
          const a = parseRelayCfg(c2), mk2 = parseMarket(m2), dF = a.cumFundE6 - cfg.cumFundE6;
          this.stats.fundE6Sent += dF > 0n ? dF : 0n;
          if (dF > 0n) { this.stats.fundingCranks++; pm.lastFundSign = carryOf(c2).carrySign; }
          pm.crankCount = a.crankCount.toString(); pm.cumFundE6 = a.cumFundE6.toString(); pm.markPrice = mk2.markPrice.toString();
          eff = ` | mark ${mkt.markPrice} -> ${mk2.markPrice} funding sent ${dF} (cumFundE6 ${cfg.cumFundE6} -> ${a.cumFundE6}, carry ${carryOf(c2).fundCarry}, crankCount ${a.crankCount}) oi ${mk2.oiLong}/${mk2.oiShort}`;
        }
      } catch { /* optional */ }
      this.log(`CRANKED ${tag}${eff} | ${sig}`);
    } catch (e) {
      this.stats.failed++;
      this.log(`FAILED ${tag}: ${errText(e).slice(0, 300)}`);
      throw e;
    }
  }

  /** ONE getMultipleAccounts per tick for every relay market: [cfg, market, source?] each (the source key is known after the first bind) */
  async tick(): Promise<void> {
    const keys: PublicKey[] = [], at: { cfg: number; mkt: number; src: number }[] = [];
    for (const m of this.o.markets) {
      const c = this.cache.get(m.name);
      at.push({ cfg: keys.length, mkt: keys.length + 1, src: c ? keys.length + 2 : -1 });
      keys.push(m.cfg, m.market, ...(c ? [c.cfg.sourceAccount] : []));
    }
    const r = await this.o.conn.getMultipleAccountsInfoAndContext(keys, "confirmed");
    const slot = BigInt(r.context.slot);
    for (const [i, m] of this.o.markets.entries()) {
      try { await this.tickMarket(m, { cfgA: r.value[at[i].cfg], mktA: r.value[at[i].mkt], srcA: at[i].src >= 0 ? r.value[at[i].src] : null, slot }); }
      catch (e) { this.stats.failed++; this.log(`WARNING RELAY ${m.name}: ${errLabel(e).slice(0, 220)}`); this.errored = true; }
    }
    if (this.errored) { this.errored = false; throw new Error("one or more relay markets failed this tick (see WARNING lines)"); }
    this.stats.lastOkMs = this.now();
  }

  async safeTick(): Promise<boolean> {
    try { await this.tick(); this.stats.ticks++; this.stats.consecutiveErrors = 0; return true; } catch (e) {
      this.stats.ticks++; this.stats.tickErrors++; this.stats.consecutiveErrors++;
      this.log(`WARNING relay tick failed (${this.stats.consecutiveErrors} in a row): ${errLabel(e).slice(0, 240)}`);
      return false;
    }
  }

  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    while (!signal.aborted) {
      const t0 = this.now();
      await this.safeTick();
      try { onTick?.(); } catch { /* observers never stop the loop */ }
      const wait = Math.max(250, (this.o.pollMs ?? 5_000) - (this.now() - t0));
      await new Promise<void>((res) => { const t = setTimeout(done, wait); function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); } signal.addEventListener("abort", done, { once: true }); });
    }
  }

  /** 0 ok / 1 degraded (an alarm, a halted relay) / 2 ticks failing / 3 never succeeded */
  health(pollMs: number): { code: 0 | 1 | 2 | 3; reasons: string[] } {
    const s = this.stats, t = this.now();
    if (s.lastOkMs === null) return { code: s.consecutiveErrors >= 3 ? 2 : 3, reasons: ["relay: no successful tick yet"] };
    if (s.consecutiveErrors >= 3 || t - s.lastOkMs > Math.max(60_000, 10 * pollMs)) return { code: 2, reasons: [`relay ticks failing (${s.consecutiveErrors} in a row)`] };
    const reasons = [...this.alarms.entries()].map(([k, v]) => `${k}: ${v.slice(0, 90)}`);
    return { code: reasons.length ? 1 : 0, reasons };
  }
}

