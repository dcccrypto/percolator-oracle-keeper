/** The two alarms for a loss buffer that somebody empties (drains.ts). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { Drains } from "./drains.js";
import { Nodes } from "./nodes.js";
import { Outsider } from "./outsider.js";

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

test("the three largest falls each in the sentence of before, the largest first, and one line for the others", () => {
  const say = (i: number, to: number) => `the loss buffer of M${i} fell from $1000.00 to $${to}.00 within an hour`;
  assert.deepEqual(falls([])[0], []); assert.deepEqual(falls([100n])[0], [say(0, 900)]); assert.deepEqual(falls([30n, 50n, 40n])[0], [say(1, 950), say(2, 960), say(0, 970)]);
  assert.deepEqual(falls([30n, 50n, 40n, 60n])[0], [say(3, 940), say(1, 950), say(2, 960), "1 more loss buffer(s) fell within an hour, none by more dollars than these"]);
  const [thirteen, d] = falls([21n, 25n, 33n, 22n, 28n, 24n, 30n, 23n, 27n, 29n, 26n, 32n, 31n]); assert.equal(d.falling.size, 13);
  assert.deepEqual(thirteen, [say(2, 967), say(11, 968), say(12, 969), "10 more loss buffer(s) fell within an hour, none by more dollars than these"]);
});

test("in the answer, which ends after 12, neither falls nor old marks of empty markets hide a fall or our own keys", () => {
  for (const [idle, fall] of [[0, 13], [11, 1], [12, 1], [12, 13], [40, 40]] as const) {
    const key = Keypair.generate().publicKey, x = new Outsider({ nodes: new Nodes([{} as never], { now: () => 0, sleep: async () => undefined }), pins: {} as never, log: () => undefined, keys: [key] }) as any;
    x.slot = 1_000_000; x.sol.set(key.toBase58(), { x: 4e8, ms: 0, paid: 0 });
    for (let i = 0; i < idle; i++) { const k = Keypair.generate().publicKey.toBase58(); x.empty.set(k, { key: k, status: 0, buffer: 0n, markPrice: U, maxStaleness: 1_000n, lastOracleSlot: 0n }); }
    x.drains = Object.assign(falls(Array.from({ length: fall }, (_, i) => 21n + BigInt(i)))[1], { look: () => undefined });
    const r = x.verdict().reasons as string[], n = r.join("; ");
    assert.match(r[0], /^the loss buffer of M\d+ fell from /, n); assert.ok(r.some((y) => /^the key \S+ has 0\.400 SOL left$/.test(y)), n); assert.ok(r.length <= 12);
    if (idle) assert.ok(r.some((y) => y.includes("where nobody holds a position")), n);
  }
});
