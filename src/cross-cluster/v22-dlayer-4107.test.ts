/**
 * keeper-dlayer-1205: the v2.2 layer drives a migrated 4107-B (variant D) market exactly like a 4059-B (variant B) one.
 *
 * Every consumer that used a variant-B-only offset now takes the offsets of the TILED row (market-layout.ts v22LayerFor):
 *   v22/market.ts readBand / buildV22MarketCtx      config band / rent words + asset band words
 *   push-deadline.ts decodeBandPins / pushDeadlineOf band_bps, band_max_pin_slots, band_epoch, band_pin_since_slot
 *   v22/lp-cert-liveness.ts readLpCertAssets        band_max_epoch / pin, band_epoch, band_anchor_slot, band_pin_since_slot
 *   v22/liquidation.ts readMarginParams             maintenance_margin_bps, min_nonzero_mm_req, a_long / a_short, prices
 *   creator-fee-payee.ts creatorPayoutCap           vault / insurance / reserved / budget (header), rent_unrouted (asset)
 *   market-layout.ts decodeAssetGrowthTiled         AssetGrowthV19 in the wrapper slot (v22/loop depth, hedged lockout)
 *   p2b-hedged-lockout.ts hedgedLockoutPlacement    band_bps
 *   recovery-cranker.ts / positioned-refresh.ts     ownership by the v2.2 layer, leg cost model
 *
 * The engine offsets below are typed HERE, independently of market-layout.ts, from a core::mem::offset_of! probe crate
 * (`percolator = { path, features = ["fuzz"] }`) built against engine 514e416d (variant D) and db019142 (variant B).
 * Fixtures: __fixtures__/markets-4059-4107 (six live 4059-B accounts + their tag-126-migrated 4107-B bytes, and the two
 * real 5-slot B markets migrated to 15,007 B); the 5-slot B originals are __fixtures__/k6-2xhs-market-v22 and
 * v22-cap4b-market-v19-5assets.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { LAYOUT_V22_VARIANT_B, decodeAssetGrowthV19 } from "@percolatorct/sdk";
import {
  V22_B_LAYER,
  V22_D_LAYER,
  decodeAssetGrowthTiled,
  detectLayout,
  engineSlotBase,
  layoutById,
  tileMarketLayout,
  v22LayerFor,
} from "./market-layout.ts";
import type { MarketLayout } from "./market-layout.ts";
import { groupOffsetsFor, decodeTerminalState } from "./market-state.ts";
import { V22_ASSET_BAND_OFF, V22_CONFIG_OFF, buildV22MarketCtx, readBand } from "./v22/market.ts";
import { decodeBandPins, pushDeadlineOf } from "./push-deadline.ts";
import { readLpCertAssets } from "./v22/lp-cert-liveness.ts";
import { V22_MARGIN_CFG_OFF, readMarginParams } from "./v22/liquidation.ts";
import { creatorPayoutCap, creatorPayoutCapOrNull, payeeWindDownVerdict } from "./creator-fee-payee.ts";
import { hedgedLockoutPlacement } from "./p2b-hedged-lockout.ts";
import { layoutHealthFor, v22OwnedLayoutHealth } from "./recovery-cranker.ts";
import { V22_LEG_COST, legCostModelFor, decodeMarketRefreshState } from "./positioned-refresh.ts";
import { bandHealthFor, terminalKindOf } from "./v22/band.ts";
import { WRAPPER_PROGRAM_ID } from "../program-ids.ts";
import { LAYOUT_V22, fakeLoopConn, key, portfolioBytes, registryBytes, vaultLpStateBytes } from "./v22/test-helpers.ts";
import { V22Loop } from "./v22/loop.ts";
import { v22FlagsFromEnv } from "./v22/flags.ts";
import { setSweepDelegate, setLoneLpCrankSuppressor, setBondFeeDelegated, setProtectiveTrigger } from "./v22/delegation.ts";
import { setV22HealthProvider } from "./v22/health.ts";
import { resetJobCounters } from "./v22/exec.ts";
import { resetPairingStats } from "./v22/sweep.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (n: string): Uint8Array =>
  new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "markets-4059-4107", `${n}.b64`), "utf8").trim(), "base64"));
const fxTop = (n: string): Uint8Array => new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", `${n}.b64`), "utf8").trim(), "base64"));

const NAMES = ["gato", "glitch", "pengu", "percolator", "pump", "sol"] as const;
/** [label, B bytes, D bytes] for every real B fixture with a migrated D twin (six 1-slot + two 5-slot). */
const PAIRS: Array<[string, Uint8Array, Uint8Array]> = [
  ...NAMES.map((n) => [n, fx(`${n}-4059`), fx(`${n}-4107`)] as [string, Uint8Array, Uint8Array]),
  ["k6-2xhs (5 slots)", fxTop("k6-2xhs-market-v22"), fx("k6-2xhs-market-v22-migrated-4107")],
  ["cap4b (5 slots)", fxTop("v22-cap4b-market-v19-5assets"), fx("v22-cap4b-market-v19-5assets-migrated-4107")],
];

