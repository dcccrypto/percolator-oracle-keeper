/** Run with: node --import tsx/esm --test src/cross-cluster/push-gate.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decidePush, recordPush, createTtlSingleFlight, type PushGateState } from "./push-gate.ts";

const cfg = { minMoveBps: 5, heartbeatMs: 15_000 };

describe("decidePush", () => {
  it("first read pushes", () => {
    assert.equal(decidePush({ lastPushedE6: null, lastPushMs: null }, 100_000_000n, 0, cfg), "first");
  });
  it("skips an unchanged or sub-threshold price inside the heartbeat", () => {
    const s: PushGateState = { lastPushedE6: 100_000_000n, lastPushMs: 0 };
    assert.equal(decidePush(s, 100_000_000n, 5_000, cfg), "skip");
    assert.equal(decidePush(s, 100_049_999n, 5_000, cfg), "skip"); // 4.9999 bps
  });
  it("pushes on a move at or above the threshold, up or down", () => {
    const s: PushGateState = { lastPushedE6: 100_000_000n, lastPushMs: 0 };
    assert.equal(decidePush(s, 100_050_000n, 1_000, cfg), "move"); // exactly 5 bps
    assert.equal(decidePush(s, 99_950_000n, 1_000, cfg), "move");
  });
  it("heartbeat bounds staleness even when the price is flat", () => {
    const s: PushGateState = { lastPushedE6: 100_000_000n, lastPushMs: 0 };
    assert.equal(decidePush(s, 100_000_000n, 14_999, cfg), "skip");
    assert.equal(decidePush(s, 100_000_000n, 15_000, cfg), "heartbeat");
  });
  it("minMoveBps 0 pushes on any change", () => {
    const s: PushGateState = { lastPushedE6: 100_000_000n, lastPushMs: 0 };
    assert.equal(decidePush(s, 100_000_001n, 1, { minMoveBps: 0, heartbeatMs: 15_000 }), "move");
    assert.equal(decidePush(s, 100_000_000n, 1, { minMoveBps: 0, heartbeatMs: 15_000 }), "skip");
  });
  it("recordPush resets the reference price and clock", () => {
    const s: PushGateState = { lastPushedE6: null, lastPushMs: null };
    recordPush(s, 7n, 42);
    assert.deepEqual(s, { lastPushedE6: 7n, lastPushMs: 42 });
  });
});

describe("createTtlSingleFlight", () => {
  it("shares one in-flight call and reuses the value within the TTL", async () => {
    let t = 0;
    let n = 0;
    const c = createTtlSingleFlight(async () => ++n, 400, () => t);
    const [a, b, d] = await Promise.all([c.get(), c.get(), c.get()]);
    assert.deepEqual([a, b, d], [1, 1, 1]);
    t = 399;
    assert.equal(await c.get(), 1);
    t = 400;
    assert.equal(await c.get(), 2);
    assert.equal(c.upstreamCalls, 2);
  });
  it("never caches a rejection", async () => {
    let n = 0;
    const c = createTtlSingleFlight(async () => {
      n++;
      if (n === 1) throw new Error("rpc down");
      return n;
    }, 10_000);
    await assert.rejects(c.get(), /rpc down/);
    assert.equal(await c.get(), 2);
  });
});
