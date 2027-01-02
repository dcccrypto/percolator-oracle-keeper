/** Sources of one pool each: who may make a price, where each is read, who dates the blocks and who says what time it is (POOLS.md) */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { test } from "node:test";
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { Clock, COUNTS_MS, sntp } from "./clock.ts";
import { decide, type Rule } from "./decide.ts";
import { DLMM_PROGRAM, dlmmPrice } from "./dlmm.ts";
import { GAP, Marks, priceFor, type Heard } from "./orders.ts";
import { SolPrices } from "./prices.ts";
import { datedBy, needsClock, ONE_POOL, parseSettings, sourceCfg, start, startOrders } from "./settings.ts";
import { makeSource, SOURCES, type PoolId } from "./sources.ts";
import { files, listen, NOW, ordersFiles, poolAccounts, type Edits } from "./testkit.ts";

const IDS: PoolId[] = ["orca", "raydium", "meteora", "pumpswap"], RULE: Rule = { need: 3, maxSpreadBps: 100, maxAgeSec: 10 }, T = 1_800_000_000_000, CLOCK = SYSVAR_CLOCK_PUBKEY.toBase58(), sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
const policy = (x: any) => { Object.assign(x.policy, { makers: ["orca", "raydium"], witnesses: ["meteora", "pumpswap"], pools: IDS.map((k) => ({ dex: ONE_POOL[k].dex, pool: ONE_POOL[k].pool })) }); };
const at = (n: string) => ({ url: `https://rpc.${n}.example/` }), homes = (h: any) => { delete h.poolsNode; delete h.keyFiles; h.poolNodes = { orca: at("one"), raydium: at("two"), meteora: at("one"), pumpswap: at("two") }; };
const go = (o: Edits = {}) => start([...files({ ...o, settings: (x) => { policy(x); o.settings?.(x); }, home: (h) => { homes(h); o.home?.(h); } }).args, "--live"], NOW);
const refused = (list: [RegExp, Edits][]) => { for (const [re, o] of list) assert.throws(() => go(o), re, String(re)); };
const fix = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__/checks-0102.json"), "utf8")) as { slot: number; unix: number; global: string; vaults: [string, string]; accounts: Record<string, [string, string]> };
/** all four pools at these prices, and the chain's clock. PumpSwap's is moved by what lies in its vault of USDC, Meteora's by its step, so those two are as near as their steps go */
function accounts(px: Record<PoolId, number>, unix: number): Record<string, { owner: string; data: [string, string] }> {
  const both = { ...poolAccounts(px.orca, unix) } as Record<string, { owner: string; data: [string, string] }>; both[ONE_POOL.raydium.pool] = poolAccounts(px.raydium, unix)[ONE_POOL.raydium.pool]! as { owner: string; data: [string, string] };
  for (const [k, [owner, b64]] of Object.entries(fix.accounts)) { if (k === CLOCK) continue; const d = Buffer.from(b64, "base64");
    if (k === ONE_POOL.meteora.pool) d.writeInt32LE(Math.round(Math.log(px.meteora / 1_000) / Math.log(1 + d.readUInt16LE(80) / 10_000)), 76);
    if (k === fix.vaults[0]) { const pool = Buffer.from(fix.accounts[ONE_POOL.pumpswap.pool]![1], "base64"), sol = Buffer.from(fix.accounts[fix.vaults[1]]![1], "base64").readBigUInt64LE(64) + pool.readBigInt64LE(245); d.writeBigUInt64LE(BigInt(Math.round((px.pumpswap / 1_000) * Number(sol))), 64); }
    both[k] = { owner, data: [d.toString("base64"), "base64"] }; }
  return both;
}
const env = { now: Date.now, sleep, fetch, log: () => {}, store: { get: () => undefined, set: () => {} } };

