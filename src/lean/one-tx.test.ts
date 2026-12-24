import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { CoSigner, agree, coreOneTx, fastCrank, pairDue, pairMessage, pairUnits, refusedLeg, type PairAsk, type Quote, type RelayLeg } from "./one-tx.ts";
import { LOADED_BYTES, ed25519Sign, v0Message, v1Message, wire } from "./tx-v1.ts";

const K = () => Keypair.generate(), pk = () => K().publicKey, bh = bs58.encode(Buffer.alloc(32, 7)), relay = pk(), core = pk(), root = pk(), set = pk();
const leg = (name: string, push = false): RelayLeg => ({ name, relay, cfg: pk(), market: pk(), source: pk(), relayPda: pk(), percolator: core, root, set, ...(push ? { push: { program: pk(), feed: pk(), policyTag: 0x07070707 } } : {}) });
const A = K(), B = K(), keys = { a: { key: A.publicKey, idx: 0 }, b: { key: B.publicKey, idx: 2 } }, legs = [leg("BTC"), leg("ETH"), leg("SOL")], NOW = 1_798_000_000_000;
const okSig = (msg: Buffer, sig: Buffer, k: PublicKey) => verify(null, msg, createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), k.toBuffer()]), format: "der", type: "spki" }), sig);
const mk = (q: Record<string, Quote | null>, o: Partial<ConstructorParameters<typeof CoSigner>[0]> = {}) => new CoSigner({ key: B, keys, legs, quote: (n) => q[n] ?? null, now: () => NOW, ...o });
const ask = (o: Partial<PairAsk> = {}, price = "87000000000"): PairAsk => ({ blockhash: bh, slot: "500", version: 1, priorityLamports: "0", legs: [{ name: "BTC", price, seenMs: NOW - 20 }], ...o });
const good: Record<string, Quote> = { BTC: { price: 87_010_000_000n, seenMs: NOW - 50 }, ETH: { price: 2_950_000_000n, seenMs: NOW - 10 } };

test("v1 frame: every field is where SIMD-0385 puts it", () => {
  const ix = SystemProgram.transfer({ fromPubkey: A.publicKey, toPubkey: B.publicKey, lamports: 5 }), m = v1Message([ix], { payer: A.publicKey, blockhash: bh, units: 777, priorityLamports: 9n }), b = m.bytes;
  assert.deepEqual([...b.subarray(0, 8)], [129, 1, 0, 1, 15, 0, 0, 0]); assert.equal(bs58.encode(b.subarray(8, 40)), bh); assert.deepEqual([b[40], b[41]], [1, 3]);
  assert.ok(new PublicKey(b.subarray(42, 74)).equals(A.publicKey)); const v = 42 + 96; assert.equal(b.readBigUInt64LE(v), 9n); assert.equal(b.readUInt32LE(v + 8), 777); assert.equal(b.readUInt32LE(v + 12), LOADED_BYTES);
  assert.deepEqual([...b.subarray(v + 16, v + 20)], [2, 2, 12, 0]); assert.deepEqual([...b.subarray(v + 20, v + 22)], [0, 1]); assert.equal(b.length, v + 22 + 12);
  const s = ed25519Sign(b, A), raw = wire(1, b, [s]); assert.ok(okSig(b, s, A.publicKey)); assert.deepEqual(raw.subarray(raw.length - 64), s); assert.equal(raw[0], 129);
});
test("v1 without a fee leaves the fee out; a budget instruction is refused; too big is refused", () => {
  const f = { payer: A.publicKey, blockhash: bh, units: 1 }; assert.equal(v1Message([SystemProgram.transfer({ fromPubkey: A.publicKey, toPubkey: B.publicKey, lamports: 1 })], f).bytes.readUInt32LE(4), 12);
  assert.throws(() => v1Message([ComputeBudgetProgram.setComputeUnitLimit({ units: 1 })], f), /frame/); const big = SystemProgram.transfer({ fromPubkey: A.publicKey, toPubkey: B.publicKey, lamports: 1 }); big.data = Buffer.alloc(4000); assert.throws(() => v1Message([big], f), RangeError);
});
test("v0 bytes are what web3.js reads back", () => { const m = v0Message([fastCrank(legs[0]!, keys, { a: 1n, b: 2n, slot: 3n, timeMs: 4n })], { payer: A.publicKey, blockhash: bh, units: 9_000 }), s = [ed25519Sign(m.bytes, A), ed25519Sign(m.bytes, B)]; assert.deepEqual(m.signers.map(String), [A, B].map((k) => k.publicKey.toBase58())); assert.equal(VersionedTransaction.deserialize(wire(0, m.bytes, s)).message.compiledInstructions.length, 2); });

