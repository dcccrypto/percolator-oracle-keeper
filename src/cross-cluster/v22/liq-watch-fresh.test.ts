/**
 * J12 (commit 2205d1c): V22Loop.liquidationCheck
 *  (1) discards a positioned-set cache older than LIQ_WATCH_POSITIONED_MAX_AGE_MS before reading positions, so a position opened
 *      after the cache filled is seen; a younger cache is used as-is;
 *  (2) triggers the round on a move of the committed RAW target (not only P_last) of >= pad/2 bps since liqRefPriceE6.
 * Synthetic market/portfolio bytes behind a fake connection; runRoundFor is replaced by a counter. No network.
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/v22/liq-watch-fresh.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { WRAPPER_PROGRAM_ID } from "../../program-ids.ts";
import { LIQ_WATCH_POSITIONED_MAX_AGE_MS, liqWatchPositionedMaxAgeMs, V22Loop } from "./loop.ts";
// The age used is env-configurable (default 5000, floor 3000); these cases pin the 3000 ms floor explicitly.
process.env.KEEPER_V22_LIQ_WATCH_POSITIONED_MAX_AGE_MS = String(LIQ_WATCH_POSITIONED_MAX_AGE_MS);
import { v22FlagsFromEnv } from "./flags.ts";
import { markV22Market, resetKnownV22Markets } from "./settle-pairing.ts";
import { fakeLoopConn, key, portfolioBytes, registryBytes, v22MarketBytes } from "./test-helpers.ts";
import { layoutById, engineSlotBase, v22LayerFor } from "../market-layout.ts";

const MARKET = key(900);
const ADDR = MARKET.toBase58();
const LP = key(901);
const L = layoutById("v2.2-b");
const V = v22LayerFor(L)!;
const REF = 1_000_000n; // liqRefPriceE6 and P_last, E6
const PAD = 500; // default liquidatePadBps; the move trigger is pad/2 = 250 bps

/** v22MarketBytes with mmr 10 % and the given effective price / raw target (the helper leaves them zero). */
function market(price: bigint, raw: bigint): Uint8Array {
  const b = Buffer.from(v22MarketBytes({ currentSlot: 5000n }));
  b.writeBigUInt64LE(1_000n, L.groupOff + V.margin.maintenanceMarginBps);
  const e = engineSlotBase(L, 0);
  b.writeBigUInt64LE(price, e + L.asset.effectivePrice);
  b.writeBigUInt64LE(raw, e + L.asset.rawOracleTargetPrice);
  b.writeBigUInt64LE(1n << 40n, e + V.assetA.aLong);
  b.writeBigUInt64LE(1n << 40n, e + V.assetA.aShort);
  return new Uint8Array(b);
}
const lpAcct = portfolioBytes({ owner: key(8), capital: 1_000_000_000n, legs: [{ side: 1, basis: 1_000_000n }] });
/** one long counterparty of 1,000,000 base units (notional 1 atom per 1e6 at price 1e6: tiny), capital decides health */
const cp = (n: number, capital: bigint) => ({ pubkey: key(n), data: portfolioBytes({ owner: key(n + 50), capital, legs: [{ side: 0, basis: 1_000_000_000n }] }) });
const UNDERWATER = () => cp(1, 0n);
const HEALTHY = () => cp(2, 1_000_000_000_000n);

const clock = { t: 1_000_000 };
function build(chainPortfolios: Array<{ pubkey: ReturnType<typeof key>; data: Uint8Array }>, price = REF, raw = REF) {
  const f = fakeLoopConn({ market: market(price, raw), registry: registryBytes({ bound: true, ext: true, bond: false }), portfolios: chainPortfolios, lpAccount: lpAcct });
  const loop = new V22Loop({
    conn: f.conn as never,
    keeper: Keypair.generate(),
    programId: WRAPPER_PROGRAM_ID,
    markets: () => [{ marketAddress: ADDR, label: "T/T", lpPortfolio: LP.toBase58() }],
    flags: v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_SWEEP: "on", KEEPER_V22_LIQUIDATE: "on" }),
    dryRun: true,
    now: () => clock.t,
    log: () => {},
    schedule: () => {},
  });
  let roundCalls = 0;
  (loop as unknown as { runRoundFor: unknown }).runRoundFor = async () => void roundCalls++;
  const rt = () => (loop as unknown as { rtFor(a: string): { positionedCache: { at: number; value: unknown } | null; liqRefPriceE6: bigint | null } }).rtFor(ADDR);
  const watch = () => (loop.healthFields() as { liquidationWatch: { checks: number; rounds: number; byCandidate: number; byMove: number } }).liquidationWatch;
  return { loop, f, rt, watch, rounds: () => roundCalls };
}

