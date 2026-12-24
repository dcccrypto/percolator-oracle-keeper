import test from "node:test";
import assert from "node:assert/strict";
import { COLD_MS, HOT_MS, OrdersFeed, priceOf, type FeedMarket, type Tick } from "./orders-feed.ts";
import { loadPolicy, type PoolLeg } from "./pushfeed/policy.ts";
import { legKey } from "./pushfeed/sources/pool.ts";
import { expandUserPolicy, SOL_USD_LEG, type FeedEvent } from "./pushfeed/user-policy.ts";

const P = ["5wNu5QhdpRGrL37ffcd6TMMqZugQgxwafgz477rShtHy", "4AnR1SU1eF2YMadkdkXoQqdf5Hc368nforDGbCiDTVw7", "E616WShkSjxnyToCExYLhNWxyYraFqs1RTQz1gZ9ZDUk"];
const market = (id: string, u: -6 | -9 = -9, pools: FeedEvent["p"] = [["ps", P[0], "SOL"], ["rl", P[1], "USDC"]]): FeedMarket => ({ id, capUsd: 10_000_000_000n,
  policy: loadPolicy(expandUserPolicy({ pf: 1, op: "feed", f: "ExioxVbgsfCQcE1tFwboTd2eN2Ewysq279QnZnTPGkkd", m: "Ce2gx9KGXJ6C9Mp5b5x1sn9Mg87JwEbrQby4Zqo3pump", s: "NEET", d: 6, u, p: pools, t: "thin", g: [] }), "t").policy });
/** prices and quote reserves by pool */
class Fake {
  legs: string[][] = []; fail = new Set<string>(); wait?: Promise<void>;
  constructor(public px: Record<string, number>, public side: Record<string, number>) {}
  spot(l: PoolLeg) { const price = this.px[l.pool]; return price === undefined ? undefined : { price, tMs: 0 }; }
  quoteReserve(l: PoolLeg) { return this.side[l.pool]; }
  async sample(ls: PoolLeg[]) { this.legs.push(ls.map((l) => l.pool)); await this.wait; return new Map(ls.map((l) => [legKey(l), this.fail.has(l.pool) ? new Error("x") : null])); }
}
const sol = SOL_USD_LEG.pool, base = () => new Fake({ [sol]: 200, [P[0]]: 0.00001, [P[1]]: 0.0021 }, { [P[0]]: 100, [P[1]]: 5_000 });
const start = (r: Fake, ms: FeedMarket[]) => { let t = 1_000_000; const out: Tick[] = [], f = new OrdersFeed({ reader: r as never, now: () => t, send: (x) => out.push(x), log: () => {} }); f.set(ms); return { f, out, tick: (d: number) => { t += d; } }; };

test("price: the money in the pools weighs them, in the feed's unit", () => {
  // 100 SOL at $200 = $20,000 at 0.002; $5,000 at 0.0021
  const p = priceOf(market("a"), base() as never, () => true)!; assert.equal(p.px, BigInt(Math.round(((0.002 * 20_000 + 0.0021 * 5_000) / 25_000) * 1e9))); assert.equal(Math.round(p.depthUsd), 50_000);
  assert.equal(priceOf(market("a"), base() as never, (l) => l.pool !== P[0])!.px, 2_100_000n);
  assert.equal(priceOf(market("a"), base() as never, (l) => l.pool !== sol)!.px, 2_100_000n, "no SOL price: only the USDC pool counts");
  assert.equal(priceOf(market("a"), base() as never, () => false), undefined);
});
test("the limit: a tenth of the depth of now, never over the feed's", async () => {
  const r = base(), s = start(r, [market("a")]); await s.f.round(); assert.equal(s.out[0]!.capUsd, "5000000000");
  r.side[P[0]] = 100_000; s.tick(COLD_MS); await s.f.round(); assert.equal(s.out[1]!.capUsd, "10000000000");
});
test("the time is when the read was sent, and a late answer does not replace a newer price", async () => {
  const r = base(), s = start(r, [market("a")]); s.f.hot("a"); let go!: () => void; r.wait = new Promise((ok) => { go = ok; }); const slow = s.f.round(); s.tick(400); r.wait = undefined; const quick = s.f.round(); await quick;
  assert.equal(s.out[0]!.at, 1_000_400); go(); await slow; assert.equal(s.out.length, 1);
});
test("hot markets in every round, cold ones every 5 s, a failed pool gives no price", async () => {
  const r = base(), s = start(r, [market("a"), market("b")]); await s.f.round(); assert.equal(s.out.length, 2); s.f.hot("b"); s.tick(400); await s.f.round(); assert.deepEqual(s.out.slice(2).map((x) => x.m), ["b"]);
  s.tick(COLD_MS); await s.f.round(); assert.equal(s.out.length, 5); r.fail = new Set([P[0], P[1]]); s.tick(400); await s.f.round(); assert.equal(s.out.length, 5); s.tick(HOT_MS); assert.equal(s.f.hotCount, 0); s.f.hot("nobody"); assert.equal(s.f.hotCount, 0);
});
test("more hot markets than one call can carry: they take turns", async () => {
  const ms = Array.from({ length: 40 }, (_, i) => market(`m${i}`, -9, [["ps", P[0], "SOL"]])), s = start(base(), ms); ms.forEach((m) => s.f.hot(m.id)); const seen = new Map<string, number>();
  for (let i = 0; i < 40; i++) { s.tick(400); for (const m of s.f.pick(1_000_001 + i)) seen.set(m.id, (seen.get(m.id) ?? 0) + 1); } assert.equal(seen.size, 40); assert.ok(Math.min(...seen.values()) >= 30);
});
