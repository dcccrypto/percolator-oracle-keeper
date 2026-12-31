/** The two alarms for a loss buffer that somebody empties (drains.ts). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { Drains } from "./drains.js";

const U = 1_000_000n, market = Keypair.generate().publicKey, K = market.toBase58(), served = new Map([[K, { name: "ABC" }]]), S = 1n << 60n;
const m = (buffer: bigint) => new Map([[K, { key: K, buffer, markPrice: U, mmBps: 1_000n, oiLong: S, oiShort: S, rawBasisLong: S, rawBasisShort: S } as any]]);
const row = (key: string, usd: bigint, locked: bigint, more: object = {}) => ({ p: { key, legs: [{ market, side: 1, rawBasis: usd * U, lockedMm: locked }] }, slot: 1, readMs: 0, ...more }) as any;
const none = new Set<string>();

test("a buffer that falls by more than 2 % within an hour is an alarm, slower or less is none", () => {
  const d = new Drains(), at = (min: number, usd: bigint) => { d.look(served, m(usd * U), [], none, min * 60_000); return d.falling.get(K); };
  assert.equal(at(0, 1_000n), undefined); assert.equal(at(10, 980n), undefined, "2 % exactly"); assert.match(at(20, 979n)!, /ABC fell from \$1000\.00 to \$979\.00/); assert.ok(at(59, 979n), "still within the hour"); assert.equal(at(75, 979n), undefined, "the hour is over, and it stands still");
  const slow = new Drains(); for (let i = 0; i < 300; i++) { slow.look(served, m(1_000n * U - (BigInt(i) * U) / 4n), [], none, i * 60_000); assert.equal(slow.falling.size, 0, `${i} minutes at 1.5 % an hour`); }
  const up = new Drains(); up.look(served, m(100n * U), [], none, 0); up.look(served, m(1_000n * U), [], none, 20_000); up.look(served, m(900n * U), [], none, 40_000); assert.equal(up.falling.size, 1, "filled up, then emptied within a minute"); up.look(new Map(), m(900n * U), [], none, 180_000); assert.equal(up.falling.size, 0, "not served any more"); up.look(served, m(900n * U), [], none, 240_000); assert.equal(up.falling.size, 1, "hour kept across a gap"); up.look(new Map(), m(900n * U), [], none, 4_000_000); up.look(served, m(900n * U), [], none, 4_060_000); assert.equal(up.falling.size, 0, "dropped after an hour");
});

test("a portfolio with a position and almost nothing locked is named after a minute; the pool, small ones and closed ones are not", () => {
  const look = (rows: any[], pools = none) => { const d = new Drains(); d.look(served, m(U), rows, pools, 0); const first = d.unlocked.size; d.look(served, m(U), rows, pools, 61_000); assert.equal(first, 0, "not at once: it may be about to be closed"); return [...d.unlocked.values()]; };
  assert.match(look([row("bare", 1_000n, 0n)])[0], /bare has \$1000\.00 of ABC and only \$0\.00 locked/); assert.equal(look([row("bare", 1_000n, 4_999_999n)]).length, 1, "under a twentieth of $100"); assert.equal(look([row("fine", 1_000n, 5n * U)]).length, 0);
  assert.equal(look([row("small", 9n, 0n)]).length, 0); assert.equal(look([row("pool", 1_000n, 0n)], new Set(["pool"])).length, 0);
  const d = new Drains(); d.look(served, m(U), [row("x", 1_000n, 0n)], none, 0); d.look(served, m(U), [row("x", 1_000n, 100n * U)], none, 30_000); d.look(served, m(U), [row("x", 1_000n, 0n)], none, 61_000); assert.equal(d.unlocked.size, 0, "the minute starts again");
});

/** each market starts at $1000 and falls by the given dollars in the second minute: the falling buffers as `fell` says them, and the drains */
const falls = (fs: bigint[]): [string[], Drains] => { const d = new Drains(), keys = fs.map(() => Keypair.generate().publicKey.toBase58()), sv = new Map(keys.map((k, i) => [k, { name: `M${i}` }])), at = (f: (i: number) => bigint) => new Map(keys.map((k, i) => [k, { key: k, buffer: f(i) * U, markPrice: U, mmBps: 1_000n, oiLong: S, oiShort: S, rawBasisLong: S, rawBasisShort: S } as any]));
  d.look(sv, at(() => 1_000n), [], none, 0); d.look(sv, at((i) => 1_000n - fs[i]), [], none, 60_000); return [d.fell(), d]; };

test("falling buffers are one line: none, the sentence for one, and for more their number and the three largest falls, the largest first", () => {
  assert.deepEqual(falls([])[0], [], "none");
  assert.deepEqual(falls([100n])[0], ["the loss buffer of M0 fell from $1000.00 to $900.00 within an hour"], "one: the sentence of before");
  const [two, d2] = falls([30n, 50n]); assert.equal(d2.falling.size, 2);
  assert.deepEqual(two, ["2 loss buffers fell within an hour; the 2 largest falls, the largest first: the loss buffer of M1 fell from $1000.00 to $950.00; the loss buffer of M0 fell from $1000.00 to $970.00"], "two");
  const [thirteen, d13] = falls([21n, 25n, 33n, 22n, 28n, 24n, 30n, 23n, 27n, 29n, 26n, 32n, 31n]); assert.equal(d13.falling.size, 13, "all of them still in `falling`");
  assert.deepEqual(thirteen, ["13 loss buffers fell within an hour; the 3 largest falls, the largest first: the loss buffer of M2 fell from $1000.00 to $967.00; the loss buffer of M11 fell from $1000.00 to $968.00; the loss buffer of M12 fell from $1000.00 to $969.00"], "thirteen: one line, the number, three names");
});
