import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { WAY_MS, Nodes, CAP_MAINNET, CAP_OF_DEPTH, capShare, COLD_MS, dated, DAY_MS, EARLY_MS, HOT_MS, LATE_MS, Lowest, MAINNET, OPEN_MS, OrdersFeed, priceOf, Reads, Slots, STEADY_MS, WANT_MS, type FeedMarket, type Tick } from "./orders-feed.ts";
import { loadPolicy, type PoolLeg } from "./pushfeed/policy.ts";
import { DEXES, legKey, PoolReader, Unread } from "./pushfeed/sources/pool.ts";
import { expandUserPolicy, SOL_USD_LEG, USDC_MINT, type FeedEvent } from "./pushfeed/user-policy.ts";

const P = ["5wNu5QhdpRGrL37ffcd6TMMqZugQgxwafgz477rShtHy", "4AnR1SU1eF2YMadkdkXoQqdf5Hc368nforDGbCiDTVw7", "E616WShkSjxnyToCExYLhNWxyYraFqs1RTQz1gZ9ZDUk"];
const market = (id: string, u: -6 | -9 = -9, pools: FeedEvent["p"] = [["ps", P[0], "SOL"], ["rl", P[1], "USDC"]]): FeedMarket => ({ id, capUsd: 10_000_000_000n,
  policy: loadPolicy(expandUserPolicy({ pf: 1, op: "feed", f: "ExioxVbgsfCQcE1tFwboTd2eN2Ewysq279QnZnTPGkkd", m: "Ce2gx9KGXJ6C9Mp5b5x1sn9Mg87JwEbrQby4Zqo3pump", s: "NEET", d: 6, u, p: pools, t: "thin", g: [] }), "t").policy });
/** prices and quote reserves by pool */
class Fake {
  legs: string[][] = []; fail = new Set<string>(); /** the node did not answer for these */ unread = new Set<string>(); wait?: Promise<void>;
  constructor(public px: Record<string, number>, public side: Record<string, number>) {}
  spot(l: PoolLeg) { const price = this.px[l.pool]; return price === undefined ? undefined : { price, tMs: 0 }; }
  quoteReserve(l: PoolLeg) { return this.side[l.pool]; }
  async sample(ls: PoolLeg[]) { this.legs.push(ls.map((l) => l.pool)); await this.wait; return new Map(ls.map((l) => [legKey(l), this.unread.has(l.pool) ? new Unread() : this.fail.has(l.pool) ? new Error("x") : null])); }
}
const sol = SOL_USD_LEG.pool, base = () => new Fake({ [sol]: 200, [P[0]]: 0.00001, [P[1]]: 0.00202 }, { [P[0]]: 100, [P[1]]: 5_000 });
/** a slot begins every 250 ms and we hear it at once; the node answers with the state of `behind` slots ago */
const start = (r: Fake, ms: FeedMarket[], lanes = 2, rate = 1e6, share?: number) => {
  let t = 1_000_000; const slots = new Slots(), out: Tick[] = [], S = () => Math.floor(t / 250), node = { behind: 1 }, hear = () => slots.hear(S(), S() * 250); hear();
  const lane = () => { let s: number | undefined; return { reader: { ...r, spot: r.spot.bind(r), quoteReserve: r.quoteReserve.bind(r), sample: async (l: PoolLeg[]) => { s = S() - node.behind; return r.sample(l); } } as never, reset: () => { s = undefined; }, slot: () => s }; };
  const f = new OrdersFeed({ lanes: Array.from({ length: lanes }, lane), slots, reads: new Reads(rate, 8), now: () => t, send: (x) => out.push(x), log: () => {}, capShare: share }); f.set(ms); return { f, out, node, slots, tick: (d: number) => { for (const end = t + d; t < end; ) { t = Math.min(end, (S() + 1) * 250); hear(); } }, get t() { return t; } };
};