const B = layoutById("v2.2-b");
const D = layoutById("v2.2-d");
const G = 592;

/**
 * offset_of! probe output (typed independently of the code under test). Group-relative = config @32 + V16ConfigAccount
 * field, or the MarketGroupV16HeaderAccount field; asset = AssetStateV16Account field (engine-slot-relative).
 *   db019142 (B): header 806, slot 1637, asset 627, config 297.   514e416d (D): header 790, slot 1701, asset 659, config 281.
 */
const PROBE = {
  B: {
    config: { bandBps: 32 + 249, bandMaxEpochSlots: 32 + 257, bandMaxPinSlots: 32 + 265, rentMaxE9PerSlot: 32 + 273, bandMaxPositionsPerSide: 32 + 281, bandMinLegNotional: 32 + 289 },
    margin: { minNonzeroMmReq: 32 + 6, maintenanceMarginBps: 32 + 54 },
    band: { anchorPrice: 515, anchorSlot: 523, epoch: 531, uncertifiedLong: 539, uncertifiedShort: 547, liqPendingLong: 555, liqPendingShort: 563, pinSinceSlot: 571, rentIndexLong: 579, rentIndexShort: 595, rentUnrouted: 611 },
    a: { aLong: 49, aShort: 65 },
    money: { vault: 333, insurance: 349, sourceInsuranceReservedTotal: 493, budgetRemainingTotal: 509 },
    mode: 674,
    resolvedSlot: 675,
  },
  D: {
    config: { bandBps: 32 + 233, bandMaxEpochSlots: 32 + 241, bandMaxPinSlots: 32 + 249, rentMaxE9PerSlot: 32 + 257, bandMaxPositionsPerSide: 32 + 265, bandMinLegNotional: 32 + 273 },
    margin: { minNonzeroMmReq: 32 + 6, maintenanceMarginBps: 32 + 54 },
    band: { anchorPrice: 547, anchorSlot: 555, epoch: 563, uncertifiedLong: 571, uncertifiedShort: 579, liqPendingLong: 587, liqPendingShort: 595, pinSinceSlot: 603, rentIndexLong: 611, rentIndexShort: 627, rentUnrouted: 643 },
    a: { aLong: 49, aShort: 65 },
    money: { vault: 317, insurance: 333, sourceInsuranceReservedTotal: 477, budgetRemainingTotal: 493 },
    mode: 658,
    resolvedSlot: 659,
  },
} as const;
const probeOf = (l: MarketLayout) => (l.id === "v2.2-b" ? PROBE.B : PROBE.D);

const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const u64 = (d: Uint8Array, o: number) => dv(d).getBigUint64(o, true);
const u128 = (d: Uint8Array, o: number) => u64(d, o) | (u64(d, o + 8) << 64n);
const set64 = (d: Uint8Array, o: number, v: bigint) => dv(d).setBigUint64(o, v, true);
const set128 = (d: Uint8Array, o: number, v: bigint) => {
  set64(d, o, v & 0xffff_ffff_ffff_ffffn);
  set64(d, o + 8, v >> 64n);
};
const copy = (d: Uint8Array) => new Uint8Array(d);
const det = (d: Uint8Array) => {
  const t = detectLayout(d);
  assert.ok(t.known, JSON.stringify(t));
  return t as Extract<ReturnType<typeof detectLayout>, { known: true }>;
};

