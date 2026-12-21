import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { admittedAfter, isEligibleRecord, oneCfgPerMarket, selectServedRelays, type MarketLite } from "./discover.ts";

const k = () => Keypair.generate().publicKey, DEX = k(), OTHER = k();
const mk = (o: Partial<MarketLite> & { dex?: typeof DEX }): MarketLite => ({ dex: DEX, statusName: "Active", oiLong: 0n, oiShort: 0n, ...o });
const SLOT = 1_100_000, RECENT = 216_000n * 3n;
function setup(specs: Array<{ m: MarketLite; launch: bigint }>) { const relays = specs.map((s) => ({ key: k(), market: k(), launchSlot: s.launch, m: s.m })); const map = new Map(relays.map((r) => [r.market.toBase58(), r.m])); return { relays, map }; }
const L = 1_000_000n;

test("serves active markets of the stack dex however old or idle; drops other dex and wind-down", () => {
  const { relays, map } = setup([{ m: mk({}), launch: L }, { m: mk({ dex: OTHER }), launch: L }, { m: mk({ statusName: "WindDown" }), launch: L }, { m: mk({}), launch: 1_000n }]);
  const { served, cut } = selectServedRelays(relays, map, { dex: DEX, max: 10 });
  assert.deepEqual(new Set(served.map((r) => r.key.toBase58())), new Set([relays[0].key.toBase58(), relays[3].key.toBase58()]));
  assert.equal(cut, 0);
});
test("open interest keeps a market served however old its launch is and wins the cap; the cut count is reported", () => {
  const { relays, map } = setup([{ m: mk({}), launch: 1_090_000n }, { m: mk({ oiLong: 7n }), launch: 5n }, { m: mk({}), launch: 1_050_000n }, { m: mk({}), launch: 1_080_000n }]);
  const { served, cut } = selectServedRelays(relays, map, { dex: DEX, max: 3 });
  assert.deepEqual(new Set(served.map((r) => r.key.toBase58())), new Set([relays[1].key, relays[0].key, relays[3].key].map((x) => x.toBase58())));
  assert.equal(cut, 1);
});
test("the output order depends only on the served set (market key), not on priorities: no restart on a reorder", () => {
  const { relays, map } = setup([{ m: mk({}), launch: 1_090_000n }, { m: mk({}), launch: 1_080_000n }, { m: mk({ oiLong: 1n }), launch: 1_000_001n }]);
  const a = selectServedRelays(relays, map, { dex: DEX, max: 10 }).served.map((r) => r.market.toBase58());
  map.set(relays[1].market.toBase58(), mk({ oiLong: 9n })); // priorities change
  const b = selectServedRelays(relays, map, { dex: DEX, max: 10 }).served.map((r) => r.market.toBase58());
  assert.deepEqual(a, b);
  assert.deepEqual(a, [...a].sort());
});
test("a relay whose market account is missing is not served", () => {
  const { relays } = setup([{ m: mk({}), launch: L }]);
  assert.deepEqual(selectServedRelays(relays, new Map(), { dex: DEX, max: 10 }).served, []);
});
test("oneCfgPerMarket: a market with several RC cfgs is ambiguous and not served", () => {
  const m1 = k(), m2 = k(), c = (market: typeof m1) => ({ key: k(), market });
  const a = c(m1), b = c(m2), b2 = c(m2);
  const { picked, ambiguous } = oneCfgPerMarket([a, b, b2]);
  assert.deepEqual(picked.map((x) => x.key.toBase58()), [a.key.toBase58()]);
  assert.deepEqual(ambiguous, [m2.toBase58()]);
});
test("admission is sticky: a record reset to verified 0 stays eligible once admitted; a never-activated one is not", () => {
  const adm = new Set(admittedAfter([], ["A", "B"]));
  assert.equal(isEligibleRecord(2, "A", adm), true);
  assert.equal(isEligibleRecord(0, "A", adm), true, "admitted, later unverified: still served");
  assert.equal(isEligibleRecord(0, "C", adm), false, "never activated: not served");
  assert.equal(isEligibleRecord(1, "C", adm), true);
  assert.deepEqual(admittedAfter(["B", "A"], ["C", "A"]), ["A", "B", "C"]);
});

// K-4: the cap must rank by real notional (OI x mark), a dust floor keeps dust OI from outranking real OI, and the cut says how many OI-bearing markets it dropped
test("K-4: a market with real notional beats newer dust-OI markets, an empty newer market never beats an OI market, and the cut counts OI-bearing markets", () => {
  const FLOOR = 1_000_000n;
  const big = { m: mk({ oiLong: 4_000_000n, oiShort: 4_000_000n, markPrice: 2_000_000n }), launch: 10n };      // notional 8e6 (>= floor)
  const small = { m: mk({ oiLong: 2_000_000n, oiShort: 2_000_000n, markPrice: 1_000_000n }), launch: 20n };    // notional 2e6 (>= floor)
  const dust = Array.from({ length: 5 }, (_, i) => ({ m: mk({ oiLong: 1n, oiShort: 1n, markPrice: 1_000_000n }), launch: 5_000n + BigInt(i) })); // notional 1
  const empty = Array.from({ length: 5 }, (_, i) => ({ m: mk({}), launch: 9_000n + BigInt(i) }));
  const { relays, map } = setup([...empty, ...dust, small, big]);
  const r = selectServedRelays(relays, map, { dex: DEX, max: 2, dustNotional: FLOOR });
  assert.deepEqual(new Set(r.served.map((x) => x.key.toBase58())), new Set([relays[11].key, relays[10].key].map((x) => x.toBase58())));
  assert.equal(r.cut, 10); assert.equal(r.cutWithOi, 5, "the 5 dust-OI markets are OI-bearing and cut"); assert.equal(r.cutRealOi, 0);
  const r3 = selectServedRelays(relays, map, { dex: DEX, max: 1, dustNotional: FLOOR });
  assert.deepEqual(r3.served.map((x) => x.key.toBase58()), [relays[11].key.toBase58()], "the larger notional wins even though the smaller one launched later");
  assert.equal(r3.cutRealOi, 1, "a market with real OI was cut: the caller alarms loudly");
  // with room for the real ones plus some, OI-bearing dust is served before any empty market
  const r4 = selectServedRelays(relays, map, { dex: DEX, max: 4, dustNotional: FLOOR });
  assert.equal(r4.served.filter((x) => { const m = map.get(x.market.toBase58())!; return m.oiLong > 0n; }).length, 4);
});
test("K-4: oi is ranked by the larger side times the mark, not by the raw atom count of a cheap asset", () => {
  const cheap = { m: mk({ oiLong: 9_000_000n, oiShort: 0n, markPrice: 1n }), launch: 1n };                    // 9 atoms of notional
  const real = { m: mk({ oiLong: 5_000_000n, oiShort: 5_000_000n, markPrice: 3_000_000n }), launch: 1n };      // 1.5e7
  const { relays, map } = setup([cheap, real]);
  const r = selectServedRelays(relays, map, { dex: DEX, max: 1, dustNotional: 1_000_000n });
  assert.deepEqual(r.served.map((x) => x.key.toBase58()), [relays[1].key.toBase58()]);
});