test("price: the money in the pools weighs them, in the feed's unit", () => {
  // 100 SOL at $200 = $20,000 at 0.002; $5,000 at 0.00202
  const p = priceOf(market("a"), base() as never, () => true)!; assert.equal(p.px, BigInt(Math.round(((0.002 * 20_000 + 0.00202 * 5_000) / 25_000) * 1e9))); assert.equal(Math.round(p.depthUsd), 50_000);
  assert.equal(priceOf(market("a"), base() as never, (l) => l.pool !== P[0])!.px, 2_020_000n);
  assert.equal(priceOf(market("a"), base() as never, (l) => l.pool !== sol)!.px, 2_020_000n, "no SOL price: only the USDC pool counts");
  assert.equal(priceOf(market("a"), base() as never, () => false), undefined);
});
test("the limit: a tenth of the least depth, never over the feed's", async () => {
  const r = base(), s = start(r, [market("a")]); await s.f.round(); assert.equal(s.out[0]!.capUsd, "5000000000");
  r.side[P[0]] = 100_000; s.tick(COLD_MS); await s.f.round(); assert.equal(s.out[1]!.capUsd, "5000000000", "more money in the pool for a moment");
  r.side[P[0]] = 25; s.tick(COLD_MS); await s.f.round(); assert.equal(s.out[2]!.capUsd, "2000000000"); r.side[P[0]] = 1_000_000; s.tick(DAY_MS + 3_600_000); await s.f.round(); assert.equal(s.out[3]!.capUsd, "10000000000", "a day later, up to the feed's own");
});
test("pools that do not agree give no price, and one with hardly any money does not count (aw2-prices-1225-06)", () => {
  const r = base(), at = (px: number) => { r.px[P[1]] = px; return priceOf(market("a"), r as never, () => true); }; assert.ok(at(0.00204), "2 % of the middle"); assert.equal(at(0.00205), undefined); assert.equal(at(0.0014), undefined, "30 % under the other one"); assert.ok(at(0.00197)); assert.equal(at(0.00195), undefined);
  r.side[P[1]] = 4_999; const p = at(0.0014)!; assert.equal(p.px, 2_000_000n); assert.equal(Math.round(p.depthUsd), 40_000); r.side[P[0]] = 24; assert.equal(at(0.0014), undefined, "none with enough money");
});
test("the limit after a read that failed, and after money that was away for one slot (aw2-prices-1225-07)", async () => {
  const cap = (s: ReturnType<typeof start>) => Number(s.out.at(-1)!.capUsd) / 1e6, r = base(), s = start(r, [market("a")]), next = async () => { s.tick(COLD_MS); await s.f.round(); return cap(s); }; await s.f.round(); assert.equal(cap(s), 5_000);
  r.unread.add(P[0]); r.px[P[1]] = 0.0015; const k = s.out.length; await next(); assert.equal(s.out.length, k, "no price from the small one alone, which was pushed just then"); r.px[P[1]] = 0.00202; r.unread.clear(); assert.equal(await next(), 5_000); r.unread.add(sol); await next(); r.unread.clear(); assert.equal(await next(), 5_000, "nor the price of SOL");
  r.side[P[0]] = 30; assert.equal(await next(), 2_200, "money that goes counts at once"); r.side[P[0]] = 100; assert.equal(await next(), 5_000, "back after a moment");
  r.side[P[0]] = 30; for (let i = 0; i < 14; i++) await next(); r.side[P[0]] = 1_000; assert.equal(await next(), 2_200, "away for a minute: that counts for a day"); 
  // a pool that is gone is not a read that failed
  r.side[P[0]] = 100; const q = base(), z = start(q, [market("a")]); await z.f.round(); q.fail.add(P[0]); for (let i = 0; i < 14; i++) { z.tick(COLD_MS); await z.f.round(); } q.fail.clear(); z.tick(COLD_MS); await z.f.round(); assert.equal(cap(z), 1_000);
});
test("a node that does not answer for a pool for a minute lowers no limit for the day; money that is away for three readings of the last twelve does, for two it does not", async () => {
  const cap = (s: ReturnType<typeof start>) => Number(s.out.at(-1)!.capUsd) / 1e6, away = async (n: number, how: (r: Fake, on: boolean) => void) => { const r = base(), s = start(r, [market("a")]), next = async () => { s.tick(COLD_MS); await s.f.round(); return cap(s); }; for (let i = 0; i < 12; i++) await next(); assert.equal(cap(s), 5_000); how(r, true); let least = Infinity; for (let i = 0; i < n; i++) least = Math.min(least, await next()); how(r, false); return [least, await next()]; };
  assert.deepEqual(await away(14, (r, on) => { if (on) r.unread.add(P[1]); else r.unread.clear(); }), [4_000, 5_000], "not read: less room while it lasts, no longer");
  const gone = (r: Fake, on: boolean) => { r.side[P[0]] = on ? 30 : 100; }; assert.deepEqual(await away(2, gone), [2_200, 5_000]); assert.deepEqual(await away(3, gone), [2_200, 2_200]);
});
test("which slot runs: the earliest news counts, late and jumpy news does not", () => {
  const x = new Slots(); assert.equal(x.start(5, 1), undefined);
  for (let i = 0; i < 60; i++) x.hear(100 + i, 10_000 + i * 250 + [180, 40, 300, 90][i % 4]!); // slot 100 + i began at 10,000 + 250 i
  const t = 10_000 + 59 * 250 + 100; assert.ok(Math.abs(x.ms - 250) < 5, `${x.ms}`); assert.ok(Math.abs(x.start(159, t)! - (10_000 + 59 * 250 + 40)) < 60, `${x.start(159, t)}`); assert.equal(x.at(t, t), 159); assert.equal(x.at(t + 250, t + 250), 160, "a slot of which we heard nothing yet");
  x.hear(161, t + 260); assert.equal(x.at(t + 270, t + 270), 161, "somebody saw a newer one"); assert.equal(x.start(161, t + 261 + LATE_MS), undefined, "nothing heard for long");
});
test("an order gets a slot that ended well after it arrived, however far the node is behind", async () => {
  for (const behind of [1, 2, 4]) for (const off of [10, 100, 125, 135, 240]) {
    const r = base(), s = start(r, [market("a")]); s.node.behind = behind; s.tick(10_000); await s.f.round(); s.tick(off); const arrived = s.t, k0 = r.legs.length; s.f.order("a"); let n = 0, got: Tick | undefined;
    while (!got && n++ < 200) { await s.f.round(); got = s.out.find((x) => x.at > arrived); if (!got) s.tick(20); }
    const slot = Math.round((got!.at + EARLY_MS) / 250) - 1, end = (slot + 1) * 250, need = Math.floor((arrived + EARLY_MS) / 250); assert.ok(end > arrived + EARLY_MS - 1, `${end - arrived}`); assert.ok(slot >= need && slot <= need + 1, `slot ${slot}, the first that will do is ${need}`);
    assert.ok(s.t - arrived <= (behind + 1) * 250 + EARLY_MS + 170, `${s.t - arrived} ms`); assert.ok(r.legs.length - k0 <= behind + 3, `${r.legs.length - k0} reads`);
    const k = r.legs.length; s.tick(200); await s.f.round(); assert.equal(r.legs.length, k, "done: it is not read again");
  }
});
test("a stream of orders for one market: the first one does not wait for the last one's slot", async () => {
  const r = base(), s = start(r, [market("a")]); s.tick(10_000); const first = s.t; let got: Tick | undefined; for (let i = 0; i < 100 && !got; i++) { s.f.order("a"); await s.f.round(); got = s.out.find((x) => x.at > first); s.tick(20); } assert.ok(got && s.t - first <= 900, `${s.t - first} ms`);
});
test("reads stay under the node's limit, and waiting orders go first", async () => {
  const r = base(), s = start(r, [market("a"), market("b", -9, [["ps", P[0], "SOL"]])], 2, 3.8); s.f.hot("b"); s.tick(1_000); const k = r.legs.length, t = s.t; for (let i = 0; i < 2_000; i++) { if (i % 10 === 0) s.f.order("a"); await s.f.round(); s.tick(20); }
  const n = r.legs.length - k, sec = (s.t - t) / 1_000; assert.ok(n <= 3.8 * sec + 8, `${n} in ${sec} s`); assert.ok(n >= 3 * sec);
});
test("without an order: every second while it is open, else every 5 s; a failed pool gives no price", async () => {
  const r = base(), s = start(r, [market("a"), market("b")]); await s.f.round(); assert.equal(s.out.length, 2); s.f.hot("b"); s.tick(OPEN_MS); await s.f.round(); assert.deepEqual(s.out.slice(2).map((x) => x.m), ["b"]);
  s.tick(COLD_MS); await s.f.round(); assert.equal(s.out.length, 5); r.fail = new Set([P[0], P[1]]); s.tick(COLD_MS); await s.f.round(); assert.equal(s.out.length, 5); s.tick(HOT_MS); assert.equal(s.f.hotCount, 0); s.f.order("nobody"); assert.equal(s.f.hotCount, 0);
  r.fail.clear(); s.node.behind = 25; await s.f.round(); assert.equal(s.out.length, 5, "a node far behind is not used");
});
test("a slow answer does not replace a newer price, and an order without a price stops being read", async () => {
  const r = base(), s = start(r, [market("a")]); s.f.order("a"); let go!: () => void; r.wait = new Promise((ok) => { go = ok; }); s.tick(600); const slow = s.f.round(); assert.equal(r.legs.length, 1, "the slow round has asked"); r.wait = undefined; s.f.order("a"); s.tick(600); await s.f.round(); const n = s.out.length, at = s.out.at(-1)!.at; assert.equal(n, 1, "the newer one is out"); go(); await slow; assert.equal(s.out.length, n); assert.equal(s.out.at(-1)!.at, at);
  r.fail.add(P[0]); r.fail.add(P[1]); s.f.order("a"); s.tick(WANT_MS + 1); await s.f.round(); const k = r.legs.length; s.tick(90); await s.f.round(); assert.equal(r.legs.length, k);
});
test("more waiting markets than one call can carry: they take turns", () => {
  const ms = Array.from({ length: 40 }, (_, i) => market(`m${i}`, -9, [["ps", P[0], "SOL"]])), s = start(base(), ms); s.tick(10_000); const t0 = s.t; ms.forEach((m) => s.f.order(m.id)); const seen = new Map<string, number>();
  for (let i = 0; i < 40; i++) for (const m of s.f.pick(t0 + 1_000 + i)) seen.set(m.id, (seen.get(m.id) ?? 0) + 1); assert.equal(seen.size, 40); assert.ok(Math.min(...seen.values()) >= 30);
});
test("which markets go into a call: the ones with an order first, one in three to those that were not read for long, and without orders some calls are kept back", async () => {
  const px: Record<string, number> = { [sol]: 200 }, side: Record<string, number> = {}, ms = Array.from({ length: 60 }, (_, i) => { const p = Keypair.generate().publicKey.toBase58(); px[p] = 0.00001; side[p] = 100; return market(`m${i}`, -9, [["ps", p, "SOL"]]); }), s = start(new Fake(px, side), ms), W = ["m57", "m58", "m59"];
  s.tick(10_000); for (let i = 0; i < 3; i++) await s.f.round(); assert.equal(s.f.last.size, 60); s.tick(7_500); W.forEach((m) => s.f.order(m)); s.tick(600); const pick = () => s.f.pick(s.t).map((m) => (W.includes(m.id) ? "o" : "-")).join("");
  const some = pick(); assert.match(some, /^oo-o-+$/, "two with an order, one without"); assert.ok(some.length > 25, "and the call is filled"); s.tick(1_000); W.forEach((m) => s.f.order(m)); assert.match(pick(), /^o--o--o-+$/, "soon there would be orders refused there: two without");
  s.f.pick = () => ms.slice(57, 59); await s.f.round(); delete (s.f as { pick?: unknown }).pick; s.tick(500); W.forEach((m) => s.f.order(m)); s.tick(600); for (let i = 0; i < 4; i++) assert.equal(s.f.pick(s.t)[0]!.id, "m59", "the one that was read longest ago goes first");
  const r = base(), z = start(r, [market("a"), market("b")], 2, 1e-9); for (let i = 0; i < 20; i++) { z.tick(COLD_MS); await z.f.round(); } assert.equal(r.legs.length, 6, "two of eight are left"); z.f.order("a"); z.tick(600); await z.f.round(); assert.equal(r.legs.length, 7, "for an order"); assert.ok(z.out.at(-1)!.at > z.t - 600);
});
test("a pool that was not read, or whose SOL was not: no price from the others if it holds more than they do", async () => {
  for (const [side, prices] of [[15_000, 1], [21_000, 0]] as const) for (const what of ["pool", "SOL"]) { // $20,000 a side in the pool that is read
    const pools: FeedEvent["p"] = what === "pool" ? [["ps", P[0], "USDC"], ["rl", P[1], "USDC"]] : [["ps", P[0], "USDC"], ["rl", P[1], "SOL"]], r = new Fake({ [sol]: 200, [P[0]]: 0.002, [P[1]]: what === "pool" ? 0.002 : 0.00001 }, { [P[0]]: 20_000, [P[1]]: what === "pool" ? side : side / 200 }), s = start(r, [market("a", -9, pools)]);
    await s.f.round(); assert.equal(s.out.length, 1); r.unread.add(what === "pool" ? P[1] : sol); s.tick(COLD_MS); await s.f.round(); assert.equal(s.out.length, 1 + prices, `${what} ${side}`);
    if (!prices) { r.unread.clear(); s.tick(1_000); await s.f.round(); assert.equal(s.out.length, 2, "and it is read again after a second"); }
  }
});
test("no price is from later than now, though the node answers with a slot that by our count still runs", async () => {
  const r = base(), s = start(r, [market("a")]); s.tick(10_000); s.node.behind = 0; s.tick(60); await s.f.round(); assert.equal(s.out.at(-1)!.at, s.t - EARLY_MS);
});
test("a call of a round that already asked once may be made on credit, any other not", async () => {
  const n = new Nodes([0], () => 1_000, () => {}, 20, { rate: 1e-9, burst: 2 }), ask = (more?: boolean) => n.ask(async () => 1, undefined, more); assert.equal(await ask(), 1); await assert.rejects(ask(), /no call left/); assert.equal(await ask(true), 1); await assert.rejects(ask(true), /no call left/);
});
test("markets whose pools never answer take turns, so that one that could be read is", () => {
  const ms = Array.from({ length: 60 }, (_, i) => market(`m${i}`, -9, [["ps", Keypair.generate().publicKey.toBase58(), "SOL"]])), s = start(base(), ms); s.tick(10_000); ms.forEach((m) => s.f.order(m.id)); s.tick(600); const seen = new Set<string>(); for (let i = 0; i < 60; i++) for (const m of s.f.pick(s.t)) seen.add(m.id); assert.equal(seen.size, 60);
});
test("one of two nodes says that the chain stood still: its slots count as older until the other one says so too, or for ten minutes", () => {
  const say = (x: Slots, who: string, from: number, to: number, late: number) => { for (let s = from; s < to; s++) x.hear(s, 1_000_000 + s * 216 + late, who); }, off = (x: Slots, s: number, late: number) => x.start(s, 1_000_000 + s * 216 + late)! - (1_000_000 + s * 216);
  const two = () => { const x = new Slots(2); say(x, "1 ws", 0, 100, 30); say(x, "1 ws", 110, 140, 2_030); assert.ok(off(x, 139, 2_030) < 0, `${off(x, 139, 2_030)}`); return x; };
  const a = two(); for (let s = 140; s < 160; s++) { a.hear(s, 1_000_000 + s * 216 + 60, "2 ws"); } assert.ok(Math.abs(off(a, 159, 60) - 60) < 30, `the second one shows where the chain is: ${off(a, 159, 60)}`);
  const b = two(); for (let s = 140; s < 160; s++) for (const who of ["1 ws", "2 ws"]) b.hear(s, 1_000_000 + s * 216 + 2_030, who); assert.ok(Math.abs(off(b, 159, 2_030) - 2_030) < 30, `both say it: the chain did stand still ${off(b, 159, 2_030)}`);
  const c = two(); say(c, "1 ws", 140, 140 + 2_700, 2_030); assert.ok(off(c, 2_839, 2_030) < 0); say(c, "1 ws", 2_840, 2_960, 2_030); assert.ok(off(c, 2_959, 2_030) > 1_500, "the other one does not come back");
  const one = new Slots(1); say(one, "1 ws", 0, 100, 30); say(one, "1 ws", 110, 140, 2_030); assert.ok(off(one, 139, 2_030) > 1_900, "with one node there is nobody to ask");
});
test("a message that a node dated itself counts from then, unless its clock can not be right", () => { assert.equal(dated(9_900, 10_000), 9_900); assert.equal(dated(undefined, 10_000), 10_000); assert.equal(dated(10_001, 10_000), 10_000); assert.equal(dated(7_999, 10_000), 10_000); assert.equal(dated(8_100, 10_000), 10_000 - WAY_MS, "nothing is on its way for so long"); });
test("the room follows the least depth of the last day", () => {
  const l = new Lowest(), h = 3_600_000; assert.equal(l.add(50_000, 10 * h), 50_000); assert.equal(l.add(20_000, 11 * h), 20_000); assert.equal(l.add(900_000, 11 * h + 5), 20_000, "money put in for a moment makes no room");
  assert.equal(l.add(900_000, 34 * h), 20_000); assert.equal(l.add(900_000, 35 * h), 900_000, "a day later the low hour is gone");
});

