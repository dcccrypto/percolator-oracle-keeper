import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkT, emptyStats, genTWorld, TOL_MS } from "./rpc-failover-548r18.timing.ts";

// 548r18: D12 as ONE property of every keeper request on real timer interleavings (rpc-failover-548r18.timing.ts: T1 differential against a lone
// #0, T2 #0 asked no later than its own state allows), over two seed bases with no witness seeds. The paths it must reach are asserted too, so a
// generator that stops reaching one fails here instead of passing vacuously. Reproduce one world:
//   D12T_SEED=<seed> D12T_CASES=1 pnpm exec node --import tsx/esm --test src/rpc-failover-548r18-d12-timing.test.ts
const N = Number(process.env.D12T_CASES ?? 1000);
const BASES = process.env.D12T_SEED ? [Number(process.env.D12T_SEED)] : [20261213, 40000000];

describe("548r18 D12 timing property: no request a lone #0 serves is served later (or not at all) because fallbacks exist", () => {
  for (const base of BASES) {
    it(`worlds ${base}..${base + N - 1}`, { timeout: 600_000 }, async () => {
      const st = emptyStats();
      const bad: string[] = [];
      let firstBaseline = 0;
      for (let s = base; s < base + N; s++) {
        const r = await checkT(genTWorld(s), undefined, st);
        firstBaseline += r.firstBaselineVetsAfterWarm;
        if (r.diff) bad.push(`${s} ${JSON.stringify(r.diff)}`);
      }
      console.log(`D12T base ${base} worlds ${N}: differ ${bad.length}; ${JSON.stringify(st)}; requests issued with no floor after warm-up ${firstBaseline}`);
      for (const b of bad.slice(0, 5)) console.log(`  ${b}`);
      assert.equal(bad.length, 0, `${bad.length} worlds break D12 timing; first: ${bad[0]}`);
      assert.ok(st.maxLateMs <= TOL_MS);
      if (N >= 500) {
        // reach: each path of D12 is exercised in this run (counts are per request; floors far below what 500 worlds give)
        const r = st.reach;
        const need: Array<[string, number, number]> = [
          ["#0's own 429", r.own429, 500],
          ["found #0 cooling", r.found, 1000],
          ["active on a fallback at issue", r.activeFb, 300],
          ["active on a fallback after #0's cooldown", r.activeFbAfterCooldown, 50],
          ["#0 retried after its cooldown", r.p0Retry, 1000],
          ["fallback request cut at #0's retry moment", r.fbCut, 100],
          ["fallback request that never answers", r.fbHeld, 100],
          ["sends compared", r.sends, 1000],
          ["blockhashes compared", r.blockhash, 800],
          ["confirmation polls compared", r.status, 300],
          ["T2 moments checked", st.t2Checks, 5000],
        ];
        for (const [what, got, min] of need) assert.ok(got >= min, `reach: ${what} ${got} < ${min}`);
      }
    });
  }
});
