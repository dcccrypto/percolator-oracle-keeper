/**
 * cross-cluster/commit-crank.ts   (J12, flags KEEPER_COMMIT_ON_PUSH / KEEPER_CLOCK_KEEPER, both default OFF)
 *
 * WHY. A PushAuthMark only writes the wrapper's `mark_ewma_e6`. The engine takes it as `raw_oracle_target_price` (and
 * moves `slot_last`, P_last, funding) only inside a PermissionlessCrank. On devnet 8-9 Dec the keeper ran with
 * CRANK_ENABLED=false (the cranker could only crank through a vault-LP portfolio, five of six markets had none, and
 * looking for one cost a getProgramAccounts per market per cycle), so every push landed and none was committed: the
 * engine clock fell ~475k slots behind and the committed price sat 2-6% off the pushed one.
 *
 * TWO PIECES, both on the keeper's OWN flat "accrue anchor" portfolio of each market (KEEPER_V22_ACCRUE_ANCHORS, the
 * same anchors the v2.2 sweep already uses: keeper-owned, no legs, no matcher; an observation crank on it accrues the
 * market and settles nobody, so it is never a lone LP crank):
 *
 *  1. COMMIT ON PUSH. pushAuthMarkBatch appends one observation crank per pushed market AFTER all the pushes of the
 *     same transaction. The push and its commit land in the same slot (commit lag 0). A crank the program refuses in
 *     preflight never costs the push: the pusher drops that crank, puts the market on a cooldown here and re-sends the
 *     pushes alone (see auth-mark-pusher.ts pushChunk).
 *  2. CLOCK KEEPER. A small supervised loop (one getMultipleAccounts per tick) that sends bounded catch-up cranks
 *     (several observation cranks in one tx, each advances the clock by at most `max_accrual_dt_slots`) to any market
 *     whose engine clock trails the chain by more than a threshold, or whose pushed mark is still uncommitted. It
 *     covers the cases the commit-on-push path does not: a backlog (one crank moves a 110-slot market 110 slots), a
 *     market whose push is withheld (held mark / exhausted backing), and a cooldown. It also reports lag on /health,
 *     raises alerts, and tells the v2.2 layer when a committed price moved so liquidations do not wait for the 30 s
 *     crank cycle.
 *
 * Self-healing: every RPC call is wrapped; a failing tick backs off exponentially (2 s .. 60 s, 401/429 included) and
 * the loop never exits; a market whose catch-up simulation is refused backs off on its own (5 s .. 5 min).
 */
import { ComputeBudgetProgram, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import type { Connection, Keypair, TransactionInstruction } from "@solana/web3.js";
import * as sdk from "@percolatorct/sdk";
import { assetSlotsOff, detectLayout, engineSlotBase } from "./market-layout.ts";
import { buildObservationCrankIx, CATCHUP_CRANK_CU, decodeMarketRefreshState, MAX_CATCHUP_CRANKS, MAX_TX_CU } from "./positioned-refresh.ts";
import { parseAccrueAnchors } from "./v22/positioned.ts";
import { terminalKindOf } from "./v22/band.ts";
import { addKeeperPriorityFee } from "./priority-fee.ts";
import type { Alert } from "./alerting.ts";

// ── Config ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface CommitCrankConfig {
  /** KEEPER_COMMIT_ON_PUSH: append the commit crank to every push. */
  commitOnPush: boolean;
  /** KEEPER_CLOCK_KEEPER: run the catch-up / lag loop. */
  clockKeeper: boolean;
  /** market -> the keeper's flat anchor (KEEPER_V22_ACCRUE_ANCHORS "market:anchor,..."). */
  anchors: Map<string, PublicKey>;
  /** Tick of the clock keeper (KEEPER_CLOCK_KEEPER_MS, default 2000). */
  tickMs: number;
  /** Catch up a market whose clock trails by more than this many slots (KEEPER_CLOCK_CATCHUP_SLOTS, default 60). */
  catchupSlots: bigint;
  /** Alert when a pushed mark stays uncommitted this many slots (KEEPER_COMMIT_LAG_ALERT_SLOTS, default 25 ~ 10 s). */
  commitLagAlertSlots: bigint;
  /** Alert when the engine clock trails by this many slots (KEEPER_CLOCK_LAG_ALERT_SLOTS, default 150). */
  clockLagAlertSlots: bigint;
  /** Cooldown of a market's commit crank after the program refused it (ms). */
  commitCooldownMs: number;
  dryRun: boolean;
}