test("the limit by depth: a tenth where the money is not real; on mainnet the table of economics-1225, and nobody can set more", () => {
  assert.equal(capShare(undefined, "devnet"), CAP_OF_DEPTH); assert.equal(capShare(undefined, MAINNET), CAP_MAINNET); assert.equal(capShare("0.0002", MAINNET), 0.0002); assert.equal(capShare("0.02", "devnet"), 0.02);
  for (const [v, g] of [["0.1", MAINNET], ["0.00036", MAINNET], ["0", MAINNET], ["-1", "devnet"], ["x", "devnet"], ["0.11", "devnet"], ["NaN", MAINNET], ["Infinity", MAINNET]] as const) assert.throws(() => capShare(v, g), /OF_CAP_SHARE/, `${v} ${g}`);
  // the table, creator's column, dollars a side
  for (const [depth, side] of [[25_000, 9], [50_000, 18], [100_000, 35], [250_000, 88], [500_000, 180], [1_000_000, 350], [3_000_000, 1_050]] as const) assert.ok(Math.abs(depth * CAP_MAINNET - side) <= side * 0.03 + 0.5, `${depth}`);
});
test("the mainnet limit reaches the price server, and the least depth outlives a restart", async () => {
  const r = base(), s = start(r, [market("a")], 2, 1e6, CAP_MAINNET); await s.f.round(); assert.equal(s.out[0]!.capUsd, "17500000", "$50,000 in the pools: $17.50 a side");
  r.side[P[0]] = 100_000; const n = start(r, [], 2, 1e6, CAP_MAINNET); n.f.remember(s.f.depths); n.f.set([market("a")]); await n.f.round(); assert.equal(n.out[0]!.capUsd, "17500000", "money that came in while it was down makes no room");
  const fresh = start(r, [market("a")], 2, 1e6, CAP_MAINNET); await fresh.f.round(); assert.ok(BigInt(fresh.out[0]!.capUsd) > 1_000_000_000n);
  n.f.remember(JSON.stringify({ a: [{ t: 1, v: "x" }], b: [], c: 5 })); assert.deepEqual(Object.keys(JSON.parse(n.f.depths)), ["a"]); assert.throws(() => n.f.remember("{"));
});

