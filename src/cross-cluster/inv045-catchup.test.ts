/**
 * INV-045 helpers (inv045-catchup.ts), the pusher's planner and the clock-keeper / pusher catch-up coordination.
 * Pure or fake-RPC only. The predicate cases mirror v16_program.rs asset_accrual_within_one_window_view (checked_sub ->
 * None counts as within) and the handle_push_auth_mark guard (changed mark && exposed && !within).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  decodeInv045View,
  failingCatchupCrank,
  INV045_DEFAULT_SLACK_SLOTS,
  inv045CatchupCranks,
  inv045NeedsCatchup,
  inv045Refuses,
  inv045RefusesAfterCranks,
  inv045SlackSlots,
  maxPushCatchupCranks,
  type Inv045View,
} from "./inv045-catchup.ts";
import * as c045 from "./inv045-catchup.ts";
import { parseFailingPush, planInv045Catchup } from "./auth-mark-pusher.ts";
// Round-2-only exports are read through namespaces, so this file still loads on round 1 (418e5513) and fails there by test.
import * as pusher from "./auth-mark-pusher.ts";
import { bindObservationRegistry, observationAssetsFor } from "./multi-asset.ts";
import type { MarketEntry } from "./registry.ts";
import {
  buildCatchupCrankIx,
  catchupAnchorFor,
  ClockKeeper,
  clockCatchupInFlight,
  failingCommitCrank,
  noteClockCatchupSent,
  notePushCatchupSent,
  pushCatchupInFlight,
  resetCommitCrankState,
  setCommitCrankConfig,
} from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";

const here = dirname(fileURLToPath(import.meta.url));
const sol = (): Uint8Array =>
  new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "markets-4059-4107", "sol-4107.b64"), "utf8").trim(), "base64"));
const pk = () => Keypair.generate().publicKey;
// Round 3: the walked mark at the staged target and a cap that moves it (50 x 10_000 bps >= 10_000): never the carry path.
const view = (over: Partial<Inv045View> = {}): Inv045View => ({ slotLast: 1000n, maxAccrualDtSlots: 150n, exposed: true, stagedTarget: 50n, effectivePrice: 50n, fundPxLast: 50n, capBps: 10_000n, ...over });
const cfgOf = (anchors: Map<string, PublicKey>, over: Partial<CommitCrankConfig> = {}): CommitCrankConfig => ({
  commitOnPush: true,
  clockKeeper: true,
  anchors,
  tickMs: 2000,
  catchupSlots: 60n,
  commitLagAlertSlots: 25n,
  clockLagAlertSlots: 150n,
  commitCooldownMs: 300_000,
  dryRun: false,
  ...over,
});

describe("decodeInv045View", () => {
  it("reads slot_last, max_accrual_dt_slots, effective OI and the staged target of the real sol-4107 bytes", () => {
    // cross-checked against commit-crank.test.ts SOL (slotLast 528394757, maxDt 500, target 55920558) and OI 555540 per side
    // Round 3: + the walked mark, the cap anchor and the cap (devnet SOL 4107: at its target, 1 bps per slot).
    assert.deepEqual(decodeInv045View(sol(), 0), {
      slotLast: 528_394_757n,
      maxAccrualDtSlots: 500n,
      exposed: true,
      stagedTarget: 55_920_558n,
      effectivePrice: 55_920_558n,
      fundPxLast: 55_920_558n,
      capBps: 1n,
    });
  });
  it("no effective OI on either side -> not exposed (either side alone -> exposed); unknown layout / asset out of range -> null", () => {
    const d = sol();
    const dv = new DataView(d.buffer);
    for (const o of [2695, 2703, 2711, 2719]) dv.setBigUint64(o, 0n, true);
    assert.equal(decodeInv045View(d, 0)!.exposed, false);
    dv.setBigUint64(2711, 1n, true); // short side only
    assert.equal(decodeInv045View(d, 0)!.exposed, true);
    assert.equal(decodeInv045View(new Uint8Array(300), 0), null);
    assert.equal(decodeInv045View(sol(), 99), null);
  });
});

describe("inv045Refuses (the program predicate)", () => {
  it("refuses only a CHANGED mark on an EXPOSED asset MORE than one window behind", () => {
    const v = view();
    assert.equal(inv045Refuses(v, 51n, 1151n), true, "151 > 150");
    assert.equal(inv045Refuses(v, 51n, 1150n), false, "lag == window is within");
    assert.equal(inv045Refuses(v, 50n, 99_999n), false, "same mark as the staged target");
    assert.equal(inv045Refuses(view({ exposed: false }), 51n, 99_999n), false, "no effective OI");
    assert.equal(inv045Refuses(v, 51n, 999n), false, "clock behind slot_last: checked_sub None -> within");
  });
  it("after k cranks slot_last is min(slot_last + k x window, clock)", () => {
    const v = view(); // clock 1451: lag 451
    assert.equal(inv045RefusesAfterCranks(v, 51n, 1451n, 0), true);
    assert.equal(inv045RefusesAfterCranks(v, 51n, 1451n, 2), true, "2 cranks leave 151 > 150");
    assert.equal(inv045RefusesAfterCranks(v, 51n, 1451n, 3), false, "3 cranks leave 1");
    assert.equal(inv045RefusesAfterCranks(v, 51n, 1451n + 150n, 4), false, "still accepted landing one window after the read");
    assert.equal(inv045RefusesAfterCranks(v, 51n, 1750n, 4), false, "the cranks run at the landing slot: 4 reach 1600, the push may land up to 1750");
    assert.equal(inv045RefusesAfterCranks(v, 51n, 1751n, 4), true, "not later");
  });
  // Round 2 (deliberate change): the cranks are the wrapper's catch-up crank (no-op at the clock, never Custom 22), so the count
  // now COVERS the slack instead of leaving `window - slack` of residual at the read: k = ceil(max(0, lag + slack - window) / window).
  // Same properties kept: at least one, minimal (one fewer would not cover the slack), and accepted landing `slack` slots after
  // the read; stricter: accepted at EVERY delay 0..slack (round 1 checked delay == slack only) and inv045CoverSlots agrees.
  it("catch-up cranks cover a landing up to slack slots after the read: k = ceil(max(0, lag + slack - window) / window), >= 1, minimal", () => {
    const v = view(); // window 150, slack 24
    const S = 24n;
    assert.equal(inv045CatchupCranks(v, 1000n + 127n, S), 1, "lag 127: 127 + 24 = 151 > 150, one crank");
    assert.equal(inv045CatchupCranks(v, 1000n + 276n, S), 1, "lag 276: reach 300, one crank covers it exactly");
    assert.equal(inv045CatchupCranks(v, 1000n + 277n, S), 2, "lag 277: reach 301, one crank would leave 151 at +24");
    assert.equal(inv045CatchupCranks(v, 1451n, S), 3, "lag 451: ceil(325 / 150)");
    assert.equal(inv045CatchupCranks(v, 1000n, S), 1, "at least one");
    for (const lag of [127n, 276n, 277n, 451n, 3876n, 3884n]) {
      const k = inv045CatchupCranks(v, 1000n + lag, S);
      for (let d = 0n; d <= S; d++) {
        assert.equal(inv045RefusesAfterCranks(v, 51n, 1000n + lag + d, k), false, `lag ${lag}: ${k} cranks accepted landing +${d}`);
      }
      assert.ok(k === 1 || inv045RefusesAfterCranks(v, 51n, 1000n + lag + S, k - 1), `lag ${lag}: one crank fewer would not cover the slack`);
      const cover = c045.inv045CoverSlots(v, 1000n + lag, k);
      assert.ok(cover >= S, `lag ${lag}: cover ${cover} >= slack`);
      assert.ok(k === 1 || c045.inv045CoverSlots(v, 1000n + lag, k - 1) < S, `lag ${lag}: k - 1 cranks cover less than the slack`);
      // cover is exact: accepted at +cover, refused at +cover + 1
      assert.equal(inv045RefusesAfterCranks(v, 51n, 1000n + lag + cover, k), false);
      assert.equal(inv045RefusesAfterCranks(v, 51n, 1000n + lag + cover + 1n, k), true);
    }
    // window <= slack: round 1 cranked exactly to the clock at the read (10 for window 10); round 2 adds the surplus that covers
    // the slack (a surplus catch-up crank is a no-op when the tx lands sooner).
    assert.equal(inv045CatchupCranks(view({ maxAccrualDtSlots: 10n }), 1095n, S), 11, "window 10, lag 95: ceil(109 / 10)");
    assert.equal(inv045CatchupCranks(view({ maxAccrualDtSlots: 16n }), 1095n, S), 7, "window 16, lag 95: ceil(103 / 16)");
    assert.equal(inv045CatchupCranks(view({ maxAccrualDtSlots: 0n }), 1010n, S), 33, "a zero window is treated as 1 (never divides by 0): 10 + 24 - 1");
    assert.equal(inv045CatchupCranks(v, 1451n, 0n), 3, "slack 0: the exact rule, ceil(301 / 150)");
  });
  it("the read-time decision adds the landing slack", () => {
    const v = view();
    assert.equal(inv045NeedsCatchup(v, 51n, 1134n, 16n), false, "134 + 16 = 150");
    assert.equal(inv045NeedsCatchup(v, 51n, 1135n, 16n), true);
    assert.equal(inv045NeedsCatchup(v, 51n, 1150n, 0n), false);
  });
  // Round 2 (deliberate change): default 16 -> 24 slots (covers a landing up to 24 slots late); parsing unchanged.
  it("KEEPER_INV045_SLACK_SLOTS: default 24, digits only, capped", () => {
    assert.equal(INV045_DEFAULT_SLACK_SLOTS, 24n);
    assert.equal(inv045SlackSlots({}), 24n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "0" }), 0n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "40" }), 40n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "-3" }), 24n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "x" }), 24n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "99999999" }), 10_000n);
  });
});

describe("crank budget and instruction-index attribution", () => {
  // Round 2b (deliberate change): a catch-up crank reserves INV045_CATCHUP_CRANK_CU 20k (LiteSVM: 15,435), not 45k, so one tx
  // carries MAX_CATCHUP_CRANKS (40) with or without the commit crank. Round 3 (deliberate change, council inv045-r2c findings 2,
  // 3): the 4th argument is the CU per crank (inv045CrankModel), not the row's hint count: a catch-up crank hints one asset.
  // A 68k crank (the old 5-hint figure) still gives 16 / 17 / 20; a carry-path crank at 32 steps (122.4k) next to its 162.4k
  // commit gives 8, alone 11.
  it("one push tx carries 40 catch-up cranks (the MAX_CATCHUP_CRANKS cap) with or without its commit crank (1.4M CU, 200k push, 60k commit, 20k each)", () => {
    assert.equal(c045.INV045_CATCHUP_CRANK_CU, 20_000);
    assert.equal(maxPushCatchupCranks(200_000, 60_000, true), 40, "min(40, floor(1.14M / 20k) = 57)");
    assert.equal(maxPushCatchupCranks(200_000, 60_000, false), 40, "min(40, floor(1.2M / 20k) = 60)");
    assert.ok(200_000 + 60_000 + 40 * 20_000 <= 1_400_000);
    assert.equal(maxPushCatchupCranks(200_000, 60_000, true, 68_000), 16, "68k per crank, commit reserved: floor(1.14M / 68k)");
    assert.equal(maxPushCatchupCranks(200_000, 60_000, false, 68_000), 17, "68k per crank, no commit: floor(1.2M / 68k)");
    assert.equal(maxPushCatchupCranks(0, 0, false), 40, "catch-up-only tx, 20k cranks");
    assert.equal(maxPushCatchupCranks(0, 0, false, 68_000), 20, "catch-up-only tx, 68k cranks: floor(1.4M / 68k)");
    assert.equal(maxPushCatchupCranks(200_000, 60_000 + 102_400, true, 122_400), 8, "carry path: floor(1.0376M / 122.4k)");
    assert.equal(maxPushCatchupCranks(0, 0, false, 122_400), 11, "carry path, catch-up-only: floor(1.4M / 122.4k)");
  });
  it("layout [CB, c1..cN, push, commit]: catch-up cranks are 1..N, the push N+1, the commit N+2", () => {
    const at = (i: number) => ({ InstructionError: [i, { Custom: 19 }] });
    assert.equal(failingCatchupCrank(at(1), 3), true);
    assert.equal(failingCatchupCrank(at(3), 3), true);
    assert.equal(failingCatchupCrank(at(4), 3), false, "the push");
    assert.equal(failingCatchupCrank(at(0), 3), false, "ComputeBudget");
    assert.equal(failingCatchupCrank(at(1), 0), false, "no catch-up in the tx");
    assert.deepEqual(parseFailingPush(at(4), 1, 4), { position: 0, custom: 19 });
    assert.equal(parseFailingPush(at(3), 1, 4), null, "a catch-up crank is not a push");
    assert.equal(parseFailingPush(at(5), 1, 4), null, "the commit crank is not a push");
    assert.equal(failingCommitCrank(at(5), 1, ["M"], 4), "M");
    assert.equal(failingCommitCrank(at(4), 1, ["M"], 4), null);
    // unchanged without catch-up (lead 1)
    assert.deepEqual(parseFailingPush(at(1), 1), { position: 0, custom: 19 });
    assert.equal(failingCommitCrank(at(2), 1, ["M"]), "M");
  });
});

describe("planInv045Catchup", () => {
  beforeEach(() => {
    resetCommitCrankState();
    (pusher as { resetInv045PusherState?: () => void }).resetInv045PusherState?.();
  });
  const m = pk();
  const p = { marketAddress: m.toBase58(), assetIndex: 0 };

  // Round 2 (deliberate changes): a multi-asset row and asset != 0 are now planned (round 3: the catch-up crank hints only the
  // pushed asset); a wrapper that refused the catch-up flag defers as "catchup-unsupported". Round 2b: one push tx carries 40; beyond that
  // the capped push goes only when it still covers the FULL slack (inv045RequiredCover; the 8-slot relaxation right after a
  // catch-up-only tx is tested in inv045-crank-before-push.test.ts), else it is a backlog.
  // Kept: undecoded / no catch-up needed -> none; no anchor for the market -> no-anchor; in-flight (clock keeper or our own).
  it("none / catchup / defer (no-anchor, in-flight, backlog, catchup-unsupported); multi-asset and asset != 0 are planned", () => {
    pusher.noteCatchupUnsupported(0); // clear a flag left by another test (expires at 10 min after epoch)
    const v = view();
    const anchor = pk();
    const S = 24n;
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    assert.deepEqual(planInv045Catchup(p, undefined, 51n, 5000n, S), { kind: "none" }, "undecoded layout: as before");
    assert.deepEqual(planInv045Catchup(p, v, 51n, 1126n, S), { kind: "none" }, "lag 126 + slack 24 = window");
    assert.deepEqual(planInv045Catchup(p, v, 51n, 1451n, S), { kind: "catchup", catchup: { anchor, cranks: 3 } });
    const reason = (x: ReturnType<typeof planInv045Catchup>) => (x.kind === "defer" ? x.reason : x.kind);
    const cranks = (x: ReturnType<typeof planInv045Catchup>) => (x.kind === "catchup" ? x.catchup.cranks : -1);
    assert.deepEqual(planInv045Catchup({ ...p, multi: true }, v, 51n, 1451n, S), { kind: "catchup", catchup: { anchor, cranks: 3 } }, "multi-asset row: planned (round 2)");
    assert.deepEqual(planInv045Catchup({ ...p, assetIndex: 1 }, v, 51n, 1451n, S), { kind: "catchup", catchup: { anchor, cranks: 3 } }, "asset 1: planned (round 2)");
    assert.equal(reason(planInv045Catchup({ marketAddress: pk().toBase58(), assetIndex: 0 }, v, 51n, 1451n, S)), "no-anchor");
    // one push tx carries 40 (round 2b): lag 6126 wants exactly 40 and covers the slack; lag 6127 wants 41, 40 cover 23 < 24
    assert.equal(cranks(planInv045Catchup(p, v, 51n, 1000n + 6126n, S)), 40, "wants 40: all of them");
    assert.equal(c045.inv045CoverSlots(v, 1000n + 6126n, 40), 24n);
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1000n + 6127n, S)), "backlog", "wants 41: 40 cover 23 < the 24-slot slack: backlog");
    assert.equal(c045.inv045CoverSlots(v, 1000n + 6127n, 40), 23n);
    assert.equal(c045.INV045_MIN_COVER_SLOTS, 8n);
    assert.equal(pusher.inv045RequiredCover(m.toBase58(), S), S, "no catch-up-only tx sent: the full slack");
    assert.equal(pusher.inv045RequiredCover(m.toBase58(), 4n), 4n, "a slack below 8 is its own requirement");
    const now = 1_000_000;
    noteClockCatchupSent(m.toBase58(), now);
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1451n, S, now + 1_000)), "in-flight", "the clock keeper is catching it up");
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1451n, S, now + 3_000)), "catchup", "its catch-up has had time to land");
    resetCommitCrankState();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    notePushCatchupSent(m.toBase58(), now);
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1451n, S, now + 1_000)), "in-flight", "our own catch-up push is in flight");
    // a wrapper that refused the catch-up flag: deferred (the push then goes alone on a validated preflight) for 10 min
    resetCommitCrankState();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    const t0 = 5_000_000_000;
    pusher.noteCatchupUnsupported(t0);
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1451n, S, t0 + 1_000)), "catchup-unsupported");
    assert.deepEqual(planInv045Catchup(p, v, 51n, 1100n, S, t0 + 1_000), { kind: "none" }, "a push needing no catch-up is unaffected");
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1451n, S, t0 + 10 * 60_000 + 1)), "catchup", "rechecked after 10 min");
    pusher.noteCatchupUnsupported(0);
  });

  // Round 2b (deliberate change): 20k + 4 x 12k = 68k per 5-hint catch-up crank, so 16 per push tx (was 12 at 93k); the capped
  // push needs the full slack (was 8 slots). Round 3 (deliberate change, council inv045-r2c finding 3): a catch-up crank hints
  // only the pushed asset, so a 5-asset row is planned like a single asset: 40 per push tx (20k each), lag 6126 is the boundary.
  it("round 3: with a 5-asset row bound, one push tx carries 40 single-hint catch-up cranks (20k CU each), as a single asset", () => {
    const M2XHS = "2xhsLP9NLkUMMsCsyzkHM9R1zsVU2V2vDo6v9WuPBzVw";
    const additions = JSON.parse(readFileSync(join(here, "..", "..", "registry-additions-v22-multiasset.json"), "utf8")) as { markets: MarketEntry[] };
    bindObservationRegistry(() => additions.markets.filter((x) => x.marketAddress === M2XHS));
    try {
      assert.deepEqual([...observationAssetsFor(M2XHS)], [0, 1, 2, 3, 4]);
      const anchor = pk();
      setCommitCrankConfig(cfgOf(new Map([[M2XHS, anchor]])));
      const v = view();
      const q = { marketAddress: M2XHS, assetIndex: 1, multi: true };
      // lag 2526 wants 16 (round 2b: the cap); lag 6126 wants 40 (covers 24); lag 6127 wants 41 and 40 cover 23 < 24: backlog
      assert.deepEqual(planInv045Catchup(q, v, 51n, 1000n + 2526n, 24n), { kind: "catchup", catchup: { anchor, cranks: 16 } });
      assert.deepEqual(planInv045Catchup(q, v, 51n, 1000n + 6126n, 24n), { kind: "catchup", catchup: { anchor, cranks: 40 } });
      const b = planInv045Catchup(q, v, 51n, 1000n + 6127n, 24n);
      assert.equal(b.kind === "defer" ? b.reason : b.kind, "backlog");
    } finally {
      bindObservationRegistry(null);
    }
  });

  // Round 2 (deliberate change): any asset index has the anchor (the catch-up crank carries every hint of the row); round 1
  // returned null for asset != 0. Kept: needs neither KEEPER_COMMIT_ON_PUSH nor a non-cooled-down market; no config -> null.
  it("the catch-up anchor does not need KEEPER_COMMIT_ON_PUSH, ignores the commit cooldown, and serves any asset index", () => {
    const anchor = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]]), { commitOnPush: false }));
    assert.ok(catchupAnchorFor(m.toBase58(), 0)?.equals(anchor));
    assert.ok(catchupAnchorFor(m.toBase58(), 1)?.equals(anchor), "asset 1: the same anchor (round 2)");
    assert.equal(catchupAnchorFor(pk().toBase58(), 0), null, "a market without an anchor");
    setCommitCrankConfig(null);
    assert.equal(catchupAnchorFor(m.toBase58(), 0), null);
  });
});

describe("clock keeper / pusher catch-up coordination", () => {
  beforeEach(() => resetCommitCrankState());

  function harness() {
    const program = pk();
    const market = pk();
    const anchor = pk();
    const clock = { t: 1_700_000_000_000 };
    const st = { sent: [] as Buffer[], slot: 2_000_000 };
    const data = sol();
    const dv = new DataView(data.buffer);
    dv.setBigUint64(2447, BigInt(st.slot - 1200), true); // slot_last 1200 behind
    const conn = {
      async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
        return { context: { slot: st.slot }, value: keys.map(() => ({ owner: program, data: Buffer.from(data), lamports: 1, executable: false })) };
      },
      async getLatestBlockhash() {
        return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
      },
      async simulateTransaction() {
        return { value: { err: null } };
      },
      async sendRawTransaction(raw: Buffer | Uint8Array) {
        st.sent.push(Buffer.from(raw));
        return "sig" + st.sent.length;
      },
    };
    const cfg = cfgOf(new Map([[market.toBase58(), anchor]]));
    setCommitCrankConfig(cfg);
    const ck = new ClockKeeper(
      { conn: conn as never, keeper: Keypair.generate(), programId: program, markets: () => [{ marketAddress: market.toBase58(), label: "SOL" }], now: () => clock.t, sleep: async () => {}, log: () => {} },
      cfg,
    );
    return { ck, st, market, clock };
  }

  it("the clock keeper skips a market whose catch-up push is in flight, and records its own catch-up for the pusher", async () => {
    const { ck, st, market, clock } = harness();
    notePushCatchupSent(market.toBase58(), clock.t);
    await ck.tick();
    assert.equal(st.sent.length, 0, "no second catch-up while ours is in flight");
    clock.t += 3_000;
    await ck.tick();
    assert.equal(st.sent.length, 1, "control: once ours has had time to land, the clock keeper catches up as before");
    assert.ok(clockCatchupInFlight(market.toBase58(), clock.t + 1_000), "the pusher sees the clock keeper's catch-up in flight");
    assert.equal(pushCatchupInFlight(market.toBase58(), clock.t + 1_000), false);
  });
});

// ── Round 3 (council inv045-r2c findings 1, 2, 3) ─────────────────────────────────────────────────────────────────────────────
// Round-3-only exports are read through the c045 namespace, so this block loads on 10f20cd3 and fails there by assertion
// (~/audit2/inv045r3/logs/keeper-r3-on-10f20cd3.log).
describe("round 3: the carry path (at most 32 slots and ~3k CU a step per crank), single-hint catch-up cranks", () => {
  beforeEach(() => {
    resetCommitCrankState();
    (pusher as { resetInv045PusherState?: () => void }).resetInv045PusherState?.();
    pusher.noteCatchupUnsupported(0);
  });
  // LiteSVM market bytes (prog#848 inv045r2_dump_worlds, world carry-w100-lag150): AuthMark at 99, 1 bps per slot, window 100,
  // open interest, a target of 59 staged at slot 5 (the mark walking down to it), read at slot 155.
  const carryBytes = (): Uint8Array =>
    new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "inv045r3-carry-99x1bps-w100.b64"), "utf8").trim(), "base64"));
  const withWindow = (d: Uint8Array, w: bigint): Uint8Array => {
    const out = new Uint8Array(d);
    new DataView(out.buffer).setBigUint64(592 + 150, w, true); // variant-D groupOff 592 + max_accrual_dt_slots
    return out;
  };
  // Measured (LiteSVM, prog#848 inv045r3_carry_path_catchup_crank_advance_and_cu, ~/audit2/inv045r3/logs/t-inv045r3-2.log):
  // one catch-up crank at S path steps, and the commit crank at residual r on the carry path.
  const CATCHUP_CU: Array<[number, number]> = [[1, 14_147], [2, 17_065], [4, 22_901], [8, 34_573], [16, 57_917], [32, 104_607]];
  const COMMIT_CU: Array<[number, number]> = [[1, 34_784], [8, 55_217], [16, 78_569], [32, 125_274]];
  const PUSH_CU = 4_910;

  /** The wrapper's rule, independently: d = min(w, clock - slot); stuck at d when price x cap x d < 10_000; a stuck crank accrues min(d, 32). */
  function wrapperRun(v: Inv045View, mark: bigint, clock: bigint, k: number): { accepted: boolean; commitAtClock: boolean } {
    const lo = [v.effectivePrice, v.stagedTarget, mark].reduce((a, b) => (b < a ? b : a));
    const step = (slot: bigint): bigint => {
      const d0 = clock - slot;
      const d = d0 < v.maxAccrualDtSlots ? d0 : v.maxAccrualDtSlots;
      const stuck = lo * v.capBps * d < 10_000n;
      return slot + (stuck && d > 32n ? 32n : d);
    };
    let slot = v.slotLast;
    for (let i = 0; i < k; i++) slot = step(slot);
    const accepted = clock - slot <= v.maxAccrualDtSlots;
    return { accepted, commitAtClock: accepted && step(slot) === clock };
  }

  it("F1: on the carry path the planner counts min(window, 32) slots per crank; every planned push is accepted and its commit reaches the clock at every delay 0..24", () => {
    assert.equal(typeof (c045 as Record<string, unknown>).inv045CrankModel, "function", "round 3 carry-path model");
    const v = decodeInv045View(carryBytes(), 0)!;
    assert.deepEqual(
      { w: v.maxAccrualDtSlots, s: v.slotLast, eff: v.effectivePrice, staged: v.stagedTarget, px: v.fundPxLast, cap: v.capBps, exposed: v.exposed },
      { w: 100n, s: 5n, eff: 99n, staged: 59n, px: 99n, cap: 1n, exposed: true },
      "decoded from the wrapper's bytes",
    );
    const anchor = pk();
    const m = pk().toBase58();
    setCommitCrankConfig(cfgOf(new Map([[m, anchor]])));
    const p = { marketAddress: m, assetIndex: 0 };
    // the council's repro: window 100, lag 150, mark 49 -> ceil((150 + 24 - 32) / 32) = 5 cranks (10f20cd3: 1, refused 19)
    assert.deepEqual(planInv045Catchup(p, v, 49n, 155n, 24n), { kind: "catchup", catchup: { anchor, cranks: 5 } });
    assert.equal(inv045RefusesAfterCranks(v, 49n, 155n, 1), true, "one crank accrues 32, not 100: still 118 behind");
    assert.equal(inv045RefusesAfterCranks(v, 49n, 155n, 2), false);
    let planned = 0;
    for (const w of [33n, 50n, 64n, 100n, 500n]) {
      const vw = decodeInv045View(withWindow(carryBytes(), w), 0)!;
      for (let lag = 0n; lag <= 400n; lag += 3n) {
        const plan = planInv045Catchup(p, vw, 49n, vw.slotLast + lag, 24n);
        if (plan.kind !== "catchup") continue;
        planned++;
        for (let d = 0n; d <= 24n; d++) {
          const r = wrapperRun(vw, 49n, vw.slotLast + lag + d, plan.catchup.cranks);
          assert.ok(r.accepted && r.commitAtClock, `window ${w} lag ${lag} delay ${d}: ${plan.catchup.cranks} cranks -> ${JSON.stringify(r)}`);
        }
      }
    }
    assert.ok(planned > 300, `pushes planned: ${planned}`);
    // control: the same bytes with a cap that moves the price toward every target (49 x 300 bps >= 10_000): one full window per
    // crank, as before. (At 200 bps the commit crank toward 49 could still be stuck at d = 1: 1 path step, 23.2k.)
    const fast = { ...v, capBps: 300n };
    assert.equal(c045.inv045CrankModel({ ...v, capBps: 200n }, 49n).pathSteps, 1n);
    assert.equal(inv045CatchupCranks(fast, 155n, 24n, 49n), 1, "ceil((150 + 24 - 100) / 100)");
    assert.deepEqual(c045.inv045CrankModel(fast, 49n), { advance: 100n, residual: 100n, pathSteps: 0n, crankCu: 20_000, commitExtraCu: 0 });
  });

  it("F2: CU per catch-up crank and per commit crank cover the measured carry-path cost at every step count", () => {
    assert.equal(typeof (c045 as Record<string, unknown>).inv045CrankModel, "function", "round 3 carry-path model");
    const v = decodeInv045View(carryBytes(), 0)!;
    for (const [steps, cu] of CATCHUP_CU) {
      const mdl = c045.inv045CrankModel({ ...v, maxAccrualDtSlots: BigInt(steps) }, 49n);
      assert.equal(mdl.pathSteps, BigInt(steps));
      assert.ok(mdl.crankCu >= cu, `catch-up crank at ${steps} steps: reserved ${mdl.crankCu} >= measured ${cu}`);
    }
    for (const [r, cu] of COMMIT_CU) {
      const mdl = c045.inv045CrankModel({ ...v, maxAccrualDtSlots: BigInt(r) }, 49n);
      assert.ok(60_000 + mdl.commitExtraCu >= cu, `commit crank at residual ${r}: reserved ${60_000 + mdl.commitExtraCu} >= measured ${cu}`);
    }
    // window 100: 32 steps per crank; the push tx's cranks fit next to the push and the commit; the catch-up-only tx carries 11
    const mdl = c045.inv045CrankModel(v, 49n);
    assert.deepEqual([mdl.advance, mdl.residual, mdl.pathSteps], [32n, 32n, 32n]);
    const max = maxPushCatchupCranks(200_000, 60_000 + mdl.commitExtraCu, true, mdl.crankCu);
    assert.ok(200_000 + 60_000 + mdl.commitExtraCu + max * mdl.crankCu <= 1_400_000);
    assert.ok(PUSH_CU + 125_274 + max * 104_607 <= 200_000 + 60_000 + mdl.commitExtraCu + max * mdl.crankCu, "the measured cost fits the reserved budget");
  });

  it("F3: a 16-asset row at window 1 plans a changed push like a single asset; its catch-up crank hints only the pushed asset", () => {
    const addr = pk().toBase58();
    const anchor = pk();
    const POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
    const row = {
      label: "r3", marketAddress: addr, assetIndex: 0, symbol: "X", registeredAt: "2026-12-14",
      assets: Array.from({ length: 16 }, (_, i) => ({ assetIndex: i, symbol: `A${i}`, source: "pool", poolAddress: POOL, dexType: "meteora-dlmm" })),
    } as unknown as MarketEntry;
    bindObservationRegistry(() => [row]);
    try {
      assert.equal(observationAssetsFor(addr).length, 16);
      setCommitCrankConfig(cfgOf(new Map([[addr, anchor]])));
      const q = { marketAddress: addr, assetIndex: 15, multi: true };
      for (const w of [1n, 2n]) {
        const vw = view({ maxAccrualDtSlots: w });
        let maxLag = -1n;
        for (let lag = 0n; lag <= 200n; lag++) if (planInv045Catchup(q, vw, 51n, 1000n + lag, 24n).kind === "catchup") maxLag = lag;
        // single asset (council probe): w1 17, w2 58: 40 cranks x w + w - 24
        assert.equal(maxLag, 40n * w + w - 24n, `window ${w}: a push is planned up to that read lag, as for one asset`);
      }
      const ix = buildCatchupCrankIx(pk(), new PublicKey(addr), anchor, 15);
      const n = ix.data[9];
      assert.equal(n, 1, "one hint");
      assert.equal(ix.data[10] | (ix.data[11] << 8), 15, "the pushed asset");
      assert.deepEqual([...ix.data.subarray(13)], [1], "the catch-up flag");
    } finally {
      bindObservationRegistry(null);
    }
  });
});
