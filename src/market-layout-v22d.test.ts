/**
 * Offset pins for the 4,107-byte v2.2 market layout (variant D, market-layout-v22d.ts) against the Rust layout.
 *
 *   1. Every number equals the `core::mem::offset_of!` / `size_of` probe of the engine the wrapper builds with
 *      (src/test-fixtures/v22d-rust-offsets.json; regenerate with scripts/v22d-layout-probe, see its README).
 *   2. The wrapper's own migrate-4107 constants (percolator-prog feat/v22-rc23-2026-10-22 src/migrate_market_4107.rs).
 *   3. percolator-sdk feat/v22-sdk-growth LAYOUT_V22_VARIANT_D / BAND_RENT_V22_D (6e479a53), the SDK's independent table.
 *
 * Run with: node --import tsx/esm --test src/market-layout-v22d.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  V22D_ASSET,
  V22D_ASSET_BAND,
  V22D_CONFIG,
  V22D_GEOMETRY,
  V22D_GROUP,
  V22D_SLOT,
  V22D_VERSION,
} from "./market-layout-v22d.ts";
import { layoutById, marketAccountLen, MARKET_LAYOUTS, v22LayerFor } from "./cross-cluster/market-layout.ts";

const rust: Record<string, number> = JSON.parse(
  readFileSync(fileURLToPath(new URL("./test-fixtures/v22d-rust-offsets.json", import.meta.url)), "utf8"),
).offsets;
const r = (k: string): number => {
  const v = rust[k];
  assert.equal(typeof v, "number", `probe has no ${k}`);
  return v;
};
/** V16ConfigAccount starts at +32 inside MarketGroupV16HeaderAccount. */
const cfg = (k: string): number => r("header.config") + r(`config.${k}`);

