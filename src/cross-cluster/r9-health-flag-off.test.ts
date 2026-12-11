// r9 note 1: the /health pushHeldFlag spread for flag on + withhold off (keeper-loop.ts) reaches the handler output.
process.env.KEEPER_V22_PUSH_HELD_FLAG = "on";
process.env.KEEPER_HELD_MARK_WITHHOLD = "off";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletBalanceState } from "./wallet-balance-guard.ts";

const { newMarketStat, makeHealthHandler } = await import("./keeper-loop.ts");

describe("r9: /health with flag on + withhold off", () => {
  it("shows pushHeldFlag sendable=false and omits the aged-urgent fields", () => {
    const M = "11111111111111111111111111111112";
    const row = { marketAddress: M, label: "m/USDC — pumpswap", poolAddress: M, dexType: "pumpswap", assetIndex: 0, symbol: "m" };
    const state = { startedAt: Date.now(), lastCycleAt: null, cycleCount: 1, timeoutCount: 0, stats: new Map([[M, newMarketStat(row as never)]]), lastSuccessfulPushAt: Date.now(),
      consecutiveBatchReadFailures: 0, lastBatchReadError: null, wallet: createWalletBalanceState(), cycleAttempted: 0, cyclePushed: 0, zeroPushStreak: 0,
      terminalMarkets: new Set<string>(), landedThisCycle: new Set<string>(), tickPublisher: { counters: () => ({ published: 0 }) } };
    let out = "";
    makeHealthHandler(state as never, { intervalMs: 3000, healthPort: 0, healthBind: "127.0.0.1", dryRun: false, minKeeperBalanceLamports: 1, balanceCheckIntervalMs: 1 } as never, { markets: [row] } as never)(
      { url: "/health" } as never, { writeHead() {}, end(b: string) { out = b; } } as never);
    const p = JSON.parse(out) as { pushHeldFlag?: { sendable: boolean; flag: string }; urgentStaleSince?: unknown };
    assert.equal(p.pushHeldFlag?.sendable, false);
    assert.equal(p.pushHeldFlag?.flag, "on");
    assert.equal("urgentStaleSince" in p, false);
  });
});
