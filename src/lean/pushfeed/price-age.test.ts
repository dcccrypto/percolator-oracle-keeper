/** Every price is as young as it says: Jupiter's last trade, a pool behind a node that hangs, a pool that was read a moment earlier, and a chain whose clock is not ours. The tests named "still" are controls: they pass on 6671d97 too, the others fail there. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Keypair, PublicKey, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import { loadPolicy, sourceId, type LoadedPolicy, type Policy, type PoolLeg } from "./policy.ts";
import { SourceHub } from "./sources/index.ts";
import { PoolReader, WHIRLPOOL_PROGRAM } from "./sources/pool.ts";
import { computeValue, isDue, type LastPost, type Obs, type ValueResult } from "./value.ts";
import { PushFeedPusher, type Hub } from "./pusher.ts";
import { PROG, SET, feedAccount, setAccount } from "./testkit.ts";

const T0 = 1_800_000_000, SOL = "So11111111111111111111111111111111111111112", USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", CLOCK = "SysvarC1ock11111111111111111111111111111111";
const WP = Buffer.from(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools.json"), "utf8")).orca_sol_usdc.data, "base64");
/** a Whirlpool of these mints at this price (both of 6 decimals) */
const pool = (base: string, quote: string, price: number): AccountInfo<Buffer> => {
  const d = Buffer.from(WP), q = BigInt(Math.round(Math.sqrt(price) * 2 ** 40)) << 24n;
  d.writeBigUInt64LE(q & (2n ** 64n - 1n), 65); d.writeBigUInt64LE(q >> 64n, 73); new PublicKey(base).toBuffer().copy(d, 101); new PublicKey(quote).toBuffer().copy(d, 181);
  return { data: d, owner: new PublicKey(WHIRLPOOL_PROGRAM), lamports: 1, executable: false };
};
interface World { /** price of each pool, in its quote */ pools: number[]; sol: number; /** Jupiter's last trade: its price in USD, and how many seconds before T0 (or after) it was made */ trade: { usd: number; at: number }; /** the slots stand still from this second on */ halt?: number; /** Jupiter's index stands still from this second on */ hung?: number; noBlock?: boolean; /** the pools' node is this many slots behind */ late?: number; /** and once in 50 s it names one that is this many ahead */ odd?: number; /** Jupiter does not answer from this second on */ dead?: number; /** Jupiter's index runs this many seconds behind the chain */ lag?: number }
/** `secs` ticks of one second over the real sources; what the feed shows after each: the price of the last post, how old, and why there was none now */
async function run(quote: "USDC" | "SOL", w: World, secs: number, change: (t: number, w: World) => void = () => {}) {
  const mint = Keypair.generate().publicKey.toBase58(), quoteMint = quote === "SOL" ? SOL : USDC, at = w.pools.map(() => Keypair.generate().publicKey.toBase58()), solPool = Keypair.generate().publicKey.toBase58();
  const leg = (p: string, baseMint: string, q: string): PoolLeg => ({ dex: "orca-whirlpool", pool: p, baseMint, quoteMint: q, baseDecimals: 6, quoteDecimals: 6 });
  const policy: Policy = loadPolicy({ market: "X", feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 200, minSources: 2, moveBps: 40, heartbeatSec: 8,
    sources: [...at.map((p) => ({ kind: "pool", twapSec: 20, maxAgeSec: 15, ...leg(p, mint, quoteMint), ...(quote === "SOL" ? { quote: leg(solPool, SOL, USDC) } : {}) })), { kind: "jupiter-v3", mint, maxAgeSec: 15 }] }).policy;
  let t = 0; const slotAt = (s: number) => 400_000_000 + Math.floor(s * 2.5), nowMs = () => (T0 + t) * 1000;
  const read = (keys: PublicKey[]) => keys.map((k) => { const s = k.toBase58(), i = at.indexOf(s); return i >= 0 ? pool(mint, quoteMint, w.pools[i]!) : s === solPool ? pool(SOL, USDC, w.sol) : null; });
  const conn = { getMultipleAccountsInfo: async (keys: PublicKey[]) => read(keys), getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => ({ context: { slot: slotAt(Math.min(t, w.halt ?? Infinity)) - (w.late ?? 0) + (t % 50 === 0 ? w.odd ?? 0 : 0) }, value: read(keys) }) };
  const fetchFn = (async () => ({ ok: t < (w.dead ?? Infinity), status: 200, json: async () => ({
    [mint]: { usdPrice: w.trade.usd, ...(w.noBlock ? {} : { blockId: slotAt(w.trade.at) }) }, [SOL]: { usdPrice: w.sol, ...(w.noBlock ? {} : { blockId: slotAt(Math.min(t, w.hung ?? Infinity) - (w.lag ?? 0)) }) } }) })) as unknown as typeof fetch;
  const hub = new SourceHub({ fetchFn, nowMs, timeoutMs: 1000, hermes: { url: "http://x" }, jupiter: { url: "http://x" }, coingecko: { url: "http://x", plan: "demo" }, allowFixed: false, pool: new PoolReader(conn, nowMs) });
  const shown: { t: number; price: number; age: number; now: ValueResult }[] = []; let last: (LastPost & { pubTime: bigint }) | undefined;
  for (t = 0; t <= secs; t++) {
    change(t, w); const { obs } = await hub.fetch([policy]), v = computeValue(policy, obs.get("X")!, T0 + t, { confCapBps: 50n, maxAgeSecs: 30n, ...(last ? { storedPubTime: last.pubTime } : {}) });
    if (v.ok && isDue(policy, v.price, last, T0 + t).due) last = { price: v.price, atSec: T0 + t, pubTime: v.pubTime };
    shown.push({ t, price: last ? Number(last.price) / 1e6 : 0, age: last ? T0 + t - last.atSec : -1, now: v });
  }
  return { shown, at: (s: number) => shown[s]!, /** longest time without a post, from second `a` on */ longest: (a: number) => Math.max(...shown.slice(a).map((x) => (x.age < 0 ? Infinity : x.age))) };
}
const quiet = (over: Partial<World> = {}): World => ({ pools: [1, 1], sol: 150, trade: { usd: 1, at: -36_000 }, ...over });