function num(env: NodeJS.ProcessEnv, k: string, d: number): number {
  const v = Number(env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
}
function on(env: NodeJS.ProcessEnv, k: string): boolean {
  return /^(on|true|1|yes)$/i.test((env[k] ?? "").trim());
}

export function commitCrankConfigFromEnv(env: NodeJS.ProcessEnv, dryRun: boolean): CommitCrankConfig {
  return {
    commitOnPush: on(env, "KEEPER_COMMIT_ON_PUSH"),
    clockKeeper: on(env, "KEEPER_CLOCK_KEEPER"),
    anchors: parseAccrueAnchors(env.KEEPER_V22_ACCRUE_ANCHORS),
    tickMs: num(env, "KEEPER_CLOCK_KEEPER_MS", 2_000),
    catchupSlots: BigInt(Math.floor(num(env, "KEEPER_CLOCK_CATCHUP_SLOTS", 60))),
    commitLagAlertSlots: BigInt(Math.floor(num(env, "KEEPER_COMMIT_LAG_ALERT_SLOTS", 25))),
    clockLagAlertSlots: BigInt(Math.floor(num(env, "KEEPER_CLOCK_LAG_ALERT_SLOTS", 150))),
    commitCooldownMs: num(env, "KEEPER_COMMIT_COOLDOWN_MS", 5 * 60_000),
    dryRun,
  };
}

// ── Commit-on-push registry (module state read by the pusher) ─────────────────────────────────────────────────────

let active: CommitCrankConfig | null = null;
const cooldownUntil = new Map<string, number>();
const refusalStrikes = new Map<string, number>();
const commitStats = { appended: 0, refused: 0, cooledDown: 0, nonProgress: 0, sameSlotRetried: 0, sameSlotRetryOk: 0, inFlightSameMark: 0, landedReverts: 0, landedNonProgress: 0, landedSameSlot: 0, unvalidatedCommits: 0 };
/** market -> when its last LANDED Custom(14) (same-slot race) was seen. */
const lastLandedSameSlot = new Map<string, number>();
/** Engine InvalidConfig: on a commit crank, a second target change in the same slot (see noteSameSlotRetry). */
export const COMMIT_CRANK_SAME_SLOT = 14;
/** market -> the mark of our last push that carried (or was meant to carry) a commit, and when it was sent. */
const lastSentCommitMark = new Map<string, { mark: bigint; atMs: number }>();
/** Wakes the clock keeper early (registered by ClockKeeper.run); null when no clock keeper runs. */
let clockKeeperWake: ((delayMs: number) => void) | null = null;

/** Install (or clear, with null) the commit-on-push config. Called once at boot. */
export function setCommitCrankConfig(cfg: CommitCrankConfig | null): void {
  active = cfg;
  cooldownUntil.clear();
}

/** Tests. */
export function resetCommitCrankState(): void {
  active = null;
  cooldownUntil.clear();
  refusalStrikes.clear();
  commitStats.appended = 0;
  commitStats.refused = 0;
  commitStats.cooledDown = 0;
  commitStats.nonProgress = 0;
  commitStats.sameSlotRetried = 0;
  commitStats.sameSlotRetryOk = 0;
  commitStats.inFlightSameMark = 0;
  commitStats.landedReverts = 0;
  commitStats.landedNonProgress = 0;
  commitStats.landedSameSlot = 0;
  commitStats.unvalidatedCommits = 0;
  lastLandedSameSlot.clear();
  lastSentCommitMark.clear();
  clockKeeperWake = null;
}

/**
 * A commit-carrying push went out although its preflight could not run (RPC down / BlockhashNotFound). It is its own tx, so a
 * crank that reverts on chain costs only this market's push (live 10 Dec 20:11-20:41: stripping the crank instead left the pushed
 * mark uncommitted for up to 93 slots).
 */
export function noteUnvalidatedCommitSent(): void {
  commitStats.unvalidatedCommits++;
}

/** Tests / health. */
export function commitCrankStats(): Readonly<typeof commitStats> {
  return { ...commitStats };
}

/**
 * ROUND 3 ROOT CAUSE (devnet 9 Dec, reproduced by simulation on the live markets): the engine commits only ONE target change
 * per market per slot. A second push + crank of a different mark in the slot where this market's previous commit landed is
 * refused with Custom(14) (sims: pc / cpc / ppc pass; pcpc / cpcpc / ppcpc fail 14 at the second commit). The keeper's
 * preflight simulates on the RPC's `confirmed` bank, which ~1.5 s after the previous push is often exactly the slot that push
 * landed in, so the preflight refused a crank that would have landed clean a few slots later. The pusher therefore re-simulates
 * a refused commit once on a LATER slot (`minContextSlot` = refused slot + 1) before giving the crank up.
 */
export function noteSameSlotRetry(ok: boolean): void {
  commitStats.sameSlotRetried++;
  if (ok) commitStats.sameSlotRetryOk++;
}

/** A commit-carrying push of `mark` for `market` was sent now. */
export function noteCommitMarkSent(marketAddress: string, mark: bigint, nowMs: number = Date.now()): void {
  lastSentCommitMark.set(marketAddress, { mark, atMs: nowMs });
}

/**
 * True when our own push of the SAME mark for this market was sent less than `withinMs` ago and may still be in flight: its
 * commit (or the clock keeper) commits that mark, so a second crank could only answer Custom(22) and revert this push.
 * The chain read alone (committedTarget) cannot see an in-flight push (round-2 finding, auth-mark-pusher same-mark skip).
 */
export function sameMarkInFlight(marketAddress: string, mark: bigint, nowMs: number = Date.now(), withinMs: number = 4_000): boolean {
  const l = lastSentCommitMark.get(marketAddress);
  const hit = l !== undefined && l.mark === mark && nowMs - l.atMs < withinMs;
  if (hit) commitStats.inFlightSameMark++;
  return hit;
}

/**
 * A push tx of ours LANDED and reverted at a COMMIT-crank index (not at a push). Each commit-carrying push goes in its own tx
 * (round 3), so only this market's push was lost; the next cycle re-pushes it. Custom(22) is a benign duplicate commit; any
 * other code cools the market's commit crank down like a preflight refusal. Never a push quarantine strike.
 */
export function noteCommitCrankLandedRevert(marketAddress: string, err: unknown, nowMs: number = Date.now()): void {
  if (instructionErrorCode(err) === COMMIT_CRANK_NON_PROGRESS) {
    commitStats.landedNonProgress++;
    return;
  }
  commitStats.landedReverts++;
  // A LANDED Custom(14) is a same-slot race (another commit of this market landed in the same slot first): the next push retries
  // normally. Only a repeat within 30 s cools the market's commit down (a persistent cause must not keep costing pushes).
  if (instructionErrorCode(err) === COMMIT_CRANK_SAME_SLOT) {
    const prev = lastLandedSameSlot.get(marketAddress);
    lastLandedSameSlot.set(marketAddress, nowMs);
    if (prev === undefined || nowMs - prev > 30_000) {
      commitStats.landedSameSlot++;
      return;
    }
  }
  noteCommitCrankRefused(marketAddress, err, nowMs, null, "landed");
}

/** Tests: observe wake requests. */
export function setClockKeeperWakeForTests(f: ((delayMs: number) => void) | null): void {
  clockKeeperWake = f;
}

/** Ask the clock keeper to run a tick in `delayMs` (a push went out without its commit crank). No-op without a clock keeper. */
export function requestClockKeeperTick(delayMs: number): void {
  try {
    clockKeeperWake?.(delayMs);
  } catch {
    // never affects the push path
  }
}

/**
 * The portfolio to commit `marketAddress`'s push with, or null (flag off, no anchor, multi-asset push, cooldown).
 * Asset 0 only: the observation hint this crank carries names asset 0 (every registry market today is single-asset).
 */
export function commitPortfolioFor(marketAddress: string, assetIndex: number, nowMs: number = Date.now()): PublicKey | null {
  if (!active || !active.commitOnPush || assetIndex !== 0) return null;
  const a = active.anchors.get(marketAddress);
  if (!a) return null;
  const until = cooldownUntil.get(marketAddress);
  if (until !== undefined) {
    if (until > nowMs) {
      commitStats.cooledDown++;
      return null;
    }
    cooldownUntil.delete(marketAddress);
  }
  return a;
}

/**
 * The program refused this market's commit crank in preflight: push without it until the cooldown ends. The cooldown is short
 * and grows per market on repeats (15 s, 30 s, ... up to KEEPER_COMMIT_COOLDOWN_MS, default 300 s) and resets after a clean
 * commit: a rare refusal (devnet 9 Dec: Custom(14) about 1 in 500 pushes) costs one heartbeat, not five minutes. The refusal
 * line carries the simulation's last logs so the cause can be read.
 */
export function noteCommitCrankRefused(
  marketAddress: string,
  err: unknown,
  nowMs: number = Date.now(),
  logs?: ReadonlyArray<string> | null,
  where: "preflight" | "landed" = "preflight",
): void {
  commitStats.refused++;
  const cap = active?.commitCooldownMs ?? 5 * 60_000;
  const strikes = (refusalStrikes.get(marketAddress) ?? 0) + 1;
  refusalStrikes.set(marketAddress, strikes);
  const ms = Math.min(cap, 15_000 * 2 ** Math.min(strikes - 1, 10));
  cooldownUntil.set(marketAddress, nowMs + ms);
  const tail = (logs ?? []).filter((l) => !/invoke|success|consumed/.test(l)).slice(-4).join(" | ").slice(0, 300);
  console.warn(
    `[commit-crank] ${marketAddress.slice(0, 8)}… commit crank refused ${where === "landed" ? "on chain (landed revert, this market's push only)" : "in preflight"} (${JSON.stringify(err).slice(0, 100)}) — ` +
      `pushing without it for ${Math.round(ms / 1000)} s (strike ${strikes}); the clock keeper keeps committing meanwhile${tail ? ` | logs: ${tail}` : ""}`,
  );
}

/** True while this market's commit crank is cooled down (its pushes go without a crank; the clock keeper commits them). */
export function commitCooledDown(marketAddress: string, nowMs: number = Date.now()): boolean {
  if (!active || !active.commitOnPush || !active.anchors.has(marketAddress)) return false;
  return (cooldownUntil.get(marketAddress) ?? 0) > nowMs;
}

/** A commit crank went out clean for this market: its refusal ladder resets. */
export function noteCommitCrankOk(marketAddress: string): void {
  refusalStrikes.delete(marketAddress);
}

/** Engine non-progress (Custom 22): the market is already accrued to this slot with this mark, so there is nothing to commit. */
export const COMMIT_CRANK_NON_PROGRESS = 22;

/** The custom program code of an InstructionError, or null. */
export function instructionErrorCode(simErr: unknown): number | null {
  if (typeof simErr !== "object" || simErr === null) return null;
  const ie = (simErr as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ie) || ie.length !== 2) return null;
  const d = ie[1] as { Custom?: unknown } | null;
  return d && typeof d === "object" && typeof d.Custom === "number" ? d.Custom : null;
}

