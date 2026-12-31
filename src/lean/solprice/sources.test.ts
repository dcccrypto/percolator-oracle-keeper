import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { test } from "node:test";
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { FAULTS, replay, SETS, type Second } from "./replay.ts";
import { POOLS } from "./settings.ts";
import { makeSource, READ, SOURCES, type SourceId } from "./sources.ts";
import { answer } from "./testkit.ts";

const T = 1_800_000_000_000, fixture = (n: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", n), "utf8"));
const env = (f: (url: string, o: any) => Promise<Response> | Response, clock = { t: T }) => ({
  now: () => clock.t, sleep: (ms: number) => new Promise<void>((r) => { setTimeout(r, Math.min(ms, 50)); }), fetch: (async (u: any, o: any) => f(String(u), o)) as typeof fetch, log: () => {}, store: { get: () => undefined, set: () => {} },
});
const json = (x: unknown) => new Response(JSON.stringify(x)), code = async (p: Promise<unknown>) => { try { return await p; } catch (e) { return (e as { code: number }).code; } };
const word = (id: keyof typeof READ, j: unknown) => { try { return READ[id].word(j); } catch { return null; } };

test("answers as the services gave them on 30 Dec 2026 are read", () => {
  assert.deepEqual(word("coinbase", { bids: [["59.13", "428.37800995", 6]], asks: [["59.15", "85.99053891", 1]], sequence: 1, auction_mode: false, auction: null, time: "2026-12-30T04:25:25.342439749Z" }), { px: 59.14, at: Date.parse("2026-12-30T04:25:25.342Z") });
  assert.deepEqual(word("kraken", { error: [], result: { SOLUSD: { asks: [["59.18000", "421.452", 1798604719]], bids: [["59.16000", "118.463", 1798604722]] } } }), { px: 59.17, at: 1798604722000 });
  const b = word("bitstamp", { timestamp: "1798604657", last: "59.154", bid: "59.152", ask: "59.154", market_type: "SPOT" })!; assert.ok(Math.abs(b.px - 59.153) < 1e-9); assert.equal(b.at, 1798604657000);
});
test("anything that is not exactly an answer is none: errors, zero, less, no number, an auction, a wide or crossed book, a Pyth price that is not sure, another feed", () => {
  for (const id of ["pyth", "coinbase", "kraken", "bitstamp"] as const) {
    assert.ok(Math.abs(word(id, answer(id, 60, T))!.px - 60) < 1e-6);
    for (const j of [null, [], {}, "60", { error: ["EGeneral:Busy"] }, answer(id, 0, T), answer(id, -60, T), answer(id, NaN, T)]) assert.equal(word(id, j), null, `${id} ${JSON.stringify(j)}`);
  }
  assert.equal(word("coinbase", { ...(answer("coinbase", 60, T) as object), auction_mode: true }), null);
  assert.equal(word("bitstamp", { bid: "59", ask: "60", timestamp: "1" }), null); assert.equal(word("bitstamp", { bid: "60.1", ask: "60", timestamp: "1" }), null);
  const p = answer("pyth", 60, T) as any; p.parsed[0].price.conf = "60000000"; assert.equal(word("pyth", p), null);
  const q = answer("pyth", 60, T) as any; q.parsed[0].id = "ff"; assert.equal(word("pyth", q), null);
});
test("a service that hangs, floods, refuses or answers rubbish is a number, and its text goes nowhere", async () => {
  const s = (f: Parameters<typeof env>[0]) => code(makeSource(env(f), { id: "coinbase" }).read());
  assert.equal(await s(() => new Promise(() => {})), 1); assert.equal(await s(() => new Response("a key", { status: 429 })), 429); assert.equal(await s(() => new Response("x".repeat(70_000))), 3);
  assert.equal(await s(() => new Response("<html>")), 2); assert.equal(await s(() => { throw new Error("a key"); }), 2);
});
test("each source is asked at its own host, no redirect is followed, a key goes in a header and not in the address", async () => {
  let asked: any; const see = (u: string, o: any) => { asked = { u, o }; return json({}); };
  await code(makeSource(env(see), { id: "coinbase" }).read()); assert.equal(asked.o.redirect, "error"); assert.ok(asked.u.startsWith("https://api.exchange.coinbase.com/"));
  await code(makeSource(env(see), { id: "jupiter", key: "JUPKEY" }).read()); assert.equal(asked.o.headers["x-api-key"], "JUPKEY"); assert.ok(!asked.u.includes("JUPKEY"));
  const hosts = (Object.keys(SOURCES) as SourceId[]).map((k) => SOURCES[k].host).filter(Boolean); assert.equal(new Set(hosts).size, 5); assert.ok(hosts.every((h) => h.startsWith("https://")));
});
test("Jupiter gives a block and no time: the first block does not count, a new one counts from when it came, one that goes back is none", async () => {
  const clock = { t: T }; let block = 100; const s = makeSource(env(() => json(answer("jupiter", 60, T, block)), clock), { id: "jupiter" });
  assert.equal(await code(s.read()), 2); clock.t += 3_000; assert.equal(await code(s.read()), 2);
  block = 101; clock.t += 3_000; assert.deepEqual(await s.read(), { px: 60, at: T + 6_000, block: 101 });
  clock.t += 30_000; assert.deepEqual(await s.read(), { px: 60, at: T + 6_000, block: 101 }, "the same block grows old"); block = 100; assert.equal(await code(s.read()), 2);
});
test("the pools: real accounts, with the chain's own clock, so a node that is behind or a chain that stands still gives an old time", async () => {
  const fix = fixture("pools-1230.json") as { slot: number; unix: number; accounts: Record<string, [string, string]> };
  const node = (drop?: string) => makeSource(env((_u, o) => json({ result: { context: { slot: fix.slot }, value: JSON.parse(o.body).params[0].map((k: string) => { const a = fix.accounts[k]; return a && k !== drop ? { owner: a[0], data: [a[1], "base64"] } : null; }) } })), { id: "pools", pools: POOLS, maxSpreadBps: 100, node: { url: "https://n.example/" } });
  const w = (await node().read()) as { px: number; at: number }; assert.equal(w.at, fix.unix * 1_000); assert.ok(w.px > 50 && w.px < 70, `${w.px}`);
  assert.equal(await code(node(POOLS[0]!.pool).read()), 4, "a pool that is gone"); assert.equal(await code(node(SYSVAR_CLOCK_PUBKEY.toBase58()).read()), 2, "no clock");
});
test("three robots over five recorded minutes: each source in turn lies, stops or lags, and the feed goes on, within 15 bp of the honest ones; a lie inside the limit moves it by about half the limit at most", () => {
  // (Pyth was not recorded: it answers nobody without a key. Jupiter's words stand in for it)
  const x = fixture("live-1230.json") as { t0: number; rec: Second[] }, rec = x.rec.map((s) => ({ ...s, ...(s.jupiter ? { pyth: s.jupiter } : {}) })), c = SETS["pools+oracles make it, 100 bp"]!;
  const good = replay(x.t0, rec, c); assert.ok(good.alive > 0.97 && good.age99 < 15 && good.offMost < 15, JSON.stringify(good));
  for (const id of Object.keys(SOURCES) as SourceId[]) for (const [name, f] of Object.entries(FAULTS)) { const s = replay(x.t0, rec, c, { [id]: f }); assert.ok(s.alive > 0.97 && s.offMost < (/0.4 %|walks off/.test(name) ? 55 : 15), `${id} ${name} ${JSON.stringify(s)}`); }
  const lie = FAULTS["says 3 % more"]!; assert.equal(replay(x.t0, rec, c, { jupiter: lie, pyth: lie }).posts, 0, "both on one root");
});
test("an answer that says there is no price now is another thing than no answer", async () => {
  const s = (id: SourceId, j: unknown) => code(makeSource(env(() => json(j)), { id }).read()), a = (id: "pyth" | "coinbase" | "bitstamp") => answer(id, 60, T) as any, p = a("pyth"); p.parsed[0].price.conf = "60000000";
  assert.deepEqual([await s("coinbase", { ...a("coinbase"), auction_mode: true }), await s("bitstamp", { ...a("bitstamp"), bid: "59" }), await s("bitstamp", { ...a("bitstamp"), bid: "61" }), await s("pyth", p)], [4, 4, 4, 4]); assert.equal(await s("kraken", { error: ["EGeneral:Busy"] }), 2); assert.equal(await s("coinbase", {}), 2);
  const fix = fixture("pools-1230.json") as { slot: number; accounts: Record<string, [string, string]> }, apart = makeSource(env((_u, o) => json({ result: { context: { slot: fix.slot }, value: JSON.parse(o.body).params[0].map((k: string) => { const [owner, b64] = fix.accounts[k]!, d = Buffer.from(b64, "base64"); if (k === POOLS[0]!.pool) d.writeBigUInt64LE((d.readBigUInt64LE(65) * 11n) / 10n & 0xffffffffffffffffn, 65), d.writeBigUInt64LE(d.readBigUInt64LE(73) * 0n + 1n, 73); return { owner, data: [d.toString("base64"), "base64"] }; }) } })), { id: "pools", pools: POOLS, maxSpreadBps: 100, node: { url: "https://n.example/" } });
  assert.equal(await code(apart.read()), 4, "the pools do not say the same");
});
test("Pyth's doubt has to be a number: null, an empty text, false or a list is none", () => {
  for (const conf of [null, "", "  ", false, [], undefined, "-1", NaN]) { const j = answer("pyth", 60, T) as any; j.parsed[0].price.conf = conf; assert.equal(word("pyth", j), null, JSON.stringify(conf)); } for (const conf of ["0", 0, "3000000"]) { const j = answer("pyth", 60, T) as any; j.parsed[0].price.conf = conf; assert.ok(word("pyth", j), JSON.stringify(conf)); }
});
test("Jupiter names a block that cannot be, once or as the first: it is heard again soon", async () => {
  for (const first of [false, true]) {
    const clock = { t: T }; let block = first ? 1_798_604_722_000 : 100; const s = makeSource(env(() => json(answer("jupiter", 60, T, block)), clock), { id: "jupiter" }), next = async (b: number) => { clock.t += 3_000; block = b; return code(s.read()); };
    await code(s.read()); if (!first) { assert.equal(((await next(110)) as { px: number }).px, 60); assert.equal(await next(1_798_604_722_000), 2, "no chain is so fast"); }
    let heard = 0; for (let i = 1; i <= 20; i++) if (typeof (await next(110 + 14 * i)) === "object") heard ||= i; assert.ok(heard > 0 && heard <= (first ? 13 : 1), `after ${heard} answers`);
    // away for two minutes: the block after that is a good one
    clock.t += 120_000; assert.equal(typeof (await next(110 + 14 * 20 + 570)), "object");
  }
});
test("the chain's clock ahead of ours by some seconds: the pools count as of now; behind, they are as old as it says; far ahead, one of the clocks is wrong", async () => {
  const fix = fixture("pools-1230.json") as { slot: number; unix: number; accounts: Record<string, [string, string]> }, at = async (ahead: number) => { const now = (fix.unix - ahead) * 1_000; return (((await makeSource(env((_u, o) => json({ result: { context: { slot: fix.slot }, value: JSON.parse(o.body).params[0].map((k: string) => ({ owner: fix.accounts[k]![0], data: [fix.accounts[k]![1], "base64"] })) } }), { t: now }), { id: "pools", pools: POOLS, maxSpreadBps: 100, node: { url: "https://n.example/" } }).read()) as { at: number }).at - now) / 1_000; };
  assert.deepEqual([await at(0), await at(3), await at(10), await at(-4), await at(-11), await at(60)], [0, 0, 0, -4, -11, 60]);
});
test("no redirect takes the key of the pools' node to somebody else", async () => {
  let got: unknown = "nothing"; const host = (f: http.RequestListener) => new Promise<{ url: string; close(): void }>((done) => { const s = http.createServer(f); s.listen(0, "127.0.0.1", () => done({ url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/`, close: () => { s.closeAllConnections(); s.close(); } })); });
  const other = await host((q, r) => { got = q.headers["x-api-key"]; r.end("{}"); }), node = await host((_q, r) => { r.statusCode = 307; r.setHeader("location", other.url); r.end(); });
  try { await code(makeSource({ ...env(() => json({})), fetch, now: Date.now, sleep: (ms) => new Promise<void>((r) => { setTimeout(r, ms).unref(); }) }, { id: "pools", pools: POOLS, maxSpreadBps: 100, node: { url: node.url, headers: { "x-api-key": "RPCKEY" } } }).read()); assert.equal(got, "nothing"); } finally { other.close(); node.close(); }
});
test("one robot stops in the middle of a quiet hour: the feed never gets older than the 100 slots that the risk controller takes", () => {
  const rec: Second[] = Array.from({ length: 90 }, (_, i) => Object.fromEntries((Object.keys(SOURCES) as SourceId[]).map((id) => [id, { px: 60, at: T + i * 1_000 }]))), c = SETS["pools+oracles make it, 100 bp"]!;
  for (let stops = 30; stops < 50; stops++) { const s = replay(T, rec, { ...c, stops }); assert.ok(s.oldest <= 90, `stops at ${stops} s: ${s.oldest} slots`); }
});
test("a book that is wider than 0.5 %, or a Pyth doubt above it, is no price", () => {
  const book = (bps: number) => { const j = answer("coinbase", 60, T) as any; j.bids[0][0] = "60"; j.asks[0][0] = String(60 * (1 + bps / 10_000)); return word("coinbase", j); }, doubt = (bps: number) => { const j = answer("pyth", 60, T) as any; j.parsed[0].price.conf = String(Math.round(60e8 * bps / 10_000)); return word("pyth", j); };
  assert.ok(book(49)); assert.equal(book(51), null); assert.ok(doubt(49)); assert.equal(doubt(51), null);
});
