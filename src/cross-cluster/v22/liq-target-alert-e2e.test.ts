/**
 * J12 finish line 4: "the alert firing in a test on a target older than 30 s".
 * Real LiqTargetWatch -> real AlertSink.reconcile (the exact calls V22Loop.reconcileLiqTargets makes), fake clock, captured ops log.
 * Covers: silent at 30 s, fires critical `liquidation-target-stale` just past 30 s with the account + market + age in the [ALERT] line,
 * deduped inside the cooldown, resolves when the keeper liquidates it, never posted to a configured webhook (ops-only default),
 * and a custom ALERT_LIQ_TARGET_MAX_AGE_MS.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { AlertSink, DEFAULT_THRESHOLDS } from "../alerting.ts";
import { LIQ_TARGET_SCOPE, LiqTargetWatch, DEFAULT_LIQ_TARGET_MAX_AGE_MS } from "./liq-target-watch.ts";

const MARKET = "8Q7pdNVEgx1wLj212oUVCMAqcGKQZtkaPZhf9LxwmhvN";
const PF = "5wqerPcoXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

function rig() {
  let now = 1_000_000;
  const lines: string[] = [];
  const posts: string[] = [];
  const sink = new AlertSink({
    thresholds: { ...DEFAULT_THRESHOLDS, cooldownMs: 900_000 },
    webhookUrl: "https://hooks.example.com/SECRET",
    post: async (_u, b) => { posts.push(b); },
    now: () => now,
    log: (l) => lines.push(l),
    logError: (l) => lines.push(l),
  });
  const watch = new LiqTargetWatch();
  const tick = async () => sink.reconcile(LIQ_TARGET_SCOPE, watch.alerts(now));
  return { sink, watch, tick, lines, posts, at: (ms: number) => { now = 1_000_000 + ms; }, nowMs: () => now };
}

describe("J12 liquidation-target alert, end to end", () => {
  const prev = process.env.KEEPER_J12_ALERTS_EXTERNAL;
  afterEach(() => { if (prev === undefined) delete process.env.KEEPER_J12_ALERTS_EXTERNAL; else process.env.KEEPER_J12_ALERTS_EXTERNAL = prev; });

  it("default threshold is 30 s", () => assert.equal(DEFAULT_LIQ_TARGET_MAX_AGE_MS, 30_000));

  it("silent at exactly 30 s, fires critical past 30 s with account, market and age; deduped; resolves on liquidation; never posted", async () => {
    delete process.env.KEEPER_J12_ALERTS_EXTERNAL;
    const r = rig();
    r.watch.noteLiquidatable(MARKET, "J12D/USDC", PF, r.nowMs(), "refused");
    r.at(30_000);
    assert.deepEqual(await r.tick(), [], "exactly 30 s: not yet");
    r.at(31_500);
    const fired = await r.tick();
    assert.equal(fired.length, 1);
    assert.equal(fired[0].kind, "liquidation-target-stale");
    assert.equal(fired[0].severity, "critical");
    const line = r.lines.find((l) => l.startsWith("[ALERT] "))!;
    assert.ok(line.includes(PF) && line.includes(MARKET) && /not liquidated for 32 s \(threshold 30 s/.test(line), line);
    // deduped inside the cooldown while still open
    r.at(40_000);
    assert.deepEqual(await r.tick(), []);
    assert.equal(r.lines.filter((l) => l.startsWith("[ALERT] ")).length, 1);
    // the keeper liquidates it: round record `landed` -> the target ends and the alert resolves
    r.watch.noteRound(MARKET, "J12D/USDC", [{ key: PF, result: "landed" }], r.nowMs());
    r.at(41_000);
    await r.tick();
    assert.equal(r.lines.filter((l) => l.startsWith("[ALERT-RESOLVED]")).length, 1);
    // ops channel only: nothing reached the configured webhook (negative control below flips it)
    assert.equal(r.posts.length, 0);
  });

  it("negative control: a target liquidated at 29 s never alerts", async () => {
    const r = rig();
    r.watch.noteLiquidatable(MARKET, "J12D/USDC", PF, r.nowMs());
    r.at(29_000);
    r.watch.noteRound(MARKET, "J12D/USDC", [{ key: PF, result: "landed" }], r.nowMs());
    r.at(60_000);
    assert.deepEqual(await r.tick(), []);
    assert.equal(r.lines.filter((l) => l.startsWith("[ALERT]")).length, 0);
  });

  it("negative control: KEEPER_J12_ALERTS_EXTERNAL=on posts it to the webhook", async () => {
    process.env.KEEPER_J12_ALERTS_EXTERNAL = "on";
    const r = rig();
    r.watch.noteLiquidatable(MARKET, "J12D/USDC", PF, r.nowMs());
    r.at(31_000);
    await r.tick();
    assert.equal(r.posts.length, 1);
  });

  it("custom threshold (ALERT_LIQ_TARGET_MAX_AGE_MS equivalent): 5 s", async () => {
    const r = rig();
    const w = new LiqTargetWatch(5_000);
    w.noteLiquidatable(MARKET, "J12D/USDC", PF, r.nowMs());
    r.at(5_001);
    assert.equal(w.alerts(r.nowMs()).length, 1);
    r.at(4_999);
    assert.equal(w.alerts(r.nowMs()).length, 0);
  });
});
