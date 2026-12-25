import test from "node:test";
import assert from "node:assert/strict";
import { firstOf, NODE_LAG_SLOTS, NODE_REST_MS, NODE_WAIT_MS, poolNodeUrls, type PoolNode } from "./sources/pool-nodes.ts";

const node = (name: string, slot: () => number, calls: string[], fail: () => string | null = () => null): PoolNode => ({
  async getMultipleAccountsInfoAndContext() { calls.push(name); const f = fail(); if (f === "silent") return new Promise(() => {}); if (f) throw new Error(f); return { context: { slot: slot() }, value: [{ owner: name } as never] }; },
});
const read = async (c: ReturnType<typeof firstOf>) => String((await c.getMultipleAccountsInfo([]))[0]!.owner);

test("the first node is read; when it refuses, the next one at once, and the first again after its rest", async () => {
  const calls: string[] = []; let t = 0, bad: string | null = null;
  const c = firstOf([node("a", () => 100, calls, () => bad), node("b", () => 100, calls)], { now: () => t });
  assert.equal(await read(c), "a");
  bad = "429 : Connection rate limits exceeded"; assert.equal(await read(c), "b");
  bad = null; t = NODE_REST_MS - 1; assert.equal(await read(c), "b");
  t = NODE_REST_MS + 1; assert.equal(await read(c), "a");
  assert.deepEqual(calls, ["a", "a", "b", "b", "a"]);
});
test("a connection closed under us: the other node answers this once, the first is asked again next time", async () => {
  const calls: string[] = []; let bad: string | null = "socket hang up";
  const c = firstOf([node("a", () => 1, calls, () => bad), node("b", () => 1, calls)]);
  assert.equal(await read(c), "b"); bad = null; assert.equal(await read(c), "a");
});
test("a node that is far behind the newest answer is not a reading; a little behind is", async () => {
  const calls: string[] = []; let a = 1_000;
  const c = firstOf([node("a", () => a, calls), node("b", () => 1_000, calls)]);
  assert.equal(await read(c), "a"); a = 1_000 - NODE_LAG_SLOTS; assert.equal(await read(c), "a"); a--; assert.equal(await read(c), "b");
});
test("a node that does not answer is left after a moment; when none answers the first error is told", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const calls: string[] = [];
  const c = firstOf([node("a", () => 1, calls, () => "silent"), node("b", () => 1, calls)]), r = read(c);
  await Promise.resolve(); t.mock.timers.tick(NODE_WAIT_MS + 1); assert.equal(await r, "b");
  await assert.rejects(read(firstOf([node("a", () => 1, calls, () => "first"), node("b", () => 1, calls, () => "second")])), /first/);
});
test("a node that takes 10 accounts a call is asked in tens, and the answers stay in order", async () => {
  const sizes: number[] = [], keys = Array.from({ length: 23 }, (_, i) => ({ i }) as never);
  const c = firstOf([{ most: 10, async getMultipleAccountsInfoAndContext(k) { sizes.push(k.length); return { context: { slot: 5 }, value: k as never }; } }]);
  assert.deepEqual(await c.getMultipleAccountsInfo(keys), keys); assert.deepEqual(sizes, [10, 10, 3]);
  assert.deepEqual(poolNodeUrls("https://a, https://b|10"), [{ url: "https://a" }, { url: "https://b", most: 10 }]); assert.throws(() => poolNodeUrls("https://b|0"), /1 to 100/);
});
