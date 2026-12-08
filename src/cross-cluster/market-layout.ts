/**
 * cross-cluster/market-layout.ts
 *
 * THE table of market-account layouts the cranker / sweep can read. Every byte
 * offset used by positioned-refresh.ts and positioned-sweep.ts is derived from
 * a row here; when a layout moves, this file is the single place to update.
 *
 * A market account is
 *   [wrapper header + config: groupOff][engine group header: headerLen]
 *   [asset slot x max_market_slots], slot = [wrapper oracle block: wrapperLen][engine slot: engineSlotLen]
 * so its length is `groupOff + headerLen + n * (wrapperLen + engineSlotLen)`.
 * The layout is detected from that length, `max_market_slots` (same absolute
 * offset in every known layout) AND the wrapper header VERSION (u16 at byte 8).
 * The version is required because lengths collide: Wave B without the drift
 * tail is 1398 + 2437 = 3835 bytes for one slot, exactly the v2.1-drift length
 * (1350 + 2485). A length-only match would decode such an account with v2.1
 * offsets, 48 bytes off.
 *
 * Rows and where their numbers come from:
 *   v2.1-legacy  deployed devnet program (wrapper 7c906e45 / engine 35ddd692). The offsets the
 *                keeper has used since 2026-09-28, cross-checked against live account bytes.
 *   v2.1-drift   fix/v21-funding-scale (engine 3b02ff24..89403177, wrapper eae0cce7): two 80-byte
 *                KfDriftSideV16Account blocks appended to every engine slot.
 *   v2.2-drift   Wave B (band + holding rent) + the drift tail. Probed with core::mem::offset_of!
 *                against a copy of engine `release/v22-engine` @ ee05b125 (which contains BOTH
 *                #279 Wave B and #277 funding-scale): header 806, engine slot 1573, leg 185.
 *                The wrapper-side lengths (592 / 1024) are unchanged on feat/v22-wave-b. Marked
 *                provisional: the wrapper release branch had not merged Wave B at probe time
 *                and the engine header has already grown twice (790 -> 798 -> 806).
 *
 *   v2.2-b       VARIANT B, the v2.2 LAUNCH CANDIDATE (wrapper release/v22-wrapper-rem 8fac24e8 on engine
 *                release/v22-engine-rem ccc3fda4: per-leg K/F remainders + the second 32 B slot tail + #287's third, the
 *                provider-principal mirror: slot 2,661, engine slot 1,637).
 *                Every geometry number is READ FROM the SDK's VERSION-keyed LAYOUT_V22 (percolator-sdk#406),
 *                not typed here; only the in-slot drift-tail offsets (which the SDK table does not carry) are
 *                keeper-side, and `rowAgreesWithSdk` fails the row closed if the two ever disagree.
 *   v2.2-drift   (stage A) the earlier v2.2 numbers, kept so a stage-A account is still READ loudly rather than
 *                mis-decoded; its portfolios are 10,091 B which the SDK parser (VERSION 19 = variant B) refuses,
 *                so the cranker reports it "unsupported" (see layoutHealthFor).
 *
 *   v2.2-d       VARIANT D, engine 514e416d / wrapper 30081c90 (feat/v22-rc23 @ ed787e6d; the tag-126 migrator
 *                `migrate_market_4107` rewrites a live 4059-B variant-B market into this layout). Still VERSION 19.
 *                Header 790 (the 16-byte `public_b_chunk_atoms` config field is gone: everything after the config
 *                moves -16, e.g. mode 674 -> 658), engine slot 1,701 (AssetState 659: `raw_basis_sum_{long,short}_q`
 *                +32 after `oi_eff_short_q`, so every later AssetState / slot field moves +32; and
 *                `provider_protection_floor_{long,short}_num` +32 appended last). Cap-1 account 592 + 790 + 2,725 = 4,107.
 *                Every number below is KEEPER-SIDE and AUTHORITATIVE, taken with core::mem::offset_of! / size_of
 *                against engine 514e416d (and db019142 for the B cross-check), then verified against the six real
 *                live 4059-B fixtures and their migrated 4107-B bytes (market-layout-4107.test.ts).
 *                SDK PIN GAP: the pinned @percolatorct/sdk (d13e1a48, "9.0.0-candidate") only has variant B for
 *                VERSION 19. Variant D landed in percolator-sdk #752 (d0d490b3, feat/v22-sdk-growth) which is not a
 *                published release the keeper pins, so `rowAgreesWithSdk` checks the D row only on the fields the
 *                pinned SDK's VERSION-19 table shares with D (group offset, wrapper slot, portfolio length / leg),
 *                and checks the full geometry once the SDK exports `LAYOUT_V22_ROWS.variantD`.
 *                The v2.2 layer (v22/market.ts, push-deadline, lp-cert-liveness, liquidation, creator payout, growth / depth,
 *                hedged lockout) drives D like B: its extra offsets come from `v22LayerFor(row)` (V22_B_LAYER / V22_D_LAYER).
 *
 * Same-VERSION length collisions (B_n = 1398 + 2661 n, D_m = 1382 + 2725 m, stage A 1398 + 2597 n; v2.1 legacy
 * 1350 + 2325 n vs v2.1 drift 1350 + 2485 m) exist only at hundreds or thousands of slots (B n=2044 == D m=1996,
 * 5,440,482 B). `max_market_slots` would tell them apart, but by decision such a length is REFUSED as ambiguous
 * (AMBIGUOUS_ROW): two rows tiling the same byte count means one of them is being read at the wrong offsets if the
 * header word is ever wrong, and no real market is near that size. A length that tiles one row with a slot count
 * different from `max_market_slots` (a truncated / sliced read of a multi-slot account) is refused too, rather than
 * re-tiled as another row with a different n (the multi-slot-B-read-as-D bug of the blocked app PR).
 *
 * SOUND ONLY ON FULL-ACCOUNT BYTES (pr526-blind N1). The tiler sees a length, not the account: a PREFIX of a longer row that
 * happens to equal a shorter row's length with the SAME n is accepted as that shorter row. Real cases: a 4107-B variant-D
 * account read through a 4059-byte slice tiles as variant B with n = 1 (a Resolved D then decodes "live": mode read at 674,
 * not 658), and a 5-slot B read through 1398 + 5 * 2597 = 14,383 bytes tiles as stage A with n = 5. No header field can
 * tell a slice from an account, so the guarantee is enforced at the READ: every market account the keeper decodes is
 * fetched whole (getAccountInfo / getMultipleAccountsInfo / getProgramAccounts without `dataSlice`), and
 * no-market-dataslice.test.ts fails the build if a new `dataSlice` appears outside its reviewed allowlist (none of which
 * feeds a market decoder).
 *
 * Detection never guesses: a length that matches no row is "unknown", and the
 * caller must report the market unhealthy (see recovery-cranker.ts), not fall
 * back to another layout's behaviour. Before any row is tried the header VERSION must be one the pinned SDK has a
 * table for (LAYOUTS_BY_VERSION); a refusal is counted in layout-guard-metrics.ts and surfaces
 * in /health as `layoutGuard`, never as a silent fallback.
 */
