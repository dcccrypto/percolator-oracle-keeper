import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { toUnits } from "../price/market.ts";
import { decide, type Rule } from "./decide.ts";
import { checkMarket } from "./market.ts";
import { GAP, madeAfter, Marks, MOST_AGE_MS, priceFor, SAID_BY_MS, type Heard } from "./orders.ts";
import { startOrders } from "./settings.ts";
import { makeSource, SOURCES, type SourceId } from "./sources.ts";
import { answer, listen, ordersFiles, poolAccounts } from "./testkit.ts";

const RULE: Rule = { need: 3, maxSpreadBps: 100, maxAgeSec: 10 }, T = 1_800_000_000_000, MAKERS = ["pools", "jupiter", "pyth"], sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
/** a chain of 215 ms a slot, whose node is asked every second */
const slotAt = (t: number) => Math.floor((t - T) / 215) + 1_000_000, three = ["node 1", "node 2", "pools"], marks = new Marks(three); for (let t = T - 20_000; t <= T; t += 500) for (const n of three) marks.note(n, t, slotAt(t));
/** [price, ms since it was made, ms since it was asked for] */
type Px = [number, number, number?];
const heard = (px: Partial<Record<SourceId, Px>>): Heard[] => Object.entries(px).map(([id, [p, age, asked = age - 100]]) => ({ id, px: p, at: T - age, asked: T - asked, group: SOURCES[id as SourceId].group, maker: MAKERS.includes(id), ...(id === "jupiter" || id === "pools" ? { block: slotAt(T - age) + GAP } : {}) }));
const ALL = { pools: [60, 1_500], jupiter: [60.02, 2_500], pyth: [60.04, 1_000], coinbase: [60.01, 500], kraken: [60.03, 800], bitstamp: [60.05, 900] } as Record<SourceId, Px>;

