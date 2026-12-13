/**
 * percolator-prog#852: an observe-crank segment ends at a funding mark that activates strictly inside it, so the clock
 * keeper's catch-up count ceil(lag / dt) can be up to 2 short on AUTH_MARK / EWMA / hybrid markets. The count must be
 * exact, not padded: a crank at slot_last == now is refused 22 (prog tests/fundfix_crank_pending_mark.rs fundfix_6).
 * Expected counts are the ones the program returns there (fundfix_1..5: 2,2,2,2,1 calls; fundfix_7: 3 calls).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { catchupCranksFor, crankStopsOf, decodeCommitView, observeCrankCalls } from "./commit-crank.ts";
import type { CommitView } from "./commit-crank.ts";
import { assetSlotsOff, detectLayout } from "./market-layout.ts";

const here = dirname(fileURLToPath(import.meta.url));
const V22 = new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "k6-2xhs-market-v22.b64"), "utf8").trim(), "base64"));
const L = (() => {
  const det = detectLayout(V22);
  assert.ok(det.known, "fixture layout");
  return det.layout;
})();
const PROFILE = assetSlotsOff(L);

/** The v2.2 fixture with asset 0 in oracle `mode`, a mark pending `pending` slots after slot_last, the EWMA slot `ewma` after it. */
function market(o: { mode?: number; pending?: bigint | null; ewma?: bigint } = {}): { d: Uint8Array; v: CommitView } {
  const base = decodeCommitView(V22)!;
  const d = new Uint8Array(V22);
  const dv = new DataView(d.buffer);
  d[PROFILE] = o.mode ?? 3;
  dv.setBigUint64(PROFILE + 176, base.slotLast + (o.ewma ?? 0n), true);
  dv.setBigUint64(PROFILE + 440, o.pending === null ? 0n : 1_200_000n, true);
  dv.setBigUint64(PROFILE + 448, o.pending === null ? 0n : base.slotLast + (o.pending ?? 2n), true);
  return { d, v: decodeCommitView(d)! };
}

describe("observeCrankCalls (the program's schedule)", () => {
  it("no stop: ceil(lag / dt); current: 0", () => {
    assert.equal(observeCrankCalls(1n, 31n, 50n, []), 1);
    assert.equal(observeCrankCalls(1n, 502n, 500n, []), 2);
    assert.equal(observeCrankCalls(31n, 31n, 50n, []), 0);
  });
  it("a mark pending strictly inside the segment: +1 (prog fundfix_1..4)", () => {
    assert.equal(observeCrankCalls(1n, 31n, 50n, [2n]), 2);
    assert.equal(observeCrankCalls(1n, 501n, 500n, [2n]), 2);
    assert.equal(observeCrankCalls(1n, 11n, 20n, [2n]), 2);
  });
  it("a mark activating AT now: +0 (prog fundfix_5); a second re-armed boundary: +2 (prog fundfix_7)", () => {
    assert.equal(observeCrankCalls(1n, 11n, 20n, [11n]), 1);
    assert.equal(observeCrankCalls(1n, 31n, 50n, [2n, 5n]), 3);
  });
});

describe("crankStopsOf / decodeCommitView on a v2.2 market (AUTH_MARK pending mark)", () => {
  it("fixture sanity: a v2.2 market decodes and funding is enabled", () => {
    const v = decodeCommitView(V22)!;
    assert.ok(v.slotLast > 0n && v.maxAccrualDtSlots > 10n);
    const sdkFund = market({ pending: 2n }).v.crankStops;
    assert.deepEqual(sdkFund, [v.slotLast + 2n], "max_abs_funding must be non-zero in the fixture");
  });
  it("pending mark inside the lag: one stop; re-armed EWMA slot: two; none pending / manual mode: none", () => {
    const v0 = decodeCommitView(V22)!;
    assert.deepEqual(market({ pending: 2n }).v.crankStops, [v0.slotLast + 2n]);
    assert.deepEqual(market({ pending: 2n, ewma: 5n }).v.crankStops, [v0.slotLast + 2n, v0.slotLast + 5n]);
    assert.deepEqual(market({ pending: null }).v.crankStops, []);
    assert.deepEqual(market({ mode: 0, pending: 2n }).v.crankStops, []);
  });
  it("a mark already behind slot_last, and a non-v2.2 layout, give no stop", () => {
    const v0 = decodeCommitView(V22)!;
    assert.deepEqual(crankStopsOf(V22, { oracleMode: 3, markEwmaLastSlot: 0n, fundingMarkPendingE6: 5n, fundingMarkPendingSlot: v0.slotLast }, v0.slotLast), []);
    assert.deepEqual(crankStopsOf(new Uint8Array(100), { oracleMode: 3, markEwmaLastSlot: 0n, fundingMarkPendingE6: 5n, fundingMarkPendingSlot: 9n }, 1n), []);
  });
});

describe("catchupCranksFor with a pending mark", () => {
  it("lag 90 of a 100-slot window: ceil says 1, the pending mark makes it 2 (red with the old count); two boundaries 3", () => {
    const { v } = market({ pending: 2n });
    const readSlot = v.slotLast + 90n;
    const dt = 100n;
    const fixed = { ...v, maxAccrualDtSlots: dt };
    assert.equal(catchupCranksFor({ ...fixed, crankStops: [] }, readSlot, 60n, 29), 1, "old plan");
    assert.equal(catchupCranksFor(fixed, readSlot, 60n, 29), 2);
    assert.equal(catchupCranksFor({ ...fixed, crankStops: [v.slotLast + 2n, v.slotLast + 5n] }, readSlot, 60n, 29), 3);
  });
  it("a mark activating at the read slot adds nothing; the cap still bounds the count", () => {
    const { v } = market({ pending: 90n });
    assert.equal(catchupCranksFor({ ...v, maxAccrualDtSlots: 100n }, v.slotLast + 90n, 60n, 29), 1);
    const { v: w } = market({ pending: 2n });
    assert.equal(catchupCranksFor({ ...w, maxAccrualDtSlots: 1n }, w.slotLast + 1_000n, 60n, 29), 29);
  });
  it("simulates the program: the planned count reaches now, the old count falls short, one more would be refused", () => {
    const { v } = market({ pending: 2n });
    const dt = 100n;
    const now = v.slotLast + 90n;
    const run = (n: number): { slot: bigint; refused: boolean } => {
      let slot = v.slotLast;
      const p = v.slotLast + 2n;
      for (let i = 0; i < n; i++) {
        if (slot >= now) return { slot, refused: true };
        const end = slot + dt < now ? slot + dt : now;
        slot = p > slot && p < end ? p : end;
      }
      return { slot, refused: false };
    };
    const n = catchupCranksFor({ ...v, maxAccrualDtSlots: dt }, now, 60n, 29);
    assert.deepEqual(run(n), { slot: now, refused: false });
    assert.ok(run(n - 1).slot < now);
    assert.equal(run(n + 1).refused, true);
  });
});
