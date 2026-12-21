// AUDIT premainnet-audit K-4 (MEDIUM, liveness): the served-set cap lets newer dust-OI markets evict an established market from the keeper.
// discover.ts header: "A served market is NEVER dropped for being old or idle". Expected: the established market (large OI, old launch) stays served.
// Actual: ordering is "has OI" then "newest launch first", cut at max, so max+1 newer markets with 1 atom of OI on each side push it out.
// Run: node --import tsx/esm --test src/lean/audit-premainnet-k4.test.ts   (FAILS on 2f3d93d5 = the bug)
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { selectServedRelays, type MarketLite } from "./discover.ts";

const k = () => Keypair.generate().publicKey, DEX = k();
const mk = (o: Partial<MarketLite>): MarketLite => ({ dex: DEX, statusName: "Active", oiLong: 0n, oiShort: 0n, ...o });

test("an established market with real OI is still served after 41 newer dust-OI launches (cap 40)", () => {
  const established = { key: k(), market: k(), launchSlot: 1_000n };
  const spam = Array.from({ length: 41 }, (_, i) => ({ key: k(), market: k(), launchSlot: 2_000_000n + BigInt(i) }));
  const relays = [established, ...spam];
  const map = new Map<string, MarketLite>([[established.market.toBase58(), mk({ oiLong: 50_000_000_000n, oiShort: 50_000_000_000n })]]);
  for (const s of spam) map.set(s.market.toBase58(), mk({ oiLong: 1n, oiShort: 1n }));
  const { served } = selectServedRelays(relays, map, { dex: DEX, max: 40 });
  assert.ok(served.some((r) => r.key.equals(established.key)), "established market (OI 5e10 per side) was cut from the served set by 41 dust-OI markets");
});
