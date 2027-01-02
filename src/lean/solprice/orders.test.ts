import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { toUnits } from "../price/market.ts";
import { decide, type Rule } from "./decide.ts";
import { checkMarket } from "./market.ts";
import { GAP, LAND_MS, madeAfter, Marks, MOST_AGE_MS, priceFor, SAID_BY_MS, SLOWEST_MS, type Heard } from "./orders.ts";
import { LATEST_MS, SolPrices } from "./prices.ts";
import { POOLS, startOrders } from "./settings.ts";
import { makeSource, SOURCES } from "./sources.ts";
import type { Word } from "./decide.ts";
import { answer, listen, NOW, ordersFiles, poolAccounts, type Six as SourceId } from "./testkit.ts";

const RULE: Rule = { need: 3, maxSpreadBps: 100, maxAgeSec: 10 }, T = 1_800_000_000_000, MAKERS = ["pools", "jupiter", "pyth"], sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
/** a chain of 215 ms a slot, whose node is asked every second */
const slotAt = (t: number) => Math.floor((t - T) / 215) + 1_000_000, three = ["node 1", "node 2", "pools"], marks = new Marks(three); for (let t = T - 20_000; t <= T; t += 500) for (const n of three) marks.note(n, t, slotAt(t));
/** [price, ms since it was made, ms since it was asked for] */
type Px = [number, number, number?];
const heard = (px: Partial<Record<SourceId, Px>>): Heard[] => Object.entries(px).map(([id, [p, age, asked = age - 100]]) => ({ id, px: p, at: T - age, asked: T - asked, group: SOURCES[id as SourceId].group, maker: MAKERS.includes(id), ...(id === "jupiter" || id === "pools" ? { block: slotAt(T - age) + GAP } : {}) }));
const ALL = { pools: [60, 1_500], jupiter: [60.02, 2_500], pyth: [60.04, 1_000], coinbase: [60.01, 500], kraken: [60.03, 800], bitstamp: [60.05, 900] } as Record<SourceId, Px>;