/** Poke distinct sentinels into every band / rent word of asset `i` (and the config) at the PROBE offsets of the row `l`. */
function pokeBand(d: Uint8Array, l: MarketLayout, i: number, salt: bigint): Record<string, bigint> {
  const P = probeOf(l);
  const e = engineSlotBase(l, i);
  const v = {
    bandBps: 130n, maxEpochSlots: 600n, maxPinSlots: 9_000n, rentMaxE9PerSlot: 5_000n, maxPositionsPerSide: 256n,
    epoch: 7n + salt, anchorSlot: 100_000n + salt, pinSinceSlot: 100_500n + salt,
    uncertifiedLong: 11n + salt, uncertifiedShort: 12n + salt, liqPendingLong: 13n + salt, liqPendingShort: 14n + salt,
  };
  set64(d, G + P.config.bandBps, v.bandBps);
  set64(d, G + P.config.bandMaxEpochSlots, v.maxEpochSlots);
  set64(d, G + P.config.bandMaxPinSlots, v.maxPinSlots);
  set64(d, G + P.config.rentMaxE9PerSlot, v.rentMaxE9PerSlot);
  set64(d, G + P.config.bandMaxPositionsPerSide, v.maxPositionsPerSide);
  set64(d, e + P.band.epoch, v.epoch);
  set64(d, e + P.band.anchorSlot, v.anchorSlot);
  set64(d, e + P.band.pinSinceSlot, v.pinSinceSlot);
  set64(d, e + P.band.uncertifiedLong, v.uncertifiedLong);
  set64(d, e + P.band.uncertifiedShort, v.uncertifiedShort);
  set64(d, e + P.band.liqPendingLong, v.liqPendingLong);
  set64(d, e + P.band.liqPendingShort, v.liqPendingShort);
  return v;
}

describe("dlayer: per-row v2.2 offsets equal the engine offset_of! probe (B = db019142, D = 514e416d)", () => {
  for (const [row, P] of [[V22_B_LAYER, PROBE.B], [V22_D_LAYER, PROBE.D]] as const) {
    it(`${row === V22_B_LAYER ? "B" : "D"}: config, margin, asset band, A, money`, () => {
      assert.deepEqual({ ...row.config }, { ...P.config });
      assert.deepEqual({ ...row.margin }, { ...P.margin });
      assert.deepEqual({ ...row.assetBand }, { ...P.band });
      assert.deepEqual({ ...row.assetA }, { ...P.a });
      assert.deepEqual({ ...row.money }, { ...P.money });
    });
  }
  it("B tables are the numbers the keeper always used (V22_CONFIG_OFF / V22_ASSET_BAND_OFF / V22_MARGIN_CFG_OFF unchanged)", () => {
    assert.deepEqual({ ...V22_CONFIG_OFF }, { bandBps: 281, bandMaxEpochSlots: 289, bandMaxPinSlots: 297, rentMaxE9PerSlot: 305, bandMaxPositionsPerSide: 313, bandMinLegNotional: 321 });
    assert.deepEqual({ ...V22_ASSET_BAND_OFF }, { anchorPrice: 515, anchorSlot: 523, epoch: 531, uncertifiedLong: 539, uncertifiedShort: 547, liqPendingLong: 555, liqPendingShort: 563, pinSinceSlot: 571, rentIndexLong: 579, rentIndexShort: 595, rentUnrouted: 611 });
    assert.deepEqual({ ...V22_MARGIN_CFG_OFF }, { minNonzeroMmReq: 38, maintenanceMarginBps: 86 });
  });
  it("the keeper's B table equals the pinned SDK's NAMED variant-B table on every shared word (B cannot drift)", () => {
    const t = LAYOUT_V22_VARIANT_B;
    const br = t.bandRent!;
    const cfg = t.group.config;
    assert.deepEqual(
      [V22_B_LAYER.config.bandBps, V22_B_LAYER.config.bandMaxEpochSlots, V22_B_LAYER.config.bandMaxPinSlots, V22_B_LAYER.config.rentMaxE9PerSlot, V22_B_LAYER.config.bandMaxPositionsPerSide, V22_B_LAYER.config.bandMinLegNotional],
      [br.config.bandBps, br.config.bandMaxEpochSlots, br.config.bandMaxPinSlots, br.config.rentMaxE9PerSlot, br.config.bandMaxPositionsPerSide, br.config.bandMinLegNotional].map((x) => cfg + x),
    );
    const A = br.assetState;
    assert.deepEqual(
      Object.values(V22_B_LAYER.assetBand),
      [A.bandAnchorPrice, A.bandAnchorSlot, A.bandEpoch, A.bandUncertifiedLong, A.bandUncertifiedShort, A.bandLiqPendingLong, A.bandLiqPendingShort, A.bandPinSinceSlot, A.rentIndexLongNum, A.rentIndexShortNum, A.rentUnroutedAtoms],
    );
    assert.deepEqual(
      [V22_B_LAYER.money.vault, V22_B_LAYER.money.insurance, V22_B_LAYER.money.sourceInsuranceReservedTotal, V22_B_LAYER.money.budgetRemainingTotal],
      [t.group.vault, t.group.insurance, t.group.sourceInsuranceCreditReservedTotalAtoms, t.group.insuranceDomainBudgetRemainingTotal],
    );
    assert.equal(V22_B_LAYER.wrapperGrowth, t.wrapperSlot.growth);
    assert.equal(V22_D_LAYER.wrapperGrowth, t.wrapperSlot.growth, "D: wrapper block unchanged by the migrator");
  });
  it("D's asset band words end at the asset state's end (size_of 659) and B's at 627; D's config ends at 32 + 281 = 313 (asset_slot_capacity)", () => {
    assert.equal(V22_D_LAYER.assetBand.rentUnrouted + 16, 659);
    assert.equal(V22_B_LAYER.assetBand.rentUnrouted + 16, 627);
    assert.equal(V22_D_LAYER.config.bandMinLegNotional + 8, 32 + 281);
    assert.equal(V22_B_LAYER.config.bandMinLegNotional + 8, 32 + 297);
  });
  it("the money words agree with the row header (insurance / reserved) and with the D row's slot start (asset state 659)", () => {
    assert.equal(V22_D_LAYER.money.insurance, D.header.insurance);
    assert.equal(V22_D_LAYER.money.sourceInsuranceReservedTotal, D.header.sourceInsuranceReservedTotal);
    assert.equal(V22_B_LAYER.money.insurance, B.header.insurance);
    assert.equal(V22_B_LAYER.money.sourceInsuranceReservedTotal, B.header.sourceInsuranceReservedTotal);
  });
  it("row selection is by the DETECTED row, never by VERSION: B and D are both VERSION 19; stage A / v2.1 have no v2.2-layer offsets", () => {
    assert.equal(B.wrapperVersion, D.wrapperVersion);
    assert.equal(v22LayerFor(B), V22_B_LAYER);
    assert.equal(v22LayerFor(D), V22_D_LAYER);
    assert.equal(v22LayerFor(layoutById("v2.2-drift")), null);
    assert.equal(v22LayerFor(layoutById("v2.1-legacy")), null);
    assert.equal(v22LayerFor(null), null);
  });
});

