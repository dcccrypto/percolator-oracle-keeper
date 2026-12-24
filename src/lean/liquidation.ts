/**
 * lean/liquidation.ts — the Lean keeper's crank side: liquidations (mode 1 solvent takeover, mode 0 bankrupt), RefreshLeg
 * cranks of losing legs, and stale-oracle reporting. One instance serves every market of the manifest.
 *
 * WHAT IS REUSED: the arithmetic and the policy are Toly's (vendor/percolator-cli/lean/liquidator.ts, with our recorded change for the `portfolio-v1` health test:
 * exact port of the program's settlement, `decideLiquidation`, `planTick`, `planTakeoverSlice`) and so are the instruction builders.
 *
 * WHY A KEEPER IS MANDATORY (docs: PRODUCT.md): a bankrupt liquidation pays the liquidator 0 (TL:259-263), so nobody has
 * a profit motive to do mode 0; a market whose oracle is not cranked for `maxStaleness` slots (<= 9000, about 1 h) can be
 * wound down by anyone (Op 14), and while it is stale only mode-1 reduces work.
 *
 * HOW IT WORKS (docs/lean-keeper.md "How the liquidator plans"). A tick never waits for a transaction: ask for the fate of everything open, read, plan the
 * whole tick on one projected state, simulate and send, return. The ONLY memory of what this keeper did is one record per signed transaction (Rec), which is
 * also the restart journal. A read may be old, so the plan corrects it for what it cannot show yet. Every rule compares SLOTS, none is a timer (but TURN_MS):
 *   1. a victim is left alone while a transaction of ours on it is open, or landed in a slot the read of that victim has not reached;
 *   2. a takeover portfolio is shown with our own credits added for every transaction its read has not reached;
 *   3. a transaction names every leg of its takeover portfolio, so while one is open the set of legs must not change: the portfolio takes only markets it already holds or,
 *      if the open one gives it a new leg, only more of that market and side (then every open transaction stays valid, whichever lands first or not at all). Two bounds keep
 *      that from shutting a leg out: a leg that only waits for this, for TURN_MS (not at all if it is TURN_BIG times as large as what is open there), gets the portfolio next (its turn: nothing else enters it until then. At most one turn per
 *      AGAIN_SLOTS, and legs refused before share one of their own, so that legs which always refuse cannot keep a market out), and an open transaction that has not landed
 *      within LOST_SLOTS counts as lost for its portfolio (never for its victim, rule 1), unless the leg that would go in is much smaller (YIELD_TO) or a second one is
 *      lost there too (then nothing lands, and each further leg would only add one that fails if all land after all);
 *   4. only a bank at least as new as the plan can refuse a plan. No answer, an error of any node or of our own RPC layer, an answer that takes over SIM_MS or one from an
 *      older bank is no verdict: a liquidation is sent and the program judges it. A refresh needs the verdict and gets REFRESH_SIM_MS for it, in the background.
 * One alarm rule: a leg at risk for more than AT_RISK_ALARM_MS in our own reads is reported with its reason, whatever the cause.
 *
 * HEALTH TEST (option coreRules, manifest key of the same name): leg-v1 = the leg alone, portfolio-v1 = the whole portfolio (vendor liquidator.ts CoreRules). Under portfolio-v1 an unpaid
 * gain counts as equity while its market is ACTIVE and fresh, so a victim can be refused 116 only because of a gain that nobody has paid. The losers of that gain's market are then settled
 * first (`settleLosers`: RefreshLeg, or Mode 0 when bankrupt, which can wind that market down and end the credit) and the victim is judged anew on the next read. No victim is sent for that.
 *
 * NOT DONE HERE: unloading a taken-over slice to an AMM, capital recycling / top-ups, ClearDeadLeg / wind-down completion. A taken-over slice stays in the
 * takeover portfolio; more of the same side stacks onto it while the capital lasts.
 */
import * as fs from "node:fs";
import bs58 from "bs58";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  DEFAULT_LIQUIDATOR_POLICY, MAGIC, MARKET_SIZE, MAX_LEGS, PORTFOLIO_SIZE, SIDE, STATUS, appendLegMarkets, cloneMkt, clonePfl, decideLiquidation, deriveDexVault, errText, evaluatePortfolio, liquidate,
  marketState, parseDex, planTakeoverSlice, planTick, portfolioDexFilters, portfolioLegFilters, portfolioState, refreshLeg, refreshLegProbe, simSettleLeg, simTakeoverCredit, unsettledPnl, takeoverFreeCapital,
  type CoreRules, type LegEval, type LiqDecision, type LiquidatorPolicy, type MktState, type PflState, type PlannedRefresh, type TakeoverSlicePlan, type VaultAccounts,
} from "./vendor/percolator-cli/lean/index.js";
import { isTransientRpcError } from "../rpc-failover.js";
import { ANY_USE, Room, type Use, type Uses, collectable, settlePath } from "./settle-path.js";
import { EXPIRY_MARGIN, customCode, errLabel, isTransientInfraError, sendIxs, txDefaults } from "./tx.js";

export interface LeanLiquidatorOptions {
  conn: Connection;
  percolator: PublicKey;
  dex: PublicKey;
  /** markets served (manifest) */
  targets: { symbol: string; key: PublicKey }[];
  /** the liquidator key: fee payer, takeover-portfolio owner, receiver of the liquidation fee */
  payer: Keypair;
  takeoverPortfolios: PublicKey[];
  /**
   * takeover portfolio (base58) -> the side it takes over. Liquidate mode 1 credits the VICTIM's side to the takeover portfolio and the program refuses one that holds the
   * opposite side on that market (TradeAndLiqOps.lean:324), so a pool shared by both sides can fill up with one side and starve the other. A tagged portfolio only takes its side.
   */
  takeoverSides?: ReadonlyMap<string, "long" | "short">;
  ownPortfolios?: string[];
  /** the health test of the deployed Core (stack manifest `coreRules`; default leg-v1) */
  coreRules?: CoreRules;
  /** false = plans are simulated and logged, nothing is sent */
  live: boolean;
  log?: (line: string) => void;
  now?: () => number;
  policy?: Partial<LiquidatorPolicy>;
  cuLimit?: number;
  /** tick interval of run() (default 2000 ms) */
  pollMs?: number;
  refreshBatch?: number;
  discoverMs?: number;
  /** `legs` (one filtered getProgramAccounts per market x leg slot; precise) or `dex` (one scan of the dex's portfolios; fewer calls, for a rate-limited public endpoint) */
  discovery?: "legs" | "dex";
  /** `active` (default with discovery=dex): between discoveries read only the portfolios that had an open leg at the last full read (+ liquidator, payer, markets): ONE getMultipleAccounts per tick, slot from its context. `full`: read every discovered portfolio each tick. */
  snapshot?: "full" | "active";
  /**
   * these are user-token markets (keeper role `user`): solvent legs are left alone (no takeover portfolio, no place, no alarm: counted in stats.left), and the places of a tick go round by market,
   * so no market's legs can hold up another's: with K markets that have a leg to close, each gets a place within ceil(K / 4) ticks
   */
  userMarkets?: boolean;
  /** slice a takeover when the whole leg does not fit (Toly default on) */
  slice?: boolean;
  /**
   * Share of a takeover portfolio's equity left unused (bps) when a slice is planned: the mark moves between the read and the landing. One step further for every refusal of this leg since
   * it fell at risk (the same tight plan would be refused again) and one for a read known to be OLD_READ_SLOTS or more behind; the last entry covers any more. Default 1 / 5 / 16 %.
   * If nothing fits with that much room, the smaller steps are tried: the margin never costs a takeover (sim/calib.ts has the measurements).
   */
  safetyLadderBps?: readonly bigint[];
  /**
   * restart journal: every signed transaction that is still open, or landed in a slot some read may not have reached. Written before each first send; a restarted
   * keeper settles the open ones before it signs anything new for the same victim. Unset = in memory only (a restart forgets them).
   */
  inflightFile?: string;
}

export interface LiquidatorStats {
  ticks: number; tickErrors: number; consecutiveErrors: number;
  portfolios: number; legs: number; atRisk: number;
  liquidations: { mode0: number; mode1: number; failed: number };
  refreshLegs: number; refreshTxs: number; refreshFailed: number; /** refreshes planned for the losers of a held victim's gain */ settleLegs: number; /** losing legs of a held victim's gain that cannot pay, whatever is refreshed first (last tick) */ settleStuck: number;
  /** simulations that ended in an infrastructure error (no verdict on the instructions) */
  simTransient: number;
  /** signed transactions whose fate is not established yet */
  inFlight: number;
  /** liquidations signed; failed on chain; sent although no simulation ran on a bank as new as the plan (rule 4), whatever an older one said, and how many of those failed */
  liqSent: number; liqFailedOnChain: number; liqUnjudged: number; liqUnjudgedFailed: number;
  /** legs at risk no takeover portfolio can take now */
  unserved: number; /** user markets: solvent legs under their margin, which stay until they are closed or bankrupt */ left: number; held: number; staleMarkets: number; lastOkMs: number | null; lastSlot: string | null;
  /** quote atoms of free takeover capital (equity above the initial margin of what they hold) that can serve each side, from the last read */
  freeTakeover: { long: string; short: string } | null;
}

export type LeanHealthCode = 0 | 1 | 2 | 3;

/** One signed transaction. This is everything the keeper remembers about its own actions (field names of the r3 journal are kept, so either version can read the other's file). */
interface Rec {
  sig: string; raw: Buffer; blockhash: string; lastValid: number; sinceMs: number;
  /** when a node last took the bytes (0 = not yet) */ sentMs: number;
  kind: "liq" | "ref"; plan: string; keys: string[]; mode: 0 | 1 | null; market: string;
  /** liquidations: the victim, and in mode 1 the takeover portfolio and what it is credited (side / qty null = restored from a journal that did not say) */
  victim: string | null; liqPfl: string | null; side: number | null; qty: bigint | null;
  /** slot it landed in; null = fate unknown */ slot: number | null;
  /** landed with this error, not final yet */ err: string | null;
  /** sent without a verdict (rule 4) */ unjudged: boolean;
  /** what it does on each market, kept for as long as a read may not show it. null = restored from a journal that did not say and whose bytes are gone */ uses: Uses | null;
  /** newest bank known when it was signed (null = restored from a journal that did not say: counted from the first plan after the restart) */ atSlot: number | null;
}
/** the accounts these instructions can write */
const writes = (ixs: readonly TransactionInstruction[], uses: readonly Use[]): Uses => Object.fromEntries(ixs.flatMap((i) => i.keys.filter((k) => k.isWritable).map((k) => [k.pubkey.toBase58(), [...uses]])));
const together = (L: readonly (Uses | undefined)[]): Uses => { const out: Uses = {}; for (const u of L) for (const [k, x] of Object.entries(u ?? {})) out[k] = [...new Set([...(out[k] ?? []), ...x])]; return out; };
interface Snapshot { targets: { symbol: string; key: PublicKey }[]; /** served markets left out of this read (GONE_MS), with the last price a read showed: the rest of the tick does not know them */ gone: { symbol: string; key: PublicKey; price: bigint | null }[]; /** the oldest bank any part of it came from */ slot: number; /** account -> slot of the bank it was read from */ at: Map<string, number>; pfls: PflState[]; markets: Map<string, MktState>; liqPfls: PflState[] }
interface Job { kind: "liq" | "ref"; ixs: TransactionInstruction[]; plan: string; keys: string[]; mode: 0 | 1 | null; market: string; victim: string | null; liqPfl: string | null; side: number | null; qty: bigint | null; /** a bank older than this cannot judge it */ needs: number; uses: Uses }
type Scan = { found: Map<string, PublicKey>; /** the newest bank an answer came from */ bank: number; how: "legs" | "dex"; version: number };
interface ScanRun { sinceMs: number; out: Scan | Error | null; end: Promise<void> }
type Verdict = { ok: true; /** from a bank at least as new as the plan */ current: boolean } | { ok: false; err: string; logs: string[] } | null;