test("an order gets a price that is made only of what was said after it had come", () => {
  const p = priceFor(heard(ALL), marks, RULE, T, 0)!; assert.deepEqual([p.at, toUnits(p.px, -6)], [T - 1_500, 60_020_000n], "pools and Pyth are both newer than Jupiter's block: their middle, from the older of the two on");
  assert.equal(priceFor(heard({ ...ALL, kraken: [60.03, 2_900] }), marks, RULE, T, 0)!.at, T - 1_500, "the newest time that has a price: an older witness makes nobody wait"); // (an order from 2 s ago has it)
  // whatever the older words say, as long as the whole still agrees, it changes nothing
  for (const j of [59.6, 60.4]) assert.deepEqual(priceFor(heard({ ...ALL, jupiter: [j, 2_500] }), marks, RULE, T, 0), p);
  // the answer came before the order, though its own time says later: it counts from when it was asked for
  assert.equal(priceFor(heard({ ...ALL, jupiter: [60.02, 2_900], pyth: [60.04, 1_000, 2_600] }), marks, RULE, T, 0)!.at, T - 2_600);
});
test("no price where the robot has none, and none of old words", () => {
  assert.equal(priceFor(heard({ ...ALL, jupiter: [66, 9_000], pyth: [66, 1_000] }), marks, RULE, T, 0), undefined); const { pyth: _p, jupiter: _j, ...lone } = ALL; assert.equal(priceFor(heard(lone), marks, RULE, T, 0), undefined, "one maker");
  const old = Object.fromEntries(Object.entries(ALL).map(([k, [p]]) => [k, [p, SAID_BY_MS + 1] as Px])) as Record<SourceId, Px>; assert.ok("px" in decide(heard(old), RULE, T)); assert.equal(priceFor(heard(old), marks, RULE, T, 0), undefined, "the robot still posts it, no order gets it"); assert.ok(SAID_BY_MS + 1_000 <= MOST_AGE_MS);
  // the new words disagree with old ones that still count for the robot: doubt, so none
  assert.equal(priceFor(heard({ pools: [60, 500], pyth: [60, 500], coinbase: [60, 500], jupiter: [62, 9_000], kraken: [62, 9_000], bitstamp: [62, 9_000] }), marks, RULE, T, 0), undefined);
});
test("any one source away: there still is a price; Pyth and Jupiter both away: none", () => {
  for (const id of Object.keys(ALL) as SourceId[]) { const x = { ...ALL, jupiter: [60.02, 1_000] as Px }; delete (x as any)[id]; const p = priceFor(heard(x), marks, RULE, T, 0); assert.ok(p && p.px >= 60 && p.px <= 60.05, id); }
  const { pyth: _p, jupiter: _j, ...x } = ALL; assert.equal(priceFor(heard(x), marks, RULE, T, 0), undefined);
});
test("random words: a price never leans on one that is older than its time, and one liar moves it by less than the limit", () => {
  let seed = 7; const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; }; let some = 0, moved = 0;
  for (let i = 0; i < 20_000; i++) {
    const x = Object.fromEntries(Object.keys(ALL).filter(() => rnd() > 0.1).map((id) => [id, [60 * (1 + (rnd() - 0.5) * 0.004), rnd() * 4_000, rnd() * 4_000]])) as Partial<Record<SourceId, Px>>, liar = Object.keys(x)[Math.floor(rnd() * 6)] as SourceId | undefined; if (liar && x[liar]) x[liar]![0] = 60 * (1 + (rnd() - 0.5) * 0.1);
    const h = heard(x), p = priceFor(h, marks, RULE, T, 0); if (!p) continue; some++; assert.ok(p.at <= T && T - p.at <= SAID_BY_MS); assert.ok(Math.abs(p.px / 60 - 1) < 0.0125, `${p.px}`);
    // move everything that was made or asked for before that time, within what still counts as agreeing: the number stays, or there is none
    const y = h.map((v) => ((madeAfter(v, marks, T, 0) ?? 0) < p.at ? { ...v, px: v.px * (1 + (rnd() - 0.5) * 0.004) } : v)), q = priceFor(y, marks, RULE, T, 0); if (q && q.at === p.at) { assert.equal(q.px, p.px); if (y.some((v, k) => v !== h[k])) moved++; }
  }
  assert.ok(some > 2_000 && moved > 1_000, `${some} prices, ${moved} with older words that were moved`);
});
test("a block is as old as the node that is farthest ahead says", () => {
  const m = new Marks(three), all = (t: number, slot: number) => three.forEach((n) => m.note(n, t, slot)); assert.equal(m.from(5_000, 1_000), undefined, "no node has named a slot: no time"); all(1_000, 100); all(3_000, 110); all(2_000, 105);
  assert.equal(m.from(100 + GAP - 1, 3_000), undefined); assert.equal(m.from(100 + GAP, 3_000), 1_000); assert.equal(m.from(105 + GAP, 3_000), 2_000); assert.equal(m.from(110 + GAP - 1, 3_000), 2_000); assert.equal(m.from(9_999, 3_000), 3_000);
  for (const [ahead, at] of [[8, 1_000], [51, 2_000]] as const) { const x = new Marks(three); for (const [t, slot] of [[1_000, 100], [2_000, 108], [3_000, 116]] as const) { x.note("node 1", t, slot + ahead); x.note("node 2", t, slot); x.note("pools", t, slot); } assert.equal(x.from(108 + GAP, 3_000), at, ahead < 51 ? "one is ahead of the two others: it is the one that knows" : "further ahead than a late one can explain: it is wrong"); }
  { const x = new Marks(three); for (const [t, slot] of [[1_000, 100], [2_000, 110], [3_000, 90]] as const) for (const n of three) x.note(n, t, slot); assert.equal(x.from(105, 3_000), 1_000, "a node that falls back makes nothing look newer"); }
  all(40_000, 300); assert.equal(m.from(299, 40_000), undefined, "what is long ago is forgotten"); assert.equal(m.from(400, 43_600), undefined, "nobody has said anything for a while");
  const lone = new Marks(three); lone.note("node 1", 1_000, 100); assert.equal(lone.from(200, 1_000), undefined, "one alone"); lone.note("pools", 1_500, 100); assert.equal(lone.from(200, 1_500), 1_000);
});
test("a node of another chain names no time for the pools' blocks, whichever of the two is ahead", () => {
  for (const off of [-90_000_000, 90_000_000, -600]) { const m = new Marks(three); for (let t = T - 10_000; t <= T; t += 500) { m.note("node 1", t, slotAt(t) + off); m.note("node 2", t, slotAt(t)); m.note("pools", t, slotAt(t) - 4); } const at = m.from(slotAt(T - 1_500), T)!; assert.ok(at <= T - 1_500 && at > T - 4_000, `${off}: ${T - at}`); }
  for (const off of [-90_000_000, 90_000_000, -600]) { const m = new Marks(three); for (let t = T - 10_000; t <= T; t += 500) { m.note("node 1", t, slotAt(t) + off); m.note("node 2", t, slotAt(t) + off); m.note("pools", t, slotAt(t)); } assert.equal(m.from(slotAt(T), T), undefined, `both, ${off}: the pools' own node is left, and alone it says nothing`); }
});
test("one node that is late, stands still, is away or names a slot of the future makes no old block look new, and keeps no price away; nor does a second one beside it, as long as the third is well", () => {
  const WAYS: Record<string, (t: number) => number | undefined> = { late: (t) => slotAt(t) - 30, later: (t) => slotAt(t) - 7, still: () => slotAt(T - 15_000), stopped: (t) => slotAt(Math.min(t, T - 2_000)), away: (t) => (t < T - 6_000 ? slotAt(t) : undefined), future: () => 10 ** 9, ahead: (t) => slotAt(t) + 60 };
  for (const [a, f] of Object.entries(WAYS)) for (const [b, g] of [["well", slotAt], ...Object.entries(WAYS)] as [string, (t: number) => number | undefined][]) {
    const m = new Marks(three); for (let t = T - 20_000; t <= T; t += 500) [f, g, slotAt].forEach((h, i) => { const x = h(t); if (x !== undefined) m.note(three[i]!, t, x); });
    for (let ago = 0; ago < 12_000; ago += 100) { const at = m.from(slotAt(T - ago), T); assert.ok(at === undefined || at <= T - ago, `${a}, ${b}: a block of ${ago} ms ago is dated ${T - at!} ms ago`); }
    if (b === "well") assert.ok(m.from(slotAt(T), T)! >= T - 1_200, a);
  }
});
test("the chain of the pool: the newest slot ends openings early, never late", () => {
  const two = ["node 1", "node 2"], run = (f: (t: number) => number | undefined, g: (t: number) => number | undefined = slotAt) => { const m = new Marks(two, 1); for (let t = T - 20_000; t <= T; t += 1_000) [f, g].forEach((h, i) => { const x = h(t); if (x !== undefined) m.note(two[i]!, t, x); }); return m.newest(T)?.slot; };
  assert.equal(run((t) => slotAt(t) - 80), slotAt(T), "late by more than a wrong one may be ahead"); assert.equal(run(() => slotAt(T - 60_000)), slotAt(T)); assert.equal(run(() => undefined), slotAt(T), "one is enough"); assert.equal(run((t) => slotAt(t) + 500), slotAt(T) + 500, "who is ahead of the other is believed: nothing opens"); assert.equal(run(() => 7, () => 9), undefined, "the chain stands still: nobody knows");
});
/** SolPrices with a clock and words of our own. `off`: our clock minus the true time */
function told(hosts: SourceId[]) {
  const c = { t: T, off: 0 }, say = new Map<SourceId, () => Word | undefined>(), env = { now: () => c.t + c.off, sleep, log: () => {} }, p = new SolPrices(env, "SOL-USD", RULE, hosts.map((id) => ({ maker: MAKERS.includes(id), source: { id, read: async () => { const w = say.get(id)?.(); if (!w) throw new Error("away"); return w; } } as any })));
  const of = (p as any).of as Map<SourceId, any>, ask = async () => { for (const s of of.values()) await p.ask(s); }, run = async (sec: number, step = 1_000) => { for (let i = 0; i < (sec * 1_000) / step; i++) { c.t += step; await ask(); } }; return { c, say, p, ask, run, word: (id: SourceId) => p.heard().find((v) => v.id === id) };
}
test("a word that is said again is no new word: it counts from the first time that it was heard", async () => {
  const x = told(["pyth", "jupiter"]); let at = T; x.say.set("pyth", () => ({ px: 60, at })); let block = 500; x.say.set("jupiter", () => ({ px: 60, at: x.c.t, block }) as Word); await x.ask(); assert.equal(x.word("pyth")!.asked, T);
  x.c.t += 1_000; await x.ask(); assert.equal(x.word("pyth")!.asked, T, "the same word"); at = T + 900; x.c.t += 1_000; await x.ask(); assert.equal(x.word("pyth")!.asked, T + 2_000, "another one"); at = T + 100; x.c.t += 1_000; await x.ask(); assert.equal(x.word("pyth")!.at, T + 900, "an older one replaces nothing");
  // an order that came between the two sayings, at a home whose clock is behind: it does not get the word that was there before it
  const clock = told(["pyth"]); clock.c.off = -1_500; clock.say.set("pyth", () => ({ px: 60, at: T - 500 })); await clock.ask(); const order = T + 400 - 1_500; clock.c.t = T + 1_000; await clock.ask(); assert.ok(clock.word("pyth")!.asked < order);
});
test("a word from the future is never kept, so no older one gets in behind it; and when our own clock was set back, all begins anew", async () => {
  const x = told(["pyth"]); let w: Word = { px: 60, at: T } as Word; x.say.set("pyth", () => w); await x.ask(); w = { px: 70, at: T + 60_000 } as Word; x.c.t += 1_000; await x.ask(); assert.equal(x.word("pyth")!.px, 60); w = { px: 71, at: T - 4_000 } as Word; x.c.t += 1_000; await x.ask(); assert.equal(x.word("pyth")!.px, 60, "the old one");
  x.c.off = -3_600_000; w = { px: 61, at: T - 3_599_000 } as Word; await x.ask(); assert.equal(x.word("pyth")!.px, 61);
});
test("how far our clock may be behind is measured with the words themselves: one host with a wrong clock changes nothing, and before 20 s, or with one host, nobody knows", async () => {
  for (const off of [0, -900, -1_500, -3_000, 2_000]) for (const liar of [undefined, -30_000, 1_900]) {
    const x = told(["pools", "pyth", "coinbase", "kraken", "bitstamp"]); x.c.off = off; let i = 0; for (const [id, late] of [["pyth", 250], ["coinbase", 100], ["kraken", 640], ["bitstamp", 500]] as const) x.say.set(id, () => ({ px: 60, at: x.c.t - late - (i++ % 3) * 300 + (id === "coinbase" ? (liar ?? 0) : 0) }) as Word);
    x.say.set("pools", () => ({ px: 60, at: x.c.t + 50_000, block: 5 }) as Word); await x.run(18); assert.equal(x.p.slow(), undefined, "too early"); await x.run(12); const slow = x.p.slow()!; assert.ok(slow >= -off && slow <= Math.max(0, -off) + LATEST_MS, `${off}, ${liar}: ${slow}`);
    if (liar === undefined) { x.c.t += 11_000; assert.equal(x.p.slow(), undefined, "nobody has said anything for a while"); }
  }
  const one = told(["pools", "jupiter", "pyth"]); for (const id of ["pools", "jupiter", "pyth"] as const) one.say.set(id, () => ({ px: 60, at: one.c.t, block: 5 }) as Word); await one.run(40); assert.equal(one.p.slow(), undefined, "Pyth alone has a clock");
});
test("a clock that is behind: every written time counts as that much earlier, and by more than 3 s there is no price", () => {
  assert.equal(GAP, 3, "the pools' words are dated three slots before their block (ORDERS.md)");
  const h = heard({ pyth: [60, 100, 0], coinbase: [60, 100, 0], kraken: [60, 100, 0], pools: [60, 1_500], jupiter: [60, 1_200] }), at = (slow: number | undefined) => priceFor(h, marks, RULE, T, slow)?.at;
  assert.deepEqual([at(0), at(900), at(2_000), at(2_800)].map((x) => T - x!), [1_500, 1_500, 2_100, 2_900], "the blocks have a time of our own, what the others write is taken for so much older"); assert.equal(at(SLOWEST_MS + 1), undefined); assert.equal(at(undefined), undefined, "nobody knows how good it is");
  const early = h.map((v) => ({ ...v, at: T + 1_500, asked: T })); assert.ok(priceFor(early, marks, RULE, T, SLOWEST_MS)); assert.equal(priceFor(early, marks, RULE, T, SLOWEST_MS + 1), undefined, "also with words that are ahead of it"); assert.equal(priceFor(early, marks, RULE, T, 3_001), undefined, "3 s is the most");
});
test("the pools: their node stands still while the chain's clock is ahead of ours: the clock says new, the block does not", () => {
  const old = heard({ ...ALL, pools: [60, 0, 0], jupiter: [60.02, 1_000] }).map((v) => (v.id === "pools" ? { ...v, block: slotAt(T - 8_000) } : v)); const p = priceFor(old, marks, RULE, T, 0); assert.ok(!p || p.px > 60.0199, "made of Jupiter and Pyth"); const lone = old.filter((v) => v.id !== "jupiter"); assert.equal(priceFor(lone, marks, RULE, T, 0), undefined);
  // the first of the two verdicts has nothing of it either: with it there would be three that agree on the old price
  assert.equal(madeAfter({ ...old[0]!, block: undefined }, marks, T, 0), undefined, "without a block there is no telling");
});
test("the chain's clock runs seconds behind for everybody: the pools are as new as their block, and orders go on", () => {
  for (const behind of [3_100, 9_400, 60_000]) { const { jupiter: _j, ...rest } = ALL, h = heard(rest).map((v) => (v.id === "pools" ? { ...v, at: T - 1_500 - behind } : v)); assert.equal(priceFor(h, marks, RULE, T, 0)?.at, T - 1_500, `${behind}`); }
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
    [/follows another price/, but(f.pool.relayCfg, (b) => { other.copy(b, 72); })], [/follows another price/, but(f.pool.relayCfg, (b) => { b[5] = 1; })], [/another market/, but(f.pool.relayCfg, (b) => { other.copy(b, 232); })], [/another market/, but(f.pool.relayCfg, (b) => { b[264] = 8; })], [/follows another price/, but(f.pool.relayCfg, (b) => { b[6] = 2; })], [/follows another price/, but(f.pool.relayCfg, (b) => { other.copy(b, 104); })], [/another market/, but(f.pool.relayCfg, (b) => { other.copy(b, 8); })], [/none with priced orders/, but(f.pool.cfg, (b) => { b[7] = 7; })], [/pool belongs to another/, but(f.pool.cfg, () => {}, settings.program)]] as [RegExp, typeof f.at][]) assert.throws(() => checkMarket(settings, home, m, 1_000), re);
  assert.equal(checkMarket(settings, home, but(settings.feed, (b) => { b[37] = 1; }), 1_000).capUsd, 0n, "paused: nothing opens");
  // openings end with the last slot, and the last second, in which the robots' last post is young enough for the owner's own close; the rest is what the program itself calls no price (FeedRelay.pushState), and a relay that is halted
  const sec = Math.floor(NOW / 1_000); assert.deepEqual([good.lastSlot, good.lastSec, good.clock, good.row.landMs, LAND_MS], [1_060, sec + 52, sec, 4_600, 4_600]);
  for (const [what, m, slot = 1_000] of [["price 0", but(settings.feed, (b) => { b.writeBigUInt64LE(0n, 8); })], ["a slot of the future", f.at, 999], ["doubt", but(settings.feed, (b) => { b.writeBigUInt64LE(1_540_001n, 16); })], ["halted", but(f.pool.relayCfg, (b) => { b[7] = 1; })]] as [string, typeof f.at, number?][]) assert.equal(checkMarket(settings, home, m, slot).capUsd, 0n, what);
  { const lock = (end: bigint, mark = 0x31765f4b434f4c50n) => checkMarket(settings, home, but(f.pool.cfg, (b) => { b[6] = 0x80; /* (the program's own bit) */ b.writeBigUInt64LE(end, 200); b.writeBigUInt64LE(mark, 216); b.writeBigUInt64LE(0xd3a97c1e5b60f284n, 224); }), 1_000).lastSec; assert.deepEqual([lock(BigInt(sec + 20)), lock((1n << 64n) - 1n), lock(BigInt(sec + 20), 5n), lock(BigInt(sec + 900))], [sec + 12, sec + 52, sec + 52, sec + 52], "a pool that ends: no opening may land after it"); }
  assert.equal(checkMarket(settings, home, but(settings.feed, (b) => { b.writeBigUInt64LE(1_540_000n, 16); }), 1_000).capUsd, 1_000_000_000n, "doubt that still counts");
  assert.throws(() => checkMarket(settings, home, new Map(f.at).set(settings.set, null), 1_000), /the set (is not on|has another)/);
});

