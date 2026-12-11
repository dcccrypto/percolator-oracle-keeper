// Council j1-838-545-r6 note 3: with KEEPER_V22_PUSH_HELD_FLAG on but KEEPER_HELD_MARK_WITHHOLD=off, HELD can never be
// sent, so the probe must not run and no held-flag alert may be raised.
process.env.KEEPER_V22_PUSH_HELD_FLAG = "on";
process.env.KEEPER_HELD_MARK_WITHHOLD = "off";

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";

const loop = await import("./keeper-loop.ts");

describe("J1 r7 note 3: flag on + withhold off", () => {
  it("the probe is never started (no RPC)", () => {
    let calls = 0;
    const conn = {
      getSlot: async () => { calls++; return 1; },
      getAccountInfo: async () => null,
      simulateTransaction: async () => { calls++; throw new Error("unreached"); },
    } as never;
    const registry = { markets: [{ marketAddress: PublicKey.unique().toBase58(), assetIndex: 0 }] } as never;
    assert.equal(loop.maybeRunHeldProbe(conn, Keypair.generate(), registry, new Set(), 1_000_000), null);
    assert.equal(calls, 0);
  });
});
