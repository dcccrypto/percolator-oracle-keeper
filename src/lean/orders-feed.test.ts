import test from "node:test";
import assert from "node:assert/strict";
import { CAP_MAINNET, CAP_OF_DEPTH, capShare, COLD_MS, DAY_MS, EARLY_MS, HOT_MS, LATE_MS, Lowest, MAINNET, OPEN_MS, OrdersFeed, priceOf, Reads, Slots, WANT_MS, type FeedMarket, type Tick } from "./orders-feed.ts";
import { loadPolicy, type PoolLeg } from "./pushfeed/policy.ts";
import { legKey, Unread } from "./pushfeed/sources/pool.ts";
import { expandUserPolicy, SOL_USD_LEG, type FeedEvent } from "./pushfeed/user-policy.ts";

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
  r.unread.add(P[0]); assert.equal(await next(), 1_000, "what was read, for now"); r.unread.clear(); assert.equal(await next(), 5_000); r.unread.add(sol); await next(); r.unread.clear(); assert.equal(await next(), 5_000, "nor the price of SOL");
  r.side[P[0]] = 30; assert.equal(await next(), 2_200, "money that goes counts at once"); r.side[P[0]] = 100; assert.equal(await next(), 5_000, "back after a moment");
  r.side[P[0]] = 30; for (let i = 0; i < 14; i++) await next(); r.side[P[0]] = 1_000; assert.equal(await next(), 2_200, "away for a minute: that counts for a day"); 
  // a pool that is gone is not a read that failed
  r.side[P[0]] = 100; const q = base(), z = start(q, [market("a")]); await z.f.round(); q.fail.add(P[0]); for (let i = 0; i < 14; i++) { z.tick(COLD_MS); await z.f.round(); } q.fail.clear(); z.tick(COLD_MS); await z.f.round(); assert.equal(cap(z), 1_000);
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
  const r = base(), s = start(r, [market("a")]); s.f.order("a"); let go!: () => void; r.wait = new Promise((ok) => { go = ok; }); const slow = s.f.round(); s.tick(600); r.wait = undefined; s.f.order("a"); await s.f.round(); const n = s.out.length, at = s.out.at(-1)!.at; go(); await slow; assert.equal(s.out.length, n); assert.equal(s.out.at(-1)!.at, at);
  r.fail.add(P[0]); r.fail.add(P[1]); s.f.order("a"); s.tick(WANT_MS + 1); await s.f.round(); const k = r.legs.length; s.tick(90); await s.f.round(); assert.equal(r.legs.length, k);
});
test("more waiting markets than one call can carry: they take turns", () => {
  const ms = Array.from({ length: 40 }, (_, i) => market(`m${i}`, -9, [["ps", P[0], "SOL"]])), s = start(base(), ms); s.tick(10_000); const t0 = s.t; ms.forEach((m) => s.f.order(m.id)); const seen = new Map<string, number>();
  for (let i = 0; i < 40; i++) for (const m of s.f.pick(t0 + 1_000 + i)) seen.set(m.id, (seen.get(m.id) ?? 0) + 1); assert.equal(seen.size, 40); assert.ok(Math.min(...seen.values()) >= 30);
});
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
