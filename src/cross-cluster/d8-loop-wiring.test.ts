/**
 * D8 runCycle seam (council r2 LOW: no runCycle-level test). node:test runs each file in its own process, so the boot
 * switches are set BEFORE keeper-loop.ts is imported (it reads them once at import, as in production).
 * runCycle calls exactly `loopHeldMarkDecision` and spreads `heldPushFields(decision)` into the push item that
 * pushAuthMarkBatch encodes (auth-mark-pusher.test.ts "D8 HELD flag" covers item -> wire bytes).
 */
process.env.KEEPER_V22_PUSH_HELD_FLAG = "on";
delete process.env.KEEPER_HELD_MARK_WITHHOLD;

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const loop = await import("./keeper-loop.ts");
const clamp = { smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100, sourceUnchangedSince: null, nowMs: 1, frozenWithholdMs: 0, deadlineUrgent: false };

describe("D8 runCycle seam with KEEPER_V22_PUSH_HELD_FLAG=on", () => {
  it("r3 rollout: until the wrapper probe confirms D8 (pending / refused / unknown), a clamp edge carries no HELD", () => {
    const probe = loop.heldProbeStateForTest();
    for (const st of ["pending", "refused", "unknown"] as const) {
      probe.status = st;
      assert.deepEqual(loop.heldPushFields(loop.loopHeldMarkDecision(clamp)), {}, st);
    }
    probe.status = "supported";
  });
  it("a clamp edge is pushed with { held: true }; a normal push and an urgent clamp push add nothing", () => {
    loop.heldProbeStateForTest().status = "supported";
    const d = loop.loopHeldMarkDecision(clamp);
    assert.equal(d.withhold, false);
    assert.deepEqual(loop.heldPushFields(d), { held: true });
    assert.deepEqual(loop.heldPushFields(loop.loopHeldMarkDecision({ ...clamp, acceptedUsd: 50 })), {});
    assert.deepEqual(loop.heldPushFields(loop.loopHeldMarkDecision({ ...clamp, deadlineUrgent: true, staleDeadlineUrgent: true })), {});
    // J1 r3: band-pin urgency alone keeps HELD
    assert.deepEqual(loop.heldPushFields(loop.loopHeldMarkDecision({ ...clamp, deadlineUrgent: true })), { held: true });
  });
  it("runCycle uses the seam (one decision call, its fields spread into the push item)", () => {
    const src = readFileSync(new URL("./keeper-loop.ts", import.meta.url), "utf8");
    const body = src.slice(src.indexOf("async function runCycle("), src.indexOf("async function rereadDepthAfterPush("));
    assert.equal((body.match(/loopHeldMarkDecision\(/g) ?? []).length, 1);
    assert.equal((body.match(/heldMarkDecision\(/g) ?? []).length, 0, "no direct (switch-less) decision call in runCycle");
    assert.equal((body.match(/\.\.\.heldPushFields\(held\)/g) ?? []).length, 1);
  });
});