import * as sdkModule from "@percolatorct/sdk";
import { ASSET_GROWTH_LEN, LAYOUTS_BY_VERSION, LAYOUT_V22_VARIANT_B, decodeAssetGrowthRecordV19, decodeAssetGrowthV19 } from "@percolatorct/sdk";
import type { AssetGrowthV19, LayoutTable } from "@percolatorct/sdk";
import { noteLayoutGuardRefusal } from "./layout-guard-metrics.ts";

/** KfDriftSideV16Account field offsets (identical wherever the tail exists). */
export const KF_DRIFT_FIELDS = {
  len: 80,
  genEpoch: 0,
  laggardCount: 8,
  driftGen: 16,
  driftPrior: 32,
  staleWeight: 48,
  laggardWeight: 64,
} as const;

export type MarketLayoutId = "v2.1-legacy" | "v2.1-drift" | "v2.2-drift" | "v2.2-b" | "v2.2-d";

export interface MarketLayout {
  id: MarketLayoutId;
  /** True while the numbers may still move (not yet a merged, deployed program). */
  provisional: boolean;
  /** Where the numbers were taken from. */
  source: string;
  /** Wrapper `constants::VERSION` stored in the account header (u16 LE at byte 8). */
  wrapperVersion: number;
  /** HEADER_LEN + WRAPPER_CONFIG_LEN: start of the engine group header. */
  groupOff: number;
  /** size_of::<MarketGroupV16HeaderAccount>(). */
  headerLen: number;
  /** ASSET_ORACLE_WRAPPER_LEN: wrapper oracle block in front of each engine slot. */
  wrapperLen: number;
  /** size_of::<EngineAssetSlotV16Account>(). */
  engineSlotLen: number;
  /** wrapperLen + engineSlotLen. */
  slotStride: number;
  /** Portfolio account length this program creates, and its leg size. */
  portfolioAccountLen: number;
  portfolioLegLen: number;
  /**
   * True when the group header and AssetStateV16 prefix match v2.1, i.e. the
   * keeper's other v2.1 decoders (liveness-repair.ts, adl-state.ts, ...) read
   * the right bytes. They are skipped on a layout where this is false.
   */
  v21Decoders: boolean;
  /** Offsets relative to `groupOff`. */
  header: {
    maxMarketSlots: number;
    maxAccrualDtSlots: number;
    insurance: number;
    sourceInsuranceReservedTotal: number;
    currentSlot: number;
    lossStaleActive: number;
  };
  /** Offsets relative to the engine slot base (AssetStateV16Account is its first field). */
  asset: {
    lifecycle: number;
    /**
     * GH#172: `raw_oracle_target_price` — the engine's copy of the oracle profile's target as of the
     * last accrual crank (a push writes only the profile), as opposed to `effectivePrice`, the walked
     * mark that lags it further by the per-slot step cap. The circuit breaker's cold-start seed reads
     * the profile and falls back to this field only while the profile holds 0 (push-deadline.ts), the
     * wrapper's own `lev_target_price` order.
     */
    rawOracleTargetPrice: number;
    effectivePrice: number;
    slotLast: number;
    kfEpochLong: number;
    kfEpochShort: number;
    oiEffLong: number;
    oiEffShort: number;
    storedPosLong: number;
    storedPosShort: number;
    staleLong: number;
    staleShort: number;
    pendingOblLong: number;
    pendingOblShort: number;
    lossWeightSumLong: number;
    lossWeightSumShort: number;
    modeLong: number;
    modeShort: number;
  };
  /** Engine-slot fields after the asset state, relative to the engine slot base. */
  slot: {
    insBudgetLong: number;
    insBudgetShort: number;
    insSpentLong: number;
    insSpentShort: number;
    barrierLong: number;
    barrierShort: number;
    /** InsuranceCreditReservationV16Account; insurance_credit_reserved_num u128 is its first field. */
    insReservationLong: number;
    insReservationShort: number;
    /** kf_drift_long / kf_drift_short; null = this layout has no drift tail (no sweep, no coverage). */
    driftLong: number | null;
    driftShort: number | null;
    /**
     * backing_long / backing_short (BackingBucketV16Account). Keeper-side only where the pinned SDK has no table for the
     * layout (variant D); absent = read the SDK's VERSION table (liveness-repair.ts livenessOffsetsFor).
     */
    backingLong?: number;
    backingShort?: number;
  };
}