for (const [how, over] of [["it tells the slot of that trade", {}], ["its own index stands still, so every trade looks young", { hung: 0, trade: { usd: 1, at: 0 } }], ["it names no slot at all", { noBlock: true }]] as const)
  test(`two pools fall 30 % and Jupiter goes on telling the last trade (${how}): the pools' price is published within 100 s`, async () => {
    const r = await run("USDC", quiet(over), 260, (t, w) => { if (t === 60) w.pools = [0.7, 0.7]; });
    assert.equal(r.at(59).price, 1); assert.ok(Math.abs(r.at(160).price - 0.7) < 1e-4, `${r.at(160).price}, last post ${r.at(160).age} s ago`); assert.ok(r.longest(161) <= 9);
  });
test("a pusher that starts when two pools are already 30 % from a trade of ten hours ago: it knows from the slot how old that is, and publishes as soon as it has an average", async () => {
  const r = await run("USDC", quiet({ pools: [0.7, 0.7] }), 40); assert.ok(Math.abs(r.at(25).price - 0.7) < 1e-4, `${r.at(25).price}`);
});
test("one pool falls 4.5 % and Jupiter goes on telling the last trade: the price at the edge of that trade ends after 6 minutes, it does not stay for hours", async () => {
  const r = await run("USDC", quiet({ pools: [1] }), 460, (t, w) => { if (t === 60) w.pools = [0.955]; });
  assert.equal(r.at(59).price, 1); assert.ok(Math.abs(r.at(200).price - 0.985) < 1e-4, `${r.at(200).price}`);
  for (const s of [430, 460]) assert.equal(r.at(s).now.ok, false, `${s}`); assert.ok(r.at(460).age > 60);
});
test("still: a trade after the fall is the price at once, for one pool as for two", async () => {
  for (const pools of [[1], [1, 1]]) {
    const r = await run("USDC", quiet({ pools }), 120, (t, w) => { if (t === 60) { w.pools = pools.map(() => 0.9); w.trade = { usd: 0.9, at: 60 }; } });
    assert.ok(Math.abs(r.at(110).price - 0.9) < 1e-3, `${r.at(110).price}`);
  }
});
test("still: a quiet token whose last trade is ten hours old keeps its price while its pools stand still, also right after a restart", async () => {
  for (const pools of [[1], [1, 1], [1.01], [0.995, 0.995]]) { const r = await run("USDC", quiet({ pools }), 400); assert.ok(r.longest(12) <= 9, `${pools}: ${r.longest(12)} s without a post`); }
});
test("two pools that agree, 1 to 2 % from the last trade of a quiet token: they are the price", async () => { // there was none: half the distance was over the range that a post may have, and the distance not over the allowed spread
  for (const p of [0.982, 0.988, 1.012, 1.018]) { const r = await run("USDC", quiet({ pools: [p, p] }), 200); assert.ok(r.longest(110) <= 9 && Math.abs(r.at(200).price - p) < 1e-4, `${p}: ${r.at(200).price}, ${r.longest(110)} s without a post`); }
});
test("a quiet token against SOL: SOL goes up 10 % within 10 minutes, nobody trades the token: its price goes along, it does not end", async () => {
  for (const n of [1, 2]) {
    const r = await run("SOL", quiet({ pools: Array(n).fill(1 / 150) }), 700, (t, w) => { if (t >= 60 && t <= 660) w.sol = 150 * (1 + (0.1 * (t - 60)) / 600); });
    assert.ok(Math.abs(r.at(700).price - 1.1) < 0.002, `${n} pools: ${r.at(700).price}`); assert.ok(r.longest(20) <= 9, `${n} pools: ${r.longest(20)} s without a post`);
  }
});
test("the pools' node hangs, or the chain stands still: the same state again and again is not a new price", async () => {
  for (const pools of [[1], [1, 1]]) {
    const r = await run("USDC", quiet({ pools, trade: { usd: 1, at: 0 } }), 200, (t, w) => { w.trade.at = t; if (t === 60) w.halt = 60; });
    assert.ok(r.at(60).age <= 9); for (const s of [80, 140, 200]) assert.equal(r.at(s).now.ok, false, `${s}: ${pools.length} pools`);
    assert.ok(r.shown.slice(60).every((x) => !x.now.ok || BigInt(T0 + 60) >= x.now.pubTime - 1n), "no post says it is from after the halt");
  }
});