test("an order gets a price that is made only of what was said after it had come", () => {
  const p = priceFor(heard(ALL), marks, RULE, T)!; assert.deepEqual([p.at, toUnits(p.px, -6)], [T - 1_500, 60_020_000n], "pools and Pyth are both newer than Jupiter's block: their middle, from the older of the two on");
  assert.equal(priceFor(heard({ ...ALL, kraken: [60.03, 2_900] }), marks, RULE, T)!.at, T - 1_500, "the newest time that has a price: an older witness makes nobody wait"); // (an order from 2 s ago has it)
  // whatever the older words say, as long as the whole still agrees, it changes nothing
  for (const j of [59.6, 60.4]) assert.deepEqual(priceFor(heard({ ...ALL, jupiter: [j, 2_500] }), marks, RULE, T), p);
  // the answer came before the order, though its own time says later: it counts from when it was asked for
  assert.equal(priceFor(heard({ ...ALL, jupiter: [60.02, 2_900], pyth: [60.04, 1_000, 2_600] }), marks, RULE, T)!.at, T - 2_600);
});
test("no price where the robot has none, and none of old words", () => {
  assert.equal(priceFor(heard({ ...ALL, jupiter: [66, 9_000], pyth: [66, 1_000] }), marks, RULE, T), undefined); const { pyth: _p, jupiter: _j, ...lone } = ALL; assert.equal(priceFor(heard(lone), marks, RULE, T), undefined, "one maker");
  const old = Object.fromEntries(Object.entries(ALL).map(([k, [p]]) => [k, [p, SAID_BY_MS + 1] as Px])) as Record<SourceId, Px>; assert.ok("px" in decide(heard(old), RULE, T)); assert.equal(priceFor(heard(old), marks, RULE, T), undefined, "the robot still posts it, no order gets it"); assert.ok(SAID_BY_MS + 1_000 <= MOST_AGE_MS);
  // the new words disagree with old ones that still count for the robot: doubt, so none
  assert.equal(priceFor(heard({ pools: [60, 500], pyth: [60, 500], coinbase: [60, 500], jupiter: [62, 9_000], kraken: [62, 9_000], bitstamp: [62, 9_000] }), marks, RULE, T), undefined);
});
test("any one source away: there still is a price; Pyth and Jupiter both away: none", () => {
  for (const id of Object.keys(ALL) as SourceId[]) { const x = { ...ALL, jupiter: [60.02, 1_000] as Px }; delete (x as any)[id]; const p = priceFor(heard(x), marks, RULE, T); assert.ok(p && p.px >= 60 && p.px <= 60.05, id); }
  const { pyth: _p, jupiter: _j, ...x } = ALL; assert.equal(priceFor(heard(x), marks, RULE, T), undefined);
});
test("random words: a price never leans on one that is older than its time, and one liar moves it by less than the limit", () => {
  let seed = 7; const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; }; let some = 0, moved = 0;
  for (let i = 0; i < 20_000; i++) {
    const x = Object.fromEntries(Object.keys(ALL).filter(() => rnd() > 0.1).map((id) => [id, [60 * (1 + (rnd() - 0.5) * 0.004), rnd() * 4_000, rnd() * 4_000]])) as Partial<Record<SourceId, Px>>, liar = Object.keys(x)[Math.floor(rnd() * 6)] as SourceId | undefined; if (liar && x[liar]) x[liar]![0] = 60 * (1 + (rnd() - 0.5) * 0.1);
    const h = heard(x), p = priceFor(h, marks, RULE, T); if (!p) continue; some++; assert.ok(p.at <= T && T - p.at <= SAID_BY_MS); assert.ok(Math.abs(p.px / 60 - 1) < 0.0125, `${p.px}`);
    // move everything that was made or asked for before that time, within what still counts as agreeing: the number stays, or there is none
    const y = h.map((v) => ((madeAfter(v, marks) ?? 0) < p.at ? { ...v, px: v.px * (1 + (rnd() - 0.5) * 0.004) } : v)), q = priceFor(y, marks, RULE, T); if (q && q.at === p.at) { assert.equal(q.px, p.px); if (y.some((v, k) => v !== h[k])) moved++; }
  }
  assert.ok(some > 2_000 && moved > 1_000, `${some} prices, ${moved} with older words that were moved`);
});
test("a block is as old as the middle one of three nodes says", () => {
  const m = new Marks(three), all = (t: number, slot: number) => three.forEach((n) => m.note(n, t, slot)); assert.equal(m.from(5_000), undefined, "no node has named a slot: no time"); all(1_000, 100); all(3_000, 110); all(2_000, 105);
  assert.equal(m.from(100 + GAP - 1), undefined); assert.equal(m.from(100 + GAP), 1_000); assert.equal(m.from(105 + GAP), 2_000); assert.equal(m.from(110 + GAP - 1), 2_000); assert.equal(m.from(9_999), 3_000);
  all(3_100, 90); assert.equal(m.from(105 + GAP), 2_000, "a node that falls back makes nothing look newer");
  m.note("node 1", 40_000, 300); assert.equal(m.from(299), 3_100, "one alone changes nothing"); m.note("node 2", 40_000, 300); m.note("pools", 40_000, 300); assert.equal(m.from(299), undefined, "what is long ago is forgotten");
  const lone = new Marks(three); lone.note("node 1", 1_000, 100); assert.equal(lone.from(200), undefined, "two have not said anything yet"); lone.note("pools", 2_000, 105); assert.equal(lone.from(200), 1_000);
});
test("one node that is late, stands still, is away or names a slot of the future makes no old block look new, and keeps no price away; nor does one that is away beside one that is late", () => {
  /** the two ways that make an old block look new: with two such nodes of three nobody could tell */ const looksNew = (x: string) => x === "late" || x === "still", WAYS: Record<string, (t: number) => number | undefined> = { late: (t) => slotAt(t) - 30, still: () => slotAt(T - 15_000), away: (t) => (t < T - 6_000 ? slotAt(t) : undefined), future: () => 10 ** 9 };
  for (const [a, f] of Object.entries(WAYS)) for (const [b, g] of [["well", slotAt], ...Object.entries(WAYS)] as [string, (t: number) => number | undefined][]) {
    const m = new Marks(three); for (let t = T - 20_000; t <= T; t += 500) [f, g, slotAt].forEach((h, i) => { const x = h(t); if (x !== undefined) m.note(three[i]!, t, x); });
    for (let ago = 0; ago < 12_000; ago += 100) { const at = m.from(slotAt(T - ago)); if (!looksNew(a) || !looksNew(b)) assert.ok(at === undefined || at <= T - ago, `${a}, ${b}: a block of ${ago} ms ago is dated ${T - at!} ms ago`); }
    if (b === "well") assert.ok(m.from(slotAt(T))! >= T - 1_200, a);
  }
});
test("the pools: their node stands still while the chain's clock is ahead of ours: the clock says new, the block does not", () => {
  const old = heard({ ...ALL, pools: [60, 0, 0], jupiter: [60.02, 1_000] }).map((v) => (v.id === "pools" ? { ...v, block: slotAt(T - 8_000) } : v)); const p = priceFor(old, marks, RULE, T); assert.ok(!p || p.px > 60.0199, "made of Jupiter and Pyth"); const lone = old.filter((v) => v.id !== "jupiter"); assert.equal(priceFor(lone, marks, RULE, T), undefined);
  assert.equal(madeAfter({ ...old[0]!, block: undefined }, marks), undefined, "without a block there is no telling");
});
test("the chain's clock runs seconds behind for everybody: the pools are as new as their block, and orders go on", () => {
  for (const behind of [3_100, 9_400, 60_000]) { const { jupiter: _j, ...rest } = ALL, h = heard(rest).map((v) => (v.id === "pools" ? { ...v, at: T - 1_500 - behind } : v)); assert.equal(priceFor(h, marks, RULE, T)?.at, T - 1_500, `${behind}`); }
});
test("Jupiter's answer carries its block", async () => {
  let block = 500; const s = await listen(() => answer("jupiter", 60, Date.now(), block)), j = makeSource({ now: Date.now, sleep, fetch, log: () => {}, store: { get: () => undefined, set: () => {} } }, { id: "jupiter", host: s.url });
  try { await assert.rejects(j.read()); block = 505; assert.equal((await j.read()).block, 505); } finally { s.close(); }
});
test("units: 1e-6 USD of one SOL, whole numbers", () => { assert.equal(toUnits(59.0184276923, -6), 59_018_428n); assert.equal(toUnits(60, -6), 60_000_000n); assert.equal(toUnits(1e-9, -6), undefined); assert.equal(toUnits(NaN, -6), undefined); });

