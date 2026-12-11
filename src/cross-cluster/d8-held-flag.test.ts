/**
 * D8 (2026-12-10, council j1-838-545 r2): clamp-edge pushes carry PushAuthMark's HELD flag byte.
 *
 * The r2 staircase (council Attacker PoC): after any drift in the hour before a rug, the trailing-window band edge moves a
 * few E6 units every cycle, so D6 pushes a NEW edge every ~4.5 s and every push re-arms the wrapper's 150-slot open bound
 * for the whole 300 s clamp. With KEEPER_V22_PUSH_HELD_FLAG on, every clamp-edge push carries the HELD byte (prog#838 D8):
 * the mark still steps (exits and liquidations price at the edge) but `last_good_oracle_slot` stays at the last UNHELD
 * push, so opens are refused 150 slots after it however many edges follow. Flag off = today's bytes and decisions.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { encodePushAuthMark } from "@percolatorct/sdk";
import { heldMarkDecision, pushHeldFlagEnabled, type HeldMarkInput } from "./held-mark-guard.ts";
import { buildPushAuthMarkIx } from "./auth-mark-pusher.ts";
import { encodePushAuthMarkDexMode, encodePushAuthMarkMaybeDepth, withHeldFlag, PUSH_AUTH_MARK_HELD } from "./push-depth.ts";
import { runTrace, FROZEN_WITHHOLD_MS, type TraceEvent } from "./j1-trace-driver.ts";

const HOUR = 3_600_000;
/** 150 slots: ~36 s on devnet (~240 ms slots), ~60 s at 400 ms. The conservative (longer) one is 60 s. */
const OPEN_BOUND_MS_DEVNET = 36_000;

const base = (over: Partial<HeldMarkInput> = {}): HeldMarkInput => ({
  smoothedUsd: 100, acceptedUsd: 100, baselineUsd: 100, sourceUnchangedSince: null, nowMs: 1_000_000,
  frozenWithholdMs: 600_000, deadlineUrgent: false, enabled: true, ...over,
});

describe("D8 PushAuthMark HELD flag: wire bytes", () => {
  const auth = Keypair.generate().publicKey;
  const market = Keypair.generate().publicKey;
  const args = { assetIndex: 0, marketId: 7n, nowSlot: 1234n, markE6: 700_000n, observationSequence: 9n };
  const ix = (held?: boolean, depth?: { depthE6: bigint; source: string } | null, dex?: unknown) =>
    buildPushAuthMarkIx(auth, market, args.assetIndex, args.marketId, args.nowSlot, args.markE6, args.observationSequence, depth, dex as never, held);

  it("no flag (omitted / false) = today's 35 B SDK bytes exactly", () => {
    const today = Buffer.from(encodePushAuthMark(args));
    assert.equal(today.length, 35);
    assert.deepEqual(Buffer.from(ix().data), today);
    assert.deepEqual(Buffer.from(ix(false).data), today);
  });
  it("HELD = the 35 B body + one byte 0x01 (36 B)", () => {
    const d = Buffer.from(ix(true).data);
    assert.equal(d.length, 36);
    assert.deepEqual(d.subarray(0, 35), Buffer.from(encodePushAuthMark(args)));
    assert.equal(d[35], 1);
    assert.equal(PUSH_AUTH_MARK_HELD, 1);
  });
  it("HELD on the 44 B attested-depth form = 45 B, depth bytes unchanged; without HELD the 44 B form is unchanged", () => {
    const depth = { depthE6: 123_456n, source: "pumpswap-cpmm" };
    const d44 = Buffer.from(encodePushAuthMarkMaybeDepth(args, depth));
    assert.deepEqual(Buffer.from(ix(false, depth).data), d44);
    const d = Buffer.from(ix(true, depth).data);
    assert.equal(d.length, 45);
    assert.deepEqual(d.subarray(0, 44), d44);
    assert.equal(d[44], 1);
  });
  it("HELD on the mode-2 (on-chain DEX) form = 45 B, accounts unchanged", () => {
    const pin = {
      depthSource: Keypair.generate().publicKey, pool: Keypair.generate().publicKey,
      baseVault: Keypair.generate().publicKey, quoteVault: Keypair.generate().publicKey,
    };
    const plain = ix(false, null, pin);
    const held = ix(true, null, pin);
    assert.deepEqual(Buffer.from(plain.data), Buffer.from(encodePushAuthMarkDexMode(args)));
    assert.equal(held.data.length, 45);
    assert.deepEqual(Buffer.from(held.data).subarray(0, 44), Buffer.from(plain.data));
    assert.equal(held.data[44], 1);
    assert.deepEqual(held.keys.map((k) => k.pubkey.toBase58()), plain.keys.map((k) => k.pubkey.toBase58()));
  });
  it("withHeldFlag refuses a body that is not 35 or 44 bytes", () => {
    assert.throws(() => withHeldFlag(new Uint8Array(36)), RangeError);
    assert.throws(() => withHeldFlag(new Uint8Array(0)), RangeError);
    assert.equal(withHeldFlag(new Uint8Array(35)).length, 36);
  });
});