describe("dlayer: real migrated bytes — every ported word reads the same value on D (at D's offsets) as on its B original", () => {
  for (const [name, b, d] of PAIRS) {
    it(`${name}: raw words at the probe offsets are identical B vs D (the migrator preserves them)`, () => {
      const tb = det(b);
      const td = det(d);
      assert.equal(tb.layout.id, "v2.2-b");
      assert.equal(td.layout.id, "v2.2-d");
      assert.equal(td.slots, tb.slots);
      for (const k of Object.keys(PROBE.B.config) as Array<keyof typeof PROBE.B.config>) assert.equal(u64(d, G + PROBE.D.config[k]), u64(b, G + PROBE.B.config[k]), k);
      assert.equal(u64(d, G + PROBE.D.margin.maintenanceMarginBps), u64(b, G + PROBE.B.margin.maintenanceMarginBps));
      assert.equal(u128(d, G + PROBE.D.margin.minNonzeroMmReq), u128(b, G + PROBE.B.margin.minNonzeroMmReq));
      for (const k of Object.keys(PROBE.B.money) as Array<keyof typeof PROBE.B.money>) assert.equal(u128(d, G + PROBE.D.money[k]), u128(b, G + PROBE.B.money[k]), k);
      assert.ok(u128(b, G + PROBE.B.money.vault) > 0n, "vault is non-zero on the real account (not a trivial 0 == 0)");
      for (let i = 0; i < tb.slots; i++) {
        const eb = engineSlotBase(B, i);
        const ed = engineSlotBase(D, i);
        for (const k of Object.keys(PROBE.B.band) as Array<keyof typeof PROBE.B.band>) assert.equal(u64(d, ed + PROBE.D.band[k]), u64(b, eb + PROBE.B.band[k]), `asset ${i} ${k}`);
        assert.equal(u128(d, ed + PROBE.D.band.rentUnrouted), u128(b, eb + PROBE.B.band.rentUnrouted));
      }
    });

    it(`${name}: every ported consumer decodes D the same as B`, () => {
      const tb = det(b);
      const td = det(d);
      for (let i = 0; i < tb.slots; i++) assert.deepEqual(readBand(d, td.layout, i), readBand(b, tb.layout, i), `readBand asset ${i}`);
      assert.deepEqual(readMarginParams(d, td.layout, td.slots), readMarginParams(b, tb.layout, tb.slots));
      assert.notEqual(readMarginParams(b, tb.layout, tb.slots), null);
      const capB = creatorPayoutCap(b, 10n ** 18n);
      assert.ok(capB > 0n, `cap on the real B account is non-zero (${capB})`);
      assert.equal(creatorPayoutCap(d, 10n ** 18n), capB, "creator payout cap (N2): D computes the same cap keeper-side");
      assert.equal(creatorPayoutCap(d, 5n), creatorPayoutCap(b, 5n), "SPL balance caps both");
      for (let i = 0; i < tb.slots; i++) {
        assert.deepEqual(decodeAssetGrowthTiled(d, i), decodeAssetGrowthTiled(b, i), `growth asset ${i}`);
        assert.deepEqual(decodeAssetGrowthTiled(b, i), decodeAssetGrowthV19(b, i), "B: the SDK decoder, unchanged");
      }
      assert.deepEqual(decodeBandPins(d, 10n ** 6n), decodeBandPins(b, 10n ** 6n));
      const slot = BigInt(decodeMarketRefreshState(b, 0).currentSlot);
      assert.deepEqual(pushDeadlineOf(d, slot), pushDeadlineOf(b, slot));
      assert.deepEqual(hedgedLockoutPlacement(d, 0, 9)?.v22, hedgedLockoutPlacement(b, 0, 9)?.v22);
    });
  }

  it("the 1-slot fixtures carry a growth record: D's comes from D's wrapper slot (the SDK reads it 16 B early on D)", () => {
    const [, b, d] = PAIRS[5]; // sol
    const g = decodeAssetGrowthTiled(d, 0);
    assert.notEqual(g, null);
    assert.deepEqual(g, decodeAssetGrowthV19(b, 0));
    let sdkOnD: unknown;
    try {
      sdkOnD = decodeAssetGrowthV19(d, 0);
    } catch (e) {
      sdkOnD = e;
    }
    assert.notDeepEqual(sdkOnD, g, "REGRESSION control: the SDK decoder misreads the 4107-B market");
  });
});