/** how far from the pool the posts made from second `a` to `b` were, at most */
const off = (r: Awaited<ReturnType<typeof run>>, pool: number, a = 61, b = Infinity) => Math.max(0, ...r.shown.filter((x) => x.age === 0 && x.t >= a && x.t <= b).map((x) => Math.abs(x.price / pool - 1)));
test("one pool stands still and the last trade was far from it (a round trip in one transaction, $11): the trade never makes the price; the pool is watched for 20 s, then its own price goes on", async () => {
  for (const usd of [1.41, 2, 1.08, 0.7, 0.5]) {
    const r = await run("USDC", quiet({ pools: [1] }), 460, (t, w) => { if (t === 60) w.trade = { usd, at: 60 }; });
    assert.ok(off(r, 1) < 1e-6, `${usd}: ${off(r, 1)} from the pool`); assert.equal(r.at(75).now.ok, false, `${usd}`); assert.ok(r.longest(61) <= 30 && r.longest(90) <= 9, `${usd}: ${r.longest(61)}, ${r.longest(130)} s without a post`);
  }
});
test("one pool stands still and the last trade was up to 5 % from it: the trade moves nothing, so the price does not move either, nor does it stop", async () => { // it stood 3.3 % off for 354 s, for $5
  for (const usd of [1.049, 1.02, 0.98, 0.952]) for (const every of [1_000, 45]) {
    const r = await run("USDC", quiet({ pools: [1] }), 460, (t, w) => { if (t >= 60 && (t - 60) % every === 0) w.trade = { usd, at: t }; });
    assert.ok(off(r, 1) < 1e-6 && r.longest(20) <= 9, `${usd}: ${off(r, 1)} from the pool, ${r.longest(20)} s without a post`);
  }
});
test("a token with one pool, as recorded on 26 Dec 2026 at 07:32Z: 15 AgenC go through another pair at 4.4 % less and Jupiter names that trade: the price stays at the pool", async () => { // 0.002056363 was posted, 2.8 % under a pool that stood at 0.002116445
  const r = await run("USDC", quiet({ pools: [2.108], trade: { usd: 2.1079, at: 0 } }), 300, (t, w) => { if (t === 40) w.pools = [2.116445]; if (t === 47) w.trade = { usd: 2.025973, at: 47 }; if (t === 127) w.trade = { usd: 2.111, at: 127 }; });
  assert.ok(off(r, 2.116445, 60) < 1e-3 && r.longest(20) <= 9, `${off(r, 2.116445, 60)} from the pool, ${r.longest(20)} s without a post`);
});
test("somebody goes on making tiny trades 10 % off, every 15 s, in a pool of his own, while the token's only pool moves as ever: its price goes on", async () => { // each of them stopped it for more than a minute
  let p = 1; const track: number[] = [], r = await run("USDC", quiet({ pools: [1] }), 900, (t, w) => { if (t >= 60 && t % 15 === 0) w.trade = { usd: p * 0.9, at: t }; if (t % 40 === 0) { p *= t % 80 ? 1.021 : 0.99; w.pools = [p]; } track[t] = p; });
  assert.ok(r.longest(61) <= 40 && r.longest(120) <= 9, `${r.longest(61)}, ${r.longest(120)} s without a post`); assert.ok(r.shown.slice(120).every((x) => x.age !== 0 || Math.abs(x.price / track[x.t]! - 1) < 0.022));
});
test("an honest large sale takes the only pool down 12 %, its mean price 6.4 % above that, then nobody trades: never a price between the two; none for 10 minutes at most, then the pool's own", async () => {
  const r = await run("USDC", quiet({ pools: [1] }), 720, (t, w) => { if (t === 60) { w.pools = [0.88]; w.trade = { usd: 0.9357, at: 60 }; } });
  assert.ok(off(r, 0.88, 82) < 1e-6, `${off(r, 0.88, 82)}`); assert.equal(r.at(300).now.ok, false); assert.ok(r.at(300).now.all.some((x) => /too far from the pool/.test(x.err ?? ""))); assert.ok(r.longest(61) <= 605 && Math.abs(r.at(680).price - 0.88) < 1e-6, `${r.longest(61)}`);
  const n = await run("USDC", quiet({ pools: [1] }), 400, (t, w) => { if (t === 60) { w.pools = [0.88]; w.trade = { usd: 0.9357, at: 60 }; } if (t === 300) w.trade = { usd: 0.8778, at: 300 }; });
  assert.ok(Math.abs(n.at(306).price - 0.88) < 1e-6, "the next trade ends the wait at once");
});
test("the only pool is 4.5 % or 30 % from the last trade, and nobody trades: 10 minutes after it came to stand it is the price, also when the pusher starts late", async () => {
  for (const to of [0.955, 0.7, 1.4]) { const r = await run("USDC", quiet({ pools: [1] }), 720, (t, w) => { if (t === 60) w.pools = [to]; }); assert.equal(r.at(640).now.ok, false, `${to}`); assert.ok(Math.abs(r.at(690).price - to) < 1e-6, `${to}: ${r.at(690).price}`); }
  const s = await run("USDC", quiet({ pools: [0.7] }), 640); assert.equal(s.at(500).now.ok, false); assert.ok(Math.abs(s.at(630).price - 0.7) < 1e-6);
  // it does not stand: up and down by 6 % every minute, and no trade told
  const u = await run("USDC", quiet({ pools: [1] }), 1_500, (t, w) => { if (t >= 60 && t % 60 === 0) w.pools = [t % 120 ? 0.75 : 0.7]; }); assert.equal(u.shown.slice(100).some((x) => x.now.ok), false);
});
test("Jupiter falls silent right after a trade far from the only pool: that trade does not hold the pool either", async () => {
  const r = await run("USDC", quiet({ pools: [1] }), 460, (t, w) => { if (t === 60) { w.trade = { usd: 1.41, at: 60 }; w.dead = 62; } }); assert.ok(off(r, 1) < 1e-6); assert.equal(r.at(300).now.ok, false);
  const k = await run("USDC", quiet({ pools: [1] }), 300, (t, w) => { if (t === 60) { w.trade = { usd: 1.049, at: 60 }; w.dead = 70; } }); assert.ok(off(k, 1) < 1e-6 && k.longest(20) <= 9, `${off(k, 1)}, ${k.longest(20)}`);
});
test("Jupiter's index runs, but 2 or 5 minutes behind the chain: the only pool falls 4 % and is the price after a minute, not when the index has caught up; the trades it tells are not young", async () => {
  for (const lag of [120, 300]) {
    const r = await run("USDC", quiet({ pools: [1], lag }), 300, (t, w) => { w.trade = { usd: 1, at: Math.floor(t / 5) * 5 - lag }; if (t === 60) w.pools = [0.96]; });
    assert.ok(r.longest(20) <= 9 && Math.abs(r.at(135).price - 0.96) < 1e-6, `${lag}: ${r.at(135).price}, ${r.longest(20)} s without a post`); assert.ok(Math.abs(r.at(100).price - 0.985) < 1e-4, "held for the first minute");
  }
});
test("the pools' node names once a slot 5,000 ahead while Jupiter's index stands still, or before Jupiter ever answered: no price stops for it", async () => { // 18 minutes
  for (const over of [{ hung: 0, trade: { usd: 1, at: 0 } }, { dead: 0 }]) for (const from of [0, 50]) {
    const r = await run("USDC", quiet({ ...over, odd: 0 }), 200, (t, w) => { w.odd = t === from ? 5_000 : 0; }); assert.ok(r.longest(from ? 30 : 60) <= 11, `${JSON.stringify(over)} from ${from}: ${r.longest(60)} s without a post`);
  }
});