describe("variant D (4,107 B) offsets = the Rust layout (offset_of! probe)", () => {
  it("sizes", () => {
    assert.equal(V22D_GEOMETRY.marketGroupLen, r("header.len"));
    assert.equal(V22D_GEOMETRY.engineSlotLen, r("slot.len"));
    assert.equal(V22D_GEOMETRY.assetStateLen, r("asset.len"));
    assert.equal(V22D_GEOMETRY.assetSlotStride, V22D_GEOMETRY.wrapperSlotLen + r("slot.len"));
    assert.equal(V22D_GEOMETRY.oneSlotMarketLen, V22D_GEOMETRY.marketGroupOff + r("header.len") + V22D_GEOMETRY.assetSlotStride);
    assert.equal(r("kf_drift.len"), 80);
  });

  it("group header", () => {
    assert.equal(V22D_GROUP.maxMarketSlots, cfg("max_market_slots"));
    assert.equal(V22D_GROUP.maxAccrualDtSlots, cfg("max_accrual_dt_slots"));
    assert.equal(V22D_GROUP.insurance, r("header.insurance"));
    assert.equal(V22D_GROUP.cTot, r("header.c_tot"));
    assert.equal(V22D_GROUP.sourceInsuranceReservedTotal, r("header.source_insurance_credit_reserved_total_atoms"));
    assert.equal(V22D_GROUP.budgetRemainingTotal, r("header.insurance_domain_budget_remaining_total"));
    assert.equal(V22D_GROUP.materializedPortfolioCount, r("header.materialized_portfolio_count"));
    assert.equal(V22D_GROUP.currentSlot, r("header.current_slot"));
    assert.equal(V22D_GROUP.lossStaleActive, r("header.loss_stale_active"));
    assert.equal(V22D_GROUP.mode, r("header.mode"));
    assert.equal(V22D_GROUP.resolvedSlot, r("header.resolved_slot"));
  });

  it("config words (group-relative)", () => {
    assert.equal(V22D_CONFIG.minNonzeroMmReq, cfg("min_nonzero_mm_req"));
    assert.equal(V22D_CONFIG.maintenanceMarginBps, cfg("maintenance_margin_bps"));
    assert.equal(V22D_CONFIG.bandBps, cfg("band_bps"));
    assert.equal(V22D_CONFIG.bandMaxEpochSlots, cfg("band_max_epoch_slots"));
    assert.equal(V22D_CONFIG.bandMaxPinSlots, cfg("band_max_pin_slots"));
    assert.equal(V22D_CONFIG.rentMaxE9PerSlot, cfg("rent_max_e9_per_slot"));
    assert.equal(V22D_CONFIG.bandMaxPositionsPerSide, cfg("band_max_positions_per_side"));
    assert.equal(V22D_CONFIG.bandMinLegNotional, cfg("band_min_leg_notional"));
  });

  it("asset state", () => {
    const names: Record<keyof typeof V22D_ASSET, string> = {
      lifecycle: "lifecycle", rawOracleTargetPrice: "raw_oracle_target_price", effectivePrice: "effective_price", slotLast: "slot_last",
      aLong: "a_long", aShort: "a_short", kfEpochLong: "kf_epoch_long", kfEpochShort: "kf_epoch_short",
      oiEffLong: "oi_eff_long_q", oiEffShort: "oi_eff_short_q", rawBasisSumLong: "raw_basis_sum_long_q", rawBasisSumShort: "raw_basis_sum_short_q",
      storedPosLong: "stored_pos_count_long", storedPosShort: "stored_pos_count_short", staleLong: "stale_account_count_long",
      staleShort: "stale_account_count_short", pendingOblLong: "pending_obligation_count_long", pendingOblShort: "pending_obligation_count_short",
      lossWeightSumLong: "loss_weight_sum_long", lossWeightSumShort: "loss_weight_sum_short", modeLong: "mode_long", modeShort: "mode_short",
    };
    for (const [k, rustName] of Object.entries(names)) assert.equal(V22D_ASSET[k as keyof typeof V22D_ASSET], r(`asset.${rustName}`), k);
  });

  it("asset band / rent words", () => {
    const names: Record<keyof typeof V22D_ASSET_BAND, string> = {
      anchorPrice: "band_anchor_price", anchorSlot: "band_anchor_slot", epoch: "band_epoch", uncertifiedLong: "band_uncertified_long",
      uncertifiedShort: "band_uncertified_short", liqPendingLong: "band_liq_pending_long", liqPendingShort: "band_liq_pending_short",
      pinSinceSlot: "band_pin_since_slot", rentIndexLong: "rent_index_long_num", rentIndexShort: "rent_index_short_num", rentUnrouted: "rent_unrouted_atoms",
    };
    for (const [k, rustName] of Object.entries(names)) assert.equal(V22D_ASSET_BAND[k as keyof typeof V22D_ASSET_BAND], r(`asset.${rustName}`), k);
  });

  it("engine slot", () => {
    const names: Record<keyof typeof V22D_SLOT, string> = {
      insBudgetLong: "insurance_domain_budget_long", insBudgetShort: "insurance_domain_budget_short",
      insSpentLong: "insurance_domain_spent_long", insSpentShort: "insurance_domain_spent_short",
      barrierLong: "pending_domain_loss_barrier_long", barrierShort: "pending_domain_loss_barrier_short",
      sourceCreditLong: "source_credit_long", sourceCreditShort: "source_credit_short", backingLong: "backing_long", backingShort: "backing_short",
      insReservationLong: "insurance_reservation_long", insReservationShort: "insurance_reservation_short",
      driftLong: "kf_drift_long", driftShort: "kf_drift_short",
    };
    for (const [k, rustName] of Object.entries(names)) assert.equal(V22D_SLOT[k as keyof typeof V22D_SLOT], r(`slot.${rustName}`), k);
    // provider_protection_floor_* is the new last field: the slot ends right after it
    assert.equal(r("slot.provider_protection_floor_short_num") + 16, r("slot.len"));
  });

  it("the v2.2-d row of the keeper's layout table is built from these numbers", () => {
    const d = layoutById("v2.2-d");
    assert.equal(d.wrapperVersion, V22D_VERSION);
    assert.deepEqual([d.groupOff, d.headerLen, d.wrapperLen, d.engineSlotLen, d.slotStride], [592, r("header.len"), 1024, r("slot.len"), 1024 + r("slot.len")]);
    assert.equal(marketAccountLen(d, 1), 4107);
    assert.equal(d.header.currentSlot, r("header.current_slot"));
    assert.equal(d.header.insurance, r("header.insurance"));
    assert.equal(d.asset.staleLong, r("asset.stale_account_count_long"));
    assert.equal(d.asset.modeShort, r("asset.mode_short"));
    assert.equal(d.slot.barrierLong, r("slot.pending_domain_loss_barrier_long"));
    assert.equal(d.slot.backingLong, r("slot.backing_long"));
    assert.equal(d.slot.driftShort, r("slot.kf_drift_short"));
    assert.equal(v22LayerFor(d)?.config.bandBps, cfg("band_bps"));
    assert.equal(v22LayerFor(d)?.assetBand.pinSinceSlot, r("asset.band_pin_since_slot"));
  });
});

