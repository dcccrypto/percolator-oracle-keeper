/**
 * J12 (858f582): pushAuthMarkBatch with commit-on-push. A fake devnet connection; nothing touches a network.
 *
 * Negative controls (described, not left failing):
 *  - "flag off": if the crank were appended regardless of the flag, the sent tx would contain a wrapper ix beyond the pushes
 *    and the bytes would differ from the no-config run.
 *  - "market without an anchor gets no crank": if cranks were built for every pushed market the count would be 2, not 1.
 *  - "crank-index error": if a refused crank were treated like a push failure the market would be skipped / struck; the test
 *    asserts it is pushed and, over repeated cycles, never quarantined. The push-index test is the mirror (market IS skipped
 *    and struck), so the two cannot both pass if the index split n/n+1 were wrong.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  V17_MAGIC,
  V17_EXPECTED_VERSION,
  V17_MARKET_GROUP_OFF,
  V17_MARKET_GROUP_LEN,
  V17_MARKET_ASSET_SLOT_LEN,
  V17_ASSET_ORACLE_WRAPPER_LEN,
  V17_ASSET_CONTROL_SEQUENCES_OFF,
} from "@percolatorct/sdk";
import { getQuarantinedMarkets, pushAuthMarkBatch, WRAPPER_PROGRAM_ID } from "./auth-mark-pusher.ts";
import { buildCommitCrankIx, commitPortfolioFor, resetCommitCrankState, setCommitCrankConfig } from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";
import { simInstructions } from "./sim-tx-test-helper.ts";
import { ComputeBudgetProgram } from "@solana/web3.js";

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

/**
 * simErrFor(pushCount, cranks[]) -> error or null. ix 0 = ComputeBudget, 1..n pushes, n+1.. cranks (the real RPC shape).
 */
function fakeConn(simErrFor?: (pushes: string[], cranks: string[], sim: number) => unknown) {
  const sims: Array<{ pushes: string[]; cranks: string[] }> = [];
  const sent: Buffer[] = [];
  return {
    sims,
    sent,
    conn: {
      async getMultipleAccountsInfo(keys: PublicKey[]) {
        return keys.map(() => ({ data: marketAccount(1n, 0n) }));
      },
      async simulateTransaction(tx: unknown) {
        const ixs = simInstructions(tx).filter((i) => !i.programId.equals(ComputeBudgetProgram.programId));
        // pushes are PushAuthMark (tag 63), cranks are anything else on the wrapper
        const pushes = ixs.filter((i) => i.data[0] === 63).map((i) => i.keys[1].pubkey.toBase58());
        const cranks = ixs.filter((i) => i.data[0] !== 63).map((i) => i.keys[1].pubkey.toBase58());
        sims.push({ pushes, cranks });
        return { value: { err: simErrFor ? simErrFor(pushes, cranks, sims.length) : null } };
      },
      async sendRawTransaction(raw: Buffer | Uint8Array) {
        sent.push(Buffer.from(raw));
        return "sig" + sent.length;
      },
    },
  };
}

const pk = () => Keypair.generate().publicKey;
const cfgOf = (anchors: Map<string, PublicKey>, over: Partial<CommitCrankConfig> = {}): CommitCrankConfig => ({
  commitOnPush: true,
  clockKeeper: false,
  anchors,
  tickMs: 2000,
  catchupSlots: 60n,
  commitLagAlertSlots: 25n,
  clockLagAlertSlots: 150n,
  commitCooldownMs: 300_000,
  dryRun: false,
  ...over,
});
const wrapperIxs = (raw: Buffer) => Transaction.from(raw).instructions.filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID));
const input = (m: PublicKey) => ({ marketAddress: m.toBase58(), assetIndex: 0, priceE6: 1_000_000n });