/** slots of `ms` that we hear `delay` later, from slot 1000 at time 1,000,000; the chain stands still for `halt` ms after slot 1200 */
const stopped = (ms: number, halt: number, secs = 90, late = (i: number) => [180, 40, 90, 60][i % 4]!) => {
  const x = new Slots(), begins = (s: number) => 1_000_000 + (s - 1000) * ms + (s > 1200 ? halt : 0); let quiet = 0, ahead = 0, lagS = 0;
  for (let i = 0, s = 1000; begins(s) < begins(1201) + secs * 1_000; i++, s++) {
    const t = begins(s) + late(i); x.hear(s, t); if (s <= 1200) continue; const b = x.start(s, t); // what a price of the slot before gets as its time: this less EARLY_MS
    if (b === undefined || t - b > LATE_MS) quiet = t - begins(1201); else { ahead = Math.max(ahead, b - EARLY_MS - begins(s)); if (t - begins(1201) > STEADY_MS + 2_000) lagS = Math.max(lagS, begins(s) - b); }
  }
  return { quiet, ahead, lagS, ms: x.ms };
};
test("a hole in the news just after the start says nothing about how long a slot is", () => {
  const x = new Slots(); x.hear(1_000, 1_000_000); for (let i = 7; i < 60; i++) { x.hear(1_000 + i, 1_000_030 + i * 216); assert.ok(Math.abs(x.ms - 216) < 3, `${i}: ${x.ms}`); assert.ok(x.start(1_000 + i + 3, 1_000_030 + i * 216)! <= 1_000_035 + (i + 3) * 216, `${i}`); }
});
test("the chain stands still for seconds or for hours: orders have a price again after 5 s at most, no price says that it is from later than it is, and the length of a slot is right", () => {
  for (const ms of [250, 400, 600]) for (const halt of [6_000, 600_000, 18_000_000]) {
    const r = stopped(ms, halt), what = `${ms} ms, ${halt / 1000} s: ${JSON.stringify(r)}`; assert.ok(r.quiet <= STEADY_MS + 2_000, what); assert.ok(r.ahead <= 0, what); assert.ok(r.lagS <= 100, what); assert.ok(Math.abs(r.ms - ms) < 25, what);
  }
  for (const halt of [1_500, 3_000, 4_500]) { const r = stopped(400, halt); assert.ok(r.quiet === 0 && r.ahead <= 0 && r.lagS <= 100, `a short one, ${halt}: ${JSON.stringify(r)}`); }
});
test("a node that hung and catches up, news that comes in one burst, a connection that was gone: the slots before still count, so no old state gets a new time", () => {
  const begins = (s: number) => 1_000_000 + s * 400, run = (at: (s: number) => number) => { const x = new Slots(); let ahead = -Infinity; const l = Array.from({ length: 400 }, (_, s) => ({ s, t: at(s) })).filter((y) => y.t !== Infinity).sort((p, q) => p.t - q.t || p.s - q.s); for (const { s, t } of l) { x.hear(s, t); const b = x.start(s, t); if (b !== undefined) ahead = Math.max(ahead, b - EARLY_MS - begins(s)); } return ahead; };
  const back = begins(150) + 8_000; assert.ok(run((s) => (s <= 150 ? begins(s) + 50 : Math.max(begins(s) + 50, back + (s - 150) * 200))) <= 0, "twice as fast until it is there");
  assert.ok(run((s) => (s <= 150 ? begins(s) + 50 : Math.max(begins(s) + 50, back + (s - 150) * 40))) <= 0, "ten times"); assert.ok(run((s) => (s <= 150 ? begins(s) + 50 : Math.max(begins(s) + 50, back))) <= 0, "in one burst"); assert.ok(run((s) => (s > 150 && s < 250 ? Infinity : begins(s) + 50)) <= 0, "gone for 40 s");
});
test("the feed after a halt of an hour: an order is served within 5 s of the first slot, as before it", async () => {
  const r = base(), slots = new Slots(), out: Tick[] = [], begins = (s: number) => 1_000_000 + s * 400 + (s > 100 ? 3_600_000 : 0); let t = 1_000_000, S = 0, read: number | undefined;
  const lane = { reader: { ...r, spot: r.spot.bind(r), quoteReserve: r.quoteReserve.bind(r), sample: async (l: PoolLeg[]) => { read = S - 1; return r.sample(l); } } as never, reset: () => { read = undefined; }, slot: () => read };
  const f = new OrdersFeed({ lanes: [lane], slots, reads: new Reads(1e6, 8), now: () => t, send: (x) => out.push(x), log: () => {} }); f.set([market("a")]); let first = 0, wrong = 0;
  for (; S < 200; S++) for (t = begins(S); t < begins(S + 1) && (S !== 100 || t < begins(100) + 2_000); t += 50) { slots.hear(S, begins(S) + 50); f.order("a"); const n = out.length; await f.round(); if (out.length > n) { if (S > 100) first ||= t; if (out.at(-1)!.at > begins(read! + 1)) wrong++; } }
  assert.ok(first && first - begins(101) <= 5_000, `${first - begins(101)} ms`); assert.equal(wrong, 0);
});

