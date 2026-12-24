/**
 * percolator-prog#852 follow-up (council fundfix-pr852-r2, note 5): the POSITIONED-REFRESH catch-up count
 * (`catchupCrankCount` = floor(gap / dt), used by v22/loop.ts, recovery-cranker.ts and v22/rent.ts) ignored the stops
 * the program now makes at a funding mark pending inside a segment. With a mark pending inside a sub-window gap the
 * count was 0, so the round's accrue crank ended at the pending slot and the refresh behind it was refused 22
 * (`refresh_refused_asset_lags`), reverting the whole transaction; nothing sent a catch-up, so rounds repeated.
 *
 * These tests drive the REAL callers on the real 2xhs v2.2 fixture (5 assets, oracle mode 3, dt 500, funding on) with a
 * pending mark patched in, and compare against an independent model of the program's schedule written here (not the
 * keeper helper). They use existing exports only, so they fail on da7e833c for the right reason.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { bindObservationRegistry, resetMultiAssetState } from "./multi-asset.ts";
import type { MarketEntry } from "./registry.ts";
import { assetSlotsOff, detectLayout, engineSlotBase } from "./market-layout.ts";
import { buildV22MarketCtx } from "./v22/market.ts";
import { rentHeldForCatchup } from "./v22/rent.ts";
import { crankOneMarket, freshCrankMarketState } from "./recovery-cranker.ts";
import { WRAPPER_PROGRAM_ID } from "../program-ids.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (n: string): Uint8Array => new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", `${n}.b64`), "utf8").trim(), "base64"));
const ADDITIONS = JSON.parse(readFileSync(join(here, "..", "..", "registry-additions-v22-multiasset.json"), "utf8")) as { markets: MarketEntry[] };
const M2XHS = "2xhsLP9NLkUMMsCsyzkHM9R1zsVU2V2vDo6v9WuPBzVw";
const LP = "6w14eZR3S4e1AxkWEtruGZ6dRSj2mDaNsWtfcKZ3Dg4W";
const TAKER = "GV86syBheFoAZkCB9EXEHfphAoKJSgQ3dvfwCwiK7QJ4";
const READ_SLOT = 5_000n; // fakeLoopConn's context slot
const DT = 500n; // the fixture's max_accrual_dt_slots
const CRANK_TAG = 5;
const row2xhs = (): MarketEntry => structuredClone(ADDITIONS.markets.find((m) => m.marketAddress === M2XHS)!);

afterEach(() => resetMultiAssetState());

interface AssetPatch {
  /** slots behind the read slot (default 0 = current). */
  lag?: bigint;
  /** a pending funding mark `after` slots past slot_last (+ the EWMA slot `ewmaAfter` slots past it, when re-armed). */
  pending?: { after: bigint; ewmaAfter?: bigint };
  mode?: number;
}

/** The 2xhs fixture with each asset's clock and pending funding mark patched. */
function market(patch: Record<number, AssetPatch>): Uint8Array {
  const m = new Uint8Array(fx("k6-2xhs-market-v22"));
  const det = detectLayout(m);
  assert.ok(det.known);
  const dv = new DataView(m.buffer);
  for (let i = 0; i < 5; i++) {
    const p = patch[i] ?? {};
    const slotLast = READ_SLOT - (p.lag ?? 0n);
    dv.setBigUint64(engineSlotBase(det.layout, i) + det.layout.asset.slotLast, slotLast, true);
    const prof = assetSlotsOff(det.layout) + i * det.layout.slotStride;
    m[prof] = p.mode ?? 3;
    dv.setBigUint64(prof + 176, slotLast + (p.pending?.ewmaAfter ?? 0n), true); // mark_ewma_last_slot
    dv.setBigUint64(prof + 440, p.pending ? 1_200_000n : 0n, true); // funding_mark_pending_e6
    dv.setBigUint64(prof + 448, p.pending ? slotLast + p.pending.after : 0n, true); // funding_mark_pending_slot
  }
  return m;
}

/**
 * Independent model of the program for one asset: catch-up cranks to send before the accrual crank of a tx that lands at
 * read + 1. One call advances min(dt, lag) and ends early at a pending-mark slot strictly inside it (prog
 * `crank_single_segment_end_slot_view`); the accrual crank is the call that reaches the landing slot with no stop inside.
 */
function modelCatchups(lag: bigint, stops: bigint[]): number {
  const land = READ_SLOT + 1n;
  let slot = READ_SLOT - lag;
  let n = 0;
  for (;;) {
    const end = slot + DT < land ? slot + DT : land;
    const stop = stops.find((s) => s > slot && s < end);
    if (end === land && stop === undefined) return n;
    slot = stop ?? end;
    n++;
  }
}

const portfolios = () => [
  { pubkey: new PublicKey(LP), data: fx("k6-2xhs-lp-6w14eZR3-v22") },
  { pubkey: new PublicKey(TAKER), data: fx("k6-2xhs-taker-GV86syBh-v22") },
];

