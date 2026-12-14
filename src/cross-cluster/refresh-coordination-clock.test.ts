import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { holdPushes, isPushHeld, resetRefreshCoordination, MAX_PUSH_HOLD_MS } from "./refresh-coordination.ts";

beforeEach(() => resetRefreshCoordination());

test("clock stepped backwards after hold: read caps the hold at now+MAX", () => {
  holdPushes("m", 12_000, 1_000_000); // until 1_012_000
  // wall clock jumps back an hour; without a read-side cap this holds for ~1h
  assert.equal(isPushHeld("m", 1_000_000 - 3_600_000), false);
});

test("NaN nowMs at hold time does not hold forever", () => {
  holdPushes("m", 5_000, NaN);
  assert.equal(isPushHeld("m", 100_000), false);
});

test("a normal hold is still honoured up to its deadline", () => {
  holdPushes("m", 5_000, 1_000);
  assert.equal(isPushHeld("m", 1_000), true);
  assert.equal(isPushHeld("m", 5_999), true);
  assert.equal(isPushHeld("m", 6_000), false);
  holdPushes("m", 10 * 60_000, 0);
  assert.equal(isPushHeld("m", MAX_PUSH_HOLD_MS - 1), true);
  assert.equal(isPushHeld("m", MAX_PUSH_HOLD_MS), false);
});
