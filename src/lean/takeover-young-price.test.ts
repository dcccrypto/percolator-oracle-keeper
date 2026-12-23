// pick(): a takeover portfolio with a leg in an ACTIVE market whose oracle is older than maxStaleness comes after every other one (next Core: error 106).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { LeanLiquidator } from "./liquidation.ts";
import { planTakeoverSlice } from "./vendor/percolator-cli/lean/liquidator.ts";
import { PAYER, SIDE, STATUS, fixtureVictim, mkMarket, mkState, openLeg, resetKeys, taker, wants, type PflState } from "./sim/chain.ts";

/** victim long on market a; `holder` also holds a long on market b, so it wins over `flat` when b is young */
function pick(o: { age?: bigint; status?: number; alone?: boolean; busy?: boolean }) {
  resetKeys();
  const a = mkMarket(0), b = mkMarket(1), s = mkState([a, b]), v = fixtureVictim(a, SIDE.LONG), holder = taker(), flat = taker();
  openLeg(s, holder, b, SIDE.LONG, 50n);
  b.lastOracleSlot = BigInt(s.slot) - (o.age ?? b.maxStaleness + 1n); if (o.status !== undefined) b.status = o.status;
  const l = new LeanLiquidator({ conn: {} as any, percolator: PublicKey.default, dex: PublicKey.default, targets: [], payer: PAYER, takeoverPortfolios: [Keypair.generate().publicKey], live: false, log: () => {} });
  const T = new Map<string, PflState>((o.alone ? [holder] : [flat, holder]).map((p) => [p.key, p]));
  const x = (l as any).pick(wants(v, s.m, s.slot)!.eval, v, { slot: s.slot, markets: s.m }, T, new Map(o.busy ? [[flat.key, "other-market:1"]] : []), new Map());
  if (o.busy) return x.pfl ? "picked" : `waits for ${x.wait === flat.key ? "flat" : x.wait}`;
  assert.ok(x.pfl, x.why);
  return x.pfl.key === holder.key ? "holder" : "flat";
}

test("a portfolio with an old-price leg in another market comes after one without", () => assert.equal(pick({}), "flat"));
test("the only portfolio is still chosen with an old-price leg (a preference, not an exclusion)", () => assert.equal(pick({ alone: true }), "holder"));
test("an old market in wind-down is no penalty", () => assert.equal(pick({ status: STATUS.WINDDOWN }), "holder"));
test("a price that is exactly maxStaleness old in the slot where the transaction lands is no penalty, one slot more is", () => { const m = mkMarket(0).maxStaleness; assert.deepEqual([pick({ age: m - 1n }), pick({ age: m })], ["holder", "flat"]); });
test("a busy portfolio without an old price is waited for", () => { assert.equal(pick({ busy: true }), "waits for flat"); assert.equal(pick({ busy: true, status: STATUS.WINDDOWN }), "picked"); });

test("a clean portfolio that only fits at the smaller safety margin beats an old-price one at the larger", () => {
  resetKeys();
  const a = mkMarket(0), b = mkMarket(1), s = mkState([a, b]), v = fixtureVictim(a, SIDE.LONG), holder = taker(), ladder = [100n, 5_000n];
  openLeg(s, holder, b, SIDE.LONG, 50n); b.lastOracleSlot = BigInt(s.slot) - b.maxStaleness - 1n;
  const w = wants(v, s.m, s.slot)!.eval, fits = (p: PflState, bps: bigint) => planTakeoverSlice(v, w.legIndex, s.m, p, BigInt(s.slot) + 1n, { slice: false, safetyBps: bps }).feasible;
  let lo = 0n, hi = 2_000_000_000n; while (hi - lo > 1n) { const c = (lo + hi) / 2n; if (fits(taker(c), 100n)) hi = c; else lo = c; }
  const small = taker(hi); // the least capital that fits at the smaller margin
  assert.ok(fits(small, 100n) && !fits(small, 5_000n) && fits(holder, 5_000n));
  const l = new LeanLiquidator({ conn: {} as any, percolator: PublicKey.default, dex: PublicKey.default, targets: [], payer: PAYER, takeoverPortfolios: [Keypair.generate().publicKey], safetyLadderBps: ladder, slice: false, live: false, log: () => {} } as any);
  (l as any).refused = { get: () => 1 }; // start at the larger margin
  const x = (l as any).pick(w, v, { slot: s.slot, markets: s.m }, new Map([[holder.key, holder], [small.key, small]]), new Map(), new Map());
  assert.equal(x.pfl?.key, small.key, x.why);
});
