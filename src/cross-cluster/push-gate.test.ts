/** Run with: node --import tsx/esm --test src/cross-cluster/push-gate.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decidePush, recordPush, createTtlSingleFlight, pushGateDepthEnabled, type PushGateState } from "./push-gate.ts";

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

import { PushGate, pushGateConfigFromEnv, installReadCache, pushGateDepthMoveBps } from "./push-gate.ts";

describe("pushGateConfigFromEnv", () => {
  it("is off by default and on only for KEEPER_PUSH_GATE=on", () => {
    assert.equal(pushGateConfigFromEnv({}), null);
    assert.equal(pushGateConfigFromEnv({ KEEPER_PUSH_GATE: "off" }), null);
    assert.deepEqual(pushGateConfigFromEnv({ KEEPER_PUSH_GATE: "on" }), { minMoveBps: 10, heartbeatMs: 10_000, slackMs: 1_500, graceMs: 7_000 });
  });
  it("clamps the heartbeat to [1 s, 30 s] and ignores junk", () => {
    assert.equal(pushGateConfigFromEnv({ KEEPER_PUSH_GATE: "on", KEEPER_PUSH_GATE_HEARTBEAT_MS: "900000" })!.heartbeatMs, 30_000);
    assert.equal(pushGateConfigFromEnv({ KEEPER_PUSH_GATE: "on", KEEPER_PUSH_GATE_HEARTBEAT_MS: "5" })!.heartbeatMs, 1_000);
    assert.deepEqual(pushGateConfigFromEnv({ KEEPER_PUSH_GATE: "on", KEEPER_PUSH_GATE_HEARTBEAT_MS: "x", KEEPER_PUSH_GATE_MIN_MOVE_BPS: "-3" }), { minMoveBps: 10, heartbeatMs: 10_000, slackMs: 1_500, graceMs: 7_000 });
  });
});

describe("PushGate.select", () => {
  const cfg = { minMoveBps: 10, heartbeatMs: 30_000 };
  const c = (key: string, p: bigint, extra: object = {}) => ({ key, multi: false, priceE6: p, ...extra });
  it("sends everything the first time, then only moves, then an aligned heartbeat for all", () => {
    const g = new PushGate(cfg);
    const a = c("A", 100_000_000n), b = c("B", 200_000_000n);
    assert.equal(g.select([a, b], 0).length, 2);
    g.recordLanded("A", a.priceE6, 0); g.recordLanded("B", b.priceE6, 0);
    assert.equal(g.select([c("A", 100_000_000n), c("B", 200_000_000n)], 5_000).length, 0);
    const moved = g.select([c("A", 100_200_000n), c("B", 200_000_000n)], 10_000); // A +20 bps
    assert.deepEqual(moved.map((x) => x.key), ["A"]);
    assert.equal(g.select([c("A", 100_000_000n), c("B", 200_000_000n)], 30_000).length, 2); // heartbeat: both
  });
  it("a send the RPC accepted is only pending: confirmed on landing, otherwise due again after the grace window", () => {
    const g = new PushGate({ minMoveBps: 10, heartbeatMs: 10_000, slackMs: 0, graceMs: 8_000 });
    const landed = new Map<string, bigint>();
    const land = (gk: string) => landed.get(gk) ?? 0n;
    assert.equal(g.select([c("A", 100_000_000n)], 0).length, 1);
    g.markSent("A", 100_000_000n, 0, "A", 1n);
    // inside the grace window an unchanged price is not re-sent every cycle ...
    g.reconcile(2_000, land);
    assert.equal(g.select([c("A", 100_000_000n)], 2_000).length, 0);
    assert.equal(g.stats().pending, 1);
    // ... but a move is still pushed right away
    assert.equal(g.select([c("A", 100_200_000n)], 2_500).length, 1);
    // never landed: after the grace window the pending push is dropped and the unit is 'first' again (retry, not skip)
    g.reconcile(8_000, land);
    assert.equal(g.stats().pending, 0);
    assert.equal(g.stats().unconfirmed, 1);
    assert.equal(g.select([c("A", 100_000_000n)], 8_000).length, 1);
    // sent again and this time it lands: confirmed baseline is the SENT time and price
    g.markSent("A", 100_000_000n, 8_000, "A", 2n);
    landed.set("A", 2n);
    g.reconcile(9_000, land);
    assert.equal(g.stats().landedConfirmed, 1);
    assert.equal(g.select([c("A", 100_000_000n)], 12_000).length, 0);
    assert.equal(g.select([c("A", 100_000_000n)], 18_000).length, 1); // heartbeat measured from the landed push
  });
  it("a landed sequence of ANOTHER pusher or an older nonce does not confirm our push", () => {
    const g = new PushGate({ minMoveBps: 10, heartbeatMs: 10_000, graceMs: 8_000 });
    g.markSent("A", 100_000_000n, 0, "A", 5n);
    g.reconcile(1_000, () => 4n);
    assert.equal(g.stats().landedConfirmed, 0);
    assert.equal(g.stats().pending, 1);
  });
  it("an abandoned older cycle cannot overwrite a newer pending push or re-promote over a newer landed one", () => {
    const g = new PushGate({ minMoveBps: 10, heartbeatMs: 10_000, graceMs: 7_000 });
    g.markSent("A", 101_000_000n, 5_000, "A", 2n);
    g.markSent("A", 100_000_000n, 3_000, "A", 2n); // older stamp: ignored
    g.reconcile(5_500, () => 2n);
    assert.equal(g.select([c("A", 101_000_000n)], 6_000).length, 0); // baseline is the newer price
    g.markSent("A", 100_000_000n, 3_000, "A", 3n); // older than the landed push: ignored
    assert.equal(g.stats().pending, 0);
  });
  it("heartbeat slack stops the gap being quantised up to the next cycle", () => {
    const g = new PushGate({ minMoveBps: 10, heartbeatMs: 10_000, slackMs: 500 });
    g.recordLanded("A", 100_000_000n, 0);
    assert.equal(g.select([c("A", 100_000_000n)], 9_400).length, 0);
    assert.equal(g.select([c("A", 100_000_000n)], 9_500).length, 1);
  });
  it("a push that did not land is not recorded, so it is retried", () => {
    const g = new PushGate(cfg);
    assert.equal(g.select([c("A", 100_000_000n)], 0).length, 1);
    assert.equal(g.select([c("A", 100_000_000n)], 5_000).length, 1); // never recorded -> still 'first'
  });
  it("never gates multi-asset or depth-carrying pushes, and an urgent deadline always pushes", () => {
    const g = new PushGate(cfg);
    const m = c("M", 1n, { multi: true }), d = c("D", 1n, { depth: { depthE6: 1n } }), u = c("U", 100_000_000n);
    g.recordLanded("U", 100_000_000n, 0);
    const out = g.select([m, d, u], 1_000, (x) => x.key === "U");
    assert.deepEqual(out.map((x) => x.key), ["M", "D", "U"]);
    assert.equal(g.select([u], 2_000).length, 0);
  });
  it("counts sent and skipped", () => {
    const g = new PushGate(cfg);
    g.recordLanded("A", 100_000_000n, 0);
    g.select([c("A", 100_000_000n)], 1_000);
    assert.deepEqual([g.skipped, g.sent], [1, 0]);
  });
});

describe("KEEPER_PUSH_GATE_DEPTH: depth-carrying pushes are gated", () => {
  const dcfg = { minMoveBps: 10, heartbeatMs: 10_000, slackMs: 1_500, graceMs: 7_000 };
  const dc = (key: string, price: bigint, depthE6: bigint) => ({ key, multi: false, priceE6: price, depth: { depthE6 } });
  it("flag default off keeps the #537 behaviour (depth push sent every cycle)", () => {
    assert.equal(pushGateDepthEnabled({}), false);
    assert.equal(pushGateDepthEnabled({ KEEPER_PUSH_GATE_DEPTH: "on" }), true);
    const g = new PushGate(dcfg);
    g.markSent("D", 100_000_000n, 0, "D", 1n, 1_000n);
    g.reconcile(5_000, () => 1n, 5_000);
    assert.equal(g.select([dc("D", 100_000_000n, 1_000n)], 6_000).length, 1);
  });
  it("gates an unchanged depth push, sends on a >= 10 bps depth move, and on the heartbeat", () => {
    const g = new PushGate(dcfg, true);
    g.markSent("D", 100_000_000n, 0, "D", 1n, 1_000_000n);
    g.reconcile(5_000, () => 1n, 5_000);
    assert.equal(g.select([dc("D", 100_000_000n, 1_000_000n)], 3_000).length, 0); // unchanged
    assert.equal(g.select([dc("D", 100_000_000n, 1_000_500n)], 3_000).length, 0); // +5 bps depth
    assert.equal(g.select([dc("D", 100_000_000n, 1_001_000n)], 3_000).length, 1); // +10 bps depth
    assert.equal(g.select([dc("D", 100_100_000n, 1_000_000n)], 3_000).length, 1); // +10 bps price
    assert.equal(g.select([dc("D", 100_000_000n, 1_000_000n)], 8_600).length, 1); // heartbeat (10 s - 1.5 s slack)
  });
  it("a sent-but-unlanded depth push holds the unit inside the grace window (provisional depth)", () => {
    const g = new PushGate(dcfg, true);
    g.markSent("D", 100_000_000n, 0, "D", 1n, 1_000_000n);
    g.reconcile(5_000, () => 1n, 5_000);
    g.markSent("D", 100_000_000n, 6_000, "D", 2n, 1_010_000n); // sent with new depth, not yet landed
    assert.equal(g.select([dc("D", 100_000_000n, 1_010_000n)], 7_000).length, 0);
  });
  it("multi-asset units are still never gated", () => {
    const g = new PushGate(dcfg, true);
    const m = { key: "M", multi: true, priceE6: 1n, depth: null };
    g.recordLanded("M", 1n, 0);
    assert.equal(g.select([m], 1_000).length, 1);
  });
});

describe("review 544 follow-ups", () => {
  const dcfg = { minMoveBps: 10, heartbeatMs: 10_000, slackMs: 1_500, graceMs: 7_000 };
  const dc = (key: string, price: bigint, depthE6: bigint, extra: Record<string, unknown> = {}) => ({ key, multi: false, priceE6: price, depth: { depthE6 }, ...extra });
  const landed = (g: PushGate, key: string, price: bigint, depth: bigint, at = 0, seq = 1n) => { g.markSent(key, price, at, key, seq, depth); g.reconcile(at + 5_000, () => seq, at + 5_000); };
  it("M1: depth mode-2 (pinned dex) units are never depth-gated", () => {
    const g = new PushGate(dcfg, true);
    landed(g, "X", 100_000_000n, 1_000_000n);
    assert.equal(g.select([dc("X", 100_000_000n, 1_000_000n, { dex: { pin: 1 } })], 3_000).length, 1);
    assert.equal(g.select([dc("X", 100_000_000n, 1_000_000n)], 3_000).length, 0);
  });
  it("M1: a mode-2 unit with no keeper depth attached is not gated either when depth gating is on", () => {
    const g = new PushGate(dcfg, true);
    g.recordLanded("Y", 100_000_000n, 0);
    assert.equal(g.select([{ key: "Y", multi: false, priceE6: 100_000_000n, depth: null, dex: { pin: 1 } }], 3_000).length, 1);
  });
  it("L2: depth-move threshold is separate, default 10, clamped to [1, 50]", () => {
    assert.equal(pushGateDepthMoveBps({}), 10);
    assert.equal(pushGateDepthMoveBps({ KEEPER_PUSH_GATE_DEPTH_MOVE_BPS: "500" }), 50);
    assert.equal(pushGateDepthMoveBps({ KEEPER_PUSH_GATE_DEPTH_MOVE_BPS: "0" }), 10);
    assert.equal(pushGateDepthMoveBps({ KEEPER_PUSH_GATE_DEPTH_MOVE_BPS: "25" }), 25);
    const g = new PushGate({ ...dcfg, minMoveBps: 500 }, true, 10); // loose price threshold does not loosen depth
    landed(g, "D", 100_000_000n, 1_000_000n);
    assert.equal(g.select([dc("D", 100_000_000n, 1_001_000n)], 3_000).length, 1); // +10 bps depth
  });
  it("N1: depthMoveBps 0 means any depth change", () => {
    const g = new PushGate(dcfg, true, 0);
    landed(g, "D", 100_000_000n, 1_000_000n);
    assert.equal(g.select([dc("D", 100_000_000n, 1_000_000n)], 3_000).length, 0);
  });
  it("L3(ii): a depth move on A does not send B (no aligned batch)", () => {
    const g = new PushGate(dcfg, true);
    landed(g, "A", 100_000_000n, 1_000_000n); landed(g, "B", 100_000_000n, 1_000_000n);
    const out = g.select([dc("A", 100_000_000n, 1_010_000n), dc("B", 100_000_000n, 1_000_000n)], 3_000);
    assert.deepEqual(out.map((x) => x.key), ["A"]);
  });
  it("L3(i): a dropped pending depth push falls back to the confirmed depth after grace + covering read", () => {
    const g = new PushGate(dcfg, true);
    landed(g, "D", 100_000_000n, 2_000_000n);
    g.markSent("D", 100_000_000n, 1_000, "D", 2n, 1_000_000n); // downward depth push, never lands
    assert.equal(g.select([dc("D", 100_000_000n, 1_000_000n)], 2_000).length, 0); // provisional = pending
    g.reconcile(8_000, () => 1n, 8_000); // past grace, covering read shows not landed -> dropped (heartbeat not yet due: 8.5 s)
    assert.equal(g.hasPending(), false);
    assert.equal(g.select([dc("D", 100_000_000n, 2_000_000n)], 8_100).length, 0); // back to confirmed 2.0 -> unchanged
    assert.equal(g.select([dc("D", 100_000_000n, 1_000_000n)], 8_100).length, 1); // 1.0 vs confirmed 2.0 -> due
  });
  it("L3(iii): depth absent->present is due; present->absent is not forced (same as flag off)", () => {
    const g = new PushGate(dcfg, true);
    g.recordLanded("D", 100_000_000n, 0);
    g.markSent("D", 100_000_000n, 0, "D", 1n, null); g.reconcile(5_000, () => 1n, 5_000);
    assert.equal(g.select([dc("D", 100_000_000n, 1_000_000n)], 3_000).length, 1);
    const h = new PushGate(dcfg, true);
    landed(h, "E", 100_000_000n, 1_000_000n);
    assert.equal(h.select([{ key: "E", multi: false, priceE6: 100_000_000n, depth: null }], 3_000).length, 0);
  });
  it("L3(iv): out-of-order markSent keeps the newer pending depth", () => {
    const g = new PushGate(dcfg, true);
    landed(g, "D", 100_000_000n, 1_000_000n);
    g.markSent("D", 100_000_000n, 6_000, "D", 3n, 1_500_000n);
    g.markSent("D", 100_000_000n, 5_500, "D", 2n, 1_000_000n); // older, ignored
    assert.equal(g.select([dc("D", 100_000_000n, 1_500_000n)], 7_000).length, 0);
  });
  it("N3: stats show gateDepth only when on", () => {
    assert.equal((new PushGate(dcfg) as unknown as { stats(): Record<string, unknown> }).stats().gateDepth, undefined);
    assert.equal((new PushGate(dcfg, true, 10) as unknown as { stats(): Record<string, unknown> }).stats().gateDepth, true);
  });
});

describe("installReadCache", () => {
  const mk = () => {
    let slot = 100, slotCalls = 0, btCalls = 0, failNext = false;
    const conn = {
      async getSlot(_c?: unknown) { slotCalls++; if (failNext) { failNext = false; throw new Error("boom"); } return slot++; },
      async getBlockTime(s: number) { btCalls++; return s === 999 ? null : 1_700_000_000 + s; },
    };
    return { conn, calls: () => [slotCalls, btCalls], fail: () => { failNext = true; } };
  };
  it("is off unless KEEPER_READ_CACHE=on", () => {
    const { conn } = mk();
    assert.equal(installReadCache(conn, {}), null);
  });
  it("dedups concurrent and TTL-window getSlot per commitment, refreshes after the TTL, never caches an error", async () => {
    const { conn, calls, fail } = mk();
    let t = 0;
    installReadCache(conn, { KEEPER_READ_CACHE: "on", KEEPER_READ_CACHE_SLOT_MS: "400" }, () => t);
    const [a, b] = await Promise.all([conn.getSlot("confirmed"), conn.getSlot("confirmed")]);
    assert.equal(a, b);
    assert.equal(calls()[0], 1);
    await conn.getSlot("processed"); // other commitment: own entry
    assert.equal(calls()[0], 2);
    t = 399; await conn.getSlot("confirmed"); assert.equal(calls()[0], 2);
    t = 400; const fresh = await conn.getSlot("confirmed"); assert.equal(calls()[0], 3); assert.ok(fresh > a);
    t = 900; fail();
    await assert.rejects(conn.getSlot("confirmed"));
    assert.equal(await conn.getSlot("confirmed"), fresh + 1); // retried, error not cached
  });
  it("caches getBlockTime per slot but re-asks while the slot has no time yet", async () => {
    const { conn, calls } = mk();
    installReadCache(conn, { KEEPER_READ_CACHE: "on" });
    await conn.getBlockTime(5); await conn.getBlockTime(5);
    assert.equal(calls()[1], 1);
    assert.equal(await conn.getBlockTime(999), null); await conn.getBlockTime(999);
    assert.equal(calls()[1], 3);
  });
});

import { evaluatePushCycle, DEFAULT_THRESHOLDS } from "./alerting.ts";

describe("zero-pushes alert with the gate", () => {
  const t = { ...DEFAULT_THRESHOLDS, zeroPushCycles: 3 };
  it("gated cycles hold the streak (no alert), a failed heartbeat attempt still counts, a landed push resets", () => {
    let z = 0;
    for (let i = 0; i < 20; i++) z = evaluatePushCycle({ cycle: i, registered: 1, attempted: 0, pushed: 0, gated: 1, gatedAll: true }, z, t).zeroStreak;
    assert.equal(z, 0);
    assert.equal(evaluatePushCycle({ cycle: 21, registered: 1, attempted: 0, pushed: 0, gated: 1, gatedAll: true }, z, t).active.length, 0);
    for (let i = 0; i < 3; i++) z = evaluatePushCycle({ cycle: 30 + i, registered: 1, attempted: 1, pushed: 0, gated: 0 }, z, t).zeroStreak;
    assert.equal(z, 3);
    assert.equal(evaluatePushCycle({ cycle: 40, registered: 1, attempted: 1, pushed: 0 }, z, t).active.length, 1);
    assert.equal(evaluatePushCycle({ cycle: 41, registered: 1, attempted: 1, pushed: 1 }, z, t).zeroStreak, 0);
  });
  it("without gated the behaviour is unchanged (attempted 0, pushed 0 counts)", () => {
    assert.equal(evaluatePushCycle({ cycle: 1, registered: 1, attempted: 0, pushed: 0 }, 4, t).zeroStreak, 5);
  });
});

describe("zero-pushes hold scope (N4) and explicit flag", () => {
  it("a cycle that gated only SOME pushes and then aborted is counted, not held", () => {
    const t = { zeroPushCycles: 10 } as never;
    let z = 0;
    for (let i = 0; i < 10; i++) z = evaluatePushCycle({ cycle: i, registered: 2, attempted: 0, pushed: 0, gated: 1 }, z, t).zeroStreak;
    assert.equal(z, 10);
    assert.equal(evaluatePushCycle({ cycle: 10, registered: 2, attempted: 0, pushed: 0, gated: 1 }, z, t).active.length, 1);
    let w = 0;
    for (let i = 0; i < 20; i++) w = evaluatePushCycle({ cycle: i, registered: 2, attempted: 0, pushed: 0, gated: 2, gatedAll: true }, w, t).zeroStreak;
    assert.equal(w, 0);
  });

  it("past-grace recheck: held (provisional) until a status read covering it completes; confirmed if landed or superseded; dropped if not", () => {
    const cfg = { minMoveBps: 10, heartbeatMs: 10_000, slackMs: 1_500, graceMs: 7_000 };
    const mk = () => new PushGate(cfg);
    const cand = (key: string, price: bigint) => ({ key, marketAddress: key, priceE6: price, multi: false, depth: null }) as never;
    // landed late: status read completed after sent+4s and shows landed -> confirmed, not unconfirmed
    {
      const g = mk();
      g.markSent("a", 100n, 0, "a:0", 5n);
      g.reconcile(7_500, () => 5n, 7_400, 4_000);
      assert.equal(g.stats().lateConfirmed, 1);
      assert.equal(g.stats().unconfirmed, 0);
    }
    // no covering read yet: held, still provisional so the unit is not re-sent
    {
      const g = mk();
      g.markSent("a", 100n, 0, "a:0", 5n);
      g.reconcile(7_500, () => 0n, 3_000, 4_000);
      assert.equal(g.stats().pending, 1);
      assert.equal(g.stats().unconfirmed, 0);
      assert.equal(g.select([cand("a", 100n)], 7_600).length, 0, "held pending keeps the unit provisional");
      assert.ok(g.awaitingRecheck(7_600));
      // covering read completes, still not landed -> dropped -> due again
      g.reconcile(8_000, () => 0n, 7_900, 4_000);
      assert.equal(g.stats().pending, 0);
      assert.equal(g.stats().unconfirmed, 1);
      assert.equal(g.stats().recheckDropped, 1);
    }
    // superseded by a newer landed push of ours (landedSeq > seq) -> confirmed
    {
      const g = mk();
      g.markSent("a", 100n, 0, "a:0", 5n);
      g.reconcile(7_500, () => 9n, 3_000, 4_000);
      assert.equal(g.stats().lateConfirmed, 1);
    }
    // RPC never completes: hold bounded by grace + 5 s
    {
      const g = mk();
      g.markSent("a", 100n, 0, "a:0", 5n);
      g.reconcile(11_000, () => 0n, Number.NEGATIVE_INFINITY, 4_000);
      assert.equal(g.stats().pending, 1);
      g.reconcile(12_000, () => 0n, Number.NEGATIVE_INFINITY, 4_000);
      assert.equal(g.stats().pending, 0);
      assert.equal(g.stats().unconfirmed, 1);
    }
    // old call signature (no status info): drops at grace as before
    {
      const g = mk();
      g.markSent("a", 100n, 0, "a:0", 5n);
      g.reconcile(7_500, () => 0n);
      assert.equal(g.stats().unconfirmed, 1);
    }
  });

  it("review M1/M2: a read whose due cutoff is before sent+4s does not cover; a held pending replaced by a newer send is counted", () => {
    const cfg = { minMoveBps: 10, heartbeatMs: 10_000, slackMs: 1_500, graceMs: 7_000 };
    // M1: cutoff 3_900 < 0 + 4_000 -> not covered -> held (the caller passes the read's issue cutoff, not its completion time)
    {
      const g = new PushGate(cfg);
      g.markSent("a", 100n, 0, "a:0", 5n);
      g.reconcile(7_500, () => 0n, 3_900, 4_000);
      assert.equal(g.stats().pending, 1);
      assert.equal(g.stats().unconfirmed, 0);
      g.reconcile(7_600, () => 0n, 4_000, 4_000);
      assert.equal(g.stats().unconfirmed, 1);
    }
    // M2: held, then re-sent (heartbeat) before a covering read -> counted as unconfirmed + heldSuperseded
    {
      const g = new PushGate(cfg);
      g.markSent("a", 100n, 0, "a:0", 5n);
      g.reconcile(7_500, () => 0n, 3_000, 4_000);
      g.markSent("a", 100n, 8_700, "a:0", 6n);
      assert.equal(g.stats().unconfirmed, 1);
      assert.equal(g.stats().heldSuperseded, 1);
    }
    // in-grace replacement (not held) is not counted
    {
      const g = new PushGate(cfg);
      g.markSent("a", 100n, 0, "a:0", 5n);
      g.markSent("a", 100n, 3_000, "a:0", 6n);
      assert.equal(g.stats().unconfirmed, 0);
      assert.equal(g.stats().heldSuperseded, 0);
    }
  });
});