test("two pools as two makers and two more as checks: the settings take it, by the same rule of three voices", () => {
  const s = go(); assert.deepEqual([s.settings.policy.makers, s.settings.policy.need, Object.keys(s.home.poolNodes!)], [["orca", "raydium"], 3, IDS]); assert.equal(needsClock(s.settings.policy), true); assert.equal(needsClock(parseSettings(files().settings).policy), false);
  for (const id of IDS) { const c = sourceCfg(s.settings.policy, s.home, id); assert.deepEqual([c.pools!.map((l) => l.pool), c.node!.url], [[ONE_POOL[id].pool], id === "orca" || id === "meteora" ? "https://rpc.one.example/" : "https://rpc.two.example/"], id); }
  refused([
    [/policy.need must be/, { settings: (x) => { x.policy.need = 2; } }], [/would stop the price/, { settings: (x) => { x.policy.witnesses = ["meteora"]; x.policy.pools.pop(); } }],
    [/meteora can only be a witness/, { settings: (x) => { x.policy.makers = ["orca", "meteora"]; x.policy.witnesses = ["raydium", "pumpswap"]; } }], [/pumpswap can only be a witness/, { settings: (x) => { x.policy.makers.push("pumpswap"); x.policy.witnesses = ["meteora"]; } }],
    [/can not stand side by side/, { settings: (x) => { x.policy.witnesses = ["pools", "meteora", "pumpswap"]; } }], [/policy.pools must be a list of 4 to 4/, { settings: (x) => { x.policy.pools.pop(); } }],
    [/two pools for one source/, { settings: (x) => { x.policy.pools[1] = { dex: "orca-whirlpool", pool: fix.vaults[0] }; } }], [/unknown dex/, { settings: (x) => { x.policy.pools[1].dex = "raydium-cpmm"; } }],
  ]);
  assert.throws(() => start(files({ settings: (x) => { x.policy.pools[1] = { dex: "meteora-dlmm", pool: ONE_POOL.meteora.pool }; } }).args, NOW), /unknown dex/, "the source `pools` has no steps of Meteora");
});
test("each pool is read at a node of its own home list; two makers never at one company, and no company has the voices of a price", () => refused([
  [/two makers are read at one operator/, { home: (h) => { h.poolNodes.raydium = { url: "https://eu.one.example/" }; } }], [/enough voices for a price/, { home: (h) => { h.poolNodes.pumpswap = at("one"); } }],
  [/poolNodes.meteora is not an object/, { home: (h) => { delete h.poolNodes.meteora; h.poolNodes.meteora = null; } }], [/poolNodes: meteora is missing/, { home: (h) => { delete h.poolNodes.meteora; } }], [/unknown field "kraken"/, { home: (h) => { h.poolNodes.kraken = at("one"); } }],
  [/poolsNode is needed for the source pools, and only for it/, { home: (h) => { h.poolsNode = at("three"); } }], [/has a key in it/, { home: (h) => { h.poolNodes.orca = { url: "https://rpc.one.example/?api-key=SECRET" }; } }], [/timeHosts is for a local test only/, { home: (h) => { h.timeHosts = ["127.0.0.1:1"]; } }],
]));
test("the example files for pools alone are good once they are filled in", () => {
  const eg = (n: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "example", n), "utf8")), s = start(files({ settings: (x) => { const { program, set, feed, robots } = x; Object.assign(x, eg("settings-pools.json"), { program, set, feed, robots }); }, home: (x) => { const { rpc } = x, h = eg("home-pools.json"); for (const [i, k] of ["orca", "raydium", "meteora", "pumpswap"].entries()) h.poolNodes[k] = rpc[i % 2]; delete x.poolsNode; delete x.keyFiles; Object.assign(x, h, { rpc }); } }).args, NOW);
  assert.deepEqual([s.settings.policy.makers, s.settings.policy.witnesses, s.settings.policy.pools.map((l) => l.pool)], [["orca", "raydium"], ["meteora", "pumpswap"], IDS.map((k) => ONE_POOL[k].pool)]);
});
test("a home without sources of one pool takes no nodes for them", () => { assert.throws(() => start(files({ home: (h) => { h.poolNodes = { orca: at("one") }; } }).args, NOW), /poolNodes is only for/); });
test("real accounts: each source reads its own pool and no other, with the block and the chain's clock of its own node", async () => {
  const px = { orca: 57.5, raydium: 57.6, meteora: 57.4, pumpswap: 57.3 };
  for (const id of IDS) {
    const asked = new Set<string>(), all = accounts(px, Math.floor(Date.now() / 1_000) - 2), s = await listen((b) => { const q = JSON.parse(b); for (const k of q.params[0]) asked.add(k); return { result: { context: { slot: 77 }, value: q.params[0].map((k: string) => all[k] ?? null) } }; });
    try { const src = makeSource(env, { id, pools: [ONE_POOL[id]], maxSpreadBps: 100, node: { url: s.url } }); let w; try { w = await src.read(); } catch { w = await src.read(); } // (a pool that is priced by its vaults is looked at twice at first)
      assert.ok(Math.abs(w.px / px[id] - 1) < 0.0003, `${id} ${w.px}`); assert.equal(w.block, 77); for (const other of IDS) assert.equal(asked.has(ONE_POOL[other].pool), other === id, `${id} asks for ${other}`); } finally { s.close(); }
  }
});
test("a Meteora pool that is closed, of other tokens, of another program or that reads oddly has no price", () => {
  const l = ONE_POOL.meteora, [owner, b64] = fix.accounts[l.pool]!, px = (f: (d: Buffer) => void = () => {}, o = owner, cut = 904) => { const d = Buffer.from(b64, "base64"); f(d); return dlmmPrice(l, new Map([[l.pool, { owner: o, data: d.subarray(0, cut) }]])); }, real = px()!; assert.equal(owner, DLMM_PROGRAM); assert.ok(real > 50 && real < 65, `${real}`);
  const swap = (d: Buffer) => { const x = Buffer.from(d.subarray(88, 120)); d.copy(d, 88, 120, 152); x.copy(d, 120); d.writeInt32LE(-d.readInt32LE(76), 76); }; assert.ok(Math.abs(px(swap)! / real - 1) < 1e-9, "the other way round it is the same price");
  for (const [what, v] of [["closed", px((d) => { d[82] = 1; })], ["no step", px((d) => { d.writeUInt16LE(0, 80); })], ["a step of 5 %", px((d) => { d.writeUInt16LE(500, 80); })], ["far off", px((d) => { d.writeInt32LE(500_000, 76); })], ["another token", px((d) => { d[88]! ^= 1; })], ["another account", px((d) => { d[0]! ^= 1; })], ["another program", px(() => {}, ONE_POOL.orca.pool)], ["cut off", px(() => {}, owner, 900)], ["gone", dlmmPrice(l, new Map([[l.pool, null]]))]] as const) assert.equal(v, undefined, what);
});

