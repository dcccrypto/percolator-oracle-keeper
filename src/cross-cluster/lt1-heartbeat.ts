/**
 * longtail LT-1 heartbeat (RC27-1, rc-longtail-fb finding 1).
 *
 * The wrapper's LT-1 exit wait (prog#841 spot_exit_refusal_view) lapses EXIT_WAIT_MAX_ORACLE_AGE_SLOTS (1,500) after
 * max(profile.last_good_oracle_slot, profile.exit_live_slot): a HELD PushAuthMark stamps exit_live_slot, an unheld one
 * stamps last_good_oracle_slot (and clears exit_live_slot), so the max is the slot of the last push of any kind. While this keeper withholds a pinned asset's fresh mark
 * (source frozen, breaker hold, LT-2 pin mismatch, ...) it sends no push at all, so the wait used to lapse on a quiet
 * pinned pool and a favourable close could book at the stale mark after a shock.
 *
 * Fix: for every DEX-pinned unit that this cycle does not push, send a HELD PushAuthMark of the mark already on chain
 * (profile.mark_ewma_e6) once the chain shows no push for `intervalSlots` (default 400 < 1,500 / 3). HELD never vouches
 * for freshness (opens stay refused by #831's bound) and the mark is the on-chain one, so the price does not move. A dead
 * keeper sends nothing and the wait still lapses (the escape valve).
 *
 * Liveness is read from the chain (the cycle's generation read), not from local memory: a restart, a dropped tx or
 * another pusher are all seen as they are.
 */
import { assetSlotsOff, detectLayout } from "./market-layout.ts";
import type { PinState } from "./depth-source.ts";

/** = prog depth_src_v22::EXIT_WAIT_MAX_ORACLE_AGE_SLOTS. */
export const LT1_EXIT_WAIT_LAPSE_SLOTS = 1_500n;
/** Default heartbeat spacing in slots (must stay < LAPSE / 3 = 500 so two missed heartbeats still leave margin). */
export const LT1_HEARTBEAT_DEFAULT_SLOTS = 400n;
export const LT1_HEARTBEAT_MAX_SLOTS = LT1_EXIT_WAIT_LAPSE_SLOTS / 3n - 1n;

/** AssetOracleProfileV16 byte offsets (prog v16_program.rs; SDK parseAssetOracleProfileV17 for the u64s). */
export const PROFILE_MARK_EWMA_E6_OFF = 168;
export const PROFILE_LAST_GOOD_ORACLE_SLOT_OFF = 216;
/** prog#841 RC27-1: the six bytes formerly `_padding1` (u48 LE): the last HELD push's slot, 0 after an unheld push or on a wrapper that predates it. */
export const PROFILE_EXIT_LIVE_SLOT_OFF = 458;

/**
 * KEEPER_LT1_HEARTBEAT_SLOTS: unset = 400; "0" / "off" disables; otherwise an integer in 1..499. Garbage throws (boot fails).
 */
export function parseLt1HeartbeatSlots(raw: string | undefined): bigint {
  const v = raw?.trim().toLowerCase();
  if (v === undefined || v === "") return LT1_HEARTBEAT_DEFAULT_SLOTS;
  if (v === "0" || v === "off") return 0n;
  if (!/^\d+$/.test(v)) throw new Error(`KEEPER_LT1_HEARTBEAT_SLOTS must be 0/off or an integer 1..${LT1_HEARTBEAT_MAX_SLOTS}, got "${raw}"`);
  const n = BigInt(v);
  if (n < 1n || n > LT1_HEARTBEAT_MAX_SLOTS) {
    throw new Error(`KEEPER_LT1_HEARTBEAT_SLOTS must be 1..${LT1_HEARTBEAT_MAX_SLOTS} (< lapse ${LT1_EXIT_WAIT_LAPSE_SLOTS} / 3), got ${n}`);
  }
  return n;
}

export interface Lt1Liveness {
  /** The on-chain pushed mark (profile.mark_ewma_e6), per lot (what PushAuthMark carries). */
  markE6: bigint;
  /** The slot the wrapper's lapse ages from: max(last_good_oracle_slot, exit_live_slot). */
  liveSlot: bigint;
}

function u64(d: Uint8Array, off: number): bigint {
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(off, true);
}