/** a leg at risk for longer than this is in the health output, with its reason */
const AT_RISK_ALARM_MS = 6_000;
/** reads this many slots behind the newest bank any answer came from are reported */
const LAG_ALARM_SLOTS = 15;
/** the same bytes are handed to a node again this long after the last time one took them, while their blockhash lives */
const RESEND_MS = 2_000;
/** a transaction whose fate is still unknown after this is reported (a blockhash lives about 60 s) */
const INFLIGHT_ALARM_MS = 75_000;
/** a landed record is kept until a read is this many slots past it; a read older than the newest record dropped is refused, so a plan never misses a transaction of ours */
const KEEP_SLOTS = 512;
/** slots a blockhash lives */
const LIFE_SLOTS = 150;
/** immediate extra simulation attempts after an infrastructure error */
const SIM_RETRIES = 2;
/** a hand-over that takes longer may be stuck: the same bytes are handed over once more next to it */
const PUSH_MS = 8_000;
/** and one that takes this long is given up, whatever the transport does (sends over https are ended then, keepalive-fetch.ts) */
const DROP_MS = 20_000;
/** a question about our own transactions that has no answer after this is asked again */
const ASK_MS = 20_000;
/** a portfolio scan may take this long before the tick goes on without it; it is repeated this long after it failed, and reported when it runs longer than SCAN_SLOW_MS */
const SCAN_WAIT_MS = 1_000, SCAN_RETRY_MS = 5_000, SCAN_SLOW_MS = 20_000;
/** a leg refused this often is only probed: one such leg per tick, and it does not speed the loop up (a leg that can never pass must not use up the RPC budget or pay fees at full speed) */
const PROBE_AFTER = 3;
/** portfolio-v1: at most this many extra refreshes per tick for victims an unpaid gain keeps healthy, and one per losing leg in this many slots after our own last refresh of it (a refreshed leg has nothing left to pay until the price moves; lastRefreshSlot does not say that: anybody can stamp it with a probe that settles nothing) */
const SETTLE_MAX = 4, SETTLE_AGAIN_SLOTS = 25;
/** portfolio-v1: how long a liquidation waits for the refresh that pays the victim the pending gain of a position it has closed, and after how many slots it may wait for one again */
const COLLECT_WAIT_SLOTS = 10, COLLECT_AGAIN_SLOTS = 150;
/** `first`: markets of other legs of the same portfolio to refresh before it, in this order, in the same transaction */
type SettleRefresh = PlannedRefresh & { first?: string[]; /** what it does on each market (portfolio-v1) */ uses?: Uses };
/** what a liquidation can do on the markets it names. Whether a payment by others can bring insurance into its own fronting is not counted: that is up to the program, as it always was */
const LIQ_USE: Use[] = ["pays", "books", "draws"];
/** failed-sends alarm: at least FAIL_MIN liquidations failed on chain in the last FAIL_WINDOW_MS and they are at least FAIL_RATE of those settled in it */
const FAIL_WINDOW_MS = 600_000, FAIL_MIN = 6, FAIL_RATE = 0.4;
/**
 * The restart journal of a keeper process: LEAN_INFLIGHT_FILE, else next to the health file (<health>.inflight.json, one per role process).
 * LIVE without either is refused (council r3 F2: after a crash the keeper would forget a signed, possibly landing transaction and sign the leg again).
 * DRY signs nothing and needs none ("").
 */
export function inflightJournalFile(env: Readonly<Record<string, string | undefined>>, live: boolean): string {
  const f = env.LEAN_INFLIGHT_FILE?.trim() || (env.LEAN_HEALTH_FILE?.trim() ? env.LEAN_HEALTH_FILE.trim().replace(/(\.json)?$/, ".inflight.json") : "");
  if (live && !f) throw new Error("refusing to run LIVE without an in-flight journal: set LEAN_INFLIGHT_FILE or LEAN_HEALTH_FILE (the service script sets LEAN_HEALTH_FILE); without it a restart forgets unsettled liquidations");
  return live ? f : "";
}
/** the restart journal could not record a signed transaction before its first send: the send is refused (nothing in flight) */
export class JournalWriteError extends Error { constructor(m: string) { super(m); this.name = "JournalWriteError"; } }
const U = (x: bigint) => `${x < 0n ? "-" : ""}${(x < 0n ? -x : x) / 1_000_000n}.${((x < 0n ? -x : x) % 1_000_000n).toString().padStart(6, "0")}`;
const sideName = (s: number) => (s === SIDE.LONG ? "long" : s === SIDE.SHORT ? "short" : "flat");
const short = (k: string) => `${k.slice(0, 6)}…`;

