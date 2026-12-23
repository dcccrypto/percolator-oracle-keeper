/**
 * lean/keeper.ts — the Lean keeper: one price loop per market (Toly's QuoteKeeper) + one crank/liquidation loop
 * (lean/liquidation.ts) over every market of the manifest, one health view.
 *
 *   price loop      QuoteKeeper (vendored, byte-identical): spot sources -> SpotGuard -> decidePush (gap / liveness
 *                   heartbeat at 0.4 x maxStaleness / feed-age) -> AdapterPushHook.push = [feed post, adapter Crank].
 *                   pyth mode: hook = PythAdapterPusher (real Pyth through Hermes, cross-checked against Coinbase/Kraken);
 *                   mock mode: hook = MockFeedHook (Toly's mock_pyth devnet fixture / local simnet), prices from a file.
 *   crank loop      LeanLiquidator: RefreshLeg of losing legs, Liquidate mode 1 (solvent takeover) / mode 0 (bankrupt).
 *   stale oracle    reported per market (health code 1, ALARM line); the price loop's liveness push is what prevents it.
 *                   The keeper never winds a market down.
 *
 * Health codes (all loops): 0 ok, 1 degraded, 2 failing (RPC / stale oracle), 3 blind or not reporting.
 */
import type { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  DEFAULT_PYTH_DISAGREE_BPS, DEFAULT_SPOT_GUARD, PythAdapterPusher, QuoteKeeper, SPOT_PAIRS, coinbaseSource, krakenSource, pythCheckedSource,
  spotSanityBand, parseMarket, type PythCheckedSource, type QuoteKeeperConfig, type SpotSource, type AdapterPushHook, maskSecrets,
} from "./vendor/percolator-cli/lean/index.js";
import type { LeanKeeperConfig, LeanMarketCfg } from "./config.js";
import { LeanLiquidator, type LeanHealthCode } from "./liquidation.js";
import { RelayCranker } from "./relay.js";
import { RiskControllerKeeper } from "./rc.js";
import { earnFromEnv, type EarnKeeper } from "./earn.js";
import { AdapterCranker } from "./adapter-crank.ts";
import { registerCompanionPrograms } from "./tx.js";
import { adapterHeartbeatFraction, ensureSpotPairs, pythShardFor } from "./cadence.js";
import { MockFeedHook, targetPriceE6, targetsFileSource } from "./mock-feed.js";
import { PayerBalanceWatch, balanceThresholds } from "./payer-balance.ts";

export interface LeanKeeperDeps {
  cfg: LeanKeeperConfig;
  conn: Connection;
  /** fee payer + liquidator + takeover-portfolio owner + oracle funder */
  payer: Keypair;
  /** mock mode: key that signs the mock_pyth write (the funder that created the feeds); default payer */
  feedKey?: Keypair;
  live: boolean;
  /** mock mode: JSON price file {"BTC": 50000.0, ...} */
  targetsFile?: string;
  /** local simnet: RPC URL of the surfpool cheatcode used to write the mock feed account */
  localAdminRpc?: string;
  /** restart journal of unsettled liquidations (LeanLiquidatorOptions.inflightFile) */
  inflightFile?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** the public stack manifest (LEAN_STACK_MANIFEST): the Earn job reads its program and quote mint */
  stack?: unknown;
  log?: (line: string) => void;
  now?: () => number;
  /** test seam */
  quoteKeeperFactory?: (o: ConstructorParameters<typeof QuoteKeeper>[0]) => Pick<QuoteKeeper, "run" | "health" | "stats" | "tick">;
}

