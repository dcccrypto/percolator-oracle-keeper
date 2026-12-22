/**
 * Liveness hold without a cross-checked Hermes update: the hold cranks the price already on chain and posts nothing, so it must not
 * need one. HoldAwarePythAdapterPusher (pyth-hold.ts) does that on top of the vendored PythAdapterPusher.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { PythAdapterPusher, type AdapterConfig, type Market } from "./vendor/percolator-cli/lean/index.js";
import { HoldAwarePythAdapterPusher, trackFailureKind } from "./pyth-hold.ts";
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
  pusher = new Cls({ conn, adapterProgram, adapterCfg, percolator, market, feedId: BTC, source: { latest } as never, holdAllowed: () => allowed.v, now: () => NOW_MS, reuseBps: 2, maxUpdateAgeMs: 8_000 } as never);
  pusher.cfg = { maxFeedAge: 60n, maxConfBps: 100n, fundingBpsPerStep: 0n } as unknown as AdapterConfig;
  return pusher;
}
const allowed = { v: true };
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
  assert.match(src, /holdAllowed: \(\) => tracked\?\.hermesUnreachable\(\) \?\? false/, "the hold is served only while Hermes is unreachable");
  assert.match(src, /sources = \[tracked\.source\]/, "the quote keeper reads the tracked source");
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

test("holdAllowed() false (Hermes answered, its price failed the cross-check): the hold is NOT served, the call is the vendored refusal and nothing is cranked", async () => {
  allowed.v = false;
  try {
    await assert.rejects(push(build(HoldAwarePythAdapterPusher as never, { priceE6: 100_000_000_000n, ageSec: 5 }, () => null as never), mkt(99_990_000_000n), hold(100_000_000_000n)), /REFUSING to push: no cross-checked Pyth update/);
  } finally { allowed.v = true; }
});

test("trackFailureKind: Hermes unreachable -> true; a rejection is sticky (later Hermes failures stay false) until a good read; a throttled read keeps the state", async () => {
  const stats = { reads: 0, ok: 0, rejected: 0, hermesErrors: 0, maxDevBps: 0 };
  let latest: unknown = null, next: "hermes" | "rejected" | "ok" | "cached" = "hermes";
  const src = { name: "pyth", stats, latest: () => latest, read: async () => {
    if (next === "hermes") { stats.hermesErrors++; latest = null; return null; }
    if (next === "rejected") { stats.rejected++; latest = null; return null; }
    if (next === "ok") { stats.ok++; latest = { priceE6: 1n }; return { price: 1, tsMs: 1, fetchedMs: 1 }; }
    return null;
  } } as never;
  const t = trackFailureKind(src);
  assert.equal(t.hermesUnreachable(), false, "nothing read yet");
  for (const [k, want] of [["hermes", true], ["cached", true], ["rejected", false], ["cached", false], ["hermes", false], ["hermes", false], ["rejected", false], ["ok", false], ["cached", false], ["hermes", true], ["rejected", false], ["hermes", false]] as const) {
    next = k; await t.source.read(0); assert.equal(t.hermesUnreachable(), want, k);
  }
  assert.equal(t.source.name, "pyth"); assert.equal(t.source.stats, stats); assert.equal(t.source.latest(), latest);
});

test("a LIVE hold sends one transaction: [compute budget, adapter Crank] signed by the payer alone, no Pyth post, no scratch account, no system transfer", async () => {
  const payer = Keypair.generate(); let sent: Buffer | null = null;
  let pusher!: HoldAwarePythAdapterPusher;
  const conn = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => (k.equals(pusher.feedAccount)
      ? { data: mockPythBytes({ authority: Keypair.generate().publicKey, feedId: BTC, priceE6: 100_000_000_000n, confE6: 1_000n, publishTime: BigInt(Math.floor(NOW_MS / 1000) - 5), postedSlot: SLOT - 1n }), owner: PYTH_RECEIVER_PROGRAM_ID, lamports: 1, executable: false } : null)),
    getLatestBlockhashAndContext: async () => ({ context: { slot: Number(SLOT) }, value: { blockhash: "11111111111111111111111111111111" } }),
    simulateTransaction: async () => ({ context: { slot: Number(SLOT) }, value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Buffer) => { sent = Buffer.from(raw); return "sig"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", slot: Number(SLOT) + 1, err: null }] }),
  } as never;
  pusher = new HoldAwarePythAdapterPusher({ conn, payer, adapterProgram, adapterCfg, percolator, market, feedId: BTC, source: { latest: () => null } as never, holdAllowed: () => true, now: () => NOW_MS, confirmTimeoutMs: 5_000 } as never);
  pusher.cfg = { maxFeedAge: 60n, maxConfBps: 100n, fundingBpsPerStep: 0n } as unknown as AdapterConfig;
  const r = await pusher.push({ m: mkt(99_990_000_000n), slot: SLOT, hold: hold(100_000_000_000n) });
  assert.equal(r.posted, false); assert.equal(r.txs, 1); assert.equal(r.signatures, 1);
  const tx = Transaction.from(sent!);
  assert.deepEqual(tx.signatures.map((x) => x.publicKey.toBase58()), [payer.publicKey.toBase58()]);
  const progs = tx.instructions.map((i) => i.programId.toBase58());
  assert.equal(progs.filter((x) => x === adapterProgram.toBase58()).length, 1, "exactly one adapter instruction (the Crank)");
  assert.deepEqual([...new Set(progs.filter((x) => x !== adapterProgram.toBase58()))], [ComputeBudgetProgram.programId.toBase58()], "everything else is compute budget");
});

test("trackFailureKind: reads that overlap and finish in any order: a rejection is never hidden by an older read, and never re-opened by an older Hermes failure", async () => {
  // three reads start in order 0,1,2; each ends hermes / rejected / ok; every completion order is tried
  const kinds = ["hermes", "rejected", "ok"] as const;
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  let cases = 0;
  for (const k0 of kinds) for (const k1 of kinds) for (const k2 of kinds) for (const order of orders) {
    const ks = [k0, k1, k2];
    const stats = { reads: 0, ok: 0, rejected: 0, hermesErrors: 0, maxDevBps: 0 };
    let latest: unknown = null; const gates: (() => void)[] = [], waits: Promise<void>[] = [];
    let started = 0;
    const src = { name: "pyth", stats, latest: () => latest, read: async () => {
      const me = started++; await new Promise<void>((r) => { gates[me] = r; });
      if (ks[me] === "hermes") { stats.hermesErrors++; latest = null; return null; }
      if (ks[me] === "rejected") { stats.rejected++; latest = null; return null; }
      latest = { priceE6: 1n }; return { price: 1, tsMs: 1, fetchedMs: 1 };
    } } as never;
    const t = trackFailureKind(src);
    for (let i = 0; i < 3; i++) waits.push(t.source.read(0).then(() => undefined));
    for (const i of order) { gates[i](); await waits[i]; }
    // Safety: a read that ended rejected is always marked rejected (its own counter moved inside its window), so if the newest
    // outcome by start order is a rejection (no later good read), the hold is never allowed, whatever the completion order.
    // (Liveness is checked by the sequential test above; overlapping reads share the source's counters, so a good read that overlaps
    // another read's failure may be counted as that failure: that never allows a hold toward a rejected price and is not asserted.)
    const lastOk = ks.lastIndexOf("ok"), lastRej = ks.lastIndexOf("rejected");
    if (lastRej > lastOk) assert.equal(t.hermesUnreachable(), false, `rejected is newest: ${ks.join(",")} completing in order ${order.join(",")}`);
    cases++;
  }
  assert.equal(cases, 162);
});