describe("dlayer: sentinels at the probe offsets — each consumer reads D's words, not B's", () => {
  for (const [name, b, d] of [PAIRS[5], PAIRS[6], PAIRS[7]]) {
    for (const [lbl, bytes, l] of [["B", b, B], ["D", d, D]] as const) {
      it(`${name} ${lbl}: readBand / buildV22MarketCtx / decodeBandPins / readLpCertAssets / bandHealth`, () => {
        const m = copy(bytes);
        const t = det(m);
        assert.equal(t.layout.id, l.id);
        const last = t.slots - 1;
        const v0 = pokeBand(m, l, 0, 0n);
        const vl = last > 0 ? pokeBand(m, l, last, 40n) : v0;
        const r0 = readBand(m, t.layout, 0);
        assert.deepEqual(
          [r0.bandBps, r0.maxEpochSlots, r0.maxPinSlots, r0.rentMaxE9PerSlot, r0.maxPositionsPerSide, r0.epoch, r0.pinSinceSlot, r0.uncertifiedLong, r0.uncertifiedShort, r0.liqPendingLong, r0.liqPendingShort],
          [v0.bandBps, v0.maxEpochSlots, v0.maxPinSlots, v0.rentMaxE9PerSlot, v0.maxPositionsPerSide, v0.epoch, v0.pinSinceSlot, v0.uncertifiedLong, v0.uncertifiedShort, v0.liqPendingLong, v0.liqPendingShort],
        );
        assert.equal(readBand(m, t.layout, last).epoch, vl.epoch, "last asset at its own engine slot");

        const now = 100_500n + 2_000n;
        const load = buildV22MarketCtx({ marketAddress: key(900).toBase58(), label: `T/${lbl}`, programId: WRAPPER_PROGRAM_ID, data: m, readSlot: Number(now), registryData: null, vaultLpStateData: null });
        assert.ok(load.ok, load.ok ? "" : load.detail);
        if (load.ok) {
          assert.equal(load.ctx.layout.id, l.id);
          assert.equal(load.ctx.isBand, true);
          assert.equal(load.ctx.isRent, true);
          assert.deepEqual(load.ctx.band, r0);
          const cur = BigInt(load.ctx.refresh.currentSlot);
          assert.equal(load.ctx.pinDurationSlots, cur > v0.pinSinceSlot ? cur - v0.pinSinceSlot : 0n);
          assert.equal(bandHealthFor(load.ctx).maxPinSlots, "9000");
        }

        const pins = decodeBandPins(m, now);
        assert.equal(pins.length, t.slots === 1 ? 1 : 2);
        const p0 = pins.find((p) => p.assetIndex === 0)!;
        assert.deepEqual([p0.sinceSlot, p0.maxPinSlots, p0.durationSlots], [v0.pinSinceSlot, 9_000n, now - v0.pinSinceSlot]);

        const lp = Buffer.from(portfolioBytes({ owner: key(8), capital: 1_000n, legs: [{ side: 0, basis: 5n }] }));
        lp.writeBigUInt64LE(6n, LAYOUT_V22.portfolio.legsOff + (LAYOUT_V22.portfolio.leg.bandEpochSnap as number));
        const [a] = readLpCertAssets(m, t.layout, [0], new Uint8Array(lp));
        assert.deepEqual([a.maxEpochSlots, a.maxPinSlots, a.epoch, a.anchorSlot, a.pinSinceSlot, a.lpLegEpochSnap, a.lifecycle], [600n, 9_000n, v0.epoch, v0.anchorSlot, v0.pinSinceSlot, 6n, 2]);

        assert.equal(hedgedLockoutPlacement(m, 0, 1)?.v22?.bandBps, 130);
      });

      it(`${name} ${lbl}: readMarginParams and creatorPayoutCap read the poked words`, () => {
        const m = copy(bytes);
        const t = det(m);
        const P = probeOf(l);
        set64(m, G + P.margin.maintenanceMarginBps, 777n);
        set128(m, G + P.margin.minNonzeroMmReq, 4_242n);
        const e0 = engineSlotBase(l, 0);
        set128(m, e0 + P.a.aLong, 31n);
        set128(m, e0 + P.a.aShort, 32n);
        const mp = readMarginParams(m, t.layout, t.slots)!;
        assert.equal(mp.mmrBps, 777n);
        assert.equal(mp.minNonzeroMmReq, 4_242n);
        assert.deepEqual([mp.assets.get(0)?.aLong, mp.assets.get(0)?.aShort], [31n, 32n]);

        set128(m, G + P.money.insurance, 1_000_000n);
        set128(m, G + P.money.sourceInsuranceReservedTotal, 100_000n);
        set128(m, G + P.money.budgetRemainingTotal, 50_000n);
        set128(m, G + P.money.vault, 10n ** 12n);
        for (let i = 0; i < t.slots; i++) set128(m, engineSlotBase(l, i) + P.band.rentUnrouted, 1_000n * BigInt(i + 1));
        const rent = Array.from({ length: t.slots }, (_, i) => 1_000n * BigInt(i + 1)).reduce((x, y) => x + y, 0n);
        assert.equal(creatorPayoutCap(m, 10n ** 18n), 1_000_000n - 100_000n - rent - 50_000n);
        set128(m, G + P.money.vault, 123n);
        assert.equal(creatorPayoutCap(m, 10n ** 18n), 123n, "engine vault caps it");
        assert.equal(creatorPayoutCap(m, 7n), 7n, "SPL balance caps it");
      });
    }
  }
});