describe("D8 decision: which pushes carry HELD", () => {
  it("a NEW clamp edge with the flag on: pushed, HELD", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100, heldFlag: true }));
    assert.deepEqual(d, { withhold: false, reason: "clamp", urgentOverride: false, pushHeld: true });
    const up = heldMarkDecision(base({ smoothedUsd: 140, acceptedUsd: 130, baselineUsd: 100, heldFlag: true }));
    assert.equal(up.pushHeld, true);
  });
  it("a normal push (source accepted as-is) never carries HELD, flag on or off", () => {
    for (const heldFlag of [true, false]) {
      const d = heldMarkDecision(base({ smoothedUsd: 101, acceptedUsd: 101, baselineUsd: 100, heldFlag }));
      assert.deepEqual(d, { withhold: false, reason: null, urgentOverride: false, pushHeld: false });
    }
  });
  it("flag off: a clamp edge is pushed WITHOUT HELD (today's D6 decision)", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100 }));
    assert.deepEqual(d, { withhold: false, reason: "clamp", urgentOverride: false, pushHeld: false });
    const off = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100, heldFlag: false }));
    assert.deepEqual(off, d);
  });
  it("an urgent stale-resolve deadline: the clamp edge goes out UNHELD (it must advance the stale clock)", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100, heldFlag: true, deadlineUrgent: true, staleDeadlineUrgent: true }));
    assert.deepEqual(d, { withhold: false, reason: "clamp", urgentOverride: true, pushHeld: false });
    const hold = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 70, heldFlag: true, deadlineUrgent: true, staleDeadlineUrgent: true }));
    assert.deepEqual(hold, { withhold: false, reason: "hold", urgentOverride: true, pushHeld: false });
  });
  it("a hold and a frozen source stay withheld with the flag on (not re-pushed HELD)", () => {
    const hold = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 70, heldFlag: true }));
    assert.deepEqual(hold, { withhold: true, reason: "hold", urgentOverride: false, pushHeld: false });
    const frozen = heldMarkDecision(base({ sourceUnchangedSince: 0, nowMs: 700_000, heldFlag: true }));
    assert.deepEqual(frozen, { withhold: true, reason: "source-frozen", urgentOverride: false, pushHeld: false });
  });
  it("guard off (KEEPER_HELD_MARK_WITHHOLD=off): no HELD either (J1 fully off)", () => {
    const d = heldMarkDecision(base({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100, heldFlag: true, enabled: false }));
    assert.deepEqual(d, { withhold: false, reason: "clamp", urgentOverride: false, pushHeld: false });
  });
  it("KEEPER_V22_PUSH_HELD_FLAG parsing: unset/empty = off, on/off words, garbage throws", () => {
    assert.equal(pushHeldFlagEnabled(undefined), false);
    assert.equal(pushHeldFlagEnabled(""), false);
    for (const v of ["on", "1", "true", "YES", " On "]) assert.equal(pushHeldFlagEnabled(v), true, v);
    for (const v of ["off", "0", "false", "no"]) assert.equal(pushHeldFlagEnabled(v), false, v);
    assert.throws(() => pushHeldFlagEnabled("enabled"));
  });
});

/** The r2 PoC's metric with D8 semantics: opens are armed within OPEN_BOUND_MS of the last UNHELD landed push. */
function armedPct(ev: TraceEvent[], rugAt: number, boundMs: number) {
  const snapT = ev.find((e) => e.t_ms >= rugAt && e.breaker === "snap")?.t_ms ?? Infinity;
  let lastFresh = ev.filter((e) => e.push && !e.held && e.t_ms < rugAt).at(-1)!.t_ms;
  let armed = 0, total = 0;
  for (const e of ev.filter((x) => x.t_ms >= rugAt)) {
    if (e.t_ms >= snapT) break;
    if (e.push && !e.held) lastFresh = e.t_ms;
    total += 1;
    if (e.t_ms - lastFresh <= boundMs) armed += 1;
  }
  const pushes = ev.filter((e) => e.push && e.t_ms >= rugAt && e.t_ms < snapT);
  return { pct: Math.round((armed / total) * 100), pushes: pushes.length, held: pushes.filter((e) => e.held).length, snapAfterS: (snapT - rugAt) / 1000 };
}

