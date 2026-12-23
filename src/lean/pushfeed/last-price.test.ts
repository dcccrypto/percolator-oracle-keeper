/** The last published price from the chain's history: two real devnet transactions of the program, and the cases they do not show. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import bs58 from "bs58";
import { Keypair, PublicKey } from "@solana/web3.js";
import { aggregationIn, lastPublished, type HistoryConn, type PostTx } from "./last-price.ts";

const REAL = JSON.parse(fs.readFileSync(new URL("./__fixtures__/agg-tx.json", import.meta.url), "utf8")) as { slot: number; signature: string; accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string }[]; logs: string[] }[];
const PF = new PublicKey("37zsudUeqZqWPe9C2UjMVaUeCAJHVnFpAyDMqgrAH8Ka");
const real = (i: number): PostTx => { const t = REAL[i]!; return { meta: { err: null, logMessages: t.logs, loadedAddresses: { writable: [], readonly: [] } },
  transaction: { message: { staticAccountKeys: t.accountKeys.map((k) => new PublicKey(k)), compiledInstructions: t.instructions.map((x) => ({ programIdIndex: x.programIdIndex, accountKeyIndexes: x.accounts, data: bs58.decode(x.data) })) } } }; };
const feedOf = (i: number, n: number) => new PublicKey(REAL[i]!.accountKeys[REAL[i]!.instructions[0]!.accounts[2 + n]!]!);
const hex = (...n: (bigint | number)[]) => `Program log: ${n.map((x) => `0x${x.toString(16)}`).join(", ")}`;
const agg = (price: number, count: number) => hex(165, price, 1, 90, count), skip = hex(164, 0, 4, 7, 7), done = hex(163, 0, 2, 1, 100);
/** a Post on `feeds` with these lines */
const PROGRAM = Keypair.generate().publicKey, post = (feeds: PublicKey[], lines: string[], over: { before?: string[]; op?: number; loaded?: boolean; err?: unknown; twice?: boolean } = {}): PostTx => {
  const head = [Keypair.generate().publicKey, Keypair.generate().publicKey, PROGRAM], ix = { programIdIndex: 2, accountKeyIndexes: [0, 1, ...feeds.map((_, i) => 3 + i)], data: Uint8Array.from([over.op ?? 3, 0, feeds.length]) };
  const call = [`Program ${PROGRAM} invoke [1]`, ...lines, `Program ${PROGRAM} consumed 5 of 9 compute units`, `Program ${PROGRAM} success`];
  return { meta: { err: over.err ?? null, logMessages: [...(over.before ?? []), ...call, ...(over.twice ? call : [])], loadedAddresses: { writable: over.loaded ? feeds : [], readonly: [] } },
    transaction: { message: { staticAccountKeys: over.loaded ? head : [...head, ...feeds], compiledInstructions: over.twice ? [ix, ix] : [ix] } } };
};
const [A, B, C] = [0, 1, 2].map(() => Keypair.generate().publicKey) as [PublicKey, PublicKey, PublicKey];

