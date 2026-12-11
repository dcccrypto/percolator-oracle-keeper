/**
 * J12 r3 (live 10 Dec 20:11-20:41 UTC on 324c887): with devnet RPC rate-limited the push preflight often cannot run
 * ("preflight simulate could not run (sending unvalidated)", 24 log lines in 30 min). The pusher then stripped the commit crank,
 * so the pushed mark landed UNCOMMITTED (probe: GLITCH target != mark for 93 slots, SOL/USDC 59, Percolator 27).
 * Every commit-carrying push is its own tx (round 3), so a crank sent without preflight can only ever cost that one market's push
 * (the same as a landed revert after a clean preflight). A 1-push chunk keeps its crank; a multi-push chunk still never sends an
 * unvalidated crank. Fake devnet connection, no network.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { pushAuthMarkBatch, WRAPPER_PROGRAM_ID } from "./auth-mark-pusher.ts";
import { commitCrankStats, commitPortfolioFor, decodeCommitView, resetCommitCrankState, setCommitCrankConfig } from "./commit-crank.ts";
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

describe("J12 r3: a commit-carrying push whose preflight cannot run keeps its commit crank (own tx)", () => {
  beforeEach(() => resetCommitCrankState());

  it("preflight simulate THROWS: the push goes out WITH its commit crank, counted unvalidatedCommits", async () => {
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
    assert.equal(ixs.length, 2, "push + commit crank in the same tx");
    assert.equal(ixs[0].data[0], 63);
    assert.notEqual(ixs[1].data[0], 63);
    assert.equal(commitCrankStats().unvalidatedCommits, 1);
    assert.ok(commitPortfolioFor(m.toBase58(), 0), "nothing was refused: no cooldown");
  });

  it("preflight BlockhashNotFound: the push goes out WITH its commit crank", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => ({ err: "BlockhashNotFound" }));
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(m, TARGET + 7n)], 100n, BLOCKHASH, false);
    assert.equal(f.sent.length, 1);
    assert.equal(wrapperIxs(f.sent[0]).length, 2);
    assert.equal(commitCrankStats().unvalidatedCommits, 1);
  });

  it("two changed marks, preflight throws: each goes in its OWN tx with its crank (no shared-tx unvalidated crank)", async () => {
    const [a, b] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[a.toBase58(), pk()], [b.toBase58(), pk()]])));
    const f = fakeConn(() => "throw");
    const restore = quiet();
    try {
      await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(a, TARGET + 3n), inputAt(b, TARGET + 4n)], 100n, BLOCKHASH, false);
    } finally {
      restore();
    }
    assert.equal(f.sent.length, 2);
    for (const raw of f.sent) {
      const ixs = wrapperIxs(raw);
      assert.equal(ixs.length, 2, "push + its own crank");
      assert.ok(ixs[0].keys[1].pubkey.equals(ixs[1].keys[1].pubkey), "the crank is for the same market as the push");
    }
  });

  it("same mark as committed, preflight throws: still no crank (nothing to commit)", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => "throw");
    const restore = quiet();
    try {
      await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(m, TARGET)], 100n, BLOCKHASH, false);
    } finally {
      restore();
    }
    assert.equal(wrapperIxs(f.sent[0]).length, 1);
    assert.equal(commitCrankStats().unvalidatedCommits, 0);
  });

  it("control: a validated preflight keeps the crank and does not count it as unvalidated", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = fakeConn(() => ({ err: null }));
    await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [inputAt(m, TARGET + 7n)], 100n, BLOCKHASH, false);
    assert.equal(wrapperIxs(f.sent[0]).length, 2);
    assert.equal(commitCrankStats().unvalidatedCommits, 0);
  });
});
