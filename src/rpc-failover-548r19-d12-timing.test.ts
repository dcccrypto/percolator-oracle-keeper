import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { genTWorld, TOL_MS } from "./rpc-failover-548r18.timing.ts";
import { checkT19, emptyT19 } from "./rpc-failover-548r19.timing.ts";

// 548r19: the D12 timing property with the keeper's real caller (web3.js's own 429 retry) in both worlds, #0's probes 429'd in half the worlds
// and #0's 429s arriving after 0-149 ms (rpc-failover-548r19.timing.ts: T1 differential over the caller's whole loop, T2 / T3 on #0's own clock
// per fetch). Two seed bases, no witness seeds; the paths are asserted to be reached. r20: plus T4 / T5 (#0's cooldown history is #0's own),
// phase-shifted requests judged by T1 unless a cooldown came from a call only the failover made, and a #0 429 window over boot in a third of the
// worlds (rpc-failover-548r19.timing.ts). Reproduce one world:
//   D12T19_SEED=<seed> D12T19_CASES=1 pnpm exec node --import tsx/esm --test src/rpc-failover-548r19-d12-timing.test.ts
const N = Number(process.env.D12T19_CASES ?? 1000);
const BASES = process.env.D12T19_SEED ? [Number(process.env.D12T19_SEED)] : [20261213, 40000000];

describe("548r19 D12 timing property with the web3.js caller: no request a lone #0 serves (on any of its caller's retries) is served later", () => {
  for (const base of BASES) {
    it(`worlds ${base}..${base + N - 1}`, { timeout: 900_000 }, async () => {
      const st = emptyT19();
      const bad: string[] = [];
      for (let s = base; s < base + N; s++) {
        const r = await checkT19(genTWorld(s), undefined, st);
        if (r.diff) bad.push(`${s} ${JSON.stringify(r.diff)}`);
      }
      console.log(`D12T19 base ${base} worlds ${N}: differ ${bad.length}; ${JSON.stringify(st)}`);
      for (const b of bad.slice(0, 5)) console.log(`  ${b}`);
      assert.equal(bad.length, 0, `${bad.length} worlds break D12 timing; first: ${bad[0]}`);
      assert.ok(st.maxLateMs <= TOL_MS);
      // r20: T4 / T5 ask nothing a lone #0 does not do (they hold in every lone world)
      assert.equal(st.loneContact, 0, "T4 holds in the lone #0 worlds");
      assert.equal(st.loneAttrib, 0, "T5 holds in the lone #0 worlds");
      if (N >= 500) {
        const need: Array<[string, number, number]> = [
          ["caller retries (a fetch after a 429)", st.callerRetries, 1000],
          ["compared requests a lone #0 served only on a caller retry", st.loneServedOnRetry, 700],
          ["T2 moments", st.t2Checks, 10_000],
          ["T3: #0's 429 on the retry pass", st.t3Retry429, 700],
          ["T3: #0's first-pass 429 longer than the failover waits", st.t3Long429, 120],
          ["T3: #0 cooling again at the retry moment", st.t3Recooled, 150],
          ["worlds with #0 probe 429s", st.probe429Worlds, N / 2 - 1],
          // r20
          ["worlds with a #0 429 window over boot", st.bootWorlds, N / 3 - 1],
          ["phase-shifted requests judged by T1", st.phaseShiftJudged, 80],
          ["#0 contacts checked by T4", st.t4Checks, 20_000],
        ];
        for (const [what, got, min] of need) assert.ok(got >= min, `reach: ${what} ${got} < ${min}`);
      }
    });
  }
});