test("it starts with the robots' settings and a home without a key", () => {
  const f = ordersFiles(), { home } = startOrders(f.args); assert.deepEqual([home.name, home.port, path.basename(home.marketsFile), home.keys.pyth], ["robot-1", 8_900, "markets.json", "Bearer PYTHKEY"]);
  for (const [re, h] of [[/unknown field "keyFile"/, (x: any) => { x.keyFile = "key.json"; }], [/lives in "aws"/, (x: any) => { x.home = "railway"; }], [/one operator are away together/, (x: any) => { x.rpc[1] = { url: "https://eu.one.example/" }; }], [/rpc must be a list of 2/, (x: any) => { x.rpc.pop(); }], [/pool.cfg is no address/, (x: any) => { x.pool.cfg = "UNSET"; }], [/one address stands for two/, (x: any) => { x.pool.cfg = x.pool.relay; }], [/minUsd must be/, (x: any) => { x.minUsd = 0; }], [/port must be/, (x: any) => { x.port = 80; }], [/hosts is for a local test/, (x: any) => { x.hosts = { pyth: "http://127.0.0.1:1" }; }], [/pyth is missing/, (x: any) => { delete x.keyFiles.pyth; }]] as [RegExp, (x: any) => void][]) assert.throws(() => startOrders(ordersFiles({ home: h }).args), re);
  assert.throws(() => startOrders(["--home", "x"]), /needs --settings/); assert.throws(() => startOrders(ordersFiles({ settings: (s) => { s.policy.unitExp = 0; } }).args), /unitExp/);
});
test("the pool, its relay and its feed on the chain have to be those of these settings", () => {
  const f = ordersFiles(), { home, settings } = startOrders(f.args), good = checkMarket(settings, home, f.at, 1_000); assert.equal(good.capUsd, 1_000_000_000n); assert.equal(good.row.closeGapBps, 100, "what the set on the chain allows"); assert.deepEqual([good.row.maxAgeMs, good.row.capUsd, good.row.minUsd, good.row.pusherSet], [MOST_AGE_MS, "0", "5000000", settings.set]);
  const but = (k: string, w: (b: Buffer) => void, owner?: string) => { const a = f.at.get(k)!, d = Buffer.from(a.data); w(d); return new Map(f.at).set(k, { owner: owner ?? a.owner, data: d }); }, other = Buffer.alloc(32, 9);
  for (const [re, m] of [[/unit is 1e0/, but(settings.feed, (b) => { b[38] = 0; })], [/unit is 1e-8/, but(settings.feed, (b) => { b.writeInt8(-8, 38); })], [/another policy/, but(settings.feed, (b) => { b[72]! ^= 1; })], [/another set/, but(settings.feed, (b) => { b[40]! ^= 1; })], [/feed has another layout|feed belongs to another/, but(settings.feed, () => {}, f.pool.relay)], [/feed is not on|another layout/, new Map(f.at).set(settings.feed, null)],
    [/follows another price/, but(f.pool.relayCfg, (b) => { other.copy(b, 72); })], [/follows another price/, but(f.pool.relayCfg, (b) => { b[5] = 1; })], [/another market/, but(f.pool.relayCfg, (b) => { other.copy(b, 232); })], [/another market/, but(f.pool.relayCfg, (b) => { b[264] = 8; })], [/none with priced orders/, but(f.pool.cfg, (b) => { b[7] = 7; })], [/pool belongs to another/, but(f.pool.cfg, () => {}, settings.program)]] as [RegExp, typeof f.at][]) assert.throws(() => checkMarket(settings, home, m, 1_000), re);
  assert.equal(checkMarket(settings, home, but(settings.feed, (b) => { b[37] = 1; }), 1_000).capUsd, 0n, "paused: nothing opens");
  // the robots have stopped: nothing opens from the slot on in which the set itself calls their last post old, and that is before the closes on the chain stop (150 slots)
  assert.equal(checkMarket(settings, home, f.at, 1_075).capUsd, 1_000_000_000n); assert.equal(checkMarket(settings, home, f.at, 1_076).capUsd, 0n); assert.equal(checkMarket(settings, home, but(settings.set, (b) => { b.writeBigUInt64LE(20n, 16); }), 1_021).capUsd, 0n);
  assert.throws(() => checkMarket(settings, home, new Map(f.at).set(settings.set, null), 1_000), /the set (is not on|has another)/);
});

