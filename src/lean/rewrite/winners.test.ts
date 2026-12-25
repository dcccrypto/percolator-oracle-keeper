import assert from "node:assert/strict";
import { test } from "node:test";
import { share, strain } from "./winners.js";

const U = 1_000_000n, book = { loss: 0n, mark: U, slot: 0n }, at = (x: Partial<{ loss: bigint; mark: bigint; slot: bigint; equity: bigint; position: bigint }>) => strain({ ...book, loss: x.loss ?? 0n }, { mark: x.mark ?? U, slot: x.slot ?? 0n, equity: x.equity ?? 50_000n * U, position: x.position ?? 0n });
test("how far a pool is from the line where its winners are closed: a fifth of its money lost, or a position worth half of it", () => {
  assert.equal(at({}), 0); assert.equal(at({ loss: 10_000n * U }), 1_000); assert.equal(at({ loss: 5_000n * U }), 500); assert.equal(at({ position: 25_000n * U }), 1_000); assert.equal(at({ position: -25_000n * U }), 1_000, "short or long");
  assert.equal(at({ position: -10_000n * U, mark: 2n * U }), 1_000, "short 10,000 at 1, now 2: lost 10,000"); assert.equal(at({ position: -20_000n * U, mark: (U * 11n) / 10n }), 880, "worth 22,000, more than what 2,000 lost say"); assert.equal(at({ loss: 10_000n * U, position: -10_000n * U, mark: U / 2n }), 500, "a gain of 5,000 since pays it back");
  assert.equal(at({ loss: 10_000n * U, slot: 216_000n }), 500, "a tenth of the pool is forgotten in a day"); assert.equal(at({ loss: 10_000n * U, slot: 432_000n }), 0, "and all of a fifth in two, however long nobody looked"); assert.equal(at({ loss: 200_000n * U, slot: 9n * 216_000n }), 15_500); assert.equal(at({ loss: 2_000_000n * U, slot: 9_000n * 216_000n }), (2_000_000 - 365 * 5_000) / 10, "a year at most"); assert.equal(at({ equity: 0n }), 0); assert.equal(at({ equity: 0n, position: 1n }), 1e6, "no money left");
});

test("the places of a round: two thirds for the largest pools as far as they need them, the rest one for each in turn", () => {
  const list = (n: number, size: bigint, name: string) => ({ size, items: Array.from({ length: n }, (_, i) => ({ key: `${name}${i}` })) as any[] }), who = (l: any[]) => l.map((x) => x.key).join(" ");
  assert.equal(who(share([list(3, 1n, "a"), list(3, 1n, "b"), list(9, 9n, "c")], 6, 1)), "c0 c1 c2 c3 a0 b0"); assert.equal(who(share([list(3, 1n, "a"), list(1, 9n, "c")], 4, 1)), "c0 a0 a1 a2", "places that the largest does not need go to the others"); assert.equal(who(share([list(5, 1n, "a")], 2, 2)), "a0 a1 a2 a3"); assert.equal(share([], 4, 3).length, 0); assert.equal(who(share([list(2, 1n, "a"), list(2, 5n, "b")], 1, 1)), "a0", "one place: in turn");
});
