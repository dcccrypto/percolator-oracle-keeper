/**
 * PushAuthMark late-duplicate Custom(19) (landed reverts, 2026-10-04).
 *
 * Live evidence (1000 txs touching Percolator 9EPm8nB8, deployment 7b8998ac): 46
 * landed `InstructionError [1, Custom(19)]`, every one landing 1-13 slots AFTER
 * a higher-nonce tx for the same markets, none sharing a nonce with another tx,
 * all aged 12-22 slots at landing vs 4-5 for a normal push. They are delayed
 * copies (RPC `maxRetries` rebroadcast) of a cycle whose successor was already
 * in flight. The wrapper rule is `proposed <= current -> EngineStale`.
 *
 * The fake models exactly that transport: a tx whose first delivery is dropped
 * is rebroadcast by the node iff the keeper asked for `maxRetries > 0`, and the
 * rebroadcast lands after everything sent since.
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/push-late-duplicate.test.ts
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import {
  V17_MAGIC,
  V17_EXPECTED_VERSION,
  V17_MARKET_GROUP_OFF,
  V17_MARKET_GROUP_LEN,
  V17_ASSET_ORACLE_WRAPPER_LEN,
  V17_ASSET_CONTROL_SEQUENCES_OFF,
} from "@percolatorct/sdk";
import {
  pushAuthMarkBatch,
  reconcilePushOutcomes,
  resetPushLandingState,
  pushLandingStats,
  PUSH_SEND_OPTIONS,
  getSoloMarkets,
} from "./auth-mark-pusher.ts";
import { pushLatencyHealthFields } from "./push-latency.ts";

const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
const PRICE = 1_000_000n;
const ENGINE_STALE = 19;

type Push = { market: string; seq: bigint };
type IxLike = { keys: Array<{ pubkey: { toBase58(): string } }>; data: Uint8Array };
type SendOpts = { skipPreflight?: boolean; maxRetries?: number };

function marketAccount(oracleObservation: bigint): Uint8Array {
  const profileOff = V17_MARKET_GROUP_OFF + V17_MARKET_GROUP_LEN;
  const marketIdOff = profileOff + V17_ASSET_ORACLE_WRAPPER_LEN;
  const buf = new Uint8Array(marketIdOff + 8);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, V17_MAGIC, true);
  view.setUint16(8, V17_EXPECTED_VERSION, true);
  view.setBigUint64(marketIdOff, 1n, true);
  view.setBigUint64(profileOff + V17_ASSET_CONTROL_SEQUENCES_OFF, oracleObservation, true);
  return buf;
}

function decodePushes(ixs: IxLike[]): Push[] {
  return ixs.slice(1).map((ix) => ({
    market: ix.keys[1].pubkey.toBase58(),
    seq: new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getBigUint64(27, true),
  }));
}

/** Wrapper nonce rule + a node that rebroadcasts dropped txs only when asked to. */
function chain(marketsList: string[]) {
  const ledger = new Map(marketsList.map((m) => [m, 100n]));
  let lastSim: Push[] = [];
  const sent: Array<{ pushes: Push[]; opts: SendOpts; sig: string }> = [];

  const execute = (pushes: Push[], commit: boolean) => {
    const next = new Map(ledger);
    for (let i = 0; i < pushes.length; i++) {
      if (pushes[i].seq <= (next.get(pushes[i].market) ?? 0n)) return { InstructionError: [i + 1, { Custom: ENGINE_STALE }] };
      next.set(pushes[i].market, pushes[i].seq);
    }
    if (commit) for (const [k, v] of next) ledger.set(k, v);
    return null;
  };

  const conn = {
    async getMultipleAccountsInfo(pks: Array<{ toBase58(): string }>) {
      return pks.map((pk) => ({ data: marketAccount(ledger.get(pk.toBase58()) ?? 0n) }));
    },
    async simulateTransaction(tx: { instructions: IxLike[] }) {
      lastSim = decodePushes(tx.instructions);
      return { value: { err: execute(lastSim, false) } };
    },
    async sendRawTransaction(_raw: Uint8Array, opts: SendOpts) {
      const sig = `sig${sent.length}`;
      sent.push({ pushes: lastSim, opts, sig });
      return sig;
    },
  };

  /**
   * Land the network's deliveries. `dropped` = indexes whose FIRST delivery was
   * lost. Everything else lands in send order; then the node rebroadcasts each
   * dropped tx that asked for retries, so the copy lands last.
   */
  function land(dropped: number[]) {
    const results: Array<{ i: number; copy: boolean; err: unknown }> = [];
    sent.forEach((s, i) => {
      if (!dropped.includes(i)) results.push({ i, copy: false, err: execute(s.pushes, true) });
    });
    for (const i of dropped) {
      if ((sent[i].opts.maxRetries ?? 0) > 0) results.push({ i, copy: true, err: execute(sent[i].pushes, true) });
    }
    return results;
  }

  return { conn, ledger, sent, land };
}

