/**
 * J12 r3 (round-2 finding 4): the liquidation watch's read budget in V22Loop.liquidationCheck.
 *  (i)   a counterparty inside the pad but NOT liquidatable, margins unchanged, no price move, a check every 2 s for 60 s:
 *        <= 7 rounds (one per LIQ_WATCH_CANDIDATE_REPEAT_MS) and <= 13 getProgramAccounts reads (one per 5 s);
 *        /health liquidationWatch.positionedReads == the reads the fake connection actually served.
 *  (ii)  a price move >= pad/2 runs a round with a FRESH positioned read (an account added to the chain after the last read is seen).
 *  (iii) a liquidatable account (pad 0) always runs, the 10 s floor never holds it.
 * The fake round does what V22Loop.runRoundFor does to the positioned cache: positionedFor(), then positionedCache = null.
 * No network, injected clock.
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/v22/liq-watch-budget-r3.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { parsePortfolioV17 } from "@percolatorct/sdk";
import { WRAPPER_PROGRAM_ID } from "../../program-ids.ts";
import { LIQ_WATCH_CANDIDATE_REPEAT_MS, V22Loop, liqWatchPositionedMaxAgeMs } from "./loop.ts";
import { v22FlagsFromEnv } from "./flags.ts";
import { loadV22Market } from "./market.ts";
import { atOrBelowMaintenance, marginOf, readMarginParams } from "./liquidation.ts";
import { riskSnapOf } from "../positioned-refresh.ts";
import { markV22Market, resetKnownV22Markets } from "./settle-pairing.ts";
import { fakeLoopConn, key, portfolioBytes, registryBytes, v22MarketBytes } from "./test-helpers.ts";
import { layoutById, engineSlotBase, v22LayerFor } from "../market-layout.ts";

const MARKET = key(900);
const ADDR = MARKET.toBase58();
const LP = key(901);
const L = layoutById("v2.2-b");
const V = v22LayerFor(L)!;
const REF = 1_000_000n;
const PAD = 500;
const STEP = 2_000;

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
const cp = (n: number, capital: bigint) => ({ pubkey: key(n), data: portfolioBytes({ owner: key(n + 50), capital, legs: [{ side: 0, basis: 1_000_000_000n }] }) });
/** inside the 500 bps pad, above maintenance: equity between requirement and requirement + 5 % of notional */
const IN_PAD_CAPITAL = 120_000_000n;
const IN_PAD = () => cp(1, IN_PAD_CAPITAL);
const UNDERWATER = () => cp(1, 0n);
const HEALTHY = (n = 2) => cp(n, 1_000_000_000_000n);

const clock = { t: 1_000_000 };

function build(chain: Array<{ pubkey: ReturnType<typeof key>; data: Uint8Array }>, price = REF, raw = REF) {
  const opts = { market: market(price, raw), registry: registryBytes({ bound: true, ext: true, bond: false }), portfolios: chain, lpAccount: lpAcct };
  const f = fakeLoopConn(opts);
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
  type RT = { positionedCache: { at: number; value: unknown } | null; liqRefPriceE6: bigint | null };
  const rt = () => (loop as unknown as { rtFor(a: string): RT }).rtFor(ADDR);
  const seenByRound: string[][] = [];
  let roundCalls = 0;
  (loop as unknown as { runRoundFor: unknown }).runRoundFor = async (_c: unknown, entry: { marketAddress: string; label: string; lpPortfolio?: string }) => {
    roundCalls++;
    const load = await loadV22Market(f.conn as never, entry, WRAPPER_PROGRAM_ID);
    if (!load.ok) return false;
    const pos = await (loop as unknown as { positionedFor(c: unknown, r: unknown): Promise<{ counterparties: Array<{ pubkey: { toBase58(): string } }> } | null> }).positionedFor(load.ctx, rt());
    seenByRound.push((pos?.counterparties ?? []).map((c) => c.pubkey.toBase58()));
    rt().positionedCache = null; // the real round: "positions changed"
    return true;
  };
  const watch = () =>
    (loop.healthFields() as { liquidationWatch: { checks: number; rounds: number; byCandidate: number; byMove: number; positionedReads: number; watchReads: number; candidateRepeatsSkipped: number } }).liquidationWatch;
  return { loop, f, opts, rt, watch, rounds: () => roundCalls, seenByRound };
}