test("money that is in the pools only now and then makes no room, and the small pool missing stops no price", async () => {
  const l = new Lowest(); let t = 0; for (let i = 0; i < 2_000; i++) l.add(i % 11 === 0 ? 1_000_000 : 50_000, (t += 5_000)); assert.equal(l.add(1_000_000, t + 5_000), 50_000, "5 s of every 55");
  const r = base(), s = start(r, [market("a")]); await s.f.round(); r.unread.add(P[1]); s.tick(COLD_MS); await s.f.round(); assert.equal(s.out.length, 2); assert.equal(s.out[1]!.px, "2000000");
});

/** outside-01: the vaults of these pools also hold what is offered far away from the price. With nothing at the price anybody moves it for nothing */
const near: ["wp" | "rl" | "m2", number, number[], Record<"sqrt" | "a" | "b" | "va" | "vb" | "liq", number>][] = [
  ["wp", 653, [63, 149, 209, 12, 225, 128, 99, 9], { sqrt: 65, a: 101, b: 181, va: 133, vb: 213, liq: 49 }],
  ["rl", 1_544, [247, 237, 227, 245, 215, 195, 222, 70], { sqrt: 253, a: 73, b: 105, va: 137, vb: 169, liq: 237 }],
  ["m2", 1_112, [241, 154, 109, 4, 17, 177, 109, 188], { sqrt: 456, a: 168, b: 200, va: 232, vb: 264, liq: 360 }]];
