import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { check, genFoundWorld, shrink, type Diff } from "./rpc-failover-548r15.harness.ts";

// 548r17 (council keeper548-r16, F3): the D12 differential property over the worlds in which a request FINDS #0 cooling down from a transient 429 that an earlier
// request took (genFoundWorld; P4 compares when #0 is asked again, from the end of ITS cooldown). The r16 worlds (rpc-failover-548r15-d12.test.ts) are unchanged.
// Reproduce one world: D12_SEED=<seed> D12_CASES=1 pnpm exec node --import tsx/esm --test src/rpc-failover-548r17-d12-found.test.ts
describe("548r17 D12 differential property, found-cooling worlds: a fallback never moves when #0 is asked again", () => {
  it("random found-cooling worlds: a keeper with fallbacks decides about #0 and asks it again exactly like a keeper without", { timeout: 1_200_000 }, async () => {
    const base = Number(process.env.D12_SEED ?? 20261213);
    const n = Number(process.env.D12_CASES ?? 1000);
    let invalid = 0;
    let compared = 0;
    let total = 0;
    const cuts: Record<string, number> = {};
    const looked = { p1Strict: 0, p1Cum: 0, p2p3: 0, p4Pairs: 0, p4Found: 0, p4Skipped: 0, rCalls: 0, rObs: 0, p5: 0 };
    const failures: Array<{ seed: number; diff: Diff }> = [];
    for (let i = 0; i < n; i++) {
      const seed = base + i;
      const r = await check(genFoundWorld(seed));
      if (r.invalid) invalid++;
      else {
        compared += r.compared;
        total += r.total;
        cuts[r.cut] = (cuts[r.cut] ?? 0) + 1;
        for (const key of Object.keys(looked) as Array<keyof typeof looked>) looked[key] += r.stats[key];
      }
      if (r.diff) failures.push({ seed, diff: r.diff });
    }
    console.log(`D12 found-cooling worlds: ${n} worlds from seed ${base}, ${invalid} skipped, ${failures.length} differ; P2/P3 compared on ${compared}/${total} steps; stopped: ${JSON.stringify(cuts)}`);
    console.log(`D12 found-cooling evaluated: P1 strict ${looked.p1Strict}, P1 cumulative ${looked.p1Cum}, P2+P3 ${looked.p2p3}, P4 retry pairs ${looked.p4Pairs}, P4 found-cooling pairs ${looked.p4Found} (not compared: ${looked.p4Skipped} own-429 retry gaps, which the r16 worlds judge, and found-cooling pairs where #0's cooldown end or the call's start differs between the worlds), P5 ${looked.p5}, R per-call ${looked.rCalls}, R per-step ${looked.rObs}`);
    if (failures.length > 0) {
      const first = failures[0];
      const min = await shrink({ ...genFoundWorld(first.seed) }, first.diff.kind);
      const md = await check(min);
      console.log(`first failure: seed ${first.seed} (reproduce: D12_SEED=${first.seed} D12_CASES=1)\n  step ${first.diff.step} ${first.diff.kind}\n    lone:     ${first.diff.lone}\n    failover: ${first.diff.failover}`);
      console.log(`shrunk world (${md.diff?.kind} at step ${md.diff?.step}): ${JSON.stringify(min)}\n    lone:     ${md.diff?.lone}\n    failover: ${md.diff?.failover}`);
      console.log(`failing seeds (first 20): ${failures.slice(0, 20).map((f) => `${f.seed}:${f.diff.kind}`).join(" ")}`);
    }
    assert.equal(failures.length, 0, `${failures.length}/${n} found-cooling worlds: a fallback changed how #0 was judged or when it was asked again`);
    assert.equal(cuts["other-routing"] ?? 0, 0, `${cuts["other-routing"]} worlds stopped at an unexplained routing difference: ${JSON.stringify(cuts)}`);
    assert.ok(looked.p4Found >= n, `the found-cooling retry check (P4) compared only ${looked.p4Found} pairs in ${n} worlds: the generator does not reach it`);
    assert.ok(invalid <= n * 0.25, `too many skipped worlds: ${invalid}/${n}`);
  });
});