/** AssetStateV16Account prefix: unchanged from v2.1 through v2.2 (Wave B appends after mode_short). */
const ASSET_V21 = {
  lifecycle: 16,
  // AssetStateV16Account: market_id 0..8, retired_slot 8..16, lifecycle 16, then the two prices.
  rawOracleTargetPrice: 17,
  effectivePrice: 25,
  slotLast: 41,
  kfEpochLong: 145,
  kfEpochShort: 153,
  oiEffLong: 289,
  oiEffShort: 305,
  storedPosLong: 321,
  storedPosShort: 329,
  staleLong: 337,
  staleShort: 345,
  pendingOblLong: 353,
  pendingOblShort: 361,
  lossWeightSumLong: 369,
  lossWeightSumShort: 385,
  modeLong: 513,
  modeShort: 514,
} as const;

const HEADER_V21 = {
  maxMarketSlots: 34,
  maxAccrualDtSlots: 150,
  insurance: 301,
  sourceInsuranceReservedTotal: 445,
  currentSlot: 613,
  lossStaleActive: 623,
} as const;

/** v2.1 engine slot after the 515-byte asset state. */
const SLOT_V21 = {
  insBudgetLong: 515,
  insBudgetShort: 531,
  insSpentLong: 547,
  insSpentShort: 563,
  barrierLong: 579,
  barrierShort: 587,
  insReservationLong: 1157,
  insReservationShort: 1229,
} as const;

/**
 * AssetStateV16Account of engine 514e416d (variant D): the v2.1 prefix up to `oi_eff_short_q` (305), then
 * `raw_basis_sum_long_q` 321 / `raw_basis_sum_short_q` 337 (new), so everything from `stored_pos_count_long` on is +32.
 * offset_of! on 514e416d: stored_pos 353/361, stale 369/377, pending_obligation 385/393, loss_weight_sum 401/417,
 * mode_long 545, mode_short 546; size_of = 659.
 */
const ASSET_V22_D = {
  lifecycle: 16,
  rawOracleTargetPrice: 17,
  effectivePrice: 25,
  slotLast: 41,
  kfEpochLong: 145,
  kfEpochShort: 153,
  oiEffLong: 289,
  oiEffShort: 305,
  storedPosLong: 353,
  storedPosShort: 361,
  staleLong: 369,
  staleShort: 377,
  pendingOblLong: 385,
  pendingOblShort: 393,
  lossWeightSumLong: 401,
  lossWeightSumShort: 417,
  modeLong: 545,
  modeShort: 546,
} as const;

/** Engine 514e416d header length / engine slot / asset state (size_of!). */
export const VARIANT_D_GEOMETRY = { headerLen: 790, engineSlotLen: 1701, assetStateLen: 659, wrapperLen: 1024, groupOff: 592 } as const;

/**
 * The variant-D row. Keeper-side and authoritative (see the SDK PIN GAP note above): offset_of! on engine 514e416d
 * MarketGroupV16HeaderAccount / EngineAssetSlotV16Account, relative to the group base / engine slot base.
 */
export const V22_VARIANT_D_ROW: MarketLayout = {
  id: "v2.2-d",
  provisional: true,
  source: "offset_of! probe of engine 514e416d (wrapper 30081c90 / percolator-prog ed787e6d migrate_market_4107); keeper-side, SDK pin has no variant D",
  wrapperVersion: 19,
  groupOff: VARIANT_D_GEOMETRY.groupOff,
  headerLen: VARIANT_D_GEOMETRY.headerLen,
  wrapperLen: VARIANT_D_GEOMETRY.wrapperLen,
  engineSlotLen: VARIANT_D_GEOMETRY.engineSlotLen,
  slotStride: VARIANT_D_GEOMETRY.wrapperLen + VARIANT_D_GEOMETRY.engineSlotLen,
  // Portfolio unchanged from variant B: engine PortfolioAccountV16Account 10,463 / PortfolioLegV16Account 217 in both
  // db019142 and 514e416d (size_of!), wrapper portfolio account 10,607 (= SDK #752 variant D portfolio).
  portfolioAccountLen: 10607,
  portfolioLegLen: 217,
  v21Decoders: false,
  header: {
    maxMarketSlots: 34, // config @32 + max_market_slots @2: inside the config, before the removed field
    maxAccrualDtSlots: 150, // config @32 + 118: before the removed field too
    insurance: 333,
    sourceInsuranceReservedTotal: 477,
    currentSlot: 645,
    lossStaleActive: 655,
  },
  asset: ASSET_V22_D,
  slot: {
    insBudgetLong: 659,
    insBudgetShort: 675,
    insSpentLong: 691,
    insSpentShort: 707,
    barrierLong: 723,
    barrierShort: 731,
    insReservationLong: 1301,
    insReservationShort: 1373,
    driftLong: 1445,
    driftShort: 1525,
    // offset_of! 514e416d: source_credit_long 739 (B 707), backing_long 1107 / backing_short 1204 (B 1075 / 1172).
    backingLong: 1107,
    backingShort: 1204,
  },
};

