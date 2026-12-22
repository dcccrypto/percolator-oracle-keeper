import { test } from "node:test";
import assert from "node:assert/strict";
import { recordOk, recordFail, type PusherStats } from "./pusher-health.ts";

const fresh = (): PusherStats => ({ startedAt: "t", pushes: 0, fails: 0, consecutiveFails: 0, lastOkAt: "", lastError: "", feedErrors: {}, ageSec: {}, lastPosted: [] });

test("a failed cycle: ages grow with the blackout, every feed shows the failure, nothing looks posted (council r2 LOW 2)", () => {
  const s: PusherStats = fresh();
  const { lastGoodAge } = recordOk(s, { ageSec: { BTC: 0, SOL: 3 }, posted: ["BTC"], feedErrors: { WIF: "403 key=abc" } }, new Date(1_000_000).toISOString(), (x) => x.replace("abc", "***"));
  assert.deepEqual(s.feedErrors, { WIF: "403 key=***" });
  recordFail(s, ["BTC", "SOL"], lastGoodAge, 1_000_000 + 120_000, "hermes: HTTP 503");
  assert.deepEqual(s.ageSec, { BTC: 120, SOL: 123 });
  assert.deepEqual(s.lastPosted, []);
  assert.deepEqual(Object.keys(s.feedErrors).sort(), ["BTC", "SOL"]);
  assert.match((s.feedErrors as Record<string, string>)["BTC"]!, /503/);
  assert.equal(s.consecutiveFails, 1);
  recordFail(s, ["BTC", "SOL"], lastGoodAge, 1_000_000 + 300_000, "x");
  assert.deepEqual(s.ageSec, { BTC: 300, SOL: 303 }, "measured from the last GOOD cycle, not compounded");
  recordOk(s, { ageSec: { BTC: 1 }, posted: [], feedErrors: {} }, new Date(2_000_000).toISOString(), (x) => x);
  assert.equal(s.consecutiveFails, 0); assert.equal(s.lastError, "");
});

test("a failure before any good cycle leaves ages empty (nothing invented)", () => {
  const s = fresh();
  recordFail(s, ["BTC"], {}, 5, "boom");
  assert.deepEqual(s.ageSec, {});
  assert.equal(s.fails, 1);
});