describe("dlayer: N6 — Resolved variant D (mode poked through the TILED row) is terminal everywhere in the v2.2 layer", () => {
  for (const [name, b, d] of [PAIRS[5], PAIRS[6]]) {
    it(`${name}: Resolved via the row's own mode offset (D 658 / B 674)`, () => {
      for (const [bytes, l] of [[b, B], [d, D]] as const) {
        const m = copy(bytes);
        const h = groupOffsetsFor(m);
        assert.ok(h);
        assert.equal(h!.mode, probeOf(l).mode, "row mode offset = engine offset_of!");
        assert.equal(h!.resolvedSlot, probeOf(l).resolvedSlot);
        pokeBand(m, l, 0, 0n);
        assert.equal(terminalKindOf(m), null, "Live before");
        m[h!.groupOff + h!.mode] = 1;
        set64(m, h!.groupOff + h!.resolvedSlot, 99n);
        assert.equal(decodeTerminalState(m)?.kind, "resolved", l.id);
        assert.equal(terminalKindOf(m), "resolved");
        assert.equal(pushDeadlineOf(m, 200_000n)?.terminal, "resolved");
        const load = buildV22MarketCtx({ marketAddress: key(900).toBase58(), label: "T/R", programId: WRAPPER_PROGRAM_ID, data: m, readSlot: 200_000, registryData: null, vaultLpStateData: null });
        assert.ok(load.ok);
        if (load.ok) {
          const bh = bandHealthFor(load.ctx);
          assert.equal(bh.terminal, "resolved");
          assert.equal(bh.pinLevel, "none", "a pin on a Resolved market never expires into anything");
        }
        // Writing the OTHER row's mode offset does not make it Resolved (the decode is per row, not per VERSION).
        const wrong = copy(bytes);
        wrong[G + (l.id === "v2.2-b" ? PROBE.D.mode : PROBE.B.mode)] = 1;
        assert.notEqual(terminalKindOf(wrong), "resolved", `${l.id}: the other row's mode byte is not this row's mode`);
      }
    });
  }
});