/**
 * Variant-D band / rent config words, relative to the GROUP base (offset_of! 514e416d: config @32 + V16ConfigAccount
 * field). The 16-byte `public_b_chunk_atoms` field sits before them, so each is -16 vs variant B (v22/market.ts
 * V22_CONFIG_OFF: 281 / 289 / 297 / 305).
 */
export const V22_D_CONFIG_OFF = { bandBps: 265, bandMaxEpochSlots: 273, bandMaxPinSlots: 281, rentMaxE9PerSlot: 289, bandMaxPositionsPerSide: 297, bandMinLegNotional: 305 } as const;

/**
 * Variant-B band / rent config words, relative to the GROUP base (config @32 + V16ConfigAccount field; offset_of! on engine
 * db019142: band_bps 249 .. band_min_leg_notional 289). These are the numbers the keeper has always used on a 4059-B market
 * (re-exported unchanged as v22/market.ts `V22_CONFIG_OFF`).
 */
export const V22_B_CONFIG_OFF = { bandBps: 281, bandMaxEpochSlots: 289, bandMaxPinSlots: 297, rentMaxE9PerSlot: 305, bandMaxPositionsPerSide: 313, bandMinLegNotional: 321 } as const;

/**
 * AssetStateV16Account band / rent words, relative to the ENGINE SLOT base (the asset state is the slot's first field).
 * Variant B (db019142, asset state 627 B): band_anchor_price 515 .. rent_unrouted_atoms 611 (re-exported unchanged as
 * v22/market.ts `V22_ASSET_BAND_OFF`). Variant D (514e416d, asset state 659 B): every word +32, because
 * `raw_basis_sum_{long,short}_q` (32 B) sit before them: band_anchor_price 547 .. rent_unrouted_atoms 643.
 */
export const V22_B_ASSET_BAND_OFF = { anchorPrice: 515, anchorSlot: 523, epoch: 531, uncertifiedLong: 539, uncertifiedShort: 547, liqPendingLong: 555, liqPendingShort: 563, pinSinceSlot: 571, rentIndexLong: 579, rentIndexShort: 595, rentUnrouted: 611 } as const;
export const V22_D_ASSET_BAND_OFF = { anchorPrice: 547, anchorSlot: 555, epoch: 563, uncertifiedLong: 571, uncertifiedShort: 579, liqPendingLong: 587, liqPendingShort: 595, pinSinceSlot: 603, rentIndexLong: 611, rentIndexShort: 627, rentUnrouted: 643 } as const;

export type V22ConfigOffsets = { readonly [K in keyof typeof V22_B_CONFIG_OFF]: number };
export type V22AssetBandOffsets = { readonly [K in keyof typeof V22_B_ASSET_BAND_OFF]: number };

/**
 * The v2.2 layer's offsets for ONE tiled row: everything the v2.2 crankers (v22/market.ts band / rent, push-deadline pins,
 * lp-cert-liveness, v22/liquidation margin, creator payout cap, hedged lockout) read beyond the generic MarketLayout fields.
 * Selected by the DETECTED ROW (tileMarketLayout / detectLayout), never by the header VERSION alone: B and D are both
 * VERSION 19.
 */
export interface V22LayerOffsets {
  /** Band / rent config words, group-relative. */
  config: V22ConfigOffsets;
  /** `min_nonzero_mm_req` (u128) / `maintenance_margin_bps` (u64), group-relative (config @32 + 6 / + 54: before the field D removed). */
  margin: { minNonzeroMmReq: number; maintenanceMarginBps: number };
  /** Asset band / rent words, engine-slot-relative. */
  assetBand: V22AssetBandOffsets;
  /** `a_long` / `a_short` (u128), engine-slot-relative (unchanged prefix: 49 / 65 in B and D). */
  assetA: { aLong: number; aShort: number };
  /** Engine header money words, group-relative (u128): `vault`, `insurance`, `source_insurance_credit_reserved_total_atoms`, `insurance_domain_budget_remaining_total`. */
  money: { vault: number; insurance: number; sourceInsuranceReservedTotal: number; budgetRemainingTotal: number };
  /** Wrapper oracle block: `AssetGrowthV19` record offset inside the per-asset wrapper slot (wrapper side unchanged B -> D). */
  wrapperGrowth: number;
}

/** Variant B (4059-B): offset_of! engine db019142 (header 806 / slot 1637 / asset 627). */
export const V22_B_LAYER: V22LayerOffsets = {
  config: V22_B_CONFIG_OFF,
  margin: { minNonzeroMmReq: 38, maintenanceMarginBps: 86 },
  assetBand: V22_B_ASSET_BAND_OFF,
  assetA: { aLong: 49, aShort: 65 },
  money: { vault: 333, insurance: 349, sourceInsuranceReservedTotal: 493, budgetRemainingTotal: 509 },
  wrapperGrowth: LAYOUT_V22_VARIANT_B.wrapperSlot.growth,
};

