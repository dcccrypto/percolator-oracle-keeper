/**
 * lean/liquidation.ts — the Lean keeper's crank side: liquidations (mode 1 solvent takeover, mode 0 bankrupt), RefreshLeg
 * cranks of losing legs, and stale-oracle reporting. One instance serves every market of the manifest.
 *
 * WHAT IS REUSED: the arithmetic and the policy are Toly's, byte-identical (vendor/percolator-cli/lean/liquidator.ts:
 * exact port of the program's settlement, `planTick`, `planTakeoverSlice`) and so are the instruction builders. This file is
 * the I/O around them (discovery, snapshot, simulate-then-send, backoff, health), written against our RPC layer.
 *
 * WHY A KEEPER IS MANDATORY (docs: PRODUCT.md): a bankrupt liquidation pays the liquidator 0 (TL:259-263), so nobody has
 * a profit motive to do mode 0; a market whose oracle is not cranked for `maxStaleness` slots (<= 9000, about 1 h) can be
 * wound down by anyone (Op 14), and while it is stale only mode-1 reduces work.
 *
 * NOT DONE HERE (out of this PR's scope, see RESULT.md): unloading a taken-over slice to an AMM, capital recycling /
 * top-ups, ClearDeadLeg / wind-down completion. A taken-over slice stays in the takeover portfolio; while one is held on
 * a market the keeper takes no further slice there (health alarm HOLDING) — the same default as Toly's
 * TAKEOVER_WHEN_STUCK=stop.
 */
import * as fs from "node:fs";
import bs58 from "bs58";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  DEFAULT_LIQUIDATOR_POLICY, MAGIC, MARKET_SIZE, MAX_LEGS, PORTFOLIO_SIZE, SIDE, STATUS, appendLegMarkets, deriveDexVault, errText, evaluatePortfolio, liquidate,
  marketState, parseDex, planTakeoverSlice, planTick, portfolioDexFilters, portfolioLegFilters, portfolioState, refreshLeg, refreshLegProbe,
  type LegEval, type LiquidatorPolicy, type MktState, type PflState, type PlannedLiquidation, type PlannedRefresh, type TakeoverSlicePlan, type VaultAccounts,
} from "./vendor/percolator-cli/lean/index.js";
import { errLabel, isTransientInfraError, isTxInFlight, sendIxs, settleTx, simulateIxs, sleep, txDefaults, type SendOpts, type SignedTx } from "./tx.js";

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
   * opposite side on that market (TradeAndLiqOps.lean:324), so a pool shared by both sides fills up with one side and starves the other. A tagged portfolio only takes
   * its side; an untagged one serves either side wherever the program accepts it, after the tagged ones (one-sided, then flat, then holding the other side elsewhere). Unset = no tags.
   */
  takeoverSides?: ReadonlyMap<string, "long" | "short">;
  ownPortfolios?: string[];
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
  /** slice a takeover when the whole leg does not fit (Toly default on) */
  slice?: boolean;
  safetyBps?: bigint;
  /**
   * restart journal of signed liquidations / refreshes whose outcome is unknown (written before each first send, rewritten when one settles, read at init):
   * a restarted keeper settles them before it signs anything new for the same leg. Unset = in memory only (a restart forgets them).
   */
  inflightFile?: string;
  /**
   * how long ONE liquidation / refresh send is driven inside the tick before it is handed back in flight (default max(3 s, 3 confirm polls), never above txDefaults.budgetMs).
   * Short on purpose: an unconfirmed send keeps its signature and is settled on the next ticks, so a status outage costs each send this budget, not the whole tick.
   */
  sendBudgetMs?: number;
}

export interface LiquidatorStats {
  ticks: number; tickErrors: number; consecutiveErrors: number;
  portfolios: number; legs: number; atRisk: number;
  liquidations: { mode0: number; mode1: number; failed: number };
  refreshLegs: number; refreshTxs: number; refreshFailed: number;
  /** simulations / sends that ended in an infrastructure error (not counted as failures, retried after TRANSIENT_RETRY_MS) */
  simTransient: number;
  /** signed transactions whose outcome is not established yet (each blocks its leg / refresh until it confirms, fails or provably expires) */
  inFlight: number;
  unserved: number; held: number; staleMarkets: number; lastOkMs: number | null; lastSlot: string | null;
}

export type LeanHealthCode = 0 | 1 | 2 | 3;
/**
 * A signed liquidation / refresh whose outcome is unknown (council keeper-stack r1/r2 finding 1). While it is here, nothing else is signed for any of
 * its keys: the leg (or refresh batch) is neither re-planned nor re-sent as a new transaction; settleInflight re-sends its IDENTICAL bytes and looks
 * at the chain once per tick, until it confirms, fails on chain, or its blockhash provably expires (tx.ts checkTx). The bound is the chain's
 * (lastValidBlockHeight), not a poll count or a delay.
 */
interface InFlight { tx: SignedTx; keys: string[]; kind: "liq" | "ref"; plan: string; mode: 0 | 1 | null; liqPfl: string | null; market: string; sinceMs: number; slice: TakeoverSlicePlan | null; checks: number; victim?: { raw: bigint; side: number; entryK: bigint; refreshSlot: bigint } }

/** a slice that landed in this process stays held this long even when a read does not show its leg yet (a lagging node) */
const HELD_GRACE_MS = 60_000;
/** an in-flight transaction older than this is reported in health (it should settle within one blockhash lifetime, ~60-90 s) */
const INFLIGHT_ALARM_MS = 150_000;

interface Snapshot { targets: { symbol: string; key: PublicKey }[]; slot: bigint; pfls: PflState[]; markets: Map<string, MktState>; liqPfls: PflState[]; solLamports: bigint | null }

/** immediate extra simulation attempts after an infrastructure error, then the fixed delay before the next tick tries again */
const SIM_RETRIES = 2, TRANSIENT_RETRY_MS = 2_000;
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