const markets = (n: number) => Array.from({ length: n }, () => Keypair.generate().publicKey.toBase58());
const asPushes = (ms: string[]) => ms.map((m) => ({ marketAddress: m, assetIndex: 0, priceE6: PRICE }));

describe("late-duplicate Custom(19): a dropped cycle must not be resurrected after its successor", () => {
  beforeEach(() => resetPushLandingState());

  it("sends pushes without node-level rebroadcast", async () => {
    const ms = markets(3);
    const c = chain(ms);
    await pushAuthMarkBatch(c.conn as never, Keypair.generate(), asPushes(ms), 100n, BLOCKHASH, false);
    assert.equal(c.sent.length, 1);
    assert.equal(c.sent[0].opts.maxRetries, 0, "a stale push has no value once its successor is in flight");
    assert.equal(c.sent[0].opts.skipPreflight, true);
    assert.deepEqual({ ...PUSH_SEND_OPTIONS }, { skipPreflight: true, maxRetries: 0 });
  });

  it("no landed tx reverts when cycle N's first delivery is dropped and cycle N+1 lands", async () => {
    const ms = markets(13);
    const c = chain(ms);
    const keeper = Keypair.generate();
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes(ms), 100n, BLOCKHASH, false); // cycle N (dropped)
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes(ms), 104n, BLOCKHASH, false); // cycle N+1

    const results = c.land([0]);
    const reverted = results.filter((r) => r.err !== null);
    assert.deepEqual(reverted, [], `landed reverts: ${JSON.stringify(reverted)}`);
    const newest = results.find((r) => r.i === 1 && !r.copy);
    assert.equal(newest?.err, null, "the newest cycle must land cleanly");
  });
});

/** Fake RPC for reconcilePushOutcomes. `statuses` maps signature -> status (absent = unknown to the cluster). */
function statusConn(statuses: Record<string, { err: unknown } | undefined>) {
  const calls: string[][] = [];
  return {
    calls,
    conn: {
      async getSignatureStatuses(sigs: string[]) {
        calls.push(sigs);
        return { value: sigs.map((s) => statuses[s] ?? null) };
      },
    },
  };
}