describe("pushAuthMarkBatch with commit-on-push", () => {
  beforeEach(() => resetCommitCrankState());

  it("round 3: each anchored market's push goes in its OWN tx [push, its crank]; unanchored markets batch with no crank", async () => {
    const [m1, m2, m3] = [pk(), pk(), pk()];
    const [a1, a3] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[m1.toBase58(), a1], [m3.toBase58(), a3]])));
    const keeper = Keypair.generate();
    const { conn, sent } = fakeConn();
    const res = await pushAuthMarkBatch(conn as never, keeper, [m1, m2, m3].map(input), 100n, BLOCKHASH, false);
    assert.equal(res.count, 3);
    assert.equal(sent.length, 3, "m2 (no anchor) batched, m1 and m3 each alone");
    const byPush = new Map(sent.map((raw) => [wrapperIxs(raw)[0].keys[1].pubkey.toBase58(), raw]));
    assert.equal(wrapperIxs(byPush.get(m2.toBase58())!).length, 1, "unanchored: push only");
    for (const [m, a] of [[m1, a1], [m3, a3]] as const) {
      const raw = byPush.get(m.toBase58())!;
      const ixs = wrapperIxs(raw);
      assert.equal(ixs.length, 2, "push + its own crank, nothing else");
      assert.equal(ixs[0].data[0], 63, "push first");
      const want = buildCommitCrankIx(keeper.publicKey, m, a);
      assert.equal(Buffer.from(ixs[1].data).toString("hex"), Buffer.from(want.data).toString("hex"));
      assert.deepEqual(ixs[1].keys.map((k) => k.pubkey.toBase58()), want.keys.map((k) => k.pubkey.toBase58()));
      const tx = Transaction.from(raw);
      assert.ok(tx.instructions[0].programId.equals(ComputeBudgetProgram.programId));
      assert.equal(tx.instructions[0].data.readUInt32LE(1), 200_000 + 60_000, "CU: one push + one crank");
    }
  });

  it("asset index != 0 gets no crank; asset 0 gets exactly one", async () => {
    const m = pk();
    const a = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), a]])));
    assert.equal(commitPortfolioFor(m.toBase58(), 1), null);
    const { conn, sent } = fakeConn();
    await pushAuthMarkBatch(conn as never, Keypair.generate(), [input(m)], 100n, BLOCKHASH, false);
    assert.equal(wrapperIxs(sent[0]).length, 2, "1 push + 1 crank");
  });

  it("flag off -> identical layout to no config (CU limit, ixs, accounts, data), and no crank ix", async () => {
    const [m1, m2] = [pk(), pk()];
    const keeper = Keypair.generate();
    const anchors = new Map([[m1.toBase58(), pk()], [m2.toBase58(), pk()]]);
    const run = async (cfg: CommitCrankConfig | null) => {
      resetCommitCrankState();
      setCommitCrankConfig(cfg);
      const f = fakeConn();
      await pushAuthMarkBatch(f.conn as never, keeper, [m1, m2].map(input), 100n, BLOCKHASH, false);
      assert.equal(f.sent.length, 1);
      return f.sent[0];
    };
    const none = await run(null);
    const off = await run(cfgOf(anchors, { commitOnPush: false }));
    // The observation_sequence (last 8 bytes of each push) advances per call in module state, so compare the layout with it stripped.
    const shape = (raw: Buffer) =>
      Transaction.from(raw).instructions.map((i) => [
        i.programId.toBase58(),
        i.keys.map((k) => `${k.pubkey.toBase58()}/${k.isSigner}/${k.isWritable}`).join(","),
        Buffer.from(i.programId.equals(WRAPPER_PROGRAM_ID) && i.data[0] === 63 ? i.data.subarray(0, i.data.length - 8) : i.data).toString("hex"),
      ]);
    assert.deepEqual(shape(off), shape(none), "flag off is identical to no config");
    assert.equal(wrapperIxs(none).length, 2);
    assert.ok(wrapperIxs(none).every((i) => i.data[0] === 63));
    assert.equal(Transaction.from(none).instructions[0].data.readUInt32LE(1), 400_000, "CU limit unchanged: 200k per push");
    // control: the flag ON run differs
    // control: the flag ON run differs (round 3: two txs, each [push, crank])
    resetCommitCrankState();
    setCommitCrankConfig(cfgOf(anchors));
    const fOn = fakeConn();
    await pushAuthMarkBatch(fOn.conn as never, keeper, [m1, m2].map(input), 100n, BLOCKHASH, false);
    assert.equal(fOn.sent.length, 2);
    assert.notDeepEqual(shape(fOn.sent[0]), shape(none));
    assert.deepEqual(fOn.sent.map((raw) => wrapperIxs(raw).length), [2, 2]);
  });

  it("preflight error at a CRANK index: push still goes out without that crank, market cooled down, no quarantine strike", async () => {
    const [good, bad] = [pk(), pk()];
    const [ag, ab] = [pk(), pk()];
    const anchors = new Map([[good.toBase58(), ag], [bad.toBase58(), ab]]);
    // preflight: crank of `bad` fails with Custom(5). ix 0 CB, 1..2 pushes, 3 = crank(good), 4 = crank(bad)
    const refuse = (pushes: string[], cranks: string[]) => {
      const k = cranks.indexOf(bad.toBase58());
      return k >= 0 ? { InstructionError: [pushes.length + 1 + k, { Custom: 5 }] } : null;
    };
    for (let cycle = 0; cycle < 4; cycle++) {
      resetCommitCrankState(); // clears cooldown so every cycle re-hits the refusal
      setCommitCrankConfig(cfgOf(anchors));
      const f = fakeConn(refuse);
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [good, bad].map(input), 100n + BigInt(cycle), BLOCKHASH, false);
      assert.equal(res.count, 2, "both pushes land");
      assert.deepEqual(new Set(res.pushedMarkets), new Set([good.toBase58(), bad.toBase58()]));
      assert.deepEqual(res.skippedMarkets, []);
      assert.equal(f.sent.length, 2, "round 3: one tx per commit-carrying market");
      const byPush = new Map(f.sent.map((raw) => [wrapperIxs(raw)[0].keys[1].pubkey.toBase58(), wrapperIxs(raw)]));
      const gi = byPush.get(good.toBase58())!;
      assert.equal(gi.length, 2, "good: push + its crank");
      assert.ok(gi[1].keys.some((k) => k.pubkey.equals(ag)));
      const bi = byPush.get(bad.toBase58())!;
      assert.equal(bi.length, 1, "bad: push only, its crank dropped");
      assert.equal(bi[0].data[0], 63);
      assert.equal(commitPortfolioFor(bad.toBase58(), 0), null, "cooled down");
      assert.ok(commitPortfolioFor(good.toBase58(), 0), "the healthy market is not cooled down");
      assert.ok(!getQuarantinedMarkets().includes(bad.toBase58()), "a refused crank is not a push strike");
    }
  });

  it("J12: Custom(22) non-progress at a CRANK index: push goes out without that crank THIS tx, NO cooldown (next cycle cranks again)", async () => {
    const [good, cur] = [pk(), pk()];
    const [ag, ac] = [pk(), pk()];
    const anchors = new Map([[good.toBase58(), ag], [cur.toBase58(), ac]]);
    const nonProgress = (pushes: string[], cranks: string[]) => {
      const k = cranks.indexOf(cur.toBase58());
      return k >= 0 ? { InstructionError: [pushes.length + 1 + k, { Custom: 22 }] } : null;
    };
    resetCommitCrankState();
    setCommitCrankConfig(cfgOf(anchors));
    const f = fakeConn(nonProgress);
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [good, cur].map(input), 300n, BLOCKHASH, false);
    assert.equal(res.count, 2, "both pushes land");
    const byPush = new Map(f.sent.map((raw) => [wrapperIxs(raw)[0].keys[1].pubkey.toBase58(), wrapperIxs(raw)]));
    assert.equal(byPush.get(good.toBase58())!.length, 2, "good: push + its crank");
    assert.equal(byPush.get(cur.toBase58())!.length, 1, "the already-current market's crank dropped this tx");
    // NEGATIVE CONTROL vs the Custom(5) case above: 22 is benign, so the market is NOT cooled down
    assert.ok(commitPortfolioFor(cur.toBase58(), 0), "no cooldown after a non-progress answer");
    assert.ok(!getQuarantinedMarkets().includes(cur.toBase58()));
  });

  it("preflight error at a PUSH index: old behaviour (market skipped, struck), no cooldown", async () => {
    const [good, bad] = [pk(), pk()];
    const anchors = new Map([[good.toBase58(), pk()], [bad.toBase58(), pk()]]);
    setCommitCrankConfig(cfgOf(anchors));
    const refuse = (pushes: string[]) => {
      const k = pushes.indexOf(bad.toBase58());
      return k >= 0 ? { InstructionError: [k + 1, { Custom: 8 }] } : null;
    };
    const keeper = Keypair.generate();
    let last;
    for (let i = 0; i < 3; i++) {
      const f = fakeConn(refuse);
      last = await pushAuthMarkBatch(f.conn as never, keeper, [good, bad].map(input), 100n, BLOCKHASH, false);
      assert.deepEqual(last.pushedMarkets, [good.toBase58()]);
      assert.deepEqual(last.skippedMarkets, [bad.toBase58()]);
      assert.equal(wrapperIxs(f.sent[0]).filter((x) => x.data[0] === 63).length, 1);
    }
    assert.ok(getQuarantinedMarkets().includes(bad.toBase58()), "3 push-index reverts quarantine as before");
    assert.ok(commitPortfolioFor(bad.toBase58(), 0), "a push failure does not cool the commit crank down");
  });
});