/**
 * The commit crank answered Custom(22) in preflight: the market is already current (the clock keeper or another tx cranked
 * it this slot and the mark did not change). Benign: the push goes without the crank THIS tx only, no cooldown.
 */
export function noteCommitCrankNonProgress(): void {
  commitStats.nonProgress++;
}

export function noteCommitCranksAppended(n: number): void {
  commitStats.appended += n;
}

/** CU reserved per commit crank in a push tx (a flat-anchor observation crank measured ~20k CU on devnet 30081c90). */
export const COMMIT_CRANK_CU = 60_000;

/** The commit crank instruction (observation crank, asset 0, AUTH_MARK: no oracle accounts). */
export function buildCommitCrankIx(keeper: PublicKey, market: PublicKey, anchor: PublicKey): TransactionInstruction {
  return buildObservationCrankIx(keeper, market, anchor);
}

/**
 * Index of the push whose COMMIT crank failed, given a simulate error and how the tx was laid out
 * ([ComputeBudget, push_0..push_{n-1}, crank_0..crank_{m-1}, (priority fee)]). null when the failing instruction is
 * not a commit crank.
 */
export function failingCommitCrank(simErr: unknown, pushes: number, crankMarkets: ReadonlyArray<string>): string | null {
  if (typeof simErr !== "object" || simErr === null) return null;
  const ie = (simErr as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ie) || typeof ie[0] !== "number") return null;
  const k = ie[0] - 1 - pushes;
  return k >= 0 && k < crankMarkets.length ? crankMarkets[k] : null;
}

