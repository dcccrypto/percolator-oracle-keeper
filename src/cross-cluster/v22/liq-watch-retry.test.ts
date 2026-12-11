/**
 * J12: V22Loop.liquidationCheck must not DROP a mark-move check that arrives while a round is in flight or inside the
 * KEEPER_V22_LIQ_WATCH_MIN_MS rate limit. It schedules ONE retry (deduped per market) via deps.schedule, counted in
 * healthFields().liquidationWatch.retries; a check that is not skipped schedules nothing. Fake connection, injected clock and
 * timer: no network, no real timers.
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/v22/liq-watch-retry.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { WRAPPER_PROGRAM_ID } from "../../program-ids.ts";
import { V22Loop } from "./loop.ts";
import { v22FlagsFromEnv } from "./flags.ts";
import { markV22Market, resetKnownV22Markets } from "./settle-pairing.ts";
import { key } from "./test-helpers.ts";

const MARKET = key(900);
const ADDR = MARKET.toBase58();
const MIN_MS = 2_000;

interface Timer { f: () => void; ms: number }

function build(o: { liquidate?: boolean } = {}) {
  const now = { t: 1_000_000 };
  const timers: Timer[] = [];
  let loads = 0;
  // loadV22Market reads via getMultipleAccountsInfoAndContext: throwing makes the non-skipped path return early (caught, never throws)
  const conn = { async getMultipleAccountsInfoAndContext() { loads++; throw new Error("no chain in this test"); }, async getAccountInfo() { return null; }, async getSlot() { return 1; } };
  const loop = new V22Loop({
    conn: conn as never,
    keeper: Keypair.generate(),
    programId: WRAPPER_PROGRAM_ID,
    markets: () => [{ marketAddress: ADDR, label: "T/T" }],
    flags: v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_SWEEP: "on", ...(o.liquidate === false ? {} : { KEEPER_V22_LIQUIDATE: "on" }) }),
    dryRun: true,
    now: () => now.t,
    log: () => {},
    schedule: (f, ms) => void timers.push({ f, ms }),
  });
  const rt = () => (loop as unknown as { rtFor(a: string): { sweepInflight: boolean; liqCheckRetryPending: boolean } }).rtFor(ADDR);
  const watch = () => (loop.healthFields() as { liquidationWatch: { checks: number; retries: number } }).liquidationWatch;
  return { loop, now, timers, rt, watch, loads: () => loads };
}

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.KEEPER_V22_LIQ_WATCH_MIN_MS;
  delete process.env.KEEPER_V22_LIQ_WATCH_MIN_MS; // default 2000
  resetKnownV22Markets();
  markV22Market(ADDR);
});
afterEach(() => {
  if (saved === undefined) delete process.env.KEEPER_V22_LIQ_WATCH_MIN_MS;
  else process.env.KEEPER_V22_LIQ_WATCH_MIN_MS = saved;
  resetKnownV22Markets();
});

describe("J12 liquidationCheck retry", () => {
  it("(1) skipped because a round is in flight: exactly ONE retry even after 3 calls, delay >= 250 ms", async () => {
    const h = build();
    h.rt().sweepInflight = true;
    await h.loop.liquidationCheck(ADDR);
    await h.loop.liquidationCheck(ADDR);
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.timers.length, 1, "deduped per market");
    assert.ok(h.timers[0].ms >= 250, `delay ${h.timers[0].ms}`);
    assert.equal(h.watch().retries, 1);
    assert.equal(h.watch().checks, 0, "a skipped check is not counted as a check");
    assert.equal(h.loads(), 0, "nothing was read while skipped");
  });

  it("(2) the scheduled callback runs liquidationCheck again (and re-arms the dedupe flag)", async () => {
    const h = build();
    h.rt().sweepInflight = true;
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.timers.length, 1);
    // the round finishes, time passes; the callback now runs a real (non-skipped) check
    h.rt().sweepInflight = false;
    h.now.t += 5_000;
    h.timers[0].f();
    await new Promise((r) => setImmediate(r)); // the callback fires the async check without awaiting it
    assert.equal(h.watch().checks, 1, "the retry ran a check");
    assert.equal(h.loads(), 1);
    assert.equal(h.rt().liqCheckRetryPending, false);
    assert.equal(h.timers.length, 1, "a check that ran schedules no further retry");
    // still in flight when the callback fires: it skips again and arms exactly one more retry
    h.rt().sweepInflight = true;
    h.now.t += 5_000;
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.timers.length, 2);
    h.timers[1].f();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.timers.length, 3, "the flag was cleared by the callback, so the re-skip re-arms once");
    assert.equal(h.watch().retries, 3);
  });

  it("(3) inside the rate limit: a retry for the REMAINING time", async () => {
    const h = build();
    await h.loop.liquidationCheck(ADDR); // runs (not skipped), stamps lastLiqCheckAtMs
    assert.equal(h.watch().checks, 1);
    assert.equal(h.timers.length, 0);
    h.now.t += 500; // 500 ms later: 1,500 ms of the 2,000 ms limit remain
    await h.loop.liquidationCheck(ADDR);
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, MIN_MS - 500);
    assert.equal(h.watch().retries, 1);
    assert.equal(h.watch().checks, 1, "the skipped calls did not run a check");
  });

  it("(3b) a custom KEEPER_V22_LIQ_WATCH_MIN_MS sets the remaining time; a tiny remainder is floored at 250 ms", async () => {
    process.env.KEEPER_V22_LIQ_WATCH_MIN_MS = "10000";
    const h = build();
    await h.loop.liquidationCheck(ADDR);
    h.now.t += 4_000;
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.timers[0].ms, 6_000);
    const g = build();
    process.env.KEEPER_V22_LIQ_WATCH_MIN_MS = "2000";
    await g.loop.liquidationCheck(ADDR);
    g.now.t += 1_900; // 100 ms remain
    await g.loop.liquidationCheck(ADDR);
    assert.equal(g.timers[0].ms, 250);
  });

  it("(4) negative control: a check that is NOT skipped schedules nothing", async () => {
    const h = build();
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.timers.length, 0);
    assert.equal(h.watch().retries, 0);
    assert.equal(h.watch().checks, 1);
    h.now.t += MIN_MS; // exactly at the limit is not inside it
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.timers.length, 0);
    assert.equal(h.watch().checks, 2);
  });

  it("(4b) negative control: liquidate flag off, or an unknown market: no check, no retry", async () => {
    const off = build({ liquidate: false });
    off.rt().sweepInflight = true;
    await off.loop.liquidationCheck(ADDR);
    assert.equal(off.timers.length, 0);
    const h = build();
    resetKnownV22Markets();
    h.rt().sweepInflight = true;
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.timers.length, 0);
  });
});
