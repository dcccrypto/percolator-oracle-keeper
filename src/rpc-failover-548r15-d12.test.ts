import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { check, genWorld, shrink, type Diff } from "./rpc-failover-548r15.harness.ts";

// 548r15: D12 as a differential property (oracle and world generator: rpc-failover-548r15.harness.ts).
// Reproduce one world: D12_SEED=<seed> D12_CASES=1 pnpm exec node --import tsx/esm --test src/rpc-failover-548r15-d12.test.ts

describe("548r15 D12 differential property: fallbacks never change how #0 is judged", () => {
  it("random worlds: a keeper with fallbacks decides about #0 exactly like a keeper without", { timeout: 1_200_000 }, async () => {
    const base = Number(process.env.D12_SEED ?? 20261213);
    const n = Number(process.env.D12_CASES ?? 3000);
    let invalid = 0;
    let compared = 0;
    let total = 0;
    const cuts: Record<string, number> = {};
    const looked = { p1Strict: 0, p1Cum: 0, p2p3: 0, p4Pairs: 0, p4Found: 0, p4Misaligned: 0, rCalls: 0, rObs: 0, p5: 0 };
    const failures: Array<{ seed: number; diff: Diff }> = [];
    const kinds: Record<string, number> = {};
    for (let i = 0; i < n; i++) {
      const seed = base + i;
      const w = genWorld(seed);
      const r = await check(w);
      if (r.invalid) invalid++;
      else {
        compared += r.compared;
        total += r.total;
        cuts[r.cut] = (cuts[r.cut] ?? 0) + 1;
        for (const key of Object.keys(looked) as Array<keyof typeof looked>) looked[key] += r.stats[key];
      }
      if (r.diff) {
        failures.push({ seed, diff: r.diff });
        const k = r.diff.kind === "P3" ? `P3:${r.diff.lone.split(" ").map((x) => x.split("=")[0]).join(",")}` : r.diff.kind;
        kinds[k] = (kinds[k] ?? 0) + 1;
      }
    }
    console.log(`D12 coverage: P2/P3 compared on ${compared}/${total} steps (${((100 * compared) / Math.max(1, total)).toFixed(0)}%); where the comparison stopped: ${JSON.stringify(cuts)}`);
    console.log(`D12 evaluated (steps / pairs / calls): P1 strict ${looked.p1Strict}, P1 cumulative ${looked.p1Cum}, P2+P3 ${looked.p2p3}, P4 retry pairs ${looked.p4Pairs}, P4 found-cooling pairs ${looked.p4Found} (pairs left out because the calls began at different moments: ${looked.p4Misaligned}), P5 ${looked.p5}, R per-call ${looked.rCalls}, R per-step ${looked.rObs}`);
    console.log(`D12 property: ${n} worlds from seed ${base}, ${invalid} skipped (a step overran its slot), ${failures.length} differ ${JSON.stringify(kinds)}`);
    if (failures.length > 0) {
      const first = failures[0];
      const min = await shrink(genWorld(first.seed), first.diff.kind);
      const md = await check(min);
      console.log(`first failure: seed ${first.seed} (reproduce: D12_SEED=${first.seed} D12_CASES=1)\n  step ${first.diff.step} ${first.diff.kind}\n    lone:     ${first.diff.lone}\n    failover: ${first.diff.failover}`);
      console.log(`shrunk world (${md.diff?.kind} at step ${md.diff?.step}): ${JSON.stringify(min)}\n    lone:     ${md.diff?.lone}\n    failover: ${md.diff?.failover}`);
      console.log(`failing seeds (first 20): ${failures.slice(0, 20).map((f) => `${f.seed}:${f.diff.kind}`).join(" ")}`);
    }
    assert.equal(failures.length, 0, `${failures.length}/${n} worlds: a fallback changed how #0 was judged (see log above for the shrunk case)`);
    // Every stop is attributed: a rescued 429 or the documented carve-out. Any other routing difference is a P5 failure above (r16: it used to be
    // tolerated in up to 1% of worlds).
    assert.equal(cuts["other-routing"] ?? 0, 0, `${cuts["other-routing"]} worlds stopped at an unexplained routing difference: ${JSON.stringify(cuts)}`);
    assert.ok(compared >= total * 0.4, `the oracle compared only ${compared}/${total} steps: too many worlds stop early`);
    assert.ok(looked.p4Found >= n / 10, `the found-cooling retry check (P4) compared only ${looked.p4Found} pairs in ${n} worlds: the generator does not reach it`);
    assert.ok(invalid <= n * 0.25, `too many skipped worlds: ${invalid}/${n}`);
  });
});
