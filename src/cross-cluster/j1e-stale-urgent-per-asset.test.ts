/**
 * J1 r6 F3 (council j1-838-545-r5): staleUrgent is per ASSET. The wrapper's resolve maturity is cfg OR the asset's own
 * price-managed profile (v16_program.rs global_or_profile_resolve_matured_at_slot), so a non-base asset can be close to
 * maturity while cfg / asset 0 is fresh. Fixture: the real 5-asset v2.2 market k6-2xhs (all AUTH_MARK, stale window set below).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assetSlotsOff, detectLayout } from "./market-layout.ts";
import { staleResolveWindow } from "./market-state.ts";
import { pushDeadlineOf, recordPushDeadline, resetPushDeadlines, staleUrgentCached, staleUrgentFor } from "./push-deadline.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (): Uint8Array => new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "k6-2xhs-market-v22.b64"), "utf8").trim(), "base64"));
const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const CFG_LAST_GOOD = 16 + 152;
const CFG_STALE = 16 + 136;
const PROFILE_LGOS = 216;
const STALE = 18_000n;
const NOW = 600_000_000n;

function market(cfgAge: bigint, profileAges: Array<bigint | null>): Uint8Array {
  const d = fx();
  const det = detectLayout(d);
  assert.ok(det.known && det.slots === 5);
  dv(d).setBigUint64(CFG_STALE, STALE, true);
  dv(d).setBigUint64(CFG_LAST_GOOD, NOW - cfgAge, true);
  profileAges.forEach((age, i) => {
    if (age !== null) dv(d).setBigUint64(assetSlotsOff(det.layout) + i * det.layout.slotStride + PROFILE_LGOS, NOW - age, true);
  });
  assert.equal(staleResolveWindow(d, NOW)?.enabled, true);
  return d;
}

describe("J1 r6 F3: staleUrgent per asset", () => {
  it("asset 3 profile stale (past half), cfg / asset 0 fresh: only asset 3 is stale-urgent", () => {
    const dl = pushDeadlineOf(market(100n, [100n, 100n, 100n, 9_000n, 100n]), NOW);
    assert.ok(dl);
    assert.equal(staleUrgentFor(dl, 0), false);
    assert.equal(staleUrgentFor(dl, 1), false);
    assert.equal(staleUrgentFor(dl, 3), true);
    assert.equal(dl.urgent, true, "priming gate bypass also sees it");
  });

  it("just under half is not urgent for that asset", () => {
    const dl = pushDeadlineOf(market(100n, [100n, 100n, 100n, 8_999n, 100n]), NOW);
    assert.ok(dl);
    assert.equal(staleUrgentFor(dl, 3), false);
    assert.equal(dl.urgent, false);
  });

  it("cfg stale, non-base profiles fresh: only asset 0 is urgent (only asset 0 writes cfg last_good_oracle_slot)", () => {
    const dl = pushDeadlineOf(market(9_000n, [100n, 100n, 100n, 100n, 100n]), NOW);
    assert.ok(dl);
    assert.equal(dl.staleUrgent, true);
    assert.equal(staleUrgentFor(dl, 0), true);
    for (const i of [1, 2, 3, 4]) assert.equal(staleUrgentFor(dl, i), false, `asset ${i} stays HELD`);
  });

  it("cfg stale AND asset 3 own profile stale: asset 3 urgent by its own profile", () => {
    const dl = pushDeadlineOf(market(9_000n, [100n, 100n, 100n, 9_000n, 100n]), NOW);
    assert.ok(dl);
    assert.equal(staleUrgentFor(dl, 3), true);
    assert.equal(staleUrgentFor(dl, 2), false);
  });

  it("a profile with last_good_oracle_slot == 0 is not price-managed-stale (wrapper rule)", () => {
    const dl = pushDeadlineOf(market(100n, [100n, 100n, 100n, NOW, 100n]), NOW); // lgos = 0
    assert.ok(dl);
    assert.equal(staleUrgentFor(dl, 3), false);
  });
});

describe("J1 r7 note 2: an aged deadline cache keeps the stale override", () => {
  const M = "mkt-aged";
  it("urgent entry older than the fresh window is still urgent; refresh replaces it", () => {
    resetPushDeadlines();
    recordPushDeadline(M, market(9_000n, [100n, 100n, 100n, 100n, 100n]), NOW, 1_000);
    assert.equal(staleUrgentCached(M, 0, 1_000 + 29_000, 30_000), true, "fresh");
    assert.equal(staleUrgentCached(M, 0, 1_000 + 31_000, 30_000), true, "aged > 30 s: override kept");
    recordPushDeadline(M, market(100n, [100n, 100n, 100n, 100n, 100n]), NOW, 1_000 + 40_000); // refresh: push landed
    assert.equal(staleUrgentCached(M, 0, 1_000 + 41_000, 30_000), false);
    resetPushDeadlines();
  });
  it("no entry at all: not urgent", () => {
    resetPushDeadlines();
    assert.equal(staleUrgentCached("nope", 0, 5, 30_000), false);
  });
});
