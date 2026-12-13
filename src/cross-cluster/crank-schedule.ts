/**
 * cross-cluster/crank-schedule.ts
 *
 * The program's observe-crank SCHEDULE (percolator-prog#852), shared by every keeper path that counts cranks: the clock
 * keeper (commit-crank.ts `catchupCranksFor`) and the positioned-refresh catch-up (positioned-refresh.ts
 * `catchupCrankCountFor`, used by v22/loop.ts, recovery-cranker.ts, v22/rent.ts).
 *
 * One observe crank advances an asset by min(lag, max_accrual_dt_slots) and ends EARLY at a funding mark that activates
 * strictly inside its segment (prog `crank_single_segment_end_slot_view`): the pending mark's slot, then the EWMA slot a
 * later push re-arms. A crank whose asset is already at the clock does nothing, and a crank that does nothing is refused
 * `EngineNonProgress` (22), reverting its whole transaction (prog tests/fundfix_crank_pending_mark.rs fundfix_6). So a
 * count is exact: never padded.
 */
import * as sdk from "@percolatorct/sdk";
import { assetSlotsOff, detectLayout } from "./market-layout.ts";

/** Profile fields the stop decode reads (sdk parseAssetOracleProfileV17). */
export interface ProfileStopFields {
  oracleMode: number;
  markEwmaLastSlot: bigint;
  fundingMarkPendingE6: bigint;
  fundingMarkPendingSlot: bigint;
}

/**
 * The crank stops of one asset. Only boundaries the program is certain to stop at: price-managed oracle mode
 * (hybrid 1 / EWMA 2 / auth mark 3), `max_abs_funding_e9_per_slot` != 0 (read through the sdk v2.2 decoder, which throws
 * on another layout: then none), a mark pending past `slotLast`. One stop too few only costs the next cycle; one too many
 * sends a crank with nothing to accrue, refused 22.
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

/** The crank stops of asset `assetIndex` of a market account (see {@link crankStopsOf}); [] on any layout that cannot be decoded. */
export function assetCrankStops(d: Uint8Array, assetIndex: number, slotLast: bigint): bigint[] {
  try {
    const det = detectLayout(d);
    if (!det.known || assetIndex < 0 || assetIndex >= det.slots) return [];
    const off = assetSlotsOff(det.layout) + assetIndex * det.layout.slotStride;
    const p = (sdk as unknown as { parseAssetOracleProfileV17: (d: Uint8Array, off: number) => Partial<ProfileStopFields> }).parseAssetOracleProfileV17(d, off);
    return crankStopsOf(
      d,
      { oracleMode: p.oracleMode ?? 0, markEwmaLastSlot: p.markEwmaLastSlot ?? 0n, fundingMarkPendingE6: p.fundingMarkPendingE6 ?? 0n, fundingMarkPendingSlot: p.fundingMarkPendingSlot ?? 0n },
      slotLast,
    );
  } catch {
    return [];
  }
}

/**
 * Observe-crank calls from `slotLast` to `now`: one per `dt` window, and a call ends early at the first stop strictly
 * inside its segment, so the count can exceed ceil(lag / dt) by up to 2 (prog tests/fundfix_crank_pending_mark.rs
 * fundfix_1..7: 2,2,2,2,1,-,3 calls). Exact, never padded: a crank at `slot_last == now` is refused 22 (fundfix_6).
 */
export function observeCrankCalls(slotLast: bigint, now: bigint, dt: bigint, stops: readonly bigint[]): number {
  if (dt <= 0n || slotLast >= now) return 0;
  let slot = slotLast;
  let calls = 0;
  let i = 0;
  // O(stops), not O(lag / dt): whole windows up to the next stop are counted in one step.
  while (slot < now) {
    while (i < stops.length && stops[i]! <= slot) i++;
    const stop = stops[i];
    if (stop === undefined || stop >= now) {
      // no stop can fall strictly inside a remaining segment (every segment ends at or before `now`)
      calls += Number((now - slot + dt - 1n) / dt);
      break;
    }
    const whole = (stop - slot) / dt; // windows that end at or before the stop: the stop is not strictly inside them
    if (whole > 0n) {
      slot += whole * dt;
      calls += Number(whole);
      continue;
    }
    slot = stop; // the stop is strictly inside this segment: the call ends there
    calls++;
  }
  return calls;
}

/** One asset's schedule inputs: where its `slot_last` is and the stops ahead of it. */
export interface AssetCrankSchedule {
  slotLast: bigint;
  stops: readonly bigint[];
}

/**
 * Catch-up cranks to put BEFORE the accrual crank, for a transaction that lands after `readSlot` (the slot the market was
 * read at; a transaction cannot land earlier than the slot after it). The accrual crank is the last call: it reaches the
 * landing slot and runs the engine dispatch, so the refreshes behind it see dt == 0. Every call before it is a catch-up
 * call. With no stop this is floor((readSlot - slotLast) / dt), the count the keeper always used; a stop inside the lag
 * adds one call per stop (prog fundfix_1..7), e.g. a pending mark inside a sub-window gap: 0 -> 1.
 *
 * A call observes every asset of the market, each by its own schedule, and a call is accepted while ANY observed asset
 * still moves (prog `market_accrual_performed |=`), so the count is the maximum over assets; a faster asset's surplus
 * calls do nothing and do not revert the transaction.
 */
export function catchupCranksBeforeAccrual(schedules: ReadonlyArray<AssetCrankSchedule>, readSlot: bigint, dt: bigint): number {
  let n = 0;
  for (const s of schedules) n = Math.max(n, observeCrankCalls(s.slotLast, readSlot + 1n, dt, s.stops) - 1);
  return n;
}
