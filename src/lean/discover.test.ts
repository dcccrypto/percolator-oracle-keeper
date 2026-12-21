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
