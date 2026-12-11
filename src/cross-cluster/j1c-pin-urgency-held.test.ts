// Council j1-838-545-r3 MED 1 (attacker PoC seats/attacker/zz-attacker-r3.test.ts, ported): band-pin urgency must not
// drop HELD. Only the stale-resolve deadline may push unheld. "armed" = within 150 slots (36 s @240 ms) of the last
// UNHELD landed push, i.e. the window in which the wrapper's #831 bound still allows opens.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runTrace, FROZEN_WITHHOLD_MS, type TraceOptions } from "./j1-trace-driver.ts";
import { heldMarkDecision, type HeldMarkInput } from "./held-mark-guard.ts";

const HOUR = 3_600_000, BOUND = 36_000;
function run(priceAt: (t: number) => number, heldFlag: boolean, extra: Partial<TraceOptions> = {}) {
  const ev = runTrace({ priceAt, durationMs: HOUR + 420_000, enabled: true, frozenWithholdMs: FROZEN_WITHHOLD_MS, heldFlag, ...extra });
  const after = ev.filter((e) => e.t_ms >= HOUR);
  const snapT = after.find((e) => e.breaker === "snap")?.t_ms ?? Infinity;
  let last = ev.filter((e) => e.push && !e.held && e.t_ms < HOUR).at(-1)?.t_ms ?? -Infinity;
  let armed = 0, total = 0;
  for (const e of after) {
    if (e.t_ms >= snapT) break;
    if (e.push && !e.held) last = e.t_ms;
    total++;
    if (e.t_ms - last <= BOUND) armed++;
  }
  const pushes = after.filter((e) => e.push && e.t_ms < snapT);
  return { pushes: pushes.length, unheld: pushes.filter((p) => !p.held).length, armedPct: Math.round((100 * armed) / total), snapS: (snapT - HOUR) / 1000 };
}
const stair = (t: number) => (t < HOUR ? 100 - (5 * t) / HOUR : 10);
const flat = (t: number) => (t < HOUR ? 100 : 10);
// band_max_pin_slots at the engine minimum 8*150 = 1200; the pin starts at the rug; urgent at half = 600 slots = 144 s.
const pinUrgent = (t: number) => t >= HOUR + 144_000;

describe("J1 r3: band-pin urgency keeps HELD (attacker PoC)", () => {
  const baseline = run(stair, true);
  it("baseline: staircase, flag on, no urgency = 66/66 HELD, armed 12%", () => {
    console.log("baseline", JSON.stringify(baseline));
    assert.equal(baseline.unheld, 0);
    assert.ok(baseline.armedPct <= 12);
  });
  it("staircase + band-pin urgent: no unheld push, armed <= baseline", () => {
    const r = run(stair, true, { urgentAt: pinUrgent });
    console.log("stair+pin", JSON.stringify(r));
    assert.equal(r.unheld, 0);
    assert.ok(r.armedPct <= baseline.armedPct, `armed ${r.armedPct}% > baseline ${baseline.armedPct}%`);
  });
  it("flat rug + band-pin urgent: holds stay withheld, armed <= baseline", () => {
    const r = run(flat, true, { urgentAt: pinUrgent });
    console.log("flat+pin", JSON.stringify(r));
    assert.equal(r.unheld, 0);
    assert.ok(r.pushes <= 1, `hold re-pushed ${r.pushes} times`);
    assert.ok(r.armedPct <= baseline.armedPct, `armed ${r.armedPct}% > baseline ${baseline.armedPct}%`);
  });
  it("stale-resolve urgency still pushes unheld (accepted residual: re-arms opens for 150 slots)", () => {
    const r = run(flat, true, { staleUrgentAt: pinUrgent });
    console.log("flat+stale", JSON.stringify(r));
    assert.ok(r.unheld > 0);
  });
});

describe("J1 r3: heldMarkDecision urgency split", () => {
  const base = (over: Partial<HeldMarkInput>): HeldMarkInput => ({
    smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100, sourceUnchangedSince: null, nowMs: 1, frozenWithholdMs: 600_000,
    deadlineUrgent: false, enabled: true, heldFlag: true, ...over,
  });
  it("pin-only urgency: clamp edge HELD, hold withheld, frozen withheld", () => {
    assert.deepEqual(heldMarkDecision(base({ deadlineUrgent: true, staleDeadlineUrgent: false })), { withhold: false, reason: "clamp", urgentOverride: false, pushHeld: true });
    assert.deepEqual(heldMarkDecision(base({ baselineUsd: 70, deadlineUrgent: true })), { withhold: true, reason: "hold", urgentOverride: false, pushHeld: false });
    assert.deepEqual(heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 50, baselineUsd: 50, sourceUnchangedSince: 0, nowMs: 700_000, deadlineUrgent: true })), { withhold: true, reason: "source-frozen", urgentOverride: false, pushHeld: false });
  });
  it("pin-only urgency with the flag off: hold stays withheld (an unchanged value cannot end a pin)", () => {
    assert.deepEqual(heldMarkDecision(base({ baselineUsd: 70, heldFlag: false, deadlineUrgent: true })), { withhold: true, reason: "hold", urgentOverride: false, pushHeld: false });
  });
  it("stale-resolve urgency: clamp edge and hold go out unheld", () => {
    assert.deepEqual(heldMarkDecision(base({ deadlineUrgent: true, staleDeadlineUrgent: true })), { withhold: false, reason: "clamp", urgentOverride: true, pushHeld: false });
    assert.deepEqual(heldMarkDecision(base({ baselineUsd: 70, deadlineUrgent: true, staleDeadlineUrgent: true })), { withhold: false, reason: "hold", urgentOverride: true, pushHeld: false });
  });
});