const P = { unitExp: -6, maxSpreadBps: 200, minSources: 2, sources: [] } as unknown as Policy, NOW = T0;
const ob = (kind: string, price: number | undefined, age = 1): Obs => ({ kind, id: `${kind}${age}`, maxAgeSec: 15, ...(price === undefined ? { err: "gone" } : { price, time: NOW - age }) });
const val = (obs: Obs[], stored = NOW - 3) => computeValue(P, obs, NOW, { confCapBps: 50n, maxAgeSecs: 30n, storedPubTime: BigInt(stored) });
test("Jupiter's index stands still and says so of the chain: a node that then hangs too is still seen", async () => {
  const r = await run("USDC", quiet({ hung: 0, trade: { usd: 1, at: 0 } }), 160, (t, w) => { if (t === 60) w.halt = 60; }); assert.ok(r.at(59).now.ok);
  for (let s = 80; s <= 160; s++) assert.equal(r.at(s).now.ok, false, `second ${s}`);
});
test("the good node of the pools goes silent and one that is 40 s behind stands in: its state is not a price of now, however long it goes on; one that is 2 s behind is as good as ever", async () => {
  const r = await run("USDC", quiet(), 300, (t, w) => { if (t === 60) w.late = 100; }); assert.ok(r.at(59).now.ok);
  for (let s = 80; s <= 300; s++) assert.equal(r.at(s).now.ok, false, `second ${s}`);
  const k = await run("USDC", quiet(), 200, (t, w) => { if (t === 60) w.late = 5; }); assert.ok(k.longest(20) <= 11, `${k.longest(20)}`);
});
for (const odd of [20, 200, 5_000]) test(`now and then the pools' node names a slot ${odd} ahead: no price stops for it, also right after a start`, async () => {
  for (const from of [0, 60]) { const r = await run("USDC", quiet(), 200, (t, w) => { if (t === from) w.odd = odd; }); assert.ok(r.longest(from ? 20 : 40) <= 11, `from ${from}: ${r.longest(from ? 20 : 40)} s without a post`); }
});
test("two pools, one of them read before our last post: it still says that the other is right, so Jupiter does not pull the price (2.9 % in one step)", () => {
  for (const jup of [95.7, 98.2, 100, 101.8, 104.4]) { const v = val([ob("pool", 100), ob("pool", 100.02, 5), ob("jupiter-v3", jup)]); assert.ok(v.ok && Math.abs(Number(v.price) / 1e8 - 1) < 0.0001 && v.pubTime >= BigInt(NOW - 3), `Jupiter ${jup}: ${v.ok ? v.price : v.detail}`); }
  const apart = val([ob("pool", 100), ob("pool", 97, 5), ob("jupiter-v3", 100)]); assert.ok(!apart.ok && apart.reason === "spread");
});
test("two pools, one of them gone: the other is the price while Jupiter is within the policy's spread, and moves by 0.5 % at most; further away there is none", () => {
  for (const jup of [98.2, 100, 101.8]) { const v = val([ob("pool", 100), ob("pool", undefined), ob("jupiter-v3", jup)]); assert.ok(v.ok && Math.abs(Number(v.price) / 1e8 - 1) <= 0.005, `Jupiter ${jup}`); }
  for (const jup of [95.7, 104.4]) assert.equal(val([ob("pool", 100), ob("pool", undefined), ob("jupiter-v3", jup)]).ok, false, `Jupiter ${jup}`);
});

