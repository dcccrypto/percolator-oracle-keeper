/**
 * D6: update markers of the price-source adapters (source-marker.ts) and their bookkeeping on the market stat.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEX_TYPES_WITH_MARKER, METEORA_DLMM_MARKER_OFF, RAYDIUM_CLMM_FEE_GROWTH_0_OFF, RAYDIUM_CLMM_FEE_GROWTH_1_OFF,
  RAYDIUM_CLMM_PROTOCOL_FEES_0_OFF, sourceMarkerFor,
} from "./source-marker.ts";
import { newMarketStat, recordRawPrice, recordSourceMarker, sourceLiveSince } from "./keeper-loop.ts";

describe("D6 sourceMarkerFor", () => {
  it("lists exactly the adapters with a marker; pumpswap has none", () => {
    assert.deepEqual([...DEX_TYPES_WITH_MARKER].sort(), ["meteora-dlmm", "raydium-clmm"]);
    assert.equal(sourceMarkerFor("pumpswap", new Uint8Array(400)), null);
    assert.equal(sourceMarkerFor("orca", new Uint8Array(2000)), null);
  });
  it("meteora-dlmm: last_update_timestamp (i64 @56)", () => {
    const d = new Uint8Array(904);
    const v = new DataView(d.buffer);
    v.setBigInt64(METEORA_DLMM_MARKER_OFF, 1_796_923_736n, true);
    assert.equal(sourceMarkerFor("meteora-dlmm", d), 1_796_923_736n);
    v.setBigInt64(METEORA_DLMM_MARKER_OFF, 1_796_923_800n, true);
    assert.equal(sourceMarkerFor("meteora-dlmm", d), 1_796_923_800n);
    assert.equal(sourceMarkerFor("meteora-dlmm", new Uint8Array(60)), null, "short account: no marker");
  });
  it("raydium-clmm: moves when either fee-growth counter or a protocol-fee counter moves", () => {
    const d = new Uint8Array(1544);
    const v = new DataView(d.buffer);
    const m0 = sourceMarkerFor("raydium-clmm", d);
    assert.equal(m0, 0n);
    v.setBigUint64(RAYDIUM_CLMM_FEE_GROWTH_0_OFF, 5n, true);
    const m1 = sourceMarkerFor("raydium-clmm", d);
    v.setBigUint64(RAYDIUM_CLMM_FEE_GROWTH_1_OFF + 8, 1n, true); // high half of fee_growth_global_1
    const m2 = sourceMarkerFor("raydium-clmm", d);
    v.setBigUint64(RAYDIUM_CLMM_PROTOCOL_FEES_0_OFF, 9n, true);
    const m3 = sourceMarkerFor("raydium-clmm", d);
    assert.equal(new Set([m0, m1, m2, m3]).size, 4);
    assert.equal(sourceMarkerFor("raydium-clmm", new Uint8Array(300)), null);
  });
});

describe("D6 recordSourceMarker / sourceLiveSince", () => {
  const stat = () => newMarketStat({ label: "A", marketAddress: "M", poolAddress: "p", dexType: "meteora-dlmm" });
  it("no marker: the price-unchanged clock decides", () => {
    const s = stat();
    recordRawPrice(s, 100n, 1_000);
    recordSourceMarker(s, undefined, 1_000);
    recordRawPrice(s, 100n, 9_000);
    recordSourceMarker(s, undefined, 9_000);
    assert.equal(sourceLiveSince(s), 1_000);
  });
  it("marker advancing on a flat price: live since the last advance", () => {
    const s = stat();
    for (const [t, m] of [[1_000, 1n], [2_000, 1n], [3_000, 2n], [4_000, 2n]] as const) {
      recordRawPrice(s, 100n, t);
      recordSourceMarker(s, m, t);
    }
    assert.equal(s.sourceUnchangedSince, 1_000);
    assert.equal(sourceLiveSince(s), 3_000);
  });
  it("price moving on a flat marker: live since the price moved", () => {
    const s = stat();
    recordRawPrice(s, 100n, 1_000); recordSourceMarker(s, 7n, 1_000);
    recordRawPrice(s, 101n, 5_000); recordSourceMarker(s, 7n, 5_000);
    assert.equal(sourceLiveSince(s), 5_000);
  });
  it("an adapter that drops its marker falls back to the price rule", () => {
    const s = stat();
    recordRawPrice(s, 100n, 1_000); recordSourceMarker(s, 7n, 8_000);
    recordSourceMarker(s, undefined, 9_000);
    assert.equal(sourceLiveSince(s), 1_000);
  });
});
