/**
 * J12 r3 (round-2 finding 10): the keeper appends the vault-LP tail only when the vault_lp_state LP equals the LP the WRAPPER
 * reads as bound (AssetVaultLpV18 record, the first asset with the bound bit). Pure tests; nothing touches a network.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import * as sdk from "@percolatorct/sdk";
import { vaultLpCounterpartyFor } from "./loop.ts";
import { wrapperBoundVaultLp } from "./market.ts";
import { wrapperSlotBase } from "../market-layout.ts";
import type { MarketLayout } from "../market-layout.ts";

const pk = () => Keypair.generate().publicKey;
const S = sdk as unknown as { ASSET_VAULT_LP_SLOT_OFF_P3: number; ASSET_VAULT_LP_LEN_P3: number; ASSET_VAULT_LP_FIELD_OFF_P3: { vaultLpPortfolio: number; flags: number } };

describe("J12 r3: vaultLpCounterpartyFor requires the wrapper's bound LP", () => {
  it("equal -> the LP; different / none -> null; undefined (not checked) -> the old rule", () => {
    const lp = pk();
    assert.ok(vaultLpCounterpartyFor(true, true, lp, lp, lp)?.equals(lp));
    assert.equal(vaultLpCounterpartyFor(true, true, lp, lp, pk()), null, "mismatch: no tail");
    assert.equal(vaultLpCounterpartyFor(true, true, lp, lp, null), null, "wrapper has no bound LP: no tail");
    assert.ok(vaultLpCounterpartyFor(true, true, lp, lp)?.equals(lp), "unchecked caller: unchanged");
    assert.equal(vaultLpCounterpartyFor(false, true, lp, lp, lp), null, "flag off");
    assert.equal(vaultLpCounterpartyFor(true, true, lp, pk(), lp), null, "not the round's LP");
  });
});

describe("J12 r3: wrapperBoundVaultLp decodes the AssetVaultLpV18 record like the wrapper", () => {
  const layout = { groupOff: 100, headerLen: 50, slotStride: 2000 } as unknown as MarketLayout;
  const blank = () => new Uint8Array(100 + 50 + 2000 * 3);
  const put = (d: Uint8Array, asset: number, lp: Uint8Array | null, bound: boolean) => {
    const off = wrapperSlotBase(layout, asset) + S.ASSET_VAULT_LP_SLOT_OFF_P3;
    if (lp) d.set(lp, off + S.ASSET_VAULT_LP_FIELD_OFF_P3.vaultLpPortfolio);
    d[off + S.ASSET_VAULT_LP_FIELD_OFF_P3.flags] = bound ? 1 : 0;
  };
  it("no bound record -> null", () => {
    assert.equal(wrapperBoundVaultLp(blank(), layout, 3), null);
  });
  it("the FIRST bound asset's portfolio (asset 1 here), as market_bound_vault_asset scans", () => {
    const d = blank();
    const lp1 = pk();
    const lp2 = pk();
    put(d, 1, lp1.toBytes(), true);
    put(d, 2, lp2.toBytes(), true);
    assert.ok(wrapperBoundVaultLp(d, layout, 3)?.equals(lp1));
  });
  it("an inconsistent record (bound bit with a zero key) does not decode -> null (fail closed: no tail)", () => {
    const d = blank();
    put(d, 0, null, true);
    assert.equal(wrapperBoundVaultLp(d, layout, 3), null);
  });
  it("a slot beyond the data -> null", () => {
    assert.equal(wrapperBoundVaultLp(new Uint8Array(10), layout, 3), null);
  });
});
