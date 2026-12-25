import test from "node:test";
import assert from "node:assert/strict";
import { computeValue, evalObs, isDue, medianUnits, toUnits, type Obs } from "./value.ts";
import type { Policy } from "./policy.ts";

const NOW = 1_800_000_000;
const policy = (o: Partial<Policy> = {}): Policy => ({ market: "X", feed: "f", class: "major", unitExp: -6, sources: [], maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8, ...o });
const ob = (price: number | undefined, ageSec = 1, maxAgeSec = 15, kind = "fixed"): Obs => ({ kind, id: `${kind}:${price}:${ageSec}`, maxAgeSec, ...(price !== undefined ? { price, time: NOW - ageSec } : { err: "boom" }) });

test("toUnits: E6 integer scaled by unitExp; zero / absurd prices are refused", () => {
  assert.equal(toUnits(57.123456, -6), 57_123_456n);
  assert.equal(toUnits(1.9e-6, -12), 1_900_000n);
  assert.equal(toUnits(0, -6), null);
  assert.equal(toUnits(0.0000001, -6), null);
  assert.equal(toUnits(2e7, -6), null); // > 1e12 units
  assert.equal(toUnits(NaN, -6), null);
});
test("median: odd = the middle; even = mean of the two middle values (rounded down)", () => {
  assert.equal(medianUnits([5n, 1n, 3n]), 3n);
  assert.equal(medianUnits([4n, 1n, 2n, 10n]), 3n);
  assert.equal(medianUnits([1n, 2n]), 1n);
  assert.equal(medianUnits([7n]), 7n);
});
test("value: 3 fresh sources -> median, conf = half the spread, pubTime = the OLDEST used source time", () => {
  const v = computeValue(policy(), [ob(100.0, 1), ob(100.4, 6), ob(100.2, 3)], NOW);
  assert.ok(v.ok);
  assert.equal(v.price, 100_200_000n);
  assert.equal(v.conf, 200_000n); // (100.4 - 100.0) / 2
  assert.equal(v.pubTime, BigInt(NOW - 6));
  assert.equal(v.used.length, 3);
});
test("value: 2 sources (even count) -> mean of both, conf = half the spread", () => {
  const v = computeValue(policy(), [ob(100.0), ob(100.4)], NOW);
  assert.ok(v.ok);
  assert.equal(v.price, 100_200_000n); assert.equal(v.conf, 200_000n);
});
test("one pool and Jupiter: the pool's average is the price, so it stands still while Jupiter's last trade flips by 1.9 %; Jupiter is still needed, and only checked", () => { // regression (AL-57): the middle of the two jumped 0.9 % every 20 s
  const pool = (p: number, age = 1) => ob(p, age, 15, "pool"), jup = (p: number | undefined, age = 1) => ob(p, age, 15, "jupiter-v3"), P = policy({ maxSpreadBps: 200 }), price = (l: Obs[]) => { const v = computeValue(P, l, NOW); return v.ok ? v.price : v.reason; };
  for (const j of [99.05, 100.95, 99.05]) assert.equal(price([pool(100), jup(j)]), 100_000_000n);
  assert.equal(price([jup(100.95), pool(100)]), 100_000_000n); // whatever the order
  const v = computeValue(P, [pool(100, 6), jup(100.95)], NOW); assert.ok(v.ok); assert.equal(v.conf, 475_000n); assert.equal(v.pubTime, BigInt(NOW - 6));
  assert.equal(price([pool(100), jup(undefined)]), "min_sources"); assert.equal(price([pool(100), jup(100, 60)]), "min_sources"); assert.equal(price([pool(100, 60), jup(100)]), "min_sources");
  assert.equal(price([pool(100), jup(102.1)]), "spread"); assert.equal(price([pool(100), jup(97.9)]), "spread");
  assert.equal(price([pool(100), pool(101), jup(100.4)]), 100_400_000n); // two pools: the middle of the three, as before
  assert.equal(price([pool(100), pool(101, 60), jup(100.95)]), 100_000_000n); // one of them is too old
  assert.equal(price([ob(100, 1, 15, "pyth-hermes"), jup(101)]), 100_500_000n); // no pool: as before
});
test("a stale source is DROPPED, not carried: its outlier price does not count, its time does not set pubTime", () => {
  const v = computeValue(policy(), [ob(100.0, 1), ob(100.2, 2), ob(500, 60)], NOW);
  assert.ok(v.ok);
  assert.equal(v.used.length, 2);
  assert.equal(v.all.find((x) => x.price === 500)!.state, "stale");
  assert.equal(v.price, 100_100_000n);
  assert.equal(v.pubTime, BigInt(NOW - 2));
});
test("each source has its OWN max age", () => {
  const a = ob(100, 20, 30), b = ob(100, 20, 15);
  assert.equal(evalObs(policy(), a, NOW).state, "fresh");
  assert.equal(evalObs(policy(), b, NOW).state, "stale");
});
test("failed (error) sources and future-dated sources are dropped; one failing source never fails the market", () => {
  const f = { ...ob(100, 0), time: NOW + 60 };
  const v = computeValue(policy({ minSources: 2 }), [ob(undefined), f, ob(100, 1), ob(100.1, 1)], NOW);
  assert.ok(v.ok); assert.equal(v.used.length, 2);
  assert.deepEqual(v.all.map((x) => x.state), ["error", "future", "fresh", "fresh"]);
});
test("minSources: fewer fresh than required -> skip with reason min_sources", () => {
  const v = computeValue(policy({ minSources: 3 }), [ob(100, 1), ob(100, 1), ob(100, 99)], NOW);
  assert.ok(!v.ok); assert.equal(v.reason, "min_sources");
});
test("spread wider than maxSpreadBps -> skip (reason spread); exactly at the limit passes", () => {
  const wide = computeValue(policy({ maxSpreadBps: 100 }), [ob(100), ob(102)], NOW);
  assert.ok(!wide.ok); assert.equal(wide.reason, "spread");
  const edge = computeValue(policy({ maxSpreadBps: 100 }), [ob(100), ob(101)], NOW); // 1.0 / 100.5 = 99.5 bps
  assert.ok(edge.ok);
});
test("conf cap: conf*1e4 > confCapBps*price is skipped locally (the program would skip the entry)", () => {
  const p = policy({ maxSpreadBps: 1000 });
  // spread 0.6 of price 100.3 -> conf 0.3 -> 29.9 bps
  assert.ok(!computeValue(p, [ob(100), ob(100.6)], NOW, { confCapBps: 25n }).ok);
  const r = computeValue(p, [ob(100), ob(100.6)], NOW, { confCapBps: 25n }); assert.ok(!r.ok); assert.equal(r.reason, "conf_cap");
  assert.ok(computeValue(p, [ob(100), ob(100.6)], NOW, { confCapBps: 30n }).ok);
});
test("on-chain maxAgeSecs: a source older than it (minus the landing margin) is DROPPED, so the market still posts from the others; if too few remain it is skipped", () => {
  const p = policy({ minSources: 2 });
  const v = computeValue(p, [ob(100, 2, 60), ob(100.1, 3, 60), ob(100.2, 32, 60)], NOW, { maxAgeSecs: 30n });
  assert.ok(v.ok); assert.equal(v.used.length, 2); assert.equal(v.all[2]!.state, "stale"); assert.equal(v.pubTime, BigInt(NOW - 3));
  const edge = computeValue(p, [ob(100, 2, 60), ob(100.1, 27, 60), ob(100.2, 28, 60)], NOW, { maxAgeSecs: 30n }); // 30 s - 3 s landing margin = 27 s is the last fresh age
  assert.ok(edge.ok); assert.deepEqual(edge.all.map((x) => x.state), ["fresh", "fresh", "stale"]);
  const few = computeValue(p, [ob(100, 2, 60), ob(100.1, 40, 60)], NOW, { maxAgeSecs: 30n });
  assert.ok(!few.ok); assert.equal(few.reason, "min_sources");
});
test("pubTime older than this key's stored post is skipped locally (the program would skip it)", () => {
  const p = policy();
  const reg = computeValue(p, [ob(100, 5), ob(100, 6)], NOW, { storedPubTime: BigInt(NOW - 1) });
  assert.ok(!reg.ok); assert.equal(reg.reason, "pubtime_regress");
  assert.ok(computeValue(p, [ob(100, 5), ob(100, 6)], NOW, { storedPubTime: BigInt(NOW - 6) }).ok);
});
test("due: first post, move > moveBps, heartbeat; not due otherwise", () => {
  const p = { moveBps: 10, heartbeatSec: 8 };
  const last = { price: 100_000_000n, atSec: NOW };
  assert.deepEqual(isDue(p, 100_000_000n, undefined, NOW), { due: true, why: "first" });
  assert.equal(isDue(p, 100_000_000n, last, NOW + 1).due, false);
  assert.equal(isDue(p, 100_100_000n, last, NOW + 1).due, false); // exactly 10 bps: not more than moveBps
  assert.deepEqual(isDue(p, 100_100_001n, last, NOW + 1), { due: true, why: "move" });
  assert.deepEqual(isDue(p, 99_899_000n, last, NOW + 1), { due: true, why: "move" });
  assert.equal(isDue(p, 100_000_000n, last, NOW + 7).due, false);
  assert.deepEqual(isDue(p, 100_000_000n, last, NOW + 8), { due: true, why: "heartbeat" });
});
