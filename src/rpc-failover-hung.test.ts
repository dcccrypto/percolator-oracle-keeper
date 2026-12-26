import { test } from "node:test";
import assert from "node:assert/strict";
import { Connection, PublicKey } from "@solana/web3.js";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";
import { rpcEnv } from "./lean/rewrite/main.js";

// 26 Dec: a node that takes requests and never answers kept the launch keeper without a look at anything for 42 s, with three good nodes behind it: each request hangs for 30 s, and it was given up after three.
const P = "https://primary.example.com/", F = "https://fallback.example.com/", KEYS = [PublicKey.default], slot = 500_000_000, body = (id: unknown, result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 }), nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** `wait`: how long the first node takes for a read of accounts, Infinity: it never answers */
function mk(accountsMs: number | undefined, o: { wait: number; urls?: string[]; /** the second node is on another cluster */ wrong?: boolean }) {
  const asked: string[] = [], base: FetchLike = async (input, init) => {
    const url = String(input), { method, id, params } = JSON.parse(String(init?.body)) as { method: string; id: unknown; params: any[] };
    if (method === "getGenesisHash") return body(id, o.wrong && url === F ? GENESIS_HASH.mainnet : GENESIS_HASH.devnet); if (method === "getSlot") return body(id, slot); if (method === "getBlockTime") return body(id, Math.floor(Date.now() / 1_000) - 8); if (method === "getRecentPerformanceSamples") return body(id, [{ slot, numSlots: 150, samplePeriodSecs: 60, numTransactions: 1 }]);
    if (method !== "getMultipleAccounts") return body(id, { context: { slot }, value: 1 }); asked.push(url === P ? "P" : "F");
    if (url === P && o.wait) await (o.wait === Infinity ? new Promise<void>((_, no) => init?.signal?.addEventListener("abort", () => no(Object.assign(new Error("aborted"), { name: "AbortError" })))) : nap(o.wait)); return body(id, { context: { slot }, value: params[0].map(() => null) });
  };
  let ahead = 0; const fo = new RpcFailover({ urls: o.urls ?? [P, F], cluster: "devnet", base, log: () => undefined, now: () => Date.now() + ahead, clockSkewAllowanceSec: 60, ...(accountsMs === undefined ? {} : { accountsMs }) }), conn = new Connection(P, { commitment: "confirmed", fetch: fo.fetch, disableRetryOnRateLimit: true });
  return { asked, fo, later: (ms: number) => { ahead += ms; }, read: () => conn.getMultipleAccountsInfoAndContext(KEYS).then((x) => x.value.length) };
}
const down = (x: ReturnType<typeof mk>) => x.fo.snapshot().activeIndex === 1;

const T = { timeout: 10_000 };
test("a read of accounts that the first node does not answer goes to the next one after `accountsMs`; the node is given up after three of them, a second and more apart", T, async () => {
  const x = mk(100, { wait: Infinity }); for (let i = 0; i < 3; i++) { const t = Date.now(); assert.equal(await x.read(), 1); assert.ok(Date.now() - t < 1_000); x.later(1_100); } assert.deepEqual(x.asked, ["P", "F", "P", "F", "P", "F"]);
  await x.read(); assert.deepEqual(x.asked.slice(6), ["F"], "it is not asked any more"); assert.ok(down(x), JSON.stringify(x.fo.snapshot().endpoints[0]));
});
test("many reads of the same moment without an answer are one strike: a node that pauses once stays the first", T, async () => {
  const x = mk(100, { wait: Infinity }); await x.read(); x.later(1_100); assert.deepEqual(await Promise.all([x.read(), x.read(), x.read(), x.read()]), [1, 1, 1, 1]); assert.equal(x.asked.filter((y) => y === "P").length, 5); x.asked.length = 0; await x.read(); assert.equal(x.asked[0], "P");
});
test("the last node that can be asked is waited for, and without the setting nothing is cut: other keepers and the pushers", T, async () => {
  for (const x of [mk(50, { wait: 300, urls: [P] }), mk(undefined, { wait: 300 })]) { assert.equal(await x.read(), 1); assert.deepEqual(x.asked, ["P"]); } const slow = mk(500, { wait: 100 }); assert.equal(await slow.read(), 1); assert.deepEqual(slow.asked, ["P"]);
});
test("a node on another cluster is nobody to ask: the first one is waited for", T, async () => { const x = mk(50, { wait: 300, wrong: true }); await x.read().catch(() => 0); x.asked.length = 0; assert.equal(await x.read(), 1); assert.deepEqual(x.asked, ["P"]); assert.equal(x.fo.snapshot().activeIndex, 0); });
test("only the launch keeper sets it", () => { assert.equal(rpcEnv("launch", {}).LEAN_RPC_ACCOUNTS_MS, "2000"); assert.equal(rpcEnv("launch", { LEAN_RPC_ACCOUNTS_MS: "900" }).LEAN_RPC_ACCOUNTS_MS, "900"); assert.equal(rpcEnv("launch", {}).LEAN_RPC_PACE, "0"); assert.deepEqual(rpcEnv("full", {}), {}); });