describe("dlayer: N1 — the tiler is sound only on FULL-account bytes (a D prefix of B's length tiles as B)", () => {
  it("sol-4107 sliced to 4,059 bytes tiles v2.2-b with n = 1; a Resolved D read through that slice decodes Live (why no market read may slice)", () => {
    const d = copy(fx("sol-4107"));
    d[G + PROBE.D.mode] = 1;
    assert.equal(decodeTerminalState(d)?.kind, "resolved", "full account: Resolved");
    const prefix = d.subarray(0, 4059);
    const t = tileMarketLayout(prefix);
    assert.ok(t.ok && t.layout.id === "v2.2-b" && t.slots === 1, JSON.stringify(t));
    assert.equal(decodeTerminalState(prefix)?.kind, "live", "documented limitation: a slice is indistinguishable from a 4059-B account");
    // no-market-dataslice.test.ts is the guard: no market read in src/ slices the account.
  });
  it("a slice that does NOT tile (4107 - 1, a truncated 5-slot D) is refused by every ported consumer", () => {
    for (const bad of [fx("sol-4107").subarray(0, 4106), fx("k6-2xhs-market-v22-migrated-4107").subarray(0, 4107 + 2725)]) {
      const load = buildV22MarketCtx({ marketAddress: key(900).toBase58(), label: "T/X", programId: WRAPPER_PROGRAM_ID, data: copy(bad), readSlot: 1, registryData: null, vaultLpStateData: null });
      assert.equal(load.ok, false);
      if (!load.ok) assert.equal(load.reason, "layout-unknown");
      assert.deepEqual(decodeBandPins(copy(bad), 1n), []);
      assert.equal(creatorPayoutCapOrNull(copy(bad), 10n ** 18n), null);
      assert.equal(creatorPayoutCap(copy(bad), 10n ** 18n), 0n);
      assert.throws(() => decodeAssetGrowthTiled(copy(bad), 0));
      assert.equal(hedgedLockoutPlacement(copy(bad), 0, 1), null);
    }
  });
});

describe("dlayer: fail-closed on rows the v2.2 layer does not drive (stage A)", () => {
  it("stage A: readMarginParams null, readLpCertAssets [], readBand throws, creator cap null, growth throws", () => {
    const A = layoutById("v2.2-drift");
    const m = new Uint8Array(A.groupOff + A.headerLen + A.slotStride);
    dv(m).setBigUint64(0, 0x5045_5243_5631_3600n, true);
    dv(m).setUint16(8, 19, true);
    m[10] = 1;
    dv(m).setUint32(G + 34, 1, true);
    assert.equal(detectLayout(m).known && (detectLayout(m) as { layout: MarketLayout }).layout.id, "v2.2-drift");
    assert.equal(readMarginParams(m, A, 1), null);
    assert.deepEqual(readLpCertAssets(m, A, [0], portfolioBytes({ owner: key(8) })), []);
    assert.throws(() => readBand(m, A));
    assert.equal(creatorPayoutCapOrNull(m, 10n ** 18n), null);
    assert.throws(() => decodeAssetGrowthTiled(m, 0));
    const load = buildV22MarketCtx({ marketAddress: key(900).toBase58(), label: "T/A", programId: WRAPPER_PROGRAM_ID, data: m, readSlot: 1, registryData: null, vaultLpStateData: null });
    assert.ok(!load.ok && load.reason === "layout-unsupported");
  });
  it("N2: an unreadable cap is an ERROR outcome (rerun), never a 'no-surplus' string the wind-down counts as complete", () => {
    const v = payeeWindDownVerdict({ error: "layout-unsupported: x" }, null, 5n);
    assert.equal(v.ok, false);
    assert.equal(payeeWindDownVerdict("no-surplus", null, 5n).ok, true, "control: a string outcome is ok (why null must not become one)");
  });
});

