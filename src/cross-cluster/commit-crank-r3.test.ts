/**
 * J12 round 3. Root cause of the commit-crank Custom(14) (devnet 9 Dec, reproduced by simulation on the live markets): the
 * engine commits ONE target change per market per slot, and the keeper's preflight simulated on the `confirmed` bank, which
 * was often the very slot the market's previous commit landed in. These tests pin the keeper side of the fix:
 *  - a refused commit crank is re-simulated once on a LATER slot (minContextSlot = refused slot + 1, processed) and, if clean,
 *    goes out WITH its crank (no cooldown);
 *  - when the retry is refused too, the push still goes (without the crank), the market cools down and the clock keeper is woken;
 *  - each commit-carrying push is its own tx, and a LANDED revert at the crank index is attributed to that market's commit
 *    (cooldown), never to the push (no SOLO / quarantine strike); Custom(22) there is benign;
 *  - our own in-flight push of the same mark suppresses a second crank;
 *  - the clock keeper abandons a hung tick (timeout), raises/clears a stall alert, and can be woken early.
 * A fake devnet connection; nothing touches a network.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  V17_MAGIC,
  V17_EXPECTED_VERSION,
  V17_MARKET_GROUP_OFF,
  V17_MARKET_GROUP_LEN,
  V17_ASSET_ORACLE_WRAPPER_LEN,
  V17_ASSET_CONTROL_SEQUENCES_OFF,
} from "@percolatorct/sdk";
import {
  getQuarantinedMarkets,
  getSoloMarkets,
  pushAuthMarkBatch,
  reconcilePushOutcomes,
  resetPushLandingState,
  setPushSleepForTests,
  WRAPPER_PROGRAM_ID,
} from "./auth-mark-pusher.ts";
import {
  ClockKeeper,
  commitCrankStats,
  commitPortfolioFor,
  resetCommitCrankState,
  setClockKeeperWakeForTests,
  setCommitCrankConfig,
} from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";
import type { Alert } from "./alerting.ts";
import { simInstructions } from "./sim-tx-test-helper.ts";

const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };

function marketAccount(marketId: bigint, obs: bigint): Uint8Array {
  const profileOff = V17_MARKET_GROUP_OFF + V17_MARKET_GROUP_LEN;
  const idOff = profileOff + V17_ASSET_ORACLE_WRAPPER_LEN;
  const obsOff = profileOff + V17_ASSET_CONTROL_SEQUENCES_OFF;
  const buf = new Uint8Array(idOff + 8);
  const v = new DataView(buf.buffer);
  v.setBigUint64(0, V17_MAGIC, true);
  v.setUint16(8, V17_EXPECTED_VERSION, true);
  v.setBigUint64(idOff, marketId, true);
  v.setBigUint64(obsOff, obs, true);
  return buf;
}

type SimCfg = { commitment?: string; minContextSlot?: number } | undefined;
type SimAnswer = { err: unknown; slot: number } | "throw-min-slot";

/** simFor(pushes, cranks, cfg, n) -> the RPC answer. ix 0 = ComputeBudget, 1..n pushes, n+1.. cranks (the real RPC shape). */
function fakeConn(simFor: (pushes: string[], cranks: string[], cfg: SimCfg, n: number) => SimAnswer, statuses?: () => unknown[]) {
  const sims: Array<{ pushes: string[]; cranks: string[]; cfg: SimCfg }> = [];
  const sent: Buffer[] = [];
  return {
    sims,
    sent,
    conn: {
      async getMultipleAccountsInfo(keys: PublicKey[]) {
        return keys.map(() => ({ data: marketAccount(1n, 0n) }));
      },
      async simulateTransaction(tx: unknown, cfg?: SimCfg) {
        const ixs = simInstructions(tx).filter((i) => !i.programId.equals(ComputeBudgetProgram.programId));
        const pushes = ixs.filter((i) => i.data[0] === 63).map((i) => i.keys[1].pubkey.toBase58());
        const cranks = ixs.filter((i) => i.data[0] !== 63).map((i) => i.keys[1].pubkey.toBase58());
        sims.push({ pushes, cranks, cfg });
        const a = simFor(pushes, cranks, cfg, sims.length);
        if (a === "throw-min-slot") throw new Error("failed to simulate transaction: Minimum context slot has not been reached");
        return { context: { slot: a.slot }, value: { err: a.err, logs: [] } };
      },
      async sendRawTransaction(raw: Buffer | Uint8Array) {
        sent.push(Buffer.from(raw));
        return "sig" + sent.length;
      },
      async getSignatureStatuses() {
        return { value: statuses ? statuses() : [] };
      },
    },
  };
}

