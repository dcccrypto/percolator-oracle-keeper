/**
 * cross-cluster/market-state.ts
 *
 * Terminal-state decode for a wrapper market account, shared by the push loop,
 * the cranker, the fee jobs and the wind-down (split out of terminal-insurance.ts
 * to keep those modules free of import cycles). Offsets are computed from engine
 * 35ddd692 `MarketGroupV16HeaderAccount` source; see terminal-insurance.ts.
 */
import { V17_MARKET_GROUP_LEN, V17_MARKET_GROUP_OFF } from "@percolatorct/sdk";
import { tileMarketLayout } from "./market-layout.ts";
import type { MarketLayoutId } from "./market-layout.ts";

const WRAPPER_MAGIC = 0x5045_5243_5631_3600n;
const KIND_MARKET = 1;
const KIND_CLOSED_MARKET = 8;

/**
 * Group-header offsets (relative to MARKET_GROUP_OFF) per wrapper VERSION. VERSION 18 = engine 35ddd692
 * `MarketGroupV16HeaderAccount`. VERSION 19 (v2.2, K-2): the embedded `V16ConfigAccount` grew +48 B (band / rent
 * words), so every field after it moves +48: the struct order (engine release/v22-engine-rem 3ce4cbd1
 * src/v16.rs:8930-8976: ... insurance_domain_budget_remaining_total, ..., materialized_portfolio_count, ...,
 * current_slot, 3 x u8, recovery_reason, mode u8, resolved_slot u64, ...) is unchanged and every field is
 * byte-aligned Pod. The VERSION-19 numbers equal the SDK LAYOUT_V22 `group` row (mode 674, materialized 565,
 * budget 509, c_tot 365) and were read off the fresh v2.2 slabs on 2026-10-10 (mode 0, resolved_slot 0, c_tot /
 * materialized / budget consistent with the seed state).
 *
 * VERSION 19 has TWO live market headers and no byte that tells them apart, so the VERSION alone no longer picks the
 * table (audit 1205 C-07: on a 4107-B market `mode` is at +658, so the single 806-byte table read a Resolved market as
 * Live and windDownOnce did nothing; budget / materialized / c_tot were read 16 B late):
 *   variant B  (live 4059-B markets, engine db019142): header 806, mode 674 (GROUP_V19_B)
 *   variant D  (4107-B, engine 514e416d / wrapper 30081c90, tag-126 migrated): header 790, the 16-byte
 *              `public_b_chunk_atoms` config field removed, so every field after the config is -16: mode 658,
 *              resolved_slot 659, materialized 549, budget 493, c_tot 349 (offset_of! on 514e416d) (GROUP_V19_D)
 * The VERSION-19 table is chosen by exact length tiling (market-layout.ts tileMarketLayout: one row, n ==
 * max_market_slots). A VERSION-19 account whose length tiles no row, or is ambiguous, decodes to null (fail closed):
 * never Live, never Resolved.
 */
export interface GroupHeaderOffsets {
  groupOff: number;
  groupLen: number;
  mode: number;
  budgetRemainingTotal: number;
  materializedPortfolioCount: number;
  resolvedSlot: number;
  cTot: number;
}
const GROUP_V18: GroupHeaderOffsets = {
  groupOff: V17_MARKET_GROUP_OFF,
  groupLen: V17_MARKET_GROUP_LEN,
  mode: 626,
  budgetRemainingTotal: 461,
  /** `materialized_portfolio_count` u64. Wrapper tag 41 on a Resolved market requires it to be 0. */
  materializedPortfolioCount: 517,
  /** `resolved_slot` u64: the PDA grace clock. */
  resolvedSlot: 627,
  /** `c_tot` u128. Terminal-flat = materialized == 0 && c_tot == 0. */
  cTot: 317,
};
/** VERSION 19 variant B (engine db019142, live 4059-B markets; also stage A, same 806-byte header). */
export const GROUP_V19_B: GroupHeaderOffsets = Object.freeze({
  groupOff: 592,
  groupLen: 806,
  mode: 674,
  budgetRemainingTotal: 509,
  materializedPortfolioCount: 565,
  resolvedSlot: 675,
  cTot: 365,
});
/** VERSION 19 variant D (engine 514e416d, 4107-B markets): offset_of! MarketGroupV16HeaderAccount. */
export const GROUP_V19_D: GroupHeaderOffsets = Object.freeze({
  groupOff: 592,
  groupLen: 790,
  mode: 658,
  budgetRemainingTotal: 493,
  materializedPortfolioCount: 549,
  resolvedSlot: 659,
  cTot: 349,
});
/** VERSION-19 header table per tiled layout row. A row missing here decodes to null. */
const GROUP_V19_BY_LAYOUT: Readonly<Partial<Record<MarketLayoutId, GroupHeaderOffsets>>> = {
  "v2.2-drift": GROUP_V19_B,
  "v2.2-b": GROUP_V19_B,
  "v2.2-d": GROUP_V19_D,
};
/** Wrapper VERSIONs whose market header this module decodes. */
export const TERMINAL_STATE_VERSIONS: ReadonlySet<number> = new Set([18, 19]);

