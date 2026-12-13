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
 * The clock is the LANDING slot, not the slot the keeper read, so the decision uses the read slot plus a small slack
 * (KEEPER_INV045_SLACK_SLOTS, default 16): the cranks leave at most `window - slack` of lag at the read slot, and the commit crank
 * after the push (always in a catch-up tx) applies the pushed mark to that residual in the push slot. Pure (no RPC); the pusher
 * owns the state and the sends.
 */
import { detectLayout, engineSlotBase } from "./market-layout.ts";
import { decodeMarketRefreshState, CATCHUP_CRANK_CU, MAX_CATCHUP_CRANKS, MAX_TX_CU } from "./positioned-refresh.ts";

/** What the INV-045 rule reads from one asset of a market account. */
export interface Inv045View {
  slotLast: bigint;
  maxAccrualDtSlots: bigint;
  /** `oi_eff_long_q != 0 || oi_eff_short_q != 0`. */
  exposed: boolean;
  /** The engine's staged `raw_oracle_target_price`. */
  stagedTarget: bigint;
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

export const INV045_DEFAULT_SLACK_SLOTS = 16n;

/** KEEPER_INV045_SLACK_SLOTS: slots between the read and the landing the decision allows for (default 16, 0 = none). */
export function inv045SlackSlots(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = (env.KEEPER_INV045_SLACK_SLOTS ?? "").trim();
  if (!/^\d+$/.test(raw)) return INV045_DEFAULT_SLACK_SLOTS;
  const n = BigInt(raw);
  return n > 10_000n ? 10_000n : n;
}

/**
 * Would a push of `mark` at `clockSlot` be refused after `cranks` observation cranks in front of it in the same tx? Each crank
 * accrues min(window, clock - slot_last), so they bring slot_last to min(slot_last + cranks x window, clock).
 */
export function inv045RefusesAfterCranks(v: Inv045View, mark: bigint, clockSlot: bigint, cranks: number): boolean {
  const adv = v.slotLast + BigInt(Math.max(0, cranks)) * v.maxAccrualDtSlots;
  const after = adv < clockSlot ? adv : clockSlot;
  return inv045Refuses({ ...v, slotLast: after > v.slotLast ? after : v.slotLast }, mark, clockSlot);
}

/** Does a push of `mark`, read at `readSlot`, need catch-up cranks before it (lands up to `slack` slots later)? */
export function inv045NeedsCatchup(v: Inv045View, mark: bigint, readSlot: bigint, slack: bigint): boolean {
  return inv045Refuses(v, mark, readSlot + slack);
}

/**
 * Observation cranks to put BEFORE the push: just enough that the lag left at `readSlot` is at most `window - slack`, i.e.
 * k = ceil(max(0, lag - (window - slack)) / window), at least 1. The push then lands within one window as long as it lands at
 * most `slack` slots after the read, and the commit crank that follows it in the same tx accrues that residual lag toward the
 * pushed mark, so the new price takes effect in the push slot (LiteSVM on the rc23 wrapper, 13 Dec: cranking to the clock
 * instead leaves the effective price unmoved until the next slot, and tag 104 / liquidations refuse 21 in that slot).
 * When `window <= slack` there is no residual to leave: crank to the clock (ceil(lag / window)).
 * Every crank makes progress at any landing slot >= readSlot (each starts below readSlot), so none can answer Custom(22)
 * unless someone else cranks the asset between the read and the landing.
 */
export function inv045CatchupCranks(v: Inv045View, readSlot: bigint, slack: bigint): number {
  const lag = readSlot > v.slotLast ? readSlot - v.slotLast : 0n;
  const dt = v.maxAccrualDtSlots > 0n ? v.maxAccrualDtSlots : 1n;
  const residual = dt > slack ? dt - slack : 0n;
  const excess = lag > residual ? lag - residual : 0n;
  const n = (excess + dt - 1n) / dt;
  if (n < 1n) return 1;
  return n > 1_000_000n ? 1_000_000 : Number(n);
}

/**
 * Most catch-up cranks one push tx carries next to its push (`pushCu`) and, when `withCommit`, its commit crank (`commitCu`):
 * the 1.4M CU cap minus those reservations, at CATCHUP_CRANK_CU per crank (200k + 60k reserved -> 25 cranks; push only -> 26).
 */
export function maxPushCatchupCranks(pushCu: number, commitCu: number, withCommit: boolean): number {
  const room = MAX_TX_CU - pushCu - (withCommit ? commitCu : 0);
  return Math.max(0, Math.min(MAX_CATCHUP_CRANKS, Math.floor(room / CATCHUP_CRANK_CU)));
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
  /** Landed push txs that reverted under INV-045 at the push, or at a catch-up crank (a concurrent crank won the race). */
  landedInv045: 0,
  landedCatchupRace: 0,
};

export function resetInv045Stats(): void {
  for (const k of Object.keys(inv045Stats) as Array<keyof typeof inv045Stats>) inv045Stats[k] = 0;
}