test("co-signer: signs the same bytes that the leader builds, with its own price", () => {
  for (const version of [0, 1] as const) { const q = ask({ version }), r = mk(good).answer(q); assert.equal(r.legs[0]!.price, "87010000000");
    const m = pairMessage([{ leg: legs[0]!, a: { price: 87_000_000_000n, seenMs: NOW - 20 }, b: { price: 87_010_000_000n, seenMs: NOW - 50 } }], keys, 500n, { payer: A.publicKey, blockhash: bh, units: pairUnits([legs[0]!]), priorityLamports: 0n }, version); assert.ok(okSig(m.bytes, Buffer.from(r.sig, "base64"), B.publicKey)); }
});
test("co-signer refuses: what it does not know, old, future, apart, dear, too often", () => {
  const no = (q: PairAsk, re: RegExp, c = mk(good)) => assert.throws(() => c.answer(q), re);
  no(ask({ legs: [{ name: "DOGE", price: "1", seenMs: NOW }] }), /unknown market/); no(ask({ legs: [] }), /legs/); no(ask({ legs: [ask().legs[0]!, ask().legs[0]!] }), /legs/); no(ask({ version: 2 as any }), /version/);
  no(ask({}, "87200000000"), /against my/); no(ask({}, "0"), /against my/); no(ask(), /no price of my own/, mk({})); no(ask(), /no price of my own/, mk({ BTC: { price: 87_000_000_000n, seenMs: NOW - 2_001 } }));
  no(ask({ legs: [{ name: "BTC", price: "87000000000", seenMs: NOW - 2_001 }] }), /time/); no(ask({ legs: [{ name: "BTC", price: "87000000000", seenMs: NOW + 1_001 }] }), /time/); no(ask({ legs: [{ name: "BTC", price: "87000000000", seenMs: 1.5 }] }), /time/);
  no(ask({ priorityLamports: "100001" }), /priority/); no(ask(), /slot/, mk(good, { slot: () => 513n })); no(ask(), /slot/, mk(good, { slot: () => 491n })); mk(good, { slot: () => 512n }).answer(ask()); mk(good, { slot: () => 492n }).answer(ask());
  const c = mk(good, { maxPerMinute: 1 }); c.answer(ask()); no(ask(), /too many/, c);
  assert.throws(() => mk(good, { key: A }), /not pusher b/); assert.throws(() => new CoSigner({ key: A, keys: { a: keys.a, b: keys.a }, legs, quote: () => null }), /same key/);
});
test("agreement: 15 bps of the lower price, both ways round", () => { assert.ok(agree(10_000n, 10_015n)); assert.ok(agree(10_015n, 10_000n)); assert.ok(!agree(10_000n, 10_016n)); assert.ok(!agree(0n, 0n)); });

test("sizes: three markets fit an ordinary transaction, a token without a Pyth feed too", () => {
  const f = { payer: A.publicKey, blockhash: bh, units: 1 }, q = { price: 1n, seenMs: NOW }, size = (ls: RelayLeg[]) => { const m = pairMessage(ls.map((l) => ({ leg: l, a: q, b: q })), keys, 1n, f, 0); return m.bytes.length + 1 + 64 * m.signers.length; };
  assert.ok(size(legs) <= 1232, `${size(legs)}`); const u = leg("MEME", true); u.source = u.push!.feed; assert.ok(size([u]) <= 1232, `${size([u])}`);
});
test("when to send: every slot, on a gap to the mark, or on the timer", () => {
  const r = { every: 2, maxGapMs: 4_000 }; assert.ok(pairDue({ every: "slot", maxGapMs: 9e9 }, { price: 1n, mark: 1n, sinceSentMs: 0 })); assert.ok(!pairDue(r, { price: 100_019n, mark: 100_000n, sinceSentMs: 0 })); assert.ok(pairDue(r, { price: 100_020n, mark: 100_000n, sinceSentMs: 0 }));
  assert.ok(pairDue(r, { price: 99_980n, mark: 100_000n, sinceSentMs: 0 })); assert.ok(pairDue(r, { price: 1n, mark: 1n, sinceSentMs: 4_000 })); assert.ok(pairDue(r, { price: 1n, mark: null, sinceSentMs: 0 }));
});
test("Core lane: order of the steps, and the refused market is named", () => {
  const update: any = { vaa: Buffer.alloc(292), guardianSetIndex: 1, numSignatures: 3 }, feed: any = { feedId: Buffer.alloc(32, 1), message: Buffer.alloc(85), proof: Array(12).fill(Buffer.alloc(20)) };
  const ixs = coreOneTx({ payer: A.publicKey, seed: "p1-x", encodedVaa: pk(), update, feeds: [feed, feed, feed], legs, rentLamports: 1, shardId: 0 }), m = v1Message(ixs, { payer: A.publicKey, blockhash: bh, units: 1 });
  assert.equal(ixs.length, 11); assert.ok(m.bytes.length + 64 < 4096); assert.equal(m.signers.length, 1); assert.ok(ixs[7]!.keys[0]!.isSigner && ixs[7]!.keys[1]!.isWritable);
  assert.equal(refusedLeg({ InstructionError: [9, { Custom: 984 }] }, ixs, legs)!.leg.name, "ETH"); assert.equal(refusedLeg({ InstructionError: [9, { Custom: 984 }] }, ixs, legs)!.code, 984); assert.equal(refusedLeg({ InstructionError: [4, { Custom: 6 }] }, ixs, legs), null); assert.equal(refusedLeg("BlockhashNotFound", ixs, legs), null);
  assert.equal(refusedLeg({ InstructionError: [10, { Custom: 1 }] }, ixs, legs, 1)!.leg.name, "ETH"); void Transaction;
});
