/**
 * cross-cluster/inv045-catchup.ts   (INV-045: crank before a changed AuthMark push)
 *
 * WHY. The wrapper (percolator-prog integ/u13-rc23, port of upstream f6d0bc57) refuses PushAuthMark (tag 63, the HELD
 * form included) and PushEwmaMark with EngineStale (Custom 19) BEFORE any write when all three hold
 * (v16_program.rs handle_push_auth_mark / handle_push_ewma_mark, asset_accrual_within_one_window_view):
 *   - the pushed mark differs from the engine's staged `raw_oracle_target_price` of that asset,
 *   - the asset has effective open interest (`oi_eff_long_q != 0 || oi_eff_short_q != 0`),
 *   - `clock - slot_last > max_accrual_dt_slots`.
 * A push of the SAME mark as the staged target is never refused by this rule. "The pusher may crank first in the same
 * transaction": each observation crank accrues the asset by at most `max_accrual_dt_slots`, so the pusher puts enough
 * observation cranks on the keeper's flat accrue anchor (KEEPER_V22_ACCRUE_ANCHORS) BEFORE the push to bring the asset within one
 * window (auth-mark-pusher.ts buildPushTx: [ComputeBudget, catch-up cranks, push, commit crank]).
 *
 * The clock is the LANDING slot, not the slot the keeper read. Round 2 (council inv045-pr848-r1 finding 2): the cranks are the
 * wrapper's CATCH-UP crank (tag 5 + trailing flag byte 1, `PermissionlessCrankCatchup`): the observation pass only, at most one
 * window per hinted asset, and a no-op (not Custom 22) on an asset already at the clock. So the tx carries enough of them for a
 * landing up to KEEPER_INV045_SLACK_SLOTS (default 24) slots after the read, k = ceil(max(0, lag + slack - window) / window); the
 * surplus ones do nothing when it lands sooner. With an exact count of plain cranks the push was refused 19 once it landed more
 * than about one window late (window 1: delay >= 2) and a surplus plain crank answered 22. A wrapper without the flag (pre-INV-045,
 * the live devnet one) refuses it InvalidInstructionData; the pusher then sends the push alone (that wrapper has no INV-045 rule).
 * Pure (no RPC); the pusher owns the state and the sends.
 */
import { detectLayout, engineSlotBase } from "./market-layout.ts";
import { decodeMarketRefreshState, MAX_CATCHUP_CRANKS, MAX_TX_CU } from "./positioned-refresh.ts";

/** What the INV-045 rule reads from one asset of a market account. */
export interface Inv045View {
  slotLast: bigint;
  maxAccrualDtSlots: bigint;
  /** `oi_eff_long_q != 0 || oi_eff_short_q != 0`. */
  exposed: boolean;
  /** The engine's staged `raw_oracle_target_price`. */
  stagedTarget: bigint;
  /**
   * Round 3 (council inv045-r2c findings 1, 2): what decides whether a crank takes the wrapper's carry path
   * (inv045CrankModel): the walked mark `effective_price`, the engine's cap anchor `fund_px_last` and the config's
   * `max_price_move_bps_per_slot`.
   */
  effectivePrice: bigint;
  fundPxLast: bigint;
  capBps: bigint;
}

function u64(d: Uint8Array, off: number): bigint {
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(off, true);
}
function u128(d: Uint8Array, off: number): bigint {
  return u64(d, off) | (u64(d, off + 8) << 64n);
}

/** Decode the INV-045 inputs of `assetIndex`. null = a layout this keeper does not decode (the pusher then leaves the push as it was). */
export function decodeInv045View(data: Uint8Array, assetIndex: number): Inv045View | null {
  try {
    const det = detectLayout(data);
    if (!det.known) return null;
    const L = det.layout;
    const r = decodeMarketRefreshState(data, assetIndex);
    const e = engineSlotBase(L, assetIndex);
    return {
      slotLast: r.slotLast,
      maxAccrualDtSlots: r.maxAccrualDtSlots,
      exposed: u128(data, e + L.asset.oiEffLong) !== 0n || u128(data, e + L.asset.oiEffShort) !== 0n,
      stagedTarget: u64(data, e + L.asset.rawOracleTargetPrice),
      effectivePrice: u64(data, e + L.asset.effectivePrice),
      // AssetStateV16Account: raw_oracle_target_price, effective_price, fund_px_last, slot_last (u64 each, packed): every layout
      // this keeper decodes has fund_px_last right before slot_last.
      fundPxLast: u64(data, e + L.asset.slotLast - 8),
      // V16ConfigAccount (packed): max_accrual_dt_slots, max_abs_funding_e9_per_slot, min_funding_lifetime_slots,
      // max_price_move_bps_per_slot (u64 each), so the cap is 24 bytes after the window.
      capBps: u64(data, L.groupOff + L.header.maxAccrualDtSlots + 24),
    };
  } catch {
    return null;
  }
}