describe("D8 staircase (council r2 Attacker PoC, real breaker + guard via j1-trace-driver)", () => {
  // 100 -> 95 linearly over the hour before the rug, then 10.
  const stair = (t: number) => (t < HOUR ? 100 - (5 * t) / HOUR : 10);
  it("flag OFF reproduces the PoC: an edge push every cycle, opens armed for > 90% of the clamp (red under D6)", () => {
    const ev = runTrace({ priceAt: stair, durationMs: HOUR + 420_000, enabled: true, frozenWithholdMs: FROZEN_WITHHOLD_MS });
    const r = armedPct(ev, HOUR, OPEN_BOUND_MS_DEVNET);
    console.log(`D8 staircase flag OFF: ${JSON.stringify(r)}`);
    assert.ok(r.pushes > 50, `per-cycle edge pushes: ${r.pushes}`);
    assert.equal(r.held, 0);
    assert.ok(r.pct > 90, `armed ${r.pct}%`);
  });
  it("flag ON: every edge push is HELD, the mark still steps, opens are armed only <= 150 slots after the last unheld push", () => {
    const ev = runTrace({ priceAt: stair, durationMs: HOUR + 420_000, enabled: true, frozenWithholdMs: FROZEN_WITHHOLD_MS, heldFlag: true });
    const r = armedPct(ev, HOUR, OPEN_BOUND_MS_DEVNET);
    console.log(`D8 staircase flag ON: ${JSON.stringify(r)}`);
    assert.ok(r.pushes > 50, "the edge still steps every cycle (exits / liquidations progress)");
    assert.equal(r.held, r.pushes, "every clamp-edge push carries HELD");
    // Only the pre-rug fresh push arms opens: 36 s of the 300 s clamp, ~12%.
    assert.ok(r.pct <= 13, `armed ${r.pct}%`);
    const snap = ev.find((e) => e.t_ms >= HOUR && e.breaker === "snap")!;
    assert.equal(snap.push, true);
    assert.equal(snap.held, false, "the K-3 snap (the source price itself) is an ordinary push and re-arms opens");
    // nothing but clamp edges is ever HELD
    assert.ok(ev.filter((e) => e.held).every((e) => e.reason === "clamp" && e.push));
  });
  it("flag ON, flat history then rug: the single edge push is HELD too (r2 MED R1-03)", () => {
    const ev = runTrace({ priceAt: (t) => (t < HOUR ? 100 : 10), durationMs: HOUR + 420_000, enabled: true, frozenWithholdMs: FROZEN_WITHHOLD_MS, heldFlag: true });
    const r = armedPct(ev, HOUR, OPEN_BOUND_MS_DEVNET);
    console.log(`D8 flat rug flag ON: ${JSON.stringify(r)}`);
    assert.ok(r.pushes >= 1 && r.held === r.pushes);
    assert.ok(r.pct <= 13);
  });
  it("flag ON, a normal (unclamped) series: no push is ever HELD", () => {
    const ev = runTrace({ priceAt: (t) => 100 + Math.sin(t / 60_000), durationMs: 600_000, enabled: true, frozenWithholdMs: FROZEN_WITHHOLD_MS, heldFlag: true });
    assert.ok(ev.filter((e) => e.push).length > 100);
    assert.equal(ev.filter((e) => e.held).length, 0);
  });
});

describe("D8 runCycle seam with KEEPER_V22_PUSH_HELD_FLAG unset (default off)", () => {
  it("a clamp edge is pushed without HELD: today's push item", async () => {
    const loop = await import("./keeper-loop.ts");
    const d = loop.loopHeldMarkDecision({ smoothedUsd: 50, acceptedUsd: 70, baselineUsd: 100, sourceUnchangedSince: null, nowMs: 1, frozenWithholdMs: 0, deadlineUrgent: false });
    assert.equal(d.withhold, false);
    assert.equal(d.pushHeld, false);
    assert.deepEqual(loop.heldPushFields(d), {});
  });
});
