/**
 * market-layout-v22d.ts
 *
 * The 4,107-byte v2.2 market layout ("variant D"): the ONE place the keeper keeps its numbers.
 *
 * v2.2 markets carry wrapper VERSION 19 in two sizes, and the VERSION byte does not tell them apart:
 *   variant B  4,059 B = 592 + 806 + 1 x 2,661   live devnet markets made before the migrate-4107 wrapper
 *   variant D  4,107 B = 592 + 790 + 1 x 2,725   every market the current wrapper creates (and any market tag 126 migrated)
 * so the keeper picks the layout from VERSION + exact account length (`groupOff + headerLen + n x stride`), and refuses
 * any other length. Old markets are not migrated: the keeper reads both.
 *
 * What moved from B to D (percolator-prog feat/v22-rc23-2026-10-22 src/migrate_market_4107.rs, prog #808; stake #355):
 *   - V16ConfigAccount lost `public_b_chunk_atoms` (16 B at config offset 182): the group header is 806 -> 790 and every
 *     header field after the config moves -16 (insurance, c_tot, current_slot, mode, ...); so do the band / rent config
 *     words (all past config offset 182). Fields before it (max_market_slots, mm_req, margin bps, max_accrual_dt) stay.
 *   - AssetStateV16Account gained `raw_basis_sum_{long,short}_q` (+32) right after `oi_eff_short_q` (321): every
 *     AssetState field from `stored_pos_count_long` on, and every engine-slot field after the AssetState, moves +32.
 *   - EngineAssetSlotV16Account gained `provider_protection_floor_{long,short}_num` (+32), appended last (moves nothing).
 *   - The wrapper slot (1,024 B: oracle profile, control sequences, growth, ...) and the portfolio (10,607 B) are unchanged.
 *
 * Source of every number: `core::mem::{offset_of, size_of}` run against the engine the wrapper builds with
 * (dcccrypto/percolator feat/v22-engine-rc23-2026-10-22 @ e474de3d, the `../percolator` path dependency of percolator-prog
 * feat/v22-rc23-2026-10-22 @ 33372277). The probe output is committed as
 * `src/test-fixtures/v22d-rust-offsets.json` and `market-layout-v22d.test.ts` pins this table against it field by field,
 * and against the wrapper's own constants (migrate_market_4107.rs NEW_*) and percolator-sdk feat/v22-sdk-growth
 * LAYOUT_V22_VARIANT_D (6e479a53), which agree.
 *
 * Portfolios: the wrapper that writes variant-D markets also writes 10,607-byte portfolios (engine discriminator 20; wrapper
 * PORTFOLIO_ACCOUNT_LEN 10603 -> 10607). The pinned SDK parses VERSION-19 portfolios of 10,603 B / discriminator 19 only,
 * so the v2.2 layer refuses portfolio jobs on a variant-D market (v22/market.ts) until the SDK reads both.
 *
 * The keeper's pinned SDK (9aff57df) predates variant D (its VERSION-19 table is variant B only), so these numbers are
 * keeper-side until the SDK pin moves; the test above fails if they drift from the Rust layout.
 */

/** Wrapper VERSION of both v2.2 sizes. */
export const V22D_VERSION = 19;

/** Account geometry. */
export const V22D_GEOMETRY = Object.freeze({
  /** HEADER_LEN(16) + WRAPPER_CONFIG_LEN(576). */
  marketGroupOff: 592,
  /** size_of::<MarketGroupV16HeaderAccount>() (variant B: 806). */
  marketGroupLen: 790,
  /** ASSET_ORACLE_WRAPPER_LEN (unchanged). */
  wrapperSlotLen: 1024,
  /** size_of::<EngineAssetSlotV16Account>() (variant B: 1,637). */
  engineSlotLen: 1701,
  /** wrapperSlotLen + engineSlotLen (variant B: 2,661). */
  assetSlotStride: 2725,
  /** size_of::<AssetStateV16Account>() (variant B: 627). */
  assetStateLen: 659,
  /** A one-slot market (variant B: 4,059). */
  oneSlotMarketLen: 4107,
  /** Portfolio account (unchanged from variant B) and its leg stride. */
  portfolioAccountLen: 10607,
  portfolioLegLen: 217,
});

/** MarketGroupV16HeaderAccount fields, relative to marketGroupOff. */
export const V22D_GROUP = Object.freeze({
  /** config (32) + V16ConfigAccount.max_market_slots (2): unchanged. */
  maxMarketSlots: 34,
  /** config (32) + V16ConfigAccount.max_accrual_dt_slots (118): unchanged. */
  maxAccrualDtSlots: 150,
  insurance: 333,
  cTot: 349,
  sourceInsuranceReservedTotal: 477,
  budgetRemainingTotal: 493,
  materializedPortfolioCount: 549,
  currentSlot: 645,
  lossStaleActive: 655,
  mode: 658,
  resolvedSlot: 659,
});

/** V16ConfigAccount words the keeper reads, relative to marketGroupOff (config starts at +32). */
export const V22D_CONFIG = Object.freeze({
  minNonzeroMmReq: 38,
  maintenanceMarginBps: 86,
  bandBps: 265,
  bandMaxEpochSlots: 273,
  bandMaxPinSlots: 281,
  rentMaxE9PerSlot: 289,
  bandMaxPositionsPerSide: 297,
  bandMinLegNotional: 305,
});

/** AssetStateV16Account fields, relative to the engine slot base (the AssetState is the slot's first field). */
export const V22D_ASSET = Object.freeze({
  lifecycle: 16,
  rawOracleTargetPrice: 17,
  effectivePrice: 25,
  slotLast: 41,
  aLong: 49,
  aShort: 65,
  kfEpochLong: 145,
  kfEpochShort: 153,
  oiEffLong: 289,
  oiEffShort: 305,
  rawBasisSumLong: 321,
  rawBasisSumShort: 337,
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
});

/** AssetStateV16Account band / rent words, relative to the engine slot base. */
export const V22D_ASSET_BAND = Object.freeze({
  anchorPrice: 547,
  anchorSlot: 555,
  epoch: 563,
  uncertifiedLong: 571,
  uncertifiedShort: 579,
  liqPendingLong: 587,
  liqPendingShort: 595,
  pinSinceSlot: 603,
  rentIndexLong: 611,
  rentIndexShort: 627,
  rentUnrouted: 643,
});

/** EngineAssetSlotV16Account fields after the AssetState, relative to the engine slot base. */
export const V22D_SLOT = Object.freeze({
  insBudgetLong: 659,
  insBudgetShort: 675,
  insSpentLong: 691,
  insSpentShort: 707,
  barrierLong: 723,
  barrierShort: 731,
  sourceCreditLong: 739,
  sourceCreditShort: 923,
  backingLong: 1107,
  backingShort: 1204,
  insReservationLong: 1301,
  insReservationShort: 1373,
  driftLong: 1445,
  driftShort: 1525,
  // provider_principal_{long,short} @ +1,605 + 32 and provider_protection_floor_{long,short}_num (the new last 32 B)
  // are not read by the keeper; their offsets are pinned in src/test-fixtures/v22d-rust-offsets.json.
});