describe("variant D = the wrapper's migrate-4107 constants (percolator-prog src/migrate_market_4107.rs)", () => {
  it("MARKET_GROUP_OFF 592, NEW_HEADER_LEN 790, WRAPPER_SLOT_LEN 1024, NEW_ENGINE_SLOT_LEN 1701, NEW_SLOT_LEN 2725, NEW_MIN_MARKET_LEN 1382, NEW_ONE_SLOT_LEN 4107", () => {
    assert.equal(V22D_GEOMETRY.marketGroupOff, 16 + 576);
    assert.equal(V22D_GEOMETRY.marketGroupLen, 790);
    assert.equal(V22D_GEOMETRY.wrapperSlotLen, 1024);
    assert.equal(V22D_GEOMETRY.engineSlotLen, 1701);
    assert.equal(V22D_GEOMETRY.assetSlotStride, 2725);
    assert.equal(V22D_GEOMETRY.marketGroupOff + V22D_GEOMETRY.marketGroupLen, 1382);
    assert.equal(V22D_GEOMETRY.oneSlotMarketLen, 4107);
  });
  it("the +32 AssetState insert is at 321 (ASSET_INSERT, after oi_eff_short_q) and the -16 config cut at config + 182", () => {
    assert.equal(V22D_ASSET.rawBasisSumLong, 321);
    assert.equal(V22D_ASSET.oiEffShort + 16, 321);
    // every config word the keeper reads past offset 182 sits 16 B lower than variant B's (B band_bps = 281)
    assert.equal(V22D_CONFIG.bandBps, 281 - 16);
    // and the fields before the cut do not move
    assert.equal(V22D_CONFIG.maintenanceMarginBps, 86);
    assert.equal(V22D_GROUP.maxAccrualDtSlots, 150);
  });
});

