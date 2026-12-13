import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MUTANTS, killCount } from "./rpc-failover-548r16.mutants.ts";

// 548r16: the evidence that the D12 differential property (rpc-failover-548r15-d12.test.ts) would NOTICE a breach. Each planted breach of
// src/rpc-failover.ts (rpc-failover-548r16.mutants.ts) is run through the same property over the same worlds; the property must fail on it.
// Council keeper548-r15 asked for MA-ME, P-carve, P-carve-lag, P-skew, K1 and X10 (plus the sanity plants P-rescue and P-bh); MS is the plant for
// the leak this property found (#0's vet asking #0 again when a fallback agrees). N1 (r17, council keeper548-r16 F3: the wait of a request that finds #0 cooling is
// stretched by a fallback's longer cooldown) is a reach plant too. MB, MC and P-skew must be caught in at least 1% of the worlds
// (the generator must really reach them): see rpc-failover-548r16-reach.test.ts. Reproduce one:
//   D12_MUTANT=<name prefix> pnpm exec node --import tsx/esm --test src/rpc-failover-548r16-mutants.test.ts
const N = Number(process.env.D12_CASES ?? 3000);
const BASE = Number(process.env.D12_SEED ?? 20261213);
const REACH = ["MB-", "MC-", "P-skew-", "N1-"];

describe("548r16 the D12 property kills every planted breach", () => {
  for (const name of Object.keys(MUTANTS)) {
    if (REACH.some((p) => name.startsWith(p))) continue;
    if (process.env.D12_MUTANT && !name.startsWith(process.env.D12_MUTANT)) continue;
    it(`${name}: ${MUTANTS[name].what}`, { timeout: 600_000 }, async () => {
      const r = await killCount(name, { n: N, base: BASE, stopAt: 1 });
      console.log(`KILL ${name}: ${r.kills} (of ${r.seen} worlds tried) ${JSON.stringify(r.kinds)}, first seed ${r.first}`);
      assert.ok(r.kills >= 1, `the property does not notice this breach in any of ${r.seen} worlds`);
    });
  }
});
