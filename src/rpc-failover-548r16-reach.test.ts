import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MUTANTS, killCount } from "./rpc-failover-548r16.mutants.ts";

// 548r16: the planted breaches that need a fallback and #0 to disagree about slots / block times (MB: a fallback's slot demotes #0; MC: a fallback's
// clock-skew switch disables #0's freshness test; P-skew: a fallback's measured skew corrects #0's block age) must be reached by the world generator:
// the property has to fail on each of them in at least 1% of the worlds (council keeper548-r15, A3). r17: N1 (a request that finds #0 cooling down waits for a
// fallback's longer cooldown too) is in the same group: only the generator's found-cooling family (rpc-failover-548r15.harness.ts) reaches it.
const N = Number(process.env.D12_CASES ?? 3000);
const BASE = Number(process.env.D12_SEED ?? 20261213);
const NEED = Math.ceil(N / 100);

describe("548r16 the generator reaches the breaches that hide behind a fallback's slot and block-time claims", () => {
  for (const name of Object.keys(MUTANTS)) {
    if (!["MB-", "MC-", "P-skew-", "N1-"].some((p) => name.startsWith(p))) continue;
    it(`${name}: caught in at least 1% of ${N} worlds`, { timeout: 600_000 }, async () => {
      const r = await killCount(name, { n: N, base: BASE, stopAt: NEED });
      console.log(`REACH ${name}: ${r.kills} of the first ${r.seen} worlds differ ${JSON.stringify(r.kinds)}, first seed ${r.first}`);
      assert.ok(r.kills >= NEED, `${MUTANTS[name].what}: caught in only ${r.kills} of ${r.seen} worlds (need ${NEED})`);
    });
  }
});