/** The program's predicate, exactly: would a push of `mark` at `clockSlot` be refused (no cranks before it)? */
export function inv045Refuses(v: Inv045View, mark: bigint, clockSlot: bigint): boolean {
  if (mark === v.stagedTarget || !v.exposed) return false;
  // asset_accrual_within_one_window_view: a clock at or behind slot_last is "within" (checked_sub -> None -> true).
  return clockSlot > v.slotLast && clockSlot - v.slotLast > v.maxAccrualDtSlots;
}

export const INV045_DEFAULT_SLACK_SLOTS = 24n;

/** The wrapper's tag-5 trailing flag byte that makes an observation crank the catch-up crank (no-op at the clock). */
export const CRANK_FLAG_CATCHUP = 1;

/**
 * A push tx whose cranks (CU / size capped) cover less than the slack is not sent: a catch-up-only tx goes first (backlog). Only
 * right after such a catch-up-only tx (INV045_CATCHUP_ONLY_RECENT_MS) is a push that covers at least this many slots sent anyway,
 * so a market whose read lag stays above the cap cannot loop on catch-up-only txs.
 */
export const INV045_MIN_COVER_SLOTS = 8n;
export const INV045_CATCHUP_ONLY_RECENT_MS = 30_000;

/**
 * CU reserved per catch-up crank (single hint). LiteSVM on prog#848 cd3ffc42 (inv045_catchup_crank.rs): 15,435 CU for one lagging
 * catch-up crank, 25 catch-up cranks + push + commit 403,705-412,725, 31 catch-up cranks alone 468,621. The plain observation crank
 * keeps CATCHUP_CRANK_CU (45k): it may run the portfolio step.
 */
export const INV045_CATCHUP_CRANK_CU = 20_000;

/** KEEPER_INV045_SLACK_SLOTS: slots between the read and the landing the decision allows for (default 24, 0 = none). */
export function inv045SlackSlots(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = (env.KEEPER_INV045_SLACK_SLOTS ?? "").trim();
  if (!/^\d+$/.test(raw)) return INV045_DEFAULT_SLACK_SLOTS;
  const n = BigInt(raw);
  return n > 10_000n ? 10_000n : n;
}

/**
 * Round 3 (council inv045-r2c findings 1, 2): what one crank of this asset does on the wrapper. A crank accrues
 * d = min(window, clock - slot_last) slots (v16_program.rs asset_segment_dt_view) toward the target in force, EXCEPT on the
 * carry path (crank_accrue_asset_view): when the single segment cannot move the price ("stuck": the asset is exposed, the cap
 * is not 0 and floor(price x cap x d / 10_000) == 0, i.e. price x cap x d < 10_000) or the engine's cap anchor `fund_px_last`
 * is off the mark and the target changes, it builds the canonical one-slot path, at most V16_MAX_ACCRUAL_PATH_STEPS = 32
 * steps (canonical_accrual_path_for_target_view, v16_program.rs:54826), i.e. it accrues min(d, 32) slots, at about 3k CU a
 * step. The price only walks between the walked mark and the target, so the largest stuck d is bounded from the lowest of
 * `effective_price`, the staged target and the pushed mark (all three bound the walk: catch-up cranks run toward the staged
 * target, the commit crank after the push toward the pushed mark).
 */
export const INV045_PATH_MAX_STEPS = 32n;
/**
 * CU of one catch-up crank on the carry path: INV045_PATH_CRANK_BASE_CU + INV045_PATH_STEP_CU per path step, and of the
 * commit crank's path: INV045_PATH_STEP_CU per step on top of COMMIT_CRANK_CU. LiteSVM on prog#848 (inv045_catchup_crank.rs
 * inv045r3_carry_path_catchup_crank_advance_and_cu, a 99 x 1 bps asset): see the measured table in that test's log
 * (~/audit2/inv045r3/logs); the constants are the measured cost plus a margin.
 */
export const INV045_PATH_CRANK_BASE_CU = 20_000;
export const INV045_PATH_STEP_CU = 3_200;
const UNBOUNDED = 1n << 62n;

