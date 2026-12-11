// RC27-1 (rc-longtail-fb finding 1): the LT-1 HELD heartbeat decision and the on-chain liveness decode.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LT1_HEARTBEAT_DEFAULT_SLOTS,
  lt1HeartbeatDecision,
  parseLt1HeartbeatSlots,
  planLt1Heartbeats,
  readLt1Liveness,
} from "./lt1-heartbeat.ts";

import { lt1Market } from "./lt1-heartbeat-fixture.ts";
const pinned = { kind: "pinned" as const, pool: "P", assetIndex: 0 };
const base = { intervalSlots: 400n, heldSendable: true, pin: pinned, assetIndex: 0, pushedThisCycle: false, nowSlot: 10_000n };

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
  assert.deepEqual(readLt1Liveness(lt1Market(123n, 9_000n, 0n), 0), { markE6: 123n, liveSlot: 9_000n });
  assert.deepEqual(readLt1Liveness(lt1Market(123n, 9_000n, 9_500n), 0), { markE6: 123n, liveSlot: 9_500n });
  assert.deepEqual(readLt1Liveness(lt1Market(7n, 1n, (1n << 47n) + 5n), 0), { markE6: 7n, liveSlot: (1n << 47n) + 5n });
  assert.equal(readLt1Liveness(new Uint8Array(100), 0), null);
});

test("decision: due exactly at intervalSlots of chain silence, with the on-chain mark", () => {
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: { markE6: 55n, liveSlot: 9_601n } }), { send: false, reason: "live" });
  assert.deepEqual(lt1HeartbeatDecision({ ...base, liveness: { markE6: 55n, liveSlot: 9_600n } }), { send: true, markE6: 55n });
});

test("decision: never for off / HELD not sendable / unpinned / other asset's pin / pushed / unknown mark", () => {
  const live = { markE6: 55n, liveSlot: 1n };
  assert.equal(lt1HeartbeatDecision({ ...base, liveness: live }).send, true, "control");
  assert.equal(lt1HeartbeatDecision({ ...base, intervalSlots: 0n, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, heldSendable: false, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, pin: { kind: "none" }, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, pin: { kind: "unknown" }, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, pin: { ...pinned, assetIndex: 1 }, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, pushedThisCycle: true, liveness: live }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, liveness: null }).send, false);
  assert.equal(lt1HeartbeatDecision({ ...base, liveness: { markE6: 0n, liveSlot: 1n } }).send, false);
});

test("plan: one HELD item per due unit, the on-chain per-lot mark sent verbatim (markE6Exact), depth null", () => {
  const old = lt1Market(777n, 100n, 0n), fresh = lt1Market(777n, 100n, 9_900n);
  const data: Record<string, Uint8Array> = { A: old, B: fresh };
  const items = planLt1Heartbeats(
    [{ key: "A", marketAddress: "A" }, { key: "B", marketAddress: "B" }, { key: "C", marketAddress: "C" }],
    { intervalSlots: 400n, heldSendable: true, nowSlot: 10_000n, pushedKeys: new Set(), skip: () => false, pinState: () => pinned, marketData: (m) => data[m] },
  );
  assert.deepEqual(items, [{ key: "A", multi: undefined, marketAddress: "A", assetIndex: 0, priceE6: 777n, markE6Exact: 777n, depth: null, held: true }]);
});
