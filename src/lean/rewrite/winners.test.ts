import assert from "node:assert/strict";
import { test } from "node:test";
import { given, pairsOf, share, sideOver, strain, wealthOf } from "./winners.js";

const U = 1_000_000n, book = { loss: 0n, mark: U, slot: 0n }, at = (x: Partial<{ loss: bigint; mark: bigint; slot: bigint; equity: bigint; wealth: bigint; position: bigint }>) => strain({ ...book, loss: x.loss ?? 0n }, { mark: x.mark ?? U, slot: x.slot ?? 0n, equity: x.equity ?? 50_000n * U, ...(x.wealth !== undefined ? { wealth: x.wealth } : {}), position: x.position ?? 0n });
test("how far a pool is from the line where its winners are closed: a fifth of its money lost, or a position worth half of it", () => {
  assert.equal(at({}), 0); assert.equal(at({ loss: 10_000n * U }), 1_000); assert.equal(at({ loss: 5_000n * U }), 500); assert.equal(at({ position: 25_000n * U }), 1_000); assert.equal(at({ position: -25_000n * U }), 1_000, "short or long");
  assert.equal(at({ position: -10_000n * U, mark: 2n * U }), 1_000, "short 10,000 at 1, now 2: lost 10,000"); assert.equal(at({ position: -20_000n * U, mark: (U * 11n) / 10n }), 880, "worth 22,000, more than what 2,000 lost say"); assert.equal(at({ loss: 10_000n * U, position: -10_000n * U, mark: U / 2n }), 500, "a gain of 5,000 since pays it back");
  assert.equal(at({ loss: 10_000n * U, slot: 216_000n }), 500, "a tenth of the pool is forgotten in a day"); assert.equal(at({ loss: 10_000n * U, slot: 432_000n }), 0, "and all of a fifth in two, however long nobody looked"); assert.equal(at({ loss: 200_000n * U, slot: 9n * 216_000n }), 15_500); assert.equal(at({ loss: 2_000_000n * U, slot: 9_000n * 216_000n }), (2_000_000 - 365 * 5_000) / 10, "a year at most"); assert.equal(at({ equity: 0n }), 0); assert.equal(at({ equity: 0n, position: 1n }), 1e6, "no money left");
});

test("how much op 23 closes: what the larger side holds above half of the pool's money, the pool's own position not counted, and only what was opened in its seats", () => {
  const m = { markPrice: 2n * U, oiLong: 9_000n * U, oiShort: 8_000n * U, rawBasisLong: 9_000n * U, rawBasisShort: 8_000n * U }, over = (b: { long: bigint; short: bigint }, money: bigint, pool: bigint, x = m) => sideOver({ long: b.long * U, short: b.short * U }, x, money * U, pool * U) / U;
  assert.equal(over({ long: 9_000n, short: 7_000n }, 20_000n, -1_000n), 4_000n, "worth 18,000, half is 10,000"); assert.equal(over({ long: 9_000n, short: 7_000n }, 40_000n, -1_000n), 0n); assert.equal(over({ long: 6_000n, short: 8_000n }, 20_000n, 3_000n), 3_000n, "the shorts"); assert.equal(over({ long: 9_000n, short: 1_000n }, 20_000n, 3_000n), 1_000n, "3,000 of the longs are the pool's own"); assert.equal(over({ long: 5_500n, short: 0n }, 20_000n, 0n), 500n);
  assert.equal(over({ long: 9_000n, short: 0n }, 20_000n, 0n, { ...m, oiLong: 6_000n * U }), 1_000n, "after an Op 12 on the other side units are worth less than a contract"); assert.equal(over({ long: 9_000n, short: 0n }, 20_000n, 0n, { ...m, markPrice: 0n }), 0n); assert.equal(at({ loss: 10_000n * U, wealth: 100_000n * U }), 500, "what the market owes the pool counts as its money");
  const m2 = { key: "m", kLong: 0n, kShort: 0n, aLong: 1n, aShort: 1n, oiLong: 1n, oiShort: 1n, rawBasisLong: 1n, rawBasisShort: 1n } as any, leg = { market: { toBase58: () => "m" }, side: 1, rawBasis: 1n, entryK: 0n, posPnl: 7n }, p = { capital: 10n, totalLockedMm: 5n, legs: [leg] } as any; assert.equal(wealthOf(p, m2), 22n); assert.equal(wealthOf({ ...p, legs: [] }, m2), 15n);
});

test("the places of a round: two thirds for the largest pools as far as they need them, the rest one for each in turn", () => {
  const list = (n: number, size: bigint, name: string) => ({ size, items: Array.from({ length: n }, (_, i) => ({ key: `${name}${i}` })) as any[] }), who = (l: any[]) => l.map((x) => x.key).join(" ");
  assert.equal(who(share([list(3, 1n, "a"), list(3, 1n, "b"), list(9, 9n, "c")], 6, 1)), "c0 c1 c2 c3 a0 b0"); assert.equal(who(share([list(3, 1n, "a"), list(1, 9n, "c")], 4, 1)), "c0 a0 a1 a2", "places that the largest does not need go to the others"); assert.equal(who(share([list(5, 1n, "a")], 2, 2)), "a0 a1 a2 a3"); assert.equal(share([], 4, 3).length, 0); assert.equal(who(share([list(2, 1n, "a"), list(2, 5n, "b")], 1, 1)), "a0", "one place: in turn");
});

test("which seats are closed against each other: the largest first, until it is enough; a refused pair keeps neither of the two from being tried with another one, and takes one place in a round", () => {
  const go = (longs: number[], shorts: number[], need: number, held: string[] = []) => { const l = (x: number[], n: string) => x.map((left, i) => ({ p: { key: `${n}${i}` }, left: BigInt(left) })); return pairsOf(l(longs, "L"), l(shorts, "S"), BigInt(need), new Set(held.map((x) => `two:${x}`))).map(([a, b]) => a.p.key + b.p.key).join(" "); };
  assert.equal(go([5, 4], [5, 4], 0), ""); assert.equal(go([5, 4], [5, 4], 5), "L0S0"); assert.equal(go([5, 4], [5, 4], 6), "L0S0 L1S1"); assert.equal(go([9], [5, 4], 9), "L0S0 L0S1"); assert.equal(go([1, 1, 1, 1], [9], 9), "L0S0 L1S0 L2S0", "three in a round");
  assert.equal(go([5, 4], [9], 5, ["L0:S0"]), "L1S0", "the only short is not left out"); assert.equal(go([9, 4], [5, 4, 3, 2], 20, ["L0:S0"]), "L0S1 L1S0", "the refused long uses one place"); assert.equal(go([5, 4, 3], [9, 2], 20, ["L0:S0"]), "L0S1 L1S0", "nor does the refused short use more"); assert.equal(go([5], [5], 5, ["L0:S0"]), "");
});

test("what a pool holds after it closed a seat: never more than it has against that seat, in both directions", () => {
  assert.equal(given(-1_500n, 2_000n), 0n); assert.equal(given(-2_000n, 1_500n), -500n); assert.equal(given(1_500n, -2_000n), 0n); assert.equal(given(1_500n, -500n), 1_000n); assert.equal(given(0n, -500n), 0n); assert.equal(given(0n, 500n), 0n); assert.equal(given(-700n, -100n), -700n, "a seat on its own side");
});
