/**
 * J12 council r1 (6811fec): pushAuthMarkBatch never lets a commit crank cost a push. Fake devnet connection, no network.
 *  1. same-mark push carries no commit crank (committed target == pushed per-lot mark); a different mark carries one
 *  2. preflight throws / BlockhashNotFound -> pushes go out; a 1-push tx keeps its commit crank (r3, push-commit-unvalidated-r3.test.ts)
 *  3. single-push fallback: a COMMIT-crank refusal (Custom 5) is not a strike, the push goes out crank-less, market cooled down
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { getQuarantinedMarkets, pushAuthMarkBatch, WRAPPER_PROGRAM_ID } from "./auth-mark-pusher.ts";
import { commitPortfolioFor, decodeCommitView, resetCommitCrankState, setCommitCrankConfig } from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";
import { simInstructions } from "./sim-tx-test-helper.ts";

const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
const here = dirname(fileURLToPath(import.meta.url));
const solBytes = (): Uint8Array =>
  new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "markets-4059-4107", "sol-4107.b64"), "utf8").trim(), "base64"));
const TARGET = decodeCommitView(solBytes())!.target;

type SimResult = { err: unknown; logs?: string[] } | "throw";
function fakeConn(simFor?: (pushes: string[], cranks: string[], n: number) => SimResult) {
  const sims: Array<{ pushes: string[]; cranks: string[] }> = [];
  const sent: Buffer[] = [];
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
        const r = simFor ? simFor(pushes, cranks, sims.length) : { err: null };
        if (r === "throw") throw new Error("rpc down");
        return { value: r };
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

describe("J12 r1: pusher commit crank never costs a push", () => {
  beforeEach(() => resetCommitCrankState());

  it("fixture sanity: the market's committed target is a nonzero u64 the pusher can read", () => {
    assert.ok(TARGET > 0n);
  });

  it("a push whose mark equals the committed target carries NO commit crank; a different mark carries one", async () => {
    const [same, diff] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[same.toBase58(), pk()], [diff.toBase58(), pk()]])));
    const f1 = fakeConn();
    const r1 = await pushAuthMarkBatch(f1.conn as never, Keypair.generate(), [inputAt(same, TARGET)], 100n, BLOCKHASH, false);
    assert.equal(r1.count, 1);
    const i1 = wrapperIxs(f1.sent[0]);
    assert.equal(i1.length, 1, "push only, no crank");
    assert.equal(i1[0].data[0], 63);
    assert.equal(f1.sims[0].cranks.length, 0);

    const f2 = fakeConn();
    const r2 = await pushAuthMarkBatch(f2.conn as never, Keypair.generate(), [inputAt(diff, TARGET + 1_000n)], 100n, BLOCKHASH, false);
    assert.equal(r2.count, 1);
    const i2 = wrapperIxs(f2.sent[0]);
    assert.equal(i2.length, 2, "push + commit crank");
    assert.notEqual(i2[1].data[0], 63);
  });

  it("mixed batch: only the market whose mark moved gets a crank", async () => {
    const [same, diff] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[same.toBase58(), pk()], [diff.toBase58(), pk()]])));
    const f = fakeConn();
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(same, TARGET), inputAt(diff, TARGET + 5n)], 100n, BLOCKHASH, false);
    // Round 3: the commit-carrying push goes in its own tx; the same-mark push batches alone, with no crank.
    assert.deepEqual(f.sims.flatMap((x) => x.cranks), [diff.toBase58()]);
    assert.equal(f.sent.length, 2);
    const shapes = f.sent.map((raw) => wrapperIxs(raw).map((i) => (i.data[0] === 63 ? "push" : "crank")).join("+"));
    assert.deepEqual(shapes.sort(), ["push", "push+crank"]);
  });

  it("preflight simulate THROWS: the push goes out, in its own tx with its commit crank (r3)", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => "throw");
    const restore = quiet();
    let res;
    try {
      res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(m, TARGET + 7n)], 100n, BLOCKHASH, false);
    } finally {
      restore();
    }
    assert.equal(res.count, 1);
    assert.equal(f.sent.length, 1);
    const ixs = wrapperIxs(f.sent[0]);
    assert.equal(ixs.length, 2);
    assert.equal(ixs[0].data[0], 63);
    assert.ok(commitPortfolioFor(m.toBase58(), 0), "no cooldown either: nothing was refused");
  });

  it("preflight BlockhashNotFound: the push goes out, in its own tx with its commit crank (r3)", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => ({ err: "BlockhashNotFound" }));
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(m, TARGET + 7n)], 100n, BLOCKHASH, false);
    assert.equal(res.count, 1);
    assert.equal(f.sent.length, 1);
    const ixs = wrapperIxs(f.sent[0]);
    assert.equal(ixs.length, 2);
    assert.equal(ixs[0].data[0], 63);
  });

  it("control: a validated preflight (err null) keeps the crank on the same input", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => ({ err: null }));
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(m, TARGET + 7n)], 100n, BLOCKHASH, false);
    assert.equal(wrapperIxs(f.sent[0]).length, 2);
  });

  it("single-push fallback: a Custom(5) at the COMMIT crank index sends the push without the crank, no strike, market cooled down", async () => {
    const [good, bad] = [pk(), pk()];
    const anchors = new Map([[good.toBase58(), pk()], [bad.toBase58(), pk()]]);
    setCommitCrankConfig(cfgOf(anchors));
    // 2-push chunk: an error that names no push or crank index (forces one-at-a-time).
    // single [bad] with its crank: Custom(5) at ix 2 (CB 0, push 1, crank 2).
    const sim = (pushes: string[], cranks: string[]): SimResult => {
      if (pushes.length === 2) return { err: "AccountNotFound" };
      if (pushes.length === 1 && cranks.includes(bad.toBase58())) return { err: { InstructionError: [2, { Custom: 5 }] }, logs: ["Program log: refused"] };
      return { err: null };
    };
    const f = fakeConn(sim);
    const restore = quiet();
    let res;
    try {
      res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(good, TARGET + 3n), inputAt(bad, TARGET + 4n)], 100n, BLOCKHASH, false);
    } finally {
      restore();
    }
    assert.equal(res.count, 2, "both pushes land");
    assert.deepEqual(res.skippedMarkets, []);
    assert.equal(f.sent.length, 2, "one tx per single");
    for (const raw of f.sent) {
      const ixs = wrapperIxs(raw);
      const isBad = ixs[0].keys[1].pubkey.equals(new PublicKey(bad));
      if (isBad) assert.equal(ixs.length, 1, "the bad market's push is sent without its crank");
      else assert.equal(ixs.length, 2, "the good market keeps its crank");
    }
    assert.ok(!getQuarantinedMarkets().includes(bad.toBase58()));
    assert.equal(commitPortfolioFor(bad.toBase58(), 0), null, "cooled down");
    assert.ok(commitPortfolioFor(good.toBase58(), 0));
  });

  it("single-push fallback: the refusal is not a strike even over repeated cycles", async () => {
    const [good, bad] = [pk(), pk()];
    const anchors = new Map([[good.toBase58(), pk()], [bad.toBase58(), pk()]]);
    const sim = (pushes: string[], cranks: string[]): SimResult => {
      if (pushes.length === 2) return { err: "AccountNotFound" };
      if (cranks.includes(bad.toBase58())) return { err: { InstructionError: [2, { Custom: 5 }] } };
      return { err: null };
    };
    const restore = quiet();
    try {
      for (let c = 0; c < 4; c++) {
        resetCommitCrankState();
        setCommitCrankConfig(cfgOf(anchors));
        const f = fakeConn(sim);
        const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(good, TARGET + 3n), inputAt(bad, TARGET + 4n)], 100n + BigInt(c), BLOCKHASH, false);
        assert.equal(res.count, 2);
      }
    } finally {
      restore();
    }
    assert.ok(!getQuarantinedMarkets().includes(bad.toBase58()));
  });
});
