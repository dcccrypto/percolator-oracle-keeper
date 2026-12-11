// RC27-1 (rc-longtail-fb finding 1): the LT-1 HELD heartbeat decision and the on-chain liveness decode.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LT1_HEARTBEAT_DEFAULT_SLOTS,
  lt1HeartbeatDecision,
  parseLt1HeartbeatSlots,
  planLt1Heartbeats,
  readLt1Liveness,
  lt1WithholdAlerts,
  parseLt1WithholdAlertMs,
} from "./lt1-heartbeat.ts";

import { lt1Market } from "./lt1-heartbeat-fixture.ts";
const pinned = { kind: "pinned" as const, pool: "P", assetIndex: 0 };
const base = { intervalSlots: 400n, heldSendable: true, pin: pinned, assetIndex: 0, pushedThisCycle: false, nowSlot: 10_000n, confirmedNextSeq: 8n, ownSentSeq: 7n };

test("parse KEEPER_LT1_HEARTBEAT_SLOTS: default 400, 0/off disables, 1..499 ok, else throws", () => {
  assert.equal(parseLt1HeartbeatSlots(undefined), LT1_HEARTBEAT_DEFAULT_SLOTS);
  assert.equal(LT1_HEARTBEAT_DEFAULT_SLOTS, 400n);
  assert.equal(parseLt1HeartbeatSlots("0"), 0n);
  assert.equal(parseLt1HeartbeatSlots("off"), 0n);
  assert.equal(parseLt1HeartbeatSlots("499"), 499n);
  assert.throws(() => parseLt1HeartbeatSlots("500"));
  assert.throws(() => parseLt1HeartbeatSlots("1500"));
  assert.throws(() => parseLt1HeartbeatSlots("abc"));
});

test("liveness decode: mark = mark_ewma_e6, liveSlot = max(last_good_oracle_slot, exit_live_slot u48)", () => {
  assert.deepEqual(readLt1Liveness(lt1Market(123n, 9_000n, 0n), 0), { markE6: 123n, liveSlot: 9_000n, lastGoodSlot: 9_000n });
  assert.deepEqual(readLt1Liveness(lt1Market(123n, 9_000n, 9_500n), 0), { markE6: 123n, liveSlot: 9_500n, lastGoodSlot: 9_000n });
  assert.deepEqual(readLt1Liveness(lt1Market(7n, 1n, (1n << 47n) + 5n), 0), { markE6: 7n, liveSlot: (1n << 47n) + 5n, lastGoodSlot: 1n });
  assert.equal(readLt1Liveness(new Uint8Array(100), 0), null);
});

test("decision: due exactly at intervalSlots of chain silence, with the on-chain mark", () => {
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: { markE6: 55n, liveSlot: 9_601n, lastGoodSlot: 0n } }), { send: false, reason: "live" });
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: { markE6: 55n, liveSlot: 9_600n, lastGoodSlot: 0n } }), { send: true, markE6: 55n, observationSequence: 8n });
});

test("decision: never for off / HELD not sendable / unpinned / other asset's pin / pushed / unknown mark", () => {
  const live = { markE6: 55n, liveSlot: 1n, lastGoodSlot: 1n };
  assert.equal(lt1HeartbeatDecision({ ...base, liveness: live }).send, true, "control");
  assert.equal(lt1HeartbeatDecision({ ...base, intervalSlots: 0n, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, heldSendable: false, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, pin: { kind: "none" }, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, pin: { kind: "unknown" }, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, pin: { ...pinned, assetIndex: 1 }, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, pushedThisCycle: true, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, liveness: null }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, liveness: { markE6: 0n, liveSlot: 1n, lastGoodSlot: 1n } }).send, false);
});

test("plan: one HELD item per due unit, the on-chain per-lot mark sent verbatim (markE6Exact), depth null", () => {
  const old = lt1Market(777n, 100n, 0n), fresh = lt1Market(777n, 100n, 9_900n);
  const data: Record<string, Uint8Array> = { A: old, B: fresh };
  const items = planLt1Heartbeats(
    [{ key: "A", marketAddress: "A" }, { key: "B", marketAddress: "B" }, { key: "C", marketAddress: "C" }],
    { intervalSlots: 400n, heldSendable: true, nowSlot: 10_000n, pushedKeys: new Set(), skip: () => false, pinState: () => pinned, marketData: (m) => data[m],
      confirmedNextSeq: (m) => (m === "A" ? 42n : 9n), ownSentSeq: () => 0n },
  );
  assert.deepEqual(items, [{ key: "A", multi: undefined, marketAddress: "A", assetIndex: 0, priceE6: 777n, markE6Exact: 777n, observationSequenceExact: 42n, depth: null, held: true }]);
});

test("RC29-2 decision: skip while an own push is in flight (sent >= confirmed next nonce); exact nonce = confirmed + 1", () => {
  const live = { markE6: 55n, liveSlot: 1n, lastGoodSlot: 1n };
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: live, confirmedNextSeq: 8n, ownSentSeq: 7n }), { send: true, markE6: 55n, observationSequence: 8n });
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: live, confirmedNextSeq: 8n, ownSentSeq: 8n }), { send: false, reason: "own push in flight" });
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: live, confirmedNextSeq: 8n, ownSentSeq: 30n }), { send: false, reason: "own push in flight" });
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: live, confirmedNextSeq: null, ownSentSeq: 0n }), { send: false, reason: "on-chain nonce unknown" });
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: live, confirmedNextSeq: 1n, ownSentSeq: 0n }), { send: true, markE6: 55n, observationSequence: 1n });
});

test("RC29-4: KEEPER_LT1_WITHHOLD_ALERT_MIN default 120 min, 0/off disables, garbage throws; alert at >= threshold only", () => {
  assert.equal(parseLt1WithholdAlertMs(undefined), 2 * 3_600_000);
  assert.equal(parseLt1WithholdAlertMs("off"), 0);
  assert.equal(parseLt1WithholdAlertMs("0"), 0);
  assert.equal(parseLt1WithholdAlertMs("30"), 1_800_000);
  assert.throws(() => parseLt1WithholdAlertMs("2h"));
  assert.throws(() => parseLt1WithholdAlertMs("20000"));
  const u = [{ key: "K", label: "LBL", marketAddress: "M" }];
  const t = 7_200_000, now = 1_000_000_000;
  // 18,000 slots behind at the read, read just now: exactly 2 h -> fires
  const at = { lastGoodSlot: 1_000n, readSlot: 19_000n, readAtMs: now };
  const a = lt1WithholdAlerts(u, () => at, now, t);
  assert.equal(a.length, 1);
  assert.equal(a[0].kind, "lt1-withhold-aged");
  assert.equal(a[0].severity, "critical");
  assert.equal(a[0].subject, "LBL");
  assert.equal(lt1WithholdAlerts(u, () => ({ ...at, readSlot: 18_999n }), now, t).length, 0, "1 slot short");
  assert.equal(lt1WithholdAlerts(u, () => ({ ...at, readSlot: 18_999n }), now + 400, t).length, 1, "aged by wall time since the read");
  assert.equal(lt1WithholdAlerts(u, () => at, now, 0).length, 0, "disabled");
  assert.equal(lt1WithholdAlerts(u, () => undefined, now, t).length, 0, "no read yet");
});