/** a cached positioned set holding the LP and NO counterparty (what the cache looked like before the position opened) */
const staleSet = () => ({ all: [], counterparties: [], lp: { pubkey: LP, longLegs: 0, shortLegs: 0, isLp: true, lossWeight: 0n }, minLegAbs: new Map(), flatAnchor: null, anchorOverrideRejected: null, lpData: null, undecodable: 0 });

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.KEEPER_V22_LIQ_WATCH_MIN_MS;
  delete process.env.KEEPER_V22_LIQ_WATCH_MIN_MS;
  clock.t = 1_000_000;
  resetKnownV22Markets();
  markV22Market(ADDR);
});
afterEach(() => {
  if (saved === undefined) delete process.env.KEEPER_V22_LIQ_WATCH_MIN_MS;
  else process.env.KEEPER_V22_LIQ_WATCH_MIN_MS = saved;
  resetKnownV22Markets();
});

describe("J12 liquidationCheck: positioned-set freshness", () => {
  it("liqWatchPositionedMaxAgeMs: default 5000, env honoured at >= 3000, below the floor ignored", () => {
    assert.equal(liqWatchPositionedMaxAgeMs({}), 5_000);
    assert.equal(liqWatchPositionedMaxAgeMs({ KEEPER_V22_LIQ_WATCH_POSITIONED_MAX_AGE_MS: "8000" }), 8_000);
    assert.equal(liqWatchPositionedMaxAgeMs({ KEEPER_V22_LIQ_WATCH_POSITIONED_MAX_AGE_MS: "1000" }), 5_000);
  });

  it("the exported floor is 3000 ms", () => {
    assert.equal(LIQ_WATCH_POSITIONED_MAX_AGE_MS, 3_000);
  });

  it("(1) cache older than 3 s with NO counterparty is discarded: the fresh chain read finds the underwater account and the round runs", async () => {
    const h = build([UNDERWATER()]);
    h.rt().positionedCache = { at: clock.t - (LIQ_WATCH_POSITIONED_MAX_AGE_MS + 1), value: staleSet() };
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.f.progCalls.length, 1, "positions were re-read from chain");
    assert.equal(h.rounds(), 1, "round entered");
    assert.equal(h.watch().rounds, 1);
    assert.equal(h.watch().byCandidate, 1);
  });

  it("(1b) negative control: a cache younger than 3 s is used as-is: no chain read, no round", async () => {
    const h = build([UNDERWATER()]);
    h.rt().positionedCache = { at: clock.t - (LIQ_WATCH_POSITIONED_MAX_AGE_MS - 1), value: staleSet() };
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.f.progCalls.length, 0);
    assert.equal(h.rounds(), 0);
    assert.equal(h.watch().checks, 1, "the check itself ran");
    assert.equal(h.watch().rounds, 0);
  });

  it("(1c) boundary: a cache exactly 3000 ms old is still trusted (discard is strictly older)", async () => {
    const h = build([UNDERWATER()]);
    h.rt().positionedCache = { at: clock.t - LIQ_WATCH_POSITIONED_MAX_AGE_MS, value: staleSet() };
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.f.progCalls.length, 0);
    assert.equal(h.rounds(), 0);
  });

  it("(1d) control: the underwater fixture is a real candidate with an empty cache", async () => {
    const h = build([UNDERWATER()]);
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 1);
  });
});