async function delegate(data: Uint8Array | ((sentCount: number) => Uint8Array)) {
  const { V22Loop } = await import("./v22/loop.ts");
  const { v22FlagsFromEnv } = await import("./v22/flags.ts");
  const { fakeLoopConn } = await import("./v22/test-helpers.ts");
  const row = row2xhs();
  bindObservationRegistry(() => [row]);
  // eslint-disable-next-line prefer-const
  let f: ReturnType<typeof fakeLoopConn>;
  const o = { get market() { return typeof data === "function" ? data(f ? f.sent.length : 0) : data; }, portfolios: portfolios() };
  f = fakeLoopConn(o as never);
  const logs: string[] = [];
  const loop = new V22Loop({ conn: f.conn as never, keeper: Keypair.generate(), programId: WRAPPER_PROGRAM_ID, markets: () => [row], flags: v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_SWEEP: "on" }), dryRun: false, log: (s) => logs.push(s) });
  const handled = await loop.sweepDelegate({ conn: f.conn as never, keeper: Keypair.generate(), entry: row, marketData: new Uint8Array(), slot: Number(READ_SLOT), dryRun: false } as never);
  const catchup = logs.map((l) => /\[v22\]\[catchup\].*: (\d+) catch-up crank\(s\)/.exec(l)).find((x) => x);
  return { handled, sims: f.sims, sent: f.sent, logs, catchupSent: catchup ? Number(catchup[1]) : 0 };
}

describe("v22 loop: catch-up cranks count the program's pending-mark stops (loop.ts catchupCrankCount)", () => {
  it("model sanity: sub-window gap, mark pending inside: 1; no mark: 0; two boundaries: 2 (prog fundfix_1, _7)", () => {
    assert.equal(modelCatchups(120n, [READ_SLOT - 120n + 2n]), 1);
    assert.equal(modelCatchups(120n, []), 0);
    assert.equal(modelCatchups(120n, [READ_SLOT - 120n + 2n, READ_SLOT - 120n + 5n]), 2);
    assert.equal(modelCatchups(2_600n, []), 5);
  });

  it("120 slots behind (inside the 500-slot window) with a mark pending at +2: ONE catch-up crank on every asset, no settle round (red: the old count is 0 and the round's refresh is refused 22)", async () => {
    const r = await delegate(market({ 0: { lag: 120n, pending: { after: 2n } }, 1: { lag: 120n }, 2: { lag: 120n }, 3: { lag: 120n }, 4: { lag: 120n } }));
    assert.equal(r.handled, true);
    assert.equal(r.catchupSent, modelCatchups(120n, [READ_SLOT - 120n + 2n]), r.logs.join("\n"));
    assert.equal(r.catchupSent, 1);
    assert.ok(r.sent.length >= 1 && r.sent.every((s) => s.tags.every((t) => t === CRANK_TAG) && s.tags.length === 1), "one observe crank, no refresh behind it");
  });

  it("the stop of ANY observed asset counts: asset 3 has the pending mark, asset 0 is plain (the count is the maximum over assets)", async () => {
    const r = await delegate(market({ 0: { lag: 120n }, 1: { lag: 120n }, 2: { lag: 120n }, 3: { lag: 120n, pending: { after: 7n } }, 4: { lag: 120n } }));
    assert.equal(r.catchupSent, 1, r.logs.join("\n"));
  });

  it("two boundaries (pending + a re-armed EWMA slot): two catch-up cranks", async () => {
    const r = await delegate(market({ 0: { lag: 120n, pending: { after: 2n, ewmaAfter: 5n } }, 1: { lag: 120n }, 2: { lag: 120n }, 3: { lag: 120n }, 4: { lag: 120n } }));
    assert.equal(r.catchupSent, modelCatchups(120n, [READ_SLOT - 120n + 2n, READ_SLOT - 120n + 5n]), r.logs.join("\n"));
    assert.equal(r.catchupSent, 2);
  });

  it("a window or more behind AND a mark pending: floor(gap/dt) plus the stop (2,600 behind, 5 -> 6)", async () => {
    const r = await delegate(market({ 0: { lag: 2_600n, pending: { after: 2n } }, 1: { lag: 2_600n }, 2: { lag: 2_600n }, 3: { lag: 2_600n }, 4: { lag: 2_600n } }));
    assert.equal(r.catchupSent, modelCatchups(2_600n, [READ_SLOT - 2_600n + 2n]), r.logs.join("\n"));
    assert.equal(r.catchupSent, 6);
  });

  it("controls (green before and after): no pending mark / a mark behind slot_last / manual oracle mode: still no catch-up inside one window", async () => {
    const lagged = { lag: 120n };
    for (const patch of [
      { 0: lagged, 1: lagged, 2: lagged, 3: lagged, 4: lagged },
      { 0: { lag: 120n, pending: { after: -5n } }, 1: lagged, 2: lagged, 3: lagged, 4: lagged },
      { 0: { lag: 120n, mode: 0, pending: { after: 2n } }, 1: lagged, 2: lagged, 3: lagged, 4: lagged },
    ] as Array<Record<number, AssetPatch>>) {
      const r = await delegate(market(patch));
      assert.equal(r.catchupSent, 0, r.logs.join("\n"));
    }
  });
});