/**
 * One DataView per buffer instead of one per read (same fix as SDK #451). A DataView over a Uint8Array is a live window
 * (it sees later writes) and a view is rebuilt if the array's length no longer matches (resizable buffers), so caching never changes a result. A
 * one-entry fast path covers the push loop calling the decoders back to back on the same bytes.
 */
const VIEWS = new WeakMap<Uint8Array, DataView>();
let lastBytes: Uint8Array | null = null;
let lastView: DataView | null = null;
function viewOf(d: Uint8Array): DataView {
  if (d === lastBytes && lastView !== null && lastView.byteLength === d.byteLength) return lastView;
  let v = VIEWS.get(d);
  if (v === undefined || v.byteLength !== d.byteLength) {
    v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    VIEWS.set(d, v);
  }
  lastBytes = d;
  lastView = v;
  return v;
}

/** Header VERSION of a wrapper account (magic checked), else null. */
function wrapperVersionOf(d: Uint8Array): number | null {
  if (d.length < 16) return null;
  const v = viewOf(d);
  if (v.getBigUint64(0, true) !== WRAPPER_MAGIC) return null;
  return v.getUint16(8, true);
}

/**
 * The header table for a wrapper market account (magic checked), else null. Never a guess: VERSION 18 has one header;
 * VERSION 19 is chosen by exact length tiling and is null when the length tiles no row (or is ambiguous / truncated).
 */
export function groupOffsetsFor(d: Uint8Array): GroupHeaderOffsets | null {
  const version = wrapperVersionOf(d);
  if (version === 18) return GROUP_V18;
  if (version !== 19) return null;
  const t = tileMarketLayout(d);
  if (!t.ok || t.version !== 19) return null;
  return GROUP_V19_BY_LAYOUT[t.layout.id] ?? null;
}

/**
 * P3 07a1d0eb: on a BOUND vault, tag 78 also runs on a Resolved market that is
 * TERMINAL-FLAT — materialized_portfolio_count == 0 and c_tot == 0 — and the
 * harvested LP fee leg goes to the senior claim (Earn redeem-lock fix). Pure.
 */
export function isTerminalFlat(s: TerminalState | null): boolean {
  return s !== null && s.kind === "resolved" && s.materializedPortfolios === 0n && s.cTot === 0n;
}
const MODE_RESOLVED = 1;


export type TerminalState =
  | { kind: "live"; budget: bigint; materializedPortfolios: bigint }
  | { kind: "resolved"; budget: bigint; materializedPortfolios: bigint; resolvedSlot: bigint; cTot: bigint }
  | { kind: "closed" };

/** True for a market the engine no longer runs: Resolved, or a CloseSlab tombstone. */
export function isTerminalMarket(d: Uint8Array): boolean {
  const s = decodeTerminalState(d);
  return s !== null && s.kind !== "live";
}

function u64(d: Uint8Array, off: number): bigint {
  return viewOf(d).getBigUint64(off, true);
}

