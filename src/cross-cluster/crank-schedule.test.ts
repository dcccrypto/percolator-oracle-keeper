/**
 * crank-schedule.ts: the program's observe-crank schedule (percolator-prog#852), shared by the clock keeper and the
 * positioned-refresh catch-up. The reference below is a step-by-step model of prog `crank_single_segment_end_slot_view`
 * (one call = one segment; stop strictly inside it ends the call there), written independently of the helper.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assetCrankStops, catchupCranksBeforeAccrual, observeCrankCalls } from "./crank-schedule.ts";
import { catchupCrankCount, catchupCrankCountFor, decodeMarketRefreshState, MAX_CATCHUP_CRANKS } from "./positioned-refresh.ts";
import { decodeMarketRefreshStateFor } from "./multi-asset.ts";
import { assetSlotsOff, detectLayout } from "./market-layout.ts";

const here = dirname(fileURLToPath(import.meta.url));
const V22 = new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "k6-2xhs-market-v22.b64"), "utf8").trim(), "base64"));

/** One program call at clock `slot` toward `now`: the slot it ends at. */
function programCall(slot: bigint, now: bigint, dt: bigint, stops: bigint[]): bigint {
  const end = slot + dt < now ? slot + dt : now;
  const stop = stops.find((s) => s > slot && s < end);
  return stop ?? end;
}
function naiveCalls(slotLast: bigint, now: bigint, dt: bigint, stops: bigint[]): number {
  let slot = slotLast;
  let n = 0;
  while (slot < now) {
    slot = programCall(slot, now, dt, stops);
    n++;
  }
  return n;
}

