/**
 * J1: the held-mark guard (held-mark-guard.ts) as a pure function, driven against the REAL circuit breaker
 * (j1-trace-driver.ts), and its /health + alert surfaces.
 *
 * runCycle is not exported and needs a full Connection / registry / pool stack; no fake-Connection harness exists in
 * the repo (breaker-commit.test.ts mentions runCycle only in a comment), so the loop wiring is covered through the same
 * composition the loop uses (the exported splitBreakerCommit / commitPublishedBreakerState / acceptedPublishPrice) and
 * the exported endHeldMarkRuns / fullyHeldMarketCount.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyHeldMark, heldMarkDecision, heldMarkMessage, heldMarkWithholdEnabled, parseFrozenSourceWithholdMs,
  type HeldMarkInput,
} from "./held-mark-guard.ts";
import { DEFAULT_THRESHOLDS, evaluateMarketPush, evaluatePushCycle, type MarketPushSample } from "./alerting.ts";
import { endHeldMarkRuns, fullyHeldMarketCount, newMarketStat, marketPushSample } from "./keeper-loop.ts";
import { CYCLE_MS, FROZEN_WITHHOLD_MS, runTrace, type TraceEvent } from "./j1-trace-driver.ts";

const base = (over: Partial<HeldMarkInput> = {}): HeldMarkInput => ({
  smoothedUsd: 100, acceptedUsd: 100, baselineUsd: 100, sourceUnchangedSince: null, nowMs: 1_000_000,
  frozenWithholdMs: 600_000, deadlineUrgent: false, enabled: true, ...over,
});

describe("J1 classify / decide", () => {
  it("hold: accepted == baseline != smoothed", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 70 }));
    assert.deepEqual(d, { withhold: true, reason: "hold", urgentOverride: false, pushHeld: false });
  });
  it("clamp down: accepted strictly between baseline and a lower source (D6: a new edge is pushed)", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100 }));
    assert.deepEqual(d, { withhold: false, reason: "clamp", urgentOverride: false, pushHeld: false });
  });
  it("clamp up (D6: pushed)", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 140, acceptedUsd: 130, baselineUsd: 100 }));
    assert.deepEqual(d, { withhold: false, reason: "clamp", urgentOverride: false, pushHeld: false });
  });
  it("in-threshold publish has no reason", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 105, acceptedUsd: 105 }));
    assert.deepEqual(d, { withhold: false, reason: null, urgentOverride: false, pushHeld: false });
  });
  it("unseeded baseline 0 is never a hold", () => {
    assert.equal(classifyHeldMark(base({ smoothedUsd: 50, acceptedUsd: 50, baselineUsd: 0 })), null);
    // even an accepted != smoothed with no baseline is a clamp, never a hold
    assert.notEqual(classifyHeldMark(base({ smoothedUsd: 50, acceptedUsd: 0, baselineUsd: 0 })), "hold");
  });
  it("frozen: >= threshold fires, 1 ms below does not", () => {
    const since = 1_000_000 - 600_000;
    assert.equal(classifyHeldMark(base({ sourceUnchangedSince: since })), "source-frozen");
    assert.equal(classifyHeldMark(base({ sourceUnchangedSince: since + 1 })), null);
    assert.equal(heldMarkDecision(base({ sourceUnchangedSince: since })).withhold, true);
  });
  it("frozen disabled with 0 (and with a negative value)", () => {
    assert.equal(classifyHeldMark(base({ sourceUnchangedSince: 0, frozenWithholdMs: 0 })), null);
    assert.equal(classifyHeldMark(base({ sourceUnchangedSince: 0, frozenWithholdMs: -1 })), null);
  });
  it("no raw reading yet is not frozen", () => {
    assert.equal(classifyHeldMark(base({ sourceUnchangedSince: null })), null);
  });
  it("enabled=false never withholds but still reports the reason", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 70, enabled: false }));
    assert.deepEqual(d, { withhold: false, reason: "hold", urgentOverride: false, pushHeld: false });
    const f = heldMarkDecision(base({ sourceUnchangedSince: 0, enabled: false }));
    assert.deepEqual(f, { withhold: false, reason: "source-frozen", urgentOverride: false, pushHeld: false });
  });
  it("stale-resolve urgency overrides: pushes, flagged (pin-only urgency does not, j1c-pin-urgency-held.test.ts)", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 70, deadlineUrgent: true, staleDeadlineUrgent: true }));
    assert.deepEqual(d, { withhold: false, reason: "hold", urgentOverride: true, pushHeld: false });
  });
  it("urgent with nothing held is not an override", () => {
    assert.deepEqual(heldMarkDecision(base({ deadlineUrgent: true, staleDeadlineUrgent: true })), { withhold: false, reason: null, urgentOverride: false, pushHeld: false });
  });
  it("message keeps the push-withheld prefix for every reason", () => {
    for (const r of ["hold", "clamp", "source-frozen"] as const) assert.match(heldMarkMessage(r), /^push withheld: /);
  });
});

describe("J1 env parsing", () => {
  it("withhold is on unless exactly off / 0 / false (any case)", () => {
    assert.equal(heldMarkWithholdEnabled(undefined), true);
    for (const v of ["off", "0", "false", "OFF", " False "]) assert.equal(heldMarkWithholdEnabled(v), false, v);
    for (const v of ["on", "1", "true", "garbage", "", "of"]) assert.equal(heldMarkWithholdEnabled(v), true, v);
  });
  it("frozen ms: unset / blank -> fallback, 0 ok, bad values throw", () => {
    assert.equal(parseFrozenSourceWithholdMs(undefined, 7200000), 7200000);
    assert.equal(parseFrozenSourceWithholdMs("", 7200000), 7200000);
    assert.equal(parseFrozenSourceWithholdMs("0", 7200000), 0);
    assert.equal(parseFrozenSourceWithholdMs("600000", 7200000), 600000);
    for (const v of ["-1", "1.5", "x", "1e3x", "NaN"]) assert.throws(() => parseFrozenSourceWithholdMs(v, 1), /non-negative integer/, v);
  });
});

// ── Real breaker ──────────────────────────────────────────────────────────────

const STEADY = 60_000;
const run = (priceAt: (t: number) => number, durationMs: number, extra: Partial<Parameters<typeof runTrace>[0]> = {}) =>
  runTrace({ priceAt, durationMs, enabled: true, frozenWithholdMs: FROZEN_WITHHOLD_MS, ...extra });
const E6 = (usd: number) => usd * 1e6;

function snapAssertions(ev: TraceEvent[], target: number) {
  const firstAfter = ev.find((e) => e.t_ms >= STEADY && e.push && e.breaker === "snap");
  assert.ok(firstAfter, "the snap is pushed after the move");
  assert.equal(firstAfter.breaker, "snap");
  assert.equal(firstAfter.price_e6, E6(target));
  assert.ok(firstAfter.t_ms - STEADY >= 300_000, `snap at ${firstAfter.t_ms - STEADY} ms after the move`);
  const checks = ev.filter((e) => e.t_ms >= STEADY && e.t_ms <= firstAfter.t_ms).length;
  assert.ok(checks >= 20, `${checks} checks`);
  const after = ev.filter((e) => e.t_ms > firstAfter.t_ms);
  assert.ok(after.length > 0 && after.every((e) => e.push && e.price_e6 === E6(target) && e.reason === null), "pushes resume every cycle");
  return firstAfter;
}

describe("J1 against the real circuit breaker (live config, 1.5 s cycles)", () => {
  it("(a) RUG 100 -> 50: only the new band edge is pushed (once) between the move and the K-3 snap", () => {
    const ev = run((t) => (t < STEADY ? 100 : 50), STEADY + 400_000);
    assert.ok(ev.filter((e) => e.t_ms < STEADY).every((e) => e.push && e.price_e6 === E6(100)));
    const snap = snapAssertions(ev, 50);
    const gap = ev.filter((e) => e.t_ms >= STEADY && e.t_ms < snap.t_ms);
    assert.ok(gap.length > 0);
    assert.ok(gap.every((e) => e.breaker === "null" || e.breaker === "clamp" || e.breaker === "hold"));
    const gapPushes = gap.filter((e) => e.push);
    assert.equal(gapPushes.length, 1, "exactly the band edge is pushed, once");
    assert.ok(gapPushes[0].breaker === "clamp" && gapPushes[0].price_e6 === E6(70));
    assert.ok(gap.filter((e) => e.breaker === "hold").every((e) => !e.push), "the unchanged held value is withheld");
  });

  it("(a) RUG, enabled=false (pre-J1): the clamp edge and the held mark are pushed every cycle", () => {
    const ev = run((t) => (t < STEADY ? 100 : 50), STEADY + 400_000, { enabled: false });
    const clamp = ev.find((e) => e.breaker === "clamp");
    assert.ok(clamp && clamp.push && clamp.price_e6 === E6(70) && clamp.reason === "clamp");
    const holds = ev.filter((e) => e.breaker === "hold");
    assert.ok(holds.length > 100);
    assert.ok(holds.every((e) => e.push && e.price_e6 === E6(70) && e.reason === "hold"));
    // only the unconfirmed-trip cycles (breaker null) are silent, and only before the first clamp / right after it
    const silent = ev.filter((e) => !e.push);
    assert.ok(silent.length <= 2 * 2, `${silent.length} silent cycles`);
    assert.ok(silent.every((e) => e.breaker === "null"));
    // the snap itself is unchanged by the policy: same time, same price
    const snap = ev.find((e) => e.breaker === "snap");
    const headSnap = run((t) => (t < STEADY ? 100 : 50), STEADY + 400_000).find((e) => e.breaker === "snap");
    assert.ok(snap && headSnap);
    assert.equal(snap.t_ms, headSnap.t_ms);
    assert.equal(snap.price_e6, E6(50));
  });

  it("(b) CLAMP-UP pump 100 -> 140: mirror", () => {
    const ev = run((t) => (t < STEADY ? 100 : 140), STEADY + 400_000);
    const snap = snapAssertions(ev, 140);
    const gap = ev.filter((e) => e.t_ms >= STEADY && e.t_ms < snap.t_ms);
    assert.deepEqual(gap.filter((e) => e.push).map((e) => [e.breaker, e.price_e6]), [["clamp", E6(130)]], "the band edge is pushed once, nothing else");
    const off = run((t) => (t < STEADY ? 100 : 140), STEADY + 400_000, { enabled: false });
    const edge = off.find((e) => e.breaker === "clamp");
    assert.ok(edge && edge.push && edge.price_e6 === E6(130));
  });

  it("(c) FROZEN: pushes every cycle until the window, none after, one changed tick resumes", () => {
    const flipAt = 900_000;
    const ev = run((t) => (t < flipAt ? 100 : 100.5), flipAt + 30_000);
    for (const e of ev) {
      if (e.t_ms < FROZEN_WITHHOLD_MS) assert.ok(e.push && e.reason === null, `t=${e.t_ms}`);
      else if (e.t_ms < flipAt) assert.ok(!e.push && e.reason === "source-frozen", `t=${e.t_ms}`);
      else assert.ok(e.push && e.reason === null && e.price_e6 === E6(100.5), `t=${e.t_ms}`);
    }
    // exactly at the threshold the first withheld cycle appears, one cycle before it does not
    assert.equal(ev.find((e) => !e.push)?.t_ms, FROZEN_WITHHOLD_MS);
    assert.equal(ev.find((e) => e.t_ms === FROZEN_WITHHOLD_MS - CYCLE_MS)?.push, true);
    // frozen rule off: pushes forever
    assert.ok(run(() => 100, 900_000, { frozenWithholdMs: 0 }).every((e) => e.push));
    // enabled=false: pushes forever
    assert.ok(run(() => 100, 900_000, { enabled: false }).every((e) => e.push));
  });

  it("(d) a spike that reverts before confirming publishes nothing new and never starts a withheld run", () => {
    const ev = run((t) => (t >= 30_000 && t < 33_000 ? 200 : 100), 120_000); // 2 spike cycles < confirmTrips 3
    const spike = ev.filter((e) => e.t_ms >= 30_000 && e.t_ms < 33_000);
    assert.equal(spike.length, 2);
    assert.ok(spike.every((e) => !e.push && e.breaker === "null"));
    assert.ok(ev.filter((e) => e.push).every((e) => e.price_e6 === E6(100)));
    assert.ok(ev.every((e) => e.reason === null), "no held reason ever");
    assert.ok(ev.filter((e) => e.t_ms >= 33_000).every((e) => e.push));
    // no silent run longer than the trip cycles
    let run_ = 0, longest = 0;
    for (const e of ev) { run_ = e.push ? 0 : run_ + 1; longest = Math.max(longest, run_); }
    assert.ok(longest <= 2, `longest silent run ${longest}`);
  });

  it("(e) stale-resolve urgency mid-hold: pushes resume while urgent, withheld again after", () => {
    const urgentFrom = 120_000, urgentTo = 150_000;
    const ev = run((t) => (t < STEADY ? 100 : 50), STEADY + 200_000, { staleUrgentAt: (t) => t >= urgentFrom && t < urgentTo });
    const inWin = ev.filter((e) => e.t_ms >= urgentFrom && e.t_ms < urgentTo);
    const pushed = inWin.filter((e) => e.breaker === "clamp" || e.breaker === "hold");
    assert.ok(pushed.length > 0 && pushed.every((e) => e.push && e.reason !== null), "held marks pushed while urgent");
    const before = ev.filter((e) => e.t_ms >= STEADY && e.t_ms < urgentFrom);
    assert.ok(before.filter((e) => e.push).every((e) => e.breaker === "clamp"), "only the new band edge");
    assert.ok(before.filter((e) => e.breaker === "hold").every((e) => !e.push));
    const after = ev.filter((e) => e.t_ms >= urgentTo && e.t_ms < STEADY + 300_000);
    assert.ok(after.length > 0 && after.every((e) => !e.push), "withheld again once not urgent");
  });
});

// ── Health / alerts ───────────────────────────────────────────────────────────

const T = DEFAULT_THRESHOLDS;
const NOW = 10_000_000;
const sample = (over: Partial<MarketPushSample> = {}): MarketPushSample => ({
  label: "X/USDC", market: "Mkt", noPushCycles: 0, lastPushAt: NOW - 2_000, lastError: null, markGap: null,
  sourceUnchangedSince: NOW - 60_000, terminal: false, ...over,
});

describe("J1 evaluateMarketPush with heldMark", () => {
  it("status mark-held, one warn mark-held alert", () => {
    const r = evaluateMarketPush(sample({ heldMark: { reason: "clamp", since: NOW - 45_000 } }), T, NOW);
    assert.equal(r.status, "mark-held");
    assert.equal(r.active.length, 1);
    assert.equal(r.active[0].kind, "mark-held");
    assert.equal(r.active[0].severity, "warn");
    assert.match(r.active[0].message, /withheld for 45s \(clamp\)/);
  });
  it("market-no-push is suppressed even far past the threshold", () => {
    const r = evaluateMarketPush(sample({ noPushCycles: T.marketNoPushCycles + 5_000, heldMark: { reason: "hold", since: NOW - 1_000 } }), T, NOW);
    assert.equal(r.status, "mark-held");
    assert.ok(!r.active.some((a) => a.kind === "market-no-push"));
    // without heldMark the same sample is a no-push
    assert.equal(evaluateMarketPush(sample({ noPushCycles: T.marketNoPushCycles }), T, NOW).status, "no-push");
  });
  it("mark-lagging still fires alongside", () => {
    const r = evaluateMarketPush(
      sample({ heldMark: { reason: "hold", since: NOW - 600_000 }, markGap: { pct: 40, ageMs: 600_000, checks: 400, dir: -1 } }), T, NOW);
    assert.equal(r.status, "mark-held");
    assert.deepEqual(r.active.map((a) => a.kind).sort(), ["mark-held", "mark-lagging"]);
  });
  it("source-frozen still fires, with the J1 wording when the reason is source-frozen", () => {
    const frozen = { sourceUnchangedSince: NOW - T.sourceFrozenMs };
    const r = evaluateMarketPush(sample({ ...frozen, heldMark: { reason: "source-frozen", since: NOW - 1_000 } }), T, NOW);
    assert.equal(r.status, "mark-held");
    const f = r.active.find((a) => a.kind === "source-frozen");
    assert.ok(f);
    assert.match(f.message, /stopped pushing it/);
    const other = evaluateMarketPush(sample({ ...frozen, heldMark: { reason: "hold", since: NOW - 1_000 } }), T, NOW);
    assert.match(other.active.find((a) => a.kind === "source-frozen")!.message, /keeps republishing/);
    const none = evaluateMarketPush(sample(frozen), T, NOW);
    assert.equal(none.status, "source-frozen");
    assert.match(none.active[0].message, /keeps republishing/);
  });
  it("marketPushSample carries heldMark (null when unset)", () => {
    const st = newMarketStat({ label: "A", marketAddress: "M", poolAddress: "p", dexType: "pumpswap" });
    assert.equal(marketPushSample(st, false).heldMark, null);
    st.heldMark = { reason: "hold", since: 5 };
    assert.deepEqual(marketPushSample(st, false).heldMark, { reason: "hold", since: 5 });
  });
});

describe("J1 endHeldMarkRuns / fullyHeldMarketCount / evaluatePushCycle", () => {
  const mk = (addr: string, key: string, held: boolean) => {
    const s = newMarketStat({ label: key, marketAddress: addr, poolAddress: "p", dexType: "pumpswap" });
    s.heldMark = held ? { reason: "hold", since: 1 } : null;
    return Object.assign(s, { key });
  };
  it("endHeldMarkRuns clears heldMark only for units not withheld this cycle (keyed by key, else market address)", () => {
    const a = mk("M1", "M1", true), b = mk("M2", "M2", true), c = mk("M3", "M3:1", true);
    endHeldMarkRuns([a, b, c], new Set(["M1", "M3:1"]));
    assert.ok(a.heldMark && c.heldMark);
    assert.equal(b.heldMark, null);
    const d = { marketAddress: "M9", heldMark: { reason: "clamp" as const, since: 1 } };
    endHeldMarkRuns([d], new Set(["M9"]));
    assert.ok(d.heldMark);
    endHeldMarkRuns([d], new Set());
    assert.equal(d.heldMark, null);
  });
  it("fullyHeldMarketCount: single-asset, multi-asset partial, multi-asset all held", () => {
    const stats = [
      mk("S1", "S1", true), mk("S2", "S2", false),
      mk("P", "P:0", true), mk("P", "P:1", false),
      mk("Q", "Q:0", true), mk("Q", "Q:1", true),
    ];
    assert.equal(fullyHeldMarketCount(stats, ["S1", "S2", "P", "Q"]), 2); // S1 and Q
    assert.equal(fullyHeldMarketCount(stats, ["P"]), 0);
    assert.equal(fullyHeldMarketCount(stats, ["Q", "Q"]), 1, "duplicates counted once");
    assert.equal(fullyHeldMarketCount(stats, ["unknown"]), 0);
    assert.equal(fullyHeldMarketCount([], ["S1"]), 0);
  });
  it("evaluatePushCycle with registered reduced to 0 does not extend the zero streak (reporting is skipped by the caller's math)", () => {
    const held = 3, registered = 3 - held;
    const r = evaluatePushCycle({ cycle: 9, registered, attempted: 0, pushed: 0 }, 7, T);
    assert.equal(r.zeroStreak, 0);
    assert.equal(r.active.length, 0);
    // contrast: not reduced -> the streak extends
    assert.equal(evaluatePushCycle({ cycle: 9, registered: 3, attempted: 0, pushed: 0 }, 7, T).zeroStreak, 8);
  });
});
