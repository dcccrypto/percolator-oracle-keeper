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
import { parseFailingPush, planInv045Catchup } from "./auth-mark-pusher.ts";
import {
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
const view = (over: Partial<Inv045View> = {}): Inv045View => ({ slotLast: 1000n, maxAccrualDtSlots: 150n, exposed: true, stagedTarget: 50n, ...over });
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
    assert.deepEqual(decodeInv045View(sol(), 0), { slotLast: 528_394_757n, maxAccrualDtSlots: 500n, exposed: true, stagedTarget: 55_920_558n });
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
  it("catch-up cranks leave at most window - slack of lag at the read slot: k = ceil(max(0, lag - (window - slack)) / window), >= 1", () => {
    const v = view(); // window 150, slack 16 -> residual 134
    assert.equal(inv045CatchupCranks(v, 1000n + 135n, 16n), 1, "lag 135: one crank leaves 0 (< 134)");
    assert.equal(inv045CatchupCranks(v, 1000n + 134n + 150n, 16n), 1, "lag 284: one crank leaves exactly 134");
    assert.equal(inv045CatchupCranks(v, 1000n + 134n + 151n, 16n), 2, "lag 285: one crank would leave 135");
    assert.equal(inv045CatchupCranks(v, 1451n, 16n), 3, "lag 451: ceil(317 / 150)");
    assert.equal(inv045CatchupCranks(v, 1000n, 16n), 1, "at least one");
    for (const lag of [135n, 284n, 285n, 451n, 3884n]) {
      const k = inv045CatchupCranks(v, 1000n + lag, 16n);
      const residual = lag - BigInt(k) * 150n;
      assert.ok(residual <= 134n, `lag ${lag}: residual ${residual} <= window - slack`);
      assert.ok(k === 1 || lag - BigInt(k - 1) * 150n > 134n, `lag ${lag}: one crank fewer would not do (no surplus crank)`);
      assert.equal(inv045RefusesAfterCranks(v, 51n, 1000n + lag + 16n, k), false, `lag ${lag}: accepted landing slack slots after the read`);
    }
    assert.equal(inv045CatchupCranks(view({ maxAccrualDtSlots: 10n }), 1095n, 16n), 10, "window 10 <= slack 16: crank to the clock, ceil(95 / 10)");
    assert.equal(inv045CatchupCranks(view({ maxAccrualDtSlots: 16n }), 1095n, 16n), 6, "window == slack: to the clock, ceil(95 / 16)");
    assert.equal(inv045CatchupCranks(view({ maxAccrualDtSlots: 0n }), 1010n, 16n), 10, "a zero window is treated as 1 (never divides by 0)");
    assert.equal(inv045CatchupCranks(v, 1451n, 0n), 3, "slack 0: residual = window, ceil(301 / 150)");
  });
  it("the read-time decision adds the landing slack", () => {
    const v = view();
    assert.equal(inv045NeedsCatchup(v, 51n, 1134n, 16n), false, "134 + 16 = 150");
    assert.equal(inv045NeedsCatchup(v, 51n, 1135n, 16n), true);
    assert.equal(inv045NeedsCatchup(v, 51n, 1150n, 0n), false);
  });
  it("KEEPER_INV045_SLACK_SLOTS: default 16, digits only, capped", () => {
    assert.equal(INV045_DEFAULT_SLACK_SLOTS, 16n);
    assert.equal(inv045SlackSlots({}), 16n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "0" }), 0n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "40" }), 40n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "-3" }), 16n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "x" }), 16n);
    assert.equal(inv045SlackSlots({ KEEPER_INV045_SLACK_SLOTS: "99999999" }), 10_000n);
  });
});

describe("crank budget and instruction-index attribution", () => {
  it("one push tx carries 25 catch-up cranks with its commit crank, 26 without (1.4M CU, 200k push, 60k commit, 45k each)", () => {
    assert.equal(maxPushCatchupCranks(200_000, 60_000, true), 25);
    assert.equal(maxPushCatchupCranks(200_000, 60_000, false), 26);
    assert.ok(200_000 + 60_000 + 25 * 45_000 <= 1_400_000 && 200_000 + 60_000 + 26 * 45_000 > 1_400_000);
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
  beforeEach(() => resetCommitCrankState());
  const m = pk();
  const p = { marketAddress: m.toBase58(), assetIndex: 0 };

  it("none / catchup / defer (no-anchor, multi-asset, asset != 0, in-flight, backlog)", () => {
    const v = view();
    const anchor = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    assert.deepEqual(planInv045Catchup(p, undefined, 51n, 5000n, 16n), { kind: "none" }, "undecoded layout: as before");
    assert.deepEqual(planInv045Catchup(p, v, 51n, 1100n, 16n), { kind: "none" });
    assert.deepEqual(planInv045Catchup(p, v, 51n, 1451n, 16n), { kind: "catchup", catchup: { anchor, cranks: 3 } });
    const reason = (x: ReturnType<typeof planInv045Catchup>) => (x.kind === "defer" ? x.reason : x.kind);
    assert.equal(reason(planInv045Catchup({ ...p, multi: true }, v, 51n, 1451n, 16n)), "no-anchor");
    assert.equal(reason(planInv045Catchup({ ...p, assetIndex: 1 }, v, 51n, 1451n, 16n)), "no-anchor");
    assert.equal(reason(planInv045Catchup({ marketAddress: pk().toBase58(), assetIndex: 0 }, v, 51n, 1451n, 16n)), "no-anchor");
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1000n + 134n + 25n * 150n, 16n)), "catchup", "25 cranks fit next to the push and its commit");
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1000n + 134n + 25n * 150n + 1n, 16n)), "backlog", "26 do not (the commit crank is always reserved)");
    const now = 1_000_000;
    noteClockCatchupSent(m.toBase58(), now);
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1451n, 16n, now + 1_000)), "in-flight", "the clock keeper is catching it up");
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1451n, 16n, now + 3_000)), "catchup", "its catch-up has had time to land");
    resetCommitCrankState();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    notePushCatchupSent(m.toBase58(), now);
    assert.equal(reason(planInv045Catchup(p, v, 51n, 1451n, 16n, now + 1_000)), "in-flight", "our own catch-up push is in flight");
  });

  it("the catch-up anchor does not need KEEPER_COMMIT_ON_PUSH and ignores the commit cooldown", () => {
    const anchor = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]]), { commitOnPush: false }));
    assert.ok(catchupAnchorFor(m.toBase58(), 0)?.equals(anchor));
    assert.equal(catchupAnchorFor(m.toBase58(), 1), null);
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
