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
import { EXTRA_HINT_CATCHUP_CU } from "./multi-asset.ts";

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
 * Catch-up cranks to put BEFORE the push: enough that the push is accepted when the tx lands up to `slack` slots after `readSlot`,
 * k = ceil(max(0, lag + slack - window) / window), at least 1. Each catch-up crank accrues min(window, clock - slot_last) at the
 * LANDING slot, so after k of them the lag is max(0, lag + delay - k x window) <= window for every delay <= slack; a surplus one
 * is a no-op (the catch-up crank never answers Custom 22). When the tx lands sooner the commit crank after the push still applies
 * the pushed mark to whatever residual is left in the push slot (none when the cranks reached the clock: the price then moves
 * from the next slot).
 */
export function inv045CatchupCranks(v: Inv045View, readSlot: bigint, slack: bigint): number {
  const lag = readSlot > v.slotLast ? readSlot - v.slotLast : 0n;
  const dt = v.maxAccrualDtSlots > 0n ? v.maxAccrualDtSlots : 1n;
  const reach = lag + slack;
  const excess = reach > dt ? reach - dt : 0n;
  const n = (excess + dt - 1n) / dt;
  if (n < 1n) return 1;
  return n > 1_000_000n ? 1_000_000 : Number(n);
}

/** Landing delay (slots after `readSlot`) up to which `cranks` catch-up cranks keep the push accepted; < 0: refused even at once. */
export function inv045CoverSlots(v: Inv045View, readSlot: bigint, cranks: number): bigint {
  const lag = readSlot > v.slotLast ? readSlot - v.slotLast : 0n;
  const dt = v.maxAccrualDtSlots > 0n ? v.maxAccrualDtSlots : 1n;
  return BigInt(Math.max(0, cranks) + 1) * dt - lag;
}

/**
 * Most catch-up cranks one push tx carries next to its push (`pushCu`) and, when `withCommit`, its commit crank (`commitCu`):
 * the 1.4M CU cap minus those reservations, at INV045_CATCHUP_CRANK_CU per crank (+ EXTRA_HINT_CATCHUP_CU per extra hint), at most
 * MAX_CATCHUP_CRANKS (40). The tx size (1232 B) is checked by the caller.
 */
export function maxPushCatchupCranks(pushCu: number, commitCu: number, withCommit: boolean, hints: number = 1): number {
  const room = MAX_TX_CU - pushCu - (withCommit ? commitCu : 0);
  const per = INV045_CATCHUP_CRANK_CU + Math.max(0, hints - 1) * EXTRA_HINT_CATCHUP_CU;
  return Math.max(0, Math.min(MAX_CATCHUP_CRANKS, Math.floor(room / per)));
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