// ── Market decode (pure) ──────────────────────────────────────────────────────────────────────────────────────────

export interface CommitView {
  /** Engine clock of asset 0. */
  slotLast: bigint;
  maxAccrualDtSlots: bigint;
  lifecycle: number;
  /** Committed target (`raw_oracle_target_price`) and the engine's walked price P_last. */
  target: bigint;
  effective: bigint;
  /** Last pushed mark and the slot it was pushed at (wrapper oracle profile). */
  mark: bigint;
  markSlot: bigint;
  terminal: "resolved" | "closed" | "recovery" | null;
  /**
   * Slots where one observe-crank segment ends early at a funding mark activating strictly inside it (pending mark
   * and the EWMA slot a later push re-arms; percolator-prog#852). Absent / empty: none known.
   */
  crankStops?: readonly bigint[];
}

/** Profile fields the stop decode reads (sdk parseAssetOracleProfileV17). */
interface ProfileStopFields {
  oracleMode: number;
  markEwmaLastSlot: bigint;
  fundingMarkPendingE6: bigint;
  fundingMarkPendingSlot: bigint;
}

/**
 * The crank stops of asset 0 (see {@link CommitView.crankStops}). Only boundaries the program is certain to stop at:
 * price-managed oracle mode (hybrid 1 / EWMA 2 / auth mark 3), `max_abs_funding_e9_per_slot` != 0 (read through the sdk
 * v2.2 decoder, which throws on another layout: then none), a mark pending past `slotLast`. One stop too few only costs
 * the next tick; one too many sends a crank with nothing to accrue, refused 22.
 */
export function crankStopsOf(d: Uint8Array, prof: ProfileStopFields, slotLast: bigint): bigint[] {
  if (![1, 2, 3].includes(prof.oracleMode) || prof.fundingMarkPendingE6 === 0n || prof.fundingMarkPendingSlot <= slotLast) return [];
  let maxAbs = 0n;
  try {
    maxAbs = (sdk as unknown as { decodeMarketFundingV22: (d: Uint8Array) => { maxAbsFundingE9PerSlot: bigint } }).decodeMarketFundingV22(d).maxAbsFundingE9PerSlot;
  } catch {
    return [];
  }
  if (maxAbs === 0n) return [];
  const p = prof.fundingMarkPendingSlot;
  return prof.markEwmaLastSlot > p ? [p, prof.markEwmaLastSlot] : [p];
}

/**
 * Observe-crank calls from `slotLast` to `now`: one per `dt` window, and a call ends early at the first stop strictly
 * inside its segment, so the count can exceed ceil(lag / dt) by up to 2 (prog tests/fundfix_crank_pending_mark.rs
 * fundfix_1..7: 2,2,2,2,1,-,3 calls). Exact, never padded: a crank at `slot_last == now` is refused 22 (fundfix_6).
 */
export function observeCrankCalls(slotLast: bigint, now: bigint, dt: bigint, stops: readonly bigint[]): number {
  let slot = slotLast;
  let calls = 0;
  let i = 0;
  while (slot < now && dt > 0n) {
    while (i < stops.length && stops[i]! <= slot) i++;
    const cap = slot + dt;
    const end = cap < now ? cap : now;
    const stop = stops[i];
    slot = stop !== undefined && stop > slot && stop < end ? stop : end;
    calls++;
  }
  return calls;
}

function u64(d: Uint8Array, off: number): bigint {
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(off, true);
}

