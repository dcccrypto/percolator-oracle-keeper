import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { SPOT_PAIRS, spotSanityBand, derivePythPriceFeedAccount, DEFAULT_PYTH_SHARD_ID } from "./vendor/percolator-cli/lean/index.js";
import { PYTH_DEVNET_FEEDS, markAgeLimit, unverifyAgeLimit, ORACLE_CLASS } from "./vendor/companions/launcher.ts";
import { ADAPTER_MAX_HEARTBEAT_SLOTS, adapterHeartbeatFraction, ensureSpotPairs, pythShardFor } from "./cadence.ts";
import { heartbeatAgeSlots } from "./vendor/percolator-cli/lean/index.js";

test("adapter heartbeat never exceeds 100 slots, so isOurMarket (150) and the Op 9 unverify limit (316) hold, for every canonical maxStaleness", () => {
  assert.equal(ADAPTER_MAX_HEARTBEAT_SLOTS, 100n);
  for (let ms = 300n; ms <= 1500n; ms += 1n) {
    const hb = heartbeatAgeSlots(ms, adapterHeartbeatFraction(ms, 0.4));
    assert.ok(hb <= 100n, `ms ${ms}: heartbeat ${hb}`);
    assert.ok(hb < markAgeLimit(ORACLE_CLASS.oracleAdapter, ms) && hb < unverifyAgeLimit(ORACLE_CLASS.oracleAdapter, ms));
  }
  assert.equal(adapterHeartbeatFraction(1500n, 0.4) * 1500 <= 100.0001, true);
});
test("a configured fraction smaller than the cap is kept (60 slots at ms 600 stays 0.1)", () => {
  assert.equal(adapterHeartbeatFraction(600n, 0.1), 0.1);
});

test("the sponsored devnet feeds SOL/BTC/ETH are SHARD 0 push-oracle PDAs; the shard is derived, not defaulted to 7", () => {
  assert.notEqual(DEFAULT_PYTH_SHARD_ID, 0);
  for (const [sym, f] of Object.entries(PYTH_DEVNET_FEEDS)) {
    assert.equal(derivePythPriceFeedAccount(0, f.feedId).toBase58(), f.pda, sym);
    assert.equal(pythShardFor({ feedId: f.feedId, feedAccount: new PublicKey(f.pda) }), 0, sym);
    assert.equal(pythShardFor({ feedId: f.feedId, feedAccount: null }), 0, `${sym}: known sponsored feed id`);
  }
  const own = derivePythPriceFeedAccount(DEFAULT_PYTH_SHARD_ID, PYTH_DEVNET_FEEDS.BTC.feedId);
  assert.equal(pythShardFor({ feedId: PYTH_DEVNET_FEEDS.BTC.feedId, feedAccount: own }), DEFAULT_PYTH_SHARD_ID);
  assert.equal(pythShardFor({ feedId: PYTH_DEVNET_FEEDS.BTC.feedId, feedAccount: own, shardId: 3 }), 3, "explicit manifest shard wins");
  assert.throws(() => pythShardFor({ feedId: "aa".repeat(32), feedAccount: new PublicKey(PYTH_DEVNET_FEEDS.SOL.pda) }), /matches no shard/);
});

test("SOL joins the spot cross-check pairs; BTC and ETH are untouched", () => {
  ensureSpotPairs();
  assert.deepEqual(Object.keys(SPOT_PAIRS).sort(), ["BTC", "ETH", "SOL"]);
  assert.equal(SPOT_PAIRS.SOL.coinbase, "SOL-USD");
  assert.equal(SPOT_PAIRS.SOL.kraken, "SOLUSD");
  assert.ok(spotSanityBand("SOL").minPrice <= 10 && spotSanityBand("SOL").maxPrice >= 1_000);
  assert.equal(SPOT_PAIRS.BTC.kraken, "XBTUSD");
});

import { LeanKeeper } from "./keeper.ts";
test("keeper price-loop config: adapter heartbeat capped to 100 slots at maxStaleness 1500, feedMaxAgeS 45 on pyth, 0 on mock, env override", () => {
  const mk = (priceSource: string, env: Record<string, string> = {}) => new LeanKeeper({ cfg: { priceSource, role: "price", markets: [], relay: null, pricePollMs: 1000, pollMs: 2000, takeoverPortfolios: [], ownPortfolios: [], liqMode: "bankrupt-only", discoverMs: 1, discovery: "legs", snapshot: null } as any,
    conn: {} as any, payer: {} as any, live: false, env, log: () => {} });
  const q = mk("pyth").quoteConfig(1500n);
  assert.equal(heartbeatAgeSlots(1500n, q.heartbeatFraction!) <= 100n, true);
  assert.equal(q.feedMaxAgeS, 45);
  assert.equal(mk("mock").quoteConfig(1500n).feedMaxAgeS, 0);
  assert.equal(mk("pyth", { LEAN_FEED_MAX_AGE_S: "30" }).quoteConfig(600n).feedMaxAgeS, 30);
});

import { loadLeanConfig } from "./config.ts";
import * as fs from "node:fs"; import * as path from "node:path"; import { fileURLToPath } from "node:url";
test("config: mock_pyth with FeedRelay markets is local-only; shardId is read from the manifest", () => {
  const FIX = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__/local-opened.json"), "utf8"));
  const km = { ...FIX, feedRelay: { program: PYTH_DEVNET_FEEDS.SOL.pda, markets: [{ name: "R", symbol: "SOL", cfg: PYTH_DEVNET_FEEDS.BTC.pda, market: PYTH_DEVNET_FEEDS.ETH.pda }] } };
  assert.throws(() => loadLeanConfig(km, { LEAN_CLUSTER: "devnet", LEAN_PRICE_SOURCE: "mock" }), /local-only/);
  assert.equal(loadLeanConfig(km, { LEAN_CLUSTER: "local", LEAN_PRICE_SOURCE: "mock" }).relay!.markets.length, 1);
  const sh = JSON.parse(JSON.stringify(FIX)); const k = Object.keys(sh.pythOracle.markets)[0]; sh.pythOracle.markets[k].shardId = 0;
  assert.equal(loadLeanConfig(sh, { LEAN_CLUSTER: "local" }).markets.find((m) => m.symbol === k.toUpperCase())!.shardId, 0);
});
