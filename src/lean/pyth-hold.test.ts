/**
 * Liveness hold without a cross-checked Hermes update: the hold cranks the price already on chain and posts nothing, so it must not
 * need one. HoldAwarePythAdapterPusher (pyth-hold.ts) does that on top of the vendored PythAdapterPusher.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { PythAdapterPusher, type AdapterConfig, type Market } from "./vendor/percolator-cli/lean/index.js";
import { HoldAwarePythAdapterPusher } from "./pyth-hold.ts";
import { mockPythBytes } from "./mock-feed.ts";
import { PYTH_RECEIVER_PROGRAM_ID } from "./vendor/percolator-cli/lean/pyth.js";

const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const NOW_MS = 1_800_000_000_000, SLOT = 1_000n;
const adapterProgram = Keypair.generate().publicKey, adapterCfg = Keypair.generate().publicKey, percolator = Keypair.generate().publicKey, market = Keypair.generate().publicKey;

/** a Market with only the fields adapterCrankStep reads */
const mkt = (mark: bigint): Market => ({ markPrice: mark, maxMoveBps: 5n, lastOracleSlot: SLOT - 30n, oiLong: 1n, oiShort: 1n, rawBasisLong: 1n, rawBasisShort: 1n, fundingCfg: 0n } as unknown as Market);

function build(Cls: typeof PythAdapterPusher, onchain: { priceE6: bigint; ageSec: number } | null, latest: () => never | null) {
  let pusher!: PythAdapterPusher;
  const conn = { getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => (onchain && k.equals(pusher.feedAccount)
    ? { data: mockPythBytes({ authority: Keypair.generate().publicKey, feedId: BTC, priceE6: onchain.priceE6, confE6: 1_000n, publishTime: BigInt(Math.floor(NOW_MS / 1000) - onchain.ageSec), postedSlot: SLOT - 1n }),
        owner: PYTH_RECEIVER_PROGRAM_ID, lamports: 1, executable: false } : null)) } as never;
  pusher = new Cls({ conn, adapterProgram, adapterCfg, percolator, market, feedId: BTC, source: { latest } as never, now: () => NOW_MS, reuseBps: 2, maxUpdateAgeMs: 8_000 } as never);
  pusher.cfg = { maxFeedAge: 60n, maxConfBps: 100n, fundingBpsPerStep: 0n } as unknown as AdapterConfig;
  return pusher;
}
const hold = (price: bigint, tolBps = 50n) => ({ price, tolBps });
const push = (p: PythAdapterPusher, m: Market, h?: { price: bigint; tolBps: bigint }) => p.push({ m, slot: SLOT, dry: true, ...(h ? { hold: h } : {}) });

