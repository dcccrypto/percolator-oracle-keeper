import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { underFloor } from "./floors.js";

const key = (n: number) => new PublicKey(Buffer.alloc(32, n)), A = key(1), B = key(2);
const market = (o: object = {}) => ({ status: 0, markPrice: 1_000_000n, lastOracleSlot: 100n, maxStaleness: 50n, oiLong: 1_000n, oiShort: 1_000n, rawBasisLong: 1_000n, rawBasisShort: 1_000n, ...o });
const leg = (m: PublicKey, o: object = {}) => ({ market: m, side: 1, rawBasis: 100n, posPnl: 0n, cachedMm: 1_000n, lockedMm: 599n, ...o });
const ask = (capital: bigint, legs: object[], markets: [PublicKey, object][] = [[A, market()]], served = (_: string) => true, slot = 120n) => underFloor({ capital, legs } as any, new Map(markets.map(([k, m]) => [k.toBase58(), m])) as any, served, slot)?.market.toBase58() ?? null;

test("under the floor: free money, lock and own unpaid gain are less than three fifths of the margin, as the program counts", () => {
  assert.equal(ask(0n, [leg(A)]), A.toBase58()); assert.equal(ask(0n, [leg(A, { lockedMm: 600n })]), null); assert.equal(ask(1n, [leg(A)]), null, "free money counts"); assert.equal(ask(0n, [leg(A, { posPnl: 1n })]), null, "his gain there counts");
  assert.equal(ask(0n, [leg(A, { cachedMm: 1_001n, lockedMm: 600n })]), null, "rounded down");
});
test("a price that is too old, a market that ends, one that we do not serve and a position that is closed: nothing to send", () => {
  assert.equal(ask(0n, [leg(A)], [[A, market()]], () => true, 151n), null); assert.equal(ask(0n, [leg(A)], [[A, market({ status: 1 })]]), null); assert.equal(ask(0n, [leg(A)], [[A, market()]], () => false), null); assert.equal(ask(0n, [leg(A, { rawBasis: 0n, side: 0 })]), null); assert.equal(ask(0n, [leg(A)], []), null);
});
test("a gain in another market does not count, and of two the larger one goes first", () => {
  const two: [PublicKey, object][] = [[A, market()], [B, market()]]; assert.equal(ask(0n, [leg(A), leg(B, { lockedMm: 1_000n, posPnl: 5_000n })], two), A.toBase58()); assert.equal(ask(0n, [leg(A), leg(B, { rawBasis: 200n })], two), B.toBase58()); assert.equal(ask(0n, [leg(B, { rawBasis: 200n }), leg(A)], two), B.toBase58());
});