describe("J12 liquidationCheck: move trigger on the raw target", () => {
  const withRef = (price: bigint, raw: bigint) => {
    const h = build([HEALTHY()], price, raw);
    h.rt().liqRefPriceE6 = REF;
    return h;
  };
  const bump = (bps: bigint) => REF + (REF * bps) / 10_000n;

  it("premise: the healthy counterparty is no candidate; no move, no round", async () => {
    const h = withRef(REF, REF);
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.watch().checks, 1);
    assert.equal(h.rounds(), 0);
  });

  it("(2) raw target moved 300 bps (>= pad/2 = 250) while P_last did not: round by move", async () => {
    const h = withRef(REF, bump(300n));
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 1);
    assert.equal(h.watch().byMove, 1);
    assert.equal(h.watch().byCandidate, 0);
  });

  it("(2b) raw target moved exactly pad/2 = 250 bps: round (>=)", async () => {
    const h = withRef(REF, bump(BigInt(PAD / 2)));
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 1);
  });

  it("(2c) raw target DOWN 300 bps (absolute move): round", async () => {
    const h = withRef(REF, REF - (REF * 300n) / 10_000n);
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 1);
  });

  it("(2d) negative control: both P_last and raw target moved < pad/2 (200 bps): no round", async () => {
    const h = withRef(bump(200n), bump(200n));
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.watch().checks, 1);
    assert.equal(h.rounds(), 0);
  });

  it("(2e) control: P_last moved 300 bps while raw did not: still a round (previous behaviour kept)", async () => {
    const h = withRef(bump(300n), REF);
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 1);
  });
});

describe("J12 liquidation targets: screen ends a healthy target; a dry-run round never ends a target by omission", () => {
  const targets = (h: ReturnType<typeof build>) => (h.loop as unknown as { liqTargets: { health(n: number): { open: Array<{ portfolio: string }> } } }).liqTargets.health(clock.t).open;

  it("the pad-0 screen opens a target for an underwater account, and ends it once the SAME account reads healthy", async () => {
    const h = build([UNDERWATER()]);
    await h.loop.liquidationCheck(ADDR);
    assert.equal(targets(h).length, 1, "target opened by the screen");
    // the account is topped up on chain (same pubkey, healthy bytes): the next check ends the target
    const healed = { pubkey: key(1), data: portfolioBytes({ owner: key(51), capital: 1_000_000_000_000n, legs: [{ side: 0, basis: 1_000_000_000n }] }) };
    const h2 = build([healed]);
    (h2.loop as unknown as { liqTargets: unknown }).liqTargets = (h.loop as unknown as { liqTargets: unknown }).liqTargets; // same watch, new chain view
    clock.t += 6_000; // positioned cache older than the 5 s default
    await h2.loop.liquidationCheck(ADDR);
    assert.equal(targets(h2).length, 0, "ended by the healthy screen");
  });

  it("negative control: a still-underwater account keeps its target (and its first-seen age) across checks", async () => {
    const h = build([UNDERWATER()]);
    await h.loop.liquidationCheck(ADDR);
    clock.t += 6_000;
    await h.loop.liquidationCheck(ADDR);
    const open = (h.loop as unknown as { liqTargets: { health(n: number): { open: Array<{ ageMs: number }> } } }).liqTargets.health(clock.t).open;
    assert.equal(open.length, 1);
    assert.ok(open[0].ageMs >= 6_000, "first-seen time kept");
  });

  it("dry-run recordRound: a round that recorded nothing does NOT end an open target (it measured, but dry sends/records nothing)", () => {
    const h = build([UNDERWATER()]);
    const watch = (h.loop as unknown as { liqTargets: { noteLiquidatable(m: string, l: string, p: string, n: number): void; health(n: number): { open: unknown[] } } }).liqTargets;
    watch.noteLiquidatable(ADDR, "T/T", key(1).toBase58(), clock.t);
    const ctx = { marketAddress: ADDR, label: "T/T", data: market(REF, REF), layout: L, slots: 1 } as never;
    const res = { liq: [], settled: [key(1).toBase58()], plan: { paired: true, txs: [] }, missing: [], pruned: 0, gapSlots: null, abandoned: null, merged: false, lpSettled: true } as never;
    const rt = (h.loop as unknown as { rtFor(a: string): unknown }).rtFor(ADDR);
    (h.loop as unknown as { recordRound(...a: unknown[]): void }).recordRound(ctx, rt, res, { counterparties: [] } as never, false);
    assert.equal(watch.health(clock.t).open.length, 1, "dry-run: still open");
  });
});
