/**
 * The keeper reads BOTH v2.2 market sizes: 4,059 B (variant B, the live devnet markets) and 4,107 B (variant D, what the
 * migrate-4107 wrapper creates, percolator-prog #808), and refuses any other VERSION-19 length.
 *
 * Fixtures:
 *   - v22-sol-market-v19.b64: a real 4,059-byte devnet market (live bytes, already used across the suite).
 *   - src/test-fixtures/v22d-sol-market-4107-migrated.b64: the same market rewritten to 4,107 bytes exactly the way the wrapper's tag 126
 *     does it (src/migrate_market_4107.rs `migrate_market_bytes`: drop the 16-byte `public_b_chunk_atoms` at header 32 +
 *     182, insert 32 bytes `raw_basis_sum_{long,short}_q` at AssetState 321, append 32 bytes `provider_protection_floor`
 *     at the end of the engine slot). `migrateTo4107` below re-derives it; the test asserts the committed bytes match.
 *     No real 4,107-byte market exists yet (the migrate-4107 wrapper is not deployed), so this is the closest real bytes.
 *
 * Before a decoder is compared, distinctive values are planted into the 4,059-byte market at variant-B offsets and the
 * account is migrated, so every field sits at its variant-D offset with a known value. Each keeper decoder must then
 * read the 4,107-byte account exactly as it reads the 4,059-byte one. This file uses only APIs that existed before the
 * dual layout: on the old code the 4,107-byte account is "unknown" to detectLayout and read 16 bytes off by
 * selectMarketGroupOffset / decodeTerminalState, so these tests fail there.
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/dual-layout-4107.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { detectLayout, engineSlotBase, layoutById } from "./market-layout.ts";
import { decodeMarketRefreshState } from "./positioned-refresh.ts";
import { decodeTerminalState, isLiveMarket, marketMode } from "./market-state.ts";
import { parsePushAuthMarkGenerationFields } from "./auth-mark-pusher.ts";
import { assetSlotOffset, selectMarketGroupOffset } from "../wrapper-market-group-offset.ts";
import { decodeLivenessState } from "./liveness-repair.ts";
import { decodeAdlState } from "./adl-state.ts";
import { decodeBandPins } from "./push-deadline.ts";
import { decodeSweepMarketState } from "./positioned-sweep.ts";
import { hedgedLockoutPlacement } from "./p2b-hedged-lockout.ts";
import { buildV22MarketCtx, readBand } from "./v22/market.ts";
import { readMarginParams } from "./v22/liquidation.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): Uint8Array =>
  new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", `${name}.b64`), "utf8").trim(), "base64"));

// ── the wrapper's 4,059 -> 4,107 byte rewrite (src/migrate_market_4107.rs), literal numbers from that file ──────────
const GROUP_OFF = 592;
const OLD_HEADER = 806;
const CHUNK_IN_HEADER = 32 + 182; // public_b_chunk_atoms
const WRAPPER_SLOT = 1024;
const OLD_ENGINE_SLOT = 1637;
const ASSET_INSERT = 321; // after oi_eff_short_q
const OLD_ONE_SLOT = 4059;
const NEW_ONE_SLOT = 4107;

function migrateTo4107(old: Uint8Array, rawBasisFill = 0, floorFill = 0): Uint8Array {
  const rest = old.length - GROUP_OFF - OLD_HEADER;
  assert.equal(rest % (WRAPPER_SLOT + OLD_ENGINE_SLOT), 0, "not a variant-B market");
  const n = rest / (WRAPPER_SLOT + OLD_ENGINE_SLOT);
  const out: number[] = [];
  const push = (b: Uint8Array) => { for (const x of b) out.push(x); };
  push(old.subarray(0, GROUP_OFF + CHUNK_IN_HEADER));
  push(old.subarray(GROUP_OFF + CHUNK_IN_HEADER + 16, GROUP_OFF + OLD_HEADER));
  for (let i = 0; i < n; i++) {
    const s = GROUP_OFF + OLD_HEADER + i * (WRAPPER_SLOT + OLD_ENGINE_SLOT);
    const e = s + WRAPPER_SLOT;
    push(old.subarray(s, e));
    push(old.subarray(e, e + ASSET_INSERT));
    push(new Uint8Array(32).fill(rawBasisFill));
    push(old.subarray(e + ASSET_INSERT, e + OLD_ENGINE_SLOT));
    push(new Uint8Array(32).fill(floorFill));
  }
  return Uint8Array.from(out);
}

// ── plant distinctive values at VARIANT-B offsets (layout row v2.2-b + the long-standing B band table) ────────────
const LB = layoutById("v2.2-b");
const G = GROUP_OFF;
const E = engineSlotBase(LB, 0);
const B_BAND_CFG = { bandBps: 281, bandMaxEpochSlots: 289, bandMaxPinSlots: 297, rentMaxE9PerSlot: 305, bandMaxPositionsPerSide: 313 };
const B_ASSET_BAND = { anchorSlot: 523, epoch: 531, uncertifiedLong: 539, uncertifiedShort: 547, liqPendingLong: 555, liqPendingShort: 563, pinSinceSlot: 571 };
const B_GROUP = { mode: 674, budget: 509, materialized: 565, resolvedSlot: 675, cTot: 365 };
const B_BACKING_LONG = 1075; // SDK variant-B engine slot backing_long (BackingBucketV16Account: expiry @88, status @96)

function plant(src: Uint8Array, resolved = false): Uint8Array {
  const b = Buffer.from(src);
  const u64 = (off: number, v: bigint) => b.writeBigUInt64LE(v, off);
  u64(G + LB.header.currentSlot, 509_453_500n);
  b[G + LB.header.lossStaleActive] = 1;
  u64(E + LB.asset.storedPosLong, 11n);
  u64(E + LB.asset.storedPosShort, 12n);
  u64(E + LB.asset.staleLong, 3n);
  u64(E + LB.asset.staleShort, 4n);
  u64(E + LB.asset.pendingOblLong, 5n);
  u64(E + LB.asset.pendingOblShort, 6n);
  u64(E + LB.asset.lossWeightSumLong, 77n);
  u64(E + LB.asset.lossWeightSumShort, 78n);
  b[E + LB.asset.modeLong] = 2;
  b[E + LB.asset.modeShort] = 1;
  u64(E + LB.slot.barrierLong, 31n);
  u64(E + LB.slot.barrierShort, 32n);
  u64(E + B_BACKING_LONG + 88, 509_000_001n);
  u64(G + B_BAND_CFG.bandBps, 130n);
  u64(G + B_BAND_CFG.bandMaxEpochSlots, 600n);
  u64(G + B_BAND_CFG.bandMaxPinSlots, 9_000n);
  u64(G + B_BAND_CFG.rentMaxE9PerSlot, 5_000n);
  u64(G + B_BAND_CFG.bandMaxPositionsPerSide, 256n);
  u64(E + B_ASSET_BAND.anchorSlot, 509_400_000n);
  u64(E + B_ASSET_BAND.epoch, 9n);
  u64(E + B_ASSET_BAND.uncertifiedLong, 1n);
  u64(E + B_ASSET_BAND.uncertifiedShort, 2n);
  u64(E + B_ASSET_BAND.liqPendingLong, 3n);
  u64(E + B_ASSET_BAND.liqPendingShort, 4n);
  u64(E + B_ASSET_BAND.pinSinceSlot, 509_452_000n);
  if (resolved) {
    b[G + B_GROUP.mode] = 1;
    u64(G + B_GROUP.resolvedSlot, 509_453_400n);
    u64(G + B_GROUP.cTot, 4_242n);
    u64(G + B_GROUP.materialized, 0n);
  }
  return new Uint8Array(b);
}

const RAW_B = fixture("v22-sol-market-v19");
const B = plant(RAW_B);
// 0xAB in the 32 inserted bytes / 0xCD in the new tail: a decoder that reads variant-B offsets on the 4,107-byte account
// lands in garbage instead of in a lucky zero.
const D = migrateTo4107(B, 0xab, 0xcd);
const B_RES = plant(RAW_B, true);
const D_RES = migrateTo4107(B_RES, 0xab, 0xcd);

describe("fixtures: a real 4,059-byte market and its 4,107-byte migration", () => {
  it("sizes, and the committed 4,107-byte fixture is the wrapper rewrite of the 4,059-byte one", () => {
    assert.equal(RAW_B.length, OLD_ONE_SLOT);
    assert.equal(D.length, NEW_ONE_SLOT);
    // Kept out of __fixtures__ (whose "every real fixture" scans hold live chain bytes only): this one is synthetic.
    const committed = new Uint8Array(Buffer.from(readFileSync(join(here, "..", "test-fixtures", "v22d-sol-market-4107-migrated.b64"), "utf8").trim(), "base64"));
    assert.deepEqual(committed, migrateTo4107(RAW_B));
    // VERSION 19, kind 1, max_market_slots 1 unchanged by the rewrite
    assert.equal(new DataView(D.buffer).getUint16(8, true), 19);
    assert.equal(D[10], 1);
    assert.equal(new DataView(D.buffer).getUint32(G + 34, true), 1);
  });
});

describe("every keeper market decoder reads the 4,107-byte market like the 4,059-byte one", () => {
  it("detectLayout: 4,059 = v2.2-b, 4,107 = v2.2-d, one slot each", () => {
    const b = detectLayout(B);
    const d = detectLayout(D);
    assert.equal(b.known && b.layout.id, "v2.2-b");
    assert.equal(d.known, true, d.known ? "" : d.reason);
    assert.equal(d.known && d.layout.id, "v2.2-d");
    assert.equal(d.known && d.slots, 1);
  });

  it("refresh state (header clock, lifecycle, stored / stale counts, loss-stale inputs)", () => {
    const b = decodeMarketRefreshState(B, 0);
    assert.deepEqual([b.storedPosLong, b.storedPosShort, b.staleLong, b.staleShort, b.currentSlot, b.lossStaleActive], [11n, 12n, 3n, 4n, 509_453_500n, true]);
    assert.deepEqual(decodeMarketRefreshState(D, 0), b);
  });

  it("terminal state / market mode (live and resolved)", () => {
    assert.deepEqual(decodeTerminalState(D), decodeTerminalState(B));
    assert.equal(marketMode(D), 0);
    assert.equal(isLiveMarket(D), true);
    const r = decodeTerminalState(B_RES);
    assert.deepEqual(r, { kind: "resolved", budget: 50_000_000n, materializedPortfolios: 0n, resolvedSlot: 509_453_400n, cTot: 4_242n });
    assert.deepEqual(decodeTerminalState(D_RES), r);
    assert.equal(marketMode(D_RES), 1);
  });

  it("oracle push path: wrapper slot at 592 + 790 and the same profile / control sequence / market id", () => {
    const g = selectMarketGroupOffset(D);
    assert.equal(g.ok, true);
    if (g.ok) assert.equal(assetSlotOffset(g, 0), 592 + 790);
    const fb = parsePushAuthMarkGenerationFields(B, 0);
    assert.notEqual(fb, null);
    assert.deepEqual(parsePushAuthMarkGenerationFields(D, 0), fb);
  });

  it("band / rent words", () => {
    const db = detectLayout(B);
    const dd = detectLayout(D);
    assert.ok(db.known && dd.known);
    if (!db.known || !dd.known) return;
    const b = readBand(B, db.layout);
    assert.deepEqual([b.bandBps, b.maxEpochSlots, b.maxPinSlots, b.rentMaxE9PerSlot, b.maxPositionsPerSide, b.epoch, b.pinSinceSlot], [130n, 600n, 9_000n, 5_000n, 256n, 9n, 509_452_000n]);
    assert.deepEqual(readBand(D, dd.layout), b);
    const pins = decodeBandPins(B, 509_453_500n);
    assert.equal(pins.length, 1);
    assert.deepEqual(decodeBandPins(D, 509_453_500n), pins);
  });

  it("liveness repairs (side modes, counts, barriers, backing buckets)", () => {
    const b = decodeLivenessState(B, 0);
    assert.equal(b.sides[0].mode, 2);
    assert.equal(b.sides[1].pendingDomainLossBarrier, 32n);
    assert.equal(b.buckets[0].expirySlot, 509_000_001n);
    assert.deepEqual(decodeLivenessState(D, 0), b);
  });

  it("ADL state, margin params, sweep state, hedged-lockout placement", () => {
    assert.deepEqual(decodeAdlState(D, 0), decodeAdlState(B, 0));
    const db = detectLayout(B);
    const dd = detectLayout(D);
    assert.ok(db.known && dd.known);
    if (!db.known || !dd.known) return;
    const mb = readMarginParams(B, db.layout, 1);
    assert.notEqual(mb, null);
    assert.deepEqual(readMarginParams(D, dd.layout, 1), mb);
    const sb = decodeSweepMarketState(B, 0);
    assert.notEqual(sb, null);
    const sd = decodeSweepMarketState(D, 0);
    assert.equal(sd?.layoutId, "v2.2-d");
    assert.deepEqual({ ...sd, layoutId: sb?.layoutId }, sb);
    const hb = hedgedLockoutPlacement(B, 0, 509_453_500);
    const hd = hedgedLockoutPlacement(D, 0, 509_453_500);
    assert.deepEqual(hb?.v22, { bandBps: 130, nowSlot: 509_453_500n });
    assert.deepEqual(hd?.v22, hb?.v22);
    assert.equal(hd?.assetStateOff, 592 + 790 + 1024);
  });

  it("growth record (wrapper slot + 672) is read from the variant-D wrapper slot", async () => {
    // release/v2.2: #533's decodeAssetGrowthForMarket == the ops line's decodeAssetGrowthTiled (#527)
    const { decodeAssetGrowthTiled: decodeAssetGrowthForMarket } = await import("./market-layout.ts");
    const withGrowth = (m: Uint8Array, slotOff: number): Uint8Array => {
      const c = Buffer.from(m);
      c.writeUInt16LE(1, slotOff + 672 + 38); // AssetGrowthV19.version = GROWTH_VERSION
      return new Uint8Array(c);
    };
    const gb = decodeAssetGrowthForMarket(withGrowth(B, 592 + 806), 0);
    const gd = decodeAssetGrowthForMarket(withGrowth(D, 592 + 790), 0);
    assert.notEqual(gb, null);
    assert.deepEqual(gd, gb);
  });
});

describe("a VERSION-19 market of any other size is refused, loudly", () => {
  const sizes = [
    { len: NEW_ONE_SLOT + 1, why: "4,107 + 1" },
    { len: NEW_ONE_SLOT - 1, why: "4,107 - 1" },
    { len: 4043, why: "variant C (790 + 2,661), never on chain" },
    { len: 592 + 806 + 2725, why: "B header + D slot" },
  ];
  for (const s of sizes) {
    it(`${s.len} B (${s.why})`, () => {
      const acct = new Uint8Array(s.len);
      acct.set(D.subarray(0, Math.min(s.len, D.length)));
      const det = detectLayout(acct);
      assert.equal(det.known, false);
      if (!det.known) assert.match(det.reason, new RegExp(`length ${s.len}`));
      const g = selectMarketGroupOffset(acct);
      assert.equal(g.ok, false);
      assert.equal(decodeTerminalState(acct), null);
      assert.equal(marketMode(acct), null);
      assert.throws(() => decodeMarketRefreshState(acct, 0), /unknown market layout/);
    });
  }
});

describe("v2.2 layer on a 4,107-byte market", () => {
  // release/v2.2: #533 (on SDK 9aff57df, 10,603 B portfolios) refused D portfolio jobs here. The release pins SDK d13e1a48
  // (10,607 B / disc 20, the fresh devnet) and keeps the ops line's #527, which drives D through the v2.2 layer, so the
  // gate is lifted: a D market builds a context exactly like its B twin, with D's own band words.
  it("is driven by the v2.2 layer like its 4,059-byte twin (SDK pin reads 10,607-byte portfolios)", () => {
    const load = buildV22MarketCtx({
      marketAddress: new PublicKey(new Uint8Array(32).fill(7)).toBase58(),
      label: "D",
      programId: new PublicKey(new Uint8Array(32).fill(9)),
      data: D,
      readSlot: 509_453_500,
      registryData: null,
      vaultLpStateData: null,
    });
    assert.equal(load.ok, true, load.ok ? "" : `${load.reason}: ${load.detail}`);
    // the 4,059-byte market is still accepted
    const b = buildV22MarketCtx({
      marketAddress: new PublicKey(new Uint8Array(32).fill(7)).toBase58(),
      label: "B",
      programId: new PublicKey(new Uint8Array(32).fill(9)),
      data: B,
      readSlot: 509_453_500,
      registryData: null,
      vaultLpStateData: null,
    });
    assert.equal(b.ok, true, b.ok ? "" : b.detail);
    if (load.ok && b.ok) assert.deepEqual(load.ctx.band, b.ctx.band, "D's band words (+32 / -16) decode to B's values");
  });
});