test("the process as it runs: its own price whatever the chain's feed says, with a source or a node away; none when the sources part; closing stays possible when the pool looks wrong", { timeout: 180_000 }, async () => {
  const px: Record<SourceId, number | undefined> = { pools: 60, jupiter: 60, pyth: 60, coinbase: 60, kraken: 60, bitstamp: 60 }, all = (p: number) => { for (const k of Object.keys(px) as SourceId[]) px[k] = p; }, slot = () => Math.floor(Date.now() / 215), up = [true, true]; let posted = true, shows = true;
  let f!: ReturnType<typeof ordersFiles>; const rpc = (i: number) => listen((b) => { const q = JSON.parse(b), ok = (result: unknown) => ({ jsonrpc: "2.0", id: q.id, result }); if (!up[i] || (!shows && q.method === "getMultipleAccounts")) return undefined; if (posted) f.at.get(f.s.feed)!.data.writeBigUInt64LE(BigInt(slot() - 10), 24); return q.method === "getSlot" ? ok(slot()) : q.method === "getMultipleAccounts" ? ok({ context: { slot: slot() }, value: q.params[0].map((k: string) => { const a = f.at.get(k); return a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null; }) }) : undefined; });
  const nodes = [await rpc(0), await rpc(1)], mainnet = await listen((b) => { const q = JSON.parse(b), a = px.pools === undefined ? {} : poolAccounts(px.pools, Math.floor(Date.now() / 1_000)); return px.pools === undefined ? undefined : { jsonrpc: "2.0", id: q.id, result: { context: { slot: slot() - 2 }, value: q.params[0].map((k: string) => a[k] ?? null) } }; }), out: Record<string, Awaited<ReturnType<typeof listen>>> = {};
  for (const id of ["jupiter", "pyth", "coinbase", "kraken", "bitstamp"] as const) out[id] = await listen(() => (px[id] === undefined ? undefined : answer(id, px[id]!, Date.now(), slot() - 2)));
  f = ordersFiles({ settings: (s) => { s.cluster = "local"; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; }, home: (h) => { h.rpc = nodes.map((n) => ({ url: `${n.url}/` })); h.poolsNode = { url: `${mainnet.url}/` }; h.hosts = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.url])); h.port = 0; } });
  let log = "", p: ChildProcess | undefined; const ticks: { m: string; at: number; px: string; capUsd: string; came: number }[] = [], until = async (what: string, g: () => boolean, ms = 15_000) => { for (const end = Date.now() + ms; !g(); await sleep(50)) assert.ok(Date.now() < end, `${what}\n${JSON.stringify(ticks.slice(-3))}\n${log.split("\n").slice(-12).join("\n")}`); };
  /** what an order that comes now is given */ const order = async (ms = 12_000) => { const from = Date.now(); let t: (typeof ticks)[number] | undefined; for (const end = from + ms; !t && Date.now() < end; await sleep(20)) t = ticks.find((x) => x.at > from); return t; };
  try {
    p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-sol-orders.ts", ...f.args], { env: { PATH: process.env.PATH ?? "" } }); for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => { log += d; }); await until("it starts", () => /START port=\d+/.test(log), 40_000);
    const url = `http://127.0.0.1:${/START port=(\d+)/.exec(log)![1]}`; void (async () => { const r = await fetch(`${url}/ticks`); let rest = ""; for await (const d of r.body!) { const l = (rest + Buffer.from(d).toString()).split("\n"); rest = l.pop()!; for (const x of l) if (x) ticks.push({ ...JSON.parse(x), came: Date.now() }); } })().catch(() => {});
    const row = JSON.parse(fs.readFileSync(path.join(f.homeDir, "markets.json"), "utf8")); assert.equal(row.length, 1); assert.deepEqual([row[0].pool.cfg, row[0].maxAgeMs], [f.pool.cfg, 4_000]);
    const first = await order(); assert.deepEqual([first?.m, first?.px, first?.capUsd], [f.pool.cfg, "60000000", "1000000000"], `the chain's feed says 77\n${log}`);
    for (const id of ["pyth", "jupiter", "pools", "kraken"] as SourceId[]) { const was = px[id]; px[id] = undefined; await sleep(300); const t = await order(); assert.equal(t?.px, "60000000", `${id} is away\n${log}`); px[id] = was; }
    up[0] = false; assert.ok(await order(), "one node of two is away"); up[0] = true;
    all(61); await sleep(2_500); assert.equal((await order())?.px, "61000000"); px.pools = 90; await sleep(1_500); assert.equal((await order())?.px, "61000000", "a pool that lies moves nothing"); px.pools = 61;
    px.jupiter = px.pyth = 75; await sleep(2_500); assert.equal(await order(4_000), undefined, "the oracles say one thing and the rest another"); { const r = await fetch(`${url}/ticks`), from = r.body!.getReader(); assert.equal(await Promise.race([from.read().then(() => "a line"), sleep(400).then(() => "nothing")]), "nothing", "who comes now is not told the old price"); await from.cancel(); } all(61); assert.ok(await order());
    // the pool's feed is paused, or shows another policy: prices go on, for closes, and nothing opens
    const a = f.at.get(f.s.feed)!; a.data[72]! ^= 1; await until("no openings", () => ticks.at(-1)?.capUsd === "0"); assert.equal((await order())?.px, "61000000"); a.data[72]! ^= 1; await until("openings again", () => ticks.at(-1)?.capUsd === "1000000000");
    // the robots stop, or no node shows the pool any more: nothing opens, prices go on for closes
    posted = false; await until("the robots have stopped: no openings", () => ticks.at(-1)?.capUsd === "0", 25_000); assert.equal((await order())?.px, "61000000"); posted = true; await until("openings with the robots", () => ticks.at(-1)?.capUsd === "1000000000");
    shows = false; await until("nobody shows the pool: no openings", () => ticks.at(-1)?.capUsd === "0", 25_000); assert.equal((await order())?.px, "61000000"); shows = true; await until("openings with the nodes", () => ticks.at(-1)?.capUsd === "1000000000");
    assert.ok(ticks.every((t) => t.came - t.at <= SAID_BY_MS + 200)); assert.ok(!/JUPKEY|PYTHKEY|RPCKEY/.test(log)); const h: any = await (await fetch(url)).json(); assert.equal(toUnits(h.order.px, -6), 61_000_000n);
  } finally { p?.kill("SIGKILL"); for (const s of [...nodes, mainnet, ...Object.values(out)]) s.close(); }
});
test("it does not start for a pool that is not this price's", { timeout: 60_000 }, async () => {
  let f!: ReturnType<typeof ordersFiles>; const node = await listen((b) => { const q = JSON.parse(b); return { jsonrpc: "2.0", id: q.id, result: { context: { slot: 5 }, value: q.params[0].map((k: string) => { const a = f.at.get(k); return a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null; }) } }; });
  f = ordersFiles({ settings: (s) => { s.cluster = "local"; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; }, home: (h) => { h.rpc = [{ url: `${node.url}/` }]; h.poolsNode = { url: `${node.url}/` }; h.port = 0; } }); f.at.get(f.s.feed)!.data[38] = 0;
  try { let log = ""; const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-sol-orders.ts", ...f.args], { env: { PATH: process.env.PATH ?? "" } }); p.stdout.on("data", (d) => { log += d; }); const code = await new Promise((r) => p.on("exit", r)); assert.equal(code, 1); assert.match(log, /refusing to start: the feed's unit is 1e0/); assert.ok(!fs.existsSync(path.join(f.homeDir, "markets.json"))); } finally { node.close(); }
});