/** Decode the asset's LT-1 liveness from a raw market account. null = unknown layout / short / out-of-range asset. */
export function readLt1Liveness(data: Uint8Array, assetIndex: number): Lt1Liveness | null {
  const det = detectLayout(data);
  if (!det.known) return null;
  const l = det.layout;
  const p = assetSlotsOff(l) + assetIndex * l.slotStride;
  if (assetIndex < 0 || p + PROFILE_EXIT_LIVE_SLOT_OFF + 6 > data.length || PROFILE_EXIT_LIVE_SLOT_OFF + 6 > l.wrapperLen) return null;
  let exitLive = 0n;
  for (let i = 5; i >= 0; i--) exitLive = (exitLive << 8n) | BigInt(data[p + PROFILE_EXIT_LIVE_SLOT_OFF + i]);
  const lastGood = u64(data, p + PROFILE_LAST_GOOD_ORACLE_SLOT_OFF);
  return { markE6: u64(data, p + PROFILE_MARK_EWMA_E6_OFF), liveSlot: lastGood > exitLive ? lastGood : exitLive };
}

export type Lt1HeartbeatDecision = { send: true; markE6: bigint } | { send: false; reason: string };

/** Pure: whether this unit gets a HELD heartbeat this cycle. */
export function lt1HeartbeatDecision(i: {
  intervalSlots: bigint;
  /** HELD can be sent (KEEPER_V22_PUSH_HELD_FLAG on, withhold on, wrapper not refusing HELD). */
  heldSendable: boolean;
  pin: PinState;
  assetIndex: number;
  /** The unit already has a push in this cycle's batch. */
  pushedThisCycle: boolean;
  liveness: Lt1Liveness | null;
  nowSlot: bigint;
}): Lt1HeartbeatDecision {
  if (i.intervalSlots <= 0n) return { send: false, reason: "off" };
  if (!i.heldSendable) return { send: false, reason: "HELD not sendable" };
  if (i.pin.kind !== "pinned" || i.pin.assetIndex !== i.assetIndex) return { send: false, reason: "not DEX-pinned" };
  if (i.pushedThisCycle) return { send: false, reason: "pushed this cycle" };
  if (!i.liveness || i.liveness.markE6 <= 0n) return { send: false, reason: "on-chain mark unknown" };
  const age = i.nowSlot > i.liveness.liveSlot ? i.nowSlot - i.liveness.liveSlot : 0n;
  if (age < i.intervalSlots) return { send: false, reason: "live" };
  return { send: true, markE6: i.liveness.markE6 };
}

export interface Lt1HeartbeatUnit {
  key: string;
  multi?: boolean;
  marketAddress: string;
  assetIndex?: number;
}

export interface Lt1HeartbeatItem {
  key: string;
  multi?: boolean;
  marketAddress: string;
  assetIndex: number;
  /** = markE6Exact (logging only; the pusher sends markE6Exact verbatim). */
  priceE6: bigint;
  markE6Exact: bigint;
  depth: null;
  held: true;
}

/** Pure: the heartbeat push items for this cycle (one per due unit; units skipped by `skip` never get one). */
export function planLt1Heartbeats(
  units: ReadonlyArray<Lt1HeartbeatUnit>,
  ctx: {
    intervalSlots: bigint;
    heldSendable: boolean;
    nowSlot: bigint;
    pushedKeys: ReadonlySet<string>;
    skip: (u: Lt1HeartbeatUnit) => boolean;
    pinState: (market: string) => PinState;
    marketData: (market: string) => Uint8Array | undefined;
  },
): Lt1HeartbeatItem[] {
  const out: Lt1HeartbeatItem[] = [];
  if (ctx.intervalSlots <= 0n || !ctx.heldSendable) return out;
  for (const u of units) {
    if (ctx.skip(u)) continue;
    const assetIndex = u.assetIndex ?? 0;
    const data = ctx.marketData(u.marketAddress);
    const d = lt1HeartbeatDecision({
      intervalSlots: ctx.intervalSlots,
      heldSendable: ctx.heldSendable,
      pin: ctx.pinState(u.marketAddress),
      assetIndex,
      pushedThisCycle: ctx.pushedKeys.has(u.key),
      liveness: data ? readLt1Liveness(data, assetIndex) : null,
      nowSlot: ctx.nowSlot,
    });
    if (d.send) out.push({ key: u.key, multi: u.multi, marketAddress: u.marketAddress, assetIndex, priceE6: d.markE6, markE6Exact: d.markE6, depth: null, held: true });
  }
  return out;
}