/** null: not a VERSION-18/19 wrapper account of kind 1/8, too short, or (VERSION 19) a length that tiles no layout. */
export function decodeTerminalState(d: Uint8Array): TerminalState | null {
  const version = wrapperVersionOf(d);
  if (version === null || !TERMINAL_STATE_VERSIONS.has(version)) return null;
  const kind = d[10];
  // A CloseSlab tombstone is "closed" whatever its length (checked before the header table, as before).
  if (kind === KIND_CLOSED_MARKET) return { kind: "closed" };
  if (kind !== KIND_MARKET) return null;
  const h = groupOffsetsFor(d);
  if (!h) return null;
  const g = h.groupOff;
  if (d.length < g + h.groupLen) return null;
  const off = g + h.budgetRemainingTotal;
  const budget = u64(d, off) | (u64(d, off + 8) << 64n);
  const materializedPortfolios = u64(d, g + h.materializedPortfolioCount);
  return d[g + h.mode] === MODE_RESOLVED
    ? {
        kind: "resolved",
        budget,
        materializedPortfolios,
        resolvedSlot: u64(d, g + h.resolvedSlot),
        cTot: u64(d, g + h.cTot) | (u64(d, g + h.cTot + 8) << 64n),
      }
    : { kind: "live", budget, materializedPortfolios };
}


/** Engine market mode byte (0 Live, 1 Resolved, 2 Recovery) of a VERSION-18/19 kind-1 market; null otherwise. */
export function marketMode(d: Uint8Array): number | null {
  const h = groupOffsetsFor(d);
  if (!h || d[10] !== KIND_MARKET || d.length < h.groupOff + h.groupLen) return null;
  return d[h.groupOff + h.mode];
}

/**
 * True only for a LIVE market. Recovery (mode 2) is not Live: PushAuthMark and the
 * Live-only fee legs (78 unbound, 87) are refused there with EngineLockActive. The
 * expired-bankrupt-close valve (P3 FINAL 58e379f1, upstream 13b3a8b2) moves a Live
 * market to Recovery on ANY crank, and Recovery's own bounded crank step reaches
 * Resolved — so the crank loop keeps cranking Recovery, everything else skips it.
 * An undecodable account is not reported as Live.
 */
export function isLiveMarket(d: Uint8Array): boolean {
  return marketMode(d) === 0;
}

/**
 * Permissionless stale-resolve window (tag 39, ResolveStalePermissionless). The program
 * (d119eebd `oracle_v16::permissionless_stale_matured`) resolves a LIVE market only when
 *   permissionless_resolve_stale_slots != 0
 *   && now_slot - last_good_oracle_slot >= permissionless_resolve_stale_slots
 * (and now_slot >= the engine clock). `last_good_oracle_slot` is advanced by every
 * accepted mark push (handle_push_ewma_mark), so the window only runs while nobody pushes.
 * WrapperConfigV16 sits at abs 16 (check_header, then read_wrapper_config_from_bytes):
 * permissionless_resolve_stale_slots @16+136, last_good_oracle_slot @16+152 — verified on
 * the live SOL/JUP/PENGU v18 bytes (collateral mint @16+32 = DJ54k4wH…, trade fee 30 bps
 * @16+128, last_good_oracle_slot within ~3k slots of the engine clock).
 */
export const CONFIG_OFF = 16;
export const CFG_PERMISSIONLESS_RESOLVE_STALE_SLOTS = 136;
export const CFG_LAST_GOOD_ORACLE_SLOT = 152;

export type StaleResolveWindow =
  | { enabled: false; lastGoodOracleSlot: bigint }
  | { enabled: true; staleSlots: bigint; lastGoodOracleSlot: bigint; remaining: bigint; matured: boolean };

/** Where a v18 LIVE market stands against tag 39 at `chainSlot`; null when not a Live v18 market. */
export function staleResolveWindow(d: Uint8Array, chainSlot: bigint): StaleResolveWindow | null {
  if (!isLiveMarket(d)) return null;
  const staleSlots = u64(d, CONFIG_OFF + CFG_PERMISSIONLESS_RESOLVE_STALE_SLOTS);
  const lastGoodOracleSlot = u64(d, CONFIG_OFF + CFG_LAST_GOOD_ORACLE_SLOT);
  if (staleSlots === 0n) return { enabled: false, lastGoodOracleSlot };
  const elapsed = chainSlot > lastGoodOracleSlot ? chainSlot - lastGoodOracleSlot : 0n;
  const remaining = elapsed >= staleSlots ? 0n : staleSlots - elapsed;
  return { enabled: true, staleSlots, lastGoodOracleSlot, remaining, matured: remaining === 0n };
}