describe("reconcilePushOutcomes: landed push reverts are classified, not invisible", () => {
  beforeEach(() => resetPushLandingState());

  async function twoCycles(statusFor: (sigs: string[]) => Record<string, { err: unknown } | undefined>) {
    const ms = markets(2);
    const c = chain(ms);
    const keeper = Keypair.generate();
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes(ms), 100n, BLOCKHASH, false);
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes(ms), 104n, BLOCKHASH, false);
    return { sigs: c.sent.map((s) => s.sig), ...statusConn(statusFor(c.sent.map((s) => s.sig))) };
  }

  it("counts Custom(19) on an already-superseded push as a benign late duplicate", async () => {
    const stale = { err: { InstructionError: [1, { Custom: ENGINE_STALE }] } };
    const { sigs, conn } = await twoCycles((s) => ({ [s[0]]: stale, [s[1]]: { err: null } }));
    await reconcilePushOutcomes(conn as never, Date.now() + 10_000);
    assert.equal(pushLandingStats.lateDuplicateReverts, 1);
    assert.equal(pushLandingStats.landedOk, 1);
    assert.equal(pushLandingStats.otherReverts, 0);
    void sigs;
  });

  it("flags Custom(19) on the NEWEST push (nothing superseded it) and any other revert as real", async () => {
    const stale = { err: { InstructionError: [1, { Custom: ENGINE_STALE }] } };
    const lock = { err: { InstructionError: [2, { Custom: 21 }] } };
    const { conn } = await twoCycles((s) => ({ [s[0]]: lock, [s[1]]: stale }));
    await reconcilePushOutcomes(conn as never, Date.now() + 10_000);
    assert.equal(pushLandingStats.lateDuplicateReverts, 0);
    assert.equal(pushLandingStats.otherReverts, 2);
  });

  it("asks nothing of the RPC for txs too young to have landed, and keeps unknown ones until give-up", async () => {
    const { conn, calls } = await twoCycles(() => ({}));
    await reconcilePushOutcomes(conn as never, Date.now());
    assert.equal(calls.length, 0, "no RPC call while every tx is younger than the landing window");
    await reconcilePushOutcomes(conn as never, Date.now() + 10_000);
    assert.equal(calls.length, 1);
    assert.equal(pushLandingStats.unlanded, 0, "not yet given up on");
    await reconcilePushOutcomes(conn as never, Date.now() + 120_000);
    assert.equal(pushLandingStats.unlanded, 2);
  });

  it("never throws when the RPC fails", async () => {
    const { conn } = await twoCycles(() => ({}));
    const broken = { getSignatureStatuses: async () => { throw new Error("429"); } };
    await assert.doesNotReject(reconcilePushOutcomes(broken as never, Date.now() + 10_000));
    void conn;
  });
});

/**
 * Keepfix2 (2026-10-29): the one LANDED REVERT of the 4458ecc deploy, ozVCGUEU… `[15, Custom(19)]`.
 * Cycle 188 sent a 15-push batch ending with cap4 asset 0 (seq 269023). Cycle 189 had no pool prices and pushed only
 * cap4's five fixed-price assets (asset 0 at seq 269024). Both landed in slot 516515644, cycle 189's first, so the batch
 * reverted at cap4: our own reorder. The batch's other 14 markets had no newer push yet, so the old every-market rule
 * called it "not a superseded late duplicate" and struck cap4 toward SOLO.
 */
describe("keepfix2: a landed Custom(19) is judged at the failing asset, on landed evidence", () => {
  beforeEach(() => resetPushLandingState());

  const stale = (ix: number) => ({ err: { InstructionError: [ix, { Custom: ENGINE_STALE }] } });

  it("a batch reverted by OUR later partial cycle is a late duplicate, and strikes nobody toward SOLO", async () => {
    const [a, b, cap4] = markets(3);
    const c = chain([a, b, cap4]);
    const keeper = Keypair.generate();
    for (let round = 0; round < 2; round++) {
      await pushAuthMarkBatch(c.conn as never, keeper, asPushes([a, b, cap4]), 100n + BigInt(round * 10), BLOCKHASH, false); // full batch
      await pushAuthMarkBatch(c.conn as never, keeper, asPushes([cap4]), 104n + BigInt(round * 10), BLOCKHASH, false); // partial: cap4 only
    }
    const st: Record<string, { err: unknown }> = {};
    c.sent.forEach((x, i) => (st[x.sig] = i % 2 === 0 ? stale(3) : { err: null })); // each batch reverts at ix 3 = cap4
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...m: unknown[]) => void errors.push(m.join(" "));
    try {
      await reconcilePushOutcomes(statusConn(st).conn as never, Date.now() + 10_000);
    } finally {
      console.error = orig;
    }
    assert.deepEqual(
      { late: pushLandingStats.lateDuplicateReverts, other: pushLandingStats.otherReverts, ok: pushLandingStats.landedOk },
      { late: 2, other: 0, ok: 2 },
    );
    assert.deepEqual(getSoloMarkets(), [], "our own reorder is not a reason to isolate cap4");
    assert.ok(!errors.some((e) => e.includes("LANDED REVERT")), errors.join("\n"));
  });

  it("waits for the newer push's outcome before judging, then calls it a late duplicate", async () => {
    const [a, cap4] = markets(2);
    const c = chain([a, cap4]);
    const keeper = Keypair.generate();
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes([a, cap4]), 100n, BLOCKHASH, false);
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes([cap4]), 104n, BLOCKHASH, false);
    const [s0, s1] = c.sent.map((x) => x.sig);
    await reconcilePushOutcomes(statusConn({ [s0]: stale(2) }).conn as never, Date.now() + 10_000); // s1 not seen yet
    assert.deepEqual([pushLandingStats.lateDuplicateReverts, pushLandingStats.otherReverts], [0, 0], "no verdict while the newer push is unknown");
    await reconcilePushOutcomes(statusConn({ [s0]: stale(2), [s1]: { err: null } }).conn as never, Date.now() + 12_000);
    assert.deepEqual([pushLandingStats.lateDuplicateReverts, pushLandingStats.otherReverts], [1, 0]);
  });

  it("someone else advancing the nonce is NOT our late duplicate: every revert is flagged and the market goes SOLO", async () => {
    // A second pusher on market `a`: each of our pushes for it reverts on chain. We SENT higher nonces every cycle,
    // but none of them LANDED -- the old rule (nonce sent) called all but the newest benign.
    const [a, b] = markets(2);
    const c = chain([a, b]);
    const keeper = Keypair.generate();
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes([a, b]), 100n, BLOCKHASH, false);
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes([a, b]), 104n, BLOCKHASH, false);
    const [s0, s1] = c.sent.map((x) => x.sig);
    const orig = console.error;
    const origWarn = console.warn;
    console.error = () => undefined;
    console.warn = () => undefined;
    try {
      await reconcilePushOutcomes(statusConn({ [s0]: stale(1), [s1]: stale(1) }).conn as never, Date.now() + 10_000);
    } finally {
      console.error = orig;
      console.warn = origWarn;
    }
    assert.deepEqual([pushLandingStats.lateDuplicateReverts, pushLandingStats.otherReverts], [0, 2]);
    assert.deepEqual(getSoloMarkets(), [a], "two unexplained landed reverts isolate the market (K-7)");
  });
});