/** the fixture of the row above, with one account changed */
function changed() {
  const f = ordersFiles(), { home, settings } = startOrders(f.args), but = (k: string, w: (b: Buffer) => void) => { const a = f.at.get(k)!, d = Buffer.from(a.data); w(d); return new Map(f.at).set(k, { owner: a.owner, data: d }); };
  return { f, home, settings, but };
}
test("a lock mark counts only with the program's own bit in byte 6, as the program, the client and the servers read it", () => {
  const { f, home, settings, but } = changed(), sec = Math.floor(NOW / 1_000), lastSec = (bit: number) => checkMarket(settings, home, but(f.pool.cfg, (b) => { b[6] = bit; b.writeBigUInt64LE(BigInt(sec + 20), 200); b.writeBigUInt64LE(0x31765f4b434f4c50n, 216); b.writeBigUInt64LE(0xd3a97c1e5b60f284n, 224); }), 1_000).lastSec;
  assert.deepEqual([lastSec(0x80), lastSec(0), lastSec(0x7f)], [sec + 12, sec + 52, sec + 52]);
});
// a number that the program can not hold is not believed from a node: the set's band is 10 to 100 bps (PushFeed, the canon), and the servers would take up to 1,000 for a close
test("the set's band goes into the servers' line only as the program can hold it", () => {
  const { f, home, settings, but } = changed(), band = (bps: bigint) => checkMarket(settings, home, but(settings.set, (b) => { b.writeBigUInt64LE(bps, 40); }), 1_000).row.closeGapBps;
  assert.deepEqual([band(10n), band(50n), band(100n)], [10, 50, 100]); for (const bps of [0n, 9n, 101n, 1_000n, (1n << 64n) - 1n]) assert.throws(() => band(bps), /the set's band is none that the program can hold/, `${bps}`);
});

test("the node of the pools is of an operator of its own: else one company is two of the three voices that date a block", () => {
  for (const url of ["https://rpc.one.example/", "https://eu.two.example/"]) assert.throws(() => startOrders(ordersFiles({ home: (h) => { h.poolsNode = { url }; } }).args), /poolsNode is of the operator/, url);
  const local = (poolsNode: string) => ordersFiles({ settings: (s) => { s.cluster = "local"; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; }, home: (h) => { h.slotNodes = [{ url: "http://127.0.0.1:1/" }, { url: "http://127.0.0.1:2/" }]; h.poolsNode = { url: poolsNode }; } }).args;
  assert.throws(() => startOrders(local("http://127.0.0.1:2/")), /poolsNode is of the operator/); assert.ok(startOrders(local("http://127.0.0.1:3/")).home.node); assert.ok(startOrders(ordersFiles().args).home.node);
});
test("two slotNodes of one operator are refused: they are away, and wrong, together", () => {
  const f = ordersFiles({ settings: (s) => { s.cluster = "local"; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; }, home: (h) => { h.slotNodes = [{ url: "http://127.0.0.1:1/" }, { url: "http://127.0.0.1:1/x" }]; h.poolsNode = { url: "http://127.0.0.1:3/" }; } });
  assert.throws(() => startOrders(f.args), /home\.slotNodes: two nodes of one operator/);
  const one = (cluster: string, n: number) => () => startOrders(ordersFiles({ settings: (s) => { if (cluster === "local") { s.cluster = cluster; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; } }, home: (h) => { h.slotNodes = ["https://a.four.example/", "https://a.five.example/"].slice(0, n).map((url) => ({ url })); } }).args);
  assert.throws(one("mainnet-beta", 2), /slotNodes is for a pool on another chain/); assert.throws(one("local", 1), /slotNodes must be a list of 2/); assert.ok(one("local", 2)());
});

test("the process as it runs: its own price whatever the chain's feed says, with a source or a node away; none when the sources part; closing stays possible when the pool looks wrong", { timeout: 300_000 }, async () => {
  const px: Record<SourceId, number | undefined> = { pools: 60, jupiter: 60, pyth: 60, coinbase: 60, kraken: 60, bitstamp: 60 }, all = (p: number) => { for (const k of Object.keys(px) as SourceId[]) px[k] = p; }, slot = () => from.s + Math.floor((Date.now() - from.t) / pace), setPace = (ms: number) => { from = { t: Date.now(), s: slot() }; pace = ms; }, up = [true, true], /** this node shows a feed that does not fit */ odd = [false, false], /** this node names a lower limit for the market */ low = [false, false], /** how often each stand-in was asked */ calls: Record<string, number> = {}, count = (k: string) => { calls[k] = (calls[k] ?? 0) + 1; }, CLOCK = SYSVAR_CLOCK_PUBKEY.toBase58(), sec = () => BigInt(Math.floor(Date.now() / 1_000)); let pace = 215, from = { t: 0, s: 0 }, posted = true, agreed = true, shows = true, chainBehind = 2n, lateBy = 0; const alone = [0, 0];
  let f!: ReturnType<typeof ordersFiles>; const rpc = (i: number) => listen((b) => { const q = JSON.parse(b), ok = (result: unknown) => ({ jsonrpc: "2.0", id: q.id, result }); count(`node${i}:${q.method}`); if (!up[i] || (!shows && q.method === "getMultipleAccounts")) return undefined; f.at.get(CLOCK)!.data.writeBigInt64LE(sec() - chainBehind, 32); if (posted) f.at.get(f.s.feed)!.data.writeBigUInt64LE(BigInt(slot() - 10 - alone[i]!), 24); if (posted && agreed) f.at.get(f.s.feed)!.data.writeBigUInt64LE(sec() - chainBehind - 2n, 536); return q.method === "getSlot" ? ok(slot() - alone[i]!) : q.method === "getMultipleAccounts" ? ok({ context: { slot: slot() - alone[i]! }, value: q.params[0].map((k: string) => { const a = f.at.get(k); if (!a) return null; let d = a.data; /* a node that is far behind shows a relay that is still halted */ if (alone[i]! > 35 && k === f.pool.relayCfg) { d = Buffer.from(d); d[7] = 1; } if (low[i] && k === f.s.feed) { d = Buffer.from(d); d.writeBigUInt64LE(500_000_000n, 528); } if (odd[i] && k === f.s.feed) { d = Buffer.from(d); d[38] = 0; } return { owner: a.owner, data: [d.toString("base64"), "base64"] }; }) }) : undefined; });
  const nodes = [await rpc(0), await rpc(1)], mainnet = await listen((b) => { const q = JSON.parse(b), a = px.pools === undefined ? {} : poolAccounts(px.pools, Math.floor(Date.now() / 1_000)); return px.pools === undefined ? undefined : { jsonrpc: "2.0", id: q.id, result: { context: { slot: slot() - 2 }, value: q.params[0].map((k: string) => a[k] ?? null) } }; }), out: Record<string, Awaited<ReturnType<typeof listen>>> = {};
  for (const id of ["jupiter", "pyth", "coinbase", "kraken", "bitstamp"] as const) out[id] = await listen(() => (count(id), px[id] === undefined ? undefined : answer(id, px[id]!, Date.now() + lateBy - 200, slot() - 2)));
  f = ordersFiles({ settings: (s) => { s.cluster = "local"; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; }, home: (h) => { h.rpc = nodes.map((n) => ({ url: `${n.url}/` })); h.poolsNode = { url: `${mainnet.url}/` }; h.hosts = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.url])); h.port = 0; } });
  let log = "", p: ChildProcess | undefined; const ticks: { m: string; at: number; px: string; capUsd: string; chain?: number; until?: number; came: number }[] = [], until = async (what: string, g: () => boolean, ms = 15_000) => { for (const end = Date.now() + ms; !g(); await sleep(50)) assert.ok(Date.now() < end, `${what}\n${JSON.stringify(ticks.slice(-3))}\n${log.split("\n").slice(-12).join("\n")}`); };
  /** what an order that comes now is given */ const order = async (ms = 12_000) => { const from = Date.now(); let t: (typeof ticks)[number] | undefined; for (const end = from + ms; !t && Date.now() < end; await sleep(20)) t = ticks.find((x) => x.at > from); return t; };
  try {
    p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-sol-orders.ts", ...f.args], { env: { PATH: process.env.PATH ?? "" } }); for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => { log += d; }); await until("it starts", () => /START port=\d+/.test(log), 40_000);
    const url = `http://127.0.0.1:${/START port=(\d+)/.exec(log)![1]}`; void (async () => { const r = await fetch(`${url}/ticks`); let rest = ""; for await (const d of r.body!) { const l = (rest + Buffer.from(d).toString()).split("\n"); rest = l.pop()!; for (const x of l) if (x) ticks.push({ ...JSON.parse(x), came: Date.now() }); } })().catch(() => {});
    const row = JSON.parse(fs.readFileSync(path.join(f.homeDir, "markets.json"), "utf8")); assert.equal(row.length, 1); assert.deepEqual([row[0].pool.cfg, row[0].maxAgeMs], [f.pool.cfg, 4_000]);
    const before = { ...calls }; await sleep(8_000); assert.equal(ticks.length, 0, "for the first 20 s nobody knows how good our clock is");
    // none is asked more often than: a source once a second, Jupiter and Kraken every two; a node one slot a second and one read in two (the 2 is only that it is asked at all)
    for (const [k, most] of [["jupiter", 6], ["kraken", 6], ["pyth", 11], ["coinbase", 11], ["bitstamp", 11], ["node0:getSlot", 11], ["node0:getMultipleAccounts", 6]] as [string, number][]) { const n = (calls[k] ?? 0) - (before[k] ?? 0); assert.ok(n >= 2 && n <= most, `${k} was asked ${n} times in 8 s`); } await until("the clock is measured", () => ticks.length > 0, 20_000); assert.ok(Math.abs(ticks[0]!.chain! + 2_000) < 1_100, `the chain's clock is told: ${ticks[0]!.chain}`); assert.ok(ticks.every((t) => Math.abs(t.until! - (Math.floor(t.came / 215) + 50)) < 25), `the last slot for an opening is told: ${ticks[0]!.until}`); const first = await order(); assert.deepEqual([first?.m, first?.px, first?.capUsd], [f.pool.cfg, "60000000", "1000000000"], `the chain's feed says 77\n${log}`);
    for (const id of ["pyth", "jupiter", "pools", "kraken"] as SourceId[]) { const was = px[id]; px[id] = undefined; await sleep(300); const t = await order(); assert.equal(t?.px, "60000000", `${id} is away\n${log}`); px[id] = was; }
    up[0] = false; await sleep(6_000); assert.ok(await order(), "one node of two is away: the pools' node is the other that dates a block"); up[0] = true;
    // one node is 30 slots behind: its word on the slot, and the feed that it shows, change nothing
    alone[0] = 30; await sleep(3_000); { const t = await order(); assert.deepEqual([t?.px, t?.capUsd], ["60000000", "1000000000"], "one node is late"); } alone[0] = 0;
    // far behind: what it shows of the market is not counted (the newest slot that it is held against may be a second old, so 45 and not 30)
    alone[0] = 45; await sleep(3_000); { const t = await order(); assert.deepEqual([t?.px, t?.capUsd], ["60000000", "1000000000"], "what a node shows that is far behind does not count"); } alone[0] = 0;
    all(61); await sleep(2_500); assert.equal((await order())?.px, "61000000"); px.pools = 90; await sleep(1_500); assert.equal((await order())?.px, "61000000", "a pool that lies moves nothing"); px.pools = 61;
    px.jupiter = px.pyth = 75; await sleep(2_500); assert.equal(await order(4_000), undefined, "the oracles say one thing and the rest another"); { const r = await fetch(`${url}/ticks`), from = r.body!.getReader(); assert.equal(await Promise.race([from.read().then(() => "a line"), sleep(400).then(() => "nothing")]), "nothing", "who comes now is not told the old price"); await from.cancel(); } all(61); assert.ok(await order());
    // the pool's feed is paused, or shows another policy: prices go on, for closes, and nothing opens
    const a = f.at.get(f.s.feed)!; a.data[72]! ^= 1; await until("no openings", () => ticks.at(-1)?.capUsd === "0"); assert.equal((await order())?.px, "61000000"); a.data[72]! ^= 1; await until("openings again", () => ticks.at(-1)?.capUsd === "1000000000");
    // one node shows something that does not fit: nothing opens, whatever the other one says
    odd[1] = true; await until("one node shows what does not fit: no openings", () => ticks.at(-1)?.capUsd === "0"); assert.equal((await order())?.px, "61000000"); odd[1] = false; await until("openings when it fits again", () => ticks.at(-1)?.capUsd === "1000000000");
    // each node in turn names a lower limit: the lowest counts, whichever node says it (looked at at set times: the value is one that nothing else gives)
    const openNow = async () => ((await (await fetch(url)).json()) as any).capUsd as string;
    for (const i of [1, 0]) { low[i] = true; await until(`node ${i + 1} names the lowest limit`, () => ticks.at(-1)?.capUsd === "500000000"); for (let n = 0; n < 4; n++, await sleep(300)) assert.equal(await openNow(), "500000000", `node ${i + 1} names the lowest limit`); low[i] = false; await until("the whole limit again", () => ticks.at(-1)?.capUsd === "1000000000"); }
    // no node has shown the pool for 10 s: nothing opens, also while the last post is still young (slow slots keep it so for a minute)
    setPace(1_500); shows = false; for (const end = Date.now() + 16_000; ((await (await fetch(url)).json()) as any).capUsd !== "0"; await sleep(250)) assert.ok(Date.now() < end, `openings go on with nobody showing the pool\n${log.split("\n").slice(-6).join("\n")}`); setPace(215); shows = true; await until("openings when the pool is shown again", () => ticks.at(-1)?.capUsd === "1000000000", 30_000);
    // the robots stop, or no node shows the pool any more: nothing opens, prices go on for closes
    // (looked at at set times, not waited for: a `0` of one moment, for whatever reason, is not the limit. The last post is 10 slots old when they stop, so the limit of 60 is some 11 s off, and the chain's clock ends openings only after 45 s)
    posted = false; await sleep(4_000); for (const end = Date.now() + 3_000; (await openNow()) !== "1000000000"; await sleep(200)) assert.ok(Date.now() < end, "openings end before the last post is 60 slots old");
    await sleep(12_000); for (let i = 0; i < 4; i++, await sleep(300)) assert.equal(await openNow(), "0", "the robots have stopped: no openings"); assert.equal((await order())?.px, "61000000"); posted = true; await until("openings with the robots", () => ticks.at(-1)?.capUsd === "1000000000");
    // the robots post, but they have not agreed for a minute by the chain's clock; and the relay is halted: nothing opens
    agreed = false; f.at.get(f.s.feed)!.data.writeBigUInt64LE(sec() - 90n, 536); await until("not agreed for 90 s: no openings", () => ticks.at(-1)?.capUsd === "0"); agreed = true; await until("openings when they agree", () => ticks.at(-1)?.capUsd === "1000000000");
    f.at.get(f.pool.relayCfg)!.data[7] = 1; await until("halted: no openings", () => ticks.at(-1)?.capUsd === "0"); assert.equal((await order())?.px, "61000000"); f.at.get(f.pool.relayCfg)!.data[7] = 0; await until("openings after the halt", () => ticks.at(-1)?.capUsd === "1000000000");
    // everybody else's clock is 1.7 s ahead of ours: closing goes on, nothing opens. (A stand-in writes its word 0.2 s old, and one of whole seconds takes up to 1 s more off; they are asked in step. At 1.5 s what is left can be under the 1 s limit)
    lateBy = 1_700; await until("our clock is late: no openings", () => ticks.at(-1)?.capUsd === "0"); assert.equal((await order())?.px, "61000000"); assert.match(log, /kind=clock say="?this machine's clock may be/); lateBy = 0;
    shows = false; await until("nobody shows the pool: no openings", () => ticks.at(-1)?.capUsd === "0", 25_000); assert.equal((await order())?.px, "61000000"); shows = true;
    assert.ok(ticks.every((t) => t.came - t.at <= SAID_BY_MS + 200)); assert.ok(!/JUPKEY|PYTHKEY|RPCKEY/.test(log)); const h: any = await (await fetch(url)).json(); assert.equal(toUnits(h.order.px, -6), 61_000_000n); assert.match(log, /kind=order_price say="no price for orders for 10 s/);
  } finally { p?.kill("SIGKILL"); for (const s of [...nodes, mainnet, ...Object.values(out)]) s.close(); }
});
test("it does not start for a pool that is not this price's", { timeout: 60_000 }, async () => {
  let f!: ReturnType<typeof ordersFiles>; const node = await listen((b) => { const q = JSON.parse(b); return { jsonrpc: "2.0", id: q.id, result: { context: { slot: 5 }, value: q.params[0].map((k: string) => { const a = f.at.get(k); return a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null; }) } }; });
  f = ordersFiles({ settings: (s) => { s.cluster = "local"; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; }, home: (h) => { h.rpc = [{ url: `${node.url}/` }]; h.poolsNode = { url: "http://127.0.0.1:1/" }; h.port = 0; } }); f.at.get(f.s.feed)!.data[38] = 0;
  let p: ChildProcess | undefined;
  try { let log = ""; const c = (p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-sol-orders.ts", ...f.args], { env: { PATH: process.env.PATH ?? "" } })); c.stdout!.on("data", (d) => { log += d; }); let t: ReturnType<typeof setTimeout> | undefined; const code = await Promise.race([new Promise((r) => c.on("close", r)), // (all that it wrote is here then)
     new Promise((r) => { t = setTimeout(() => r("still running"), 40_000); })]); clearTimeout(t); assert.equal(code, 1, log); assert.match(log, /refusing to start: the feed's unit is 1e0/); assert.ok(!fs.existsSync(path.join(f.homeDir, "markets.json"))); } finally { p?.kill("SIGKILL"); node.close(); }
});