for (const [dex, len, disc, at] of near) for (const quoteIsA of [false, true]) test(`${dex}: only the money at the price counts, for the floor and for the limit (the quote is token ${quoteIsA ? "A" : "B"})`, async () => {
  const m = market("a", -6, [[dex, P[0], "USDC"]]), leg = m.policy.sources[0] as unknown as PoolLeg, base = new PublicKey(leg.baseMint), usdc = new PublicKey(USDC_MINT), va = Keypair.generate().publicKey, vb = Keypair.generate().publicKey, d = Buffer.alloc(len), [a, b] = quoteIsA ? [usdc, base] : [base, usdc];
  Buffer.from(disc).copy(d); a.toBuffer().copy(d, at.a); b.toBuffer().copy(d, at.b); va.toBuffer().copy(d, at.va); vb.toBuffer().copy(d, at.vb); if (dex === "rl") d[233] = d[234] = 6;
  const put = (o: number, v: bigint) => { d.writeBigUInt64LE(v & ((1n << 64n) - 1n), o); d.writeBigUInt64LE(v >> 64n, o + 8); }, acct = (data: Buffer, owner: PublicKey) => ({ data, owner, lamports: 1, executable: false }), vault = (mint: PublicKey) => { const x = Buffer.alloc(165); mint.toBuffer().copy(x); x.writeBigUInt64LE(20_000_000_000n, 64); return acct(x, usdc); };
  const all = new Map([[leg.pool, acct(d, new PublicKey(DEXES[leg.dex].program))], [va.toBase58(), vault(a)], [vb.toBase58(), vault(b)]]), r = new PoolReader({ async getMultipleAccountsInfo(k) { return k.map((x) => all.get(x.toBase58()) ?? null); } });
  // the price is 1, so `l` atoms of each token lie at it; $20,000 lie in the vault
  const read = async (l: bigint) => { put(at.sqrt, 1n << 64n); put(at.liq, dex === "m2" ? l << 64n : l); const e = (await r.sample([leg], new Set([legKey(leg)]))).get(legKey(leg)); return priceOf(m, r, () => !e); };
  assert.equal(await read(0n), undefined, "nothing at the price"); assert.equal(await read(1n), undefined, "one unit"); assert.equal(await read(4_999_000_000n), undefined, "under the floor");
  assert.deepEqual(await read(5_000_000_000n), { px: 1_000_000n, depthUsd: 10_000 }); assert.deepEqual(await read(1_000_000_000_000n), { px: 1_000_000n, depthUsd: 40_000 }, "never more than the vault holds");
});
test("a Meteora DLMM pool, whose bins are not read, sets no price and no limit: alone there is none, beside another pool only the other one counts, and it is not asked for", async () => {
  const r = new Fake({ [P[0]]: 0.5, [P[1]]: 0.00202 }, { [P[0]]: 1_000_000, [P[1]]: 5_000 }), alone = market("a", -9, [["md", P[0], "USDC"]]), both = market("b", -9, [["md", P[0], "USDC"], ["rl", P[1], "USDC"]]);
  assert.equal(priceOf(alone, r as never, () => true), undefined); assert.deepEqual(priceOf(both, r as never, () => true), { px: 2_020_000n, depthUsd: 10_000 });
  const s = start(r, [alone, both]); await s.f.round(); assert.deepEqual(s.out.map((x) => x.px), ["2020000"]); assert.ok(!r.legs.flat().includes(P[0]));
});

