/**
 * lean/relay.ts — crank of FeedRelay mode-1 markets ("relay-as-oracleAuth": price + premium funding).
 *
 * The companion (Companions/FeedRelay.lean, spec specs/feed-relay.md §"Premium funding") makes the relay PDA the market's
 * oracleAuth. Its permissionless `Crank` (op 3) reads the source price account, computes the clamped price step with Toly's
 * `computeCrankStep` and the premium funding rate from Core's own `premiumEwma`, and CPIs Core `UpdateOracle` with
 * (price, fundSign, fundE6). Nobody pays for that crank, so the keeper does. Funding is paid only when the crank lands, in
 * chunks of at least `minFundDt` slots. FeedRelay v3: the gate HOLDS a crank it does not want (simulation succeeds, program logs
 * EVT_HOLD 127, crankCount unchanged); the keeper reads that from the simulation logs and sends nothing, then confirms every send
 * by the read-back of crankCount (client `crankLanded`). The liveness heartbeat is the client's `holdSlots(maxStaleness)`.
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
import { STATUS, decodeSolLog64, errText, parseMarket, parsePriceUpdateV2, type Market } from "./vendor/percolator-cli/lean/index.js";
import { RERR, RELAY_CFG_SIZE, RELAY_VERSION, EVT_CRANK, EVT_HOLD, crank, crankLanded, deriveRelayPda, deriveRelayRoot, holdNotActive, holdSlots, parseRelayCfg, relayAcceptsType } from "./vendor/companions/feedrelay.js";
import { ORACLE_CLASS, markAgeLimit } from "./vendor/companions/launcher.js";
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
  /** poll interval while some market's gap to its source is at or above thresholdBps (catch-up; default 800 ms) */
  fastPollMs?: number;
  /** funding crank cadence while OI is open on both sides */
  fundEveryMs?: number;
  /** markets cranked at the same time within one tick (default 4) */
  concurrency?: number;
  cuLimit?: number;
}

export interface RelayStats {
  ticks: number; tickErrors: number; consecutiveErrors: number;
  cranks: number; fundingCranks: number; failed: number; halted: number;
  /** simulations that succeeded with EVT_HOLD (127): the gate held the crank, nothing was sent */
  holds: number;
  /** sent and confirmed, but the relay's crankCount did not grow */
  notLanded: number;
  /** refusals 974-981 (source identity): the operator must act; retryable: Core / source hiccups (300, 965, 114, ...) */
  terminal: number; retryable: number;
  /** Σ over cranks of the relay's own cumFundE6 delta (E6 of price, summed over cranks) */
  fundE6Sent: bigint;
  lastOkMs: number | null;
  perMarket: Record<string, { crankCount: string; cumFundE6: string; lastFundSign: number | null; markPrice: string; age: string; halted: boolean; lastSig: string | null }>;
}

/** the price heartbeat of a v3 relay: from this age on the crank gate no longer holds (client `holdSlots`); always below the launcher's relay markAgeLimit */
export const heartbeatSlots = (maxStaleness: bigint): bigint => holdSlots(maxStaleness);
/** relay refusals that mean the source identity / registry is wrong: only an operator fixes them (client RERR 974..981) */
export const TERMINAL_CODES: ReadonlySet<number> = new Set([RERR.notRegistrar, RERR.badRoot, RERR.notRegistered, RERR.sourceRetired, RERR.sourceDrift, RERR.notPushFeed, RERR.notUpgradeAuth, RERR.notPinnable]);
/** Core / source refusals that clear by themselves: 300 feedStale, 965 wideConf, 114 (Core) */
export const RETRYABLE_CODES: ReadonlySet<number> = new Set([300, RERR.wideConf, 114]);
const TERMINAL_NAME: Record<number, string> = { 974: "notRegistrar", 975: "badRoot", 976: "notRegistered", 977: "sourceRetired", 978: "sourceDrift", 979: "notPushFeed", 980: "notUpgradeAuth", 981: "notPinnable" };