export class LeanLiquidator {
  readonly stats: LiquidatorStats = {
    ticks: 0, tickErrors: 0, consecutiveErrors: 0, portfolios: 0, legs: 0, atRisk: 0, liquidations: { mode0: 0, mode1: 0, failed: 0 },
    refreshLegs: 0, refreshTxs: 0, refreshFailed: 0, simTransient: 0, inFlight: 0, unserved: 0, held: 0, staleMarkets: 0, lastOkMs: null, lastSlot: null,
  };
  /** market symbol -> why the oracle is not fresh (empty while fresh); read by the orchestrator's health */
  readonly staleAlarms = new Map<string, string>();
  readonly policy: LiquidatorPolicy;
  private readonly o: LeanLiquidatorOptions;
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private targetSet: Set<string>;
  private symOf: Map<string, string>;
  private readonly known = new Map<string, PublicKey>();
  private lastDiscoverMs = 0;
  /** bumped by setTargets: a discovery that started before a swap must not mark the new targets as discovered */
  private targetsVersion = 0;
  /** portfolios that had an open leg on a served market at the last full read (the `active` snapshot reads only these) */
  private activeKeys: Set<string> | null = null;
  private readonly backoff = new Map<string, { fails: number; untilMs: number; why: string }>();
  private readonly said = new Map<string, { sig: string; atMs: number }>();
  /** `portfolio:market` of every leg a takeover portfolio holds, rebuilt from the chain each tick (a restart forgets nothing); the text is when/what */
  private readonly held = new Map<string, string>();
  /** when this process saw a slice land, and its side (a lagging read may not show it yet: for HELD_GRACE_MS the other side is not given that portfolio and market) */
  private readonly heldAtMs = new Map<string, { ms: number; side: number; seen?: boolean }>();
  /** a mode-1 slice of this victim leg (key liq:<portfolio>:<slot>) landed in this process: while a read still shows that very leg (market, side, size) it is a lagging read (no second slice from it).
   *  A read shows "that very leg" when market, side, size, entry K and last-refresh slot all match: a leg opened later in the slot (even with the same market, side and size) has another entry K / refresh slot
   *  and is never held back; the first read that shows the slot empty or different clears the guard. */
  private readonly landedVictim = new Map<string, { raw: bigint; side: number; market: string; entryK: bigint; refreshSlot: bigint; ms: number }>();
  /** tagged takeover portfolios that hold a leg of the other side (misconfiguration or an old slice): reported in health */
  private readonly roleAlarms = new Map<string, string>();
  /** key (liq:pfl:leg / ref:pfl:leg) -> the signed transaction that may still land for it */
  private readonly inflight = new Map<string, InFlight>();
  /** signed inside a sendIxs call that has not returned yet (journaled too: a crash in that window must not forget them) */
  private readonly signing = new Map<string, InFlight>();
  private journalError: string | null = null;
  /** set when a send of THIS tick was handed back in flight (the outcome of a send cannot be read now): the remaining refresh batches wait for the next tick */
  private tickInFlight = false;
  private journalRestored = false;
  private vault: VaultAccounts | null = null;
  private feeAta: PublicKey | null = null;
  private ataReady = false;
  private nonce = 0;