/** Tiny deterministic PRNG (no Math.random: reproducible failures). */
function rng(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

describe("observeCrankCalls equals the step-by-step program model (O(stops), not O(lag / dt))", () => {
  it("5,000 random cases: lag 0..400, dt 1..60, 0..2 stops anywhere (before, inside, on a window edge, at now, past now)", () => {
    const r = rng(852);
    for (let k = 0; k < 5_000; k++) {
      const slotLast = BigInt(Math.floor(r() * 50));
      const now = slotLast + BigInt(Math.floor(r() * 400));
      const dt = BigInt(1 + Math.floor(r() * 60));
      const nStops = Math.floor(r() * 3);
      const stops = Array.from({ length: nStops }, () => slotLast - 5n + BigInt(Math.floor(r() * 420))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      assert.equal(observeCrankCalls(slotLast, now, dt, stops), naiveCalls(slotLast, now, dt, stops), `slotLast ${slotLast} now ${now} dt ${dt} stops ${stops}`);
    }
  });
  it("a huge lag with dt 1 returns at once (the loop is over stops)", () => {
    const t0 = Date.now();
    assert.equal(observeCrankCalls(0n, 10n ** 12n, 1n, [5n, 9n]), 10 ** 12);
    assert.ok(Date.now() - t0 < 100);
    // with dt 1 every stop is on a window edge (never strictly inside): exactly `lag` calls
    assert.equal(observeCrankCalls(0n, 1_000_000n, 1n, [5n, 9n]), 1_000_000);
  });
  it("prog fundfix_1..7 counts", () => {
    assert.equal(observeCrankCalls(1n, 31n, 50n, [2n]), 2);
    assert.equal(observeCrankCalls(1n, 501n, 500n, [2n]), 2);
    assert.equal(observeCrankCalls(1n, 11n, 20n, [11n]), 1);
    assert.equal(observeCrankCalls(1n, 31n, 50n, [2n, 5n]), 3);
  });
});

describe("catchupCranksBeforeAccrual: the accrual crank is the last call and reaches the landing slot", () => {
  it("equals the old floor(gap / dt) when no asset has a stop (the count the keeper always used)", () => {
    for (const [gap, dt] of [[0n, 100n], [1n, 100n], [99n, 100n], [100n, 100n], [101n, 100n], [2683n, 100n], [737n, 500n], [499n, 500n], [500n, 500n]] as const) {
      assert.equal(catchupCranksBeforeAccrual([{ slotLast: 1_000n, stops: [] }], 1_000n + gap, dt), Number(gap / dt), `gap ${gap} dt ${dt}`);
    }
  });
  it("replays the program: n catch-up calls, then ONE call at the landing slot (read + 1) reaches it with no stop inside, never refused", () => {
    const r = rng(7);
    for (let k = 0; k < 3_000; k++) {
      const slotLast = BigInt(Math.floor(r() * 50));
      const read = slotLast + BigInt(Math.floor(r() * 300));
      const dt = BigInt(1 + Math.floor(r() * 80));
      const stops = Array.from({ length: Math.floor(r() * 3) }, () => slotLast + 1n + BigInt(Math.floor(r() * Number(read - slotLast + 1n)))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const n = catchupCranksBeforeAccrual([{ slotLast, stops }], read, dt);
      const land = read + 1n;
      let slot = slotLast;
      for (let i = 0; i < n; i++) {
        assert.ok(slot < land, "a catch-up call at the clock would be refused 22");
        slot = programCall(slot, land, dt, stops);
      }
      assert.ok(slot < land, "the accrual call would be refused 22 (nothing to accrue)");
      assert.equal(programCall(slot, land, dt, stops), land, `slotLast ${slotLast} read ${read} dt ${dt} stops ${stops}: the accrual call must reach the landing slot`);
      if (n > 0) {
        // one catch-up fewer would leave the accrual call short of the landing slot (its refreshes refused 22)
        let s2 = slotLast;
        for (let i = 0; i < n - 1; i++) s2 = programCall(s2, land, dt, stops);
        assert.notEqual(programCall(s2, land, dt, stops), land, "n - 1 would already have been enough");
      }
    }
  });
  it("several assets: the maximum of their schedules (a faster asset's surplus calls are accepted while another still moves)", () => {
    const read = 5_000n;
    const a = { slotLast: read - 120n, stops: [] as bigint[] }; // 0 catch-ups
    const b = { slotLast: read - 120n, stops: [read - 118n] }; // 1
    const c = { slotLast: read - 1_300n, stops: [] as bigint[] }; // 2 (floor(1300/500))
    assert.equal(catchupCranksBeforeAccrual([a], read, 500n), 0);
    assert.equal(catchupCranksBeforeAccrual([a, b], read, 500n), 1);
    assert.equal(catchupCranksBeforeAccrual([a, b, c], read, 500n), 2);
  });
});

describe("assetCrankStops / refresh state on the real v2.2 fixture", () => {
  const det = detectLayout(V22);
  assert.ok(det.known);
  const withPending = (asset: number, after: bigint, mode = 3): Uint8Array => {
    const d = new Uint8Array(V22);
    const dv = new DataView(d.buffer);
    const prof = assetSlotsOff(det.layout) + asset * det.layout.slotStride;
    const slotLast = decodeMarketRefreshState(V22, asset).slotLast;
    d[prof] = mode;
    dv.setBigUint64(prof + 440, 1_200_000n, true);
    dv.setBigUint64(prof + 448, slotLast + after, true);
    return d;
  };
  it("reads each asset at its own profile offset", () => {
    const d = withPending(3, 4n);
    const s3 = decodeMarketRefreshState(d, 3).slotLast;
    assert.deepEqual(assetCrankStops(d, 3, s3), [s3 + 4n]);
    assert.deepEqual(assetCrankStops(d, 0, decodeMarketRefreshState(d, 0).slotLast), []);
    assert.deepEqual(assetCrankStops(d, 9, 0n), [], "out of range: none");
    assert.deepEqual(assetCrankStops(new Uint8Array(100), 0, 0n), [], "unknown layout: none");
  });
  it("refresh state carries schedules only when a stop exists; [0] keeps equalling decodeMarketRefreshState", () => {
    assert.equal(decodeMarketRefreshState(V22).crankSchedules, undefined);
    assert.equal(decodeMarketRefreshStateFor(V22, [0, 1, 2, 3, 4]).crankSchedules, undefined);
    const d = withPending(3, 4n);
    assert.deepEqual(decodeMarketRefreshStateFor(d, [0]), decodeMarketRefreshState(d));
    const all = decodeMarketRefreshStateFor(d, [0, 1, 2, 3, 4]);
    assert.equal(all.crankSchedules?.length, 1);
    assert.deepEqual(all.crankSchedules?.[0]?.stops, [decodeMarketRefreshState(d, 3).slotLast + 4n]);
  });
  it("a manual-mode asset, or a non-Active asset, adds no stop", () => {
    assert.equal(decodeMarketRefreshState(withPending(0, 4n, 0)).crankSchedules, undefined);
  });
  it("catchupCrankCountFor: = the old count without stops; +1 inside a sub-window gap; capped at MAX_CATCHUP_CRANKS", () => {
    const base = decodeMarketRefreshState(V22);
    const read = base.slotLast + 120n;
    assert.equal(catchupCrankCountFor(base, read), catchupCrankCount(120n, base.maxAccrualDtSlots));
    const d = withPending(0, 2n);
    assert.equal(catchupCrankCountFor(decodeMarketRefreshState(d), read), 1);
    assert.equal(catchupCrankCountFor(decodeMarketRefreshState(d), base.slotLast + 10_000_000n), MAX_CATCHUP_CRANKS);
    assert.equal(catchupCrankCountFor({ ...base, maxAccrualDtSlots: 0n }, read), 0);
  });
});