/** a lookup that fails in any way is "no answer", never an answer */
const ask = <T>(f: () => Promise<T>): Promise<T | null> => Promise.resolve().then(f).catch(() => null);
/** the answer, or an error after `ms` (a late answer is dropped) */
const within = <T>(ms: number, p: Promise<T>): Promise<T> => { let h: ReturnType<typeof setTimeout>; return Promise.race([p, new Promise<never>((_, no) => { h = setTimeout(() => no(new Error(`timed out: no answer within ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(h)); };
/** the highest slot heard in the last NEWEST_MS to 2 x NEWEST_MS: one answer that claims a slot far ahead is forgotten instead of making every later read look old */
const NEWEST_MS = 20_000;
class Newest {
  private cur = 0; private prev = 0; private from = -Infinity;
  get slot() { return Math.max(this.cur, this.prev); }
  add(slot: number, t: number) { if (t - this.from >= NEWEST_MS) { this.prev = this.cur; this.cur = 0; this.from = t; } if (slot > this.cur) this.cur = slot; }
}
/** the open transactions into a takeover portfolio add no leg to it */
const HELD = "held";
const hasLeg = (p: PflState, market: string) => p.legs.some((l) => l.market === market && l.side !== SIDE.FLAT && l.rawBasis > 0n);
const legKey = (e: Pick<LegEval, "portfolio" | "market">) => `${e.portfolio}:${e.market}`;
const LADDER: readonly bigint[] = [100n, 500n, 1_600n];
type Status = { err?: unknown; confirmationStatus?: string | null; slot?: number } | null;
/** what the cluster knows of these transactions, from banks at least as new as `slot` */
interface Look { of: Rec[]; slot: number; value: Status[] }

export class LeanLiquidator {
  /** a read this many slots behind the newest bank seen is old (normal jitter is 1 to 3); static so that sim/calib.ts can switch the rule off */
  static OLD_READ_SLOTS = 4;
  /** rule 3: an open transaction counts as lost for its takeover portfolio this many slots after it was signed (sim/calib.ts lost has the measurements) */
  static LOST_SLOTS = 30;
  /**
   * A served market that no read showed for this long is closed: it is left out, as if discovery had dropped it already (that takes minutes), and health names it. Until then a read
   * without it fails the tick: such a read may come from a node that is behind, which does not show the legs on it either, and nothing is ever planned on a part of the markets.
   */
  static GONE_MS = 3_000;
  /** rule 3: a lost transaction gives way only to a leg of at least 1/YIELD_TO of its size: if it lands after all, one of the two fails, and that should not be the big one */
  static YIELD_TO = 2n;
  /** rule 3: a leg gets a turn when it has been at risk this long: earlier, markets that fall together would only take the portfolio from each other */
  static TURN_MS = 3_000;
  /** rule 3: a leg at least this many times as large as all that is open into that portfolio gets its turn at once: with it those seconds cost more than with all the others together */
  static TURN_BIG = 2n;
  /** rule 3: one turn for a leg that was never refused, and one for all legs that were, per this many slots */
  static AGAIN_SLOTS = 10;
  /** rule 4: a simulation (all attempts together) is waited for this long: the plan ages meanwhile, and the signature must still have most of its blockhash's life left (sim/calib.ts sim) */
  static SIM_MS = 1_500;
  /** the tick waits this long, all together, for the answers about our own transactions (status, block height); a question goes on by itself then and a later tick uses its answer */
  static LOOK_MS = 3_000;
  /** the same for a refresh: it is sent only on a verdict, so it gets time for one where requests take seconds; the tick waits SIM_MS for it, not longer */
  static REFRESH_SIM_MS = 8_000;
  /** the tick waits this long for a node to take the bytes; the hand-over then goes on by itself */
  static HAND_MS = 500;
  /** hand-overs under way at once: as many as there are sockets for sends (keepalive-fetch.ts), so none waits in a line behind others and grows old there. Half of them are kept for liquidations no node has taken yet */
  static HANDS = 12;
  readonly stats: LiquidatorStats = {
    ticks: 0, tickErrors: 0, consecutiveErrors: 0, portfolios: 0, legs: 0, atRisk: 0, liquidations: { mode0: 0, mode1: 0, failed: 0 },
    refreshLegs: 0, refreshTxs: 0, refreshFailed: 0, settleLegs: 0, settleStuck: 0, simTransient: 0, inFlight: 0, liqSent: 0, liqFailedOnChain: 0, liqUnjudged: 0, liqUnjudgedFailed: 0,
    unserved: 0, left: 0, held: 0, staleMarkets: 0, lastOkMs: null, lastSlot: null, freeTakeover: null,
  };
  /** market symbol -> why the oracle is not fresh (empty while fresh); read by the orchestrator's health */
  readonly staleAlarms = new Map<string, string>();
  readonly policy: LiquidatorPolicy;
  private readonly o: LeanLiquidatorOptions;
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private targetSet: Set<string>;
  private symOf: Map<string, string>;
  private readonly rules: CoreRules;
  private readonly known = new Map<string, PublicKey>();
  private lastDiscoverMs = 0;
  /** the scan that is running or whose result is not used yet; when the last one failed; why and since when they fail */
  private scanning: ScanRun | null = null; private scanFailMs = -Infinity; private scanBad: { sinceMs: number; why: string } | null = null;
  /** bumped by setTargets: a discovery that started before a swap must not mark the new targets as discovered */
  private targetsVersion = 0;
  /** portfolios that had an open leg on a served market at the last full read (the `active` snapshot reads only these); null = the next read is a full one */
  private activeKeys: Set<string> | null = null;
  /** the bank the last discovery came from: reads stay full until one is that new (a node behind it does not show the legs the discovery found) */
  private fullUntil = 0;
  private readonly said = new Map<string, { sig: string; atMs: number }>();
  /** refresh key -> backoff after a refused refresh (liquidations have none: a refused leg goes behind the others) */
  /** the slot in which a liquidation of a portfolio began to wait for the victim's own pending gain */
  private readonly collectAt = new Map<string, number>();
  /** the slot our last refresh of a leg landed in, by refresh key */
  private readonly settledAt = new Map<string, number>();
  private readonly backoff = new Map<string, { fails: number; untilMs: number; why: string }>();
  /** our own transactions (see Rec) */
  private recs: Rec[] = [];
  /** refreshes whose simulation has not answered yet (they may outlive the tick that planned them) */
  private readonly asking = new Set<string>();
  /** the same refreshes as jobs: what they use counts for the next plan */
  private readonly askingJobs = new Set<Job>();
  /** when each market last got a place for an extra refresh (a counter): the one that waited longest is next */
  private readonly settleTurn = new Map<string, number>();
  private settleCount = 0;
  /** the open questions about our own transactions, at most one of each kind (they may outlive the tick that asked) */
  private readonly asks = new Map<string, { sinceMs: number; out?: unknown; end: Promise<void> }>();
  /** the last answer about the block height, and the bank it came from */
  private height: { height: number; bank: number } | null = null;
  /** what the running tick waits for (health) */
  private waitsFor = "";
  /** signatures of transactions a node is taking right now (it may outlive the tick), and since when; `hands` = how many such requests are open */
  private readonly handing = new Map<string, number>(); private hands = 0;
  /** legs at risk in the last read: since when, and why each is not liquidated yet */
  private readonly risk = new Map<string, { sinceMs: number; why: string; text: string }>();
  /** takeover portfolio -> the market and side it is kept for (rule 3): a leg there waits only for our own open transactions to end, so nothing else enters it first */
  private turns = new Map<string, string>();
  /** served markets the last read did not show, and since when no read has */
  private missing = new Map<string, number>();
  /** the last price a read showed for each served market */
  private prices = new Map<string, bigint>();
  /** the read in which a leg that was never refused, and one that was, last got a turn (a distance either way counts: one node may claim a slot far ahead) */
  private readonly turnAt = { first: -Infinity, again: -Infinity };
  /** leg -> how often a liquidation of it was refused (simulation or chain) since it fell at risk */
  private readonly refused = new Map<string, number>();
  /** outcome of the liquidations settled lately (the failed-sends alarm) */
  private results: { ms: number; ok: boolean }[] = [];
  private readonly roleAlarms = new Map<string, string>();
  /** newest bank any answer came from; newest bank read, when it last advanced, how long it has not; slots the last read was behind */
  private readonly heard = new Newest(); private readonly read = new Newest(); private movedMs = 0; private stillMs = 0; private lagSlots = 0;
  private lastError = "";
  /** landing slot of the newest record dropped (KEEP_SLOTS) */
  private dropped = 0;
  private hot = false;
  private journalError: string | null = null;
  private journalRestored = false;
  private vault: VaultAccounts | null = null;
  private feeAta: PublicKey | null = null;
  private ataReady = false;
  private nonce = 0;

  constructor(o: LeanLiquidatorOptions) {
    this.o = o;
    this.log = o.log ?? ((l) => console.log(l));
    // time for this keeper never runs backwards: a wall clock set back (NTP step, wake from sleep) would otherwise stop re-sends, discovery and the loop itself until it has caught up
    const clock = o.now ?? Date.now; let last = -Infinity, ahead = 0;
    this.now = () => { const t = clock() + ahead; if (t < last) { ahead += last - t; return last; } return (last = t); };
    this.targetSet = new Set(o.targets.map((t) => t.key.toBase58()));
    this.symOf = new Map(o.targets.map((t) => [t.key.toBase58(), t.symbol]));
    this.rules = o.coreRules ?? "leg-v1";
    this.policy = {
      ...DEFAULT_LIQUIDATOR_POLICY, rules: this.rules, takeover: o.takeoverPortfolios.length > 0,
      exclude: new Set(o.takeoverPortfolios.map((k) => k.toBase58())), ownPortfolios: new Set(o.ownPortfolios ?? []), ...(o.policy ?? {}),
    };
  }

  /** Serve a different set of markets from the next snapshot on, without a restart: the next read is a full one (portfolio discovery re-runs for the new targets). */
  setTargets(targets: { symbol: string; key: PublicKey }[]): { added: string[]; removed: string[] } {
    const was = new Set(this.o.targets.map((t) => t.key.toBase58())), now = new Set(targets.map((t) => t.key.toBase58()));
    const added = [...now].filter((k) => !was.has(k)), removed = [...was].filter((k) => !now.has(k));
    (this.o as { targets: { symbol: string; key: PublicKey }[] }).targets = [...targets];
    this.targetSet = now; this.symOf = new Map(targets.map((t) => [t.key.toBase58(), t.symbol]));
    for (const sym of [...this.staleAlarms.keys()]) if (!targets.some((t) => t.symbol === sym)) this.staleAlarms.delete(sym);
    if (added.length || removed.length) { this.targetsVersion++; this.activeKeys = null; this.lastDiscoverMs = 0; this.scanFailMs = -Infinity; }
    return { added, removed };
  }

  private sym(k: string) { return this.symOf.get(k) ?? short(k); }
  private sayOnce(key: string, line: string, everyMs = 120_000, sig = line) {
    const p = this.said.get(key), t = this.now();
    if (p && p.sig === sig && t - p.atMs < everyMs) return;
    this.said.set(key, { sig, atMs: t });
    this.log(line);
  }
  private blocked(k: string) { const b = this.backoff.get(k); return b !== undefined && b.untilMs > this.now(); }
  private fail(k: string, why: string, baseMs = 15_000, capMs = 600_000) {
    const b = this.backoff.get(k) ?? { fails: 0, untilMs: 0, why };
    b.fails++; b.why = why; b.untilMs = this.now() + Math.min(capMs, baseMs * 2 ** (b.fails - 1));
    this.backoff.set(k, b);
  }

  private see(slot: unknown) { if (typeof slot === "number") this.heard.add(slot, this.now()); }

  /** Read the dex once: quote mint, vault accounts, fee token account. Idempotent; call before the first tick. */
  async init(): Promise<void> {
    const { conn, percolator: P, dex } = this.o;
    const dexInfo = await conn.getAccountInfo(dex, "confirmed");
    if (!dexInfo || !dexInfo.owner.equals(P)) throw new Error(`dex ${dex.toBase58()} is not an account of program ${P.toBase58()}`);
    const dexState = parseDex(Buffer.from(dexInfo.data));
    const mintInfo = await conn.getAccountInfo(dexState.quoteMint, "confirmed");
    if (!mintInfo) throw new Error(`quote mint ${dexState.quoteMint.toBase58()} not found`);
    this.vault = { dex, mint: dexState.quoteMint, vault: deriveDexVault(P, dex)[0], tokenProgram: mintInfo.owner };
    this.feeAta = getAssociatedTokenAddressSync(dexState.quoteMint, this.o.payer.publicKey, false, mintInfo.owner);
    this.restoreJournal();
    if (this.o.live && !this.o.inflightFile) this.sayOnce("no-journal", "WARNING live liquidator WITHOUT an in-flight journal (inflightFile): a restart would forget unsettled liquidations; the lean-keeper entry point refuses this", 3_600_000);
    this.ataReady = (await conn.getAccountInfo(this.feeAta, "confirmed")) !== null;
    if (!this.ataReady && this.o.live) {
      const ix = createAssociatedTokenAccountIdempotentInstruction(this.o.payer.publicKey, this.feeAta, this.o.payer.publicKey, dexState.quoteMint, mintInfo.owner);
      // an idempotent create: if its outcome is unknown (or it failed) init runs again next tick, which re-reads the account and creates it only if still missing
      try { await sendIxs(conn, this.o.payer, [ix], 60_000, [], { budgetMs: Math.min(txDefaults.budgetMs, Math.max(3_000, 3 * txDefaults.pollMs)) }); } catch (e) { this.vault = null; throw e; }
      this.ataReady = true;
      this.log(`created the liquidator's fee token account ${this.feeAta.toBase58()}`);
    }
    this.log(`liquidator ${this.o.live ? "LIVE" : "DRY (nothing is sent)"}: program ${P.toBase58()} dex ${dex.toBase58()} markets ${this.o.targets.map((t) => `${t.symbol}=${t.key.toBase58()}`).join(" ")} payer ${this.o.payer.publicKey.toBase58()} takeover ${this.o.takeoverPortfolios.map((k) => short(k.toBase58())).join("/") || "none (mode 0 for bankrupt legs only)"}`);
    if (this.policy.takeover) for (const side of ["long", "short"] as const) { const n = this.o.takeoverPortfolios.filter((k) => (this.o.takeoverSides?.get(k.toBase58()) ?? side) === side).length; if (n < 2) this.log(`WARNING ${n} takeover portfolio(s) for ${side}s, at least 2 are advised: while a send into the only one is open, a ${side} on another market waits (LIQ_PORTFOLIOS_${side.toUpperCase()})`); }
  }

  /** ask for every portfolio that may hold a leg on a served market; changes nothing (see `discover`) */
  private async scan(): Promise<Scan> {
    const version = this.targetsVersion;
    const { conn, percolator: P, dex, targets } = this.o;
    const found = new Map<string, PublicKey>();
    let bank = 0;
    const scan = async (filters: ReturnType<typeof portfolioLegFilters>) => {
      const r = await conn.getProgramAccounts(P, { commitment: "confirmed", dataSlice: { offset: 0, length: 0 }, filters, withContext: true }) as { context: { slot: number }; value: readonly { pubkey: PublicKey }[] } | readonly { pubkey: PublicKey }[];
      if ("context" in r) { this.see(r.context.slot); bank = Math.max(bank, r.context.slot); } // (a node that ignores withContext answers the bare list)
      for (const x of "value" in r ? r.value : r) found.set(x.pubkey.toBase58(), x.pubkey);
    };
    let how = this.o.discovery ?? "legs";
    try {
      if (how === "dex") throw new Error("configured: dex scan");
      const jobs: Promise<void>[] = [];
      for (const t of targets) for (let s = 0; s < MAX_LEGS; s++) jobs.push(scan(portfolioLegFilters(t.key, s)));
      await Promise.all(jobs);
    } catch (e) {
      how = "dex"; found.clear();
      if (this.o.discovery !== "dex") this.log(`WARNING discovery by leg market failed (${errText(e).slice(0, 120)}): scanning every portfolio of the dex`);
      await scan(portfolioDexFilters(dex));
    }
    return { found, bank, how, version };
  }

  /**
   * Portfolio discovery, when due. Only the very first scan is waited for: a later one gets SCAN_WAIT_MS, then the tick goes on with the portfolios it knows and the result is used by the
   * read that comes after it. A scan that fails is repeated after SCAN_RETRY_MS, and health says that new portfolios are not seen.
   */
  private async discover(): Promise<void> {
    const t = this.now();
    if (!this.scanning) {
      if (t - this.lastDiscoverMs < (this.o.discoverMs ?? 30_000) || t - this.scanFailMs < SCAN_RETRY_MS) return;
      const x: ScanRun = { sinceMs: t, out: null, end: Promise.resolve() };
      x.end = this.scan().then((r) => { x.out = r; }, (e) => { x.out = e instanceof Error ? e : new Error(String(e)); }); this.scanning = x;
      await (this.known.size ? within(SCAN_WAIT_MS, x.end).catch(() => {}) : x.end);
    }
    const x = this.scanning, r = x.out; if (!r) return; // still running
    this.scanning = null;
    if (r instanceof Error) {
      if (!this.known.size) throw r;
      this.scanFailMs = this.now(); this.scanBad = { sinceMs: this.scanBad?.sinceMs ?? x.sinceMs, why: errText(r).replace(/\s+/g, " ").slice(0, 120) };
      this.sayOnce("scan", `WARNING portfolio discovery failed (${this.scanBad.why}): the ${this.known.size} known portfolio(s) are served, a new one is not seen`, 60_000, "scan"); return;
    }
    const { found } = r, before = this.known.size, legs = this.activeKeys; // a leg the last full read showed is not forgotten because one scan came back short
    for (const [k, v] of found) this.known.set(k, v);
    for (const k of [...this.known.keys()]) if (!found.has(k) && !legs?.has(k)) this.known.delete(k);
    this.scanBad = null; this.activeKeys = null; this.fullUntil = r.bank; // the next read is a full one, whatever happens to this tick
    if (r.version === this.targetsVersion) this.lastDiscoverMs = this.now(); // else the targets changed during the scan: scan again for the new ones on the next snapshot
    if (this.known.size !== before) this.log(`discovery (${r.how}): ${this.known.size} portfolio(s) with a leg slot on ${this.o.targets.map((y) => y.symbol).join("/")}`);
  }

  /** every account remembers the slot of the call it came in: two batches may be answered by two nodes */
  private async getMany(keys: PublicKey[], s: Pick<Snapshot, "slot" | "at">): Promise<({ data: Buffer; owner: PublicKey } | null)[]> {
    const out: ({ data: Buffer; owner: PublicKey } | null)[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      const part = keys.slice(i, i + 100), r = await this.o.conn.getMultipleAccountsInfoAndContext(part, "confirmed"), slot = r.context.slot;
      this.see(slot); s.slot = Math.min(s.slot, slot); for (const k of part) s.at.set(k.toBase58(), slot);
      for (const a of r.value) out.push(a ? { data: Buffer.from(a.data), owner: a.owner } : null);
    }
    return out;
  }
  private isPfl(a: { data: Buffer; owner: PublicKey } | null) { return !!a && a.owner.equals(this.o.percolator) && a.data.length === PORTFOLIO_SIZE && a.data.readUInt32LE(0) === MAGIC.PORTFOLIO; }
  private isMkt(a: { data: Buffer; owner: PublicKey } | null) { return !!a && a.owner.equals(this.o.percolator) && a.data.length === MARKET_SIZE && a.data.readUInt32LE(0) === MAGIC.MARKET; }

  private async snapshot(): Promise<Snapshot> {
    const { targets, dex } = this.o;
    await this.discover();
    const full = (this.o.snapshot ?? (this.o.discovery === "dex" ? "active" : "full")) !== "active" || this.activeKeys === null;
    const keys = [...this.known.values()].filter((k) => full || this.activeKeys!.has(k.toBase58())), liq = this.o.takeoverPortfolios, tkeys = targets.map((t) => t.key);
    const s: Snapshot = { targets, gone: [], slot: Infinity, at: new Map(), pfls: [], markets: new Map(), liqPfls: [] };
    // ONE call: portfolios, takeover portfolios, served markets (and the payer, so there is always something to read a slot from)
    const all = await this.getMany([...keys, ...liq, ...tkeys, this.o.payer.publicKey], s);
    keys.forEach((k, i) => { const a = all[i]; if (this.isPfl(a)) { const p = portfolioState(k, a!.data); if (p.dex === dex.toBase58()) s.pfls.push(p); } });
    liq.forEach((k, i) => { const a = all[keys.length + i]; if (this.isPfl(a)) s.liqPfls.push(portfolioState(k, a!.data)); });
    const market = (k: PublicKey, a: { data: Buffer; owner: PublicKey } | null) => { if (this.isMkt(a)) s.markets.set(k.toBase58(), marketState(k, a!.data)); };
    tkeys.forEach((k, i) => market(k, all[keys.length + liq.length + i]));
    // markets named by a leg of a portfolio that has a leg on a served market (its siblings are refreshed with it) but not served itself: one more read.
    // Portfolios with legs on other markets only are never evaluated, so their markets are not read.
    const served = new Set(tkeys.map((k) => k.toBase58()));
    const hasServedLeg = (p: PflState) => p.legs.some((l) => l.side !== SIDE.FLAT && l.rawBasis > 0n && served.has(l.market));
    const extra = new Map<string, PublicKey>();
    for (const p of [...s.pfls.filter(hasServedLeg), ...s.liqPfls]) for (const l of p.legs) if ((l.side !== SIDE.FLAT || (this.rules === "portfolio-v1" && l.posPnl > 0n)) && !s.markets.has(l.market)) extra.set(l.market, new PublicKey(l.market));
    if (extra.size) { const ek = [...extra.values()], ea = await this.getMany(ek, s); ek.forEach((k, i) => market(k, ea[i])); }
    const gone = targets.filter((t) => !s.markets.has(t.key.toBase58())), now = this.now();
    this.missing = new Map(gone.map((t) => [t.key.toBase58(), this.missing.get(t.key.toBase58()) ?? now]));
    // none shows: a wrong program or a broken node. User markets: anybody closes one at any time and there is no takeover capital to keep a turn for, so the others never wait
    const wait = this.o.userMarkets ? undefined : gone.find((t) => gone.length === targets.length || now - this.missing.get(t.key.toBase58())! < LeanLiquidator.GONE_MS);
    if (wait) throw new Error(`market ${wait.symbol} ${wait.key.toBase58()} is not a Market account of the program`);
    this.prices = new Map(targets.flatMap((t) => { const k = t.key.toBase58(), p = s.markets.get(k)?.markPrice ?? this.prices.get(k); return p === undefined ? [] : [[k, p] as const]; }));
    s.gone = gone.map((t) => ({ ...t, price: this.prices.get(t.key.toBase58()) ?? null })); s.targets = targets.filter((t) => !gone.includes(t));
    // a read from before a landed transaction whose record is gone cannot be corrected: it is refused. (Compared with that record, not with the newest slot ever read: one node that claims a slot far ahead must not stop the keeper.)
    if (s.slot < this.dropped) throw new Error(`the read is from slot ${s.slot}, before a transaction of ours in slot ${this.dropped} whose record is gone: nothing is planned on it`);
    if (s.slot > this.read.slot) this.movedMs = this.now();
    this.read.add(s.slot, this.now()); this.stillMs = this.now() - this.movedMs; this.lagSlots = Math.max(0, this.heard.slot - s.slot);
    // a read without a served market says nothing about the legs on it: until that market shows or is dropped, what is known about them stays as it is (as when the tick failed)
    if (full && !gone.length && s.slot >= this.fullUntil) this.activeKeys = new Set(s.pfls.filter(hasServedLeg).map((p) => p.key));
    return s;
  }

  private liquidationIxs(e: LegEval, mode: 0 | 1, liqPfl: PflState | null, reqQty: bigint): TransactionInstruction[] {
    const { percolator: P, dex, payer } = this.o, V = this.vault!;
    const market = new PublicKey(e.market), portfolio = new PublicKey(e.portfolio);
    const ixs: TransactionInstruction[] = [], trailing: PublicKey[] = [];
    for (const s of e.siblings) {
      const a = { dex, market: new PublicKey(s.market), portfolio };
      ixs.push(s.kind === "probe" ? refreshLegProbe(P, a) : refreshLeg(P, a));
      trailing.push(a.market);
    }
    for (const k of e.gainMarkets ?? []) if (k !== e.market) trailing.push(new PublicKey(k)); // portfolio-v1: a closed leg's pending gain counts, its market must be there (122)
    if (mode === 1 && liqPfl) {
      for (const l of liqPfl.legs) {
        if (l.side === SIDE.FLAT || l.market === e.market) continue;
        ixs.push(refreshLeg(P, { dex, market: new PublicKey(l.market), portfolio: new PublicKey(liqPfl.key) }));
        trailing.push(new PublicKey(l.market));
      }
    }
    const liq = liquidate(P, V, { market, portfolio, liquidatorToken: this.feeAta!, mode, reqQty, ...(mode === 1 ? { liqPortfolio: new PublicKey(liqPfl!.key), liqOwner: payer.publicKey } : {}) });
    ixs.push(appendLegMarkets(liq, trailing));
    return ixs;
  }

  // ---------------------------------------------------------------- our own transactions
  private open() { return this.recs.filter((r) => r.slot === null || r.err !== null); }

  /**
   * The answer to a question of this kind, null = none yet. A new question is asked when none is open. It is waited for until `until`, and never for longer than LOOK_MS after it was asked: an endpoint
   * that needs seconds is heard by a later tick, one that never answers costs one LOOK_MS per ASK_MS (over https the request itself is ended sooner, keepalive-fetch.ts).
   */
  private async answer<T>(kind: string, until: number, f: () => Promise<T>): Promise<T | null> {
    let x = this.asks.get(kind); const t = this.now();
    if (!x) { const y: { sinceMs: number; out?: unknown; end: Promise<void> } = { sinceMs: t, end: Promise.resolve() }; y.end = within(ASK_MS, Promise.resolve().then(f)).then((r) => { y.out = r; }, () => { y.out = null; }); this.asks.set(kind, (x = y)); }
    const left = Math.min(until, x.sinceMs + LeanLiquidator.LOOK_MS) - t; if (x.out === undefined && left > 0) await within(left, x.end).catch(() => {});
    if (x.out === undefined) return null;
    this.asks.delete(kind); return x.out as T | null;
  }

  /**
   * One round for everything open, before the tick reads: one status lookup for all. confirmed -> its landing slot is known; an error -> final only when FINALIZED (its
   * fork may be dropped and the same bytes land elsewhere) or once the blockhash provably expired; unknown -> the SAME bytes again every RESEND_MS while the blockhash lives.
   * Released unlanded only on proof (as tx.ts checkTx): a confirmed bank past lastValid + EXPIRY_MARGIN, then a history lookup from a bank at least that new that does not know it.
   * No question holds the tick for more than LOOK_MS, all together: without an answer the fate stays unknown (rules 1 to 3), and a late answer is as good, because each names the bank it came from.
   */
  private async settle(): Promise<void> {
    if (!this.open().length) return;
    const { conn } = this.o, t = this.now(), until = t + LeanLiquidator.LOOK_MS, isOpen = (x: Rec) => this.recs.includes(x) && (x.slot === null || x.err !== null);
    const look = async (of: Rec[]): Promise<Look | null> => {
      const value: Status[] = []; let slot = Infinity;
      for (let i = 0; i < of.length; i += 256) {
        const r = await conn.getSignatureStatuses(of.slice(i, i + 256).map((x) => x.sig), { searchTransactionHistory: true });
        if (!r || !Array.isArray(r.value)) return null;
        this.see(r.context?.slot); slot = Math.min(slot, r.context?.slot ?? -1); value.push(...(r.value as Status[]));
      }
      return { of, slot, value };
    };
    /** true = closed (landed for good, or failed for good) */
    const take = (x: Rec, st: Status, expired: boolean): boolean => {
      if (st?.err) { x.err = JSON.stringify(st.err); x.slot = st.slot ?? null; if (st.confirmationStatus !== "finalized" && !expired) return false; this.failedOnChain(x); return true; }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) { this.landed(x, st.slot ?? this.heard.slot); return true; }
      x.err = null; x.slot = null; return false; // not known, or only processed: open
    };
    const use = (a: Look | null) => a?.of.forEach((x, i) => { if (isOpen(x)) take(x, a.value[i] ?? null, false); });
    if (this.asks.get("status")?.out !== undefined) use(await this.answer<Look | null>("status", t, () => look([]))); // the answer that came after the last tick stopped waiting for it; what is still open is asked about anew
    if (this.open().length) { const L = this.open(); use(await this.answer<Look | null>("status", until, () => look(L))); }
    const due = this.open().filter((x) => t - x.sentMs >= RESEND_MS && t - (this.handing.get(x.sig) ?? -Infinity) >= PUSH_MS);
    if (due.length) {
      const h = await this.answer("height", until, () => conn.getEpochInfo("confirmed"));
      if (h) { this.see(h.absoluteSlot); this.height = typeof h.blockHeight === "number" ? { height: h.blockHeight, bank: h.absoluteSlot ?? Infinity } : null; }
      const now = this.height, over = (x: Rec, margin: number) => now !== null && now.height > x.lastValid + margin, dead = due.filter((x) => over(x, EXPIRY_MARGIN));
      const proof = dead.length || this.asks.has("proof") ? await this.answer("proof", until, async () => { const a = await look(dead); return a && a.slot >= now!.bank ? a : null; }) : null;
      proof?.of.forEach((x, i) => {
        if (!isOpen(x)) return; const st = proof.value[i] ?? null; if (take(x, st, true) || st) return;
        this.recs = this.recs.filter((r) => r !== x);
        this.log(`EXPIRED unlanded ${x.plan} | ${x.sig}: its blockhash provably expired (block height past ${x.lastValid}, signature unknown to the cluster); it may be planned again`);
      });
      for (const x of due) if (x.err) x.sentMs = t; // nothing to send again while an error may still be final: only the question is repeated
      // a refresh that counts as lost no longer keeps others from paying in (plan); if insurance could front its gain after that, it is not sent again
      const stale = (x: Rec) => this.rules === "portfolio-v1" && x.kind === "ref" && x.atSlot !== null && this.heard.slot - x.atSlot >= LeanLiquidator.LOST_SLOTS && (!x.uses || Object.values(x.uses).some((u) => u.includes("frontable")));
      await Promise.all(due.filter((x) => isOpen(x) && !x.err && x.raw.length && !over(x, 0) && !stale(x)).map((x) => this.push(x)));
    }
    this.stats.inFlight = this.open().length;
    this.writeJournal();
  }

  /** a liquidation that no node has taken yet */
  private first(x: Rec) { return x.kind === "liq" && !x.sentMs && !this.handing.has(x.sig); }
  /** how many hand-overs may begin now */
  private free(first: boolean) { return (first ? LeanLiquidator.HANDS : LeanLiquidator.HANDS / 2) - this.hands; }
  /** hand the bytes to a node. The reply decides nothing about the fate, so the tick waits HAND_MS for it. What finds no free hand, and what was refused, is handed over in a later tick */
  private async push(x: Rec): Promise<void> {
    if (this.free(this.first(x)) <= 0) return;
    const t = this.now(); this.hands++; this.handing.set(x.sig, t);
    await within(LeanLiquidator.HAND_MS, within(DROP_MS, this.o.conn.sendRawTransaction(x.raw, { skipPreflight: true, maxRetries: 0 })).then(() => { x.sentMs = this.now(); }, (e) => this.sayOnce(`push:${x.sig}`, `SEND not taken ${x.sig}: ${errText(e).replace(/\s+/g, " ").slice(0, 160)}; the same bytes are sent again`, 15_000))
      .finally(() => { this.hands--; if (this.handing.get(x.sig) === t) this.handing.delete(x.sig); })).catch(() => {});
  }

  private landed(x: Rec, slot: number): void {
    x.slot = slot; x.err = null; x.raw = Buffer.alloc(0);
    if (x.kind === "liq") {
      if (x.mode === 0) this.stats.liquidations.mode0++; else this.stats.liquidations.mode1++;
      this.refused.delete(`${x.victim}:${x.market}`); this.results.push({ ms: this.now(), ok: true });
      this.log(`LIQUIDATED ${x.plan} | ${x.sig} (slot ${slot})`);
    } else {
      this.stats.refreshTxs++; this.stats.refreshLegs += x.keys.length; for (const k of x.keys) { this.backoff.delete(k); this.settledAt.set(k, slot); }
      this.log(`REFRESHED ${x.plan} | ${x.sig} (slot ${slot})`);
    }
  }
  private failedOnChain(x: Rec): void {
    this.recs = this.recs.filter((r) => r !== x);
    if (x.kind === "liq") {
      this.refuse(`${x.victim}:${x.market}`); this.stats.liquidations.failed++; this.stats.liqFailedOnChain++; if (x.unjudged) this.stats.liqUnjudgedFailed++;
      this.results.push({ ms: this.now(), ok: false });
    } else { for (const k of x.keys) this.fail(k, String(x.err).slice(0, 120)); this.stats.refreshFailed += x.keys.length; }
    this.log(`FAILED on chain ${x.plan} | ${x.sig}: ${errLabel(x.err)} ${String(x.err).slice(0, 160)}`);
  }
  private refuse(k: string) { this.refused.set(k, (this.refused.get(k) ?? 0) + 1); }

  /** the restart journal: atomic rewrite. false = not written (ALARM): nothing new is sent then */
  private writeJournal(): boolean {
    const file = this.o.inflightFile; if (!file) return true;
    const body = JSON.stringify({ v: 1, payer: this.o.payer.publicKey.toBase58(), percolator: this.o.percolator.toBase58(), entries: this.recs.map((r) => ({ ...r, raw: r.raw.toString("base64"), qty: r.qty === null ? null : r.qty.toString() })) });
    try { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, body, { mode: 0o600 }); fs.renameSync(tmp, file); this.journalError = null; return true; }
    catch (e) { this.journalError = errText(e).slice(0, 160); this.sayOnce("journal", `ALARM could not write the in-flight journal ${file}: ${this.journalError} (nothing new is sent until it can be written)`, 60_000); return false; }
  }

  /** read the restart journal (init). Entries of another payer / program are ignored. */
  private restoreJournal(): void {
    const file = this.o.inflightFile; if (!file || this.journalRestored || !fs.existsSync(file)) return;
    this.journalRestored = true;
    let j: any;
    try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { this.log(`ALARM the in-flight journal ${file} is unreadable (${errText(e).slice(0, 120)}); starting without it`); return; }
    if (j?.v !== 1 || j.payer !== this.o.payer.publicKey.toBase58() || j.percolator !== this.o.percolator.toBase58() || !Array.isArray(j.entries)) { this.log(`in-flight journal ${file} is for another payer / program; ignored`); return; }
    for (const e of j.entries) {
      try {
        const slot = typeof e.slot === "number" ? e.slot : null, raw = Buffer.from(String(e.raw), "base64"), kind = e.kind === "ref" ? "ref" as const : "liq" as const;
        if (!Array.isArray(e.keys) || !e.keys.length || ((slot === null || e.err) && bs58.encode(Transaction.from(raw).signature!) !== e.sig)) continue;
        this.recs.push({ sig: String(e.sig), raw, blockhash: String(e.blockhash), lastValid: Number(e.lastValid), sinceMs: Number(e.sinceMs), sentMs: 0, kind, plan: String(e.plan), keys: e.keys.map(String), mode: e.mode === 0 || e.mode === 1 ? e.mode : null, market: String(e.market),
          victim: kind === "liq" ? String(e.keys[0]).split(":")[1] ?? null : null, liqPfl: e.liqPfl ?? null, side: typeof e.side === "number" ? e.side : null, qty: typeof e.qty === "string" ? BigInt(e.qty) : null, slot, err: e.err ?? null, unjudged: e.unjudged === true, atSlot: typeof e.atSlot === "number" ? e.atSlot : null, uses: e.uses && typeof e.uses === "object" ? e.uses : raw.length ? writes(Transaction.from(raw).instructions, kind === "liq" ? LIQ_USE : ANY_USE) : null });
      } catch { /* a damaged entry is skipped */ }
    }
    this.stats.inFlight = this.open().length;
    if (this.recs.length) this.log(`restored ${this.stats.inFlight} open and ${this.recs.length - this.stats.inFlight} landed transaction(s) from the in-flight journal ${file}`);
  }

  // ---------------------------------------------------------------- the plan
  /** the side of the legs a portfolio holds: SIDE.FLAT when it holds none, -1 when it holds both */
  private legSide(p: PflState): number {
    let side: number = SIDE.FLAT;
    for (const l of p.legs) if (l.side !== SIDE.FLAT && l.rawBasis > 0n) { if (side !== SIDE.FLAT && side !== l.side) return -1; side = l.side; }
    return side;
  }

  /**
   * The best takeover portfolio for a leg on the projected states `T`, or why there is none. A whole leg beats a slice; then a tagged portfolio, one that holds only this side, a flat one,
   * any other; among equals the one with the most free capital, so that a fall does not hit one portfolio while the others are idle. All these come after a portfolio with no leg in an ACTIVE market whose oracle is stale (the next Core refuses it as taker, error 106). `wait` = a portfolio that could take it but for rule 3 ("" = only a lost transaction that does not give way is in the way: no turn needed).
   */
  private pick(e: LegEval, victim: PflState, s: Snapshot, T: ReadonlyMap<string, PflState>, pend: ReadonlyMap<string, string>, yields: ReadonlyMap<string, bigint>): { pfl: PflState; plan: TakeoverSlicePlan } | { why: string; wait: string | null } {
    if (!T.size) return { wait: null, why: this.o.takeoverPortfolios.length ? `takeover impossible (none of the ${this.o.takeoverPortfolios.length} configured takeover portfolios is a Portfolio of this dex owned by the liquidator key)` : "takeover impossible (no takeover portfolio is configured)" };
    const want = sideName(e.side), mine = `${e.market}:${e.side}`, ladder = this.o.safetyLadderBps ?? LADDER; let probs: string[] = [], wait: string | null = null;
    const flats = [...T.values()].filter((p) => !this.o.takeoverSides?.get(p.key) && this.legSide(p) === SIDE.FLAT).length;
    const old = (p: PflState) => p.legs.some((l) => { const m = s.markets.get(l.market); return l.side !== SIDE.FLAT && m?.status === STATUS.ACTIVE && BigInt(s.slot) + 1n - m.lastOracleSlot > m.maxStaleness; });
    let busy: string | null = null; // a portfolio without an old price that fits but waits: better than a certain refusal
    let last: { pfl: PflState; plan: TakeoverSlicePlan } | null = null;
    for (let i = Math.min((this.refused.get(legKey(e)) ?? 0) + (this.lagSlots >= LeanLiquidator.OLD_READ_SLOTS ? 1 : 0), ladder.length - 1); i >= 0; i--) {
      let best: { pfl: PflState; plan: TakeoverSlicePlan; score: number; free: bigint } | null = null; probs = []; wait = null;
      for (const p of T.values()) {
        const role = this.o.takeoverSides?.get(p.key), b = pend.get(p.key), turn = this.turns.get(p.key);
        if (role && role !== want) { probs.push(`${short(p.key)}: a ${role} takeover portfolio`); continue; }
        const plan = planTakeoverSlice(victim, e.legIndex, s.markets, p, BigInt(s.slot) + 1n, { slice: this.o.slice ?? true, safetyBps: ladder[i], rules: this.rules });
        if (!plan.feasible) { probs.push(`${short(p.key)}: ${plan.reason} — ${plan.detail}`); continue; }
        const shut = b !== undefined && b !== mine && !(b === HELD && hasLeg(p, e.market));
        if (!shut && !hasLeg(p, e.market) && (yields.get(p.key) ?? 0n) > e.notional * LeanLiquidator.YIELD_TO) { probs.push(`${short(p.key)}: waits for the fate of a larger transaction of ours into it`); wait ??= ""; if (!old(p)) busy ??= ""; continue; }
        if (shut || (turn !== undefined && turn !== mine)) { probs.push(`${short(p.key)}: ${shut ? "waits for the fate of our own transaction into it" : "kept for a leg on another market that waited for it"}`); if (!wait || turn === mine) wait = p.key; if (!old(p)) busy ??= p.key; continue; }
        const held = this.legSide(p), free = takeoverFreeCapital(p), score = (old(p) ? 100 : 0) + (plan.full ? 0 : 10) + (role ? 0 : held === e.side ? 1 : held === SIDE.FLAT ? (flats > 1 ? 1 : 2) : 3);
        if (!best || score < best.score || (score === best.score && (plan.rawClose > best.plan.rawClose || (plan.rawClose === best.plan.rawClose && free > best.free)))) best = { pfl: p, plan, score, free };
      }
      if (best && best.score < 100) return best;
      last ??= best; // only old-price portfolios at this margin: a smaller margin may show one without
    }
    if (last && busy === null) return last;
    wait ??= busy;
    return { wait, why: wait !== null ? `takeover waits (${probs.join("; ")})` : `takeover impossible: no ${want} takeover portfolio can take this ${this.sym(e.market)} leg; add capital to one or a funded portfolio as LIQ_PORTFOLIOS_${want.toUpperCase()} (${probs.join("; ")})` };
  }

  /** The whole tick on one projected state (rules 1-3 of the header): what we sent or planned already counts, whether or not the read shows it. */
  private plan(s: Snapshot, evals: readonly LegEval[]): { liqs: Job[]; refs: Job[] } {
    const { percolator: P, dex, payer } = this.o, cur = BigInt(s.slot) + 1n, me = payer.publicKey.toBase58(), at = (k: string | null) => (k === null ? s.slot : s.at.get(k) ?? s.slot);
    const T = new Map(s.liqPfls.filter((p) => p.owner === me && p.dex === dex.toBase58()).map((p) => [p.key, clonePfl(p)])), hold = new Map<string, string>(), pend = new Map<string, string>(), needs = new Map<string, number>(), flying = new Set<string>(), busy = new Set<string>([...this.asking].map((k) => k.split(":")[1]));
    // rule 3: what counts as lost. A slot more than a blockhash's life above this read came from a lying node (one of the two did): counted from now instead. (Not from less: a read may come from a node far behind.) A second one into the same portfolio means that nothing lands at the moment: then none gives way
    const lost = new Set<Rec>(), yields = new Map<string, bigint>();
    /** the size of our own transaction must not be forgotten when its market is left out of the read */
    const price = (market: string) => s.markets.get(market)?.markPrice ?? s.gone.find((t) => t.key.toBase58() === market)?.price ?? null;
    for (const r of this.recs) if (r.kind === "liq" && r.slot === null && r.err === null) { if (r.atSlot === null || r.atSlot > s.slot + LIFE_SLOTS) r.atSlot = s.slot; if (s.slot - r.atSlot >= LeanLiquidator.LOST_SLOTS) lost.add(r); }
    const all = [...lost]; for (const r of all) if (all.some((x) => x !== r && x.liqPfl !== null && x.liqPfl === r.liqPfl)) lost.delete(r);
    for (const r of this.recs) {
      const open = r.slot === null || r.err !== null, ahead = (k: string | null) => r.slot === null || r.slot > at(k);
      if (r.kind === "ref") {
        // busy: the portfolio is not what the read shows, because a refresh of ours changed it or is about to. One that failed changed nothing, and one that is probably lost holds up its own legs only
        const gone = r.err !== null || (r.slot === null && s.slot - (r.atSlot ??= s.slot) >= LeanLiquidator.LOST_SLOTS);
        for (const k of r.keys) { const p = k.split(":")[1]; if (open || ahead(p)) { flying.add(k); if (!gone) busy.add(p); } } continue;
      }
      if (open || ahead(r.victim)) hold.set(r.victim!, open ? `sent, fate unknown (${r.sig.slice(0, 8)}…)` : "liquidated by us, no read shows it yet");
      if (r.err !== null) continue;
      if (r.slot !== null) for (const k of [r.victim, r.liqPfl]) if (k) needs.set(k, Math.max(needs.get(k) ?? 0, r.slot));
      if (r.slot === null && lost.has(r)) { // probably lost: the portfolio is planned without it, for legs that are not much smaller (should it land after all, one of the two fails)
        const px = price(r.market); if (r.liqPfl && r.qty !== null && px !== null) yields.set(r.liqPfl, (r.qty * px) / 1_000_000n); continue;
      }
      const p = r.liqPfl && ahead(r.liqPfl) ? T.get(r.liqPfl) : undefined, m = s.markets.get(r.market); if (!p) continue;
      const had = hasLeg(p, r.market);
      // a credit that does not fit the read (or a record that does not say what it was) leaves the state of that portfolio unknown: it waits for a read that shows it
      if (r.side === null || r.qty === null || !m || !simTakeoverCredit(cloneMkt(m), p, r.side, r.qty, cur, new Map([...s.markets].map(([k, x]) => [k, cloneMkt(x)]))).ok) pend.set(p.key, "unknown");
      else if (open) pend.set(p.key, pend.get(p.key) ?? (had ? HELD : `${r.market}:${r.side}`));
    }
    // ---- liquidations
    const risk: { e: LegEval; d: LiqDecision; urgency: bigint }[] = [], why = new Map<string, string>(), pfl = new Map(s.pfls.map((p) => [p.key, p])), liqs: Job[] = [], used = new Set<string>(), collects: LegEval[] = []; this.stats.left = 0;
    for (const e of evals) {
      const d = decideLiquidation(e, s.markets.get(e.market)!, this.policy); if (d.action === "none" || d.reason === "oracle-stale") continue; // a stale oracle has its own alarm
      if (this.o.userMarkets && d.reason === "no-takeover") { this.stats.left++; continue; }
      if (d.action === "skip") why.set(legKey(e), d.reason === "excluded" ? "it is one of our own takeover portfolios: add capital to it" : `${d.reason}: ${d.detail}`);
      risk.push({ e, d, urgency: e.liq.deficit + e.liq.settle.badDebt });
    }
    // portfolio-v1: legs of one portfolio often share its deficit. Of equal ones (the sort below keeps this order) the leg that is worst on its own goes first, then the largest
    if (this.rules === "portfolio-v1") { const own = (x: LegEval) => x.liq.mm - x.liq.eq, up = (x: bigint, y: bigint) => Number(y > x) - Number(y < x); risk.sort((a, b) => up(own(a.e), own(b.e)) || up(a.e.notional, b.e.notional)); }
    const tries = (e: LegEval) => this.refused.get(legKey(e)) ?? 0;
    /** notional of a takeover; one whose size a journal did not say counts as larger than any leg */
    const worth = (r: Rec | Job) => ((r.qty ?? 1n << 100n) * (price(r.market) ?? 1_000_000n)) / 1_000_000n;
    risk.sort((a, b) => tries(a.e) - tries(b.e) || Number(b.d.bankrupt) - Number(a.d.bankrupt) || (b.urgency > a.urgency ? 1 : b.urgency < a.urgency ? -1 : 0));
    if (this.o.userMarkets) { const n = new Map<string, number>(), turn = new Map(risk.map((x) => { const i = n.get(x.e.market) ?? 0; n.set(x.e.market, i + 1); return [x, i]; })); risk.sort((a, b) => turn.get(a)! - turn.get(b)!); } // stable: the first leg of every market, then the second
    this.stats.unserved = 0; let queued = false, probes = 0, fresh = 0; const kept = new Set<string>();
    for (const { e, d } of risk) {
      const k = legKey(e), what = `${this.sym(e.market)} ${sideName(e.side)} ${e.rawBasis} of ${e.portfolio} (notional $${U(e.notional)}, eq $${U(e.liq.eq)} vs MM $${U(e.liq.mm)}${e.liq.port ? `, portfolio eq $${U(e.liq.port.eq)} vs MM $${U(e.liq.port.mm)}` : ""}, bad debt $${U(e.liq.settle.badDebt)})`;
      if (d.action === "skip") { this.sayOnce(`skip:${k}`, `SKIP [${d.reason}] ${what}: ${d.detail}`, 600_000, d.reason); continue; }
      const h = hold.get(e.portfolio); if (h) { why.set(k, h); continue; }
      if (used.has(e.portfolio)) { why.set(k, "waits for another leg of the same portfolio"); queued = true; continue; }
      // portfolio-v1: the pending gain of a position the victim has closed is its money, but Liquidate does not count it for a bankrupt leg, nor for one under half its margin. When a refresh pays it out
      // now, that goes first and the leg is judged again with it: a loss that is covered is no bad debt. It has COLLECT_WAIT_SLOTS to land, then the liquidation goes on without it
      if (this.rules === "portfolio-v1" && (d.mode === 0 || (e.liq.port && e.liq.port.eq >= e.liq.port.mm))) {
        const since = this.collectAt.get(e.portfolio), gains = collectable(pfl.get(e.portfolio)!, s.markets, cur);
        if (gains.length && !gains.some((l) => this.blocked(`ref:${e.portfolio}:${l.index}`)) && (since === undefined || Math.abs(s.slot - since) < COLLECT_WAIT_SLOTS)) {
          // the wait starts here, also for a victim the per-tick cap keeps from sending, so a crowd delays nobody for longer. One whose collect is on its way takes no place under the cap
          if (since === undefined) this.collectAt.set(e.portfolio, s.slot);
          const send = gains.some((l) => { const r = `ref:${e.portfolio}:${l.index}`; return !flying.has(r) && !this.asking.has(r); }), room = collects.length < Math.max(0, this.policy.maxRefreshesPerTick);
          if (send && room) collects.push(e);
          why.set(k, send && !room ? "its own pending gain waits behind the per-tick cap" : "its own pending gain is collected first"); used.add(e.portfolio); queued = true; continue;
        }
      }
      if (liqs.length >= Math.max(0, this.policy.maxLiquidationsPerTick)) { why.set(k, "queued behind the per-tick cap"); queued = true; continue; }
      if (liqs.length >= this.free(true)) { why.set(k, `waits until a node has taken one of the ${this.hands} transactions being handed over`); queued = true; continue; }
      const probe = tries(e) >= PROBE_AFTER;
      if (probe && probes) { why.set(k, `refused ${tries(e)} times, waits for its turn to be tried again`); continue; }
      let best: { pfl: PflState; plan: TakeoverSlicePlan } | null = null;
      if (d.mode === 1) {
        const x = this.pick(e, pfl.get(e.portfolio)!, s, T, pend, yields);
        if ("why" in x) {
          // rule 3: the portfolio this leg waits for is kept for it (one portfolio per market and side)
          if (x.wait !== null) queued = true;
          if (x.wait) {
            const mine = `${e.market}:${e.side}`, has = [...this.turns].find(([, v]) => v === mine)?.[0], kind = tries(e) ? "again" : "first", waited = this.now() - (this.risk.get(k)?.sinceMs ?? this.now());
            const big = e.notional >= LeanLiquidator.TURN_BIG * [...this.open(), ...liqs].filter((r) => r.liqPfl === x.wait).reduce((a, r) => a + worth(r), 0n);
            if (has === x.wait) kept.add(has);
            else if (has === undefined && !this.turns.has(x.wait) && Math.abs(s.slot - this.turnAt[kind]) >= LeanLiquidator.AGAIN_SLOTS && (tries(e) > 0 || big || waited >= LeanLiquidator.TURN_MS)) { this.turns.set(x.wait, mine); kept.add(x.wait); this.turnAt[kind] = s.slot; }
          }
          why.set(k, x.why); this.stats.unserved++; this.sayOnce(`unserved:${k}`, `ALARM UNSERVED at-risk leg ${what}: ${x.why}; there is no mode-0 liquidation of a solvent leg`, 120_000, x.why.replace(/\d+/g, "#")); continue;
        }
        best = x;
      }
      why.set(k, tries(e) ? `refused ${tries(e)} time(s), sent again` : "sending"); used.add(e.portfolio); if (probe) probes++; else fresh++;
      const ixs = this.liquidationIxs(e, d.mode, best?.pfl ?? null, best?.plan.reqQty ?? 0n); liqs.push({ kind: "liq", ixs, uses: writes(ixs, LIQ_USE), keys: [`liq:${e.portfolio}:${e.legIndex}`], mode: d.mode, market: e.market, victim: e.portfolio, liqPfl: best?.pfl.key ?? null, side: e.side, qty: best?.plan.rawClose ?? null,
        plan: `LIQUIDATE mode ${d.mode} [${d.reason}] ${what}${best ? ` into ${short(best.pfl.key)}${best.plan.full ? "" : ` [SLICE ${best.plan.rawClose} of ${e.rawBasis}]`}` : ""}`, needs: Math.max(at(e.market), ...[e.portfolio, ...(best ? [best.pfl.key] : [])].flatMap((x) => [at(x), needs.get(x) ?? 0])) });
      if (best) {
        this.turns.delete(best.pfl.key); pend.set(best.pfl.key, pend.get(best.pfl.key) ?? (hasLeg(best.pfl, e.market) ? HELD : `${e.market}:${e.side}`));
        T.set(best.pfl.key, { ...best.plan.liqAfter, key: best.pfl.key, owner: best.pfl.owner, dex: best.pfl.dex });
      }
    }
    for (const k of [...this.turns.keys()]) if (!kept.has(k)) this.turns.delete(k); // whoever it was kept for no longer waits for it
    // the one alarm rule: since when each leg is at risk, and why it still is
    const live = new Set(risk.map((x) => legKey(x.e))), t = this.now();
    for (const { e } of risk) { const k = legKey(e); this.risk.set(k, { sinceMs: this.risk.get(k)?.sinceMs ?? t, why: why.get(k)!, text: `${this.sym(e.market)} ${sideName(e.side)} of ${short(e.portfolio)}` }); }
    for (const k of [...this.risk.keys()]) if (!live.has(k)) this.risk.delete(k);
    for (const k of [...this.refused.keys()]) if (!live.has(k)) this.refused.delete(k);
    this.hot = queued || fresh > 0;
    // ---- refreshes: never a portfolio whose state we are changing
    const refKey = (e: LegEval) => `ref:${e.portfolio}:${e.legIndex}`, byMkt = new Map<string, SettleRefresh[]>(), refs: Job[] = [];
    // what our refreshes may still take out of each market: s.markets less everything of ours that this read does not show or that is planned above (settle-path.ts Room)
    const left = new Room(s.markets);
    if (this.rules === "portfolio-v1") {
      for (const r of this.recs) if (r.slot === null || r.err !== null || r.slot > s.slot) {
        const lost = r.kind === "ref" && r.slot === null && r.atSlot !== null && s.slot - r.atSlot >= LeanLiquidator.LOST_SLOTS; // probably never lands: then it may not keep losers from paying in
        for (const mk of r.uses ? Object.keys(r.uses) : s.markets.keys()) if (s.markets.has(mk) && (r.slot === null || r.err !== null || r.slot > at(mk))) left.close(mk, (r.uses?.[mk] ?? ANY_USE).filter((u) => !lost || u !== "frontable"));
      }
      for (const j of [...this.askingJobs, ...liqs]) for (const [mk, u] of Object.entries(j.uses)) left.close(mk, u);
    }
    // a victim's own pending gain: whoever finds the pool taken waits for the next tick, inside COLLECT_WAIT_SLOTS
    for (const e of collects) {
      const p = clonePfl(pfl.get(e.portfolio)!), key = (l: { index: number }) => `ref:${e.portfolio}:${l.index}`, uses: Uses[] = [], gains = collectable(p, left.markets, cur).filter((l) => { const u = !flying.has(key(l)) && !this.asking.has(key(l)) && left.take(p, [l.index], cur); if (u) uses.push(u); return !!u; }); if (!gains.length) continue;
      const sum = gains.reduce((a, l) => a + l.posPnl, 0n);
      refs.push({ kind: "ref", ixs: gains.map((l) => refreshLeg(P, { dex, market: new PublicKey(l.market), portfolio: new PublicKey(e.portfolio) })), keys: gains.map(key), mode: null, market: gains[0].market, victim: null, liqPfl: null, side: null, qty: null, needs: s.slot, uses: together(uses),
        plan: `${short(e.portfolio)} collects the pending gain of ${gains.length} closed position(s) ($${U(sum)}) before its ${this.sym(e.market)} leg is judged` });
    }
    for (const [k, at] of this.collectAt) if (Math.abs(s.slot - at) >= COLLECT_AGAIN_SLOTS) this.collectAt.delete(k);
    for (const [k, at] of this.settledAt) if (Math.abs(s.slot - at) >= SETTLE_AGAIN_SLOTS) this.settledAt.delete(k);
    // portfolio-v1: one transaction at a time changes the refreshed portfolio, so each is judged on what it will find: none while one is on its way, and of one tick those that hold together
    const v1 = this.rules === "portfolio-v1", cand = evals.filter((e) => !(v1 && busy.has(e.portfolio)) && !hold.has(e.portfolio) && !used.has(e.portfolio) && !flying.has(refKey(e)) && !this.asking.has(refKey(e)) && !this.blocked(refKey(e)));
    const tick: { planned: SettleRefresh[] } = { planned: planTick(cand, s.markets, { ...this.policy, maxLiquidationsPerTick: 0 }).refreshes }; let extra: SettleRefresh[] = [];
    if (v1) { const base = left.copy(); tick.planned = this.ordinary(tick.planned, base, left, pfl, cur); extra = this.settleLosers(s, evals, cand, tick, (k) => pend.has(k), base, left); }
    for (const r of [...tick.planned, ...extra]) (byMkt.get(r.eval.market) ?? byMkt.set(r.eval.market, []).get(r.eval.market)!).push(r);
    for (const [mk, L] of byMkt) {
      // a leg whose refresh failed before goes alone, so it cannot take a batch down with it; so does one that needs other legs of its portfolio refreshed first
      const alone = (r: SettleRefresh) => this.backoff.has(refKey(r.eval)) || !!r.first?.length, good = L.filter((r) => !alone(r)), n = this.o.refreshBatch ?? 4, batches = L.filter(alone).map((r) => [r]); for (let i = 0; i < good.length; i += n) batches.push(good.slice(i, i + n));
      for (const b of batches) refs.push({ kind: "ref", ixs: b.flatMap((r) => [...(r.first ?? []), mk].map((k) => refreshLeg(P, { dex, market: new PublicKey(k), portfolio: new PublicKey(r.eval.portfolio) }))), keys: b.map((r) => refKey(r.eval)), mode: null, market: mk, victim: null, liqPfl: null, side: null, qty: null, needs: s.slot, uses: together(b.map((r) => r.uses)),
        plan: `${this.sym(mk)} ${b.map((r) => `${short(r.eval.portfolio)} ${sideName(r.eval.side)} loss $${U(r.loss)} [${r.trigger}] last refreshed ${BigInt(s.slot) - r.eval.lastRefreshSlot} slots ago`).join("; ")}` });
    }
    return { liqs, refs };
  }

  /**
   * portfolio-v1: the losing legs to refresh for victims that Liquidate refuses 116 only because their equity counts an unpaid gain. What the losers of that gain's market pay either becomes
   * the victim's capital or does not cover them: then they are bankrupt, Mode 0 is planned for them like for any other leg, and it winds the market down once its
   * buffer is empty, which ends the credit. Nothing waits for this and it comes on top of the ordinary refreshes; the largest losses first, as many as the gain needs, at most SETTLE_MAX. `base` is what is left before the ordinary refreshes `tick.planned`, `left` after them.
   * There is no smallest loss: a winner is paid only when the market has taken in all booked gains, so a few unpaid dust losers hold back a large gain. The limits per tick and per leg bound the fees
   * (`stats.settleLegs` counts these refreshes); there is no limit per day, because whoever used it up would stop the settling. While the price keeps moving for the victim, its new gain can stay unpaid.
   */
  private settleLosers(s: Snapshot, evals: readonly LegEval[], cand: readonly LegEval[], tick: { planned: SettleRefresh[] }, open: (pfl: string) => boolean, base: Room, left: Room): SettleRefresh[] {
    if (this.o.userMarkets) return []; // there a solvent leg is never taken over, so nothing would come of it
    const cur = BigInt(s.slot) + 1n, need = new Map<string, bigint>(), out: SettleRefresh[] = [], counted = new Set<string>(), pfl = new Map(s.pfls.map((p) => [p.key, p]));
    for (const e of evals) {
      const h = e.liq.port; if (!h || e.liq.err !== "positionHealthy" || e.blocked || this.policy.exclude.has(e.portfolio)) continue;
      const credit = h.gains.reduce((a, g) => a + g.posPnl, 0n); if (credit === 0n || h.eq < h.mm || h.eq - credit >= h.mm) continue; // healthy without any unpaid gain, or under water with it (another leg of it can be liquidated)
      for (const g of h.gains) {
        // what the market must take in before a winner is paid: all booked gains, and the part of this victim's gain that no refresh has booked yet
        const m = s.markets.get(g.market)!, slot = `${e.portfolio}:${g.legIndex}`, booked = pfl.get(e.portfolio)?.legs.find((l) => l.index === g.legIndex)?.posPnl ?? 0n;
        if (!need.has(g.market)) need.set(g.market, m.insFronted + m.totalPosPnl - m.realizedPool);
        if (!counted.has(slot)) { counted.add(slot); if (g.posPnl > booked) need.set(g.market, need.get(g.market)! + g.posPnl - booked); }
      }
      this.sayOnce(`unpaid:${legKey(e)}`, `${this.sym(e.market)} ${sideName(e.side)} of ${e.portfolio} is healthy only with unpaid gains ($${U(credit)} on ${h.gains.map((g) => `${this.sym(g.market)}${this.targetSet.has(g.market) ? "" : " (not served here)"}`).join(", ")}; portfolio eq $${U(h.eq)} vs MM $${U(h.mm)}): Liquidate would fail 116, the losers there that can pay are settled first`, 600_000, h.gains.map((g) => g.market).join());
    }
    for (const r of tick.planned) if (need.has(r.eval.market)) need.set(r.eval.market, need.get(r.eval.market)! - r.loss);
    const has = new Set(tick.planned.map((r) => `${r.eval.portfolio}:${r.eval.legIndex}`));
    // a loser may be able to pay only after other legs of it are refreshed: then those go first, in the same transaction (settle-path.ts). Asked is only whether it can pay, not whether it is
    // healthy afterwards or what liquidation says of it. Our own takeover portfolio pays what it owes like anybody else, unless a transaction of ours into it is open
    const owe = need.size ? cand.filter((e) => need.has(e.market) && e.pnl < 0n && !has.has(`${e.portfolio}:${e.legIndex}`) && !(this.policy.exclude.has(e.portfolio) && open(e.portfolio)) && !this.settledAt.has(`ref:${e.portfolio}:${e.legIndex}`))
      .map((e) => ({ e, first: settlePath(pfl.get(e.portfolio)!, e.legIndex, s.markets, cur)  })).sort((a, b) => Number(a.e.pnl > b.e.pnl) - Number(a.e.pnl < b.e.pnl)) : [];
    // each place goes to the market that has waited longest for one, there to the largest loss: with K markets in need each gets a place within ceil(K / SETTLE_MAX) ticks, whatever the others hold
    const stuck = owe.filter((x) => x.first === null).map((x) => x.e), queue = new Map<string, LegEval[]>(); for (const x of owe) if (x.first) (queue.get(x.e.market) ?? queue.set(x.e.market, []).get(x.e.market)!).push(x.e);
    while (out.length < SETTLE_MAX) {
      const mk = [...queue].filter(([k, L]) => L.length > 0 && need.get(k)! > 0n).map(([k]) => k).sort((a, b) => (this.settleTurn.get(a) ?? 0) - (this.settleTurn.get(b) ?? 0))[0]; if (mk === undefined) break;
      // can it still pay with everything of ours that is planned or on its way, without insurance fronting a gain? If not, it is asked again on the next tick
      const e = queue.get(mk)!.shift()!; if (out.some((x) => x.eval.portfolio === e.portfolio)) continue; // one of its legs already goes in this tick
      // ordinary refreshes of the same portfolio give way to this one and are asked again on the next tick: a price that keeps moving must not keep it out
      const rest = tick.planned.filter((r) => r.eval.portfolio !== e.portfolio), swap = rest.length < tick.planned.length; let room = left;
      if (swap) { room = base.copy(); this.ordinary(rest, base, room, pfl, cur); for (const x of out) this.takePath(room, clonePfl(pfl.get(x.eval.portfolio)!), x.first!, x.eval.legIndex, cur); }
      const p = clonePfl(pfl.get(e.portfolio)!), first = settlePath(p, e.legIndex, room.markets, cur), uses = first && this.takePath(room, p, first, e.legIndex, cur);
      if (!first || !uses) continue;
      if (swap) { tick.planned = rest; left = room; }
      this.settleTurn.set(mk, ++this.settleCount); need.set(mk, need.get(mk)! + e.pnl); out.push({ eval: e, trigger: "repay", loss: -e.pnl, first, uses });
    }
    this.stats.settleStuck = stuck.length;
    for (const mk of new Set(stuck.map((e) => e.market))) {
      const L = stuck.filter((e) => e.market === mk), top = L.slice(0, 3);
      this.sayOnce(`stuck:${mk}`, `${this.sym(mk)}: ${L.length} losing leg(s) that owe a held victim's gain cannot pay, whatever is refreshed first (${top.map((e) => `${e.portfolio} $${U(-e.pnl)}`).join(", ")}): a bankrupt one is liquidated, any other waits for the price or for its own gain to be paid`, 600_000, top.map((e) => e.portfolio).join());
    }
    this.stats.settleLegs += out.length; return out;
  }
  /**
   * Count the ordinary refreshes of a tick in `left` and say what each does. They are sent as they always were, fronted or not, with two exceptions, which are asked again on the next tick: the second one of a
   * portfolio when the first leaves it too little cash, and one that would change what a transaction counted in `base` finds (one still on its way, or a collect of this tick), or with which it would need more than the pool holds.
   */
  private ordinary(planned: readonly SettleRefresh[], base: Room, left: Room, pfl: ReadonlyMap<string, PflState>, cur: bigint): SettleRefresh[] {
    const now = new Map<string, PflState>(), out: SettleRefresh[] = [];
    for (const r of planned) {
      const k = r.eval.portfolio, again = now.has(k), p = now.get(k) ?? clonePfl(pfl.get(k)!), t = left.step(p, [r.eval.legIndex], cur, true); if (t ? base.clash(t.uses) || base.shorts(t) : again) continue;
      now.set(k, p); out.push({ ...r, uses: t ? left.add(p, t) : { [r.eval.market]: [...ANY_USE] } });
    }
    return out;
  }
  private takePath(room: Room, p: PflState, first: readonly string[], leg: number, cur: bigint) { return room.take(p, [...first.map((m) => p.legs.find((l) => l.market === m)!.index), leg], cur); }

  // ---------------------------------------------------------------- simulate, sign, journal, send
  /** null = no verdict: no bank answered in time, or the refusal comes from a bank older than the plan. Only a bank's own answer can refuse a liquidation: an error thrown on the way never does, whatever it says (a refresh can wait: it backs off after one that is not an outage) */
  private async judge(tx: Transaction, needs: number, liq: boolean): Promise<Verdict> {
    const until = this.now() + (liq ? LeanLiquidator.SIM_MS : LeanLiquidator.REFRESH_SIM_MS);
    for (let i = 0; i <= SIM_RETRIES && this.now() < until; i++) {
      try {
        // the node puts its own recent blockhash in: ours may come from another node
        const r = await within(until - this.now(), this.o.conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { replaceRecentBlockhash: true, sigVerify: false, commitment: "confirmed" }));
        const current = (r.context?.slot ?? Infinity) >= needs;
        this.see(r.context?.slot); if (!r.value.err) return { ok: true, current };
        const text = JSON.stringify(r.value.err), logs = r.value.logs ?? [];
        if (!isTransientInfraError(text)) return !current ? null : { ok: false, err: customCode(text) === null ? text : `${errLabel(text, logs)} ${text}`, logs };
      } catch (e) {
        const text = errLabel(e), outage = isTransientInfraError(e) || isTransientRpcError(e);
        if (!liq && !outage) return { ok: false, err: `simulation threw: ${text}`, logs: [] };
        if (liq) this.sayOnce("sim-threw", `WARNING no simulation answer (${text}): liquidations are sent without one`, 60_000, "sim-threw");
        if (!outage) { this.stats.simTransient++; return null; }
      }
      this.stats.simTransient++;
    }
    return null;
  }

  private async launch(j: Job, bh: { blockhash: string; lastValidBlockHeight: number }): Promise<void> {
    const { payer, live } = this.o, liq = j.kind === "liq";
    const refused = (why: string) => { if (liq) { this.refuse(`${j.victim}:${j.market}`); this.stats.liquidations.failed++; } else { for (const k of j.keys) this.fail(k, why.slice(0, 120)); this.stats.refreshFailed += j.keys.length; } this.sayOnce(`refused:${j.keys.join()}`, `FAILED (simulation) ${liq ? "" : "REFRESH "}${j.plan}: ${why.slice(0, 400)}`, 60_000, why.slice(0, 60)); };
    try {
      const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: bh.blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: (this.o.cuLimit ?? 400_000) + (this.nonce = (this.nonce + 1) % 1000) }), ...j.ixs);
      const v = await this.judge(tx, j.needs, liq);
      if (v && !v.ok && liq && /\b116\b|positionHealthy/.test(v.err)) this.sayOnce("rules", `WARNING the program calls a leg healthy (116) that the plan does not: normal once when the price moved; if it repeats, coreRules ${this.rules} is not the health test of the deployed Core`, 600_000, "rules");
      if (v && !v.ok) { refused(`${v.err.slice(0, 200)} | ${v.logs.slice(-3).join(" | ")}`); return; }
      if (!v && !liq) return; // a refresh can wait for a node that judges it
      if (!liq && j.keys.some((k) => this.open().some((r) => r.kind === "liq" && [r.victim, r.liqPfl].includes(k.split(":")[1])))) return; // a later tick has begun to change that portfolio
      if (!live) { this.log(`DRY would ${liq ? "" : "REFRESH "}${j.plan} (${v ? "simulation OK" : "no verdict from a simulation"})`); return; }
      if (!liq && this.free(false) <= 0) return; // sends are slow: liquidations first
      tx.sign(payer);
      const r: Rec = { sig: bs58.encode(tx.signature!), raw: tx.serialize(), blockhash: bh.blockhash, lastValid: bh.lastValidBlockHeight, sinceMs: this.now(), sentMs: 0, kind: j.kind, plan: j.plan, keys: j.keys, mode: j.mode, market: j.market, victim: j.victim, liqPfl: j.liqPfl, side: j.side, qty: j.qty, slot: null, err: null, unjudged: !v?.current, atSlot: this.heard.slot, uses: j.uses };
      // in the journal BEFORE the first send, or not sent at all (council keeper-stack r3 F2)
      this.recs.push(r);
      if (!this.writeJournal()) { this.recs = this.recs.filter((x) => x !== r); this.log(`NOT SENT ${j.plan}: the in-flight journal ${this.o.inflightFile} could not be written (${this.journalError})`); return; }
      if (liq) { this.stats.liqSent++; if (r.unjudged) this.stats.liqUnjudged++; this.log(`SENT ${j.plan} | ${r.sig}${r.unjudged ? " (no simulation on a bank as new as the plan: the program judges it)" : ""}`); }
      await this.push(r);
    } catch (e) { refused(`could not be built: ${errText(e)}`); }
  }

  /** Oracle freshness per manifest market: ALARM while ACTIVE and older than maxStaleness (Liquidate is impossible; anyone may wind it down). */
  private checkStale(snap: Snapshot): void {
    let n = 0;
    for (const t of snap.gone) {
      n++; const why = `account ${t.key.toBase58()} is not a Market of the program (closed, or no node shows it): its legs are not read`;
      this.staleAlarms.set(t.symbol, why); this.sayOnce(`gone:${t.symbol}`, `ALARM ${t.symbol} ${why}`, 60_000);
    }
    for (const t of snap.targets) {
      const m = snap.markets.get(t.key.toBase58())!;
      const age = BigInt(snap.slot) > m.lastOracleSlot ? BigInt(snap.slot) - m.lastOracleSlot : 0n;
      if (m.status === STATUS.ACTIVE && age > m.maxStaleness) {
        n++;
        const why = `oracle STALE (${age} > ${m.maxStaleness} slots): Liquidate is impossible on it until the oracle is pushed; after ${m.maxStaleness} slots anyone can wind the market down (Op 14)`;
        this.staleAlarms.set(t.symbol, why);
        this.sayOnce(`stale:${t.symbol}`, `ALARM ${t.symbol} ${why}`, 60_000, "stale");
      } else if (m.status !== STATUS.ACTIVE) {
        n++;
        const why = `market status ${m.status} (not ACTIVE): the keeper does not complete wind-downs`;
        this.staleAlarms.set(t.symbol, why);
        this.sayOnce(`status:${t.symbol}:${m.status}`, `ALARM ${t.symbol} ${why}`, 600_000);
      } else if (this.staleAlarms.delete(t.symbol)) this.log(`${t.symbol} oracle is fresh again (age ${age} slots)`);
    }
    for (const sym of [...this.staleAlarms.keys()]) if (!this.o.targets.some((t) => t.symbol === sym)) this.staleAlarms.delete(sym); // a swap while the snapshot was read
    this.stats.staleMarkets = n;
  }

  /** what the takeover portfolios hold, from the chain; tagged ones that hold the other side; free capital per side */
  private checkTakeover(s: Snapshot): void {
    this.stats.held = 0; this.roleAlarms.clear(); const free = { long: 0n, short: 0n }, me = this.o.payer.publicKey.toBase58();
    for (const p of s.liqPfls) {
      const role = this.o.takeoverSides?.get(p.key), own = p.owner === me && p.dex === this.o.dex.toBase58();
      if (own) for (const k of ["long", "short"] as const) if (!role || role === k) free[k] += takeoverFreeCapital(p);
      for (const l of p.legs) if (l.side !== SIDE.FLAT && l.rawBasis > 0n) {
        this.stats.held++;
        if (role && sideName(l.side) !== role) { const w = `${short(p.key)} is a ${role} takeover portfolio but holds a ${sideName(l.side)} leg on ${this.sym(l.market)}`; this.roleAlarms.set(p.key, w); this.sayOnce(`role:${p.key}`, `ALARM ${w}: that market cannot take a ${role} there until it is closed`, 600_000); }
      }
    }
    this.stats.freeTakeover = this.policy.takeover ? { long: free.long.toString(), short: free.short.toString() } : null;
  }

  /** One pass: settle what is open -> read -> plan -> simulate and send. Never waits for a transaction. Throws on RPC trouble (the caller counts and retries). */
  async tick(): Promise<void> {
    if (!this.vault) await this.init();
    this.hot = false;
    await this.settle();
    this.waitsFor = "a read of the portfolios";
    const snap = await this.snapshot(), old = this.recs.filter((r) => r.slot !== null && r.err === null && r.slot + KEEP_SLOTS <= snap.slot);
    if (old.length) { this.dropped = Math.max(this.dropped, ...old.map((r) => r.slot!)); this.recs = this.recs.filter((r) => !old.includes(r)); this.writeJournal(); }
    this.checkStale(snap); this.checkTakeover(snap);
    const served = new Set(snap.targets.map((t) => t.key.toBase58())); // the set the snapshot was read for (setTargets may have changed this.targetSet since)
    const evals = snap.pfls.flatMap((p) => evaluatePortfolio(p, snap.markets, BigInt(snap.slot) + 1n, served, this.rules)), { liqs, refs } = this.plan(snap, evals);
    this.stats.portfolios = snap.pfls.length; this.stats.legs = evals.length; this.stats.atRisk = this.risk.size;
    if (liqs.length || refs.length) {
      this.waitsFor = "a blockhash";
      const bh = await this.o.conn.getLatestBlockhash("confirmed");
      this.waitsFor = "simulations and sends";
      await Promise.all(liqs.map((j) => this.launch(j, bh)));
      const refresh1 = async (j: Job) => { for (const k of j.keys) this.asking.add(k); this.askingJobs.add(j); await this.launch(j, bh); this.askingJobs.delete(j); for (const k of j.keys) this.asking.delete(k); }; // launch() never throws
      if (refs.length) await within(LeanLiquidator.SIM_MS, Promise.all(refs.map(refresh1))).catch(() => {}); // what takes longer goes on by itself
    }
    this.stats.inFlight = this.open().length;
    if (this.open().some((r) => r.kind === "liq")) this.hot = true; // an open refresh can wait for the normal tick: faster ticks would only cost requests
    this.stats.lastSlot = String(snap.slot);
    this.stats.lastOkMs = this.now();
  }

  /** tick() that never throws: counts the failure, keeps the loop alive. Returns true when the tick succeeded. */
  /** start of the tick that is running now (null between ticks), see RelayKeeper.tickStartMs */
  tickStartMs: number | null = null;
  async safeTick(): Promise<boolean> {
    this.tickStartMs = this.now();
    try { await this.tick(); this.stats.ticks++; this.stats.consecutiveErrors = 0; return true; }
    catch (e) {
      this.stats.ticks++; this.stats.tickErrors++; this.stats.consecutiveErrors++; this.lastError = errText(e).replace(/\s+/g, " ").slice(0, 120);
      this.log(`WARNING liquidation tick failed (${this.stats.consecutiveErrors} in a row): ${errText(e).slice(0, 240)}`);
      return false;
    } finally { this.tickStartMs = null; this.waitsFor = ""; }
  }

  /** the next tick comes after pollMs, or after one confirm-poll interval while a liquidation is open or waits for its turn */
  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    while (!signal.aborted) {
      const t0 = this.now(), ok = await this.safeTick(), poll = this.o.pollMs ?? 2_000;
      try { onTick?.(); } catch { /* observers never stop the loop */ }
      const wait = Math.max(ok && this.hot ? 100 : 250, (ok && this.hot ? Math.min(poll, txDefaults.pollMs) : poll) - (this.now() - t0));
      await new Promise<void>((res) => { const t = setTimeout(done, wait); function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); } signal.addEventListener("abort", done, { once: true }); });
    }
  }

  /** 0 ok / 1 degraded (a leg at risk for too long or that nobody can take, old reads, unknown fates, failing sends, stale market, no takeover capital, held slice) / 2 ticks failing (RPC) / 3 never succeeded */
  health(pollMs: number): { code: LeanHealthCode; reasons: string[] } {
    const reasons: string[] = [];
    const s = this.stats, t = this.now();
    // every leg at risk for too long, by reason (also when the ticks fail: what the last plan knew)
    const by = new Map<string, { names: string[]; ms: number; why: string }>(), sec = (ms: number) => Math.round(ms / 1000);
    for (const x of [...this.risk.values()].filter((y) => t - y.sinceMs > AT_RISK_ALARM_MS).sort((a, b) => a.sinceMs - b.sinceMs)) { const why = x.why.slice(0, 160), k = why.replace(/\d+/g, "#"), g = by.get(k); if (g) g.names.push(x.text); else by.set(k, { names: [x.text], ms: t - x.sinceMs, why }); }
    const late = [...by.values()].map((g) => `ALARM ${g.names.join(", ")} at risk for ${g.names.length > 1 ? "up to " : ""}${sec(g.ms)}s: ${g.why}`);
    if (s.lastOkMs === null) return { code: s.consecutiveErrors >= 3 ? 2 : 3, reasons: [`no successful tick yet${this.lastError ? `: ${this.lastError}` : ""}`, ...late] };
    const lim = Math.max(60_000, 10 * pollMs), sinceOk = Math.round((t - s.lastOkMs) / 1000);
    if (s.consecutiveErrors >= 3) return { code: 2, reasons: [`ticks failing (${s.consecutiveErrors} in a row), last ok ${sinceOk}s ago: ${this.lastError}`, ...late] };
    if (t - s.lastOkMs > lim) {
      // no error, no completed tick: a tick that is still running (paced RPC, a refresh batch) and younger than 3x the limit is slow, not down
      if (this.tickStartMs !== null && t - this.tickStartMs <= 3 * lim) return { code: 1, reasons: [`crank tick slow: running ${Math.round((t - this.tickStartMs) / 1000)}s, last completed ${sinceOk}s ago`, ...late] };
      return { code: 2, reasons: [`crank: no tick completed for ${sinceOk}s (${s.consecutiveErrors} errors in a row)`, ...late] };
    }
    if (s.unserved > 0) reasons.push(`${s.unserved} at-risk leg(s) unserved`);
    reasons.push(...late);
    const scan = this.scanBad ?? (this.scanning && t - this.scanning.sinceMs > SCAN_SLOW_MS ? { sinceMs: this.scanning.sinceMs, why: "no answer yet" } : null);
    if (scan && t - scan.sinceMs > AT_RISK_ALARM_MS) reasons.push(`ALARM portfolio discovery failing for ${sec(t - scan.sinceMs)}s: a new portfolio at risk is not seen (${scan.why})`);
    if (this.lagSlots > LAG_ALARM_SLOTS) reasons.push(`ALARM the last read was ${this.lagSlots} slots behind the newest bank seen`);
    // (also between reads: a tick that hangs reads nothing. One poll interval more, because so long nobody reads)
    const quiet = t - this.movedMs, still = quiet - pollMs > AT_RISK_ALARM_MS ? quiet : this.stillMs;
    if (still > AT_RISK_ALARM_MS) reasons.push(`ALARM reads stand still at slot ${this.read.slot} for ${sec(still)}s${this.waitsFor ? ` (the tick waits for ${this.waitsFor})` : ""}`);
    const old = this.open().filter((r) => t - r.sinceMs > INFLIGHT_ALARM_MS);
    if (old.length) reasons.push(`${old.length} signed tx(s) in flight > ${sec(INFLIGHT_ALARM_MS)}s, outcome unknown (not re-signed)`);
    this.results = this.results.filter((x) => t - x.ms <= FAIL_WINDOW_MS); const bad = this.results.filter((x) => !x.ok).length;
    if (bad >= FAIL_MIN && bad >= FAIL_RATE * this.results.length) reasons.push(`ALARM ${bad} of the last ${this.results.length} liquidations failed on chain (${sec(FAIL_WINDOW_MS) / 60} min; ${s.liqUnjudgedFailed} of ${s.liqUnjudged} sent without a simulation verdict failed so far)`);
    if (this.journalError) reasons.push(`in-flight journal not written: ${this.journalError.slice(0, 80)}`);
    const blocked = [...this.backoff.values()].filter((b) => b.untilMs > t).length;
    if (blocked > 0) reasons.push(`${blocked} refresh(es) backing off`);
    for (const [sym, why] of this.staleAlarms) reasons.push(`${sym}: ${why.slice(0, 80)}`);
    for (const k of ["long", "short"] as const) if (s.freeTakeover && s.freeTakeover[k] === "0") reasons.push(`ALARM no free takeover capital for ${k}s: a solvent ${k} at risk cannot be taken over, only liquidated once it is bankrupt`);
    for (const why of this.roleAlarms.values()) reasons.push(why);
    if (s.held > 0) reasons.push(`HOLDING ${s.held} taken-over slice(s) (no unload in this keeper)`);
    return { code: reasons.length ? 1 : 0, reasons };
  }
}