test("a user's token with one pool that counts and a Meteora DLMM pair, which never gives a price: it is a token of one pool, not of two with one gone", () => {
  const token = { ...P, token: { mint: "m" } } as unknown as Policy, dlmm = { ...ob("pool", undefined), id: "pool:meteora-dlmm:x:m/USDC:20" }, say = (p: Policy, obs: Obs[]) => computeValue(p, obs, NOW, { confCapBps: 50n, maxAgeSecs: 30n });
  for (const jup of [96, 98.2, 104]) { const obs = [ob("pool", 100), ob("jupiter-v3", jup)], one = say(token, obs), v = say(token, [...obs, dlmm]); assert.ok(one.ok && v.ok && v.price === one.price, `Jupiter ${jup}: ${v.ok ? v.price : v.detail}`); }
  assert.equal(say(token, [ob("pool", 100), ob("jupiter-v3", 94), dlmm]).ok, false, "5 % is the end for one pool as well");
  assert.equal(say(P, [ob("pool", 100), ob("jupiter-v3", 96), dlmm]).ok, false, "a policy from a file reads that pair, so there it is a pool that is gone");
});
test("the same token, its pool against SOL and the Meteora pair against USDC: the last trade goes along with SOL, the pair does not count", () => {
  const legs = [["orca-whirlpool", SOL], ["meteora-dlmm", USDC]].map(([dex, quoteMint]) => ({ kind: "pool", twapSec: 20, maxAgeSec: 15, dex, pool: dex, baseMint: "m", quoteMint })), p = { feed: "f", token: { mint: "m" }, sources: legs } as unknown as Policy;
  const hub = new SourceHub({ fetchFn: fetch, nowMs: () => T0 * 1000, timeoutMs: 1000, hermes: { url: "http://x" }, jupiter: { url: "http://x" }, coingecko: { url: "http://x", plan: "demo" }, allowFixed: false }) as unknown as { trueUntil(p: Policy, v: object, r: Map<string, object>): { price: number; time: number } };
  const v = { price: 1, time: T0, madeSec: T0 - 36_000, sol: 165, solThen: 150 }, r = hub.trueUntil(p, v, new Map<string, object>([[sourceId(p.sources[0]!), { price: 1.1, time: T0 - 1, liquidityUsd: 50_000 }], [sourceId(p.sources[1]!), new Error("liquidity floor")]]));
  assert.ok(Math.abs(r.price - 1.1) < 1e-9 && r.time === T0, JSON.stringify(r));
});
test("the chain's clock falls back by a second or two between two posts: the time of the last one stands, if the source is not older than that", () => {
  const f = (age: number, behindSec: number, stored: number) => computeValue(P, [ob("fixed", 100, age), ob("fixed", 100.1, age)], NOW, { confCapBps: 50n, maxAgeSecs: 30n, storedPubTime: BigInt(stored), behindSec });
  const a = f(1, 12, NOW - 12); assert.ok(a.ok && a.pubTime === BigInt(NOW - 12)); const b = f(1, 10, NOW - 12); assert.ok(b.ok && b.pubTime === BigInt(NOW - 11)); assert.equal(f(5, 0, NOW - 3).ok, false, "a source from before the last post");
});
/** a chain with a clock of its own that takes a post like the program does (PushFeed.lean: no time more than 10 s ahead of its clock, none older than 30 s, none before the last) */
async function chain(behind: (t: number) => number, secs = 90, noClock = false) {
  const kp = Keypair.generate(), policy: LoadedPolicy = loadPolicy({ market: "X", feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 200, minSources: 2, moveBps: 40, heartbeatSec: 1, sources: [{ kind: "fixed", price: 100, maxAgeSec: 15 }, { kind: "fixed", price: 100.1, maxAgeSec: 15 }] });
  const set = setAccount({ keys: [{ key: kp.publicKey }] }), feed = feedAccount({ policyHash: policy.hash }), logs: string[] = [], refused: string[] = []; let t = 0, taken = 0, slot = 1000, sent = 0;
  const unix = () => T0 + t - behind(t), clock = () => { const d = Buffer.alloc(40); d.writeBigUInt64LE(BigInt(slot), 0); d.writeBigInt64LE(BigInt(Math.floor(unix())), 32); return { data: d, owner: PROG, lamports: 1, executable: false }; };
  const conn = {
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => ({ context: { slot }, value: keys.map((k) => (k.equals(SET) ? set : k.toBase58() === CLOCK ? (noClock ? null : clock()) : feed)) }),
    getBalance: async () => 2e9, getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99 }), getSignatureStatuses: async (s: string[]) => ({ value: s.map(() => null) }),
    sendRawTransaction: async (raw: Buffer | Uint8Array) => {
      const d = Buffer.from(VersionedTransaction.deserialize(raw).message.compiledInstructions[0]!.data), pub = Number(d.readBigUInt64LE(56)), was = Number(feed.data.readBigUInt64LE(120 + 16)), now = Math.floor(unix());
      if (pub > now + 10) refused.push(`${t}: ${pub - now} s ahead`); else if (now - pub > 30) refused.push(`${t}: ${now - pub} s old`); else if (pub < was) refused.push(`${t}: goes back`);
      else { taken = t; slot++; d.copy(feed.data, 120, 40, 64); feed.data.writeBigUInt64LE(BigInt(slot), 144); feed.data.writeUInt32LE(1, 152); }
      return `sig${++sent}`.padEnd(88, "x");
    } } as never;
  const hub: Hub = { fetch: async () => ({ obs: new Map([["X", [100, 100.1].map((price, i) => ({ kind: "fixed", id: `f${i}`, maxAgeSec: 15, price, time: T0 + t - 1 - i }))]]), kinds: new Map() }) };
  const pusher = new PushFeedPusher({ conn, programId: PROG, set: SET, payer: kp, policies: [policy], hub, live: true, log: (l) => logs.push(l), now: () => (T0 + t) * 1000, sleep: async () => {} });
  await pusher.init(); let gap = 0; for (t = 0; t <= secs; t++) { slot += 2; await pusher.tick(); gap = Math.max(gap, t - taken); }
  return { gap, refused, logs, off: pusher.health.clockBehindSec };
}
test("the chain's clock is behind ours or ahead of it, stands off by more and more, or jumps: the program takes our posts all the same, and it is told", async () => {
  for (const [name, f] of [["12 s behind", () => 12], ["60 s behind", () => 60], ["35 s ahead", () => -35], ["falls back 1 s in 2", (t: number) => t / 2], ["behind by 40 s after a restart, then catches up", (t: number) => Math.max(0, 40 - t)]] as const) {
    const r = await chain(f); assert.ok(r.gap <= 6, `${name}: ${r.gap} s without a post that the program took; ${r.refused.length} refused, ${r.refused[0]}`); assert.ok(r.logs.some((l) => l.includes("clock_apart")), name);
  }
});
test("still: the two clocks agree, or jitter by a second or two: posts as ever, no alarm", async () => {
  for (const [name, f] of [["same", () => 0], ["jitter", (t: number) => (t % 3) - 1], ["2 s behind", () => 2]] as const) {
    const r = await chain(f); assert.ok(r.gap <= 6 && !r.refused.length, `${name}: ${r.gap} s, ${r.refused[0]}`); assert.ok(!r.logs.some((l) => l.includes("clock_")), name);
  }
});
test("the chain's clock does not show: posts as ever, and it is told", async () => {
  const r = await chain(() => 0, 90, true); assert.ok(r.gap <= 6 && !r.refused.length); assert.ok(r.logs.some((l) => l.includes("clock_unread")));
});
test("a pool that nobody read for over a minute did not stand still for all we know; an index 10 slots behind is not late, one 40 behind is", async () => {
  const hub = new SourceHub({ nowMs: () => 0 } as never) as unknown as { stood(id: string, x: { spot: number; time: number }, own: boolean): { since: number } };
  for (const [gap, since] of [[59, 0], [61, 61]] as const) { hub.stood(`p${gap}`, { spot: 1, time: 0 }, false); assert.equal(hub.stood(`p${gap}`, { spot: 1.001, time: gap }, false).since, since); }
  let t = 1_800_000_000_000; const slot = () => 1_000 + Math.floor((t - 1_800_000_000_000) / 216), r = new PoolReader({ getMultipleAccountsInfo: async () => [], getMultipleAccountsInfoAndContext: async (ks) => ({ context: { slot: slot() }, value: ks.map(() => null) }) }, () => t);
  for (let i = 0; i < 6; i++) { t += 10_000; await r.sample([{ dex: "orca-whirlpool", pool: "So11111111111111111111111111111111111111112", baseMint: "a", quoteMint: "b", baseDecimals: 6, quoteDecimals: 6 }]); }
  assert.equal(r.lagSec(slot() - 10, t), 0); assert.ok(Math.abs(r.lagSec(slot() - 40, t) - 8.6) < 1, `${r.lagSec(slot() - 40, t)}`);
});