let saved: string | undefined;
let savedAge: string | undefined;
beforeEach(() => {
  saved = process.env.KEEPER_V22_LIQ_WATCH_MIN_MS;
  savedAge = process.env.KEEPER_V22_LIQ_WATCH_POSITIONED_MAX_AGE_MS;
  delete process.env.KEEPER_V22_LIQ_WATCH_MIN_MS;
  delete process.env.KEEPER_V22_LIQ_WATCH_POSITIONED_MAX_AGE_MS;
  clock.t = 1_000_000;
  resetKnownV22Markets();
  markV22Market(ADDR);
});
afterEach(() => {
  if (saved === undefined) delete process.env.KEEPER_V22_LIQ_WATCH_MIN_MS;
  else process.env.KEEPER_V22_LIQ_WATCH_MIN_MS = saved;
  if (savedAge === undefined) delete process.env.KEEPER_V22_LIQ_WATCH_POSITIONED_MAX_AGE_MS;
  else process.env.KEEPER_V22_LIQ_WATCH_POSITIONED_MAX_AGE_MS = savedAge;
  resetKnownV22Markets();
});

describe("J12 r3 liq-watch budget: premises", () => {
  it("defaults: positioned max age 5000 ms, candidate repeat floor 10000 ms", () => {
    assert.equal(liqWatchPositionedMaxAgeMs({}), 5_000);
    assert.equal(LIQ_WATCH_CANDIDATE_REPEAT_MS, 10_000);
  });

  it("the fixtures: IN_PAD is a candidate at pad 500 but NOT liquidatable (pad 0); UNDERWATER is liquidatable", () => {
    const params = readMarginParams(market(REF, REF), L, 1)!;
    assert.ok(params);
    const m = (c: { data: Uint8Array }) => marginOf(riskSnapOf(parsePortfolioV17(c.data)), params);
    assert.equal(atOrBelowMaintenance(m(IN_PAD()), PAD), true, "inside the pad");
    assert.equal(atOrBelowMaintenance(m(IN_PAD()), 0), false, "not liquidatable");
    assert.equal(atOrBelowMaintenance(m(UNDERWATER()), 0), true);
    assert.equal(atOrBelowMaintenance(m(HEALTHY()), PAD), false, "healthy is no candidate");
  });
});

describe("J12 r3 liq-watch budget (i): in-pad, not liquidatable, unchanged margins, no price move", () => {
  it("a check every 2 s for 60 s: <= 7 rounds, <= 13 getProgramAccounts reads, /health positionedReads == reads served", async () => {
    const h = build([IN_PAD()]);
    const checks = 60_000 / STEP + 1; // t = 0, 2, ..., 60 s
    for (let i = 0; i < checks; i++) {
      await h.loop.liquidationCheck(ADDR);
      clock.t += STEP;
    }
    const w = h.watch();
    assert.equal(w.checks, checks, "every check ran (not rate-limited)");
    assert.ok(h.rounds() >= 1, "the candidate does get a round");
    assert.ok(h.rounds() <= 7, `rounds ${h.rounds()} <= 7 (one per 10 s)`);
    assert.ok(h.f.progCalls.length <= 13, `getProgramAccounts ${h.f.progCalls.length} <= 13 (one per 5 s)`);
    assert.equal(w.positionedReads, h.f.progCalls.length, "positionedReads counts every positioned read actually made");
    assert.equal(w.rounds, h.rounds());
    assert.equal(w.candidateRepeatsSkipped, checks - h.rounds(), "every other check was a skipped repeat");
    assert.equal(w.byMove, 0);
  });

  it("exact schedule: rounds at 0, 10, 20 ... 60 s (7); reads every 6 s step (0, 6, 12 ... 60 s) = 11, all by the watch or its round", async () => {
    const h = build([IN_PAD()]);
    const roundAt: number[] = [];
    const t0 = clock.t;
    let prev = 0;
    for (let i = 0; i <= 30; i++) {
      await h.loop.liquidationCheck(ADDR);
      if (h.rounds() > prev) roundAt.push((clock.t - t0) / 1000);
      prev = h.rounds();
      clock.t += STEP;
    }
    assert.deepEqual(roundAt, [0, 10, 20, 30, 40, 50, 60]);
    assert.equal(h.f.progCalls.length, 11);
    assert.equal(h.watch().positionedReads, 11);
  });

  it("control: a margin change on the in-pad account (a new candidate signature) runs a round inside the 10 s floor", async () => {
    const h = build([IN_PAD()]);
    await h.loop.liquidationCheck(ADDR); // t0: round 1
    assert.equal(h.rounds(), 1);
    h.opts.portfolios = [cp(1, IN_PAD_CAPITAL + 1_000_000n)]; // still in pad, different equity
    clock.t += 6_000; // positioned age 6 s > 5 s: re-read sees the new margin; < 10 s floor
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 2, "changed margin is not held by the floor");
  });
});

