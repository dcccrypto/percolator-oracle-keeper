/**
 * J12 (858f582): LiqTargetWatch bookkeeping and the liquidation-target-stale alert.
 *
 * Negative controls (described, not left failing):
 *  - "first-seen kept": if noteLiquidatable overwrote firstSeenMs, the 30_001 ms alert test would see a young target and no alert.
 *  - "alerts() empty at exactly 30_000 ms": if the comparison were >= the boundary test would see an alert.
 *  - "open results keep the clock": if an open result reset the clock, the aged alert would vanish after a second round.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LIQ_TARGET_MAX_AGE_MS, LIQ_TARGET_SCOPE, LiqTargetWatch } from "./liq-target-watch.ts";

const M = "MarketAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const P1 = "PortfolioOne1111111111111111111111111111111";
const P2 = "PortfolioTwo2222222222222222222222222222222";

describe("LiqTargetWatch", () => {
  it("constants", () => {
    assert.equal(DEFAULT_LIQ_TARGET_MAX_AGE_MS, 30_000);
    assert.equal(LIQ_TARGET_SCOPE, "liq-targets");
  });

  it("first-seen time is kept across repeated notes", () => {
    const w = new LiqTargetWatch();
    w.noteLiquidatable(M, "SOL", P1, 1_000);
    w.noteLiquidatable(M, "SOL", P1, 20_000);
    w.noteLiquidatable(M, "SOL", P1, 31_000, "again");
    const h = w.health(31_000) as { open: Array<{ ageMs: number; last: string }>; opened: number };
    assert.equal(h.opened, 1, "one target, opened once");
    assert.equal(h.open.length, 1);
    assert.equal(h.open[0].ageMs, 30_000);
    assert.equal(h.open[0].last, "again");
  });

  it("alerts(): empty at <= 30 s, one critical liquidation-target-stale at 30_001 ms", () => {
    const w = new LiqTargetWatch();
    w.noteLiquidatable(M, "SOL", P1, 1_000);
    assert.deepEqual(w.alerts(1_000), []);
    assert.deepEqual(w.alerts(31_000), [], "exactly 30_000 ms old is not stale");
    const a = w.alerts(31_001);
    assert.equal(a.length, 1);
    assert.equal(a[0].kind, "liquidation-target-stale");
    assert.equal(a[0].severity, "critical");
    assert.equal(a[0].subject, `SOL:${P1.slice(0, 8)}`);
    assert.equal((a[0].data as { ageMs: number }).ageMs, 30_001);
    assert.equal((a[0].data as { market: string }).market, M);
    assert.equal((a[0].data as { portfolio: string }).portfolio, P1);
  });

  it("one alert per stale target, none for a young one", () => {
    const w = new LiqTargetWatch();
    w.noteLiquidatable(M, "SOL", P1, 0);
    w.noteLiquidatable(M, "SOL", P2, 25_000);
    const a = w.alerts(40_000);
    assert.equal(a.length, 1);
    assert.equal((a[0].data as { portfolio: string }).portfolio, P1);
  });

  it("custom maxAge", () => {
    const w = new LiqTargetWatch(5_000);
    w.noteLiquidatable(M, "SOL", P1, 0);
    assert.deepEqual(w.alerts(5_000), []);
    assert.equal(w.alerts(5_001).length, 1);
    assert.equal((w.health(0) as { maxAgeMsThreshold: number }).maxAgeMsThreshold, 5_000);
  });

  it("noteRound: landed clears", () => {
    const w = new LiqTargetWatch();
    w.noteLiquidatable(M, "SOL", P1, 0);
    w.noteRound(M, "SOL", [{ key: P1, result: "landed" }], 10_000);
    assert.deepEqual(w.alerts(100_000), []);
    const h = w.health(100_000) as { open: unknown[]; liquidated: number };
    assert.equal(h.open.length, 0);
    assert.equal(h.liquidated, 1);
  });

  it("noteRound: nothing-to-do clears", () => {
    const w = new LiqTargetWatch();
    w.noteLiquidatable(M, "SOL", P1, 0);
    w.noteRound(M, "SOL", [{ key: P1, result: "nothing-to-do" }], 10_000);
    assert.deepEqual(w.alerts(100_000), []);
    assert.equal((w.health(0) as { cleared: number }).cleared, 1);
  });

  it("noteRound: open results (simulated/refused/skipped/deferred) keep the clock and start one when new", () => {
    for (const result of ["simulated", "refused", "skipped", "deferred"]) {
      const w = new LiqTargetWatch();
      w.noteLiquidatable(M, "SOL", P1, 0);
      w.noteRound(M, "SOL", [{ key: P1, result }], 20_000);
      w.noteRound(M, "SOL", [{ key: P1, result }], 30_000);
      const a = w.alerts(30_001);
      assert.equal(a.length, 1, result);
      assert.equal((a[0].data as { lastResult: string }).lastResult, result);
      assert.equal((a[0].data as { ageMs: number }).ageMs, 30_001, `${result}: clock from the first sighting`);
      // a target first seen through a round starts its clock at that round
      const w2 = new LiqTargetWatch();
      w2.noteRound(M, "SOL", [{ key: P2, result }], 5_000);
      assert.equal((w2.health(9_000) as { open: Array<{ ageMs: number }> }).open[0].ageMs, 4_000);
    }
  });

  it("noteRound: a target of this market that the round measured and did not record is cleared; unmeasured / other markets stay", () => {
    const w = new LiqTargetWatch();
    const OTHER = "OtherMarketBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    w.noteLiquidatable(M, "SOL", P1, 0);
    w.noteLiquidatable(M, "SOL", P2, 0);
    w.noteLiquidatable(OTHER, "ETH", P1, 0);
    // round measured P1 only, recorded nothing
    w.noteRound(M, "SOL", [], 10_000, new Set([P1]));
    const open = (w.health(10_000) as { open: Array<{ market: string; portfolio: string }> }).open;
    assert.deepEqual(open.map((o) => `${o.market}:${o.portfolio}`).sort(), [`${M.slice(0, 8)}:${P2.slice(0, 8)}`, `${OTHER.slice(0, 8)}:${P1.slice(0, 8)}`].sort());
  });

  it("noteRound: without `measured`, a target not mentioned stays", () => {
    const w = new LiqTargetWatch();
    w.noteLiquidatable(M, "SOL", P1, 0);
    w.noteRound(M, "SOL", [], 10_000);
    assert.equal(w.alerts(30_001).length, 1);
  });

  it("noteRound: a measured target that WAS recorded open is kept (not cleared by the measured set)", () => {
    const w = new LiqTargetWatch();
    w.noteLiquidatable(M, "SOL", P1, 0);
    w.noteRound(M, "SOL", [{ key: P1, result: "refused" }], 10_000, new Set([P1]));
    assert.equal(w.alerts(30_001).length, 1);
  });

  it("dropMarket forgets only that market's targets", () => {
    const w = new LiqTargetWatch();
    const OTHER = "OtherMarketBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    w.noteLiquidatable(M, "SOL", P1, 0);
    w.noteLiquidatable(OTHER, "ETH", P2, 0);
    w.dropMarket(M);
    const a = w.alerts(100_000);
    assert.equal(a.length, 1);
    assert.equal((a[0].data as { market: string }).market, OTHER);
  });

  it("health(): open list with ages, oldest, counters, max age tracked by alerts()", () => {
    const w = new LiqTargetWatch();
    assert.deepEqual(w.health(0), { maxAgeMsThreshold: 30_000, open: [], oldestAgeMs: 0, opened: 0, liquidated: 0, cleared: 0, maxAgeMs: 0 });
    w.noteLiquidatable(M, "SOL", P1, 1_000);
    w.noteLiquidatable(M, "SOL", P2, 4_000);
    const h = w.health(10_000) as { open: Array<{ ageMs: number; market: string; portfolio: string }>; oldestAgeMs: number; opened: number };
    assert.equal(h.opened, 2);
    assert.equal(h.oldestAgeMs, 9_000);
    assert.deepEqual(h.open.map((o) => o.ageMs).sort((a, b) => a - b), [6_000, 9_000]);
    assert.equal(h.open[0].market, M.slice(0, 8));
    w.alerts(50_000);
    assert.equal((w.health(50_000) as { maxAgeMs: number }).maxAgeMs, 49_000);
  });
});