const pk = () => Keypair.generate().publicKey;
const cfgOf = (anchors: Map<string, PublicKey>): CommitCrankConfig => ({
  commitOnPush: true,
  clockKeeper: false,
  anchors,
  tickMs: 2000,
  catchupSlots: 60n,
  commitLagAlertSlots: 25n,
  clockLagAlertSlots: 150n,
  commitCooldownMs: 300_000,
  dryRun: false,
});
const wrapperIxs = (raw: Buffer) => Transaction.from(raw).instructions.filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID));
let priceStep = 0n;
/** A fresh price per call so the in-flight same-mark rule never hides a crank by accident. */
const input = (m: PublicKey, price?: bigint) => ({ marketAddress: m.toBase58(), assetIndex: 0, priceE6: price ?? 1_000_000n + ++priceStep });
const crank14 = (pushes: string[]) => ({ InstructionError: [pushes.length + 1, { Custom: 14 }] });
const quiet = () => {
  const w = console.warn;
  const e = console.error;
  console.warn = () => {};
  console.error = () => {};
  return () => {
    console.warn = w;
    console.error = e;
  };
};

describe("J12 r3: one target change per slot — same-slot retry of a refused commit crank", () => {
  let wakes: number[] = [];
  let restoreLog: () => void = () => {};
  beforeEach(() => {
    resetCommitCrankState();
    resetPushLandingState();
    wakes = [];
    setClockKeeperWakeForTests((ms) => wakes.push(ms));
    setPushSleepForTests(async () => {});
    restoreLog = quiet();
  });
  afterEach(() => {
    setPushSleepForTests(null);
    setClockKeeperWakeForTests(null);
    restoreLog();
  });

  it("refused at slot S on the confirmed bank, clean at S+1: the push goes out WITH its crank, no cooldown", async () => {
    const [m, a] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), a]])));
    const f = fakeConn((pushes, cranks, cfg) => {
      if (cranks.length === 0) return { err: null, slot: 500 };
      // the confirmed bank (no minContextSlot) is the slot where the previous commit landed
      if (!cfg?.minContextSlot) return { err: crank14(pushes), slot: 500 };
      return { err: null, slot: cfg.minContextSlot };
    });
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], 100n, BLOCKHASH, false);
    assert.equal(res.count, 1);
    assert.equal(f.sent.length, 1);
    const ixs = wrapperIxs(f.sent[0]);
    assert.equal(ixs.length, 2, "push + its commit crank (the crank was NOT dropped)");
    assert.notEqual(ixs[1].data[0], 63);
    const retry = f.sims[1];
    assert.equal(retry.cfg?.minContextSlot, 501, "retry asks for a bank past the refused slot");
    assert.equal(retry.cfg?.commitment, "processed");
    assert.ok(commitPortfolioFor(m.toBase58(), 0), "no cooldown");
    assert.equal(commitCrankStats().refused, 0);
    assert.equal(commitCrankStats().sameSlotRetryOk, 1);
    assert.deepEqual(wakes, [], "no clock-keeper fallback needed");
  });

  it("RPC bank not yet at S+1: waits and asks again (minContextSlot error is not a refusal)", async () => {
    const [m, a] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), a]])));
    let behind = 2;
    const f = fakeConn((pushes, cranks, cfg) => {
      if (!cfg?.minContextSlot) return { err: crank14(pushes), slot: 700 };
      if (behind-- > 0) return "throw-min-slot";
      return { err: null, slot: 701 };
    });
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], 100n, BLOCKHASH, false);
    assert.equal(f.sims.length, 4, "1 refused + 2 behind + 1 clean");
    assert.equal(wrapperIxs(f.sent[0]).length, 2, "sent with its crank");
    assert.ok(commitPortfolioFor(m.toBase58(), 0));
  });

  it("refused again on the later slot: the push still goes alone, the market cools down, the clock keeper is woken", async () => {
    const [m, a] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), a]])));
    const f = fakeConn((pushes, cranks, cfg) => (cranks.length > 0 ? { err: crank14(pushes), slot: (cfg?.minContextSlot ?? 900) } : { err: null, slot: 902 }));
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], 100n, BLOCKHASH, false);
    assert.equal(res.count, 1, "the push is never lost");
    const ixs = wrapperIxs(f.sent[0]);
    assert.equal(ixs.length, 1);
    assert.equal(ixs[0].data[0], 63);
    assert.equal(commitPortfolioFor(m.toBase58(), 0), null, "cooled down");
    assert.equal(commitCrankStats().refused, 1);
    assert.equal(commitCrankStats().sameSlotRetried, 1);
    assert.equal(commitCrankStats().sameSlotRetryOk, 0);
    assert.deepEqual(wakes, [800], "clock keeper woken to commit it ~1 slot after landing");
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()));
  });

  it("the retry happens once per chunk: a market refused twice is not re-simulated a third time on a later slot", async () => {
    const [m, a] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), a]])));
    const f = fakeConn((pushes, cranks, cfg) => (cranks.length > 0 ? { err: crank14(pushes), slot: cfg?.minContextSlot ?? 10 } : { err: null, slot: 12 }));
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], 100n, BLOCKHASH, false);
    assert.equal(f.sims.filter((x) => x.cfg?.minContextSlot).length, 1);
    assert.equal(f.sims.length, 3, "refused, retried, then the push alone");
  });

  it("another market's commit refusal never touches this market's tx (each commit push is its own tx)", async () => {
    const [good, bad] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[good.toBase58(), pk()], [bad.toBase58(), pk()]])));
    const f = fakeConn((pushes, cranks) => (cranks.includes(bad.toBase58()) ? { err: crank14(pushes), slot: 5 } : { err: null, slot: 5 }));
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(good), input(bad)], 100n, BLOCKHASH, false);
    for (const s of f.sims) assert.ok(s.pushes.length === 1, "never a shared preflight");
    const byPush = new Map(f.sent.map((raw) => [wrapperIxs(raw)[0].keys[1].pubkey.toBase58(), wrapperIxs(raw).length]));
    assert.equal(byPush.get(good.toBase58()), 2);
    assert.equal(byPush.get(bad.toBase58()), 1);
  });
});