export interface Inv045CrankModel {
  /** Slots one catch-up crank accrues while the asset is more than one window behind (window, or min(window, 32) on the carry path). */
  advance: bigint;
  /** Residual lag the catch-up cranks bring the asset to: the window, or 32 when the commit crank could take the carry path. */
  residual: bigint;
  /** Most carry-path steps any crank of the push tx can take (0: no crank of it takes the carry path). */
  pathSteps: bigint;
  /** CU to reserve per catch-up crank, and on top of COMMIT_CRANK_CU for the commit crank. */
  crankCu: number;
  commitExtraCu: number;
}

/** Largest d with price x cap x d < 10_000 (the segment stuck), 0 when even d = 1 moves the price. */
function stuckDt(price: bigint, capBps: bigint): bigint {
  if (price === 0n) return UNBOUNDED; // clamp_toward_engine_dt returns the target: not stuck, but be safe
  const pc = price * capBps;
  return pc >= 10_000n ? 0n : 9_999n / pc;
}

/** The carry-path model of one asset for a push of `mark` (see INV045_PATH_MAX_STEPS). Conservative: it may over-crank, never under-crank. */
export function inv045CrankModel(v: Inv045View, mark: bigint = v.stagedTarget): Inv045CrankModel {
  const w = v.maxAccrualDtSlots > 0n ? v.maxAccrualDtSlots : 1n;
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  let catchupStuck = 0n; // catch-up cranks: toward the staged target (a changed target waits while > 1 window behind)
  let anyStuck = 0n; // any crank of the tx, the commit crank included
  if (v.exposed && v.capBps !== 0n) {
    if (v.stagedTarget === 0n) {
      catchupStuck = UNBOUNDED;
      anyStuck = UNBOUNDED;
    } else {
      const lo = min(v.effectivePrice, v.stagedTarget);
      if (v.effectivePrice !== v.stagedTarget) catchupStuck = stuckDt(lo, v.capBps);
      anyStuck = v.fundPxLast !== v.effectivePrice ? UNBOUNDED : stuckDt(mark > 0n ? min(lo, mark) : lo, v.capBps);
      if (catchupStuck > anyStuck) anyStuck = catchupStuck;
    }
  }
  const advance = catchupStuck >= w ? min(w, INV045_PATH_MAX_STEPS) : w;
  const residual = w > INV045_PATH_MAX_STEPS && anyStuck > INV045_PATH_MAX_STEPS ? INV045_PATH_MAX_STEPS : w;
  const pathSteps = min(min(w, INV045_PATH_MAX_STEPS), anyStuck);
  const steps = Number(pathSteps);
  return {
    advance,
    residual,
    pathSteps,
    crankCu: steps > 0 ? Math.max(INV045_CATCHUP_CRANK_CU, INV045_PATH_CRANK_BASE_CU + steps * INV045_PATH_STEP_CU) : INV045_CATCHUP_CRANK_CU,
    commitExtraCu: steps * INV045_PATH_STEP_CU,
  };
}

/**
 * Would a push of `mark` at `clockSlot` be refused after `cranks` catch-up cranks in front of it in the same tx? While the asset
 * is more than one window behind each crank accrues `advance` (inv045CrankModel), so they bring slot_last to
 * min(slot_last + cranks x advance, clock) or further.
 */
export function inv045RefusesAfterCranks(v: Inv045View, mark: bigint, clockSlot: bigint, cranks: number): boolean {
  const adv = v.slotLast + BigInt(Math.max(0, cranks)) * inv045CrankModel(v, mark).advance;
  const after = adv < clockSlot ? adv : clockSlot;
  return inv045Refuses({ ...v, slotLast: after > v.slotLast ? after : v.slotLast }, mark, clockSlot);
}

/** Does a push of `mark`, read at `readSlot`, need catch-up cranks before it (lands up to `slack` slots later)? */
export function inv045NeedsCatchup(v: Inv045View, mark: bigint, readSlot: bigint, slack: bigint): boolean {
  return inv045Refuses(v, mark, readSlot + slack);
}

/**
 * Catch-up cranks to put BEFORE the push: enough that the push is accepted, and its commit crank reaches the clock, when the tx
 * lands up to `slack` slots after `readSlot`: k = ceil(max(0, lag + slack - residual) / advance), at least 1 (inv045CrankModel;
 * window and window on most assets). The cranks run at the LANDING slot, so after k of them the lag is at most `residual` for
 * every delay <= slack; a surplus one is a no-op (the catch-up crank never answers Custom 22).
 */