const envNum = (env: Readonly<Record<string, string | undefined>>, name: string, def: number, min: number, max: number): number => {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${name} must be a number in [${min}, ${max}], got "${raw}"`);
  return v;
};

export class LeanKeeper {
  readonly liquidator: LeanLiquidator;
  /** FeedRelay mode-1 crank (price + premium funding); null when the manifest names no relay market or role = crank */
  readonly relay: RelayCranker | null = null;
  /** role `user`: price cranks of the user-token markets (OracleAdapter); null in every other role */
  readonly adapter: AdapterCranker | null = null;
  /** RiskController v8 permissionless cranks (crank, drain, syncRec); null without manifest.riskController */
  readonly rc: RiskControllerKeeper | null = null;
  /** EarnTranche claims after an outside settle (lean/earn.ts); null unless LEAN_EARN=1 and role = relay | all (one instance per service) */
  readonly earn: EarnKeeper | null = null;
  /** fee-payer low-balance alarm; null when no threshold applies (devnet / local default) or the keeper is dry (a dry run signs nothing, its payer may be empty) */
  readonly balance: PayerBalanceWatch | null = null;
  readonly priceLoops: { symbol: string; keeper: Pick<QuoteKeeper, "run" | "health" | "stats" | "tick"> }[] = [];
  private readonly d: LeanKeeperDeps;
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private startedMs = 0;

  constructor(d: LeanKeeperDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.log = (l) => (d.log ?? console.log)(maskSecrets(l));
    const thresholds = d.live ? balanceThresholds(d.cfg.cluster, d.env ?? {}, d.cfg.role === "user") : null;
    if (thresholds) (this as { balance: PayerBalanceWatch | null }).balance = new PayerBalanceWatch({ conn: d.conn, payer: d.payer.publicKey, thresholds, log: this.log, now: this.now });
    registerCompanionPrograms({ ...(d.cfg.relay ? { feedRelay: d.cfg.relay.program } : {}), ...(d.cfg.rc ? { riskController: d.cfg.rc.program } : {}) });
    this.liquidator = new LeanLiquidator({
      conn: d.conn, percolator: d.cfg.percolator, dex: d.cfg.dex, targets: LeanKeeper.liquidatorTargets(d.cfg), payer: d.payer,
      takeoverPortfolios: d.cfg.liqMode === "takeover" ? d.cfg.takeoverPortfolios : [], takeoverSides: d.cfg.takeoverSides, ownPortfolios: d.cfg.ownPortfolios, live: d.live, log: this.log, now: this.now,
      coreRules: d.cfg.coreRules, pollMs: d.cfg.pollMs, discoverMs: d.cfg.discoverMs, discovery: d.cfg.discovery, ...(d.cfg.snapshot ? { snapshot: d.cfg.snapshot } : {}),
      ...(d.inflightFile ? { inflightFile: d.inflightFile } : {}), ...(d.cfg.role === "user" ? { userMarkets: true } : {}),
    });
    if (d.cfg.rc && (d.cfg.role === "rc" || d.cfg.role === "all")) {
      const env = d.env ?? {};
      (this as { rc: RiskControllerKeeper | null }).rc = new RiskControllerKeeper({ conn: d.conn, payer: d.payer, program: d.cfg.rc.program, markets: d.cfg.rc.markets, live: d.live, log: this.log, now: this.now,
        concurrency: envNum(env, "LEAN_RC_CONCURRENCY", 8, 1, 32), cfgTtlMs: envNum(env, "LEAN_RC_CFG_TTL_MS", 300_000, 0, 86_400_000),
        crankEveryMs: envNum(env, "LEAN_RC_CRANK_MS", 30_000, 1_000, 3_600_000), syncEveryMs: envNum(env, "LEAN_RC_SYNC_MS", 120_000, 5_000, 86_400_000), pollMs: envNum(env, "LEAN_RC_POLL_MS", 10_000, 500, 600_000) });
    }
    if (d.cfg.role === "relay" || d.cfg.role === "all") {
      (this as { earn: EarnKeeper | null }).earn = earnFromEnv({ env: d.env ?? {}, stack: d.stack, conn: d.conn, payer: d.payer, live: d.live, log: this.log, now: this.now, spendOk: () => this.balance?.level !== "critical" });
      if (this.earn) registerCompanionPrograms({ earnTranche: this.earn.program });
    }
    if (d.cfg.relay && d.cfg.role !== "crank" && d.cfg.role !== "rc") { // all | price | relay
      const env = d.env ?? {};
      (this as { relay: RelayCranker | null }).relay = new RelayCranker({
        conn: d.conn, payer: d.payer, ...(d.feedKey ? { feedKey: d.feedKey } : {}), percolator: d.cfg.percolator, markets: LeanKeeper.relayMarkets(d.cfg),
        priceSource: d.cfg.priceSource === "mock" ? "mock" : "external", ...((env.LEAN_RELAY_TARGETS_FILE ?? d.targetsFile) ? { targetsFile: (env.LEAN_RELAY_TARGETS_FILE ?? d.targetsFile)! } : {}), ...(d.localAdminRpc ? { localAdminRpc: d.localAdminRpc } : {}),
        live: d.live, log: this.log, now: this.now, pollMs: envNum(env, "LEAN_RELAY_POLL_MS", Math.max(d.cfg.pricePollMs, 4_000), 500, 600_000),
        thresholdBps: envNum(env, "LEAN_THRESHOLD_BPS", 10, 0.1, 10_000), fastPollMs: envNum(env, "LEAN_RELAY_FAST_POLL_MS", 800, 250, 60_000),
        fundEveryMs: envNum(env, "LEAN_RELAY_FUND_MS", 20_000, 1_000, 3_600_000),
        concurrency: envNum(env, "LEAN_RELAY_CONCURRENCY", 4, 1, 16),
      });
    }
    if (d.cfg.role === "user") {
      const env = d.env ?? {}, u = d.cfg.user!;
      (this as { adapter: AdapterCranker | null }).adapter = new AdapterCranker({
        conn: d.conn, payer: d.payer, percolator: d.cfg.percolator, program: u.program, pushfeed: u.pushfeed, markets: u.markets,
        live: d.live, log: this.log, now: this.now, pollMs: envNum(env, "LEAN_ADAPTER_POLL_MS", Math.max(d.cfg.pricePollMs, 4_000), 500, 600_000),
        thresholdBps: envNum(env, "LEAN_THRESHOLD_BPS", 10, 0.1, 10_000), fastPollMs: envNum(env, "LEAN_ADAPTER_FAST_POLL_MS", 800, 250, 60_000),
        concurrency: envNum(env, "LEAN_ADAPTER_CONCURRENCY", 4, 1, 16),
      });
    }
  }

  /** user markets and every other market never share a liquidator: see config.ts */
  static liquidatorTargets(cfg: LeanKeeperConfig): { symbol: string; key: PublicKey }[] {
    if (cfg.role === "user") return cfg.user!.markets.map((m) => ({ symbol: m.name, key: m.market }));
    return [...(cfg.role === "relay" ? [] : cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market }))), ...(cfg.relay?.markets ?? []).map((m) => ({ symbol: m.name, key: m.market }))];
  }
  static relayMarkets(cfg: LeanKeeperConfig) {
    return (cfg.relay?.markets ?? []).map((m) => ({ name: m.name, symbol: m.symbol, relayProgram: cfg.relay!.program, cfg: m.cfg, market: m.market }));
  }

  /** Apply a changed relay / RC market set to the running loops (no restart): `next` is a config parsed from the new files. Price loops are not reloaded (only the relay and rc roles are). */
  reload(next: LeanKeeperConfig): { adapter?: { added: string[]; removed: string[] }; relay: { added: string[]; removed: string[] } | null; rc: { added: string[]; removed: string[] } | null; liquidator: { added: string[]; removed: string[] } | null } {
    const out: ReturnType<LeanKeeper["reload"]> = { relay: null as { added: string[]; removed: string[] } | null, rc: null as { added: string[]; removed: string[] } | null, liquidator: null as { added: string[]; removed: string[] } | null };
    if (this.d.cfg.role === "price" || this.d.cfg.role === "all" || this.d.cfg.role === "crank") throw new Error("reload is for the relay, rc and user roles");
    if (this.relay && next.relay) out.relay = this.relay.setMarkets(LeanKeeper.relayMarkets(next));
    if (this.adapter && next.user) out.adapter = this.adapter.setMarkets(next.user.markets);
    if (this.rc && next.rc) out.rc = this.rc.setMarkets(next.rc.markets);
    if (this.d.cfg.role !== "rc") out.liquidator = this.liquidator.setTargets(LeanKeeper.liquidatorTargets(next));
    this.d.cfg.relay = next.relay; this.d.cfg.rc = next.rc; if (this.d.cfg.user) this.d.cfg.user = next.user;
    return out;
  }

  /** price-loop config of a market whose Core maxStaleness is `maxStaleness`: the adapter heartbeat is capped at 100 slots (Launcher v10
   *  markAgeLimit 150 / unverify 316) and, on a real Pyth feed, the price account's own age is bounded (LEAN_FEED_MAX_AGE_S, default 45 s < the launcher's 60 s) */
  quoteConfig(maxStaleness?: bigint): Partial<QuoteKeeperConfig> {
    const env = this.d.env ?? {};
    const frac = envNum(env, "LEAN_HEARTBEAT_FRACTION", 0.4, 0.05, 0.9);
    return {
      live: this.d.live, pollMs: this.d.cfg.pricePollMs, fastPollMs: 400,
      thresholdBps: envNum(env, "LEAN_THRESHOLD_BPS", 10, 0.1, 10_000),
      minIntervalMs: envNum(env, "LEAN_MIN_INTERVAL_MS", 10_000, 0, 3_600_000),
      // 600 not Toly's 120: the core clamps a push to maxMoveBps (5 bps in the fixture), so a 6 % move is 120 pushes and the brake would stop a real move halfway
      maxPushesPerHour: envNum(env, "LEAN_MAX_PUSHES_PER_HOUR", 600, 1, 100_000),
      heartbeatFraction: maxStaleness === undefined ? frac : adapterHeartbeatFraction(maxStaleness, frac),
      feedMaxAgeS: this.d.cfg.priceSource === "pyth" ? envNum(env, "LEAN_FEED_MAX_AGE_S", 45, 0, 3_600) : 0,
      statsMs: envNum(env, "LEAN_STATS_MS", 300_000, 1_000, 86_400_000),
      guard: {},
    };
  }

  /** Build the price loop of one market for the configured source. */
  async buildPriceLoop(m: LeanMarketCfg): Promise<Pick<QuoteKeeper, "run" | "health" | "stats" | "tick">> {
    const { cfg, conn, payer, live } = this.d, env = this.d.env ?? {};
    if (!cfg.oracleAdapter) throw new Error("manifest names no oracleAdapter program");
    const mktAcct = await conn.getAccountInfo(m.market, "confirmed");
    if (!mktAcct) throw new Error(`market ${m.symbol}: account ${m.market.toBase58()} not found`);
    const qcfg = this.quoteConfig(parseMarket(Buffer.from(mktAcct.data)).maxStaleness);
    let sources: SpotSource[], adapter: AdapterPushHook;
    const onError = (name: string, err: string, retryInMs: number) => this.log(`WARNING source ${name} failed: ${err} (retry in ${Math.round(retryInMs / 1000)}s)`);
    if (cfg.priceSource === "mock") {
      if (!this.d.targetsFile) throw new Error("LEAN_PRICE_SOURCE=mock needs LEAN_TARGETS_FILE (JSON {\"BTC\": 50000.0, ...})");
      const file = this.d.targetsFile;
      this.log(`WARNING ${m.symbol}: MOCK price source (${file}) — a test fixture, not market data`);
      sources = [targetsFileSource("mockA", m.symbol, file), targetsFileSource("mockB", m.symbol, file)];
      adapter = new MockFeedHook({ conn, payer: this.d.feedKey ?? payer, adapterProgram: cfg.oracleAdapter, adapterCfg: m.adapterCfg!, percolator: cfg.percolator, market: m.market,
        feed: m.feedAccount!, feedId: m.feedId ?? "", price: () => targetPriceE6(file, m.symbol), log: this.log, ...(this.d.localAdminRpc ? { localAdminRpc: this.d.localAdminRpc } : {}) });
    } else {
      ensureSpotPairs();
      const spotSymbol = m.symbol as keyof typeof SPOT_PAIRS;
      if (!(spotSymbol in SPOT_PAIRS)) throw new Error(`no Coinbase/Kraken cross-check pair for ${m.symbol} (vendored SPOT_PAIRS: ${Object.keys(SPOT_PAIRS).join(",")})`);
      const minFetchMs = Math.min(1_000, cfg.pricePollMs);
      const exchanges = [coinbaseSource({ onError, minFetchMs, symbol: spotSymbol }), krakenSource({ onError, minFetchMs, symbol: spotSymbol })];
      if (!m.feedId) throw new Error(`market ${m.symbol}: pyth mode needs pythOracle.markets.${m.symbol}.feedId in the manifest`);
      let src: PythCheckedSource | null = null;
      const pusher = new PythAdapterPusher({ conn, payer, adapterProgram: cfg.oracleAdapter, adapterCfg: m.adapterCfg!, percolator: cfg.percolator, market: m.market, feedId: m.feedId, ...(pythShardFor(m) !== undefined ? { shardId: pythShardFor(m)! } : {}),
        source: { latest: () => src?.latest() ?? null }, reuseBps: 2, maxUpdateAgeMs: 8_000, log: this.log });
      const ac = await pusher.init();
      src = pythCheckedSource({ feedId: m.feedId, hermes: { apiKey: env.PYTH_KEY, url: env.HERMES_URL, timeoutMs: 4_000 }, exchanges, maxDisagreeBps: envNum(env, "PYTH_DISAGREE_BPS", DEFAULT_PYTH_DISAGREE_BPS, 1, 1_000),
        maxConfBps: ac.maxConfBps, minFetchMs, log: this.log });
      sources = [src];
      adapter = pusher;
      // the exchange cross-check is inside the pyth source: lift the guard's single-source rule exactly as Toly's keeper does
      qcfg.guard = { singleSourceMaxGapBps: DEFAULT_SPOT_GUARD.maxMarkGapBps, ...spotSanityBand(spotSymbol) };
    }
    const mk = (this.d.quoteKeeperFactory ?? ((o) => new QuoteKeeper(o)));
    return mk({ conn, programId: cfg.percolator, market: m.market, oracle: live ? payer : null, funder: live ? payer : null, sources, adapter, config: qcfg,
      log: (l) => this.log(`[${m.symbol}] ${l}`), now: this.now });
  }

  async init(): Promise<void> {
    if (this.d.cfg.role !== "price" && this.d.cfg.role !== "rc") await this.liquidator.init();
    if (this.d.cfg.role === "all" || this.d.cfg.role === "price") for (const m of this.d.cfg.markets) this.priceLoops.push({ symbol: m.symbol, keeper: await this.buildPriceLoop(m) });
  }

  /** Run every loop until `signal` aborts. A loop that dies is logged and restarted after a pause (liveness over purity). */
  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    this.startedMs = this.now();
    const guarded = (name: string, f: () => Promise<void>) => (async () => {
      while (!signal.aborted) {
        try { await f(); return; } catch (e) {
          this.log(`ERROR ${name} loop crashed: ${maskSecrets(String((e as Error)?.message ?? e)).slice(0, 240)} — restarting in 3 s`);
          await new Promise<void>((r) => setTimeout(r, 3_000));
        }
      }
    })();
    await Promise.all([
      ...this.priceLoops.map((p) => guarded(`price:${p.symbol}`, () => p.keeper.run(signal, () => onTick?.()))),
      ...(this.d.cfg.role === "price" || this.d.cfg.role === "rc" ? [] : [guarded("crank", () => this.liquidator.run(signal, onTick))]),
      ...(this.relay ? [guarded("relay", () => this.relay!.run(signal, onTick))] : []),
      ...(this.adapter ? [guarded("adapter", () => this.adapter!.run(signal, onTick))] : []),
      ...(this.rc ? [guarded("rc", () => this.rc!.run(signal, onTick))] : []),
      ...(this.earn ? [guarded("earn", () => this.earn!.run(signal, onTick))] : []),
      ...(this.balance ? [guarded("balance", () => this.balance!.run(signal))] : []),
    ]);
  }

  /** Aggregate health JSON (no secrets). `code` = the worst of the loops. */
  health(): { code: LeanHealthCode; name: string; cluster: string; live: boolean; uptimeSec: number; markets: Record<string, unknown>; crank: unknown; relay: unknown; rc: unknown; earn: unknown; payerBalance: unknown; reasons: string[] } {
    const parts: { code: number; reasons: string[] }[] = [];
    const reasons: string[] = [];
    let code: LeanHealthCode = 0;
    const markets: Record<string, unknown> = {};
    for (const p of this.priceLoops) {
      const h = p.keeper.health();
      markets[p.symbol] = { code: h.code, worst: h.worst, pushes: p.keeper.stats.pushesTotal, sendFailures: p.keeper.stats.sendFailures, lastPushMs: p.keeper.stats.lastPushMs, maxAgeFraction: p.keeper.stats.maxAgeFraction };
      if (h.code > code) code = h.code as LeanHealthCode;
      if (h.code > 0) reasons.push(`${p.symbol} price loop code ${h.code}`);
    }
    const ch = this.d.cfg.role === "price" || this.d.cfg.role === "rc" ? { code: 0 as LeanHealthCode, reasons: [] as string[] } : this.liquidator.health(this.d.cfg.pollMs);
    if (ch.code > code) code = ch.code;
    reasons.push(...ch.reasons); parts.push({ code: ch.code, reasons: ch.reasons });
    let relayHealth: unknown = null;
    if (this.relay) {
      const rh = this.relay.health(this.d.cfg.pricePollMs);
      if (rh.code > code) code = rh.code;
      reasons.push(...rh.reasons); parts.push({ code: rh.code, reasons: rh.reasons });
      relayHealth = { ...this.relay.stats, fundE6Sent: this.relay.stats.fundE6Sent.toString(), health: rh };
    }
    let adapterHealth: unknown = null;
    if (this.adapter) {
      const ah = this.adapter.health(this.d.cfg.pricePollMs);
      if (ah.code > code) code = ah.code;
      reasons.push(...ah.reasons); parts.push({ code: ah.code, reasons: ah.reasons });
      adapterHealth = { ...this.adapter.stats, health: ah };
    }
    let rcHealth: unknown = null;
    if (this.rc) {
      const rh = this.rc.health(10_000);
      if (rh.code > code) code = rh.code;
      reasons.push(...rh.reasons); parts.push({ code: rh.code, reasons: rh.reasons });
      rcHealth = { ...this.rc.stats, health: rh };
    }
    let earnHealth: unknown = null;
    if (this.earn) {
      const eh = this.earn.health();
      if (eh.code > code) code = eh.code;
      reasons.push(...eh.reasons); parts.push({ code: eh.code, reasons: eh.reasons });
      earnHealth = { ...this.earn.stats, health: eh };
    }
    let balanceHealth: unknown = null;
    if (this.balance) {
      const bh = this.balance.health();
      if (bh.code > code) code = bh.code;
      reasons.push(...bh.reasons); parts.push({ code: bh.code, reasons: bh.reasons });
      balanceHealth = { level: this.balance.level, lamports: this.balance.lamports, ...bh };
    }
    // reasons[0] is what the monitor prints next to the code: the component with the worst code goes first (a held slice must not be the stated reason of a "down")
    const ordered = [...reasons.filter((r) => r.includes("price loop code")), ...parts.slice().sort((a, b) => b.code - a.code).flatMap((x) => x.reasons)];
    reasons.length = 0; reasons.push(...ordered);
    return { code, name: this.d.cfg.name, cluster: this.d.cfg.cluster, live: this.d.live, uptimeSec: this.startedMs ? Math.round((this.now() - this.startedMs) / 1000) : 0, markets, crank: { ...this.liquidator.stats, health: ch }, relay: relayHealth, ...(this.adapter ? { adapter: adapterHealth } : {}), rc: rcHealth, earn: earnHealth, payerBalance: balanceHealth, reasons };
  }
}