const slotAt = (t: number) => Math.floor((t - T) / 215) + 1_000_000, two = ["one", "two"], marks = new Marks(two, 2, two); for (let t = T - 20_000; t <= T; t += 500) for (const n of two) marks.note(n, t, slotAt(t));
const heard = (px: Partial<Record<PoolId, number>>, age: Partial<Record<PoolId, number>> = {}): Heard[] => (Object.entries(px) as [PoolId, number][]).map(([id, p]) => { const a = age[id] ?? 1_500; return { id, px: p, at: T - a, asked: T - a + 100, block: slotAt(T - a) + GAP, group: SOURCES[id].group, maker: !SOURCES[id].checkOnly }; }), price = (px: Partial<Record<PoolId, number>>, age = {}) => round(priceFor(heard(px, age), marks, RULE, T, 0)?.px), round = (x: number | undefined) => x && Math.round(x * 1e6) / 1e6;
const ALL = { orca: 60, raydium: 60.02, meteora: 60.01, pumpswap: 60.1 };
test("the number is the middle of the two makers; a check moves nothing, and one check away or wrong stops nothing", () => {
  assert.equal(price(ALL), 60.01); for (const p of [59.6, 60.5]) assert.equal(price({ ...ALL, meteora: p, pumpswap: p }), 60.01);
  const { pumpswap: _p, ...noPump } = ALL, { meteora: _m, ...noMet } = ALL; assert.equal(price(noPump), 60.01); assert.equal(price(noMet), 60.01); assert.equal(price({ ...ALL, pumpswap: 90 }), 60.01); assert.equal(price({ ...ALL, meteora: 30 }), 60.01);
});
test("one maker away, both checks away, or makers that part: no price", () => {
  for (const id of ["orca", "raydium"] as const) { const x: Partial<typeof ALL> = { ...ALL }; delete x[id]; assert.equal(price(x), undefined, id); } assert.equal(price({ orca: 60, raydium: 60.02 }), undefined); assert.equal(price({ ...ALL, orca: 60.7 }), undefined, "1.1 % apart");
});
test("a push: one maker alone moves the number by half of its own way, and not past 0.5 %; both together not past 1 % from a check", () => {
  const honest = { raydium: 60, meteora: 60, pumpswap: 60 }; assert.ok(Math.abs(price({ orca: 60.59, ...honest })! / 60 - 1.0049) < 0.0002); assert.equal(price({ orca: 60.61, ...honest }), undefined);
  assert.equal(price({ orca: 60.5, raydium: 60.5, meteora: 60, pumpswap: 60 }), 60.5); assert.equal(price({ orca: 60.61, raydium: 60.61, meteora: 60, pumpswap: 60 }), undefined); assert.equal(price({ orca: 63, raydium: 63, meteora: 63, pumpswap: 60 }), 63, "three pushed together are a price: three voices, as the rule says");
});
test("an order gets words of after it came, by the block and not by the chain's clock", () => {
  const late = heard(ALL).map((v) => ({ ...v, at: T - 60_000 })); assert.equal(round(priceFor(late, marks, RULE, T, 0)?.px), 60.01, "the chain's clock runs a minute behind everywhere"); assert.equal(price(ALL, { raydium: 8_000 }), undefined, "one maker's node stands still");
  assert.equal(priceFor(heard(ALL), marks, RULE, T, undefined), undefined, "nobody knows how good our clock is"); const p = priceFor(heard(ALL, { raydium: 2_400 }), marks, RULE, T, 0)!; assert.ok(T - p.at >= 2_400 && T - p.at < 3_000, `${T - p.at}`);
});
test("who dates the blocks: one voice for each company, whatever number of its nodes is asked, and two companies at least", () => {
  const home = startOrders(ordersFiles({ settings: policy, home: homes }).args).home, d = datedBy(home); assert.deepEqual([[...d.names].sort(), d.joint, d.of("node 1"), d.of("orca"), d.of("raydium")], [["one.example", "two.example"], true, "one.example", "one.example", "two.example"]);
  const old = datedBy(startOrders(ordersFiles().args).home); assert.deepEqual([old.names, old.pools, old.joint, old.of("node 2")], [["node 1", "node 2", "pools"], ["pools"], false, "node 2"]);
  // both nodes of one company 30 slots late: its old block counts as old, because the other company is further on
  const m = new Marks(two, 2, two); for (let t = T - 20_000; t <= T; t += 500) { m.noteNewest("one", t, slotAt(t) - 30); m.noteNewest("one", t + 10, slotAt(t) - 30); m.noteNewest("two", t, slotAt(t)); } const block = slotAt(T) - 30; assert.ok(T - m.from(block, T)! > 30 * 215, "not new");
  // one company alone dates nothing
  const lone = new Marks(two, 2, two); for (let t = T - 20_000; t <= T; t += 500) lone.noteNewest("one", t, slotAt(t)); assert.equal(lone.from(slotAt(T), T), undefined);
  // two nodes of one company, one 12 slots behind: what the slower one says in between does not put the company back; alone for 4 s it counts
  const mixed = new Marks(two, 2, two); for (let t = T - 20_000; t <= T; t += 500) { mixed.noteNewest("one", t, slotAt(t)); mixed.noteNewest("one", t + 1, slotAt(t) - 12); mixed.noteNewest("two", t, slotAt(t)); } assert.equal(mixed.newest(T)!.slot, slotAt(T));
  mixed.noteNewest("one", T + 3_000, slotAt(T) - 12); assert.equal(mixed.newest(T)!.slot, slotAt(T)); mixed.noteNewest("one", T + 4_001, slotAt(T) - 11); mixed.note("two", T + 4_001, slotAt(T) - 11); assert.equal(mixed.newest(T + 4_001)!.slot, slotAt(T) - 11);
});

