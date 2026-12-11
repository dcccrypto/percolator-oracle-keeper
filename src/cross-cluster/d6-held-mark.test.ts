/**
 * D6 (2026-12-10): what the held-mark guard withholds. Clamp edges are pushed once, unchanged holds are withheld, a
 * flapping source cannot hold the mark away indefinitely, a pegged source whose update marker advances keeps pushing and
 * a source whose marker is stale is withheld. Runs the REAL breaker through the trace driver (j1-trace-driver.ts).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { heldMarkDecision, type HeldMarkInput } from "./held-mark-guard.ts";
import { runTrace, type TraceEvent } from "./j1-trace-driver.ts";

const base = (over: Partial<HeldMarkInput> = {}): HeldMarkInput => ({
  smoothedUsd: 100, acceptedUsd: 100, baselineUsd: 100, sourceUnchangedSince: null, nowMs: 1_000_000,
  frozenWithholdMs: 600_000, deadlineUrgent: false, enabled: true, ...over,
});

describe("D6 clamp pushes each new band edge once", () => {
  it("a band edge that differs from the last pushed value is pushed", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100 }));
    assert.equal(d.withhold, false);
    const up = heldMarkDecision(base({ smoothedUsd: 140, acceptedUsd: 130, baselineUsd: 100 }));
    assert.equal(up.withhold, false);
  });
  it("the same edge again (it is now the baseline) is a hold and is withheld", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 70 }));
    assert.equal(d.withhold, true);
    assert.equal(d.reason, "hold");
  });
  it("real breaker, source drops to 50 for 8 min: the mark steps down by pushes, then no value is re-pushed", () => {
    const ev = runTrace({
      priceAt: (t) => (t < 60_000 ? 100 : 50), durationMs: 540_000, enabled: true, frozenWithholdMs: 3_600_000,
    });
    const pushedAfterStep = ev.filter((e) => e.t_ms >= 60_000 && e.push);
    assert.ok(pushedAfterStep.length >= 1, "the first band edge must be pushed so exits and liquidations progress");
    assert.ok(pushedAfterStep.some((e) => e.breaker === "clamp"), "a clamp edge was pushed");
    // a held value is never pushed, and a clamp edge is never pushed twice in a row
    assert.equal(pushedAfterStep.filter((e) => e.breaker === "hold").length, 0, "a held value was re-pushed");
    const edges = pushedAfterStep.filter((e) => e.breaker === "clamp").map((e) => e.price_e6);
    for (let i = 1; i < edges.length; i++) assert.notEqual(edges[i], edges[i - 1], "an unchanged edge was re-pushed");
    // and the held value is withheld on the cycles in between
    assert.ok(ev.some((e) => e.t_ms >= 60_000 && !e.push && e.reason === "hold"), "the unchanged held value is withheld");
  });
});

/** Port of /tmp/att-j1/flip.ts (attacker seat, council j1-838-545): the source flips +45% / -45% every 240 s. */
describe("D6 +-45% flip every 240 s for 3 h", () => {
  const flip = (t: number): number => (Math.floor(t / 240_000) % 2 ? 0.55 : 1.45);
  const ev: TraceEvent[] = runTrace({ priceAt: (t) => (t === 0 ? 1.0 : flip(t)), durationMs: 3 * 3_600_000, enabled: true, frozenWithholdMs: 7_200_000, cycleMs: 4_000 });
  const pushes = ev.filter((e) => e.push);
  it("pushes at least once per distinct pushed value, and never the same value back to back", () => {
    const distinct = new Set(pushes.map((e) => e.price_e6));
    assert.ok(distinct.size >= 4, `distinct pushed values ${distinct.size}`);
    assert.ok(pushes.length >= distinct.size);
    for (let i = 1; i < pushes.length; i++) assert.notEqual(pushes[i].price_e6, pushes[i - 1].price_e6);
  });
  it("no unbounded withhold: the longest stretch without a push stays bounded (pre-D6: 3 h, 0 pushes)", () => {
    let last = 0, maxGap = 0;
    for (const e of ev) if (e.push) { maxGap = Math.max(maxGap, e.t_ms - last); last = e.t_ms; }
    maxGap = Math.max(maxGap, 3 * 3_600_000 - last);
    assert.ok(pushes.length >= 40, `only ${pushes.length} pushes in 3 h`);
    assert.ok(maxGap <= 600_000, `longest no-push gap ${maxGap / 1000}s`);
  });
});

describe("D6 frozen source: the source's own update marker decides", () => {
  const HOUR = 3_600_000;
  it("a pegged price whose marker advances keeps pushing past the frozen threshold", () => {
    const ev = runTrace({
      priceAt: () => 100, durationMs: 3 * HOUR, enabled: true, frozenWithholdMs: HOUR, cycleMs: 30_000,
      markerAt: (t) => BigInt(Math.floor(t / 60_000)),
    });
    assert.equal(ev.filter((e) => e.t_ms > 0 && !e.push).length, 0, "a live pegged source must never be withheld");
    assert.ok(ev.every((e) => e.reason !== "source-frozen"));
  });
  it("a stale marker (and a flat price) is withheld once it has not advanced for the threshold", () => {
    const ev = runTrace({
      priceAt: () => 100, durationMs: 3 * HOUR, enabled: true, frozenWithholdMs: HOUR, cycleMs: 30_000,
      markerAt: (t) => (t < HOUR / 2 ? BigInt(Math.floor(t / 60_000)) : 29n), // advances for 30 min, then stops
    });
    const withheld = ev.filter((e) => !e.push && e.reason === "source-frozen");
    assert.ok(withheld.length > 0, "a source whose marker stopped must be withheld");
    // marker last advanced at ~30 min: the first withhold is at ~90 min, not before
    assert.ok(withheld[0].t_ms >= HOUR / 2 + HOUR - 60_000, `first withhold at ${withheld[0].t_ms / 1000}s`);
    assert.ok(withheld[0].t_ms <= HOUR / 2 + HOUR + 120_000);
  });
  it("a marker that resumes ends the withhold on the next cycle", () => {
    const ev = runTrace({
      priceAt: () => 100, durationMs: 4 * HOUR, enabled: true, frozenWithholdMs: HOUR, cycleMs: 30_000,
      markerAt: (t) => (t < HOUR ? BigInt(t) : t < 2.5 * HOUR ? 1n : BigInt(t)),
    });
    const lastWithheld = [...ev].reverse().find((e) => !e.push);
    assert.ok(lastWithheld && lastWithheld.t_ms < 2.5 * HOUR + 60_000);
    assert.ok(ev.filter((e) => e.t_ms >= 2.5 * HOUR + 60_000).every((e) => e.push));
  });
  it("an adapter with no marker keeps the price-unchanged rule", () => {
    const ev = runTrace({ priceAt: () => 100, durationMs: 3 * HOUR, enabled: true, frozenWithholdMs: HOUR, cycleMs: 30_000 });
    assert.ok(ev.some((e) => !e.push && e.reason === "source-frozen"));
  });
});