interface Cached { cfg: ReturnType<typeof parseRelayCfg>; pda: PublicKey; feedId: string }

/**
 * Order in which one tick visits the relay markets. Cranks are sent one after another and each costs a simulation and a confirmation (seconds), while the devnet price source is only
 * fresh enough for a few seconds after every post: with dozens of markets only the first one or two get the window. So the order must ROTATE (the market cranked last goes to the back) and put users first:
 *   1. markets with open interest (users hold positions), the longest-waiting first;
 *   2. markets that are alive (oracle age <= `deadSlots`), the longest-waiting first (a user's new market is here; the one just cranked is not first again);
 *   3. markets dead for longer than that, the most recently moved first (a market dead for days only matters once revived);
 *   4. unreadable markets. Ties by input order.
 */
export function crankOrder(items: readonly { hasOi: boolean; age: bigint | null }[], deadSlots = 3_000n): number[] {
  const rank = (x: { hasOi: boolean; age: bigint | null }) => (x.age === null ? 3 : x.hasOi ? 0 : x.age <= deadSlots ? 1 : 2);
  return items.map((x, i) => ({ ...x, i, r: rank(x) })).sort((a, b) => {
    if (a.r !== b.r) return a.r - b.r;
    if (a.r !== 3 && a.age !== b.age) { const longest = a.r <= 1; return longest ? (a.age! > b.age! ? -1 : 1) : (a.age! < b.age! ? -1 : 1); }
    return a.i - b.i;
  }).map((x) => x.i);
}

export class RelayCranker {
  readonly stats: RelayStats = { ticks: 0, tickErrors: 0, consecutiveErrors: 0, cranks: 0, fundingCranks: 0, failed: 0, halted: 0, holds: 0, notLanded: 0, terminal: 0, retryable: 0, fundE6Sent: 0n, lastOkMs: null, perMarket: {} };
  readonly alarms = new Map<string, string>();
  private readonly o: RelayCrankerOptions;
  /** the served markets: replaced in place by setMarkets (a tick works on the array it started with) */
  private markets: RelayMarketCfg[];
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private readonly cache = new Map<string, Cached>();
  private readonly lastFundCrankMs = new Map<string, number>();
  private readonly said = new Map<string, { sig: string; atMs: number }>();
  private clock: { off: number; atMs: number } | null = null;
  private nonce = 0;
  private errored = false;
  /** some market is at or above the gap threshold: poll fast */
  private behind = false;

  constructor(o: RelayCrankerOptions) {
    this.o = o;
    this.markets = [...o.markets];
    this.log = o.log ?? ((l) => console.log(l));
    this.now = o.now ?? Date.now;
    if (o.priceSource === "mock" && !o.targetsFile) throw new Error("relay: mock source needs a targets file");
    if (o.priceSource === "mock" && !o.feedKey && !o.localAdminRpc) throw new Error("relay: mock source on devnet needs the feed authority key");
  }

  /** Serve a different set of markets from the next tick on, without a restart: state of the markets that stay (same name, same cfg and market accounts) is kept, that of the ones that go or changed is dropped. */
  setMarkets(next: readonly RelayMarketCfg[]): { added: string[]; removed: string[] } {
    const was = new Map(this.markets.map((m) => [m.name, m])), now = new Map(next.map((m) => [m.name, m]));
    const same = (a: RelayMarketCfg, b: RelayMarketCfg) => a.cfg.equals(b.cfg) && a.market.equals(b.market);
    const removed = [...was.keys()].filter((n) => !now.has(n) || !same(was.get(n)!, now.get(n)!));
    const added = [...now.keys()].filter((n) => !was.has(n) || !same(was.get(n)!, now.get(n)!));
    this.markets = [...next];
    this.prune(new Set(removed));
    return { added, removed };
  }
  /** drop the state of `gone` markets and of every market that is not served any more (a tick that was running during a swap writes state after it) */
  private prune(gone: Set<string> = new Set()) {
    const keep = new Set(this.markets.map((m) => m.name));
    const dead = (n: string) => gone.has(n) || !keep.has(n);
    for (const n of [...this.cache.keys()]) if (dead(n)) this.cache.delete(n);
    for (const n of [...this.lastFundCrankMs.keys()]) if (dead(n)) this.lastFundCrankMs.delete(n);
    for (const n of Object.keys(this.stats.perMarket)) if (dead(n)) delete this.stats.perMarket[n];
    for (const k of [...this.alarms.keys()]) if (dead(k.slice(0, k.indexOf(":")))) { this.alarms.delete(k); this.said.delete(`al:${k}`); }
  }