describe("J12 r3 liq-watch budget (ii): a price move >= pad/2 reads fresh", () => {
  const MOVED = REF + (REF * 300n) / 10_000n; // 300 bps >= pad/2 = 250

  it("an account added to the chain after the last read is seen by the move round (a fresh positioned read)", async () => {
    const h = build([HEALTHY(2)]);
    h.rt().liqRefPriceE6 = REF;
    await h.loop.liquidationCheck(ADDR); // t0: reads once, no candidate, no move
    assert.equal(h.f.progCalls.length, 1);
    assert.equal(h.rounds(), 0);
    h.opts.portfolios = [HEALTHY(2), HEALTHY(5)]; // opened after the last read
    h.opts.market = market(REF, MOVED);
    clock.t += STEP; // positioned set is 2 s old: the watch itself would reuse it
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 1, "round by move");
    assert.equal(h.watch().byMove, 1);
    assert.equal(h.f.progCalls.length, 2, "the move round re-read the positioned set");
    assert.ok(h.seenByRound[0].includes(key(5).toBase58()), `the round saw the new counterparty: ${h.seenByRound[0]}`);
    assert.equal(h.watch().positionedReads, 2);
  });

  it("control: same chain change, NO price move -> no round and no re-read (the set is 2 s old)", async () => {
    const h = build([HEALTHY(2)]);
    h.rt().liqRefPriceE6 = REF;
    await h.loop.liquidationCheck(ADDR);
    h.opts.portfolios = [HEALTHY(2), HEALTHY(5)];
    clock.t += STEP;
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 0);
    assert.equal(h.f.progCalls.length, 1);
  });

  it("a move round inside the 10 s candidate floor still runs (a move is never held), and each reads fresh", async () => {
    const h = build([IN_PAD()]);
    h.rt().liqRefPriceE6 = REF;
    await h.loop.liquidationCheck(ADDR); // candidate round at t0
    assert.equal(h.rounds(), 1);
    h.opts.market = market(REF, MOVED);
    clock.t += STEP;
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 2, "move inside the floor window");
    assert.equal(h.watch().byCandidate + h.watch().byMove, 2);
    assert.equal(h.f.progCalls.length, 2, "and the move round read fresh");
  });
});

describe("J12 r3 liq-watch budget (iii): a liquidatable account (pad 0) is never held by the 10 s floor", () => {
  it("unchanged underwater account, a check every 2 s for 20 s: a round on every check", async () => {
    const h = build([UNDERWATER()]);
    const checks = 20_000 / STEP + 1;
    for (let i = 0; i < checks; i++) {
      await h.loop.liquidationCheck(ADDR);
      clock.t += STEP;
    }
    assert.equal(h.rounds(), checks, "every check ran a round");
    assert.equal(h.watch().candidateRepeatsSkipped, 0);
    assert.equal(h.watch().byCandidate, checks);
  });

  it("an in-pad account that becomes liquidatable runs at the first read that sees it, inside the 10 s floor of the previous round", async () => {
    const h = build([IN_PAD()]);
    await h.loop.liquidationCheck(ADDR); // t0 round 1
    h.opts.portfolios = [UNDERWATER()];
    for (let s = 2; s <= 6; s += 2) {
      clock.t += STEP;
      await h.loop.liquidationCheck(ADDR);
    }
    // t = 6 s: the 5 s positioned budget lapsed, the read sees the underwater account: round 2, 6 s after round 1 (< 10 s)
    assert.equal(h.rounds(), 2);
    // and it keeps running every check while it stays liquidatable
    clock.t += STEP;
    await h.loop.liquidationCheck(ADDR);
    assert.equal(h.rounds(), 3, "t = 8 s: unchanged liquidatable account, still not held");
  });
});