test("pools: when the first node refuses or says nothing the next one answers in the same round, and the first one is asked again after a while", async () => {
  let t = 1_000, bad: "" | "refuses" | "silent" = ""; const said: string[] = [], asked = [0, 0], ns = new Nodes([0, 1], () => t, (s) => said.push(s), 20);
  const ask = () => ns.ask(async (n) => { asked[n]!++; if (n === 0 && bad === "refuses") throw new Error("429 at https://node.example/?key=SECRET"); if (n === 0 && bad === "silent") return new Promise<number>(() => {}); return n; });
  assert.equal(await ask(), 0); assert.deepEqual(asked, [1, 0]); bad = "refuses"; assert.equal(await ask(), 1); assert.deepEqual(asked, [2, 1]);
  t += 10_000; assert.equal(await ask(), 1); assert.deepEqual(asked, [2, 2], "left alone"); t += 25_000; bad = "silent"; assert.equal(await ask(), 1); assert.deepEqual(asked, [3, 3]);
  t += 31_000; bad = ""; assert.equal(await ask(), 0); assert.deepEqual(asked, [4, 3]); assert.ok(!said.join().includes("SECRET")); assert.equal(said.length, 2, said.join());
  const both = new Nodes([0, 1], () => t, () => {}, 20); let n = 0; const all = () => both.ask(async () => { n++; throw new Error("no"); }); await assert.rejects(all()); await assert.rejects(all()); assert.equal(n, 4, "all are away: all are asked all the same");
});
test("a node whose answers show the same slot for a second and a half: the next one is asked in that round, and first for a while; when all show the same one none is left alone", async () => {
  let t = 1_000; const slot = [100, 100], asked = [0, 0], ns = new Nodes([0, 1], () => t, () => {}, 20), ask = () => ns.ask(async (n) => { asked[n]!++; return n; }, (n) => slot[n]!);
  assert.equal(await ask(), 0); t += 1_400; assert.equal(await ask(), 0, "not yet"); t += 200; slot[1] = 107; assert.equal(await ask(), 1); assert.deepEqual(asked, [3, 1]); slot[1] = 108; assert.equal(await ask(), 1); assert.deepEqual(asked, [3, 2], "left alone");
  const both = new Nodes([0, 1], () => t, () => {}, 20), all = [0, 0]; for (let i = 0; i < 5; i++) { await both.ask(async (n) => { all[n]!++; return n; }, () => 100); t += 1_000; } assert.equal(all[0], 5);
});
test("the node that alone says that the chain stood still is not the one that is asked first", async () => {
  const x = new Slots(2), at = (s: number, late: number) => 1_000_000 + s * 216 + late; for (let s = 0; s < 100; s++) x.hear(s, at(s, 30), "1 ws"); for (let s = 110; s < 140; s++) x.hear(s, at(s, 2_030), "1 ws");
  const t = at(140, 2_030), first = (slots?: Slots) => new Nodes([1, 2], () => t, () => {}, 20, undefined, slots).ask(async (n) => n, () => 139); assert.equal(x.doubted, "1"); assert.equal(await first(x), 2); assert.equal(await first(), 1);
});
test("only answers, and nobody knows how late they are: one of a few can be late by more than the earliest of many", () => {
  const x = new Slots(2), at = (s: number) => 1_000_000 + s * 216, off = (n: number) => { for (let i = 0; i < n; i++) x.hear(1_000 + i * 2, at(i * 2) + 200, "1 http"); return x.start(1_000 + (n - 1) * 2, at((n - 1) * 2) + 200)! - at((n - 1) * 2) - 200; }; assert.ok(Number.isNaN(off(7)), "3 s: the other one is not heard");
  assert.ok(Math.abs(off(10) + 1_200) < 30, `${off(10)}`); assert.ok(Math.abs(off(14) + 600) < 30, `${off(14)}`);
});
test("a node that hung for 2 s and goes on at the pace of the chain for two seconds before it catches up did not see the chain stand still", () => {
  const x = new Slots(), at = (s: number) => 1_000_000 + s * 216; for (let s = 0; s < 100; s++) x.hear(s, at(s) + 50); for (let s = 100; s < 110; s++) { x.hear(s, at(s) + 2_050); const b = x.start(s, at(s) + 2_050); assert.ok(b === undefined || b <= at(s) + 60, `${s}: ${b! - at(s)}`); }
});
test("$20 in one price step of a pool with a full vault is no depth, and as a second listed pool 3 % away it does not take the price from somebody else's market", async () => {
  const WP = DEXES["orca-whirlpool"].program, A = Keypair.generate().publicKey.toBase58(), B = Keypair.generate().publicKey.toBase58(), at = new Map<string, { data: Buffer; owner: PublicKey }>(), steps = new Map<string, string[]>(), i128 = (d: Buffer, x: bigint, o: number) => { d.writeBigUInt64LE(x & ((1n << 64n) - 1n), o); d.writeBigInt64LE(x >> 64n, o + 8); };
  /** one position of `usd` over the steps lo to hi, of eight; its two vaults hold `vaultUsd` each */
  const put = (l: PoolLeg, lo: number, hi: number, usd: number, vaultUsd: number) => {
    for (const k of steps.get(l.pool) ?? []) at.delete(k); steps.set(l.pool, []); const now = (lo + hi) >> 1, r = (t: number) => 1.0001 ** (t / 2), s = r(now), L = BigInt(Math.floor((usd * 1e6) / ((1 / s - 1 / r(hi)) * s * s + (s - r(lo))))), d = Buffer.alloc(653), key = (k: string, o: number) => new PublicKey(k).toBuffer().copy(d, o), va = Keypair.generate().publicKey, vb = Keypair.generate().publicKey, own = new PublicKey(WP);
    Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d); d.writeUInt16LE(8, 41); i128(d, L, 49); i128(d, BigInt(Math.round(s * 2 ** 52)) << 12n, 65); d.writeInt32LE(now, 81); key(l.baseMint, 101); va.toBuffer().copy(d, 133); key(l.quoteMint, 181); vb.toBuffer().copy(d, 213); at.set(l.pool, { data: d, owner: own });
    for (const [v, m] of [[va, l.baseMint], [vb, l.quoteMint]] as const) { const x = Buffer.alloc(165); new PublicKey(m).toBuffer().copy(x); x.writeBigUInt64LE(BigInt(vaultUsd * 1e6), 64); at.set(v.toBase58(), { data: x, owner: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") }); }
    for (const [t, net] of [[lo, L], [hi, -L]] as const) { const from = Math.floor(t / 704) * 704, k = PublicKey.findProgramAddressSync([Buffer.from("tick_array"), new PublicKey(l.pool).toBuffer(), Buffer.from(String(from))], own)[0].toBase58(), x = at.get(k)?.data ?? Buffer.alloc(9_988); Buffer.from([69, 97, 189, 190, 110, 7, 66, 187]).copy(x); x.writeInt32LE(from, 8); const o = 12 + 113 * ((t - from) / 8); x[o] = 1; i128(x, net, o + 1); at.set(k, { data: x, owner: own }); steps.get(l.pool)!.push(k); }
  };
  const m = market("a", -6, [["wp", A, "USDC"], ["wp", B, "USDC"]]), ls = m.policy.sources.filter((x) => x.kind === "pool") as unknown as PoolLeg[], read = async (which: PoolLeg[]) => { const r = new PoolReader({ getMultipleAccountsInfo: async (k) => k.map((x) => (at.get(x.toBase58()) as never) ?? null) }), res = await r.sample(ls, new Set(ls.map(legKey))); return priceOf(m, r, (l) => which.some((w) => w.pool === l.pool) && res.get(legKey(l)) === null); };
  put(ls[0]!, -443_632, 443_632, 80_000, 40_000); put(ls[1]!, 296, 304, 20, 20_000); const alone = await read([ls[0]!]); assert.ok(alone && alone.depthUsd > 79_000 && alone.depthUsd < 81_000, `${alone?.depthUsd}`); assert.equal(await read([ls[1]!]), undefined, "$20"); assert.deepEqual(await read(ls), alone);
  put(ls[1]!, -4_000, 4_600, 20_000, 20_000); assert.equal(await read(ls), undefined, "with real money there: nobody knows which one is right");
});
test("one node is left, a second without news, and then slots that are 3 % longer: that is not a halt that it alone tells of", () => {
  const x = new Slots(2), at = (s: number) => 1_000_000 + s * 216 + (s >= 156 ? 200 : 0) + Math.max(0, s - 156) * 6.5; for (let s = 0; s < 400; s++) { if (s >= 150 && s < 156) continue; x.hear(s, at(s) + 30, "1 ws"); if (s < 100) x.hear(s, at(s) + 60, "2 ws"); assert.equal(x.doubted, undefined, `slot ${s}`); }
  assert.ok(Math.abs(x.start(399, at(399) + 40)! - at(399) - 30) < 300, `${x.start(399, at(399) + 40)! - at(399)}`);
});