/** Decode what the clock keeper needs from a market account. null = a layout this keeper does not decode. */
export function decodeCommitView(d: Uint8Array): CommitView | null {
  const det = detectLayout(d);
  if (!det.known) return null;
  const L = det.layout;
  try {
    const r = decodeMarketRefreshState(d);
    const e = engineSlotBase(L, 0);
    const prof = (sdk as unknown as { parseAssetOracleProfileV17: (d: Uint8Array, off: number) => { markEwmaE6: bigint; markEwmaLastSlot: bigint } & Partial<ProfileStopFields> }).parseAssetOracleProfileV17(d, assetSlotsOff(L));
    return {
      slotLast: r.slotLast,
      maxAccrualDtSlots: r.maxAccrualDtSlots,
      lifecycle: r.lifecycle,
      target: u64(d, e + L.asset.rawOracleTargetPrice),
      effective: u64(d, e + L.asset.effectivePrice),
      mark: prof.markEwmaE6,
      markSlot: prof.markEwmaLastSlot,
      terminal: terminalKindOf(d),
      crankStops: crankStopsOf(
        d,
        { oracleMode: prof.oracleMode ?? 0, markEwmaLastSlot: prof.markEwmaLastSlot, fundingMarkPendingE6: prof.fundingMarkPendingE6 ?? 0n, fundingMarkPendingSlot: prof.fundingMarkPendingSlot ?? 0n },
        r.slotLast,
      ),
    };
  } catch {
    return null;
  }
}

/** Slots the pushed mark has waited uncommitted at `readSlot` (0 when the committed target equals the mark). */
export function pendingCommitSlots(v: CommitView, readSlot: bigint): bigint {
  if (v.mark === 0n || v.target === v.mark) return 0n;
  return readSlot > v.markSlot ? readSlot - v.markSlot : 0n;
}

export function clockLagSlots(v: CommitView, readSlot: bigint): bigint {
  return readSlot > v.slotLast ? readSlot - v.slotLast : 0n;
}

/**
 * Catch-up cranks to send now: enough to bring the clock within one window (each crank moves it at most
 * max_accrual_dt_slots and stops at a pending funding mark inside its segment: observeCrankCalls), at least 1 when
 * the mark is uncommitted, capped by what one tx carries. The loop is the 2 s tick: it re-reads and re-plans, so a
 * count one short (a mark that became pending after the read) is made up on the next tick.
 */
export function catchupCranksFor(v: CommitView, readSlot: bigint, catchupSlots: bigint, cap: number): number {
  const lag = clockLagSlots(v, readSlot);
  const pending = pendingCommitSlots(v, readSlot) > 0n;
  if (lag <= catchupSlots && !pending) return 0;
  const dt = v.maxAccrualDtSlots > 0n ? v.maxAccrualDtSlots : 1n;
  const need = observeCrankCalls(v.slotLast, readSlot, dt, v.crankStops ?? []);
  return Math.max(pending || lag > catchupSlots ? 1 : 0, Math.min(cap, need));
}

/** The commit-lag / clock-lag alerts for one market read (the ops channel: log + /health, never an outside message). */
export function lagAlerts(label: string, v: CommitView, readSlot: bigint, cfg: Pick<CommitCrankConfig, "commitLagAlertSlots" | "clockLagAlertSlots">): Alert[] {
  const out: Alert[] = [];
  const pending = pendingCommitSlots(v, readSlot);
  const lag = clockLagSlots(v, readSlot);
  if (pending > cfg.commitLagAlertSlots) {
    out.push({
      kind: "commit-lag",
      severity: "warn",
      subject: label,
      message: `pushed mark ${v.mark} uncommitted for ${pending} slots (committed target ${v.target}); threshold ${cfg.commitLagAlertSlots}`,
      data: { pendingSlots: Number(pending), mark: v.mark.toString(), target: v.target.toString() },
    });
  }
  if (lag > cfg.clockLagAlertSlots) {
    out.push({
      kind: "engine-clock-lag",
      severity: "critical",
      subject: label,
      message: `engine clock ${lag} slots behind the chain (slot_last ${v.slotLast}); threshold ${cfg.clockLagAlertSlots}`,
      data: { lagSlots: Number(lag), slotLast: v.slotLast.toString() },
    });
  }
  return out;
}

// ── Clock keeper ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface ClockKeeperDeps {
  conn: Pick<Connection, "getMultipleAccountsInfoAndContext" | "getLatestBlockhash" | "simulateTransaction" | "sendRawTransaction">;
  keeper: Keypair;
  programId: PublicKey;
  markets: () => ReadonlyArray<{ marketAddress: string; label: string; assetIndex?: number; assets?: unknown[] }>;
  sink?: { reconcile(scope: string, active: Alert[]): Promise<unknown> } | null;
  /** Called when a market's committed target or P_last changed since the last tick (liquidation trigger). */
  onCommittedMove?: (marketAddress: string) => void;
  /** Called at the start of EVERY tick (no RPC): the liquidation-target age alerts are reconciled at the clock keeper's cadence, not the 30 s v2.2 tick's. */
  onTick?: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  /** Tests: override the tick timeout / stall window (defaults below). */
  tickTimeoutMs?: number;
  stallMs?: number;
}

export interface MarketLagRecord {
  label: string;
  readSlot: number;
  clockLagSlots: number;
  pendingCommitSlots: number;
  committedVsPushedBps: number | null;
  catchingUp: boolean;
  lastCatchup: string | null;
  lastCatchupAt: string | null;
  backoffUntil: string | null;
}