/** Variant D (4107-B): offset_of! engine 514e416d (header 790 / slot 1701 / asset 659). */
export const V22_D_LAYER: V22LayerOffsets = {
  config: V22_D_CONFIG_OFF,
  margin: { minNonzeroMmReq: 38, maintenanceMarginBps: 86 },
  assetBand: V22_D_ASSET_BAND_OFF,
  assetA: { aLong: 49, aShort: 65 },
  money: { vault: 317, insurance: 333, sourceInsuranceReservedTotal: 477, budgetRemainingTotal: 493 },
  // The tag-126 migrator rewrites ONLY engine bytes (group header -16, asset state +32, slot tail +32); the 1,024-byte wrapper
  // oracle block in front of each engine slot is byte-identical, so the growth record sits at the same in-block offset.
  wrapperGrowth: LAYOUT_V22_VARIANT_B.wrapperSlot.growth,
};

/**
 * The v2.2-layer offsets of a DETECTED row (B or D), null for every other row (v2.1, stage A): the caller then refuses /
 * skips, it never falls back to B's numbers.
 */
export function v22LayerFor(layout: Pick<MarketLayout, "id"> | null | undefined): V22LayerOffsets | null {
  if (!layout) return null;
  if (layout.id === "v2.2-b") return V22_B_LAYER;
  if (layout.id === "v2.2-d") return V22_D_LAYER;
  return null;
}

/** True for a row the v2.2 layer drives (variant B or variant D). */
export function isV22LayerRow(layout: Pick<MarketLayout, "id"> | null | undefined): boolean {
  return v22LayerFor(layout) !== null;
}

/** Absolute offset of asset `assetIndex`'s wrapper oracle block (the per-asset slot start). */
export function wrapperSlotBase(l: MarketLayout, assetIndex = 0): number {
  return l.groupOff + l.headerLen + assetIndex * l.slotStride;
}

export const MARKET_LAYOUTS: ReadonlyArray<MarketLayout> = [
  {
    id: "v2.1-legacy",
    provisional: false,
    source: "deployed devnet wrapper 7c906e45 / engine 35ddd692 (live account bytes)",
    wrapperVersion: 18,
    groupOff: 592,
    headerLen: 758,
    wrapperLen: 1024,
    engineSlotLen: 1301,
    slotStride: 2325,
    portfolioAccountLen: 9563,
    portfolioLegLen: 152,
    v21Decoders: true,
    header: HEADER_V21,
    asset: ASSET_V21,
    slot: { ...SLOT_V21, driftLong: null, driftShort: null },
  },
  {
    id: "v2.1-drift",
    provisional: false,
    source: "engine 3b02ff24..89403177 (#277) / wrapper eae0cce7 (#528)",
    wrapperVersion: 18,
    groupOff: 592,
    headerLen: 758,
    wrapperLen: 1024,
    engineSlotLen: 1461,
    slotStride: 2485,
    portfolioAccountLen: 9563,
    portfolioLegLen: 152,
    v21Decoders: true,
    header: HEADER_V21,
    asset: ASSET_V21,
    slot: { ...SLOT_V21, driftLong: 1301, driftShort: 1381 },
  },
  {
    id: "v2.2-drift",
    provisional: true,
    source: "offset_of! probe of engine release/v22-engine @ ee05b125 (Wave B #279 + funding-scale #277); wrapper lens from feat/v22-wave-b",
    // Wave B bumps VERSION 18 -> 19 (feat/v22-wave-b). The ledger notes another wave may take 20:
    // a v2.2 market with a different VERSION is "unknown" (loud) until this row is updated.
    wrapperVersion: 19,
    groupOff: 592,
    headerLen: 806,
    wrapperLen: 1024,
    engineSlotLen: 1573,
    slotStride: 2597,
    portfolioAccountLen: 10091,
    portfolioLegLen: 185,
    v21Decoders: false,
    // V16ConfigAccount +48 B (band_bps .. band_min_leg_notional): everything after the config moves.
    header: {
      maxMarketSlots: 34,
      maxAccrualDtSlots: 150,
      insurance: 349,
      sourceInsuranceReservedTotal: 493,
      currentSlot: 661,
      lossStaleActive: 671,
    },
    // AssetStateV16 +112 B (8 band u64 + 3 rent u128) appended after mode_short: prefix unchanged.
    asset: ASSET_V21,
    slot: {
      insBudgetLong: 627,
      insBudgetShort: 643,
      insSpentLong: 659,
      insSpentShort: 675,
      barrierLong: 691,
      barrierShort: 699,
      insReservationLong: 1269,
      insReservationShort: 1341,
      driftLong: 1413,
      driftShort: 1493,
    },
  },
  // Built from the NAMED variant-B table, not the `LAYOUT_V22` alias: SDK #752 moves that alias to variant D, and
  // a row labelled v2.2-b must keep B's numbers whatever the alias points at.
  v22VariantBRow(LAYOUT_V22_VARIANT_B),
  V22_VARIANT_D_ROW,
];


/**
 * The variant-B row, derived from the SDK's LAYOUT_V22 table so the geometry has ONE source. Only the drift-tail
 * offsets (the #277 funding tail sits at the END of the engine slot, before #282 (32 B) and #287 (32 B) tails, so they equal
 * stage A's) and the header words the SDK table does not carry (`max_accrual_dt_slots`, `loss_stale_active`)
 * are keeper-side; they are unchanged from stage A (a header +48 B config growth moves neither relative to
 * the group base, because the config sits BEFORE them and the SDK `group.insurance` already includes it).
 */
