// D8a: only an actual wrapper REFUSAL of a HELD push (InstructionError[i, "InvalidInstructionData"] at that push, in the
// preflight simulation or in the landed tx) sends that market's push unheld, with a critical alert; HELD is retried on the
// next clamp edge. RPC / transport errors (a thrown 429 or timeout, BlockhashNotFound, a Custom code) are never a refusal.
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import {
  V17_MAGIC, V17_EXPECTED_VERSION, V17_MARKET_GROUP_OFF, V17_MARKET_GROUP_LEN, V17_MARKET_ASSET_SLOT_LEN,
  V17_ASSET_ORACLE_WRAPPER_LEN, V17_ASSET_CONTROL_SEQUENCES_OFF,
} from "@percolatorct/sdk";
import { pushAuthMarkBatch, reconcilePushOutcomes } from "./auth-mark-pusher.ts";
import { heldRefusalAlerts, heldRefusedMarkets, isHeldRefusal, resetHeldRefusalsForTest } from "./held-flag-probe.ts";
import { nonComputeBudget } from "./test-ix.ts";
import { simInstructions } from "./sim-tx-test-helper.ts";

const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
const REFUSED = (ix: number) => ({ InstructionError: [ix, "InvalidInstructionData"] });

function account(): Uint8Array {
  const profileOff = V17_MARKET_GROUP_OFF + V17_MARKET_GROUP_LEN + 0 * V17_MARKET_ASSET_SLOT_LEN;
  const marketIdOff = profileOff + V17_ASSET_ORACLE_WRAPPER_LEN;
  const buf = new Uint8Array(marketIdOff + 8);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, V17_MAGIC, true);
  view.setUint16(8, V17_EXPECTED_VERSION, true);
  view.setBigUint64(marketIdOff, 1n, true);
  view.setBigUint64(profileOff + V17_ASSET_CONTROL_SEQUENCES_OFF, 0n, true);
  return buf;
}

/**
 * Fake devnet. `wrapper`: "old" refuses any 36 B push with InvalidInstructionData at its ix (like a pre-D8 wrapper);
 * "d8" accepts. `simThrow`: the simulate call itself throws (429 / timeout). `simErr`: a fixed non-refusal sim error.
 * Records every sent tx's push data lengths.
 */
function fakeConn(o: { wrapper: "old" | "d8"; simThrow?: string; simErr?: unknown }) {
  const simLens: number[][] = [];
  const sentLens: number[][] = [];
  let lastLens: number[] = [];
  const conn = {
    async getMultipleAccountsInfo(pks: unknown[]) {
      return pks.map(() => ({ data: account() }));
    },
    async simulateTransaction(tx: unknown) {
      const ixs = nonComputeBudget(simInstructions(tx));
      lastLens = ixs.map((ix) => ix.data.length);
      simLens.push(lastLens);
      if (o.simThrow) throw new Error(o.simThrow);
      if (o.simErr !== undefined) return { value: { err: o.simErr } };
      const bad = o.wrapper === "old" ? lastLens.findIndex((l) => l === 36) : -1;
      return { value: { err: bad >= 0 ? REFUSED(bad + 1) : null } };
    },
    async sendRawTransaction() {
      sentLens.push(lastLens);
      return "sig" + Math.random().toString(36).slice(2);
    },
  };
  return { conn: conn as never, simLens, sentLens };
}
const mk = () => Keypair.generate().publicKey.toBase58();

beforeEach(() => resetHeldRefusalsForTest());

describe("D8a isHeldRefusal: refusal is classified by error, not by RPC/transport failure", () => {
  it("only InstructionError[i, InvalidInstructionData] at the HELD push", () => {
    assert.equal(isHeldRefusal(REFUSED(1)), true);
    assert.equal(isHeldRefusal(REFUSED(1), 1), true);
    assert.equal(isHeldRefusal(REFUSED(2), 1), false, "another ix");
    for (const e of [
      null, undefined, "429 Too Many Requests", new Error("429 Too Many Requests"), new Error("timeout"),
      "BlockhashNotFound", { InstructionError: [1, { Custom: 19 }] }, { InstructionError: [1, "InvalidAccountData"] },
      "InvalidInstructionData", { err: "InvalidInstructionData" },
    ]) assert.equal(isHeldRefusal(e), false, JSON.stringify(e instanceof Error ? e.message : e));
  });
});