interface MarketRt {
  lastTarget: bigint | null;
  lastEffective: bigint | null;
  backoffMs: number;
  backoffUntilMs: number;
  rec: MarketLagRecord | null;
}

/**
 * J12 r3 F1 (lead review 10 Dec): pure furthest-behind-first starved SOL/USDC (the one tradable market: clock lag p95 435,
 * max 738 slots while 5 markets carried a 150k-300k slot backlog). The engine caps one accrual at max_accrual_dt_slots, so a
 * market more than that behind is stale for trading (the keeper's `catchingUp`). Order of a catch-up pass:
 *   1. the near-stale band (lag <= NEAR_STALE_FACTOR x max_accrual_dt): smallest lag first, so a tradable market is served
 *      before any backlog and never goes stale behind it;
 *   2. the backlog: furthest behind first, with what is left of the pass.
 */
export const NEAR_STALE_FACTOR = 4n;
/**
 * The clock keeper's tick backoff after a failed market read: 2 s doubling to this cap (was 60 s). Live 10 Dec 18:50-19:00
 * (21ed8cb) on rate-limited public devnet: 22 ticks in 10 min, SOL/USDC lag 653 > its 500-slot threshold. The failover layer
 * already fast-fails while every endpoint is cooling down, so a short cap costs no extra network calls.
 */
export const TICK_BACKOFF_MAX_MS = 8_000;
export function isNearStale(lag: bigint, maxDt: bigint): boolean {
  return lag <= NEAR_STALE_FACTOR * (maxDt > 0n ? maxDt : 1n);
}
export function catchupOrder<T extends { lag: bigint; maxDt: bigint }>(xs: ReadonlyArray<T>): T[] {
  const near = (x: T) => isNearStale(x.lag, x.maxDt);
  const cmp = (a: bigint, b: bigint) => (a === b ? 0 : a < b ? -1 : 1);
  return [...xs.filter(near).sort((a, b) => cmp(a.lag, b.lag)), ...xs.filter((x) => !near(x)).sort((a, b) => cmp(b.lag, a.lag))];
}

const isRateLimited = (e: unknown): boolean => /\b(401|403|429)\b|rate.?limit|max usage|too many requests/i.test(e instanceof Error ? e.message : String(e));

export class ClockKeeper {
  private readonly rt = new Map<string, MarketRt>();
  private tickBackoffMs = 0;
  private lastTickStartMs: number | null = null;
  private stats = { ticks: 0, tickErrors: 0, catchupTxs: 0, catchupCranks: 0, catchupRefused: 0, catchupEndpointFailures: 0, lastTickAt: null as string | null, lastError: null as string | null };
  private stopped = false;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (s: string) => void;