export function v22VariantBRow(t: LayoutTable): MarketLayout {
  return {
    id: "v2.2-b",
    provisional: t.status === "PROVISIONAL",
    source: `SDK LAYOUT_V22 "${t.name}": ${t.source}`,
    wrapperVersion: t.version,
    groupOff: t.marketGroupOff,
    headerLen: t.marketGroupLen,
    wrapperLen: t.wrapperSlotLen,
    engineSlotLen: t.engineSlotLen,
    slotStride: t.assetSlotStride,
    portfolioAccountLen: t.portfolio.accountLen,
    portfolioLegLen: t.portfolio.legStride,
    v21Decoders: false,
    header: {
      maxMarketSlots: 34,
      maxAccrualDtSlots: 150,
      insurance: t.group.insurance,
      sourceInsuranceReservedTotal: t.group.sourceInsuranceCreditReservedTotalAtoms,
      currentSlot: t.group.currentSlot,
      lossStaleActive: 671,
    },
    asset: ASSET_V21,
    slot: {
      insBudgetLong: t.engineSlot.insuranceDomainBudgetLong,
      insBudgetShort: t.engineSlot.insuranceDomainBudgetShort,
      insSpentLong: t.engineSlot.insuranceDomainSpentLong,
      insSpentShort: t.engineSlot.insuranceDomainSpentShort,
      barrierLong: 691,
      barrierShort: 699,
      insReservationLong: t.engineSlot.insuranceReservationLong,
      insReservationShort: t.engineSlot.insuranceReservationShort,
      driftLong: 1413,
      driftShort: 1493,
    },
  };
}

/**
 * True when the keeper row and the SDK table of the row's VERSION agree on the geometry both carry
 * (group offset, header length, wrapper-slot length; the whole stride / portfolio / leg for the variant-B row).
 * A disagreement means the SDK pin moved under the keeper: the row is refused, loudly.
 */
export function rowAgreesWithSdk(
  l: MarketLayout,
  sdk: ReadonlyMap<number, LayoutTable> = LAYOUTS_BY_VERSION,
  sdkVariantD: LayoutTable | null = sdkVariantDTable(),
): string | null {
  const t = sdk.get(l.wrapperVersion);
  if (!t) return `SDK has no layout for VERSION ${l.wrapperVersion}`;
  const diffs: string[] = [];
  const cmp = (name: string, a: number, b: number) => {
    if (a !== b) diffs.push(`${name} keeper ${a} != SDK ${b}`);
  };
  if (l.id === "v2.2-d") {
    // SDK PIN GAP: the pinned SDK's VERSION-19 table is variant B (header 806 / stride 2661), so the D row cannot be
    // compared with it on header / stride (that would refuse every 4107-B market). It IS compared on what B and D
    // share; and on the full geometry as soon as the pinned SDK exports a variant-D table (percolator-sdk #752).
    const full = sdkVariantD ?? null;
    const ref = full ?? t;
    cmp("groupOff", l.groupOff, ref.marketGroupOff);
    cmp("wrapperLen", l.wrapperLen, ref.wrapperSlotLen);
    cmp("portfolioAccountLen", l.portfolioAccountLen, ref.portfolio.accountLen);
    cmp("portfolioLegLen", l.portfolioLegLen, ref.portfolio.legStride);
    if (full) {
      cmp("headerLen", l.headerLen, full.marketGroupLen);
      cmp("slotStride", l.slotStride, full.assetSlotStride);
      cmp("engineSlotLen", l.engineSlotLen, full.engineSlotLen);
      cmp("insurance", l.header.insurance, full.group.insurance);
      cmp("currentSlot", l.header.currentSlot, full.group.currentSlot);
      cmp("insBudgetLong", l.slot.insBudgetLong, full.engineSlot.insuranceDomainBudgetLong);
      cmp("insReservationLong", l.slot.insReservationLong, full.engineSlot.insuranceReservationLong);
    }
    return diffs.length === 0 ? null : diffs.join("; ");
  }
  cmp("groupOff", l.groupOff, t.marketGroupOff);
  cmp("headerLen", l.headerLen, t.marketGroupLen);
  cmp("wrapperLen", l.wrapperLen, t.wrapperSlotLen);
  if (l.id === "v2.2-b") {
    cmp("slotStride", l.slotStride, t.assetSlotStride);
    cmp("portfolioAccountLen", l.portfolioAccountLen, t.portfolio.accountLen);
    cmp("portfolioLegLen", l.portfolioLegLen, t.portfolio.legStride);
  }
  return diffs.length === 0 ? null : diffs.join("; ");
}

/**
 * The pinned SDK's variant-D table, if it has one (percolator-sdk #752 `LAYOUT_V22_ROWS.variantD` /
 * `LAYOUT_V22_VARIANT_D`). null on the current pin (d13e1a48), which is the documented SDK pin gap.
 */
export function sdkVariantDTable(mod: Record<string, unknown> = sdkModule as unknown as Record<string, unknown>): LayoutTable | null {
  const rows = mod.LAYOUT_V22_ROWS as { variantD?: LayoutTable } | undefined;
  const t = rows?.variantD ?? (mod.LAYOUT_V22_VARIANT_D as LayoutTable | undefined);
  return t ?? null;
}

