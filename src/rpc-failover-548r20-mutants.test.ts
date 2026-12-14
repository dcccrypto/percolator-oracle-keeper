import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { R20_MUTANTS, R20_PROPERTY_BLIND, loadR20Mutant } from "./rpc-failover-548r20.mutants.ts";
import { t19KillCount } from "./rpc-failover-548r19.mutants.ts";

// 548r20: each breach that cools #0 or asks #0 when a lone #0 is not asked (council keeper548-r19 plants RK1-RK7, AT1-AT3) and each r20 fix
// undone (R20a-R20d) is noticed by the r19 property with the r20 checks (T4, T5, judged phase-shifted requests, boot 429 worlds) over consecutive
// worlds from the base seed, with no witness seed. The ones in R20_PROPERTY_BLIND are killed by the named test given there instead
// (evidence: ~/audit2/k548r20/evidence/named-vs-plants.txt). RK2 (an extra #0 probe in #0's vet) needs #0's probes to take time, which the property's
// worlds do not model; the named guard "RK2" in rpc-failover-548r20.test.ts kills it.
const N = Number(process.env.R20M_CASES ?? 300);
const BLIND = new Set(Object.keys(R20_PROPERTY_BLIND));
describe("548r20 mutants: the r19 property with the r20 checks kills each planted breach with no witness seed", () => {
  for (const name of Object.keys(R20_MUTANTS)) {
    if (BLIND.has(name)) continue;
    it(`${name}: ${R20_MUTANTS[name].what}`, { timeout: 600_000 }, async () => {
      const r = await t19KillCount(await loadR20Mutant(name), { n: N, base: 20261213, stopAt: 1 });
      console.log(`${name}: first kill at world ${r.first} (${r.seen} worlds looked at) ${JSON.stringify(r.firstDiff)}`);
      assert.ok(r.kills > 0, `${name} survives ${r.seen} worlds`);
    });
  }
});