describe("variant D = percolator-sdk feat/v22-sdk-growth LAYOUT_V22_VARIANT_D (6e479a53)", () => {
  // Copied from the SDK source (src/abi/layout.ts v22Row with d = 16, raw = 32; BAND_RENT_V22_C config, BAND_RENT_V22_D asset).
  const SDK_D = {
    marketGroupOff: 592, marketGroupLen: 790, assetSlotStride: 2725, engineSlotLen: 1701, wrapperSlotLen: 1024, assetStateLen: 659,
    portfolioLen: 10607, legStride: 217,
    group: { insurance: 333, cTot: 349, sourceInsuranceCreditReservedTotalAtoms: 477, insuranceDomainBudgetRemainingTotal: 493, materializedPortfolioCount: 549, currentSlot: 645, mode: 658 },
    engineSlot: { insuranceDomainBudgetLong: 659, insuranceDomainBudgetShort: 675, insuranceDomainSpentLong: 691, insuranceDomainSpentShort: 707, sourceCreditLong: 739, sourceCreditShort: 923, backingLong: 1107, backingShort: 1204, insuranceReservationLong: 1301, insuranceReservationShort: 1373 },
    config: { maxAccrualDtSlots: 118, bandBps: 233, bandMaxEpochSlots: 241, bandMaxPinSlots: 249, rentMaxE9PerSlot: 257, bandMaxPositionsPerSide: 265, bandMinLegNotional: 273 },
    assetState: { bandAnchorPrice: 547, bandAnchorSlot: 555, bandEpoch: 563, bandUncertifiedLong: 571, bandUncertifiedShort: 579, bandLiqPendingLong: 587, bandLiqPendingShort: 595, bandPinSinceSlot: 603, rentIndexLongNum: 611, rentIndexShortNum: 627, rentUnroutedAtoms: 643, storedPosCountLong: 353, storedPosCountShort: 361 },
  } as const;

  it("geometry and portfolio", () => {
    const G = V22D_GEOMETRY;
    assert.deepEqual(
      [G.marketGroupOff, G.marketGroupLen, G.assetSlotStride, G.engineSlotLen, G.wrapperSlotLen, G.assetStateLen, G.portfolioAccountLen, G.portfolioLegLen],
      [SDK_D.marketGroupOff, SDK_D.marketGroupLen, SDK_D.assetSlotStride, SDK_D.engineSlotLen, SDK_D.wrapperSlotLen, SDK_D.assetStateLen, SDK_D.portfolioLen, SDK_D.legStride],
    );
  });
  it("group header, engine slot, band / rent", () => {
    const g = SDK_D.group;
    assert.deepEqual(
      [V22D_GROUP.insurance, V22D_GROUP.cTot, V22D_GROUP.sourceInsuranceReservedTotal, V22D_GROUP.budgetRemainingTotal, V22D_GROUP.materializedPortfolioCount, V22D_GROUP.currentSlot, V22D_GROUP.mode],
      [g.insurance, g.cTot, g.sourceInsuranceCreditReservedTotalAtoms, g.insuranceDomainBudgetRemainingTotal, g.materializedPortfolioCount, g.currentSlot, g.mode],
    );
    const e = SDK_D.engineSlot;
    assert.deepEqual(
      [V22D_SLOT.insBudgetLong, V22D_SLOT.insBudgetShort, V22D_SLOT.insSpentLong, V22D_SLOT.insSpentShort, V22D_SLOT.sourceCreditLong, V22D_SLOT.sourceCreditShort, V22D_SLOT.backingLong, V22D_SLOT.backingShort, V22D_SLOT.insReservationLong, V22D_SLOT.insReservationShort],
      [e.insuranceDomainBudgetLong, e.insuranceDomainBudgetShort, e.insuranceDomainSpentLong, e.insuranceDomainSpentShort, e.sourceCreditLong, e.sourceCreditShort, e.backingLong, e.backingShort, e.insuranceReservationLong, e.insuranceReservationShort],
    );
    const c = SDK_D.config; // config-relative in the SDK
    assert.deepEqual(
      [V22D_GROUP.maxAccrualDtSlots, V22D_CONFIG.bandBps, V22D_CONFIG.bandMaxEpochSlots, V22D_CONFIG.bandMaxPinSlots, V22D_CONFIG.rentMaxE9PerSlot, V22D_CONFIG.bandMaxPositionsPerSide, V22D_CONFIG.bandMinLegNotional],
      [c.maxAccrualDtSlots, c.bandBps, c.bandMaxEpochSlots, c.bandMaxPinSlots, c.rentMaxE9PerSlot, c.bandMaxPositionsPerSide, c.bandMinLegNotional].map((x) => 32 + x),
    );
    const a = SDK_D.assetState;
    assert.deepEqual(
      [V22D_ASSET_BAND.anchorPrice, V22D_ASSET_BAND.anchorSlot, V22D_ASSET_BAND.epoch, V22D_ASSET_BAND.uncertifiedLong, V22D_ASSET_BAND.uncertifiedShort, V22D_ASSET_BAND.liqPendingLong, V22D_ASSET_BAND.liqPendingShort, V22D_ASSET_BAND.pinSinceSlot, V22D_ASSET_BAND.rentIndexLong, V22D_ASSET_BAND.rentIndexShort, V22D_ASSET_BAND.rentUnrouted, V22D_ASSET.storedPosLong, V22D_ASSET.storedPosShort],
      [a.bandAnchorPrice, a.bandAnchorSlot, a.bandEpoch, a.bandUncertifiedLong, a.bandUncertifiedShort, a.bandLiqPendingLong, a.bandLiqPendingShort, a.bandPinSinceSlot, a.rentIndexLongNum, a.rentIndexShortNum, a.rentUnroutedAtoms, a.storedPosCountLong, a.storedPosCountShort],
    );
  });
});

describe("VERSION 19 sizes never collide", () => {
  it("no account length is both a variant-B and a variant-D market (1..64 slots), nor a stage-A one", () => {
    const rows = MARKET_LAYOUTS.filter((l) => l.wrapperVersion === 19);
    const seen = new Map<number, string>();
    for (const l of rows) {
      for (let n = 1; n <= 64; n++) {
        const len = marketAccountLen(l, n);
        assert.equal(seen.get(len), undefined, `${len} is ${seen.get(len)} and ${l.id}/${n}`);
        seen.set(len, `${l.id}/${n}`);
      }
    }
  });
});