  constructor(private readonly d: ClockKeeperDeps, private readonly cfg: CommitCrankConfig) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = d.log ?? ((s) => console.log(s));
  }

  private rtFor(m: string): MarketRt {
    let r = this.rt.get(m);
    if (!r) {
      r = { lastTarget: null, lastEffective: null, backoffMs: 0, backoffUntilMs: 0, rec: null };
      this.rt.set(m, r);
    }
    return r;
  }

  /** One pass: read every anchored market, record lag, raise/clear alerts, catch up what is behind. Throws on RPC failure. */
  async tick(): Promise<void> {
    this.stats.ticks++;
    try {
      this.d.onTick?.();
    } catch {
      // never breaks the clock keeper
    }
    this.lastTickStartMs = this.now();
    this.stats.lastTickAt = new Date(this.lastTickStartMs).toISOString();
    const entries = this.d.markets().filter((m) => this.cfg.anchors.has(m.marketAddress) && !(m.assets && m.assets.length > 0));
    if (entries.length === 0) return;
    const keys = entries.map((m) => new PublicKey(m.marketAddress));
    const res = await this.d.conn.getMultipleAccountsInfoAndContext(keys, "processed");
    const readSlot = BigInt(res.context.slot);
    const alerts: Alert[] = [];
    let due: Array<{ entry: (typeof entries)[number]; v: CommitView; n: number; lag: bigint; maxDt: bigint }> = [];
    entries.forEach((entry, i) => {
      const info = res.value[i];
      const r = this.rtFor(entry.marketAddress);
      if (!info || !info.owner.equals(this.d.programId)) return;
      const v = decodeCommitView(new Uint8Array(info.data));
      if (!v || v.terminal !== null || (v.lifecycle !== 2 && v.lifecycle !== 3)) return;
      // committed-price move -> liquidation trigger (no extra RPC: same read)
      if (r.lastTarget !== null && (r.lastTarget !== v.target || r.lastEffective !== v.effective)) {
        try {
          this.d.onCommittedMove?.(entry.marketAddress);
        } catch {
          // never breaks the clock keeper
        }
      }
      r.lastTarget = v.target;
      r.lastEffective = v.effective;
      const n = catchupCranksFor(v, readSlot, this.cfg.catchupSlots, this.cranksPerTx());
      r.rec = {
        label: entry.label,
        readSlot: Number(readSlot),
        clockLagSlots: Number(clockLagSlots(v, readSlot)),
        pendingCommitSlots: Number(pendingCommitSlots(v, readSlot)),
        committedVsPushedBps: v.mark > 0n ? Number(((v.target - v.mark) * 10_000n) / v.mark) : null,
        catchingUp: clockLagSlots(v, readSlot) > v.maxAccrualDtSlots,
        lastCatchup: r.rec?.lastCatchup ?? null,
        lastCatchupAt: r.rec?.lastCatchupAt ?? null,
        backoffUntil: r.backoffUntilMs > this.now() ? new Date(r.backoffUntilMs).toISOString() : null,
      };
      alerts.push(...lagAlerts(entry.label, v, readSlot, this.cfg));
      if (n > 0 && this.now() >= r.backoffUntilMs) due.push({ entry, v, n, lag: clockLagSlots(v, readSlot), maxDt: v.maxAccrualDtSlots });
    });
    if (this.d.sink) await this.d.sink.reconcile("commit-crank", alerts);
    if (due.length === 0) return;
    // J12 r3 F1: near-stale markets first (smallest lag), then the backlog furthest first (catchupOrder); one blockhash for
    // the whole pass (was one per market: 3 RPC calls per market per tick on a rate-limited endpoint).
    due = catchupOrder(due);
    let blockhash: string;
    try {
      blockhash = (await this.d.conn.getLatestBlockhash("confirmed")).blockhash;
    } catch (err) {
      // An endpoint failure ends the pass; the next tick (2 s) tries again, near-stale first. No market is parked for it (live
      // 10 Dec 18:14-18:44: a per-market 15-120 s ladder parked the backlog while the near markets used the few calls that got
      // through) and the tick is not failed (a 2-60 s tick backoff starved SOL/USDC, 18:50-19:00).
      const what = `failed to get recent blockhash: ${(err instanceof Error ? err.message : String(err)).slice(0, 60)}`;
      for (const x of due) this.stampRec(x.entry.marketAddress, what);
      this.stats.catchupEndpointFailures++;
      return;
    }
    // in order; the first endpoint failure ends the pass so later markets are not tried on a failing endpoint
    for (const x of due) {
      if (!(await this.catchup(x.entry.marketAddress, x.entry.label, x.n, blockhash))) {
        this.stats.catchupEndpointFailures++;
        return;
      }
    }
  }

  private stampRec(marketAddress: string, what: string): void {
    const r = this.rtFor(marketAddress);
    if (r.rec) {
      r.rec.lastCatchup = what.slice(0, 90);
      r.rec.lastCatchupAt = new Date(this.now()).toISOString();
    }
  }

  private cranksPerTx(): number {
    return Math.max(1, Math.min(MAX_CATCHUP_CRANKS, Math.floor((MAX_TX_CU - 60_000) / CATCHUP_CRANK_CU)));
  }

  /**
   * Simulate, then send `n` observation cranks on the market's anchor in one tx. A simulation REFUSAL is the market's own (its
   * 5 s .. 300 s ladder, the pass goes on: true); an RPC / send error is the endpoint's: stamped, false ends the pass.
   */
  private async catchup(marketAddress: string, label: string, n: number, blockhash: string): Promise<boolean> {
    const r = this.rtFor(marketAddress);
    const anchor = this.cfg.anchors.get(marketAddress)!;
    const market = new PublicKey(marketAddress);
    const stamp = (what: string) => {
      if (r.rec) {
        r.rec.lastCatchup = what;
        r.rec.lastCatchupAt = new Date(this.now()).toISOString();
      }
    };
    try {
      const tx = new Transaction();
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(MAX_TX_CU, 60_000 + n * CATCHUP_CRANK_CU) }));
      for (let i = 0; i < n; i++) tx.add(buildCommitCrankIx(this.d.keeper.publicKey, market, anchor));
      addKeeperPriorityFee(tx);
      tx.recentBlockhash = blockhash;
      tx.feePayer = this.d.keeper.publicKey;
      tx.sign(this.d.keeper);
      const sim = await this.d.conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, commitment: "processed" });
      if (sim.value.err) {
        this.stats.catchupRefused++;
        r.backoffMs = Math.min(Math.max(5_000, r.backoffMs * 2), 5 * 60_000);
        r.backoffUntilMs = this.now() + r.backoffMs;
        stamp(`refused ${JSON.stringify(sim.value.err).slice(0, 80)}`);
        this.log(`[clock-keeper] ${label}: ${n} catch-up crank(s) refused in simulation ${JSON.stringify(sim.value.err).slice(0, 100)} — backing off ${r.backoffMs / 1000} s`);
        return true;
      }
      if (this.cfg.dryRun) {
        stamp(`dry-run ${n}`);
        return true;
      }
      await this.d.conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 2 });
      r.backoffMs = 0;
      r.backoffUntilMs = 0;
      this.stats.catchupTxs++;
      this.stats.catchupCranks += n;
      stamp(`sent ${n}`);
    } catch (err) {
      stamp(`failed ${(err instanceof Error ? err.message : String(err)).slice(0, 80)}`);
      return false;
    }
    return true;
  }

  /** A tick that has not finished in this long is abandoned as failed (round-2 finding 6: a hung RPC call must not stall the loop silently). */
  tickTimeoutMs(): number {
    return this.d.tickTimeoutMs ?? Math.max(10_000, 5 * this.cfg.tickMs);
  }

  /** No tick has STARTED for this long: the loop itself is stuck (blocked event loop, a sleep that never returns). */
  stallMs(): number {
    return this.d.stallMs ?? Math.max(15_000, 8 * this.cfg.tickMs);
  }

  private wakeResolve: (() => void) | null = null;

  /** Cut the current sleep short after `delayMs` (a push went out without its commit). Never cuts a failure backoff short. */
  wake(delayMs: number): void {
    const r = this.wakeResolve;
    if (!r || this.tickBackoffMs > 0) return;
    const t = setTimeout(() => {
      if (this.wakeResolve === r) r();
    }, Math.max(0, delayMs));
    (t as { unref?: () => void }).unref?.();
  }

  private nap(ms: number): Promise<void> {
    return new Promise<void>((res) => {
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        if (this.wakeResolve === fin) this.wakeResolve = null;
        res();
      };
      this.wakeResolve = fin;
      void this.sleep(ms).then(fin, fin);
    });
  }

  /**
   * The stall alert (ops channel): raised when no tick has started for stallMs(), cleared when ticks resume. Checked from a
   * timer independent of the loop, so a loop that is stuck still raises it. Exposed for tests.
   */
  async checkStall(): Promise<boolean> {
    const since = this.lastTickStartMs;
    const stalled = since !== null && this.now() - since > this.stallMs();
    const alerts: Alert[] = stalled
      ? [
          {
            kind: "clock-keeper-stalled",
            severity: "critical",
            subject: "clock-keeper",
            message: `no clock-keeper tick has started for ${Math.round((this.now() - since!) / 1000)} s (threshold ${Math.round(this.stallMs() / 1000)} s); commits fall back to the 30 s crank loop`,
            data: { sinceMs: this.now() - since! },
          },
        ]
      : [];
    try {
      if (this.d.sink) await this.d.sink.reconcile("clock-keeper-stall", alerts);
    } catch {
      // observability only
    }
    return stalled;
  }

  /** Supervised forever-loop: a failing tick backs off 2 s .. 60 s (rate limits included); the loop never exits until stop(). */
  async run(): Promise<void> {
    clockKeeperWake = (ms) => this.wake(ms);
    const stallTimer = setInterval(() => void this.checkStall(), Math.max(2_000, this.cfg.tickMs));
    (stallTimer as { unref?: () => void }).unref?.();
    while (!this.stopped) {
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.tick(),
            new Promise<never>((_, rej) => {
              timer = setTimeout(() => rej(new Error(`tick timed out after ${this.tickTimeoutMs() / 1000} s`)), this.tickTimeoutMs());
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        this.tickBackoffMs = 0;
        this.stats.lastError = null;
      } catch (err) {
        this.stats.tickErrors++;
        this.stats.lastError = (err instanceof Error ? err.message : String(err)).replace(/api-key=[^&\s"]+/gi, "api-key=***").slice(0, 160);
        this.tickBackoffMs = Math.min(Math.max(2_000, this.tickBackoffMs * 2), TICK_BACKOFF_MAX_MS);
        this.log(`[clock-keeper] tick failed${isRateLimited(err) ? " (rate limited)" : ""}: ${this.stats.lastError} — next try in ${this.tickBackoffMs / 1000} s`);
      }
      await this.nap(Math.max(this.cfg.tickMs, this.tickBackoffMs));
    }
    clearInterval(stallTimer);
    if (clockKeeperWake) clockKeeperWake = null;
  }

  stop(): void {
    this.stopped = true;
    this.wakeResolve?.();
  }

  /** /health `commitCrank` block. */
  health(): Record<string, unknown> {
    const markets: Record<string, MarketLagRecord> = {};
    for (const [m, r] of this.rt) if (r.rec) markets[m] = r.rec;
    const worst = Object.values(markets).reduce((a, x) => Math.max(a, x.pendingCommitSlots), 0);
    const worstClock = Object.values(markets).reduce((a, x) => Math.max(a, x.clockLagSlots), 0);
    // A tick that has not started for max(10 s, 5 ticks) (hung RPC call, blocked loop) is "stalled", never "ok".
    const stalled = this.lastTickStartMs !== null && this.now() - this.lastTickStartMs > Math.max(10_000, 5 * this.cfg.tickMs);
    const status =
      this.stats.lastTickAt === null
        ? "starting"
        : stalled
          ? "stalled"
          : this.stats.lastError
          ? "degraded"
          : worstClock > Number(this.cfg.clockLagAlertSlots)
            ? "catching-up"
            : worst > Number(this.cfg.commitLagAlertSlots)
              ? "commit-lagging"
              : "ok";
    return {
      status,
      commitOnPush: this.cfg.commitOnPush,
      anchors: this.cfg.anchors.size,
      thresholds: { commitLagAlertSlots: Number(this.cfg.commitLagAlertSlots), clockLagAlertSlots: Number(this.cfg.clockLagAlertSlots), catchupSlots: Number(this.cfg.catchupSlots) },
      commit: { ...commitStats, cooldowns: [...cooldownUntil.keys()].filter((m) => (cooldownUntil.get(m) ?? 0) > this.now()) },
      ...this.stats,
      markets,
    };
  }
}