describe("dlayer: ownership — the v2.2 layer drives D like B; the legacy path refuses both (N3 wording)", () => {
  it("layoutHealthFor: D unsupported on the legacy path with an accurate message; v22OwnedLayoutHealth ok for D and B", () => {
    const hd = layoutHealthFor(detectLayout(fx("sol-4107")), null);
    assert.equal(hd.kind, "unsupported");
    assert.match(hd.problem ?? "", /variant-D/);
    assert.match(hd.problem ?? "", /liveness repairs and ADL observation/);
    assert.doesNotMatch(hd.problem ?? "", /accrual crank only\)/);
    assert.doesNotMatch(hd.problem ?? "", /decodes variant D yet/);
    for (const n of ["sol-4107", "sol-4059"]) {
      const h = v22OwnedLayoutHealth(detectLayout(fx(n)), null);
      assert.equal(h.kind, "ok");
      assert.equal(h.problem, null);
    }
    const hb = layoutHealthFor(detectLayout(fx("sol-4059")), null);
    assert.match(hb.problem ?? "", /^variant-B \(VERSION 19\) market on the legacy cranker/, "B message unchanged");
  });
  it("leg cost model: D sizes like B", () => {
    assert.equal(legCostModelFor(D), V22_LEG_COST);
    assert.equal(legCostModelFor(B), V22_LEG_COST);
  });
});

describe("dlayer: end-to-end — the V22 loop's sweep delegate handles the migrated D market exactly as its B original", () => {
  afterEach(() => {
    setSweepDelegate(null);
    setLoneLpCrankSuppressor(null);
    setBondFeeDelegated(false);
    setProtectiveTrigger(null);
    setV22HealthProvider(null);
  });
  async function run(market: Uint8Array) {
    resetPairingStats();
    resetJobCounters();
    const M = key(900);
    const now = Number(decodeMarketRefreshState(market, 0).currentSlot);
    const f = fakeLoopConn({ readSlot: now, market, registry: registryBytes({ bound: true, ext: true, bond: false }), vaultLpState: vaultLpStateBytes(key(901), 0n), lpAccount: portfolioBytes({ owner: key(8), capital: 1000n, pnl: 0n, legs: [{ side: 0, basis: 5n }] }) });
    const lines: string[] = [];
    const entry = { marketAddress: M.toBase58(), label: "T/V22" };
    const loop = new V22Loop({ conn: f.conn as never, keeper: Keypair.generate(), programId: WRAPPER_PROGRAM_ID, markets: () => [entry], flags: v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_SWEEP: "on" }), dryRun: false, log: (l) => lines.push(l) });
    const handled = await loop.sweepDelegate({ conn: f.conn as never, keeper: Keypair.generate(), entry, marketData: market, slot: now, dryRun: false });
    const layout = (loop.healthFields().markets as Record<string, { layout: string }>)[M.toBase58()]?.layout;
    const norm = (s: string) => s.replace(/v2\.2-[bd]/g, "v2.2-X");
    return { handled, sent: f.sent.map((s) => s.tags), sims: f.sims.length, layout, lines: lines.map(norm) };
  }
  for (const [name, b, d] of [PAIRS[5], PAIRS[0], PAIRS[6]]) {
    it(`${name}: same handled verdict, same instruction tags, same logs; /health layout is v2.2-d vs v2.2-b`, async () => {
      const rb = await run(b);
      const rd = await run(d);
      assert.equal(rb.layout, "v2.2-b");
      assert.equal(rd.layout, "v2.2-d");
      assert.equal(rd.handled, rb.handled);
      assert.deepEqual(rd.sent, rb.sent);
      assert.equal(rd.sims, rb.sims);
      assert.deepEqual(rd.lines, rb.lines);
      assert.ok(!rd.lines.some((l) => /layout-unsupported|variant-D/.test(l)), rd.lines.join("\n"));
    });
  }
});

void PublicKey;
