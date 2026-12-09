/**
 * J12 round 3 mutant kills.
 *  M5: send() must call noteCommitCrankOk for each crank it sends (the per-market refusal ladder resets after a clean commit).
 *  M8: the single-push fallback sends through withoutUnvalidatedCommits (see the reachability note on that test).
 *  M2-off: KEEPER_J12_ALERTS_EXTERNAL is a value test, not a presence test.
 */
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { getQuarantinedMarkets, pushAuthMarkBatch, setPushSleepForTests, WRAPPER_PROGRAM_ID } from "./auth-mark-pusher.ts";
import { commitPortfolioFor, decodeCommitView, resetCommitCrankState, setClockKeeperWakeForTests, setCommitCrankConfig } from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";
import { simInstructions } from "./sim-tx-test-helper.ts";
import { AlertSink, DEFAULT_THRESHOLDS, OPS_ONLY_ALERT_KINDS } from "./alerting.ts";
import type { Alert } from "./alerting.ts";

const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
const here = dirname(fileURLToPath(import.meta.url));
const solBytes = (): Uint8Array =>
  new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "markets-4059-4107", "sol-4107.b64"), "utf8").trim(), "base64"));
const TARGET = decodeCommitView(solBytes())!.target;

type SimResult = { err: unknown; logs?: string[] } | "throw";
function fakeConn(simFor: (pushes: string[], cranks: string[], n: number) => SimResult) {
  const sims: Array<{ pushes: string[]; cranks: string[] }> = [];
  const sent: Buffer[] = [];
  let slot = 1000;
  return {
    sims,
    sent,
    conn: {
      async getMultipleAccountsInfo(keys: PublicKey[]) {
        return keys.map(() => ({ data: solBytes() }));
      },
      async simulateTransaction(tx: unknown) {
        const ixs = simInstructions(tx).filter((i) => !i.programId.equals(ComputeBudgetProgram.programId));
        const pushes = ixs.filter((i) => i.data[0] === 63).map((i) => i.keys[1].pubkey.toBase58());
        const cranks = ixs.filter((i) => i.data[0] !== 63).map((i) => i.keys[1].pubkey.toBase58());
        sims.push({ pushes, cranks });
        const r = simFor(pushes, cranks, sims.length);
        if (r === "throw") throw new Error("rpc down");
        return { context: { slot: slot++ }, value: { err: r.err, logs: r.logs ?? [] } };
      },
      async sendRawTransaction(raw: Buffer | Uint8Array) {
        sent.push(Buffer.from(raw));
        return "sig" + sent.length;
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
const inputAt = (m: PublicKey, priceE6: bigint) => ({ marketAddress: m.toBase58(), assetIndex: 0, priceE6 });
const quiet = (): (() => void) => {
  const w = console.warn, e = console.error;
  console.warn = () => {};
  console.error = () => {};
  return () => {
    console.warn = w;
    console.error = e;
  };
};

describe("J12 r3 M5: a clean commit crank resets the refusal ladder (pusher level)", () => {
  beforeEach(() => {
    resetCommitCrankState();
    setPushSleepForTests(async () => {});
    setClockKeeperWakeForTests(() => {});
  });
  afterEach(() => {
    mock.restoreAll();
    setPushSleepForTests(null);
    setClockKeeperWakeForTests(null);
    resetCommitCrankState();
  });

  it("refuse, refuse, clean, refuse -> the new cooldown is 15 s, not 60 s", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    let refuse = true;
    // Crank is at ix 2 (CB 0, push 1, crank 2) in a single-market tx.
    const f = fakeConn((_p, cranks) => (refuse && cranks.length > 0 ? { err: { InstructionError: [2, { Custom: 5 }] } } : { err: null }));
    let now = 10_000_000;
    mock.method(Date, "now", () => now);
    const restore = quiet();
    let seq = 0n;
    const cycle = async () => pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(m, TARGET + 1_000n + ++seq)], 100n + seq, BLOCKHASH, false);
    try {
      await cycle(); // strike 1: 15 s
      assert.equal(commitPortfolioFor(m.toBase58(), 0, now + 14_000), null);
      now += 20_000;
      await cycle(); // strike 2: 30 s
      assert.equal(commitPortfolioFor(m.toBase58(), 0, now + 29_000), null);
      assert.ok(commitPortfolioFor(m.toBase58(), 0, now + 31_000), "second cooldown is 30 s");
      now += 40_000; // past the 30 s cooldown
      refuse = false;
      const before = f.sent.length;
      await cycle(); // clean: crank sent
      const lastIxs = wrapperIxs(f.sent[f.sent.length - 1]);
      assert.equal(f.sent.length, before + 1);
      assert.equal(lastIxs.length, 2, "the clean cycle carried the commit crank");
      now += 1_000;
      refuse = true;
      await cycle(); // ladder was reset: strike 1 again
    } finally {
      restore();
    }
    assert.equal(commitPortfolioFor(m.toBase58(), 0, now + 14_000), null, "cooled down at 14 s");
    assert.ok(commitPortfolioFor(m.toBase58(), 0, now + 16_000), "cooldown is 15 s after a clean commit, not 60 s");
  });
});

describe("J12 r3 M8: single-push fallback never sends an unvalidated commit crank", () => {
  beforeEach(() => {
    resetCommitCrankState();
    setPushSleepForTests(async () => {});
    setClockKeeperWakeForTests(() => {});
  });
  afterEach(() => {
    setPushSleepForTests(null);
    setClockKeeperWakeForTests(null);
    resetCommitCrankState();
  });

  // Reachability: every commit-carrying push is its own 1-item chunk (ownTx), and the fallback needs pending.length > 1, so
  // in this build the fallback only ever sees crank-less items; `withoutUnvalidatedCommits([single])` there is an identity.
  // The tests below pin the reachable behaviour around it: a multi-item crank-less chunk reaching the fallback with a
  // THROWING preflight, and a 1-item commit chunk with an unattributable error (strike, nothing sent).
  it("2-push chunk (same marks, no cranks) with an unattributable error reaches the fallback; sends carry no crank", async () => {
    const [a, b] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[a.toBase58(), pk()], [b.toBase58(), pk()]])));
    const f = fakeConn((pushes, _c, n) => (pushes.length === 2 ? { err: "AccountNotFound" } : n > 99 ? "throw" : { err: null }));
    const restore = quiet();
    let res;
    try {
      res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(a, TARGET), inputAt(b, TARGET)], 100n, BLOCKHASH, false);
    } finally {
      restore();
    }
    assert.equal(res.count, 2);
    assert.equal(f.sent.length, 2);
    for (const raw of f.sent) assert.equal(wrapperIxs(raw).length, 1, "push only");
  });

  it("1-item commit chunk, error at no push/crank index: struck, nothing sent, no crank ever sent", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => ({ err: { InstructionError: [99, { Custom: 1 }] } }));
    const restore = quiet();
    let res;
    try {
      res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(m, TARGET + 9n)], 100n, BLOCKHASH, false);
    } finally {
      restore();
    }
    assert.equal(res.count, 0);
    assert.equal(f.sent.length, 0);
    void getQuarantinedMarkets;
  });
});