/**
 * Portfolio account lengths the pinned SDK parser decodes (VERSION 18 = 9,563 B, VERSION 19 = 10,607 B).
 * A portfolio of any other length is not read: the keeper never hand-rolls leg offsets.
 */
export const SDK_PORTFOLIO_LENS: ReadonlySet<number> = new Set([...LAYOUTS_BY_VERSION.values()].map((t) => t.portfolio.accountLen));

export function layoutById(id: MarketLayoutId): MarketLayout {
  const l = MARKET_LAYOUTS.find((x) => x.id === id);
  if (!l) throw new Error(`no market layout "${id}"`);
  return l;
}

/** Absolute offset of the first asset slot. */
export function assetSlotsOff(l: MarketLayout): number {
  return l.groupOff + l.headerLen;
}

/** Absolute offset of the engine slot of `assetIndex`. */
export function engineSlotBase(l: MarketLayout, assetIndex = 0): number {
  return assetSlotsOff(l) + assetIndex * l.slotStride + l.wrapperLen;
}

/** Account length of a market with `slots` asset slots. */
export function marketAccountLen(l: MarketLayout, slots: number): number {
  return assetSlotsOff(l) + slots * l.slotStride;
}

/** Wrapper account header: VERSION u16 LE at byte 8 (after the 8-byte magic). */
export const ABS_WRAPPER_VERSION = 8;

/** `max_market_slots` sits at the same absolute offset in every known layout (asserted by a test). */
export const ABS_MAX_MARKET_SLOTS = MARKET_LAYOUTS[0].groupOff + MARKET_LAYOUTS[0].header.maxMarketSlots;

export type LayoutDetection =
  | { known: true; layout: MarketLayout; slots: number }
  | { known: false; accountLen: number; slots: number | null; version: number | null; reason: string };

/** The strides the keeper knows, for the error message of an unknown layout. */
export function knownStrides(): string {
  return MARKET_LAYOUTS.map((l) => `${l.id}=v${l.wrapperVersion}:${assetSlotsOff(l)}+n*${l.slotStride}`).join(", ");
}

/** Slot count `len` tiles for row `l` (`groupOff + headerLen + n * slotStride`, n >= 1), else null. */
export function tiledSlots(l: MarketLayout, len: number): number | null {
  const rest = len - assetSlotsOff(l);
  if (rest <= 0 || rest % l.slotStride !== 0) return null;
  return rest / l.slotStride;
}

/** Solana MAX_PERMITTED_DATA_LENGTH: no market account can be longer, so collisions beyond it are moot. */
export const MAX_ACCOUNT_LEN = 10 * 1024 * 1024;

export type LayoutTile =
  | { ok: true; layout: MarketLayout; slots: number; version: number }
  | { ok: false; code: "TOO_SHORT" | "ZERO_SLOTS" | "NO_ROW_FOR_LENGTH" | "AMBIGUOUS_ROW" | "SLOT_COUNT_MISMATCH"; version: number | null; slots: number | null; reason: string };

/**
 * PURE length tiling (no metrics, no SDK check): the one row of the header VERSION whose
 * `groupOff + headerLen + n * slotStride` equals the account length, with n == `max_market_slots`.
 *  - length tiles no row of the VERSION                      -> NO_ROW_FOR_LENGTH
 *  - length tiles 2+ rows of the VERSION (for any n)          -> AMBIGUOUS_ROW (refused even if max_market_slots
 *    would pick one: see the collision note at the top of this file)
 *  - length tiles one row but with n != max_market_slots      -> SLOT_COUNT_MISMATCH (a truncated / sliced read whose
 *    length tiles a row with a DIFFERENT n is refused)
 * Precondition: `data` is the WHOLE account (see "SOUND ONLY ON FULL-ACCOUNT BYTES" at the top of this file): a slice that
 * equals a shorter row's length with the same n tiles as that row, and nothing in the bytes can detect it.
 * market-state.ts uses this directly (it must not count guard refusals on every decode); detectLayout wraps it.
 */
