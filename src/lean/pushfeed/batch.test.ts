import test from "node:test";
import assert from "node:assert/strict";
import { AddressLookupTableAccount, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { buildPostTx, MAX_TX_BYTES, minPostSize, planBatches, postIx, postTxSize, type Ctx } from "./batch.ts";
import { post, policyTagOf, type PostEntry } from "./client.ts";

const prog = new PublicKey("11111111111111111111111111111112");
const kp = Keypair.generate();
const set = Keypair.generate().publicKey;
const c: Ctx = { prog, pusher: kp.publicKey, set, keyIdx: 2 };
const entries = (n: number): PostEntry[] => Array.from({ length: n }, (_, i) => ({ feed: Keypair.generate().publicKey, price: 1_000_000n + BigInt(i), conf: 1_000n, pubTime: 1_800_000_000n, policyTag: 0xdeadbeef }));
const lutFor = (es: PostEntry[]) => new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 1, lastExtendedSlotStartIndex: 0, authority: kp.publicKey, addresses: [set, ...es.map((e) => e.feed)] } });

test("planBatches: at most 28 entries per batch even when bytes are no object", () => {
  const b = planBatches(Array.from({ length: 60 }, (_, i) => i), () => 0);
  assert.deepEqual(b.map((x) => x.length), [28, 28, 4]);
  assert.deepEqual(b.flat(), Array.from({ length: 60 }, (_, i) => i));
  assert.deepEqual(planBatches(Array.from({ length: 28 }, (_, i) => i), () => 0).map((x) => x.length), [28]);
});
test("planBatches: splits by MEASURED serialized size, not by a fixed count (legacy ~15 entries, v0 + LUT ~26)", () => {
  const es = entries(60), lut = lutFor(es);
  const legacy = planBatches(es, (b) => minPostSize(c, b, null));
  assert.ok(legacy.length >= 4 && legacy.every((b) => b.length <= 28));
  for (const b of legacy) assert.ok(postTxSize(c, b).legacy <= MAX_TX_BYTES);
  assert.ok(legacy[0]!.length < 20, `legacy first batch ${legacy[0]!.length}`);
  const v0 = planBatches(es, (b) => minPostSize(c, b, lut));
  assert.ok(v0[0]!.length > legacy[0]!.length);
  assert.ok(v0[0]!.length >= 24 && v0[0]!.length <= 28, `v0 first batch ${v0[0]!.length}`);
  for (const b of v0) assert.ok(minPostSize(c, b, lut) <= MAX_TX_BYTES);
  // one more entry than the planner put in the first batch would not have fit
  if (v0[0]!.length < 28) assert.ok(minPostSize(c, [...v0[0]!, v0[1]![0]!], lut) > MAX_TX_BYTES);
  assert.deepEqual(v0.flat(), es);
});
test("planBatches: an entry that can never fit is an error", () => {
  assert.throws(() => planBatches([1], () => 5000), /does not fit/);
});
test("Post data bytes equal client.ts post() for a fixed input (header, digest, 32-byte entries)", () => {
  const es: PostEntry[] = [
    { feed: new PublicKey(Buffer.alloc(32, 1)), price: 57_123_456n, conf: 12_345n, pubTime: 1_800_000_000n, policyTag: policyTagOf(Buffer.from("19ec539acae20fc27e1455a17978c60b1ea89a28268c773981637b6804116129", "hex")) },
    { feed: new PublicKey(Buffer.alloc(32, 2)), price: 1n, conf: 0n, pubTime: 5n, policyTag: 0xffffffff },
  ];
  const digest = Buffer.alloc(32, 0xab);
  const ix = postIx({ ...c, keyIdx: 5 }, es, digest);
  const ref = post(prog, { pusher: kp.publicKey, set, keyIdx: 5, digest, entries: es });
  assert.ok(ix.data.equals(ref.data));
  // independent byte check: [3, keyIdx, B, pad5, digest32, B x {price u64, conf u64, pubTime u64, policyTag u32, pad u32}]
  const d = ix.data;
  assert.equal(d.length, 40 + 64);
  assert.deepEqual([...d.subarray(0, 8)], [3, 5, 2, 0, 0, 0, 0, 0]);
  assert.ok(d.subarray(8, 40).equals(digest));
  assert.equal(d.readBigUInt64LE(40), 57_123_456n); assert.equal(d.readBigUInt64LE(48), 12_345n); assert.equal(d.readBigUInt64LE(56), 1_800_000_000n);
  assert.equal(d.readUInt32LE(64), 2589191193); assert.equal(d.readUInt32LE(68), 0);
  assert.equal(d.readUInt32LE(72 + 24), 0xffffffff);
  // accounts: pusher (signer), set, feed_1..feed_B (writable)
  assert.deepEqual(ix.keys.map((k) => [k.isSigner, k.isWritable]), [[true, false], [false, false], [false, true], [false, true]]);
  assert.ok(ix.keys[1]!.pubkey.equals(set)); assert.ok(ix.keys[2]!.pubkey.equals(es[0]!.feed));
});
test("buildPostTx: legacy when it fits, v0 + LUT when it does not; signed, <= 1232 B, round-trips", () => {
  const small = entries(3);
  const a = buildPostTx(c, kp, small, Buffer.alloc(32, 1), "11111111111111111111111111111111");
  assert.equal(a.mode, "legacy"); assert.ok(a.bytes <= MAX_TX_BYTES);
  const big = entries(24), lut = lutFor(big);
  assert.throws(() => buildPostTx(c, kp, big, Buffer.alloc(32), "11111111111111111111111111111111", null), /over 1232/);
  const b = buildPostTx(c, kp, big, Buffer.alloc(32, 2), "11111111111111111111111111111111", lut);
  assert.equal(b.mode, "v0"); assert.ok(b.bytes <= MAX_TX_BYTES);
  const back = VersionedTransaction.deserialize(b.tx.serialize());
  assert.equal(back.version, 0);
  assert.ok(back.signatures[0]!.some((x) => x !== 0));
  assert.equal(back.message.addressTableLookups.length, 1);
});