test("the time servers: the second largest of at least three counts, for 15 s, and one that is wrong either way changes nothing", async () => {
  const now = { t: T }, say: Record<string, number | undefined> = { a: 20, b: 30, c: 25, d: 10 }, c = new Clock({ now: () => now.t, sleep }, Object.keys(say), async (h) => say[h] ?? Promise.reject(new Error("silent"))), round = async () => { for (const h of Object.keys(say)) await c.one(h); };
  assert.equal(c.slow(), undefined, "before the first answers"); await round(); assert.equal(c.slow(), 25); say.b = 90_000; await round(); assert.equal(c.slow(), 25); say.b = -90_000; await round(); assert.equal(c.slow(), 20);
  for (const k of ["a", "b", "c", "d"]) say[k] = 2_500; await round(); assert.equal(c.slow(), 2_500); say.a = undefined; now.t += COUNTS_MS; await round(); assert.equal(c.slow(), 2_500); now.t += 1; assert.equal(c.slow(), 2_500, "three are left"); say.b = undefined; now.t += COUNTS_MS; await round(); now.t += 1; assert.equal(c.slow(), undefined, "two are too few");
  say.a = say.b = say.c = say.d = -40; await round(); assert.equal(c.slow(), 0, "a clock that is ahead is not behind"); now.t -= 1_000; assert.equal(c.slow(), undefined, "our clock was set back");
});
/** a time server on this machine; `f` changes what it answers */
const server = (f: (a: Buffer, ask: Buffer) => Buffer | undefined, ahead = 0, waitMs = 0) => new Promise<{ host: string; close(): void }>((done) => {
  const s = dgram.createSocket("udp4"); s.on("message", (q, from) => void (async () => { await sleep(waitMs); const a = Buffer.alloc(48), t = Date.now() + ahead; a[0] = 0x24; a[1] = 2; q.copy(a, 24, 40, 48); for (const o of [32, 40]) { a.writeUInt32BE(Math.floor(t / 1_000) + 2_208_988_800, o); a.writeUInt32BE(Math.floor(((t % 1_000) / 1_000) * 2 ** 32), o + 4); } const b = f(a, q); if (b) s.send(b, from.port, from.address); })());
  s.bind(0, "127.0.0.1", () => done({ host: `127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => s.close() }));
});
test("one time server: an answer to our own question by a server that has the time, else none; a slow way makes our clock look later, never better", async () => {
  const ask = async (f: Parameters<typeof server>[0], ahead = 0, waitMs = 0) => { const s = await server(f, ahead, waitMs); try { return await sntp(s.host); } catch { return undefined; } finally { s.close(); } };
  const near = (x: number | undefined, y: number, by = 150) => assert.ok(x !== undefined && x >= y - 2 && x < y + by, `${x} for ${y}`);
  near(await ask((a) => a), 0); near(await ask((a) => a, 2_000), 2_000); near(await ask((a) => a, 0, 300), 298, 250); assert.ok((await ask((a) => a, -5_000))! < -4_000);
  const bad = await Promise.all([(a: Buffer) => { a[0] = 0xe4; return a; }, (a: Buffer) => { a[0] = 0x23; return a; }, (a: Buffer) => { a[1] = 0; return a; }, (a: Buffer) => { a[1] = 16; return a; }, (a: Buffer) => { a[24]! ^= 1; return a; }, (a: Buffer) => a.subarray(0, 40), () => undefined].map((f) => ask(f))); assert.deepEqual(bad, bad.map(() => undefined));
});
test("a time server whose name nobody knows, or that is not there, is silent and stops nothing: the process goes on with the others", async () => {
  const wild: unknown[] = [], note = (e: unknown) => { wild.push(e); }, was = process.listeners("uncaughtException"); process.removeAllListeners("uncaughtException"); process.on("uncaughtException", note);
  try { for (const h of ["no.such.host.invalid", "127.0.0.1:9"]) await assert.rejects(sntp(h), /away|silent/, h); await sleep(100); assert.deepEqual(wild, []); } finally { process.removeListener("uncaughtException", note); for (const l of was) process.on("uncaughtException", l as (e: Error) => void); }
});
test("a price service that writes no time leaves the clock to the time servers; with two that do, they are asked as before", async () => {
  const now = { t: T }, src = (id: PoolId | "kraken" | "bitstamp") => ({ maker: false, source: { id, read: async () => ({ px: 60, at: now.t - 300 }) } }), heardFor = async (ids: (PoolId | "kraken" | "bitstamp")[]) => { const p = new SolPrices({ now: () => now.t, sleep, log: () => {} }, "SOL-USD", RULE, ids.map(src)); for (let i = 0; i < 30; i++) { await p.round(); now.t += 1_000; } return p.slow(); };
  assert.equal(await heardFor(["orca", "raydium", "meteora", "pumpswap"]), undefined, "blocks say nothing about our clock"); assert.equal(typeof (await heardFor(["orca", "kraken", "bitstamp"])), "number");
  assert.equal(new SolPrices({ now: () => T, sleep, log: () => {} }, "SOL-USD", RULE, [src("orca")], { slow: () => 12 }).slow(), 12);
  const s = files({ settings: (x) => { policy(x); x.policy.witnesses = ["kraken", "bitstamp"]; x.policy.pools.length = 2; } }); assert.equal(needsClock(parseSettings(s.settings).policy), false);
});
test("the rule itself is the old one: with four pools no single voice carries a number", () => { const v = heard({ orca: 60, raydium: 60.59, meteora: 59.5, pumpswap: 59.5 }); assert.ok("no" in decide(v, RULE, T)); });

test("the process as it runs on two pools and two checks at two companies: a price with no exchange and no oracle; none when a maker, both checks, a company or the time is away; it comes back", { timeout: 120_000 }, async () => {
  const px: Record<PoolId, number> = { orca: 60, raydium: 60.1, meteora: 60.05, pumpswap: 60.05 }, gone = new Set<PoolId>(), up = [true, true], from = Date.now(), slot = () => 5_000 + Math.floor((Date.now() - from) / 215), all = (p: number) => { for (const k of IDS) px[k] = p; }; let stamps = true;
  let f!: ReturnType<typeof ordersFiles>; const node = (i: number) => listen((b) => { const q = JSON.parse(b), ok = (result: unknown) => ({ jsonrpc: "2.0", id: q.id, result }), sec = BigInt(Math.floor(Date.now() / 1_000)); if (!up[i]) return undefined; if (q.method === "getSlot") return ok(slot()); if (q.method !== "getMultipleAccounts") return undefined;
    f.at.get(CLOCK)!.data.writeBigInt64LE(sec, 32); f.at.get(f.s.feed)!.data.writeBigUInt64LE(BigInt(slot() - 10), 24); f.at.get(f.s.feed)!.data.writeBigUInt64LE(sec - 2n, 536); const a = accounts(px, Number(sec)); for (const g of gone) if (q.params[0].includes(ONE_POOL[g].pool)) return undefined;
    return ok({ context: { slot: slot() - 1 }, value: q.params[0].map((k: string) => { const own = f.at.get(k); return own ? { owner: own.owner, data: [own.data.toString("base64"), "base64"] } : a[k] ?? null; }) }); });
  const nodes = [await node(0), await node(1)], clocks = await Promise.all([0, 1, 2].map(() => server((a) => (stamps ? a : undefined)))), url = (i: number) => ({ url: `${nodes[i]!.url}/` });
  f = ordersFiles({ settings: (s) => { policy(s); s.cluster = "local"; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; }, home: (h) => { homes(h); h.rpc = [url(0), url(1)]; h.poolNodes = { orca: url(0), raydium: url(1), meteora: url(0), pumpswap: url(1) }; h.timeHosts = clocks.map((c) => c.host); h.port = 0; } });
  let log = "", p: ChildProcess | undefined; const ticks: { at: number; px: string; capUsd: string }[] = [], until = async (what: string, g: () => boolean, ms = 15_000) => { for (const end = Date.now() + ms; !g(); await sleep(50)) assert.ok(Date.now() < end, `${what}\n${JSON.stringify(ticks.slice(-3))}\n${log.split("\n").slice(-12).join("\n")}`); };
  /** an order that comes now gets */ const order = async (ms: number) => { const t0 = Date.now(); for (const end = t0 + ms; Date.now() < end; await sleep(20)) { const t = ticks.find((x) => x.at > t0); if (t) return Number(t.px) / 1e6; } return undefined; };
  try {
    p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-sol-orders.ts", ...f.args], { env: { PATH: process.env.PATH ?? "" } }); for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => { log += d; }); await until("it starts", () => /START port=\d+/.test(log), 40_000);
    void (async () => { const r = await fetch(`http://127.0.0.1:${/START port=(\d+)/.exec(log)![1]}/ticks`); let b = ""; for await (const c of r.body!) { b += Buffer.from(c).toString(); const l = b.split("\n"); b = l.pop()!; for (const x of l) ticks.push(JSON.parse(x)); } })().catch(() => {});
    assert.equal(await order(10_000), 60.05, "the middle of the two makers"); await until("openings", () => ticks.at(-1)?.capUsd === "1000000000");
    // (a word of before still counts for the whole for 10 s, so it may take as long until a new price stands)
    all(60.3); await until("it follows", () => ticks.at(-1)?.px === "60300000");
    gone.add("pumpswap"); assert.equal(await order(6_000), 60.3, "one check away"); gone.add("meteora"); await sleep(1_500); assert.equal(await order(4_500), undefined, "both checks away"); gone.clear(); assert.equal(await order(8_000), 60.3);
    gone.add("raydium"); await sleep(1_500); assert.equal(await order(4_500), undefined, "a maker away"); gone.clear(); assert.equal(await order(8_000), 60.3);
    px.orca = px.raydium = 61; await sleep(1_500); assert.equal(await order(4_500), undefined, "both makers 1.2 % from the checks"); all(60.3); assert.equal(await order(8_000), 60.3);
    up[1] = false; await sleep(1_500); assert.equal(await order(4_500), undefined, "a company away"); up[1] = true; assert.equal(await order(12_000), 60.3);
    stamps = false; await until("nobody says the time", () => { void order(1); return Date.now() - (ticks.at(-1)?.at ?? 0) > 5_000; }, 30_000); stamps = true; assert.equal(await order(12_000), 60.3);
  } finally { p?.kill("SIGKILL"); for (const s of [...nodes, ...clocks]) s.close(); }
});