describe("D8a pusher: per-push fallback on an actual HELD refusal only", () => {
  it("pre-D8 wrapper refuses the HELD push in preflight: re-sent unheld (35 B) in the same cycle, critical alert, no strike; next edge tries HELD again", async () => {
    const m = mk();
    const f = fakeConn({ wrapper: "old" });
    const r1 = await pushAuthMarkBatch(f.conn, Keypair.generate(), [{ marketAddress: m, assetIndex: 0, priceE6: 700_000n, held: true }], 100n, BLOCKHASH, false);
    assert.deepEqual(r1.pushedMarkets, [m]);
    assert.deepEqual(f.simLens, [[36], [35]]);
    assert.deepEqual(f.sentLens, [[35]]);
    assert.deepEqual(heldRefusedMarkets(Date.now()), [m]);
    const a = heldRefusalAlerts(true, Date.now());
    assert.equal(a.length, 1);
    assert.equal(a[0].severity, "critical");
    // next clamp edge: HELD is tried first again
    await pushAuthMarkBatch(f.conn, Keypair.generate(), [{ marketAddress: m, assetIndex: 0, priceE6: 690_000n, held: true }], 101n, BLOCKHASH, false);
    assert.deepEqual(f.simLens.slice(2), [[36], [35]]);
  });

  it("a refused HELD push in a batch only downgrades that push; the other market keeps its form", async () => {
    const [h, n] = [mk(), mk()];
    const f = fakeConn({ wrapper: "old" });
    const r = await pushAuthMarkBatch(f.conn, Keypair.generate(), [
      { marketAddress: n, assetIndex: 0, priceE6: 1_000_000n },
      { marketAddress: h, assetIndex: 0, priceE6: 700_000n, held: true },
    ], 100n, BLOCKHASH, false);
    assert.equal(r.count, 2);
    assert.deepEqual(f.sentLens, [[35, 35]]);
    assert.deepEqual(heldRefusedMarkets(Date.now()), [h]);
  });

  it("D8 wrapper: HELD sent as 36 B, no refusal, no alert", async () => {
    const m = mk();
    const f = fakeConn({ wrapper: "d8" });
    await pushAuthMarkBatch(f.conn, Keypair.generate(), [{ marketAddress: m, assetIndex: 0, priceE6: 700_000n, held: true }], 100n, BLOCKHASH, false);
    assert.deepEqual(f.sentLens, [[36]]);
    assert.deepEqual(heldRefusalAlerts(true, Date.now()), []);
  });

  for (const t of ["429 Too Many Requests", "Request timed out"]) {
    it(`a thrown simulate (${t}) is NOT a refusal: the HELD push goes out HELD (36 B)`, async () => {
      const m = mk();
      const f = fakeConn({ wrapper: "old", simThrow: t });
      await pushAuthMarkBatch(f.conn, Keypair.generate(), [{ marketAddress: m, assetIndex: 0, priceE6: 700_000n, held: true }], 100n, BLOCKHASH, false);
      assert.deepEqual(f.sentLens, [[36]]);
      assert.deepEqual(heldRefusedMarkets(Date.now()), []);
    });
  }

  it("BlockhashNotFound in preflight is NOT a refusal: sent HELD", async () => {
    const m = mk();
    const f = fakeConn({ wrapper: "d8", simErr: "BlockhashNotFound" });
    await pushAuthMarkBatch(f.conn, Keypair.generate(), [{ marketAddress: m, assetIndex: 0, priceE6: 700_000n, held: true }], 100n, BLOCKHASH, false);
    assert.deepEqual(f.sentLens, [[36]]);
    assert.deepEqual(heldRefusedMarkets(Date.now()), []);
  });

  it("landed refusal (preflight could not run): the next push of that market goes unheld ONCE, then HELD again", async () => {
    const m = mk();
    const f = fakeConn({ wrapper: "old", simThrow: "429 Too Many Requests" });
    await pushAuthMarkBatch(f.conn, Keypair.generate(), [{ marketAddress: m, assetIndex: 0, priceE6: 700_000n, held: true }], 100n, BLOCKHASH, false);
    assert.deepEqual(f.sentLens, [[36]]);
    const statusConn = { getSignatureStatuses: async (sigs: string[]) => ({ value: sigs.map(() => ({ err: REFUSED(1) })) }) } as never;
    await reconcilePushOutcomes(statusConn, Date.now() + 120_000);
    assert.ok(heldRefusedMarkets(Date.now()).includes(m));
    await pushAuthMarkBatch(f.conn, Keypair.generate(), [{ marketAddress: m, assetIndex: 0, priceE6: 690_000n, held: true }], 101n, BLOCKHASH, false);
    assert.deepEqual(f.sentLens.at(-1), [35], "one unheld push after a landed refusal");
    await pushAuthMarkBatch(f.conn, Keypair.generate(), [{ marketAddress: m, assetIndex: 0, priceE6: 680_000n, held: true }], 102n, BLOCKHASH, false);
    assert.deepEqual(f.sentLens.at(-1), [36], "HELD again on the next edge");
  });
});