describe("J12 r3: in-flight same mark, landed crank reverts", () => {
  let restoreLog: () => void = () => {};
  beforeEach(() => {
    resetCommitCrankState();
    resetPushLandingState();
    setPushSleepForTests(async () => {});
    restoreLog = quiet();
  });
  afterEach(() => {
    setPushSleepForTests(null);
    restoreLog();
  });

  it("a second push of the SAME mark while ours is in flight carries no crank; a new mark does", async () => {
    const [m, a] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), a]])));
    const keeper = Keypair.generate();
    const f = fakeConn(() => ({ err: null, slot: 1 }));
    await pushAuthMarkBatch(f.conn as never, keeper, [input(m, 2_000_000n)], 100n, BLOCKHASH, false);
    await pushAuthMarkBatch(f.conn as never, keeper, [input(m, 2_000_000n)], 101n, BLOCKHASH, false);
    await pushAuthMarkBatch(f.conn as never, keeper, [input(m, 2_000_100n)], 102n, BLOCKHASH, false);
    assert.deepEqual(f.sent.map((raw) => wrapperIxs(raw).length), [2, 1, 2]);
    assert.equal(commitCrankStats().inFlightSameMark, 1);
  });

  it("LANDED revert at the crank index (a program code, here 5): commit cooled down, push NOT struck (no SOLO); Custom(22) there is benign", async () => {
    const [m14, m22] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[m14.toBase58(), pk()], [m22.toBase58(), pk()]])));
    let statuses: unknown[] = [];
    const f = fakeConn(() => ({ err: null, slot: 1 }), () => statuses);
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m14), input(m22)], 100n, BLOCKHASH, false);
    assert.equal(f.sent.length, 2);
    const order = f.sent.map((raw) => wrapperIxs(raw)[0].keys[1].pubkey.toBase58());
    // ix 0 = ComputeBudget, 1 = push, 2 = crank
    statuses = order.map((mk) => ({ err: { InstructionError: [2, { Custom: mk === m14.toBase58() ? 5 : 22 }] } }));
    for (let i = 0; i < 3; i++) await reconcilePushOutcomes(f.conn as never, Date.now() + 5_000 + i);
    assert.equal(commitCrankStats().landedReverts, 1);
    assert.equal(commitCrankStats().landedNonProgress, 1);
    assert.equal(commitPortfolioFor(m14.toBase58(), 0), null, "a program code at the crank: commit cooled down");
    assert.ok(commitPortfolioFor(m22.toBase58(), 0), "22 at the crank: no cooldown");
    assert.deepEqual(getSoloMarkets(), [], "never a push strike");
  });

  it("a single LANDED Custom(14) at the crank is a same-slot race: no cooldown; a second one within 30 s cools the commit down", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => ({ err: null, slot: 1 }), () => [{ err: { InstructionError: [2, { Custom: 14 }] } }]);
    const keeper = Keypair.generate();
    await pushAuthMarkBatch(f.conn as never, keeper, [input(m)], 100n, BLOCKHASH, false);
    await reconcilePushOutcomes(f.conn as never, Date.now() + 5_000);
    assert.equal(commitCrankStats().landedSameSlot, 1);
    assert.ok(commitPortfolioFor(m.toBase58(), 0), "one race: the next push carries its crank");
    await pushAuthMarkBatch(f.conn as never, keeper, [input(m)], 101n, BLOCKHASH, false);
    await reconcilePushOutcomes(f.conn as never, Date.now() + 10_000);
    assert.equal(commitPortfolioFor(m.toBase58(), 0, Date.now() + 10_000), null, "a repeat within 30 s: cooled down");
  });

  it("a CHANGED mark pushed without its crank because of a cooldown wakes the clock keeper; a same-mark heartbeat does not", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const wakes: number[] = [];
    setClockKeeperWakeForTests((ms) => wakes.push(ms));
    try {
      // first cycle: refused twice (initial + later-slot retry) -> cooldown, push alone, one wake (commitDropped)
      const f = fakeConn((pushes, cranks, cfg) => (cranks.length > 0 ? { err: crank14(pushes), slot: cfg?.minContextSlot ?? 50 } : { err: null, slot: 50 }));
      const keeper = Keypair.generate();
      await pushAuthMarkBatch(f.conn as never, keeper, [input(m, 3_000_000n)], 100n, BLOCKHASH, false);
      assert.deepEqual(wakes, [800]);
      // second cycle inside the cooldown, new mark: no crank, and the clock keeper is woken again
      await pushAuthMarkBatch(f.conn as never, keeper, [input(m, 3_000_500n)], 101n, BLOCKHASH, false);
      assert.equal(wrapperIxs(f.sent.at(-1)!).length, 1);
      assert.deepEqual(wakes, [800, 800]);
    } finally {
      setClockKeeperWakeForTests(null);
    }
  });

  it("control: a LANDED revert at the PUSH index is still a push revert (not a commit note)", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => ({ err: null, slot: 1 }), () => [{ err: { InstructionError: [1, { Custom: 8 }] } }]);
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], 100n, BLOCKHASH, false);
    await reconcilePushOutcomes(f.conn as never, Date.now() + 5_000);
    assert.equal(commitCrankStats().landedReverts, 0);
    assert.ok(commitPortfolioFor(m.toBase58(), 0), "a push revert does not cool the commit down");
  });
});

