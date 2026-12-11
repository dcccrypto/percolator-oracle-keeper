// Council j1-838-545-r7 notes 1-3 (keeper#545 r8). Default env: withhold on, HELD flag off.
// Port of attacker PoC zz-attacker-r7 Z1 as a loop-seam test, plus a pin on the aged-cache stale-urgent input.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assetSlotsOff, detectLayout } from "./market-layout.ts";
import { recordPushDeadline, resetPushDeadlines, getPushDeadline, DEADLINE_FRESH_MS } from "./push-deadline.ts";

const loop = await import("./keeper-loop.ts");
const here = dirname(fileURLToPath(import.meta.url));
const fx = () => new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "k6-2xhs-market-v22.b64"), "utf8").trim(), "base64"));
const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const CFG_LAST_GOOD = 16 + 152, CFG_STALE = 16 + 136, LGOS = 216, STALE = 18_000n, NOW = 600_000_000n;
function market(cfgAge: bigint, ages: bigint[]) {
  const d = fx(); const det = detectLayout(d); if (!det.known) throw new Error("fixture layout"); const off = assetSlotsOff(det.layout);
  dv(d).setBigUint64(CFG_STALE, STALE, true); dv(d).setBigUint64(CFG_LAST_GOOD, NOW - cfgAge, true);
  ages.forEach((a, i) => dv(d).setBigUint64(off + i * det.layout.slotStride + LGOS, NOW - a, true));
  return d;
}
const M = "11111111111111111111111111111112";
// one push-loop cycle's inputs (keeper-loop.ts runCycle), a breaker HOLD: accepted == baseline != source
function cycle(t: number) {
  const deadline = getPushDeadline(M, t, DEADLINE_FRESH_MS);
  const held = loop.loopHeldMarkDecision({ smoothedUsd: 0.2, acceptedUsd: 1.0, publishE6: 1_000_000n, baselineUsd: 1.0,
    sourceUnchangedSince: null, nowMs: t, frozenWithholdMs: 0, deadlineUrgent: deadline?.urgent === true,
    staleDeadlineUrgent: loop.loopStaleUrgentCached(M, 0, t) });
  return { held, read: loop.heldDeadlineReadWanted(held, deadline) };
}

describe("r8 note 1: sticky stale-urgent", () => {
  it("Z1: an aged urgent cache queues a read; once the read says not urgent the hold is withheld again", () => {
    resetPushDeadlines();
    const t0 = 1_000_000;
    recordPushDeadline(M, market(9_000n, [9_000n, 100n, 100n, 100n, 100n]), NOW, t0); // urgent, then ages out
    let unheld = 0, reads = 0, cycles = 0;
    for (let t = t0 + 500; t <= t0 + 600_000; t += 500) {
      cycles++;
      const c = cycle(t);
      if (c.read) { reads++; recordPushDeadline(M, market(10n, [10n, 100n, 100n, 100n, 100n]), NOW, t); } // the read: not urgent
      if (!c.held.withhold) unheld++;
    }
    assert.ok(reads >= 1, `reads=${reads}`);
    assert.ok(unheld < cycles, `unheld=${unheld}/${cycles}`);
    assert.equal(cycle(t0 + 600_500).held.withhold, true);
  });
  it("read decision: urgent unheld push with no cached deadline reads; a cached deadline does not", () => {
    const urgent = { withhold: false, reason: "hold", pushHeld: false, urgentOverride: true } as const;
    assert.equal(loop.heldDeadlineReadWanted(urgent, undefined), true);
    assert.equal(loop.heldDeadlineReadWanted(urgent, {}), false);
    assert.equal(loop.heldDeadlineReadWanted({ withhold: false, reason: null, pushHeld: false, urgentOverride: false }, undefined), false);
  });
});

describe("r8 note 2: staleUrgentCached pin", () => {
  it("an aged stale-urgent cache forces the unheld push (urgentOverride) for a hold", () => {
    resetPushDeadlines();
    const t0 = 1_000_000;
    recordPushDeadline(M, market(9_000n, [9_000n, 100n, 100n, 100n, 100n]), NOW, t0);
    const t = t0 + DEADLINE_FRESH_MS + 5_000; // cache aged: getPushDeadline undefined
    assert.equal(getPushDeadline(M, t, DEADLINE_FRESH_MS), undefined);
    assert.equal(loop.loopStaleUrgentCached(M, 0, t), true);
    const c = cycle(t);
    assert.equal(c.held.withhold, false);
    assert.equal(c.held.urgentOverride, true);
  });
});

describe("r8 note 3: flag on + withhold off in /health", () => {
  it("reports sendable=false with the reason", () => {
    const h = loop.heldFlagNotSendableHealth();
    assert.equal(h.sendable, false);
    assert.match(String(h.reason), /KEEPER_HELD_MARK_WITHHOLD=off/);
  });
});