export function inv045CatchupCranks(v: Inv045View, readSlot: bigint, slack: bigint, mark: bigint = v.stagedTarget): number {
  const lag = readSlot > v.slotLast ? readSlot - v.slotLast : 0n;
  const m = inv045CrankModel(v, mark);
  const reach = lag + slack;
  const excess = reach > m.residual ? reach - m.residual : 0n;
  const n = (excess + m.advance - 1n) / m.advance;
  if (n < 1n) return 1;
  return n > 1_000_000n ? 1_000_000 : Number(n);
}

/** Landing delay (slots after `readSlot`) up to which `cranks` catch-up cranks keep the push accepted with its commit at the clock; < 0: not even at once. */
export function inv045CoverSlots(v: Inv045View, readSlot: bigint, cranks: number, mark: bigint = v.stagedTarget): bigint {
  const lag = readSlot > v.slotLast ? readSlot - v.slotLast : 0n;
  const m = inv045CrankModel(v, mark);
  return BigInt(Math.max(0, cranks)) * m.advance + m.residual - lag;
}

/**
 * Most catch-up cranks one push tx carries next to its push (`pushCu`) and, when `withCommit`, its commit crank (`commitCu`):
 * the 1.4M CU cap minus those reservations, at `perCrankCu` per crank (inv045CrankModel crankCu; INV045_CATCHUP_CRANK_CU off the
 * carry path), at most MAX_CATCHUP_CRANKS (40). Round 3: a catch-up crank hints only the pushed asset, so a multi-asset row costs
 * the same per crank as a single asset. The tx size (1232 B) is checked by the caller.
 */
export function maxPushCatchupCranks(pushCu: number, commitCu: number, withCommit: boolean, perCrankCu: number = INV045_CATCHUP_CRANK_CU): number {
  const room = MAX_TX_CU - pushCu - (withCommit ? commitCu : 0);
  const per = Math.max(1, perCrankCu);
  return Math.max(0, Math.min(MAX_CATCHUP_CRANKS, Math.floor(room / per)));
}

/**
 * Round 3 (council inv045-r2c finding 1): a Custom(19) at a push that the INV-045 rule can explain (a changed mark on an exposed
 * asset more than one window behind at `clockSlot`, BEFORE any catch-up crank of the tx) is never an observation-sequence race
 * and never a strike: it is re-planned or deferred.
 */
export function inv045Eligible(v: Inv045View, mark: bigint, clockSlot: bigint): boolean {
  return inv045Refuses(v, mark, clockSlot);
}

/** True when `err` names one of the `cranks` catch-up cranks (instructions 1..cranks; ix 0 is ComputeBudget). */
export function failingCatchupCrank(err: unknown, cranks: number): boolean {
  if (cranks <= 0 || typeof err !== "object" || err === null) return false;
  const ie = (err as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ie) || typeof ie[0] !== "number") return false;
  return ie[0] >= 1 && ie[0] <= cranks;
}

/** /health and tests. */
export const inv045Stats = {
  /** Push txs sent with catch-up cranks before the push. */
  catchupPushes: 0,
  catchupCranks: 0,
  /** Pushes not sent this cycle because they would be refused and could not be caught up in the same tx. */
  deferredNoAnchor: 0,
  deferredBacklog: 0,
  deferredInFlight: 0,
  deferredCatchupRefused: 0,
  /** Custom(19) at a push in preflight read as INV-045 (not the observation-sequence race) and retried with catch-up. */
  preflightReclassified: 0,
  /** A catch-up crank refused in preflight (someone else cranked first): re-planned once from a fresh read. */
  catchupReplanned: 0,
  /** Round 2: catch-up-only txs sent for a backlog beyond one push tx (no push in them; the push follows next cycle). */
  catchupOnlySent: 0,
  /** Round 2: a wrapper refused the catch-up flag (InvalidInstructionData: no INV-045 there); its pushes then go alone. */
  catchupUnsupported: 0,
  /** Landed push txs that reverted under INV-045 at the push, or at a catch-up crank (a concurrent crank won the race). */
  landedInv045: 0,
  landedCatchupRace: 0,
};

export function resetInv045Stats(): void {
  for (const k of Object.keys(inv045Stats) as Array<keyof typeof inv045Stats>) inv045Stats[k] = 0;
}
