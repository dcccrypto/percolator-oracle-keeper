import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { T_MUTANTS, loadTMutant, tKillCount } from "./rpc-failover-548r18.mutants.ts";

// 548r18: the D12 timing property (rpc-failover-548r18-d12-timing.test.ts) notices every planted timing breach of rpc-failover-548r18.mutants.ts
// without a witness seed: each is run over the first D12T_MUTANT_CASES worlds from the default seed and must break the property in at least
// 1% of them (and in the property's own terms: T1 or T2). Reproduce one: D12T_MUTANT=<name prefix> pnpm exec node --import tsx/esm --test src/rpc-failover-548r18-mutants.test.ts
const N = Number(process.env.D12T_MUTANT_CASES ?? 300);
const BASE = Number(process.env.D12T_SEED ?? 20261213);

describe("548r18 the D12 timing property kills every planted timing breach (no witness seeds)", () => {
  for (const name of Object.keys(T_MUTANTS)) {
    if (process.env.D12T_MUTANT && !name.startsWith(process.env.D12T_MUTANT)) continue;
    it(`${name}: ${T_MUTANTS[name].what}`, { timeout: 600_000 }, async () => {
      const r = await tKillCount(await loadTMutant(name), { n: N, base: BASE });
      console.log(`T-KILL ${name}: ${r.kills}/${r.seen} worlds ${JSON.stringify(r.kinds)} first ${r.first} ${JSON.stringify(r.firstDiff)}`);
      assert.ok(r.kills >= Math.max(1, Math.ceil(r.seen / 100)), `the property notices this breach in only ${r.kills} of ${r.seen} worlds`);
    });
  }
});
