/**
 * D6: alert escalation of a withheld mark. mark-held turns critical once a hold has lasted longer than
 * sustainedRelocationMs (300 s) + 60 s; a frozen-source withhold turns critical at 30 min. A critical hold is not hidden
 * by /health: it no longer counts as "held on purpose" (fullyHeldMarketCount, heldNotCriticalCount).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_THRESHOLDS, evaluateMarketPush, thresholdsFromEnv, type MarketPushSample } from "./alerting.ts";
import * as loop from "./keeper-loop.ts";

const { fullyHeldMarketCount, newMarketStat } = loop;

const T = DEFAULT_THRESHOLDS;
const NOW = 100_000_000;
const sample = (over: Partial<MarketPushSample> = {}): MarketPushSample => ({
  label: "X/USDC", market: "Mkt", noPushCycles: 0, lastPushAt: NOW - 2_000, lastError: null, markGap: null,
  sourceUnchangedSince: NOW - 60_000, terminal: false, ...over,
});
const sev = (held: { reason: string; since: number }) =>
  evaluateMarketPush(sample({ heldMark: held }), T, NOW).active.find((a) => a.kind === "mark-held")!.severity;

describe("D6 mark-held escalation", () => {
  it("defaults: hold 360 s, frozen source 30 min", () => {
    assert.equal(T.markHeldCriticalMs, 360_000);
    assert.equal(T.frozenHeldCriticalMs, 30 * 60_000);
  });
  it("hold: warn at exactly sustainedRelocationMs + 60 s, critical one ms after", () => {
    assert.equal(sev({ reason: "hold", since: NOW - 360_000 }), "warn");
    assert.equal(sev({ reason: "hold", since: NOW - 360_001 }), "critical");
    assert.equal(sev({ reason: "hold", since: NOW - 45_000 }), "warn");
  });
  it("frozen source: warn before 30 min, critical at 30 min", () => {
    assert.equal(sev({ reason: "source-frozen", since: NOW - (30 * 60_000 - 1) }), "warn");
    assert.equal(sev({ reason: "source-frozen", since: NOW - 30 * 60_000 }), "critical");
    // a frozen withhold is not critical at the hold threshold
    assert.equal(sev({ reason: "source-frozen", since: NOW - 361_000 }), "warn");
  });
  it("env: the hold threshold follows CROSS_CLUSTER_SUSTAINED_RELOCATION_MS + 60 s unless overridden", () => {
    assert.equal(thresholdsFromEnv({}).markHeldCriticalMs, 360_000);
    assert.equal(thresholdsFromEnv({ CROSS_CLUSTER_SUSTAINED_RELOCATION_MS: "600000" }).markHeldCriticalMs, 660_000);
    assert.equal(thresholdsFromEnv({ CROSS_CLUSTER_SUSTAINED_RELOCATION_MS: "0" }).markHeldCriticalMs, 360_000);
    assert.equal(thresholdsFromEnv({ ALERT_MARK_HELD_CRITICAL_MS: "1000" }).markHeldCriticalMs, 1000);
    assert.equal(thresholdsFromEnv({ ALERT_FROZEN_HELD_CRITICAL_MS: "5000" }).frozenHeldCriticalMs, 5000);
  });
});

describe("D6 /health does not hide a critical hold", () => {
  const mk = (addr: string, held: { reason: "hold" | "source-frozen"; since: number } | null) => {
    const s = newMarketStat({ label: addr, marketAddress: addr, poolAddress: "p", dexType: "pumpswap" });
    s.heldMark = held;
    return Object.assign(s, { key: addr });
  };
  it("fullyHeldMarketCount excludes a critical hold (it counts toward a stall)", () => {
    const stats = [mk("A", { reason: "hold", since: NOW - 60_000 }), mk("B", { reason: "hold", since: NOW - 400_000 }), mk("C", { reason: "source-frozen", since: NOW - 31 * 60_000 })];
    assert.equal(fullyHeldMarketCount(stats, ["A", "B", "C"]), 3, "without the critical option every held market is excluded");
    assert.equal(fullyHeldMarketCount(stats, ["A", "B", "C"], { nowMs: NOW, thresholds: T }), 1, "only the warn hold is on purpose");
  });
  it("heldNotCriticalCount only counts units whose hold is still a warn", () => {
    const a = mk("A", { reason: "hold", since: NOW - 60_000 });
    const b = mk("B", { reason: "hold", since: NOW - 400_000 });
    const state = { stats: new Map([["A", a], ["B", b]]), heldMarkThisCycle: new Set(["A", "B"]) };
    // heldNotCriticalCount reads the live clock thresholds of the alert sink; use a far-future-proof check via since
    assert.equal(loop.heldNotCriticalCount(state as never, NOW), 1);
  });
});