for (const [name, Cls] of [["HoldAwarePythAdapterPusher", HoldAwarePythAdapterPusher]] as const) {
  test(`${name}: Hermes down, on-chain feed fresh and within tolerance -> the hold cranks the on-chain price, posts nothing`, async () => {
    const r = await push(build(Cls as never, { priceE6: 100_000_000_000n, ageSec: 5 }, () => null as never), mkt(99_990_000_000n), hold(100_000_000_000n));
    assert.equal(r.posted, false);
    assert.equal(r.feedPrice, 100_000_000_000n);
    assert.ok(r.price > 99_990_000_000n, "the mark moves toward the on-chain price");
  });
  test(`${name}: Hermes down, on-chain feed too far from the hold target -> refused as a liveness hold (the keeper counts that as a skip)`, async () => {
    await assert.rejects(push(build(Cls as never, { priceE6: 101_000_000_000n, ageSec: 5 }, () => null as never), mkt(100_000_000_000n), hold(100_000_000_000n)), /REFUSING the liveness hold/);
  });
  test(`${name}: Hermes down, on-chain feed too old for the adapter -> refused as a liveness hold`, async () => {
    await assert.rejects(push(build(Cls as never, { priceE6: 100_000_000_000n, ageSec: 3_600 }, () => null as never), mkt(100_000_000_000n), hold(100_000_000_000n)), /REFUSING the liveness hold/);
  });
  test(`${name}: Hermes down, no on-chain feed account -> refused as a liveness hold`, async () => {
    await assert.rejects(push(build(Cls as never, null, () => null as never), mkt(100_000_000_000n), hold(100_000_000_000n)), /REFUSING the liveness hold/);
  });
  test(`${name}: a hold never posts the Hermes update even when a fresh one is present`, async () => {
    const reading = { priceE6: 100_600_000_000n, confE6: 1n, fetchedMs: NOW_MS - 100, feed: { publishTime: BigInt(Math.floor(NOW_MS / 1000)) } } as never;
    const r = await push(build(Cls as never, { priceE6: 100_000_000_000n, ageSec: 5 }, () => reading), mkt(100_000_000_000n), hold(100_000_000_000n));
    assert.equal(r.posted, false);
    assert.equal(r.feedPrice, 100_000_000_000n);
  });
  test(`${name}: without a hold, no cross-checked Hermes update still means no push`, async () => {
    await assert.rejects(push(build(Cls as never, { priceE6: 100_000_000_000n, ageSec: 5 }, () => null as never), mkt(100_000_000_000n)), /REFUSING to push: no cross-checked Pyth update/);
  });
  test(`${name}: without a hold, a Hermes update older than maxUpdateAgeMs is still refused`, async () => {
    const old = { priceE6: 100_000_000_000n, confE6: 1n, fetchedMs: NOW_MS - 20_000, feed: { publishTime: BigInt(Math.floor(NOW_MS / 1000)) } } as never;
    await assert.rejects(push(build(Cls as never, { priceE6: 100_000_000_000n, ageSec: 5 }, () => old), mkt(100_000_000_000n)), /REFUSING to push: the Pyth update is/);
  });
}

test("vendored PythAdapterPusher (upstream behaviour, pinned): a hold with Hermes down is refused before the hold branch", async () => {
  // When a vendor bump makes this test fail, upstream fixed it: drop HoldAwarePythAdapterPusher and use the vendored class.
  await assert.rejects(push(build(PythAdapterPusher, { priceE6: 100_000_000_000n, ageSec: 5 }, () => null as never), mkt(99_990_000_000n), hold(100_000_000_000n)), /REFUSING to push: no cross-checked Pyth update/);
});

test("the keeper's price loop builds the hold-aware pusher, not the vendored one", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./keeper.ts", import.meta.url), "utf8");
  assert.match(src, /new HoldAwarePythAdapterPusher\(/);
  assert.doesNotMatch(src, /new PythAdapterPusher\(/);
});

test("the placeholder is not visible to a second push on the same pusher, before or after a hold, even while the hold is still awaiting", async () => {
  const p = build(HoldAwarePythAdapterPusher as never, { priceE6: 100_000_000_000n, ageSec: 5 }, () => null as never);
  const m = mkt(99_990_000_000n);
  const [h, n1] = await Promise.allSettled([push(p, m, hold(100_000_000_000n)), push(p, m)]);   // started together
  assert.equal(h.status, "fulfilled");
  assert.equal(n1.status, "rejected");
  assert.match(String((n1 as PromiseRejectedResult).reason), /REFUSING to push: no cross-checked Pyth update/);
  await assert.rejects(push(p, m), /REFUSING to push: no cross-checked Pyth update/);           // and after it
});

test("a hold on a pusher whose adapter cfg is not loaded yet loads it first and still leaves no placeholder behind", async () => {
  const p = build(HoldAwarePythAdapterPusher as never, { priceE6: 100_000_000_000n, ageSec: 5 }, () => null as never);
  const cfg = p.cfg!; p.cfg = null; let inits = 0;
  p.init = async () => { inits++; p.cfg = cfg; return cfg; };
  const [h, n1] = await Promise.allSettled([push(p, mkt(99_990_000_000n), hold(100_000_000_000n)), push(p, mkt(99_990_000_000n))]);
  assert.equal(h.status, "fulfilled");
  assert.equal(n1.status, "rejected");
  assert.ok(inits >= 1);
});
