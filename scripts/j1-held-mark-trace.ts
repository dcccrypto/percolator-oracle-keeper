/**
 * scripts/j1-held-mark-trace.ts: deterministic J1 trace generator.
 *
 * Runs src/cross-cluster/j1-trace-driver.ts (the same code the unit test uses: real checkCircuitBreaker + real
 * heldMarkDecision) over the rug / pump / frozen scenarios under two policies, head (withhold on) and base (withhold off,
 * the pre-J1 behaviour), plus D8 `held` (withhold on + KEEPER_V22_PUSH_HELD_FLAG on) over rug / pump / frozen and the r2
 * staircase, and writes one JSON file per scenario x policy. Every event carries `held` (the push carried the HELD byte).
 *
 * Usage: node --import tsx/esm scripts/j1-held-mark-trace.ts --out /path/dir
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CYCLE_MS, LIVE_BREAKER_CONFIG, SCENARIOS, STAIRCASE, runTrace } from "../src/cross-cluster/j1-trace-driver.ts";

const i = process.argv.indexOf("--out");
const out = i >= 0 ? process.argv[i + 1] : undefined;
if (!out) {
  console.error("usage: j1-held-mark-trace.ts --out <dir>");
  process.exit(2);
}
fs.mkdirSync(out, { recursive: true });
const commit = execSync("git rev-parse HEAD", { cwd: path.dirname(new URL(import.meta.url).pathname) }).toString().trim();

const runs = [
  ...SCENARIOS.flatMap((sc) => (["head", "base", "held"] as const).map((policy) => ({ sc, policy }))),
  { sc: STAIRCASE, policy: "held" as const },
];
for (const { sc, policy } of runs) {
  {
    const events = runTrace({
      priceAt: sc.priceAt, durationMs: sc.durationMs, enabled: policy !== "base", frozenWithholdMs: sc.frozenWithholdMs,
      heldFlag: policy === "held",
    });
    const doc = {
      keeper_commit: commit, scenario: sc.name, policy, cycle_ms: CYCLE_MS, frozen_withhold_ms: sc.frozenWithholdMs,
      config: LIVE_BREAKER_CONFIG, events,
    };
    const file = path.join(out, `${sc.name}-${policy}.json`);
    fs.writeFileSync(file, JSON.stringify(doc) + "\n");
    const withheld = events.filter((e) => !e.push);
    const firstW = withheld[0]?.t_ms ?? null;
    const resumed = firstW === null ? null : events.find((e) => e.push && e.t_ms > firstW)?.t_ms ?? null;
    console.log(`${sc.name}-${policy}: pushes=${events.filter((e) => e.push).length} held_pushes=${events.filter((e) => e.held).length} withheld=${withheld.length} first_withheld_t_ms=${firstW} first_resumed_push_t_ms=${resumed}`);
  }
}
