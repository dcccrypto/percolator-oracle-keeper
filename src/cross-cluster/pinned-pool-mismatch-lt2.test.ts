// longtail LT-2: the keeper never pushes a mark priced from a pool other than the one pinned on chain (tag 123).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { pinnedPoolMismatch, type DexDepthPin } from "./depth-source.ts";

const k = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
const pin = (pool: PublicKey, assetIndex = 0): DexDepthPin => ({
  depthSource: k(9), pool, baseVault: k(2), quoteVault: k(3), ammProgram: k(4), assetIndex, marketId: 1n,
});

test("LT-2: no pin -> push proceeds", () => {
  assert.equal(pinnedPoolMismatch(null, 0, k(1).toBase58()), null);
});

test("LT-2: pin of the same pool -> push proceeds", () => {
  assert.equal(pinnedPoolMismatch(pin(k(1)), 0, k(1).toBase58()), null);
});

test("LT-2: pin of a DIFFERENT pool for this asset -> push withheld with a reason naming both pools", () => {
  const why = pinnedPoolMismatch(pin(k(7)), 0, k(1).toBase58());
  assert.ok(why !== null);
  assert.match(why!, new RegExp(k(1).toBase58()));
  assert.match(why!, new RegExp(k(7).toBase58()));
  assert.match(why!, /push withheld \(LT-2\)/);
});

test("LT-2: a pin for ANOTHER asset of the market does not gate this asset", () => {
  assert.equal(pinnedPoolMismatch(pin(k(7), 2), 0, k(1).toBase58()), null);
});

test("LT-2: an empty price-pool string with a pin is withheld (never pushed unpriced against a pin)", () => {
  assert.ok(pinnedPoolMismatch(pin(k(7)), 0, "") !== null);
});

test("LT-2: keeper-loop checks the pin BEFORE reading the pool price, and refreshes pins whatever the depth mode", () => {
  const src = readFileSync(new URL("./keeper-loop.ts", import.meta.url), "utf8");
  const check = src.indexOf("pinnedPoolMismatch(depthSourceCache.get(entry.marketAddress)");
  const read = src.indexOf("const rawPriceE6 = prices.get(entry.poolAddress);");
  assert.ok(check > 0 && read > 0 && check < read, "pin check precedes the price read");
  const between = src.slice(check, read);
  assert.match(between, /continue;/, "a mismatch skips the push");
  assert.doesNotMatch(src, /if \(pushDepthOnchain\) \{\s*try \{\s*await depthSourceCache\.refresh/, "refresh is not gated on mode-2 depth");
});