describe("v22 loop: a catch-up that only crosses a pending mark does not starve the round", () => {
  const behind = (extra: Record<number, AssetPatch> = {}) => market({ 0: { lag: 120n, pending: { after: 2n } }, 1: { lag: 120n }, 2: { lag: 120n }, 3: { lag: 120n }, 4: { lag: 120n }, ...extra });
  const committed = () => market({});
  it("the catch-up lands, the market is re-read and the SAME cycle runs the round (red: the cycle ended after the catch-up, the next one met a fresh push)", async () => {
    const r = await delegate((sent) => (sent > 0 ? committed() : behind()));
    assert.equal(r.handled, true);
    assert.ok(r.sent.length >= 2, `catch-up AND round expected, got ${r.sent.length}: ${r.logs.join("\n")}`);
    assert.deepEqual(r.sent[0].tags, [CRANK_TAG], "first: the one catch-up crank");
    assert.ok(r.sent.slice(1).some((s) => s.tags.length >= 2), "then the paired round (counterparty observe + LP refresh)");
  });
  it("a fresh push each time keeps a stop in the gap: bounded, never a loop (<= 3 catch-up txs per cycle)", async () => {
    const r = await delegate(() => behind());
    assert.equal(r.handled, true);
    assert.ok(r.sent.length >= 1 && r.sent.length <= 3, `${r.sent.length} sends`);
    assert.ok(r.sent.every((s) => s.tags.length === 1 && s.tags[0] === CRANK_TAG), "catch-up cranks only while a stop keeps appearing");
  });
});

describe("rentHeldForCatchup (v22/rent.ts): a tag-106 segment also ends at the pending mark", () => {
  const ctxFor = (data: Uint8Array) => {
    const load = buildV22MarketCtx({ marketAddress: M2XHS, label: "T", programId: WRAPPER_PROGRAM_ID, data, readSlot: Number(READ_SLOT), registryData: null, vaultLpStateData: null });
    assert.ok(load.ok, load.ok ? "" : load.detail);
    return load.ctx;
  };
  it("sub-window gap + mark pending: held (red: the old count is 0); same gap without the mark: not held", () => {
    bindObservationRegistry(() => [row2xhs()]);
    const withMark = market({ 0: { lag: 120n, pending: { after: 2n } }, 1: { lag: 120n }, 2: { lag: 120n }, 3: { lag: 120n }, 4: { lag: 120n } });
    const without = market({ 0: { lag: 120n }, 1: { lag: 120n }, 2: { lag: 120n }, 3: { lag: 120n }, 4: { lag: 120n } });
    assert.equal(rentHeldForCatchup(ctxFor(withMark)), true);
    assert.equal(rentHeldForCatchup(ctxFor(without)), false);
  });
});

describe("legacy cranker (recovery-cranker.ts catchupCrankCount): the planned catch-up count", () => {
  async function dryRunCatchup(data: Uint8Array): Promise<number> {
    bindObservationRegistry(() => [row2xhs()]);
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    try {
      const { fakeLoopConn } = await import("./v22/test-helpers.ts");
      const f = fakeLoopConn({ market: data, portfolios: portfolios() });
      const entry = { marketAddress: M2XHS, label: "T/2xhs", lpPortfolio: LP };
      await crankOneMarket(f.conn as never, Keypair.generate(), entry, freshCrankMarketState(), true, { value: { data: Buffer.from(data), owner: new PublicKey(WRAPPER_PROGRAM_ID), lamports: 1, executable: false, rentEpoch: 0 }, context: { slot: Number(READ_SLOT) } } as never);
    } finally {
      console.log = orig;
    }
    const m = lines.map((l) => /DRY-RUN\].*catchup=(\d+)/.exec(l)).find((x) => x);
    assert.ok(m, `no DRY-RUN line:\n${lines.join("\n")}`);
    return Number(m[1]);
  }
  it("sub-window gap + a mark pending: 1 catch-up crank before the accrual (red: 0, the refresh behind the accrual is refused 22); no mark: 0", async () => {
    const withMark = market({ 0: { lag: 120n, pending: { after: 2n } }, 1: { lag: 120n }, 2: { lag: 120n }, 3: { lag: 120n }, 4: { lag: 120n } });
    const without = market({ 0: { lag: 120n }, 1: { lag: 120n }, 2: { lag: 120n }, 3: { lag: 120n }, 4: { lag: 120n } });
    assert.equal(await dryRunCatchup(withMark), 1);
    assert.equal(await dryRunCatchup(without), 0);
  });
});