/**
 * Push-to-land latency + push CU (push-latency.ts) are taken from the data this path already reads: the slot stamped on
 * the push (`nowSlot`) vs the landing slot `getSignatureStatuses` reports, and the preflight simulate's unitsConsumed.
 */
describe("push-latency: landing slots and preflight CU are recorded by the real push path", () => {
  beforeEach(() => resetPushLandingState());

  it("a landed push records landing slot - stamped slot; a revert / unknown records nothing; CU per tx and per push", async () => {
    const ms = markets(3);
    const c = chain(ms);
    // The push preflight simulates a VersionedTransaction (ix 0 = compute budget, then one PushAuthMark per market).
    (c.conn as Record<string, unknown>).simulateTransaction = async (tx: { message: { compiledInstructions: unknown[] } }) => ({
      value: { err: null, unitsConsumed: 9_000 * (tx.message.compiledInstructions.length - 1) },
    });
    const keeper = Keypair.generate();
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes(ms), 500n, BLOCKHASH, false);
    await pushAuthMarkBatch(c.conn as never, keeper, asPushes(ms), 504n, BLOCKHASH, false);
    const [s0, s1] = c.sent.map((s) => s.sig);
    const { conn } = statusConn({ [s0]: { err: null, slot: 506 } as never, [s1]: { err: { InstructionError: [1, { Custom: 7 }] }, slot: 509 } as never });
    await reconcilePushOutcomes(conn as never, Date.now() + 10_000);
    const h = pushLatencyHealthFields().pushLanding as { slotsToLand: { n: number; p50: number }; cuPerTx: { n: number; max: number }; cuPerPush: { max: number }; cuLimitPerPush: number };
    assert.deepEqual([h.slotsToLand.n, h.slotsToLand.p50], [1, 6], "only the landed-OK tx: 506 - 500");
    assert.equal(h.cuPerTx.n, 2, "one preflight per cycle");
    assert.equal(h.cuPerTx.max, 27_000);
    assert.equal(h.cuPerPush.max, 9_000);
    assert.equal(h.cuLimitPerPush, 200_000);
  });

  it("nothing landed yet: /health gains no key", async () => {
    assert.deepEqual(pushLatencyHealthFields(), {});
  });
});
