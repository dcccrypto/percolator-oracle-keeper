import { test } from "node:test";
import assert from "node:assert/strict";
import { recordOk, recordFail, type PusherStats } from "./pusher-health.ts";

const fresh = (): PusherStats => ({ startedAt: "t", pushes: 0, fails: 0, consecutiveFails: 0, lastOkAt: "", lastError: "", feedErrors: {}, ageSec: {}, lastPosted: [] });

test("a failed cycle: ages are UNKNOWN (never a stale fresh-looking number), every feed shows the failure, nothing looks posted (council r2 LOW 2)", () => {
  const s = fresh();
  recordOk(s, { ageSec: { BTC: 0, SOL: 3 }, posted: ["BTC"], feedErrors: { WIF: "403 key=abc" } }, new Date(1_000_000).toISOString(), (x) => x.replace("abc", "***"));
  assert.deepEqual(s.ageSec, { BTC: 0, SOL: 3 });
  assert.equal(s.feedErrors["WIF"], "403 key=***");
  recordFail(s, ["BTC", "SOL"], "hermes: HTTP 503");
  assert.deepEqual(s.ageSec, {});
  assert.deepEqual(s.lastPosted, []);
  assert.deepEqual(Object.keys(s.feedErrors).sort(), ["BTC", "SOL"]);
  assert.match(s.feedErrors["BTC"]!, /503/);
  assert.equal(s.consecutiveFails, 1);
  recordOk(s, { ageSec: { BTC: 1 }, posted: [], feedErrors: {} }, new Date(2_000_000).toISOString(), (x) => x);
  assert.equal(s.consecutiveFails, 0); assert.equal(s.lastError, ""); assert.deepEqual(s.ageSec, { BTC: 1 });
});