  /** `sig`: what makes the line another one. A line with an age or a price in it needs one, or it is another one at every tick */
  private sayOnce(key: string, line: string, everyMs = 120_000, sig = line) {
    const p = this.said.get(key), t = this.now();
    if (p && p.sig === sig && t - p.atMs < everyMs) return;
    this.said.set(key, { sig, atMs: t });
    this.log(line);
  }
  private alarm(m: RelayMarketCfg, key: string, why: string | null, sig?: string) {
    // cleared and raised again is said again, however soon
    if (why === null) { if (this.alarms.delete(`${m.name}:${key}`)) { this.said.delete(`al:${m.name}:${key}`); this.log(`RELAY ${m.name}: ${key} alarm cleared`); } return; }
    this.alarms.set(`${m.name}:${key}`, why);
    this.sayOnce(`al:${m.name}:${key}`, `ALARM RELAY ${m.name}: ${why}`, 120_000, sig);
  }
  private bump() { this.nonce = (this.nonce + 1) % 1000; return this.nonce; }

  /** first read of each relay: the immutable cfg fields; the relay must be mode 1 and its PDA the market's oracleAuth */
  private async bind(m: RelayMarketCfg, cfgData: Buffer, mkt: Market): Promise<Cached> {
    const cfg = parseRelayCfg(cfgData);
    if (cfg.version !== RELAY_VERSION) throw new Error(`relay ${m.name}: cfg ${m.cfg.toBase58()} is version ${cfg.version}, not ${RELAY_VERSION}: this keeper cranks FeedRelay v${RELAY_VERSION} only (older cfgs are refused by the program too)`);
    if (!relayAcceptsType(cfg.sourceType)) throw new Error(`relay ${m.name}: cfg ${m.cfg.toBase58()} has source type ${cfg.sourceType}; the relay accepts Pyth (1) only`);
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

  private async tickMarket(m: RelayMarketCfg, pre: { cfgA: AccountInfo<Buffer> | null; mktA: AccountInfo<Buffer> | null; srcA: AccountInfo<Buffer> | null; slot: bigint; unixTs?: bigint }): Promise<void> {
    const { conn, live } = this.o;
    const cached = this.cache.get(m.name);
    const { cfgA, mktA, slot } = pre;
    let srcA = pre.srcA;
    if (!cfgA || cfgA.owner.toBase58() !== m.relayProgram.toBase58() || cfgA.data.length !== RELAY_CFG_SIZE) throw new Error(`relay ${m.name}: cfg ${m.cfg.toBase58()} is not a RelayCfg of ${m.relayProgram.toBase58()}`);
    if (!mktA || !mktA.owner.equals(this.o.percolator)) throw new Error(`relay ${m.name}: market ${m.market.toBase58()} is not an account of ${this.o.percolator.toBase58()}`);
    const mkt = parseMarket(Buffer.from(mktA.data));
    const c = cached ?? await this.bind(m, Buffer.from(cfgA.data), mkt);
    const cfg = parseRelayCfg(Buffer.from(cfgA.data));
    // the source key is only known after bind(), so the batched read of the FIRST tick carries no source: read it now (else a healthy feed raises a spurious 'not verified' alarm at every start)
    if (!srcA && !cached && this.o.priceSource !== "mock") srcA = await conn.getAccountInfo(cfg.sourceAccount, "confirmed");
    const age = slot > mkt.lastOracleSlot ? slot - mkt.lastOracleSlot : 0n;
    const pm = this.stats.perMarket[m.name] ?? (this.stats.perMarket[m.name] = { crankCount: "0", cumFundE6: "0", lastFundSign: null, markPrice: "0", age: "0", halted: false, lastSig: null });
    pm.crankCount = cfg.crankCount.toString(); pm.cumFundE6 = cfg.cumFundE6.toString(); pm.markPrice = mkt.markPrice.toString(); pm.age = age.toString(); pm.halted = cfg.halt === 1;

    if (cfg.halt === 1) { this.stats.halted++; this.alarm(m, "halted", "the guardian HALTED this relay (SetHalt): no price, no funding; Core ages and the market goes reduce-only, then wind-down after maxStaleness. Not an error of the keeper"); return; }
    this.alarm(m, "halted", null);
    if (mkt.status !== STATUS.ACTIVE) { this.alarm(m, "status", `market status ${mkt.status} (not ACTIVE): nothing to crank`); return; }
    this.alarm(m, "status", null);
    this.alarm(m, "stale", age > mkt.maxStaleness ? `oracle STALE (${age} > ${mkt.maxStaleness} slots): trading and liquidation revert until a crank lands; anyone can wind the market down` : null, "stale");

    // ---- what is due
    let target: bigint, staleSource = false;
    if (this.o.priceSource === "mock") {
      const t = targetPriceE6(this.o.targetsFile!, m.symbol);
      if (t === null) throw new Error(`relay ${m.name}: no ${m.symbol} price in ${this.o.targetsFile}`);
      target = t;
    } else {
      const src = srcA ? Buffer.from(srcA.data) : null;
      const p = src ? (() => { try { return parsePriceUpdateV2(src.subarray(0, 134)); } catch { return null; } })() : null;
      if (!p || !p.full || p.priceE6 === null) { this.alarm(m, "source", `source account ${cfg.sourceAccount.toBase58()} is not a verified PriceUpdateV2`); return; }
      const unixTs = pre.unixTs ?? (await this.clockUnix()).unixTs;   // external source: ONE clock read per tick, shared by every market (was one getSlot per market per tick)
      const srcAge = unixTs - p.publishTime;
      this.alarm(m, "source", srcAge > cfg.maxSourceAge ? `source price is ${srcAge}s old (> maxSourceAge ${cfg.maxSourceAge}s): the relay will refuse (feedStale); the source must be updated by its own pusher` : null, "old");
      target = p.priceE6;
      staleSource = srcAge > cfg.maxSourceAge + 2n;   // the relay refuses it (feedStale 300); +2 s margin so clock skew never skips a crank that would have landed
    }
    const gapBps = mkt.markPrice === 0n ? 10_000n : (((target > mkt.markPrice ? target - mkt.markPrice : mkt.markPrice - target) * 10_000n) / mkt.markPrice);
    const hb = heartbeatSlots(mkt.maxStaleness), limit = markAgeLimit(ORACLE_CLASS.feedRelay, mkt.maxStaleness);
    this.alarm(m, "heartbeat", hb >= limit ? `heartbeat ${hb} slots is not below the launcher markAgeLimit ${limit} (maxStaleness ${mkt.maxStaleness}): isOurMarket cannot hold` : null);
    const thr = BigInt(Math.round(this.o.thresholdBps ?? 10));
    if (gapBps >= thr) this.behind = true;
    const priceDue = gapBps >= thr || age >= hb;
    const hasOi = mkt.oiLong > 0n && mkt.oiShort > 0n && mkt.fundingCfg !== 0n;
    const lastF = this.lastFundCrankMs.get(m.name) ?? 0;
    const fundDue = hasOi && this.now() - lastF >= (this.o.fundEveryMs ?? 20_000) && age >= cfg.minFundDt;
    if (!priceDue && !fundDue) return;
    // due, but the source is too old for the relay: no simulation (an RPC call) on it. Poll fast while waiting: a pusher that posts a price already ~55 s old leaves only seconds in which a crank can land.
    if (staleSource) { this.behind = true; return; }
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
    ixs.push(crank(m.relayProgram, { cfg: m.cfg, market: m.market, source: cfg.sourceAccount, relayPda: c.pda, percolator: this.o.percolator, root: deriveRelayRoot(m.relayProgram)[0] }));
    const signers = this.o.priceSource === "mock" && this.o.feedKey && !this.o.feedKey.publicKey.equals(this.o.payer.publicKey) ? [this.o.feedKey] : [];
    const cu = (this.o.cuLimit ?? 400_000) + this.bump();
    const sim = await simulateIxs(conn, this.o.payer, ixs, cu);
    const tag = `RELAY ${m.name} crank [${reason}] mark ${mkt.markPrice} -> target ${target}`;
    if (sim.err) {
      const code = /^(\d+) /.exec(sim.err)?.[1];
      if (code === String(RERR.tooSoon)) { this.sayOnce(`soon:${m.name}`, `${tag}: refused tooSoon (971): price unchanged and less than minFundDt (${cfg.minFundDt}) slots since the last crank`, 60_000, "soon"); this.lastFundCrankMs.set(m.name, this.now()); return; }
      if (code === String(RERR.halted)) { this.alarm(m, "halted", "halted (961)"); return; }
      const n = code === undefined ? null : Number(code);
      if (n !== null && TERMINAL_CODES.has(n)) {
        this.stats.terminal++; this.stats.failed++;
        this.alarm(m, "terminal", `TERMINAL relay refusal ${n} ${TERMINAL_NAME[n]}: the source identity / relay root is wrong for this market; the keeper will not get past it, an operator must act`);
        return;
      }
      if (n !== null && RETRYABLE_CODES.has(n)) this.stats.retryable++;
      this.stats.failed++;
      this.alarm(m, "crank", `crank fails in simulation: ${sim.err.slice(0, 160)}${n !== null && RETRYABLE_CODES.has(n) ? " (transient: retried next tick)" : ""}`);
      this.log(`FAILED (simulation) ${tag}: ${sim.err.slice(0, 200)} | ${sim.logs.slice(-3).join(" | ").slice(0, 240)}`);
      return;
    }
    this.alarm(m, "crank", null); this.alarm(m, "terminal", null);
    // v3: a hold SUCCEEDS (err null) and logs EVT_HOLD (127) without touching crankCount: sending it would only burn a fee
    const evs = decodeSolLog64(sim.logs, { program: m.relayProgram });
    const hold = evs.find((e) => e.tag === EVT_HOLD);
    if (hold && !evs.some((e) => e.tag === EVT_CRANK)) {
      this.stats.holds++;
      const notActive = holdNotActive([hold.tag, ...hold.args]);
      if (notActive) { this.alarm(m, "status", `relay holds: market not ACTIVE (status ${hold.args[3]})`); return; }
      this.sayOnce(`hold:${m.name}`, `HOLD ${tag}: the gate holds this crank (target ${hold.args[0]} dt ${hold.args[1]} need ${hold.args[2]} fundE6 ${hold.args[3]}); nothing sent, retried next tick`, 60_000, "hold");
      return;
    }
    if (!live) { this.log(`DRY would ${tag} (simulation OK)`); return; }
    try {
      const sig = await sendIxs(conn, this.o.payer, ixs, cu, signers);
      pm.lastSig = sig;
      this.lastFundCrankMs.set(m.name, this.now());
      // effect, read back from the relay's own counters: the read-back decides whether a crank LANDED (crankCount grew)
      let eff = "", landed: boolean | null = null;
      try {
        const [c2, m2] = (await conn.getMultipleAccountsInfo([m.cfg, m.market], "confirmed")).map((a) => (a ? Buffer.from(a.data) : null));
        if (c2 && m2) {
          const a = parseRelayCfg(c2), mk2 = parseMarket(m2), dF = a.cumFundE6 - cfg.cumFundE6;
          landed = crankLanded(cfg, a);
          if (landed) {
            this.stats.fundE6Sent += dF > 0n ? dF : 0n;
            if (dF > 0n) { this.stats.fundingCranks++; pm.lastFundSign = a.carrySign; }
          }
          pm.crankCount = a.crankCount.toString(); pm.cumFundE6 = a.cumFundE6.toString(); pm.markPrice = mk2.markPrice.toString();
          eff = ` | mark ${mkt.markPrice} -> ${mk2.markPrice} funding sent ${dF} (cumFundE6 ${cfg.cumFundE6} -> ${a.cumFundE6}, carry ${a.fundCarry}, crankCount ${a.crankCount}) oi ${mk2.oiLong}/${mk2.oiShort}`;
        }
      } catch { /* optional */ }
      if (landed === false) { this.stats.notLanded++; this.log(`NOT LANDED ${tag}${eff} | ${sig}: confirmed but crankCount did not grow (a hold at execution time, or another cranker landed first)`); return; }
      this.stats.cranks++;
      this.log(`CRANKED ${tag}${eff}${landed === null ? " | landing not verified (read-back failed)" : ""} | ${sig}`);
    } catch (e) {
      this.stats.failed++;
      this.log(`FAILED ${tag}: ${errText(e).slice(0, 300)}`);
      throw e;
    }
  }

  /** ONE getMultipleAccounts per tick for every relay market: [cfg, market, source?] each (the source key is known after the first bind) */
  async tick(): Promise<void> {
    this.behind = false;
    const markets = this.markets; // setMarkets may swap the array while this tick awaits: one tick works on one set
    const keys: PublicKey[] = [], at: { cfg: number; mkt: number; src: number }[] = [];
    for (const m of markets) {
      const c = this.cache.get(m.name);
      at.push({ cfg: keys.length, mkt: keys.length + 1, src: c ? keys.length + 2 : -1 });
      keys.push(m.cfg, m.market, ...(c ? [c.cfg.sourceAccount] : []));
    }
    // the RPC refuses more than 100 keys per getMultipleAccounts: split (3 keys per market -> 33 markets per call), keep the OLDEST context slot
    const value: (AccountInfo<Buffer> | null)[] = []; let minSlot = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < keys.length; i += 99) {
      const part = await this.o.conn.getMultipleAccountsInfoAndContext(keys.slice(i, i + 99), "confirmed");
      value.push(...part.value); minSlot = Math.min(minSlot, part.context.slot);
    }
    const r = { value };
    const slot = BigInt(minSlot === Number.MAX_SAFE_INTEGER ? 0 : minSlot);
    const unixTs = this.o.priceSource === "mock" ? undefined : (await this.clockUnix()).unixTs;
    const order = crankOrder(markets.map((_, i) => {
      const a = r.value[at[i].mkt];
      if (!a || !a.owner.equals(this.o.percolator)) return { hasOi: false, age: null };
      try { const mk = parseMarket(Buffer.from(a.data)); return { hasOi: mk.oiLong > 0n || mk.oiShort > 0n, age: slot > mk.lastOracleSlot ? slot - mk.lastOracleSlot : 0n }; } catch { return { hasOi: false, age: null }; }
    }));
    // up to `concurrency` markets at once, taken from the front of `order`: the devnet price source is fresh for only a few seconds after each post, one crank at a time lets just one or two markets use that window
    const work = async (i: number) => {
      const m = markets[i];
      try { await this.tickMarket(m, { cfgA: r.value[at[i].cfg], mktA: r.value[at[i].mkt], srcA: at[i].src >= 0 ? r.value[at[i].src] : null, slot, ...(unixTs !== undefined ? { unixTs } : {}) }); }
      catch (e) { this.stats.failed++; this.log(`WARNING RELAY ${m.name}: ${errLabel(e).slice(0, 220)}`); this.errored = true; }
    };
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, Math.min(this.o.concurrency ?? 4, order.length)) }, async () => { while (next < order.length) await work(order[next++]); }));
    if (markets !== this.markets) { // the set changed while this tick ran: its writes for markets that are gone, or that came back under the same name with another cfg, must not stay
      const cur = new Map(this.markets.map((x) => [x.name, x]));
      this.prune(new Set(markets.filter((old) => { const c = cur.get(old.name); return !c || !c.cfg.equals(old.cfg) || !c.market.equals(old.market); }).map((x) => x.name)));
    }
    if (this.errored) { this.errored = false; throw new Error("one or more relay markets failed this tick (see WARNING lines)"); }
    this.stats.lastOkMs = this.now();
  }

  /** start of the tick that is running now (null between ticks): a tick that is slow because its RPC calls are paced is not a failing keeper */
  tickStartMs: number | null = null;
  async safeTick(): Promise<boolean> {
    this.tickStartMs = this.now();
    try { await this.tick(); this.stats.ticks++; this.stats.consecutiveErrors = 0; return true; } catch (e) {
      this.stats.ticks++; this.stats.tickErrors++; this.stats.consecutiveErrors++;
      this.log(`WARNING relay tick failed (${this.stats.consecutiveErrors} in a row): ${errLabel(e).slice(0, 240)}`);
      return false;
    } finally { this.tickStartMs = null; }
  }

  /** poll interval for the next tick: fast while a market's gap to its source is at or above the threshold */
  nextPollMs(): number { return this.behind ? (this.o.fastPollMs ?? 800) : (this.o.pollMs ?? 5_000); }

  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    while (!signal.aborted) {
      const t0 = this.now();
      await this.safeTick();
      try { onTick?.(); } catch { /* observers never stop the loop */ }
      const wait = Math.max(250, this.nextPollMs() - (this.now() - t0));
      await new Promise<void>((res) => { const t = setTimeout(done, wait); function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); } signal.addEventListener("abort", done, { once: true }); });
    }
  }

  /** 0 ok / 1 degraded (an alarm, a halted relay) / 2 ticks failing / 3 never succeeded */
  health(pollMs: number): { code: 0 | 1 | 2 | 3; reasons: string[] } {
    const s = this.stats, t = this.now();
    if (s.lastOkMs === null) return { code: s.consecutiveErrors >= 3 ? 2 : 3, reasons: ["relay: no successful tick yet"] };
    const lim = Math.max(60_000, 10 * pollMs), sinceOk = Math.round((t - s.lastOkMs) / 1000);
    if (s.consecutiveErrors >= 3) return { code: 2, reasons: [`relay ticks failing (${s.consecutiveErrors} in a row)`] };
    if (t - s.lastOkMs > lim) {
      // no error, only no COMPLETED tick for a while. A tick that is still running and younger than 3x the limit is slow (paced RPC, many markets): degraded, not down.
      if (this.tickStartMs !== null && t - this.tickStartMs <= 3 * lim) return { code: 1, reasons: [`relay tick slow: running ${Math.round((t - this.tickStartMs) / 1000)}s, last completed ${sinceOk}s ago`] };
      return { code: 2, reasons: [`relay: no tick completed for ${sinceOk}s (${s.consecutiveErrors} errors in a row)`] };
    }
    const reasons = [...this.alarms.entries()].map(([k, v]) => `${k}: ${v.slice(0, 90)}`);
    return { code: reasons.length ? 1 : 0, reasons };
  }
}