const mk = (kind: Alert["kind"]): Alert => ({ kind, severity: "critical", subject: "J12A", message: `${kind} test` });
function sinkWith() {
  const posts: { url: string; body: string }[] = [];
  const sink = new AlertSink({
    thresholds: DEFAULT_THRESHOLDS,
    webhookUrl: "https://hooks.example.com/x",
    telegram: { botToken: "123456789:AAH-secret_TOKEN_value", chatId: "-100123" },
    post: async (url, body) => void posts.push({ url, body }),
    now: () => 1_000_000,
    log: () => {},
    logError: () => {},
  });
  return { sink, posts };
}

describe("J12 r3 M2-off: KEEPER_J12_ALERTS_EXTERNAL is a value test", () => {
  afterEach(() => {
    delete process.env.KEEPER_J12_ALERTS_EXTERNAL;
  });
  for (const v of ["off", "0", "false", "", "no", "OFF"]) {
    for (const kind of OPS_ONLY_ALERT_KINDS) {
      it(`KEEPER_J12_ALERTS_EXTERNAL=${JSON.stringify(v)}: ${kind} is not posted`, async () => {
        process.env.KEEPER_J12_ALERTS_EXTERNAL = v;
        const { sink, posts } = sinkWith();
        await sink.reconcile("j12", [mk(kind)]);
        await sink.flush();
        assert.equal(posts.length, 0);
      });
    }
  }
  it("control: =on posts every J12 kind to webhook + Telegram", async () => {
    process.env.KEEPER_J12_ALERTS_EXTERNAL = "on";
    for (const kind of OPS_ONLY_ALERT_KINDS) {
      const { sink, posts } = sinkWith();
      await sink.reconcile("j12", [mk(kind)]);
      await sink.flush();
      assert.equal(posts.length, 2, kind);
    }
  });
});