export function tileMarketLayout(data: Uint8Array, rows: ReadonlyArray<MarketLayout> = MARKET_LAYOUTS): LayoutTile {
  if (data.length < ABS_MAX_MARKET_SLOTS + 4) {
    return { ok: false, code: "TOO_SHORT", version: null, slots: null, reason: `length ${data.length}: account too short for a market group header` };
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = view.getUint16(ABS_WRAPPER_VERSION, true);
  const n = view.getUint32(ABS_MAX_MARKET_SLOTS, true);
  if (n === 0) return { ok: false, code: "ZERO_SLOTS", version, slots: 0, reason: `length ${data.length}: max_market_slots is 0` };
  const tiles = rows
    .filter((l) => l.wrapperVersion === version)
    .map((l) => ({ l, m: tiledSlots(l, data.length) }))
    .filter((x): x is { l: MarketLayout; m: number } => x.m !== null);
  if (tiles.length === 0) {
    return {
      ok: false,
      code: "NO_ROW_FOR_LENGTH",
      version,
      slots: n,
      reason: `length ${data.length} with VERSION ${version}, max_market_slots=${n} matches no known layout (${knownStrides()})`,
    };
  }
  if (tiles.length > 1) {
    return {
      ok: false,
      code: "AMBIGUOUS_ROW",
      version,
      slots: n,
      reason: `length ${data.length} with VERSION ${version} is ambiguous between ${tiles.map((t) => `${t.l.id} (${t.m} slots)`).join(" / ")}; refusing to pick one`,
    };
  }
  const [{ l, m }] = tiles;
  if (m !== n) {
    return {
      ok: false,
      code: "SLOT_COUNT_MISMATCH",
      version,
      slots: n,
      reason: `length ${data.length} with VERSION ${version} tiles ${l.id} with ${m} slots but max_market_slots=${n} (truncated or mis-sized read); refusing`,
    };
  }
  return { ok: true, layout: l, slots: n, version };
}

/**
 * Detect the layout of a market account. Exactly one row must match BOTH the
 * header VERSION and `len == groupOff + headerLen + max_market_slots * slotStride`
 * (tileMarketLayout), AND agree with the pinned SDK (rowAgreesWithSdk);
 * otherwise the result is `known: false` with the reason. Never a guess.
 */
export function detectLayout(data: Uint8Array, sdkRegistry: ReadonlyMap<number, LayoutTable> = LAYOUTS_BY_VERSION): LayoutDetection {
  const tile = tileMarketLayout(data);
  if (!tile.ok && (tile.code === "TOO_SHORT" || tile.code === "ZERO_SLOTS")) {
    return { known: false, accountLen: data.length, slots: tile.slots, version: tile.version, reason: tile.reason };
  }
  const version = tile.version as number;
  const n = tile.slots as number;
  // The SDK's VERSION registry (LAYOUTS_BY_VERSION) decides BEFORE any row is accepted: a VERSION the pinned SDK has no
  // table for is refused (UNKNOWN_VERSION). The magic / kind check is NOT applied here (this function has always
  // read synthetic and real accounts by header VERSION alone); the v2.2 loader (v22/market.ts) runs the SDK's full
  // guard, `resolveLayout` with kind = Market, on every account it decodes.
  if (!sdkRegistry.has(version)) {
    noteLayoutGuardRefusal("UNKNOWN_VERSION", version);
    return {
      known: false,
      accountLen: data.length,
      slots: n,
      version,
      reason: `length ${data.length} with VERSION ${version}, max_market_slots=${n} matches no known layout (${knownStrides()}) [sdk-guard: UNKNOWN_VERSION]`,
    };
  }
  if (!tile.ok) {
    noteLayoutGuardRefusal(tile.code, version);
    return { known: false, accountLen: data.length, slots: n, version, reason: tile.reason };
  }
  const disagree = rowAgreesWithSdk(tile.layout, sdkRegistry);
  if (disagree === null) return { known: true, layout: tile.layout, slots: n };
  noteLayoutGuardRefusal("ROW_DISAGREES_WITH_SDK", version);
  return {
    known: false,
    accountLen: data.length,
    slots: n,
    version,
    reason: `layout row ${tile.layout.id} disagrees with the pinned SDK table for VERSION ${version} (${disagree}); refusing to decode`,
  };
}

/** One-line description of an unknown layout for logs / alerts. */
export function describeUnknownLayout(d: Extract<LayoutDetection, { known: false }>): string {
  return `unknown market layout: ${d.reason}`;
}

/**
 * `AssetGrowthV19` of `assetIndex`, read through the LENGTH-TILED row. The SDK's `decodeAssetGrowthV19` resolves VERSION 19
 * with its variant-B table and `strictLength: false`, so on a variant-D (4107-B) market it reads 16 B early (header 790, not
 * 806) and with B's stride for asset >= 1. Here:
 *  - VERSION != 19: the SDK decoder, unchanged (v2.1 markets).
 *  - VERSION 19 tiling variant B: the SDK decoder, unchanged (byte-for-byte the old result on every 4059-B market).
 *  - VERSION 19 tiling variant D: the record at D's wrapper slot (`wrapperSlotBase` + the unchanged in-block growth offset).
 *  - VERSION 19 that tiles no row / is ambiguous / slot-count mismatch / stage A: THROWS (the callers skip the asset).
 * Returns what the SDK record decoder returns (null for an unconfigured record).
 */
export function decodeAssetGrowthTiled(data: Uint8Array, assetIndex: number): AssetGrowthV19 | null {
  const version = data.length >= ABS_WRAPPER_VERSION + 2 ? new DataView(data.buffer, data.byteOffset, data.byteLength).getUint16(ABS_WRAPPER_VERSION, true) : null;
  if (version !== 19) return decodeAssetGrowthV19(data, assetIndex);
  const tile = tileMarketLayout(data);
  if (!tile.ok) throw new Error(`decodeAssetGrowthTiled: ${tile.reason}`);
  if (tile.layout.id === "v2.2-b") return decodeAssetGrowthV19(data, assetIndex);
  const v22 = v22LayerFor(tile.layout);
  if (!v22) throw new Error(`decodeAssetGrowthTiled: layout ${tile.layout.id} is not driven by the v2.2 layer`);
  if (!Number.isInteger(assetIndex) || assetIndex < 0 || assetIndex >= tile.slots) throw new Error(`decodeAssetGrowthTiled: asset ${assetIndex} is not present (${tile.slots} slots)`);
  const off = wrapperSlotBase(tile.layout, assetIndex) + v22.wrapperGrowth;
  if (data.length < off + ASSET_GROWTH_LEN) throw new Error(`market account too short for asset ${assetIndex}`);
  return decodeAssetGrowthRecordV19(data.subarray(off, off + ASSET_GROWTH_LEN));
}
