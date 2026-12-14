import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { R19_MUTANTS, loadR19Mutant, t19KillCount } from "./rpc-failover-548r19.mutants.ts";

// 548r19: every planted breach of the hand-back rule is noticed by the r19 property over consecutive worlds (no witness seed), except R19h,
// which the property's worlds do not reach (a first-pass hand-back while every fallback is cooling from its own short 429), and R19l, a
// liveness plant the timing property cannot see by design (it only loses rescues where a lone #0 fails). Named tests kill them: R19h by
// "while the fallback is cooling" and R19l by "liveness kept" (rpc-failover-548r19.test.ts) and the 2026-12-10 "every endpoint only
// rate-limited" test (src/cross-cluster/rpc-failover.test.ts).
const N = Number(process.env.R19M_CASES ?? 300);
const PROPERTY_BLIND = new Set(["R19h-hand-back-still-waits", "R19l-no-background-vet"]);
describe("548r19 mutants: the r19 D12 timing property kills each planted hand-back breach with no witness seed", () => {
  for (const name of Object.keys(R19_MUTANTS)) {
    if (PROPERTY_BLIND.has(name)) continue;
    it(`${name}: ${R19_MUTANTS[name].what}`, { timeout: 600_000 }, async () => {
      const r = await t19KillCount(await loadR19Mutant(name), { n: N, base: 20261213, stopAt: 1 });
      console.log(`${name}: first kill at world ${r.first} (${r.seen} worlds looked at) ${JSON.stringify(r.firstDiff)}`);
      assert.ok(r.kills > 0, `${name} survives ${r.seen} worlds`);
    });
  }
});
