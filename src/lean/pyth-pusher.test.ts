import test from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { groupInstructions, feedsNeedingUpdate, PythPusher, MAX_TX_BYTES } from "./pyth-pusher.ts";
import { derivePythPriceFeedAccount } from "./vendor/percolator-cli/lean/pyth.js";

const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";

test("feedsNeedingUpdate: only feeds Hermes has newer data for", () => {
  const feeds = [{ name: "BTC", feedId: "a", pda: "x" }, { name: "SOL", feedId: "b", pda: "y" }, { name: "ETH", feedId: "c", pda: "z" }];
  const got = feedsNeedingUpdate(feeds, { BTC: 100n, SOL: 100n, ETH: 100n }, { BTC: 90n, SOL: 100n, ETH: null });
  assert.deepEqual(got.map((f) => f.name), ["BTC", "ETH"]);
});

test("groupInstructions keeps every transaction under the packet limit and preserves order", () => {
  const p = Keypair.generate().publicKey;
  const ixs = Array.from({ length: 40 }, (_, i) => SystemProgram.transfer({ fromPubkey: p, toPubkey: Keypair.generate().publicKey, lamports: i + 1 }));
  const groups = groupInstructions(ixs, p, 600_000);
  assert.ok(groups.length > 1);
  assert.deepEqual(groups.flat().map((x) => Number(x.data.readBigUInt64LE(4))), ixs.map((_, i) => i + 1));
  assert.ok(MAX_TX_BYTES < 1232);
});

test("groupInstructions cuts BEFORE a transaction passes 1232 bytes (instructions as big as the real verify-and-update ones) and every group really serializes", () => {
  const p = Keypair.generate(), prog = Keypair.generate().publicKey;
  const big = () => new TransactionInstruction({ programId: prog, keys: Array.from({ length: 7 }, () => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true })), data: Buffer.alloc(376, 1) });
  const ixs = [big(), big(), big(), big()];
  const groups = groupInstructions(ixs, p.publicKey, 315_000); // 3 of these together are ~1295 bytes: the old size check threw instead of cutting
  assert.ok(groups.length >= 2);
  for (const g of groups) {
    const t = new Transaction({ feePayer: p.publicKey, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 315_000 }), ...g);
    t.sign(p);
    assert.ok(t.serialize().length <= 1232);
  }
});

test("the pusher refuses a feed account that is not the shard push-oracle account", () => {
  const good = derivePythPriceFeedAccount(0, BTC).toBase58();
  assert.doesNotThrow(() => new PythPusher({ conn: {} as never, payer: Keypair.generate(), feeds: [{ name: "BTC", feedId: BTC, pda: good }] }));
  assert.throws(() => new PythPusher({ conn: {} as never, payer: Keypair.generate(), feeds: [{ name: "BTC", feedId: BTC, pda: Keypair.generate().publicKey.toBase58() }] }), /not the shard-0/);
});

test("dry-run switch: a dry pusher signs and sends nothing (council keeper-stack-r1 note 5)", async () => {
  const good = derivePythPriceFeedAccount(0, BTC).toBase58(), lines: string[] = [];
  const boom = () => { throw new Error("a dry pusher touched the chain"); };
  const conn = { getLatestBlockhash: boom, sendRawTransaction: boom, getSignatureStatuses: boom } as never;
  const p = new PythPusher({ conn, payer: Keypair.generate(), feeds: [{ name: "BTC", feedId: BTC, pda: good }], dry: true, log: (l) => lines.push(l) });
  assert.equal(await (p as unknown as { send(i: TransactionInstruction[]): Promise<string> }).send([]), "dry-run");
  assert.match(lines.join("\n"), /DRY would send/);
  const live = new PythPusher({ conn, payer: Keypair.generate(), feeds: [{ name: "BTC", feedId: BTC, pda: good }] });
  await assert.rejects(() => (live as unknown as { send(i: TransactionInstruction[]): Promise<string> }).send([]), /touched the chain/);
});
