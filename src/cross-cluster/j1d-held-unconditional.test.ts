// Council j1-838-545-fresh MED 1+2 (attacker PoC seats/attacker/zz-attacker-fresh.test.ts A1/A1b, ported) and D8a:
// with KEEPER_V22_PUSH_HELD_FLAG on, every clamp edge goes out HELD whatever the probe says. A 429 or a timeout after
// "supported", or "pending" after a restart, must still give 66/66 HELD on the staircase with opens armed <= 12%.
// The probe is alert only: one in flight at a time, bounded, never awaited by the cycle.
// node:test runs each file in its own process; the boot switches are set BEFORE keeper-loop.ts is imported.
process.env.KEEPER_V22_PUSH_HELD_FLAG = "on";
delete process.env.KEEPER_HELD_MARK_WITHHOLD;

import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { HeldProbeState } from "./held-flag-probe.ts";

// Dynamic (after the env above): a static import is hoisted and could load keeper-loop.ts before the switch is set.
const loop = await import("./keeper-loop.ts");
const { runHeldProbe } = await import("./held-flag-probe.ts");
const { runTrace, FROZEN_WITHHOLD_MS } = await import("./j1-trace-driver.ts");
const kp = Keypair.generate();
const mkt = PublicKey.unique().toBase58();
const HOUR = 3_600_000, BOUND = 36_000;
const stair = (t: number) => (t < HOUR ? 100 - (5 * t) / HOUR : 10);
const clamp = { smoothedUsd: 10, acceptedUsd: 63, baselineUsd: 70, sourceUnchangedSince: null, nowMs: 0, frozenWithholdMs: 0, deadlineUrgent: false };
const flaky429 = {
  getSlot: async () => { throw new Error("429 Too Many Requests"); },
  getAccountInfo: async () => null,
  simulateTransaction: async () => { throw new Error("unreached"); },
} as never;

function setProbe(over: Partial<HeldProbeState>): HeldProbeState {
  const s = loop.heldProbeStateForTest();
  Object.assign(s, { status: "pending", lastProbeAt: null, lastAttemptAt: null, sinceDefinitiveAt: null, lastResult: null, market: null, detail: null }, over);
  return s;
}

/** The staircase clamp through the loop's own decision seam: pushes / unheld / % of clamp cycles with opens armed. */
function staircase() {
  const ev = runTrace({ priceAt: stair, durationMs: HOUR + 420_000, enabled: true, frozenWithholdMs: FROZEN_WITHHOLD_MS, decide: loop.loopHeldMarkDecision });
  const after = ev.filter((e) => e.t_ms >= HOUR);
  const snapT = after.find((e) => e.breaker === "snap")?.t_ms ?? Infinity;
  let last = ev.filter((e) => e.push && !e.held && e.t_ms < HOUR).at(-1)?.t_ms ?? -Infinity;
  let armed = 0, total = 0;
  for (const e of after) {
    if (e.t_ms >= snapT) break;
    if (e.push && !e.held) last = e.t_ms;
    total++;
    if (e.t_ms - last <= BOUND) armed++;
  }
  const pushes = after.filter((e) => e.push && e.t_ms < snapT);
  return { pushes: pushes.length, held: pushes.filter((p) => p.held).length, unheld: pushes.filter((p) => !p.held).length, armedPct: Math.round((100 * armed) / total) };
}

describe("J1 D8a: HELD does not depend on the probe (attacker A1/A1b)", () => {
  it("A1: supported, then ONE 429 at the next probe: clamp edge still HELD (and status stays supported)", async () => {
    const s = setProbe({ status: "supported", lastProbeAt: 0 });
    await runHeldProbe(flaky429, kp, [{ marketAddress: mkt, assetIndex: 0 }], s, 600_000);
    console.log("A1 after 429:", s.status, s.lastResult);
    assert.equal(loop.loopHeldMarkDecision(clamp).pushHeld, true);
    assert.equal(s.status, "supported", "an unknown result keeps the last definitive status");
  });

  const flaky = (msg: string) => ({
    getSlot: async () => { throw new Error(msg); },
    getAccountInfo: async () => null,
    simulateTransaction: async () => { throw new Error("unreached"); },
  }) as never;
  const after = (msg: string) => async () => {
    const s = setProbe({ status: "supported", lastProbeAt: 0 });
    await runHeldProbe(flaky(msg), kp, [{ marketAddress: mkt, assetIndex: 0 }], s, 600_000);
  };
  for (const [name, setup] of [
    ["after a 429 following supported", after("429 Too Many Requests")],
    ["after an RPC timeout following supported", after("Request timed out after 30000ms")],
    ["pending after a restart", async () => { setProbe({}); }],
    ["probe says refused", async () => { setProbe({ status: "refused" }); }],
  ] as const) {
    it(`A1b staircase ${name}: 66/66 HELD, armed <= 12%`, async () => {
      await setup();
      const r = staircase();
      console.log(`A1b ${name}`, JSON.stringify({ probe: loop.heldProbeStateForTest().status, ...r }));
      assert.equal(r.unheld, 0, `${r.unheld} unheld clamp-edge pushes`);
      assert.equal(r.held, 66);
      assert.ok(r.armedPct <= 12, `armed ${r.armedPct}%`);
    });
  }
});

describe("J1 D8a: probe is bounded and never delays the cycle (Operator MED)", () => {
  it("one probe in flight: a hung probe is not re-spawned by the next cycles; the cycle does not await it", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let slotCalls = 0;
      const hung = {
        getSlot: () => { slotCalls++; return new Promise<number>(() => {}); },
        getAccountInfo: async () => null,
        simulateTransaction: async () => { throw new Error("unreached"); },
      } as never;
      const s = setProbe({ status: "supported", lastProbeAt: 0, lastAttemptAt: null });
      const registry = { markets: [{ marketAddress: mkt, assetIndex: 0 }] } as never;
      const run = loop.maybeRunHeldProbe(hung, kp, registry, new Set(), 1_000_000);
      assert.ok(run, "a due probe starts");
      // the next cycles (every ~4.5 s, and even 10 min later while the first is still in flight) start nothing
      assert.equal(loop.maybeRunHeldProbe(hung, kp, registry, new Set(), 1_004_500), null);
      assert.equal(loop.maybeRunHeldProbe(hung, kp, registry, new Set(), 1_600_000), null);
      assert.equal(slotCalls, 1);
      // overall timeout ends it; the status is untouched and HELD unaffected
      mock.timers.tick(30_000);
      await run;
      assert.equal(s.status, "supported");
      assert.equal(s.lastResult, "timeout");
      assert.equal(loop.loopHeldMarkDecision(clamp).pushHeld, true);
      // after it ended: not due again until HELD_PROBE_MS after the ATTEMPT (no per-cycle re-spawn after a timeout)
      assert.equal(loop.maybeRunHeldProbe(hung, kp, registry, new Set(), 1_004_500), null);
      assert.equal(slotCalls, 1);
    } finally {
      mock.timers.reset();
    }
  });
  it("the loop starts the probe without awaiting it", () => {
    const src = readFileSync(new URL("./keeper-loop.ts", import.meta.url), "utf8");
    const body = src.slice(src.indexOf("while (!stopping)"), src.indexOf("timeoutAfter(cycleTimeoutMs)"));
    assert.match(body, /void maybeRunHeldProbe\(/);
    assert.doesNotMatch(body, /await maybeRunHeldProbe\(/);
  });
});
