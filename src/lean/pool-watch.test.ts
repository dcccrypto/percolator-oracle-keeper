import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { PoolWatch, TimeAverage, sqrtPrice, vaultPrice, type PoolDef } from "./pool-watch.ts";

const tok = (n: bigint) => { const d = Buffer.alloc(165); d[108] = 1; d.writeBigUInt64LE(n, 64); return d; }, pk = () => Keypair.generate().publicKey.toBase58();
function world(def: Partial<PoolDef> = {}, sol: bigint | null = 100_000_000n) {
  const cbs = new Map<string, (a: any, c: any) => void>(); let slotCb: any, t = 0; const p = { name: "MEME", quote: "SOL", baseDecimals: 6, quoteDecimals: 9, kind: "vaults", baseVault: pk(), quoteVault: pk(), ...def } as PoolDef & { baseVault: string; quoteVault: string; pool: string };
  const conn: any = { onAccountChange: (k: PublicKey, f: any) => (cbs.set(k.toBase58(), f), 1), onSlotChange: (f: any) => ((slotCb = f), 1), getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map(() => null) };
  const w = new PoolWatch({ conn, pools: [p], windowMs: 10_000, solUsd: () => sol, now: () => t }); return { w, p, at: (x: number) => { t = x; }, slot: (s: number) => slotCb({ slot: s }), set: (k: string, d: Buffer, slot: number, owner = PublicKey.default) => cbs.get(k)!({ data: d, owner }, { slot }) };
}
test("prices from vaults and from a square root", () => { assert.equal(vaultPrice(1_000_000n * 10n ** 6n, 50n * 10n ** 9n, 6, 9), 50n); assert.equal(vaultPrice(0n, 5n, 6, 9), 0n); const two = 2n << 64n; assert.equal(sqrtPrice(two, 6, 6, false), 4_000_000n); assert.equal(sqrtPrice(two, 6, 6, true), 250_000n); assert.equal(sqrtPrice(0n, 6, 6, false), 0n); });
test("the average: nothing before a whole window, a spike of 1 s in 10 s counts for a tenth", () => {
  const a = new TimeAverage(10_000); a.add(0, 100n); assert.equal(a.at(9_999), null); assert.equal(a.at(10_000), 100n); a.add(12_000, 200n); a.add(13_000, 100n); assert.equal(a.at(13_000), 110n); assert.equal(a.at(22_000), 110n); assert.equal(a.at(23_000), 100n); a.add(23_000, 300n); assert.equal(a.at(23_000), 100n);
});
test("two vaults of different slots are never mixed; one that moves alone counts after a while", async () => {
  const x = world(); await x.w.start(); x.slot(1); x.set(x.p.baseVault, tok(1_000n * 10n ** 6n), 1); x.set(x.p.quoteVault, tok(10n * 10n ** 9n), 1); assert.equal(x.w.spot("MEME"), 1_000_000n);
  x.set(x.p.baseVault, tok(500n * 10n ** 6n), 2); assert.equal(x.w.spot("MEME"), 1_000_000n); x.at(5); x.set(x.p.quoteVault, tok(20n * 10n ** 9n), 2); assert.equal(x.w.spot("MEME"), 4_000_000n);
  x.at(100); x.set(x.p.quoteVault, tok(40n * 10n ** 9n), 3); x.w.settle(); assert.equal(x.w.spot("MEME"), 4_000_000n); x.at(800); x.w.settle(); assert.equal(x.w.spot("MEME"), 8_000_000n); x.set(x.p.quoteVault, tok(1n), 2); assert.equal(x.w.spot("MEME"), 8_000_000n, "an older slot does not count"); x.w.stop();
});
test("a silent stream gives no price, and starts a new window when it is back", async () => {
  const x = world(); await x.w.start(); x.slot(1); x.set(x.p.baseVault, tok(1_000n * 10n ** 6n), 1); x.set(x.p.quoteVault, tok(10n * 10n ** 9n), 1); x.at(10_000); x.slot(40); assert.equal(x.w.quote("MEME")!.price, 1_000_000n); x.at(13_001); assert.equal(x.w.quote("MEME"), null);
  x.w.settle(); x.slot(60); assert.equal(x.w.quote("MEME"), null, "the old window is gone"); x.set(x.p.baseVault, tok(1_000n * 10n ** 6n), 60); x.set(x.p.quoteVault, tok(10n * 10n ** 9n), 60); assert.equal(x.w.quote("MEME"), null); x.at(23_001); x.slot(99); assert.equal(x.w.quote("MEME")!.price, 1_000_000n); x.w.stop();
});
test("without a SOL price there is no price; a pool of another program is refused; a dollar pool needs no SOL price", async () => {
  const x = world({}, null); await x.w.start(); x.slot(1); x.set(x.p.baseVault, tok(1n), 1); x.set(x.p.quoteVault, tok(1n), 1); assert.equal(x.w.spot("MEME"), null); x.w.stop();
  const own = pk(), y = world({ kind: "sqrt", pool: pk(), owner: own, offset: 65, inverted: false, quote: "USD", quoteDecimals: 6 } as any, null), d = Buffer.alloc(653); d.writeBigUInt64LE(2n, 73); await y.w.start(); y.slot(1); y.set(y.p.pool, d, 1); assert.equal(y.w.spot("MEME"), null); y.set(y.p.pool, d, 1, new PublicKey(own)); assert.equal(y.w.spot("MEME"), 4_000_000n); y.w.stop();
});