describe("J12 r3: clock keeper supervision (round-2 finding 6)", () => {
  const cfg = (anchors = new Map<string, PublicKey>()): CommitCrankConfig => ({ ...cfgOf(anchors), clockKeeper: true, tickMs: 5 });

  it("a hung tick is abandoned after the tick timeout and the loop keeps going", async () => {
    const m = pk();
    const logs: string[] = [];
    let reads = 0;
    const k = new ClockKeeper(
      {
        conn: {
          getMultipleAccountsInfoAndContext: () => {
            reads++;
            return new Promise(() => {}); // never answers
          },
        } as never,
        keeper: Keypair.generate(),
        programId: WRAPPER_PROGRAM_ID,
        markets: () => [{ marketAddress: m.toBase58(), label: "M" }],
        sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
        log: (s) => logs.push(s),
        tickTimeoutMs: 20,
      },
      cfg(new Map([[m.toBase58(), pk()]])),
    );
    const run = k.run();
    await new Promise((r) => setTimeout(r, 150));
    k.stop();
    await run;
    const h = k.health() as { tickErrors: number; lastError: string | null };
    assert.ok(reads >= 2, `the loop went on after a hung tick (reads ${reads})`);
    assert.ok(h.tickErrors >= 1);
    assert.match(logs.join("\n"), /timed out/);
  });

  it("stall alert: raised when no tick started for the stall window, cleared when ticks resume (ops channel)", async () => {
    let t = 1_000_000;
    const reconciled: Array<{ scope: string; active: Alert[] }> = [];
    const k = new ClockKeeper(
      {
        conn: {} as never,
        keeper: Keypair.generate(),
        programId: WRAPPER_PROGRAM_ID,
        markets: () => [],
        sink: { reconcile: async (scope, active) => void reconciled.push({ scope, active }) },
        now: () => t,
        stallMs: 15_000,
      },
      cfg(),
    );
    assert.equal(await k.checkStall(), false, "never ticked: starting, not stalled");
    await k.tick();
    t += 14_000;
    assert.equal(await k.checkStall(), false);
    t += 2_000;
    assert.equal(await k.checkStall(), true);
    const last = reconciled.at(-1)!;
    assert.equal(last.scope, "clock-keeper-stall");
    assert.equal(last.active[0].kind, "clock-keeper-stalled");
    assert.equal(last.active[0].severity, "critical");
    await k.tick();
    assert.equal(await k.checkStall(), false);
    assert.deepEqual(reconciled.at(-1)!.active, [], "cleared");
  });

  it("wake: a push sent without its crank cuts the sleep short (next tick runs before the tick interval)", async () => {
    let ticks = 0;
    const k = new ClockKeeper(
      {
        conn: {} as never,
        keeper: Keypair.generate(),
        programId: WRAPPER_PROGRAM_ID,
        markets: () => {
          ticks++;
          return [];
        },
        sleep: () => new Promise(() => {}), // the interval sleep never ends on its own
      },
      { ...cfg(), tickMs: 60_000 },
    );
    const run = k.run();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ticks, 1);
    k.wake(0);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ticks, 2, "woken");
    k.stop();
    await run;
  });
});
