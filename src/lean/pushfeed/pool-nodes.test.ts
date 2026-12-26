import * as fs from "node:fs";
import { jupiterV3 } from "./sources/jupiter.ts";
import { PoolReader } from "./sources/pool.ts";
import type { RawQuote } from "./sources/types.ts";
import { PublicKey } from "@solana/web3.js";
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
test("two of three nodes hang: a round waits for one of them at most, and they are asked less and less often; one that answers again is the first again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const calls: string[] = []; let now = 0, bad: string | null = "silent"; const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const c = firstOf([node("a", () => 1, calls, () => bad), node("b", () => 1, calls, () => bad), node("c", () => 1, calls)], { now: () => now });
  const waits: number[] = []; for (let beat = 0; beat < 60; beat++) { now = beat * 10_000; let done = "", n = 0; void read(c).then((x) => { done = x; }); await flush(); while (!done && n < 5) { n++; now += NODE_WAIT_MS; t.mock.timers.tick(NODE_WAIT_MS + 1); await flush(); } assert.equal(done, "c"); waits.push(n); }
  assert.equal(waits[0], 2); assert.ok(waits.slice(1).every((n) => n <= 1), waits.join()); assert.ok(waits.slice(1).filter((n) => n).length <= 14, waits.join());
  bad = null; let on = ""; for (let beat = 60; beat < 73 && on !== "a"; beat++) { now = beat * 10_000; on = await read(c); } assert.equal(on, "a", "within two minutes");
});
test("a node that takes 10 accounts a call is asked in tens, and the answers stay in order", async () => {
  const sizes: number[] = [], keys = Array.from({ length: 23 }, (_, i) => ({ i }) as never);
  const c = firstOf([{ most: 10, async getMultipleAccountsInfoAndContext(k) { sizes.push(k.length); return { context: { slot: 5 }, value: k as never }; } }]);
  assert.deepEqual(await c.getMultipleAccountsInfo(keys), keys); assert.deepEqual(sizes, [10, 10, 3]);
  assert.deepEqual(poolNodeUrls("https://a, https://b|10"), [{ url: "https://a" }, { url: "https://b", most: 10 }]); assert.throws(() => poolNodeUrls("https://b|0"), /1 to 100/);
});
test("the slot of the answer reaches the reader: a node that hangs gives no new reading, also through the chooser", async () => {
  const fix = JSON.parse(fs.readFileSync(new URL("./__fixtures__/pools.json", import.meta.url), "utf8")).orca_sol_usdc, a = { data: Buffer.from(fix.data, "base64"), owner: new PublicKey(fix.owner), lamports: 1, executable: false }; let t = 1_800_000_000_000, slot = 1_000;
  const leg = { dex: "orca-whirlpool", pool: fix.address, baseMint: "So11111111111111111111111111111111111111112", quoteMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", baseDecimals: 9, quoteDecimals: 6 } as const;
  const r = new PoolReader(firstOf([{ async getMultipleAccountsInfoAndContext(k) { return { context: { slot }, value: k.map(() => a) }; } }], { now: () => t }), () => t), at = () => { const x = r.twap(leg, 20); return x instanceof Error ? x.message : x.timeSec; };
  for (let i = 0; i < 30; i++) { t += 1_000; slot += 2; await r.sample([leg]); } const live = at(); assert.equal(live, t / 1000); for (let i = 0; i < 30; i++) { t += 1_000; await r.sample([leg]); } assert.equal(at(), live, "the time of the slot, not of the question");
});
test("the paid node fails for a minute: the free one, a little behind, carries the price on; the paid node is read again after its rest; when both fail the last reading keeps its time", async () => {
  const fix = JSON.parse(fs.readFileSync(new URL("./__fixtures__/pools.json", import.meta.url), "utf8")).orca_sol_usdc, a = { data: Buffer.from(fix.data, "base64"), owner: new PublicKey(fix.owner), lamports: 1, executable: false }; let t = 1_800_000_000_000, slot = 1_000, paid = true, free = true; const said: string[] = [];
  const leg = { dex: "orca-whirlpool", pool: fix.address, baseMint: "So11111111111111111111111111111111111111112", quoteMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", baseDecimals: 9, quoteDecimals: 6 } as const;
  const n = (up: () => boolean, behind: () => number): PoolNode => ({ async getMultipleAccountsInfoAndContext(k) { if (!up()) throw new Error("503"); return { context: { slot: slot - behind() }, value: k.map(() => a) }; } });
  const r = new PoolReader(firstOf([n(() => paid, () => 0), n(() => free, () => 10)], { now: () => t, log: (l) => said.push(l) }), () => t), age = () => { const x = r.twap(leg, 20); return x instanceof Error ? Infinity : t / 1000 - x.timeSec; };
  const go = async (secs: number) => { let worst = 0; for (let i = 0; i < secs; i++) { t += 1_000; slot += 2.5; try { await r.sample([leg]); } catch { /* told by the source */ } worst = Math.max(worst, age()); } return worst; };
  await go(30); assert.equal(age(), 0);
  paid = false; const w = await go(60); assert.ok(w <= 5, `worst ${w}`);
  paid = true; await go(16); assert.equal(age(), 0); assert.deepEqual(said, ["PFP POOLNODE now=1", "PFP POOLNODE now=0"]);
  paid = free = false; await go(10); assert.equal(age(), 10);
});
test("a node names once a slot that never was: the next round has a reading all the same, and the order of the nodes stays", async () => {
  const calls: string[] = []; let t = 0, a = 1_000; const c = firstOf([node("a", () => a, calls), node("b", () => 1_001, calls)], { now: () => t });
  a = 6_000; assert.equal(await read(c), "a"); a = 1_002; t += 10_000; assert.equal(await read(c), "a"); calls.length = 0; t += 10_000; assert.equal(await read(c), "a"); assert.deepEqual(calls, ["a"]);
});
test("how long a slot takes is learnt from Jupiter's slots: 216 ms or 400 ms, a trade of 100 s ago is one of 100 s ago; a wrong slot does not spoil it", async () => {
  for (const ms of [216, 400]) {
    let t = 1_800_000_000_000; const at = (x: number) => Math.floor((x - 1_790_000_000_000) / ms), mint = "m", pool = new PoolReader({} as never, () => t);
    const ask = async () => { const q = (await jupiterV3([{ id: "x", spec: { kind: "jupiter-v3", mint, maxAgeSec: 15 } }], { fetchFn: (async () => new Response(JSON.stringify({ [mint]: { usdPrice: 1, blockId: at(t - 100_000) }, So11111111111111111111111111111111111111112: { usdPrice: 150, blockId: at(t) } }))) as typeof fetch, nowMs: () => t, timeoutMs: 1000, jupiter: { url: "http://x" }, pool } as never)).get("x") as RawQuote; pool.told(q.tip!, q.time * 1000); return q.time - q.madeSec!; };
    for (let i = 0; i < 9; i++) { await ask(); t += 10_300; } const age = await ask(); assert.ok(Math.abs(age - 100) <= 6, `${ms} ms a slot: ${age} s`);
    t += 21_000; pool.told(at(t) + 5_000, t); t += 21_000; pool.told(at(t), t); assert.ok(Math.abs(pool.slotMs - ms) < 25, `${pool.slotMs}`);
    t += 21_000; pool.told(at(t - 20_000), t); assert.ok(Math.abs(pool.slotMs - ms) < 25, `an index that all but stands still: ${pool.slotMs}`);
  }
});
test("a node with small calls: accounts that belong together stay in one part; a pool larger than a part is one picture only when its parts are of one slot, else it is asked once more, and then it is unread", async () => {
  const { DEXES, legKey, PoolReader } = await import("./sources/pool.ts"), { default: fs } = await import("node:fs"), { default: path } = await import("node:path"), { inflateSync } = await import("node:zlib"), { PublicKey } = await import("@solana/web3.js"), real = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools-depth.json"), "utf8")).jlp, un = (x: string) => inflateSync(Buffer.from(x, "base64")), v = DEXES["orca-whirlpool"].view(un(real.account));
  const info = (data: Buffer, owner: string) => ({ data, owner: new PublicKey(owner), lamports: 1, executable: false }), vault = (mint: string, n: string) => { const b = Buffer.alloc(165); new PublicKey(mint).toBuffer().copy(b); b.writeBigUInt64LE(BigInt(n), 64); return info(b, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"); }, program = DEXES["orca-whirlpool"].program, acc = new Map<string, unknown>([[real.pool, info(un(real.account), program)], [v.vaultA, vault(v.mintA, real.vaults[0])], [v.vaultB, vault(v.mintB, real.vaults[1])], ...Object.entries(real.ticks as Record<string, string | null>).map(([k, x]): [string, unknown] => [k, x ? info(un(x), program) : null])]);
  let slot = 1_000, apart = 0; const parts: string[][] = []; let t = 1_000_000; const node = { most: 10, getMultipleAccountsInfoAndContext: async (ks: { toBase58(): string }[]) => { const k = ks.map((x) => x.toBase58()); parts.push(k); return { context: { slot: apart > 0 && parts.length % 2 ? slot - 1 : slot }, value: k.map((x) => acc.get(x) ?? null) }; } } as never;
  const leg = { dex: "orca-whirlpool", pool: real.pool, baseMint: v.mintA, quoteMint: v.mintB, baseDecimals: 6, quoteDecimals: 6 } as never, r = new PoolReader(firstOf([node]), () => t), round = async () => { t += 10_000; slot += 46; parts.length = 0; const x = (await r.sample([leg], new Set([legKey(leg)]))).get(legKey(leg)); return x === null ? "ok" : String(x); };
  assert.equal(await round(), "ok"); assert.equal(await round(), "ok"); assert.equal(parts.length, 2, "3 and 14 accounts, ten at a time"); apart = 1; assert.match(await round(), /not read this round/); assert.equal(parts.length, 4, "once more"); apart = 0; assert.equal(await round(), "ok");
  let behind = 0, calls = 0; const two = new PoolReader({ getMultipleAccountsInfoAndContext: async (ks: { toBase58(): string }[]) => ({ context: { slot: slot - (calls++ % 2 ? behind : 0) }, value: ks.map((k) => acc.get(k.toBase58()) ?? null) }) } as never, () => t), when = async (n: number) => { behind = n; calls = 0; const l = { ...(leg as object), pool: real.pool } as never; (two as unknown as { steps: Map<string, unknown> }).steps.clear(); assert.equal((await two.sample([l], new Set([legKey(l)]))).get(legKey(l)), null); assert.equal(calls, 2, "a pool seen for the first time is read twice"); return t - (two as unknown as { samples: Map<string, { tMs: number }[]> }).samples.get(legKey(l))!.at(-1)!.tMs; };
  for (let i = 0; i < 8; i++) { t += 4_000; slot += 10; assert.equal(await when(0), 0); } t += 12_000; slot += 30; assert.ok((await when(10)) >= 2_000, "the second picture is of an older slot: that is the age of the price");
  const asked: number[] = [], small = { most: 10, getMultipleAccountsInfoAndContext: async (ks: unknown[]) => { asked.push(ks.length); return { context: { slot: 5 }, value: ks.map(() => null) }; } } as never, keys = Array.from({ length: 22 }, () => new PublicKey(real.pool)), x = await firstOf([small]).getMultipleAccountsInfoAndContext!(keys, "confirmed", [4, 4, 4, 1, 9]); assert.deepEqual(asked, [8, 5, 9]); assert.equal(x.value.length, 22); assert.equal(x.context.slots!.length, 22);
});
