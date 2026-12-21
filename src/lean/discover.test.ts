import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { selectServedRelays, type MarketLite } from "./discover.ts";

const k = () => Keypair.generate().publicKey, DEX = k(), OTHER = k();
const mk = (o: Partial<MarketLite> & { dex?: typeof DEX }): MarketLite => ({ dex: DEX, statusName: "Active", oiLong: 0n, oiShort: 0n, lastOracleSlot: 1_000_000n, ...o });
const SLOT = 1_100_000, RECENT = 216_000n * 3n;
function setup(specs: MarketLite[]) { const relays = specs.map((m) => ({ key: k(), market: k(), m })); const map = new Map(relays.map((r) => [r.market.toBase58(), r.m])); return { relays, map }; }

test("serves active recent markets of the stack dex; drops other dex, wind-down, and long-idle markets", () => {
  const { relays, map } = setup([mk({}), mk({ dex: OTHER }), mk({ statusName: "WindDown" }), mk({ lastOracleSlot: 1_000n })]);
  const got = selectServedRelays(relays, map, { dex: DEX, slot: SLOT, recentSlots: RECENT, max: 10 });
  assert.deepEqual(got.map((r) => r.key.toBase58()), [relays[0].key.toBase58()]);
});
test("a market with open interest is served however idle its oracle is, and sorts first; the cap drops the oldest", () => {
  const { relays, map } = setup([mk({ lastOracleSlot: 1_090_000n }), mk({ lastOracleSlot: 5n, oiLong: 7n }), mk({ lastOracleSlot: 1_050_000n }), mk({ lastOracleSlot: 1_080_000n })]);
  const got = selectServedRelays(relays, map, { dex: DEX, slot: SLOT, recentSlots: RECENT, max: 3 });
  assert.deepEqual(got.map((r) => r.key.toBase58()), [relays[1].key, relays[0].key, relays[3].key].map((x) => x.toBase58()));
});
test("a relay whose market account is missing is not served", () => {
  const { relays } = setup([mk({})]);
  assert.deepEqual(selectServedRelays(relays, new Map(), { dex: DEX, slot: SLOT, recentSlots: RECENT, max: 10 }), []);
});