test("real transactions: the price of each feed, by its place in the Post and the number of the aggregation", () => {
  assert.deepEqual(aggregationIn(real(0), PF, feedOf(0, 0), 0x45n), { exact: 0x35f7e8an, maybe: [] });
  assert.deepEqual(aggregationIn(real(1), PF, feedOf(1, 0), 0x46n), { exact: 0x1c6dfdn, maybe: [] }); assert.deepEqual(aggregationIn(real(1), PF, feedOf(1, 1), 0x47n), { exact: 0xb0162d7n, maybe: [] });
  assert.deepEqual(aggregationIn(real(1), PF, feedOf(1, 0), 0x47n), { maybe: [] }, "the other feed's number"); assert.deepEqual(aggregationIn(real(1), Keypair.generate().publicKey, feedOf(1, 0), 0x46n), { maybe: [] });
});
test("two feeds with the same number: their place tells them apart, also behind a lookup table; without a line for every feed both are only possible", () => {
  for (const loaded of [false, true]) { const t = post([A, B, C], [agg(100, 9), skip, agg(300, 9), done], { loaded }); assert.equal(aggregationIn(t, PROGRAM, A, 9n)!.exact, 100n); assert.equal(aggregationIn(t, PROGRAM, C, 9n)!.exact, 300n); assert.deepEqual(aggregationIn(t, PROGRAM, B, 9n), { maybe: [] }); }
  assert.deepEqual(aggregationIn(post([A, B, C], [agg(100, 9), agg(300, 9), done]), PROGRAM, A, 9n), { maybe: [100n, 300n] });
  assert.deepEqual(aggregationIn(post([A], [agg(100, 9)], { twice: true }), PROGRAM, A, 9n), { maybe: [100n, 100n] }, "more than one Post in a transaction");
});
test("the same text from another program, a failed transaction and cut logs do not count", () => {
  const other = Keypair.generate().publicKey.toBase58(), fake = [`Program ${other} invoke [1]`, agg(1, 9), `Program log: Program ${PROGRAM} invoke [1]`, agg(1, 9), `Program log: x\nProgram ${PROGRAM} invoke [1]`, agg(1, 9), `Program ${other} success`];
  assert.deepEqual(aggregationIn(post([A], [agg(100, 9)], { before: fake }), PROGRAM, A, 9n), { exact: 100n, maybe: [] });
  assert.deepEqual(aggregationIn(post([A, B], [agg(100, 9)], { before: fake }), PROGRAM, A, 9n), { maybe: [100n] });
  const inner = [`Program ${PROGRAM} invoke [1]`, `Program ${other} invoke [2]`, agg(1, 9), `Program ${other} success`, agg(100, 9), `Program ${PROGRAM} success`], t = post([A], []); t.meta!.logMessages = inner; assert.equal(aggregationIn(t, PROGRAM, A, 9n)!.exact, 100n);
  assert.deepEqual(aggregationIn(post([A], [agg(100, 9)], { err: { InstructionError: [0, "x"] } }), PROGRAM, A, 9n), { maybe: [] });
  assert.equal(aggregationIn(post([A], [agg(100, 9), "Log truncated"]), PROGRAM, A, 9n), null);
  assert.deepEqual(aggregationIn(post([A], [agg(0, 9)]), PROGRAM, A, 9n), { maybe: [] }, "0 is no price"); assert.deepEqual(aggregationIn(post([A], [agg(100, 9)], { op: 10 }), PROGRAM, A, 9n), { maybe: [100n] });
});
/** newest first */
function chain(txs: [slot: number, tx: PostTx | null, err?: unknown][]) {
  const calls = { sigs: 0, tx: [] as string[] }, conn: HistoryConn = {
    async getSignaturesForAddress(_a, o) { calls.sigs++; const from = o.before ? Number(o.before) + 1 : 0; return txs.slice(from, from + o.limit!).map(([slot, , err], i) => ({ signature: `${from + i}`, slot, err: err ?? null })); },
    async getTransaction(s) { calls.tx.push(s); return txs[Number(s)]![1]; } };
  return { conn, calls, last: (slot: bigint, count: bigint) => lastPublished(conn, PROGRAM, A, slot, count) };
}
test("the slot and the number find the transaction, past newer ones and strangers' ones, on a later page too", async () => {
  const want = post([A, B], [agg(100, 9), agg(7, 9), done]), noise = post([A], [skip, done]);
  const c = chain([[120, noise], [100, null, "failed"], [100, noise], [100, want], [100, noise], [90, noise]]); assert.equal(await c.last(100n, 9n), 100n); assert.deepEqual(c.calls.tx, ["2", "3"]);
  assert.equal(await c.last(100n, 8n), undefined); assert.equal(await c.last(95n, 9n), undefined);
  const long = chain([...Array.from({ length: 2_500 }, (): [number, PostTx] => [200, noise]), [100, want]]); assert.equal(await long.last(100n, 9n), 100n); assert.deepEqual([long.calls.sigs, long.calls.tx.length], [3, 1]);
  const spam = chain([...Array.from({ length: 6_000 }, (): [number, PostTx] => [200, noise]), [100, want]]); assert.equal(await spam.last(100n, 9n), undefined, "a bounded search");
  assert.equal(await spam.last(100n, 9n), 100n, "that goes on where it stopped"); assert.deepEqual([spam.calls.sigs, spam.calls.tx.length], [7, 1]);
});
test("nobody can hide the price for good by naming the feed: N1 of round 5", async () => {
  const want = post([A, B], [agg(100, 9), agg(7, 9), done]), noise = post([A], [skip, done]), other = Keypair.generate().publicKey, spam = (n: number, slot = 200) => Array.from({ length: n }, (): [number, PostTx] => [slot, noise]);
  // more transactions than one search reads: every search gets 5,000 further, also when more come in meanwhile
  const txs: [number, PostTx][] = [...spam(23_000), [100, want]], far = chain(txs); for (let i = 0; i < 4; i++) { const n = far.calls.sigs; assert.equal(await far.last(100n, 9n), undefined); assert.equal(far.calls.sigs - n, 5); } assert.equal(await far.last(100n, 9n), 100n);
  { const l: [number, PostTx][] = [...spam(5_500), [100, want]], d = chain(l); await d.last(100n, 9n); l.splice(0, 0, [300, post([A], [agg(200, 10), done])]); assert.equal(await d.last(300n, 10n), 200n, "a newer aggregation is searched for from the newest again"); }
  // cut logs, or a transaction no node has yet, later in the same block: the exact line counts anyway
  const cut = (keys: PublicKey[]): PostTx => ({ meta: { err: null, logMessages: [`Program ${other.toBase58()} invoke [1]`, "Log truncated"] }, transaction: { message: { staticAccountKeys: keys, compiledInstructions: [{ programIdIndex: 1, accountKeyIndexes: [0], data: new Uint8Array() }] } } });
  for (const x of [cut([A, other]), cut([A, other, PROGRAM]), null]) assert.equal(await chain([[100, x], [100, want], [90, noise]]).last(100n, 9n), 100n);
  // without an exact line: a transaction that cannot have called the program does not matter, one that can does
  const one = post([A, B], [agg(100, 9), done]);
  assert.equal(await chain([[100, cut([A, other])], [100, one], [90, noise]]).last(100n, 9n), 100n); assert.equal(await chain([[100, cut([A, other, PROGRAM])], [100, one], [90, noise]]).last(100n, 9n), undefined);
});
test("the place where a search stopped is never past the block it looks for, and is given up when the node does not know it", async () => {
  const want = post([A], [agg(100, 9), done]), noise = post([A], [skip, done]), txs: [number, PostTx | null][] = [...Array.from({ length: 1_000 }, (): [number, PostTx] => [200, noise]), ...Array.from({ length: 999 }, (): [number, PostTx] => [100, noise]), [100, null], [90, noise]];
  const c = chain(txs); assert.equal(await c.last(100n, 9n), undefined, "not served yet"); txs[1_999] = [100, want]; assert.equal(await c.last(100n, 9n), 100n, "the whole block is read again");
  const far = (): [number, PostTx][] => [...Array.from({ length: 5_500 }, (): [number, PostTx] => [200, noise]), [100, want]];
  { const d = chain(far()), real = d.conn.getSignaturesForAddress; await d.last(100n, 9n); d.conn.getSignaturesForAddress = async () => []; assert.equal(await d.last(100n, 9n), undefined); d.conn.getSignaturesForAddress = real; const n = d.calls.sigs; assert.equal(await d.last(100n, 9n), undefined); assert.equal(d.calls.sigs - n, 5, "from the newest again"); assert.equal(await d.last(100n, 9n), 100n); }
  { const l: [number, PostTx | null][] = far(); l[5_500] = [100, null]; const d = chain(l); await d.last(100n, 9n); assert.equal(await d.last(100n, 9n), undefined, "not served yet"); l[5_500] = [100, want]; const n = d.calls.sigs; assert.equal(await d.last(100n, 9n), 100n); assert.equal(d.calls.sigs - n, 1, "asked again in the same place"); }
  { const d = chain([...Array.from({ length: 10_500 }, (): [number, PostTx] => [200, noise]), [100, want]]), real = d.conn.getSignaturesForAddress, down = async () => { throw new Error("429"); }; await d.last(100n, 9n);
    for (let i = 0; i < 2; i++) { d.conn.getSignaturesForAddress = down; await assert.rejects(d.last(100n, 9n)); await assert.rejects(d.last(100n, 9n)); d.conn.getSignaturesForAddress = real; if (i === 0) await d.last(100n, 9n); } assert.equal(await d.last(100n, 9n), 100n, "failures count only in a row"); }
  // one failed call keeps the place, three in a row give it up
  for (const [fails, calls] of [[1, 1], [2, 1], [3, 5]] as const) { const d = chain(far()), real = d.conn.getSignaturesForAddress; await d.last(100n, 9n); d.conn.getSignaturesForAddress = async () => { throw new Error("429"); }; for (let i = 0; i < fails; i++) await assert.rejects(d.last(100n, 9n)); d.conn.getSignaturesForAddress = real; const n = d.calls.sigs; await d.last(100n, 9n); assert.equal(d.calls.sigs - n, calls, `${fails}`); }
});
test("a price that could be another feed's counts only when nothing else in that slot could be it", async () => {
  const one = post([A, B], [agg(100, 9), done]), two = post([A, B], [agg(300, 9), done]), none = post([A, B], [done]);
  assert.equal(await chain([[100, none], [100, one], [90, two]]).last(100n, 9n), 100n); assert.equal(await chain([[100, one]]).last(100n, 9n), 100n, "the oldest transaction of the feed");
  assert.equal(await chain([[100, one], [100, two], [90, none]]).last(100n, 9n), undefined); assert.equal(await chain([[100, one], [100, post([A], [agg(500, 9), done])], [90, none]]).last(100n, 9n), 500n, "an exact one wins");
  assert.equal(await chain([[100, one], [100, null], [90, none]]).last(100n, 9n), undefined, "one of them is not served yet: ask again");
});