  constructor(o: LeanLiquidatorOptions) {
    this.o = o;
    this.log = o.log ?? ((l) => console.log(l));
    this.now = o.now ?? Date.now;
    this.targetSet = new Set(o.targets.map((t) => t.key.toBase58()));
    this.symOf = new Map(o.targets.map((t) => [t.key.toBase58(), t.symbol]));
    this.policy = {
      ...DEFAULT_LIQUIDATOR_POLICY, takeover: o.takeoverPortfolios.length > 0,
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
    if (added.length || removed.length) { this.targetsVersion++; this.activeKeys = null; this.lastDiscoverMs = 0; }
    return { added, removed };
  }

  private sym(k: string) { return this.symOf.get(k) ?? short(k); }
  private sayOnce(key: string, line: string, everyMs = 120_000, sig = line) {
    const p = this.said.get(key), t = this.now();
    if (p && p.sig === sig && t - p.atMs < everyMs) return;
    this.said.set(key, { sig, atMs: t });
    this.log(line);
  }
  private blocked(k: string) { if (this.inflight.has(k)) return true; const b = this.backoff.get(k); return b !== undefined && b.untilMs > this.now(); }
  private fail(k: string, why: string, baseMs = 15_000, capMs = 600_000) {
    const b = this.backoff.get(k) ?? { fails: 0, untilMs: 0, why };
    b.fails++; b.why = why; b.untilMs = this.now() + Math.min(capMs, baseMs * 2 ** (b.fails - 1));
    this.backoff.set(k, b);
  }

  /**
   * An infrastructure error (unknown blockhash after a failover, account lock, transport) says nothing about the leg: retry after a short FIXED delay and do not count it as a
   * failure, so it never climbs the exponential backoff (mode 0 has no other liquidator: 15 s .. 600 s of delay on a bankrupt leg is the cost of one RPC blip).
   * An existing program-failure backoff keeps its failure count.
   */
  private failTransient(k: string, why: string) {
    const b = this.backoff.get(k) ?? { fails: 0, untilMs: 0, why };
    b.why = why; b.untilMs = this.now() + TRANSIENT_RETRY_MS;
    this.backoff.set(k, b);
    this.stats.simTransient++;
  }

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
      try { await sendIxs(conn, this.o.payer, [ix], 60_000, [], this.sendOpts()); } catch (e) { this.vault = null; throw e; }
      this.ataReady = true;
      this.log(`created the liquidator's fee token account ${this.feeAta.toBase58()}`);
    }
    this.log(`liquidator ${this.o.live ? "LIVE" : "DRY (nothing is sent)"}: program ${P.toBase58()} dex ${dex.toBase58()} markets ${this.o.targets.map((t) => `${t.symbol}=${t.key.toBase58()}`).join(" ")} payer ${this.o.payer.publicKey.toBase58()} takeover ${this.o.takeoverPortfolios.map((k) => short(k.toBase58())).join("/") || "none (mode 0 for bankrupt legs only)"}`);
  }

  private async discover(): Promise<void> {
    const version = this.targetsVersion;
    const { conn, percolator: P, dex, targets } = this.o;
    const found = new Map<string, PublicKey>();
    const add = (rows: readonly { pubkey: PublicKey }[]) => { for (const r of rows) found.set(r.pubkey.toBase58(), r.pubkey); };
    const slim = { commitment: "confirmed" as const, dataSlice: { offset: 0, length: 0 } };
    let how = this.o.discovery ?? "legs";
    try {
      if (how === "dex") throw new Error("configured: dex scan");
      const jobs: Promise<void>[] = [];
      for (const t of targets) for (let s = 0; s < MAX_LEGS; s++) jobs.push(conn.getProgramAccounts(P, { ...slim, filters: portfolioLegFilters(t.key, s) }).then(add));
      await Promise.all(jobs);
    } catch (e) {
      how = "dex"; found.clear();
      if (this.o.discovery !== "dex") this.log(`WARNING discovery by leg market failed (${errText(e).slice(0, 120)}): scanning every portfolio of the dex`);
      add(await conn.getProgramAccounts(P, { ...slim, filters: portfolioDexFilters(dex) }));
    }
    const before = this.known.size;
    for (const [k, v] of found) this.known.set(k, v);
    for (const k of [...this.known.keys()]) if (!found.has(k)) this.known.delete(k);
    if (version === this.targetsVersion) this.lastDiscoverMs = this.now(); // else the targets changed during the scan: scan again for the new ones on the next snapshot
    if (this.known.size !== before) this.log(`discovery (${how}): ${this.known.size} portfolio(s) with a leg slot on ${targets.map((t) => t.symbol).join("/")}`);
  }

  private async getMany(keys: PublicKey[]): Promise<{ accts: ({ data: Buffer; owner: PublicKey; lamports: number } | null)[]; slot: bigint | null }> {
    const out: ({ data: Buffer; owner: PublicKey; lamports: number } | null)[] = [];
    let slot: bigint | null = null;
    for (let i = 0; i < keys.length; i += 100) {
      const part = await this.o.conn.getMultipleAccountsInfoAndContext(keys.slice(i, i + 100), "confirmed");
      if (slot === null) slot = BigInt(part.context.slot);
      for (const a of part.value) out.push(a ? { data: Buffer.from(a.data), owner: a.owner, lamports: a.lamports } : null);
    }
    return { accts: out, slot };
  }
  private isPfl(a: { data: Buffer; owner: PublicKey } | null) { return !!a && a.owner.equals(this.o.percolator) && a.data.length === PORTFOLIO_SIZE && a.data.readUInt32LE(0) === MAGIC.PORTFOLIO; }
  private isMkt(a: { data: Buffer; owner: PublicKey } | null) { return !!a && a.owner.equals(this.o.percolator) && a.data.length === MARKET_SIZE && a.data.readUInt32LE(0) === MAGIC.MARKET; }

  private async snapshot(): Promise<Snapshot> {
    const { conn, targets, dex } = this.o;
    let full = this.now() - this.lastDiscoverMs >= (this.o.discoverMs ?? 30_000);
    if (full) await this.discover();
    const activeMode = (this.o.snapshot ?? (this.o.discovery === "dex" ? "active" : "full")) === "active";
    if (!activeMode || this.activeKeys === null) full = true;
    const keys = [...this.known.values()].filter((k) => full || this.activeKeys!.has(k.toBase58())), liq = this.o.takeoverPortfolios;
    const tkeys = targets.map((t) => t.key);
    // ONE call: portfolios, liquidator portfolios, payer, served markets (the slot is the call's context slot)
    const { accts: all, slot: ctxSlot } = await this.getMany([...keys, ...liq, this.o.payer.publicKey, ...tkeys]);
    const accts = all.slice(0, keys.length + liq.length + 1), tacc = all.slice(keys.length + liq.length + 1);
    const slot = ctxSlot ?? BigInt(await conn.getSlot("confirmed"));
    const pfls: PflState[] = [], liqPfls: PflState[] = [];
    keys.forEach((k, i) => { const a = accts[i]; if (this.isPfl(a)) { const p = portfolioState(k, a!.data); if (p.dex === dex.toBase58()) pfls.push(p); } });
    liq.forEach((k, i) => { const a = accts[keys.length + i]; if (this.isPfl(a)) liqPfls.push(portfolioState(k, a!.data)); });
    const solLamports = BigInt(accts[keys.length + liq.length]?.lamports ?? 0);
    const markets = new Map<string, MktState>();
    tkeys.forEach((k, i) => { if (this.isMkt(tacc[i])) markets.set(k.toBase58(), marketState(k, tacc[i]!.data)); });
    // markets named by a leg of a portfolio that has a leg on a served market (its siblings are refreshed with it) but not served itself: one more read.
    // Portfolios with legs on other markets only are never evaluated, so their markets are not read.
    const served = new Set(tkeys.map((k) => k.toBase58()));
    const hasServedLeg = (p: PflState) => p.legs.some((l) => l.side !== SIDE.FLAT && l.rawBasis > 0n && served.has(l.market));
    const extra = new Map<string, PublicKey>();
    for (const p of [...pfls.filter(hasServedLeg), ...liqPfls]) for (const l of p.legs) if (l.side !== SIDE.FLAT && !markets.has(l.market) && !extra.has(l.market)) extra.set(l.market, new PublicKey(l.market));
    if (extra.size) { const ek = [...extra.values()], { accts: ea } = await this.getMany(ek); ek.forEach((k, i) => { if (this.isMkt(ea[i])) markets.set(k.toBase58(), marketState(k, ea[i]!.data)); }); }
    for (const t of targets) if (!markets.has(t.key.toBase58())) throw new Error(`market ${t.symbol} ${t.key.toBase58()} is not a Market account of the program`);
    if (full) this.activeKeys = new Set(pfls.filter(hasServedLeg).map((p) => p.key));
    return { targets, slot, pfls, markets, liqPfls, solLamports };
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

  /** the victim leg as the snapshot shows it (for the stale-read guard); undefined when the snapshot does not show it */
  private victimLeg(snap: Snapshot, e: LegEval): { raw: bigint; side: number; entryK: bigint; refreshSlot: bigint } | undefined {
    const l = snap.pfls.find((p) => p.key === e.portfolio)?.legs.find((x) => x.index === e.legIndex);
    return l ? { raw: l.rawBasis, side: l.side, entryK: l.entryK, refreshSlot: l.lastRefreshSlot } : undefined;
  }

  /** the side of the legs a portfolio holds: SIDE.FLAT when it holds none, -1 when it holds both */
  private legSide(p: PflState): number {
    let side: number = SIDE.FLAT;
    for (const l of p.legs) { if (l.side === SIDE.FLAT || l.rawBasis === 0n) continue; if (side === SIDE.FLAT) side = l.side; else if (side !== l.side) return -1; }
    return side;
  }

  private pickTakeover(e: LegEval, snap: Snapshot): { pfl: PflState | null; plan: TakeoverSlicePlan | null; problem: string | null } {
    if (!snap.liqPfls.length) return { pfl: null, plan: null, problem: this.o.takeoverPortfolios.length ? "no configured takeover portfolio is a Portfolio of this dex" : "no takeover portfolio is configured" };
    const victim = snap.pfls.find((p) => p.key === e.portfolio);
    if (!victim) return { pfl: null, plan: null, problem: "the victim portfolio is not in this tick's snapshot" };
    const probs: string[] = [], want = sideName(e.side);
    let best: { pfl: PflState; plan: TakeoverSlicePlan; rank: number } | null = null, eligible = 0, structural = 0, lagged = 0;
    for (const p of snap.liqPfls) {
      if (p.owner !== this.o.payer.publicKey.toBase58()) { probs.push(`${short(p.key)}: not owned by the liquidator key`); continue; }
      if (p.dex !== this.o.dex.toBase58()) { probs.push(`${short(p.key)}: a Portfolio of another dex (${short(p.dex)}), the program refuses it`); continue; }
      // rank 0 = a portfolio tagged for this side, 1 = an untagged one that holds only this side, 2 = an untagged flat one, 3 = an untagged one that holds the other side on some OTHER market
      // (or both): the program only refuses the opposite side on the SAME market, so every rank may serve this leg; the order keeps the roles and the one-sided portfolios for later
      let rank = 0;
      const role = this.o.takeoverSides?.get(p.key);
      if (role) { if (role !== want) { probs.push(`${short(p.key)}: a ${role} takeover portfolio, this leg is ${want}`); continue; } }
      else { const held = this.legSide(p); rank = held === e.side ? 1 : held === SIDE.FLAT ? 2 : 3; }
      // a slice signed into this portfolio on this market whose outcome is unknown counts as held: the plan below cannot see it in the snapshot
      const pending = [...this.inflight.values()].find((f) => f.mode === 1 && f.liqPfl === p.key && f.market === e.market);
      if (pending) { probs.push(`${short(p.key)}: a slice into it on ${this.sym(e.market)} is in flight (${pending.tx.sig}) — its outcome decides what room is left`); continue; }
      // the same side stacks onto a leg the portfolio already holds (planTakeoverSlice below checks the capital, the program credits the same slot); the OTHER side on this market is refused by the
      // program: the plan below sees that from the chain, this covers a slice that landed in this process and that a lagging read does not show yet
      const recent = this.heldAtMs.get(`${p.key}:${e.market}`);
      if (recent && recent.side !== e.side && !p.legs.some((l) => l.market === e.market && l.side !== SIDE.FLAT && l.rawBasis > 0n)) { probs.push(`${short(p.key)}: took a ${sideName(recent.side)} slice on ${this.sym(e.market)} a moment ago (the read has not caught up), not the other side`); lagged++; continue; }
      eligible++;
      const plan = planTakeoverSlice(victim, e.legIndex, snap.markets, p, snap.slot + 1n, { slice: this.o.slice ?? true, safetyBps: this.o.safetyBps ?? 100n });
      if (!plan.feasible) { if (plan.reason === "liquidator-leg" || plan.reason === "no-capital" || plan.reason === "deficit-too-large") structural++; probs.push(`${short(p.key)}: ${plan.reason} — ${plan.detail}`); continue; }
      if (!best || rank < best.rank || (rank === best.rank && plan.rawClose > best.plan.rawClose)) best = { pfl: p, plan, rank };
    }
    if (best) return { pfl: best.pfl, plan: best.plan, problem: null };
    // no portfolio can take this leg (role, in flight, the opposite side on this market, no free leg slot, no capital left): the POOL of this side is exhausted — the keeper never unloads a slice, so only capital or another portfolio helps
    const pool = eligible - structural === 0 && lagged === 0 ? `no ${want} takeover portfolio can take this ${this.sym(e.market)} leg (the ${want} pool is exhausted: add capital to a ${want} takeover portfolio or a funded portfolio as LIQ_PORTFOLIOS_${want.toUpperCase()}); ` : "";
    return { pfl: null, plan: null, problem: pool + probs.join("; ") };
  }

  /** "idle" = nothing was signed for this leg and it consumed nothing: unserved, or backing off. "waiting" = an earlier send of this leg is in flight: nothing new is signed, no slot is used, and the victim is left alone this tick */
  private async doLiquidation(x: PlannedLiquidation, snap: Snapshot): Promise<0 | 1 | null | "idle" | "waiting"> {
    const { conn, payer, live } = this.o, e = x.eval, cu = this.o.cuLimit ?? 400_000;
    const key = `liq:${e.portfolio}:${e.legIndex}`;
    const what = `${this.sym(e.market)} ${sideName(e.side)} ${e.rawBasis} of ${e.portfolio} (notional $${U(e.notional)}, eq $${U(e.liq.eq)} vs MM $${U(e.liq.mm)}, bad debt $${U(e.liq.settle.badDebt)})`;
    const fl = this.inflight.get(key);
    if (fl) { this.sayOnce(`${key}:inflight`, `IN FLIGHT liquidation of ${what}: ${fl.tx.sig} is not settled yet; nothing new is signed for this leg until it confirms, fails or its blockhash expires`, 30_000, fl.tx.sig); return "waiting"; }
    if (this.blocked(key)) { this.sayOnce(key, `BLOCKED liquidation of ${what}: backing off after ${this.backoff.get(key)!.fails} failure(s): ${this.backoff.get(key)!.why}`); return "idle"; }
    const mode = x.decision.mode;
    const lag = this.landedVictim.get(key);
    if (lag && mode === 1 && this.now() - lag.ms < HELD_GRACE_MS && lag.raw === e.rawBasis) { this.sayOnce(`${key}:lag`, `WAIT ${what}: a slice of it landed ${Math.round((this.now() - lag.ms) / 1000)}s ago and this read still shows the old size`, 30_000); return "idle"; }
    let liqPfl: PflState | null = null, slice: TakeoverSlicePlan | null = null;
    if (mode === 1) {
      const pick = this.pickTakeover(e, snap);
      liqPfl = pick.pfl; slice = pick.plan;
      if (pick.problem) {
        this.stats.unserved++;
        this.sayOnce(key, `ALARM UNSERVED at-risk leg ${what}: takeover impossible (${pick.problem}); there is no mode-0 liquidation of a solvent leg`, 120_000, pick.problem.replace(/\d+/g, "#"));
        return "idle";
      }
    }
    const reqQty = mode === 1 && slice ? slice.reqQty : 0n;
    const plan = `LIQUIDATE mode ${mode} [${x.decision.reason}] ${what}${mode === 1 && slice && !slice.full ? ` [SLICE ${slice.rawClose} of ${e.rawBasis}]` : ""}`;
    const ixs = this.liquidationIxs(e, mode, liqPfl, reqQty);
    let sim: Awaited<ReturnType<typeof simulateIxs>>;
    try { sim = await simulateIxs(conn, payer, ixs, cu + this.bump(), { retries: SIM_RETRIES }); } catch (err) {
      // an error nothing here classifies (not a program failure, not a known infrastructure error): this leg backs off like any failed leg; the tick, the other legs and the refreshes go on
      this.fail(key, errLabel(err), mode === 1 ? 1_000 : 15_000, mode === 1 ? 8_000 : 600_000);
      this.stats.liquidations.failed++;
      this.log(`FAILED (simulation threw) ${plan}: ${errText(err).slice(0, 300)}`);
      return null;
    }
    if (sim.err && sim.transient) {
      this.failTransient(key, sim.err.slice(0, 120));
      this.log(`TRANSIENT (simulation) ${plan}: ${sim.err.slice(0, 200)}: not a program failure, retrying in ${TRANSIENT_RETRY_MS / 1000}s`);
      return null;
    }
    if (sim.err) {
      this.fail(key, sim.err.slice(0, 120), mode === 1 ? 1_000 : 15_000, mode === 1 ? 8_000 : 600_000);
      this.stats.liquidations.failed++;
      this.log(`FAILED (simulation) ${plan}: ${sim.err.slice(0, 200)} | ${sim.logs.slice(-3).join(" | ").slice(0, 300)}`);
      return null;
    }
    if (!live) { this.log(`DRY would ${plan} (simulation OK)`); return null; }
    try {
      const sig = await sendIxs(conn, payer, ixs, cu + this.bump(), [], { ...this.sendOpts(), onSigned: (tx) => this.recordSigned({ tx, keys: [key], kind: "liq", plan, mode, liqPfl: liqPfl ? liqPfl.key : null, market: e.market, sinceMs: this.now(), slice, checks: 0, victim: this.victimLeg(snap, e) }) });
      this.doneSigning([key]);
      this.landedLiq(key, mode, liqPfl ? liqPfl.key : null, e.market, slice, snap, this.victimLeg(snap, e));
      this.log(`LIQUIDATED ${plan} | ${sig}`);
      return mode;
    } catch (err) {
      if (isTxInFlight(err)) {
        // signed and possibly landed, outcome unknown: the leg is held on THIS signature (settled each tick), never re-planned or re-signed meanwhile
        this.inflight.set(key, { tx: err.tx, keys: [key], kind: "liq", plan, mode, liqPfl: liqPfl ? liqPfl.key : null, market: e.market, sinceMs: this.now(), slice, checks: 0, victim: this.victimLeg(snap, e) });
        this.doneSigning([key]); this.tickInFlight = true;
        this.stats.inFlight = new Set(this.inflight.values()).size;
        this.log(`IN FLIGHT ${plan} | ${err.tx.sig}: ${errText(err).slice(0, 240)}`);
        return null;
      }
      this.doneSigning([key]);
      if (err instanceof JournalWriteError) { this.failTransient(key, "journal not writable"); this.log(`NOT SENT ${plan}: ${err.message.slice(0, 300)}`); return null; }
      if (isTransientInfraError(err)) {
        // sendIxs already retried the transport itself; nothing says the instructions are wrong
        this.failTransient(key, errLabel(err));
        this.log(`TRANSIENT (send) ${plan}: ${errText(err).slice(0, 300)}: not a program failure, retrying in ${TRANSIENT_RETRY_MS / 1000}s`);
        return null;
      }
      this.fail(key, errLabel(err), mode === 1 ? 1_000 : 15_000, mode === 1 ? 8_000 : 600_000);
      this.stats.liquidations.failed++;
      this.log(`FAILED ${plan}: ${errText(err).slice(0, 300)}`);
      return null;
    }
  }

  private bump() { this.nonce = (this.nonce + 1) % 1000; return this.nonce; }
  private sendOpts(): SendOpts { return { budgetMs: this.o.sendBudgetMs ?? Math.min(txDefaults.budgetMs, Math.max(3_000, 3 * txDefaults.pollMs)) }; }

  /** a liquidation that confirmed (now, or later from the in-flight set): counts, the held slice, the snapshot's takeover portfolio */
  private landedLiq(key: string, mode: 0 | 1 | null, liqPflKey: string | null, market: string, slice: TakeoverSlicePlan | null, snap: Snapshot | null, victim?: { raw: bigint; side: number; entryK: bigint; refreshSlot: bigint }): void {
    this.backoff.delete(key);
    if (mode === 1 && victim) this.landedVictim.set(key, { ...victim, market, ms: this.now() });
    if (mode === 1) {
      this.stats.liquidations.mode1++;
      if (liqPflKey) { this.held.set(`${liqPflKey}:${market}`, `taken over at ${new Date(this.now()).toISOString()}`); this.heldAtMs.set(`${liqPflKey}:${market}`, { ms: this.now(), side: slice?.liqAfter.legs.find((l) => l.market === market)?.side ?? SIDE.FLAT }); }
      if (snap && slice && liqPflKey) { const i = snap.liqPfls.findIndex((p) => p.key === liqPflKey); if (i >= 0) { const was = snap.liqPfls[i]; snap.liqPfls[i] = { ...slice.liqAfter, key: was.key, owner: was.owner, dex: was.dex }; } }
    } else if (mode === 0) this.stats.liquidations.mode0++;
  }

  /**
   * One settling round for every signed transaction still in flight (before this tick plans anything): its identical bytes again, one look at the
   * chain. confirmed -> counted as done (late); failed on chain -> the usual failure backoff; provably expired -> released (the leg may be planned
   * again from this tick's snapshot: the old transaction can no longer land); still unknown -> stays, and its keys stay blocked.
   */
  private async settleInflight(): Promise<void> {
    const seen = new Set<InFlight>();
    for (const f of this.inflight.values()) {
      if (seen.has(f)) continue; seen.add(f);
      f.checks++;
      const out = await settleTx(this.o.conn, f.tx).catch((e) => ({ state: "pending" as const, sig: f.tx.sig, why: `settle threw: ${errText(e).slice(0, 120)}` }));
      if (out.state === "pending") {
        if (this.now() - f.sinceMs > INFLIGHT_ALARM_MS) this.sayOnce(`inflight:${f.tx.sig}`, `ALARM IN FLIGHT ${Math.round((this.now() - f.sinceMs) / 1000)}s ${f.plan} | ${f.tx.sig}: ${out.why}; not re-signed`, 60_000);
        continue;
      }
      for (const k of f.keys) this.inflight.delete(k);
      if (out.state === "confirmed") {
        if (f.kind === "liq") { this.landedLiq(f.keys[0], f.mode, f.liqPfl, f.market, f.slice, null, f.victim); this.log(`LIQUIDATED (settled late, after ${f.checks} check(s)) ${f.plan} | ${f.tx.sig}`); }
        else { this.stats.refreshTxs++; this.stats.refreshLegs += f.keys.length; for (const k of f.keys) this.backoff.delete(k); this.log(`REFRESHED (settled late) ${f.plan} | ${f.tx.sig}`); }
      } else if (out.state === "failed") {
        for (const k of f.keys) { if (f.kind === "liq") this.fail(k, out.err.slice(0, 120), f.mode === 1 ? 1_000 : 15_000, f.mode === 1 ? 8_000 : 600_000); else this.fail(k, out.err.slice(0, 120)); }
        if (f.kind === "liq") this.stats.liquidations.failed++; else this.stats.refreshFailed += f.keys.length;
        this.log(`FAILED (on chain, settled late) ${f.plan} | ${f.tx.sig}: ${out.err.slice(0, 200)}`);
      } else this.log(`EXPIRED unlanded ${f.plan} | ${f.tx.sig}: its blockhash provably expired (block height past ${f.tx.lastValid}, signature unknown to the cluster); the ${f.kind === "liq" ? "leg" : "refresh"} may be planned again`);
    }
    this.stats.inFlight = new Set(this.inflight.values()).size;
    this.writeJournal();
  }

  /** before the FIRST send of a signed transaction: it must be in the restart journal, or it is not sent (council r3 F2): a throw here aborts sendIxs with nothing in flight */
  private recordSigned(f: InFlight): void {
    for (const k of f.keys) this.signing.set(k, f);
    if (this.writeJournal()) return;
    for (const k of f.keys) if (this.signing.get(k) === f) this.signing.delete(k);
    throw new JournalWriteError(`NOT SENT: the in-flight journal ${this.o.inflightFile} could not be written (${this.journalError}); ${f.tx.sig} was signed but never sent, so nothing is in flight`);
  }
  private doneSigning(keys: string[]): void { let ch = false; for (const k of keys) ch = this.signing.delete(k) || ch; if (ch) this.writeJournal(); }

  /** the restart journal: every signed transaction whose outcome is unknown (in flight, or inside a running send). Atomic rewrite. Returns false on a failed
   * write (and ALARMs): recordSigned then refuses the send; a failed rewrite after a settle only leaves stale entries, which a restart settles. */
  private writeJournal(): boolean {
    const file = this.o.inflightFile; if (!file) return true;
    const all = [...new Set([...this.inflight.values(), ...this.signing.values()])];
    const body = JSON.stringify({ v: 1, payer: this.o.payer.publicKey.toBase58(), percolator: this.o.percolator.toBase58(),
      entries: all.map((f) => ({ keys: f.keys, kind: f.kind, plan: f.plan, mode: f.mode, liqPfl: f.liqPfl, market: f.market, sinceMs: f.sinceMs, sig: f.tx.sig, raw: f.tx.raw.toString("base64"), blockhash: f.tx.blockhash, lastValid: f.tx.lastValid })) });
    try { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, body, { mode: 0o600 }); fs.renameSync(tmp, file); this.journalError = null; return true; }
    catch (e) { this.journalError = errText(e).slice(0, 160); this.sayOnce("journal", `ALARM could not write the in-flight journal ${file}: ${this.journalError} (nothing new is sent until it can be written)`, 60_000); return false; }
  }

  /** read the restart journal (init): its transactions are settled before anything new is signed for their legs. Entries of another payer / program are ignored. */
  private restoreJournal(): void {
    const file = this.o.inflightFile; if (!file || this.journalRestored || !fs.existsSync(file)) return;
    this.journalRestored = true;
    let j: any;
    try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { this.log(`ALARM the in-flight journal ${file} is unreadable (${errText(e).slice(0, 120)}); starting without it`); return; }
    if (j?.v !== 1 || j.payer !== this.o.payer.publicKey.toBase58() || j.percolator !== this.o.percolator.toBase58() || !Array.isArray(j.entries)) { this.log(`in-flight journal ${file} is for another payer / program; ignored`); return; }
    let n = 0;
    for (const e of j.entries) {
      try {
        const raw = Buffer.from(String(e.raw), "base64"), sig = bs58.encode(Transaction.from(raw).signature!);
        if (sig !== e.sig || !Array.isArray(e.keys) || !e.keys.length) continue;
        const tx: SignedTx = { sig, raw, blockhash: String(e.blockhash), lastValid: Number(e.lastValid), signedAtMs: Number(e.sinceMs), sends: 1, sendErrors: 1, lastSendError: "restored from the restart journal", stopResend: false };
        const f: InFlight = { tx, keys: e.keys.map(String), kind: e.kind === "ref" ? "ref" : "liq", plan: String(e.plan), mode: e.mode === 0 || e.mode === 1 ? e.mode : null, liqPfl: e.liqPfl ?? null, market: String(e.market), sinceMs: Number(e.sinceMs), slice: null, checks: 0 };
        for (const k of f.keys) this.inflight.set(k, f);
        n++;
      } catch { /* a damaged entry is skipped */ }
    }
    this.stats.inFlight = new Set(this.inflight.values()).size;
    if (n) this.log(`restored ${n} unsettled transaction(s) from the in-flight journal ${file}: they are settled before their legs are planned again`);
  }

  private async doRefreshes(list: PlannedRefresh[], snap: Snapshot): Promise<void> {
    const { conn, payer, percolator: P, dex, live } = this.o, cu = this.o.cuLimit ?? 400_000, batchN = this.o.refreshBatch ?? 4;
    // a simulation that THROWS (an error nothing classifies) is that batch's failure, never the tick's (r2 note 7): the same handling as a simulation error
    const simulate = (ixs: TransactionInstruction[]) => simulateIxs(conn, payer, ixs, cu + this.bump(), { retries: SIM_RETRIES })
      .catch((e): Awaited<ReturnType<typeof simulateIxs>> => ({ err: `simulation threw: ${errLabel(e)}`, logs: [], ...(isTransientInfraError(e) ? { transient: true } : {}) }));
    const byMkt = new Map<string, PlannedRefresh[]>();
    for (const r of list) { if (this.blocked(`ref:${r.eval.portfolio}:${r.eval.legIndex}`)) continue; (byMkt.get(r.eval.market) ?? byMkt.set(r.eval.market, []).get(r.eval.market)!).push(r); }
    for (const [mk, rs] of byMkt) {
      for (let i = 0; i < rs.length; i += batchN) {
        let batch = rs.slice(i, i + batchN);
        const build = (b: PlannedRefresh[]) => b.map((r) => refreshLeg(P, { dex, market: new PublicKey(mk), portfolio: new PublicKey(r.eval.portfolio) }));
        const desc = (b: PlannedRefresh[]) => `${this.sym(mk)} ${b.map((r) => `${short(r.eval.portfolio)} ${sideName(r.eval.side)} loss $${U(r.loss)} [${r.trigger}] last refreshed ${snap.slot - r.eval.lastRefreshSlot} slots ago`).join("; ")}`;
        let sim = await simulate(build(batch));
        if (sim.err && batch.length > 1) {
          const good: PlannedRefresh[] = [];
          for (const r of batch) {
            const s1 = await simulate(build([r]));
            if (s1.err) { if (s1.transient) this.failTransient(`ref:${r.eval.portfolio}:${r.eval.legIndex}`, s1.err.slice(0, 120)); else { this.fail(`ref:${r.eval.portfolio}:${r.eval.legIndex}`, s1.err.slice(0, 120)); this.stats.refreshFailed++; } this.log(`FAILED (simulation) REFRESH ${desc([r])}: ${s1.err.slice(0, 160)}`); } else good.push(r);
          }
          batch = good; if (!batch.length) continue;
          sim = await simulate(build(batch));
        }
        if (sim.err) { for (const r of batch) { if (sim.transient) this.failTransient(`ref:${r.eval.portfolio}:${r.eval.legIndex}`, sim.err.slice(0, 120)); else this.fail(`ref:${r.eval.portfolio}:${r.eval.legIndex}`, sim.err.slice(0, 120)); } if (!sim.transient) this.stats.refreshFailed += batch.length; this.log(`FAILED (simulation) REFRESH ${desc(batch)}: ${sim.err.slice(0, 200)}`); continue; }
        if (!live) { this.log(`DRY would REFRESH ${desc(batch)} (simulation OK)`); continue; }
        if (this.tickInFlight) { this.sayOnce("refresh-deferred", `DEFERRED refreshes: a send of this tick could not be confirmed (outcome unknown, held in flight); the remaining refresh batches wait for the next tick`, 60_000); return; }
        try {
          const rkeys = batch.map((b) => `ref:${b.eval.portfolio}:${b.eval.legIndex}`);
          const sig = await sendIxs(conn, payer, build(batch), cu + this.bump(), [], { ...this.sendOpts(), onSigned: (tx) => this.recordSigned({ tx, keys: rkeys, kind: "ref", plan: `REFRESH ${desc(batch)}`, mode: null, liqPfl: null, market: mk, sinceMs: this.now(), slice: null, checks: 0 }) });
          this.doneSigning(rkeys);
          this.stats.refreshTxs++; this.stats.refreshLegs += batch.length;
          for (const b of batch) this.backoff.delete(`ref:${b.eval.portfolio}:${b.eval.legIndex}`);
          this.log(`REFRESHED ${desc(batch)} | ${sig}`);
        } catch (err) {
          if (isTxInFlight(err)) {
            const f: InFlight = { tx: err.tx, keys: batch.map((b) => `ref:${b.eval.portfolio}:${b.eval.legIndex}`), kind: "ref", plan: `REFRESH ${desc(batch)}`, mode: null, liqPfl: null, market: mk, sinceMs: this.now(), slice: null, checks: 0 };
            for (const k of f.keys) this.inflight.set(k, f);
            this.doneSigning(f.keys); this.tickInFlight = true;
            this.stats.inFlight = new Set(this.inflight.values()).size;
            this.log(`IN FLIGHT REFRESH ${desc(batch)} | ${err.tx.sig}: ${errText(err).slice(0, 200)}`);
            continue;
          }
          this.doneSigning(batch.map((b) => `ref:${b.eval.portfolio}:${b.eval.legIndex}`));
          if (err instanceof JournalWriteError) { for (const b of batch) this.failTransient(`ref:${b.eval.portfolio}:${b.eval.legIndex}`, "journal not writable"); this.log(`NOT SENT REFRESH ${desc(batch)}: ${err.message.slice(0, 300)}`); return; }
          const transient = isTransientInfraError(err);
          for (const b of batch) { if (transient) this.failTransient(`ref:${b.eval.portfolio}:${b.eval.legIndex}`, errLabel(err)); else this.fail(`ref:${b.eval.portfolio}:${b.eval.legIndex}`, errLabel(err)); }
          if (!transient) this.stats.refreshFailed += batch.length;
          this.log(`FAILED REFRESH ${desc(batch)}: ${errText(err).slice(0, 300)}`);
        }
      }
    }
  }

  /** Oracle freshness per manifest market: ALARM while ACTIVE and older than maxStaleness (Liquidate is impossible; anyone may wind it down). */
  private checkStale(snap: Snapshot): void {
    let n = 0;
    for (const t of snap.targets) {
      const m = snap.markets.get(t.key.toBase58())!;
      const age = snap.slot > m.lastOracleSlot ? snap.slot - m.lastOracleSlot : 0n;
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

  /** One pass: snapshot -> evaluate -> liquidate -> refresh. Throws on RPC trouble (the caller counts and retries). */
  async tick(): Promise<void> {
    if (!this.vault) await this.init();
    this.tickInFlight = false;
    if (this.inflight.size) await this.settleInflight();
    const snap = await this.snapshot();
    const curSlot = snap.slot + 1n;
    this.checkStale(snap);
    const evals: LegEval[] = [];
    const snapTargets = new Set(snap.targets.map((t) => t.key.toBase58())); // the set the snapshot was read for (setTargets may have changed this.targetSet since)
    for (const p of snap.pfls) evals.push(...evaluatePortfolio(p, snap.markets, curSlot, snapTargets));
    const plan = planTick(evals, snap.markets, this.policy);
    this.stats.portfolios = snap.pfls.length; this.stats.legs = plan.legs; this.stats.atRisk = plan.atRisk; this.stats.unserved = 0;
    // held = what the chain shows in the takeover portfolios, every tick (a restarted keeper used to forget its slices and stack a second one into the same portfolio and market, and
    // it could not tell a portfolio's side); a slice that landed in this process stays held for HELD_GRACE_MS, a lagging read may not show it yet
    const onChain = new Map<string, string>(), shown = new Set<string>();
    for (const p of snap.liqPfls) for (const l of p.legs) if (l.side !== SIDE.FLAT && l.rawBasis > 0n) { const k = `${p.key}:${l.market}`; shown.add(k); onChain.set(k, this.held.get(k) ?? `${sideName(l.side)} ${l.rawBasis}, read from the chain`); }
    // a read that has shown our slice has caught up: if a later read no longer shows it (someone else closed the leg), the overlay is over, not kept for the rest of its 60 s
    for (const [k, v] of [...this.heldAtMs]) { if (shown.has(k)) v.seen = true; else if (v.seen) this.heldAtMs.delete(k); }
    for (const [k, why] of this.held) if (!onChain.has(k) && this.now() - (this.heldAtMs.get(k)?.ms ?? 0) < HELD_GRACE_MS) onChain.set(k, why);
    this.held.clear(); for (const [k, why] of onChain) this.held.set(k, why);
    for (const k of [...this.heldAtMs.keys()]) if (!this.held.has(k)) this.heldAtMs.delete(k);
    // a read that shows the victim's slot empty or holding something else has caught up with our slice: the guard is over (a leg opened later in that slot is a new leg)
    for (const [k, v] of this.landedVictim) {
      const [, pk, slot] = k.split(":"), leg = snap.pfls.find((p) => p.key === pk)?.legs.find((l) => String(l.index) === slot);
      if (this.now() - v.ms >= HELD_GRACE_MS || !leg || leg.market !== v.market || leg.side !== v.side || leg.rawBasis !== v.raw || leg.entryK !== v.entryK || leg.lastRefreshSlot !== v.refreshSlot) this.landedVictim.delete(k);
    }
    // a tagged portfolio that holds a leg of the other side serves that market's other side never (the program refuses it): say so
    this.roleAlarms.clear();
    for (const p of snap.liqPfls) { const role = this.o.takeoverSides?.get(p.key); if (!role) continue; for (const l of p.legs) if (l.side !== SIDE.FLAT && l.rawBasis > 0n && sideName(l.side) !== role) { const why = `${short(p.key)} is a ${role} takeover portfolio but holds a ${sideName(l.side)} leg on ${this.sym(l.market)}`; this.roleAlarms.set(p.key, why); this.sayOnce(`role:${p.key}`, `ALARM ${why}: that market cannot take a ${role} there until it is closed`, 600_000); } }
    this.stats.held = this.held.size;
    for (const s of plan.skipped) this.sayOnce(`skip:${s.eval.portfolio}:${s.eval.legIndex}`, `SKIP [${s.decision.reason}] ${this.sym(s.eval.market)} ${sideName(s.eval.side)} ${s.eval.rawBasis} of ${s.eval.portfolio}: ${s.decision.detail}`, 600_000, s.decision.reason);
    // planTick takes at most maxLiquidationsPerTick legs, one per victim, the largest deficit first. A leg that nothing is signed for (no takeover portfolio can serve it, or it is backing off) must
    // not use up a slot or hide a servable leg of the same victim or of another one: it is set aside and the tick is planned again without it, until nothing more is set aside
    const idle = new Set<string>(), used = new Set<string>(), key = (x: PlannedLiquidation) => `${x.eval.portfolio}:${x.eval.legIndex}`;
    let todo = plan.liquidations.slice(), cap = Math.max(0, this.policy.maxLiquidationsPerTick);
    for (let round = 0; todo.length && round <= evals.length; round++) {
      let setAside = 0;
      for (const x of todo) {
        const r = await this.doLiquidation(x, snap);
        if (r === "idle") { idle.add(key(x)); setAside++; }
        else if (r === "waiting") { idle.add(key(x)); used.add(x.eval.portfolio); setAside++; } // an unknown send: no slot, and the victim's state is not known, so its other legs wait too
        else { used.add(x.eval.portfolio); cap--; }
      }
      if (!setAside || cap <= 0) break;
      const rest = evals.filter((e) => !idle.has(`${e.portfolio}:${e.legIndex}`) && !used.has(e.portfolio));
      todo = planTick(rest, snap.markets, { ...this.policy, maxLiquidationsPerTick: cap }).liquidations;
    }
    // a victim that was liquidated in a later round is left alone by the refresher too (its state just changed)
    const refreshes = plan.refreshes.filter((r) => !used.has(r.eval.portfolio));
    if (refreshes.length) await this.doRefreshes(refreshes, snap);
    this.stats.lastSlot = snap.slot.toString();
    this.stats.lastOkMs = this.now();
  }

  /** tick() that never throws: counts the failure, keeps the loop alive. Returns true when the tick succeeded. */
  /** start of the tick that is running now (null between ticks), see RelayKeeper.tickStartMs */
  tickStartMs: number | null = null;
  async safeTick(): Promise<boolean> {
    this.tickStartMs = this.now();
    try { await this.tick(); this.stats.ticks++; this.stats.consecutiveErrors = 0; return true; }
    catch (e) {
      this.stats.ticks++; this.stats.tickErrors++; this.stats.consecutiveErrors++;
      this.log(`WARNING liquidation tick failed (${this.stats.consecutiveErrors} in a row): ${errText(e).slice(0, 240)}`);
      return false;
    } finally { this.tickStartMs = null; }
  }

  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    while (!signal.aborted) {
      const t0 = this.now();
      await this.safeTick();
      try { onTick?.(); } catch { /* observers never stop the loop */ }
      const wait = Math.max(250, (this.o.pollMs ?? 2_000) - (this.now() - t0));
      await new Promise<void>((res) => { const t = setTimeout(done, wait); function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); } signal.addEventListener("abort", done, { once: true }); });
    }
  }

  /** 0 ok / 1 degraded (unserved at-risk leg, backed-off failures, stale/non-active market, held slice, low SOL) / 2 ticks failing (RPC) / 3 never succeeded */
  health(pollMs: number): { code: LeanHealthCode; reasons: string[] } {
    const reasons: string[] = [];
    const s = this.stats, t = this.now();
    if (s.lastOkMs === null) return { code: s.consecutiveErrors >= 3 ? 2 : 3, reasons: ["no successful tick yet"] };
    const lim = Math.max(60_000, 10 * pollMs), sinceOk = Math.round((t - s.lastOkMs) / 1000);
    if (s.consecutiveErrors >= 3) return { code: 2, reasons: [`ticks failing (${s.consecutiveErrors} in a row), last ok ${sinceOk}s ago`] };
    if (t - s.lastOkMs > lim) {
      // no error, no completed tick: a tick that is still running (paced RPC, a refresh batch) and younger than 3x the limit is slow, not down
      if (this.tickStartMs !== null && t - this.tickStartMs <= 3 * lim) return { code: 1, reasons: [`crank tick slow: running ${Math.round((t - this.tickStartMs) / 1000)}s, last completed ${sinceOk}s ago`] };
      return { code: 2, reasons: [`crank: no tick completed for ${sinceOk}s (${s.consecutiveErrors} errors in a row)`] };
    }
    if (s.unserved > 0) reasons.push(`${s.unserved} at-risk leg(s) unserved`);
    const blocked = [...this.backoff.values()].filter((b) => b.untilMs > t).length;
    if (blocked > 0) reasons.push(`${blocked} action(s) backing off`);
    for (const [sym, why] of this.staleAlarms) reasons.push(`${sym}: ${why.slice(0, 80)}`);
    const fls = [...new Set(this.inflight.values())], old = fls.filter((f) => t - f.sinceMs > INFLIGHT_ALARM_MS);
    if (this.journalError) reasons.push(`in-flight journal not written: ${this.journalError.slice(0, 80)}`);
    if (old.length) reasons.push(`${old.length} signed tx(s) in flight > ${INFLIGHT_ALARM_MS / 1000}s, outcome unknown (not re-signed)`);
    for (const why of this.roleAlarms.values()) reasons.push(why);
    if (s.held > 0) reasons.push(`HOLDING ${s.held} taken-over slice(s) (no unload in this keeper)`);
    return { code: reasons.length ? 1 : 0, reasons };
  }
}
